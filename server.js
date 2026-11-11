// CS 2200 Lab Feedback Meter — anonymous, per-slide feedback for live labs.
//
// One process: serves the student page, the presenter pages, the slide images,
// and WebSockets that stream live state to each session's presenter.
//
// Sessions: several TAs can each own a named session. Each session has its own
// code, student link (and QR), slide position, poll on/off and responses. The
// slide deck itself is shared — see the README.
//
// Students are identified only by a random token they keep in localStorage;
// nothing is ever attributed to a person.

import express from 'express';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Overridable so a host with a persistent disk — or a test — can point
// somewhere else.
const SLIDES_DIR = process.env.SLIDES_DIR
  ? path.resolve(process.env.SLIDES_DIR)
  : path.join(__dirname, 'slides');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'sessions.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
// The presenter pages live outside public/ so they cannot be fetched directly —
// the only way in is the key-checked /present route.
const PRESENTER_DIR = path.join(__dirname, 'private');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PRESENTER_KEY = process.env.PRESENTER_KEY || '';

// A student counts as "present" if we've heard from them recently.
const ACTIVE_WINDOW_MS = 90_000;
// A slide earns your attention when this many students are struggling (rated <= 2)...
const ALERT_MIN_PCT = 30;
const ALERT_MIN_STUDENTS = 3;
// Sessions nobody has touched for this long are dropped.
const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;

const MAX_SLIDES = 600;
const MAX_UPLOAD = '100mb';

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
// Understanding is a 1-5 rating: 1 = lost, 5 = got it.
const SCALE_MAX = 5;
// Ratings at or below this count as "struggling" (drives the alert).
const STRUGGLING_MAX = 2;

/** Normalise a rating from the wire or from disk; null if it isn't one.
 *  Saved data from the old two-button version ('ok' / 'confused') is mapped to 5 / 1. */
function toRating(v) {
  if (v === 'ok') return SCALE_MAX;
  if (v === 'confused') return 1;
  return Number.isInteger(v) && v >= 1 && v <= SCALE_MAX ? v : null;
}

// No 0/O/1/I/L, so a code is never misread aloud.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;

// ---------------------------------------------------------------------------
// Slides (one shared deck for every session)
// ---------------------------------------------------------------------------

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function listSlides() {
  if (!fs.existsSync(SLIDES_DIR)) return [];
  return fs
    .readdirSync(SLIDES_DIR)
    .filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase()))
    .sort(naturalCompare);
}

fs.mkdirSync(SLIDES_DIR, { recursive: true });
let slides = listSlides();

// Pick up newly imported slides without a restart.
try {
  fs.watch(SLIDES_DIR, { persistent: false }, () => {
    const next = listSlides();
    if (next.length !== slides.length || next.some((f, i) => f !== slides[i])) {
      slides = next;
      for (const s of sessions.values()) {
        if (s.slide >= slides.length) s.slide = Math.max(0, slides.length - 1);
      }
      broadcastAll();
    }
  });
} catch {
  /* slides dir may not exist yet — fine */
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** code -> { code, name, slide, enabled, responses, comments, students, ... } */
const sessions = new Map();

function newCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < CODE_LEN; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!sessions.has(code)) return code;
  }
}

function createSession(name) {
  const code = newCode();
  const clean = String(name || '').trim().slice(0, 60);
  const s = {
    code,
    name: clean || `Session ${sessions.size + 1}`,
    slide: 0,
    enabled: true,
    // slide index -> Map<studentToken, rating 1..SCALE_MAX>
    responses: new Map(),
    comments: [], // { slide, text, ts }
    students: new Map(), // token -> lastSeenMs
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  };
  sessions.set(code, s);
  saveSoon();
  return s;
}

function pruneSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  let changed = false;
  for (const [code, s] of sessions) {
    if (s.lastSeenAt < cutoff) {
      sessions.delete(code);
      changed = true;
    }
  }
  if (changed) saveSoon();
}

function loadSessions() {
  try {
    const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const [code, v] of Object.entries(j.sessions || {})) {
      if (!v || typeof v !== 'object') continue;
      const responses = new Map();
      for (const [slide, m] of Object.entries(v.responses || {})) {
        if (!m || typeof m !== 'object') continue;
        const inner = new Map();
        for (const [tok, val] of Object.entries(m)) {
          const r = toRating(val);
          if (r) inner.set(tok, r);
        }
        if (inner.size) responses.set(Number(slide), inner);
      }
      sessions.set(code, {
        code,
        name: typeof v.name === 'string' ? v.name : 'Session',
        slide: Number.isFinite(v.slide) ? v.slide : 0,
        enabled: v.enabled !== false,
        responses,
        comments: Array.isArray(v.comments) ? v.comments : [],
        students: new Map(),
        createdAt: Number(v.createdAt) || Date.now(),
        lastSeenAt: Number(v.lastSeenAt) || Date.now(),
      });
    }
  } catch {
    /* first run */
  }
  pruneSessions();
}

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const out = {};
      for (const [code, s] of sessions) {
        out[code] = {
          name: s.name,
          slide: s.slide,
          enabled: s.enabled,
          comments: s.comments,
          responses: Object.fromEntries([...s.responses].map(([k, m]) => [k, Object.fromEntries(m)])),
          createdAt: s.createdAt,
          lastSeenAt: s.lastSeenAt,
        };
      }
      fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: out, savedAt: Date.now() }));
    } catch {
      /* persistence is best-effort */
    }
  }, 400);
}

// ---------------------------------------------------------------------------
// Tallies and snapshots
// ---------------------------------------------------------------------------

function activeStudentCount(s) {
  const now = Date.now();
  let n = 0;
  for (const t of s.students.values()) if (now - t <= ACTIVE_WINDOW_MS) n++;
  return n;
}

function tally(s, slide) {
  const m = s.responses.get(slide);
  const dist = Array(SCALE_MAX).fill(0); // dist[0] = how many rated 1, ...
  let sum = 0;
  if (m) for (const v of m.values()) { dist[v - 1]++; sum += v; }
  const responded = dist.reduce((a, b) => a + b, 0);
  const confused = dist.slice(0, STRUGGLING_MAX).reduce((a, b) => a + b, 0);
  const avg = responded ? Math.round((sum / responded) * 100) / 100 : null;
  return { dist, responded, confused, avg };
}

function presenterSnapshot(s, req) {
  const total = activeStudentCount(s);
  const counts = slides.map((_, i) => tally(s, i));
  const cur = counts[s.slide] ?? { dist: Array(SCALE_MAX).fill(0), confused: 0, responded: 0, avg: null };
  const pct = total > 0 ? Math.round((cur.confused / total) * 100) : 0;
  const alert = total >= ALERT_MIN_STUDENTS && pct >= ALERT_MIN_PCT;
  return {
    type: 'state',
    session: { code: s.code, name: s.name },
    joinUrl: req ? sessionUrl(req, s.code) : undefined,
    slide: s.slide,
    enabled: s.enabled,
    scaleMax: SCALE_MAX,
    slideCount: slides.length,
    files: slides,
    students: total,
    counts,
    current: { ...cur, pct, alert },
    comments: s.comments.slice(-50).reverse(),
  };
}

function studentSnapshot(s) {
  return { type: 'state', slide: s.slide, slideCount: slides.length, enabled: s.enabled, scaleMax: SCALE_MAX };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

function baseUrlFor(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function sessionUrl(req, code) {
  return `${baseUrlFor(req)}/s/${code}`;
}

// Constant-time compare, so a wrong key cannot be recovered byte by byte.
function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

// Read a query parameter from the RAW query string.
//
// Express's parser and the URLSearchParams API both decode `+` as a space, which
// corrupts a key like `a+b=`: it arrives as `a b=`, never matches, and the
// dashboard answers 401 with no clue why. decodeURIComponent leaves `+` alone,
// so this survives keys with punctuation. Percent-encoded keys (`%2B`) work too.
function rawQueryParam(req, name) {
  const url = req.url || '';
  const qs = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
  const m = new RegExp(`(?:^|&)${name}=([^&]*)`).exec(qs);
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

function presenterAllowed(req) {
  if (!PRESENTER_KEY) return true;
  return safeEqual(rawQueryParam(req, 'key'), PRESENTER_KEY) || safeEqual(req.headers['x-presenter-key'], PRESENTER_KEY);
}

function sessionFromRequest(req) {
  const code = rawQueryParam(req, 's').toUpperCase();
  return sessions.get(code) || null;
}

// Student pages. The code lives in the path, so a QR is all a student needs.
app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.get('/s/:code', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

// No session code -> the chooser. A code -> that session's dashboard.
app.get('/present', (req, res) => {
  if (!presenterAllowed(req)) {
    return res.status(401).type('text').send('Presenter key required — open /present?key=YOUR_KEY');
  }
  const page = rawQueryParam(req, 's') ? 'present.html' : 'sessions.html';
  res.sendFile(path.join(PRESENTER_DIR, page));
});

// The dashboards' stylesheet. Not sensitive — it is only styling, and a CSS
// request cannot carry the key.
app.get('/present.css', (_req, res) => res.sendFile(path.join(PRESENTER_DIR, 'present.css')));

app.get('/api/sessions', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'presenter key required' });
  const list = [...sessions.values()]
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .map((s) => ({
      code: s.code,
      name: s.name,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      present: activeStudentCount(s),
      slide: s.slide,
      slides: slides.length,
      url: sessionUrl(req, s.code),
    }));
  res.json({ sessions: list });
});

app.post('/api/sessions', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'presenter key required' });
  const s = createSession(req.body && req.body.name);
  console.log(`  session created — ${s.name} (${s.code})`);
  res.json({ code: s.code, name: s.name, url: sessionUrl(req, s.code) });
});

app.delete('/api/sessions/:code', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'presenter key required' });
  const code = String(req.params.code || '').toUpperCase();
  if (!sessions.has(code)) return res.status(404).json({ error: 'no such session' });
  sessions.delete(code);
  for (const [ws, meta] of clients) {
    if (meta.session !== code) continue;
    send(ws, { type: 'error', error: 'session deleted' });
    try { ws.close(1008, 'session deleted'); } catch { /* ignore */ }
  }
  saveSoon();
  res.json({ ok: true });
});

app.get('/api/state', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'presenter key required' });
  const s = sessionFromRequest(req);
  if (!s) return res.status(404).json({ error: 'no such session' });
  s.lastSeenAt = Date.now();
  res.json(presenterSnapshot(s, req));
});

app.get('/api/qr.png', async (req, res) => {
  // ?size= lets the full-screen join page ask for a big, crisp code.
  const size = Math.min(2048, Math.max(128, Number(req.query.size) || 512));
  const s = sessionFromRequest(req);
  const target = s ? sessionUrl(req, s.code) : `${baseUrlFor(req)}/`;
  try {
    const buf = await QRCode.toBuffer(target, {
      width: size,
      margin: 1,
      color: { dark: '#0e1218', light: '#ffffff' },
    });
    res.type('png').set('Cache-Control', 'no-store').send(buf);
  } catch {
    res.status(500).end();
  }
});

// ---------------------------------------------------------------------------
// Deck upload (one shared deck; a new deck invalidates every session's tallies)
// ---------------------------------------------------------------------------

async function renderDeck(buffer) {
  let pdf;
  try {
    ({ pdf } = await import('pdf-to-img'));
  } catch {
    throw new Error('PDF rendering is unavailable here (pdf-to-img failed to load)');
  }

  let doc;
  try {
    doc = await pdf(new Uint8Array(buffer), { scale: 2 });
  } catch (err) {
    throw new Error(`could not read that PDF (${err.message})`);
  }

  const written = [];
  try {
    for await (const page of doc) {
      if (written.length >= MAX_SLIDES) throw new Error(`that PDF has more than ${MAX_SLIDES} pages`);
      const name = `${String(written.length + 1).padStart(3, '0')}.png`;
      fs.writeFileSync(path.join(SLIDES_DIR, name), page);
      written.push(name);
    }
  } catch (err) {
    for (const f of written) fs.rmSync(path.join(SLIDES_DIR, f), { force: true });
    throw err;
  }

  if (!written.length) throw new Error('that PDF had no pages');

  // Drop images from the previous deck that this one does not use.
  for (const f of listSlides()) {
    if (!written.includes(f)) fs.rmSync(path.join(SLIDES_DIR, f), { force: true });
  }

  slides = written.sort(naturalCompare);

  // The deck is shared, so every session's slide indices just changed. Start
  // them all clean rather than leave tallies pointing at the wrong slides.
  for (const s of sessions.values()) {
    s.responses.clear();
    s.comments = [];
    s.slide = 0;
  }
  saveSoon();
  broadcastAll();

  return written.length;
}

app.post('/api/deck', express.raw({ type: 'application/pdf', limit: MAX_UPLOAD }), async (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'presenter key required' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 8) {
    return res.status(400).json({ error: 'send the PDF as the request body with content-type application/pdf' });
  }
  try {
    const count = await renderDeck(req.body);
    console.log(`  deck replaced — ${count} slides`);
    res.json({ ok: true, slides: count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Serve slide images by filename only (no traversal).
app.get('/slides/:file', (req, res) => {
  const name = path.basename(req.params.file);
  const full = path.join(SLIDES_DIR, name);
  if (!slides.includes(name) || !fs.existsSync(full)) return res.status(404).end();
  res.sendFile(full);
});

app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

const server = createServer(app);

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ server, path: '/ws' });
const clients = new Map(); // ws -> { role, token, session, req, authorized }

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcastPresenters(onlyCode) {
  for (const [ws, meta] of clients) {
    if (meta.role !== 'presenter') continue;
    if (onlyCode && meta.session !== onlyCode) continue;
    const s = sessions.get(meta.session);
    if (s) send(ws, presenterSnapshot(s, meta.req));
  }
}

function broadcastStudents(onlyCode) {
  for (const [ws, meta] of clients) {
    if (meta.role !== 'student') continue;
    if (onlyCode && meta.session !== onlyCode) continue;
    const s = sessions.get(meta.session);
    if (s) send(ws, studentSnapshot(s));
  }
}

function broadcastAll() {
  broadcastPresenters();
  broadcastStudents();
}

function clampSlide(i) {
  if (!Number.isFinite(i)) return 0;
  return Math.max(0, Math.min(slides.length - 1, Math.trunc(i)));
}

function joinError(ws, reason) {
  send(ws, { type: 'error', error: reason });
  try { ws.close(1008, reason); } catch { /* ignore */ }
}

function handle(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  const meta = clients.get(ws);
  if (!meta) return;

  switch (msg.type) {
    case 'join': {
      const asPresenter = msg.role === 'presenter';
      // A socket only gets presenter powers if it presented the key at
      // connect time. Students connect without one.
      if (asPresenter && !meta.authorized) return joinError(ws, 'presenter key required');

      meta.token = String(msg.token || crypto.randomUUID()).slice(0, 64);
      const code = String(msg.session || '').toUpperCase();
      const s = sessions.get(code);
      if (!s) return joinError(ws, 'unknown session');

      meta.session = code;
      s.lastSeenAt = Date.now();

      if (asPresenter) {
        meta.role = 'presenter';
        send(ws, presenterSnapshot(s, meta.req));
      } else {
        meta.role = 'student';
        s.students.set(meta.token, Date.now());
        send(ws, studentSnapshot(s));
        broadcastPresenters(s.code);
      }
      saveSoon();
      break;
    }

    case 'heartbeat': {
      if (!meta.session) break;
      const s = sessions.get(meta.session);
      if (!s) break;
      s.lastSeenAt = Date.now();
      if (meta.role === 'student' && meta.token) s.students.set(meta.token, Date.now());
      break;
    }

    case 'respond': {
      if (meta.role !== 'student' || !meta.token) break;
      const s = sessions.get(meta.session);
      if (!s) break;
      // With feedback switched off, ignore stray taps from still-open pages.
      if (!s.enabled) break;

      s.students.set(meta.token, Date.now());
      s.lastSeenAt = Date.now();
      const slide = clampSlide(s.slide); // what's on screen right now

      let m = s.responses.get(slide);
      if (!m) {
        m = new Map();
        s.responses.set(slide, m);
      }
      const rating = toRating(msg.value);
      if (rating) m.set(meta.token, rating);
      else m.delete(meta.token); // clear
      if (!m.size) s.responses.delete(slide);

      const text = typeof msg.comment === 'string' ? msg.comment.trim().slice(0, 500) : '';
      if (text) s.comments.push({ slide, text, ts: Date.now() });

      saveSoon();
      broadcastPresenters(s.code);
      break;
    }

    case 'goto': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      const next = clampSlide(msg.index);
      if (next === s.slide) break;
      s.slide = next;
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastPresenters(s.code);
      broadcastStudents(s.code);
      break;
    }

    case 'set-enabled': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      const enabled = !!msg.enabled;
      if (enabled === s.enabled) break;
      s.enabled = enabled;
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastPresenters(s.code);
      broadcastStudents(s.code);
      break;
    }

    case 'reset': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      s.responses.clear();
      s.comments = [];
      s.slide = 0;
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastPresenters(s.code);
      broadcastStudents(s.code);
      break;
    }
  }
}

wss.on('connection', (ws, req) => {
  // A valid ?key= is what earns the right to act as the presenter on this
  // socket; it is checked once, at connect time.
  const authorized = !PRESENTER_KEY || safeEqual(rawQueryParam(req, 'key'), PRESENTER_KEY);
  clients.set(ws, { role: null, token: null, session: null, req, authorized });
  ws.on('message', (raw) => handle(ws, raw));
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

// Keep "present" counts fresh for idle-but-connected classes.
setInterval(() => broadcastPresenters(), 5000);

// Drop students we haven't heard from in a very long time, and old sessions.
setInterval(() => {
  const cutoff = Date.now() - 30 * 60_000;
  for (const s of sessions.values()) {
    for (const [t, seen] of s.students) if (seen < cutoff) s.students.delete(t);
  }
  pruneSessions();
}, 60_000);

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

loadSessions();
server.listen(PORT, () => {
  console.log(`\n  CS 2200 Lab Feedback Meter`);
  console.log(`  presenter http://localhost:${PORT}/present${PRESENTER_KEY ? `?key=${PRESENTER_KEY}` : ''}`);
  console.log(`  students  open a session in the dashboard for its link and QR`);
  console.log(`  slides    ${slides.length} found in ./slides`);
  console.log(`  sessions  ${sessions.size} saved\n`);
});
