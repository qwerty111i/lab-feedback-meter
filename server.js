// CS 2200 Lab Feedback Meter — anonymous audience response for live labs.
//
// One process: student page, presenter pages, slide images, and the WebSockets
// that stream state to each session's presenter.
//
// Model
//   sessions  several TAs each own one; own slide position, deck choice,
//             question and answers
//   decks     a shared library. One built-in deck (./slides, committed) plus
//             uploaded PDFs kept under DATA_DIR/decks. Each session picks one.
//   questions a live moment: the TA composes a question, opens it, students
//             answer, the TA closes it. A new question clears the last.
//             Types: comprehension | mcq | freetext | number
//
// Auth: POST /api/login with the presenter key sets an HttpOnly cookie holding
// an HMAC of the key. The key never appears in a URL the app builds.
//
// Students are identified only by a random token in localStorage; nothing is
// ever attributed to a person.

import express from 'express';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { gitEnabled, syncDecks } from './git-decks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Overridable so a host with a persistent disk — or a test — can point elsewhere.
const SLIDES_DIR = process.env.SLIDES_DIR
  ? path.resolve(process.env.SLIDES_DIR)
  : path.join(__dirname, 'slides');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
// Decks live in a committed directory at the repo root, so uploaded decks can be
// pushed to git (and so they survive locally without any configuration).
const DECKS_DIR = process.env.DECKS_DIR ? path.resolve(process.env.DECKS_DIR) : path.join(__dirname, 'decks');
const DECKS_FILE = path.join(DECKS_DIR, 'decks.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
// The presenter pages live outside public/ so they cannot be fetched directly.
const PRESENTER_DIR = path.join(__dirname, 'private');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PRESENTER_KEY = process.env.PRESENTER_KEY || '';

const ACTIVE_WINDOW_MS = 90_000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
const COOKIE = 'lfm_key';
const COOKIE_TTL_S = 30 * 24 * 60 * 60;

const MAX_SLIDES = 600;
const MAX_UPLOAD = '100mb';
const MAX_OPTIONS = 8;
const MAX_TEXT = 500;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const QUESTION_TYPES = new Set(['comprehension', 'mcq', 'multi', 'freetext', 'number']);

// No 0/O/1/I/L, so a code is never misread aloud.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;

const BUILTIN_ID = 'builtin';

// ---------------------------------------------------------------------------
// Decks
// ---------------------------------------------------------------------------

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function listDeckFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase()))
    .sort(naturalCompare);
}

/** id -> { id, name, dir, builtin, files } */
const decks = new Map();

function newDeckId() {
  for (;;) {
    let id = '';
    for (let i = 0; i < CODE_LEN; i++) id += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!decks.has(id)) return id;
  }
}

function refreshDecks() {
  const builtin = decks.get(BUILTIN_ID);
  if (builtin) builtin.files = listDeckFiles(builtin.dir);
  for (const d of decks.values()) if (!d.builtin) d.files = listDeckFiles(d.dir);
}

function loadDecks() {
  fs.mkdirSync(SLIDES_DIR, { recursive: true });
  fs.mkdirSync(DECKS_DIR, { recursive: true });

  decks.set(BUILTIN_ID, {
    id: BUILTIN_ID,
    name: 'Built-in slides',
    dir: SLIDES_DIR,
    builtin: true,
    files: listDeckFiles(SLIDES_DIR),
    createdAt: 0,
  });

  try {
    const j = JSON.parse(fs.readFileSync(DECKS_FILE, 'utf8'));
    for (const d of j.decks || []) {
      if (!d || typeof d.id !== 'string') continue;
      const dir = path.join(DECKS_DIR, d.id);
      if (!fs.existsSync(dir)) continue;
      decks.set(d.id, {
        id: d.id,
        name: typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 60) : 'Deck',
        dir,
        builtin: false,
        files: listDeckFiles(dir),
        createdAt: Number(d.createdAt) || Date.now(),
      });
    }
  } catch {
    /* first run */
  }

  // Adopt folders the index does not know about. Without this, losing decks.json
  // would orphan every uploaded deck: the slides would still be on disk, but the
  // library would report nothing.
  for (const entry of fs.readdirSync(DECKS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || decks.has(entry.name)) continue;
    const dir = path.join(DECKS_DIR, entry.name);
    const files = listDeckFiles(dir);
    if (!files.length) continue;
    let createdAt = Date.now();
    try {
      createdAt = fs.statSync(dir).mtimeMs;
    } catch {
      /* keep the default */
    }
    decks.set(entry.name, {
      id: entry.name,
      name: `Recovered ${entry.name}`,
      dir,
      builtin: false,
      files,
      createdAt,
    });
    console.log(`  deck recovered from disk — ${entry.name} (${files.length} slides)`);
  }
}

function saveDecksSoonNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const out = [...decks.values()]
      .filter((d) => !d.builtin)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((d) => ({ id: d.id, name: d.name, createdAt: d.createdAt }));
    fs.writeFileSync(DECKS_FILE, JSON.stringify({ decks: out }, null, 0));
  } catch {
    /* best effort */
  }
}

function deckById(id) {
  return decks.get(id) || null;
}

/** The shared library, as the dashboard sees it.
 *
 * Decks with no slides are left out — an empty "Built-in slides" entry is noise
 * now that importing is optional. Files dropped into ./slides (or written by
 * `npm run import-slides`) reappear as the built-in deck. */
function deckList() {
  return [...decks.values()]
    .filter((d) => d.files.length > 0)
    .sort((a, b) => (a.builtin ? -1 : b.builtin ? 1 : a.createdAt - b.createdAt))
    .map((d) => ({ id: d.id, name: d.name, slides: d.files.length, builtin: !!d.builtin }));
}

async function importDeck(name, buffer) {
  let pdf;
  try {
    ({ pdf } = await import('pdf-to-img'));
  } catch {
    throw new Error('PDF rendering is unavailable here (pdf-to-img failed to load)');
  }

  const id = newDeckId();
  const dir = path.join(DECKS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });

  let doc;
  try {
    doc = await pdf(new Uint8Array(buffer), { scale: 2 });
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`could not read that PDF (${err.message})`);
  }

  const written = [];
  try {
    for await (const page of doc) {
      if (written.length >= MAX_SLIDES) throw new Error(`that PDF has more than ${MAX_SLIDES} pages`);
      const file = `${String(written.length + 1).padStart(3, '0')}.png`;
      fs.writeFileSync(path.join(dir, file), page);
      written.push(file);
    }
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  if (!written.length) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error('that PDF had no pages');
  }

  const clean = String(name || '').trim().slice(0, 60);
  decks.set(id, {
    id,
    name: clean || `Deck ${decks.size}`,
    dir,
    builtin: false,
    files: written,
    createdAt: Date.now(),
  });
  saveDecksSoonNow();
  return decks.get(id);
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** code -> { code, name, deckId, slide, question, students, ... } */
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
    deckId: null, // no deck chosen yet — the dashboard prompts for one
    slide: 0,
    question: null,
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

function deserializeQuestion(v) {
  if (!v || typeof v !== 'object') return null;
  if (!QUESTION_TYPES.has(v.type)) return null;
  const answers = new Map();
  for (const [tok, val] of Object.entries(v.answers || {})) {
    if (typeof val === 'string' || typeof val === 'number') answers.set(tok, val);
    else if (Array.isArray(val)) answers.set(tok, val.map(Number).filter(Number.isInteger));
  }
  return {
    id: typeof v.id === 'string' ? v.id : crypto.randomUUID(),
    type: v.type,
    prompt: typeof v.prompt === 'string' ? v.prompt.slice(0, 200) : '',
    options: Array.isArray(v.options) ? v.options.slice(0, MAX_OPTIONS).map((o) => String(o).slice(0, 120)) : [],
    open: v.open === true,
    answers,
    createdAt: Number(v.createdAt) || Date.now(),
  };
}

function loadSessions() {
  try {
    const j = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const [code, v] of Object.entries(j.sessions || {})) {
      if (!v || typeof v !== 'object') continue;
      sessions.set(code, {
        code,
        name: typeof v.name === 'string' ? v.name : 'Session',
        deckId: decks.has(v.deckId) ? v.deckId : null,
        slide: Number.isFinite(v.slide) ? v.slide : 0,
        question: deserializeQuestion(v.question),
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
          deckId: s.deckId,
          slide: s.slide,
          question: s.question
            ? {
                id: s.question.id,
                type: s.question.type,
                prompt: s.question.prompt,
                options: s.question.options,
                open: s.question.open,
                answers: Object.fromEntries(s.question.answers),
                createdAt: s.question.createdAt,
              }
            : null,
          createdAt: s.createdAt,
          lastSeenAt: s.lastSeenAt,
        };
      }
      fs.writeFileSync(SESSIONS_FILE, JSON.stringify({ sessions: out }));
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

function sessionFiles(s) {
  const d = deckById(s.deckId);
  return d ? d.files : [];
}

function clampSlide(s, i) {
  const n = sessionFiles(s).length;
  if (!Number.isFinite(i)) return 0;
  return Math.max(0, Math.min(Math.max(0, n - 1), Math.trunc(i)));
}

/** Live results for a question, shaped per type. */
function resultsFor(q) {
  const answered = q.answers.size;
  if (q.type === 'comprehension') {
    let ok = 0;
    let no = 0;
    for (const v of q.answers.values()) v === 'no' ? no++ : ok++;
    return { ok, no, answered };
  }
  if (q.type === 'mcq') {
    const counts = q.options.map(() => 0);
    for (const v of q.answers.values()) {
      const i = Number(v);
      if (Number.isInteger(i) && i >= 0 && i < counts.length) counts[i]++;
    }
    return { counts, answered };
  }
  if (q.type === 'multi') {
    // One student can tick several options, so these counts do not sum to the
    // number of students. Bars should be scaled against `answered`, not the sum.
    const counts = q.options.map(() => 0);
    for (const v of q.answers.values()) {
      for (const i of Array.isArray(v) ? v : []) if (counts[i] !== undefined) counts[i]++;
    }
    return { counts, answered };
  }
  if (q.type === 'number') {
    const nums = [...q.answers.values()].map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    const sum = nums.reduce((a, b) => a + b, 0);
    const mid = Math.floor(nums.length / 2);
    return {
      answered,
      count: nums.length,
      mean: nums.length ? sum / nums.length : null,
      median: nums.length ? (nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2) : null,
      min: nums.length ? nums[0] : null,
      max: nums.length ? nums[nums.length - 1] : null,
      values: nums,
    };
  }
  // freetext
  return { answered, items: [...q.answers.values()].map(String) };
}

function presenterSnapshot(s, req) {
  const files = sessionFiles(s);
  const q = s.question;
  return {
    type: 'state',
    session: { code: s.code, name: s.name, deckId: s.deckId },
    joinUrl: req ? sessionUrl(req, s.code) : undefined,
    decks: deckList(),
    // Tells the dashboard whether uploaded decks outlive this server.
    persist: gitEnabled() ? 'git' : 'local',
    slide: s.slide,
    slideCount: files.length,
    files,
    students: activeStudentCount(s),
    question: q
      ? {
          id: q.id,
          type: q.type,
          prompt: q.prompt,
          options: q.options,
          open: q.open,
          results: resultsFor(q),
        }
      : null,
  };
}

function studentSnapshot(s) {
  const q = s.question;
  const files = sessionFiles(s);
  // Students may look back over what they have been shown, not ahead: only the
  // slides reached so far are sent, and the slide route enforces the same rule.
  const reached = files.length ? Math.max(1, Math.min(files.length, s.slide + 1)) : 0;
  return {
    type: 'state',
    slide: s.slide,
    slideCount: files.length,
    deckId: reached ? s.deckId : null,
    files: files.slice(0, reached),
    // Students only see a question once it is open, so an unopened MCQ is not
    // readable in advance.
    question: q && q.open ? { id: q.id, type: q.type, prompt: q.prompt, options: q.options } : null,
  };
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

function baseUrlFor(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function sessionUrl(req, code) {
  return `${baseUrlFor(req)}/s/${code}`;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

// Read a query parameter from the RAW query string. Express's parser and
// URLSearchParams both decode `+` as a space, which corrupts a key like `a+b=`.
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

function cookieValue(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

// Stateless presenter token: an HMAC of the key, so a cookie survives a restart
// and there is no server-side session table to lose.
function presenterToken() {
  if (!PRESENTER_KEY) return '';
  return crypto.createHmac('sha256', PRESENTER_KEY).update('lfm-presenter-v1').digest('base64url');
}

function presenterAllowed(req) {
  if (!PRESENTER_KEY) return true;
  if (safeEqual(cookieValue(req, COOKIE), presenterToken())) return true;
  if (safeEqual(req.headers['x-presenter-key'], PRESENTER_KEY)) return true;
  // Kept for scripts (verify-live, curl). The UI never builds a URL like this.
  return safeEqual(rawQueryParam(req, 'key'), PRESENTER_KEY);
}

function secureCookie(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https' ? '; Secure' : '';
}

function sessionFromRequest(req) {
  const code = rawQueryParam(req, 's').toUpperCase();
  return sessions.get(code) || null;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

app.get('/', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
app.get('/s/:code', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

// Not signed in -> the login card (the "popup"). Signed in -> chooser or
// dashboard, depending on whether a session was named.
app.get('/present', (req, res) => {
  if (!presenterAllowed(req)) return res.sendFile(path.join(PRESENTER_DIR, 'login.html'));
  const page = rawQueryParam(req, 's') ? 'present.html' : 'sessions.html';
  res.sendFile(path.join(PRESENTER_DIR, page));
});

app.get('/present.css', (_req, res) => res.sendFile(path.join(PRESENTER_DIR, 'present.css')));

app.post('/api/login', (req, res) => {
  if (!PRESENTER_KEY) return res.json({ ok: true, open: true });
  const key = req.body && req.body.key;
  if (!safeEqual(key, PRESENTER_KEY)) {
    return res.status(401).json({ error: 'That key was not accepted.' });
  }
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=${presenterToken()}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${COOKIE_TTL_S}${secureCookie(req)}`,
  );
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secureCookie(req)}`);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Sessions API
// ---------------------------------------------------------------------------

app.get('/api/sessions', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const list = [...sessions.values()]
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .map((s) => ({
      code: s.code,
      name: s.name,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      present: activeStudentCount(s),
      slide: s.slide,
      slides: sessionFiles(s).length,
      deckId: s.deckId,
      url: sessionUrl(req, s.code),
    }));
  res.json({ sessions: list, decks: deckList() });
});

app.post('/api/sessions', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const s = createSession(req.body && req.body.name);
  console.log(`  session created — ${s.name} (${s.code})`);
  res.json({ code: s.code, name: s.name, url: sessionUrl(req, s.code) });
});

app.delete('/api/sessions/:code', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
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
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const s = sessionFromRequest(req);
  if (!s) return res.status(404).json({ error: 'no such session' });
  s.lastSeenAt = Date.now();
  res.json(presenterSnapshot(s, req));
});

// ---------------------------------------------------------------------------
// Decks API
// ---------------------------------------------------------------------------

app.get('/api/decks', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  res.json({ decks: deckList() });
});

app.post('/api/decks', express.raw({ type: 'application/pdf', limit: MAX_UPLOAD }), async (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 8) {
    return res.status(400).json({ error: 'send the PDF as the request body with content-type application/pdf' });
  }
  try {
    const deck = await importDeck(rawQueryParam(req, 'name'), req.body);
    console.log(`  deck added — ${deck.name} (${deck.files.length} slides)`);

    // Mirror the library to git, so an uploaded deck outlives an ephemeral disk.
    let saved = null;
    let gitProblem = null;
    try {
      const r = await syncDecks(DECKS_DIR, `Add deck: ${deck.name}`);
      if (r.skipped) console.log(`  git: skipped (${r.skipped})`);
      else {
        saved = r.commit;
        console.log(`  git: committed ${r.added} files as ${r.commit.slice(0, 7)}`);
      }
    } catch (err) {
      gitProblem = err.message;
      console.error(`  git: commit failed — ${err.message}`);
    }

    res.json({ id: deck.id, name: deck.name, slides: deck.files.length, saved, gitProblem });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/decks/:id', async (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const id = String(req.params.id || '');
  const d = deckById(id);
  if (!d) return res.status(404).json({ error: 'no such deck' });
  if (d.builtin) return res.status(400).json({ error: 'the built-in deck cannot be deleted' });
  const inUse = [...sessions.values()].filter((s) => s.deckId === id).length;
  decks.delete(id);
  fs.rmSync(d.dir, { recursive: true, force: true });
  // Anything that was using it goes back to "no deck chosen", so the dashboard
  // asks for one again rather than silently showing the placeholders.
  for (const s of sessions.values()) {
    if (s.deckId === id) {
      s.deckId = null;
      s.slide = 0;
      s.question = null;
    }
  }
  saveDecksSoonNow();
  saveSoon();
  broadcastAll();

  let saved = null;
  let gitProblem = null;
  try {
    const r = await syncDecks(DECKS_DIR, `Remove deck: ${d.name}`);
    if (r.skipped) console.log(`  git: skipped (${r.skipped})`);
    else saved = r.commit;
  } catch (err) {
    gitProblem = err.message;
    console.error(`  git: commit failed — ${err.message}`);
  }

  res.json({ ok: true, wasInUseBy: inUse, saved, gitProblem });
});

// ---------------------------------------------------------------------------
// QR
// ---------------------------------------------------------------------------

app.get('/api/qr.png', async (req, res) => {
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
// Slide images
// ---------------------------------------------------------------------------

app.get('/slides/:deckId/:file', (req, res) => {
  const deck = deckById(String(req.params.deckId));
  if (!deck) return res.status(404).end();
  const name = path.basename(req.params.file);
  if (!deck.files.includes(name)) return res.status(404).end();

  // Anyone can re-read slides the class has already been shown, but not run
  // ahead of it: without the presenter cookie, only slides up to the furthest
  // point any session has reached are served.
  if (!presenterAllowed(req)) {
    const index = deck.files.indexOf(name) + 1;
    let reached = 0;
    for (const s of sessions.values()) {
      if (s.deckId === deck.id) reached = Math.max(reached, s.slide + 1);
    }
    if (index > reached) return res.status(404).end();
  }

  const full = path.join(deck.dir, name);
  if (!fs.existsSync(full)) return res.status(404).end();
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

function broadcastSession(code) {
  broadcastPresenters(code);
  broadcastStudents(code);
}

function joinError(ws, reason) {
  send(ws, { type: 'error', error: reason });
  try { ws.close(1008, reason); } catch { /* ignore */ }
}

/** Apply a presenter "question" action to a session.
 *
 * The question's own fields travel NESTED under `question`, never at the top
 * level. A top-level `type` would collide with the message's own `type` key, and
 * in an object literal a duplicate key silently wins — which cost us a whole
 * feature once already.
 */
function applyQuestion(s, msg) {
  const action = String(msg.action || '');
  const spec = msg.question && typeof msg.question === 'object' ? msg.question : {};
  const promptOf = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
  const optionsOf = (v) =>
    Array.isArray(v) ? v.slice(0, MAX_OPTIONS).map((o) => String(o).slice(0, 120)).filter((o) => o.trim()) : [];

  if (action === 'clear') {
    s.question = null;
    return true;
  }

  if (action === 'create') {
    s.question = {
      id: crypto.randomUUID(),
      type: QUESTION_TYPES.has(spec.type) ? spec.type : 'comprehension',
      prompt: promptOf(spec.prompt),
      options: optionsOf(spec.options),
      open: false,
      answers: new Map(),
      createdAt: Date.now(),
    };
    return true;
  }

  if (!s.question) return false;

  if (action === 'update') {
    if (typeof spec.prompt === 'string') s.question.prompt = promptOf(spec.prompt);
    if (Array.isArray(spec.options)) {
      const next = optionsOf(spec.options);
      // Dropping options invalidates answers that point at them.
      if (next.length !== s.question.options.length) {
        s.question.options = next;
        for (const [tok, val] of s.question.answers) {
          if (Array.isArray(val)) {
            const kept = val.filter((i) => Number.isInteger(i) && i < next.length);
            if (kept.length) s.question.answers.set(tok, kept);
            else s.question.answers.delete(tok);
          } else {
            const i = Number(val);
            if (!Number.isInteger(i) || i >= next.length) s.question.answers.delete(tok);
          }
        }
      }
    }
    return true;
  }

  if (action === 'open' || action === 'close') {
    s.question.open = action === 'open';
    return true;
  }

  return false;
}

/** Store a student's answer, validating it against the open question. */
function applyAnswer(s, token, msg) {
  const q = s.question;
  if (!q || !q.open) return false;
  if (msg.questionId && msg.questionId !== q.id) return false; // stale page

  const value = msg.value;

  if (q.type === 'comprehension') {
    if (value !== 'ok' && value !== 'no' && value !== null) return false;
    if (value === null) q.answers.delete(token);
    else q.answers.set(token, value);
    return true;
  }
  if (q.type === 'multi') {
    // The whole payload is rejected if any pick is out of range, so a bad
    // message can never silently half-apply.
    if (!Array.isArray(value)) return false;
    const picks = [...new Set(value.map(Number))].sort((a, b) => a - b);
    if (picks.some((i) => !Number.isInteger(i) || i < 0 || i >= q.options.length)) return false;
    if (!picks.length) q.answers.delete(token);
    else q.answers.set(token, picks);
    return true;
  }
  if (q.type === 'mcq') {
    const i = Number(value);
    if (!Number.isInteger(i) || i < 0 || i >= q.options.length) return false;
    q.answers.set(token, i);
    return true;
  }
  if (q.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return false;
    q.answers.set(token, n);
    return true;
  }
  // freetext
  if (typeof value !== 'string') return false;
  const text = value.trim().slice(0, MAX_TEXT);
  if (!text) q.answers.delete(token);
  else q.answers.set(token, text);
  return true;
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

    case 'answer': {
      if (meta.role !== 'student' || !meta.token) break;
      const s = sessions.get(meta.session);
      if (!s) break;
      s.students.set(meta.token, Date.now());
      s.lastSeenAt = Date.now();
      if (applyAnswer(s, meta.token, msg)) {
        saveSoon();
        broadcastPresenters(s.code);
      }
      break;
    }

    case 'question': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      if (applyQuestion(s, msg)) {
        s.lastSeenAt = Date.now();
        saveSoon();
        broadcastSession(s.code);
      }
      break;
    }

    case 'set-deck': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      const id = String(msg.deckId || '');
      if (!decks.has(id) || id === s.deckId) break;
      s.deckId = id;
      s.slide = 0;
      s.question = null; // answers belong to the old deck's question
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastSession(s.code);
      break;
    }

    case 'goto': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      const next = clampSlide(s, msg.index);
      if (next === s.slide) break;
      s.slide = next;
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastSession(s.code);
      break;
    }

    case 'reset': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      s.question = null;
      s.slide = 0;
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastSession(s.code);
      break;
    }
  }
}

wss.on('connection', (ws, req) => {
  // The presenter cookie rides on the handshake automatically; ?key= is accepted
  // too, for scripts.
  const authorized =
    !PRESENTER_KEY ||
    safeEqual(cookieValue(req, COOKIE), presenterToken()) ||
    safeEqual(rawQueryParam(req, 'key'), PRESENTER_KEY);
  clients.set(ws, { role: null, token: null, session: null, req, authorized });
  ws.on('message', (raw) => handle(ws, raw));
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

setInterval(() => broadcastPresenters(), 5000);

setInterval(() => {
  const cutoff = Date.now() - 30 * 60_000;
  for (const s of sessions.values()) {
    for (const [t, seen] of s.students) if (seen < cutoff) s.students.delete(t);
  }
  pruneSessions();
}, 60_000);

// Watch the built-in deck so imported slides show up without a restart.
try {
  fs.watch(SLIDES_DIR, { persistent: false }, () => {
    refreshDecks();
    for (const s of sessions.values()) s.slide = clampSlide(s, s.slide);
    broadcastAll();
  });
} catch {
  /* ignore */
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

loadDecks();
loadSessions();
server.listen(PORT, () => {
  console.log(`\n  CS 2200 Lab Feedback Meter`);
  console.log(`  presenter http://localhost:${PORT}/present${PRESENTER_KEY ? '  (key required)' : ''}`);
  console.log(`  decks     ${deckList().length} in the library`);
  console.log(`  sessions  ${sessions.size} saved\n`);
});
