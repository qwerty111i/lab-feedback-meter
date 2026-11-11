// lab-feedback-meter — anonymous, per-slide feedback meter for live teaching.
//
// One process: serves the student page, the presenter page, the slide images,
// and a WebSocket that streams live state to the presenter.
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
// DATA_DIR is overridable so a second instance can run against its own session.
// The test suite uses this to stay isolated from a running server.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'session.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
// The presenter page lives outside public/ so it cannot be fetched directly —
// the only way in is the key-checked /present route.
const PRESENTER_DIR = path.join(__dirname, 'private');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PRESENTER_KEY = process.env.PRESENTER_KEY || '';

// A student counts as "present" if we've heard from them recently.
const ACTIVE_WINDOW_MS = 90_000;
// A slide earns your attention when this many students are confused...
const ALERT_MIN_PCT = 30;
const ALERT_MIN_STUDENTS = 3;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const RESPONSES = new Set(['ok', 'confused']);

// ---------------------------------------------------------------------------
// Slides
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
      if (session.slide >= slides.length) session.slide = Math.max(0, slides.length - 1);
      broadcast();
    }
  });
} catch {
  /* slides dir may not exist yet — fine */
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

const session = {
  slide: 0,
  // Whether students are shown the understood/confused choices at all. Off is
  // for intro/admin slides, where the question would be meaningless.
  enabled: true,
  // slide index -> Map<studentToken, 'ok' | 'confused'>
  responses: new Map(),
  comments: [], // { slide, text, ts }
  students: new Map(), // token -> lastSeenMs
  createdAt: Date.now(),
};

function loadSession() {
  try {
    const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (typeof j.slide === 'number') session.slide = j.slide;
    if (typeof j.enabled === 'boolean') session.enabled = j.enabled;
    if (Array.isArray(j.comments)) session.comments = j.comments;
    if (j.responses && typeof j.responses === 'object') {
      for (const [k, v] of Object.entries(j.responses)) {
        if (!v || typeof v !== 'object') continue;
        const m = new Map();
        for (const [tok, val] of Object.entries(v)) if (RESPONSES.has(val)) m.set(tok, val);
        if (m.size) session.responses.set(Number(k), m);
      }
    }
  } catch {
    /* first run */
  }
}

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(
        DATA_FILE,
        JSON.stringify({
          slide: session.slide,
          enabled: session.enabled,
          comments: session.comments,
          responses: Object.fromEntries(
            [...session.responses].map(([k, m]) => [k, Object.fromEntries(m)]),
          ),
          savedAt: Date.now(),
        }),
      );
    } catch {
      /* persistence is best-effort */
    }
  }, 400);
}

function activeStudentCount() {
  const now = Date.now();
  let n = 0;
  for (const t of session.students.values()) if (now - t <= ACTIVE_WINDOW_MS) n++;
  return n;
}

function tally(slide) {
  const m = session.responses.get(slide);
  let ok = 0;
  let confused = 0;
  if (m) for (const v of m.values()) v === 'confused' ? confused++ : ok++;
  return { ok, confused, responded: ok + confused };
}

function presenterSnapshot() {
  const total = activeStudentCount();
  const counts = slides.map((_, i) => tally(i));
  const cur = counts[session.slide] ?? { ok: 0, confused: 0, responded: 0 };
  const pct = total > 0 ? Math.round((cur.confused / total) * 100) : 0;
  const alert = total >= ALERT_MIN_STUDENTS && pct >= ALERT_MIN_PCT;
  return {
    type: 'state',
    slide: session.slide,
    enabled: session.enabled,
    slideCount: slides.length,
    files: slides,
    students: total,
    counts,
    current: { ...cur, pct, alert },
    comments: session.comments.slice(-50).reverse(),
  };
}

function studentSnapshot() {
  return { type: 'state', slide: session.slide, slideCount: slides.length, enabled: session.enabled };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

function joinUrlFor(req) {
  if (PUBLIC_URL) return `${PUBLIC_URL}/`;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}/`;
}

// Constant-time compare, so a wrong key cannot be recovered byte by byte.
function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function presenterAllowed(req) {
  if (!PRESENTER_KEY) return true;
  return safeEqual(rawQueryParam(req, 'key'), PRESENTER_KEY) || safeEqual(req.headers['x-presenter-key'], PRESENTER_KEY);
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

app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

app.get('/present', (req, res) => {
  if (!presenterAllowed(req)) {
    return res.status(401).type('text').send('Presenter key required — open /present?key=YOUR_KEY');
  }
  res.sendFile(path.join(PRESENTER_DIR, 'present.html'));
});

// The dashboard's own stylesheet. Not sensitive — it is only styling, and a CSS
// request cannot carry the key.
app.get('/present.css', (_req, res) => res.sendFile(path.join(PRESENTER_DIR, 'present.css')));

app.get('/api/state', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'presenter key required' });
  res.json({ ...presenterSnapshot(), joinUrl: joinUrlFor(req) });
});

app.get('/api/qr.png', async (req, res) => {
  // ?size= lets the full-screen join page ask for a big, crisp code.
  const size = Math.min(2048, Math.max(128, Number(req.query.size) || 512));
  try {
    const buf = await QRCode.toBuffer(joinUrlFor(req), {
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
// Deck upload
// ---------------------------------------------------------------------------

const MAX_SLIDES = 600;
const MAX_UPLOAD = '100mb';

// Render a PDF into slide images, replacing whatever deck is loaded.
//
// NOTE: this writes to the slides directory. On a host with an ephemeral disk
// (Render's free tier) that means the deck is lost on the next restart — the
// dashboard says so, and re-uploading is the intended flow there.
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

  // A new deck invalidates every per-slide tally, so start a clean session.
  session.responses.clear();
  session.comments = [];
  session.slide = 0;
  saveSoon();
  broadcast();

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
const clients = new Map(); // ws -> { role, token, req }

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcastPresenters() {
  const snap = presenterSnapshot();
  for (const [ws, meta] of clients) if (meta.role === 'presenter') send(ws, snap);
}

function broadcastStudents() {
  const snap = studentSnapshot();
  for (const [ws, meta] of clients) if (meta.role === 'student') send(ws, snap);
}

function broadcast() {
  broadcastPresenters();
  broadcastStudents();
}

function clampSlide(i) {
  if (!Number.isFinite(i)) return session.slide;
  return Math.max(0, Math.min(slides.length - 1, Math.trunc(i)));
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
      meta.token = String(msg.token || crypto.randomUUID()).slice(0, 64);
      if (msg.role === 'presenter') {
        // A socket only gets presenter powers if it presented the key at
        // connect time. Students connect without one.
        if (!meta.authorized) {
          send(ws, { type: 'error', error: 'presenter key required' });
          ws.close(1008, 'unauthorized presenter');
          break;
        }
        meta.role = 'presenter';
        send(ws, presenterSnapshot());
        send(ws, { type: 'join-info', joinUrl: joinUrlFor(meta.req) });
      } else {
        meta.role = 'student';
        session.students.set(meta.token, Date.now());
        send(ws, studentSnapshot());
        broadcastPresenters();
      }
      break;
    }

    case 'heartbeat': {
      if (meta.role === 'student' && meta.token) session.students.set(meta.token, Date.now());
      break;
    }

    case 'respond': {
      if (meta.role !== 'student' || !meta.token) break;
      // With feedback switched off, ignore stray taps from still-open pages.
      if (!session.enabled) break;
      session.students.set(meta.token, Date.now());
      const slide = clampSlide(session.slide); // what's on screen right now

      let m = session.responses.get(slide);
      if (!m) {
        m = new Map();
        session.responses.set(slide, m);
      }
      if (RESPONSES.has(msg.value)) m.set(meta.token, msg.value);
      else m.delete(meta.token); // clear
      if (!m.size) session.responses.delete(slide);

      const text = typeof msg.comment === 'string' ? msg.comment.trim().slice(0, 500) : '';
      if (text) session.comments.push({ slide, text, ts: Date.now() });

      saveSoon();
      broadcastPresenters();
      break;
    }

    case 'set-enabled': {
      if (meta.role !== 'presenter') break;
      const enabled = !!msg.enabled;
      if (enabled === session.enabled) break;
      session.enabled = enabled;
      saveSoon();
      broadcast();
      break;
    }

    case 'goto': {
      if (meta.role !== 'presenter') break;
      const next = clampSlide(msg.index);
      if (next === session.slide) break;
      session.slide = next;
      saveSoon();
      broadcast();
      break;
    }

    case 'reset': {
      if (meta.role !== 'presenter') break;
      session.responses.clear();
      session.comments = [];
      session.slide = 0;
      saveSoon();
      broadcast();
      break;
    }
  }
}

wss.on('connection', (ws, req) => {
  // A valid ?key= is what earns the right to act as the presenter on this
  // socket; it is checked once, at connect time.
  const key = rawQueryParam(req, 'key');
  const authorized = !PRESENTER_KEY || safeEqual(key, PRESENTER_KEY);
  clients.set(ws, { role: null, token: null, req, authorized });
  ws.on('message', (raw) => handle(ws, raw));
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

// Keep "present" counts fresh for idle-but-connected classes.
setInterval(broadcastPresenters, 5000);

// Drop students we haven't heard from in a very long time.
setInterval(() => {
  const cutoff = Date.now() - 30 * 60_000;
  for (const [t, seen] of session.students) if (seen < cutoff) session.students.delete(t);
}, 60_000);

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

loadSession();
server.listen(PORT, () => {
  console.log(`\n  Lab Feedback Meter`);
  console.log(`  student   http://localhost:${PORT}/`);
  console.log(`  presenter http://localhost:${PORT}/present${PRESENTER_KEY ? `?key=${PRESENTER_KEY}` : ''}`);
  console.log(`  slides    ${slides.length} found in ./slides\n`);
});
