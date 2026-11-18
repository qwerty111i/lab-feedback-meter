// CS 2200 Lab Feedback Meter — anonymous audience response for live labs.
//
// One process: student page, presenter pages, slide images, and the WebSockets
// that stream state to each session's presenter.
//
// Model
//   sessions  several TAs each own one; own slide position, deck choice,
//             question and answers
//   decks     a shared library. One built-in deck (./slides, committed) plus
//             uploaded PDFs kept under decks/. Each session picks one.
//   presets   a shared question plan per deck: a question for any slide, which
//             asks itself on arrival and stops when the class moves on. Saved
//             beside the decks, so they reach every TA through the same mirror.
//   questions a live moment: the TA composes a question, opens it, students
//             answer, the TA closes it. A new question clears the last.
//             Types: comprehension | mcq | multi | freetext | number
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
const PRESETS_FILE = path.join(DECKS_DIR, 'presets.json');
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
// Question presets (several named ones per deck)
// ---------------------------------------------------------------------------

/** deckId -> Map<presetId, { id, name, questions: Map<slideIndex, spec>, updatedAt }>
 *
 * A preset is a named plan for one deck: a question for any of its slides. A
 * deck can carry several, so a TA can keep variants ("Week 1", "Week 2") or file
 * someone else's questions beside their own. The deck is part of the identity
 * because slide numbers only mean something alongside the deck they belong to.
 * Presets hold no answers, so sessions never inherit another room's responses. */
const deckPresets = new Map();

function presetIdTaken(id) {
  for (const list of deckPresets.values()) if (list.has(id)) return true;
  return false;
}

function newPresetId() {
  for (;;) {
    let id = '';
    for (let i = 0; i < CODE_LEN; i++) id += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!presetIdTaken(id)) return id;
  }
}

/** Reduce a stored/sent question to the parts a preset may keep.
 *
 * Returns null for anything unusable, so a corrupt presets.json entry is
 * dropped rather than becoming a half-valid question. Options only survive for
 * the two option-based types; they mean nothing to the others. */
function cleanPresetQuestion(v) {
  if (!v || typeof v !== 'object') return null;
  if (!QUESTION_TYPES.has(v.type)) return null;
  const optionBased = v.type === 'mcq' || v.type === 'multi';
  return {
    type: v.type,
    prompt: typeof v.prompt === 'string' ? v.prompt.slice(0, 200) : '',
    options: optionBased && Array.isArray(v.options)
      ? v.options.slice(0, MAX_OPTIONS).map((o) => String(o).slice(0, 120)).filter((o) => o.trim())
      : [],
  };
}

function readPresetQuestions(raw) {
  const questions = new Map();
  for (const [k, spec] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const slide = Math.trunc(Number(k));
    if (!Number.isInteger(slide) || slide < 0) continue;
    const clean = cleanPresetQuestion(spec);
    if (clean) questions.set(slide, clean);
  }
  return questions;
}

function loadPresets() {
  let j;
  try {
    j = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8'));
  } catch {
    return; // no presets yet
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return;

  if (j.decks && typeof j.decks === 'object' && !Array.isArray(j.decks)) {
    for (const [deckId, v] of Object.entries(j.decks)) {
      if (!deckId || !v || typeof v !== 'object') continue;
      const list = new Map();
      for (const p of Array.isArray(v.presets) ? v.presets : []) {
        if (!p || typeof p.id !== 'string' || !p.id || list.has(p.id) || presetIdTaken(p.id)) continue;
        const name = typeof p.name === 'string' ? p.name.trim().slice(0, 60) : '';
        if (!name) continue;
        list.set(p.id, {
          id: p.id,
          name,
          questions: readPresetQuestions(p.questions),
          updatedAt: Number(p.updatedAt) || Date.now(),
        });
      }
      if (list.size) deckPresets.set(deckId, list);
    }
    return;
  }

  // The previous build kept exactly one unnamed plan per deck. Keep its work as
  // "Preset 1" rather than dropping questions someone already wrote.
  if (j.plans && typeof j.plans === 'object' && !Array.isArray(j.plans)) {
    let migrated = false;
    for (const [deckId, v] of Object.entries(j.plans)) {
      if (!deckId || !v || typeof v !== 'object') continue;
      const questions = readPresetQuestions(v.questions);
      const id = newPresetId();
      deckPresets.set(deckId, new Map([[
        id,
        { id, name: 'Preset 1', questions, updatedAt: Number(v.updatedAt) || Date.now() },
      ]]));
      migrated = true;
    }
    if (migrated) savePresetsNow();
  }
}

function savePresetsNow() {
  try {
    fs.mkdirSync(DECKS_DIR, { recursive: true });
    const out = {};
    for (const [deckId, list] of deckPresets) {
      if (!list.size) continue;
      out[deckId] = {
        presets: [...list.values()]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((p) => ({
            id: p.id,
            name: p.name,
            updatedAt: p.updatedAt,
            questions: Object.fromEntries([...p.questions].sort((a, b) => a[0] - b[0])),
          })),
      };
    }
    fs.writeFileSync(PRESETS_FILE, JSON.stringify({ decks: out }, null, 0));
  } catch {
    /* best effort */
  }
}

function presetsForDeck(deckId) {
  return deckPresets.get(String(deckId || '')) || null;
}

function presetById(deckId, presetId) {
  const list = presetsForDeck(deckId);
  return list ? list.get(String(presetId || '')) || null : null;
}

function presetQuestion(deckId, presetId, slide) {
  const p = presetById(deckId, presetId);
  return p ? p.questions.get(slide) || null : null;
}

function setPresetQuestion(deckId, presetId, slide, spec) {
  const p = presetById(deckId, presetId);
  if (!p) return false;
  p.questions.set(slide, spec);
  p.updatedAt = Date.now();
  savePresetsNow();
  return true;
}

function dropPresetQuestion(deckId, presetId, slide) {
  const p = presetById(deckId, presetId);
  if (!p || !p.questions.has(slide)) return false;
  p.questions.delete(slide);
  p.updatedAt = Date.now();
  savePresetsNow();
  return true;
}

function createPreset(deckId, name) {
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) return null;
  const id = newPresetId();
  const p = { id, name: clean, questions: new Map(), updatedAt: Date.now() };
  let list = presetsForDeck(deckId);
  if (!list) {
    list = new Map();
    deckPresets.set(String(deckId), list);
  }
  list.set(id, p);
  savePresetsNow();
  return p;
}

function removePreset(deckId, presetId) {
  const list = presetsForDeck(deckId);
  const p = list ? list.get(String(presetId || '')) : null;
  if (!p) return null;
  list.delete(p.id);
  if (!list.size) deckPresets.delete(String(deckId));
  savePresetsNow();
  return p;
}

function renamePreset(deckId, presetId, name) {
  const p = presetById(deckId, presetId);
  const clean = String(name || '').trim().slice(0, 60);
  if (!p || !clean) return null;
  p.name = clean;
  p.updatedAt = Date.now();
  savePresetsNow();
  return p;
}

/** The newest preset for a deck — what a session starts on when it picks a deck. */
function latestPresetId(deckId) {
  const list = presetsForDeck(deckId);
  if (!list || !list.size) return null;
  let best = null;
  for (const p of list.values()) if (!best || p.updatedAt > best.updatedAt) best = p;
  return best.id;
}

/** Every preset, flat, as the dashboard sees it. The client groups by deck. */
function presetList() {
  const out = [];
  for (const [deckId, list] of deckPresets) {
    const d = deckById(deckId);
    for (const p of list.values()) {
      out.push({
        deckId,
        deckName: d ? d.name : null,
        slides: d ? d.files.length : 0,
        id: p.id,
        name: p.name,
        questions: p.questions.size,
        updatedAt: p.updatedAt,
      });
    }
  }
  return out.sort(
    (a, b) =>
      String(a.deckName || a.deckId).localeCompare(String(b.deckName || b.deckId)) ||
      a.name.localeCompare(b.name),
  );
}

/** A live question made from a preset entry. `fromPlan` lets navigation close it
 *  when the class moves on, without touching ad-hoc questions. */
function questionFromSpec(spec, open) {
  return {
    id: crypto.randomUUID(),
    type: spec.type,
    prompt: spec.prompt,
    options: spec.options.slice(),
    open,
    answers: new Map(),
    createdAt: Date.now(),
    fromPlan: true,
  };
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
    editing: false, // true while a TA is planning a preset's questions
    presetId: null, // which named preset this session runs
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
    fromPlan: v.fromPlan === true,
  };
}

function loadSessions() {
  try {
    const j = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const [code, v] of Object.entries(j.sessions || {})) {
      if (!v || typeof v !== 'object') continue;
      const deckId = decks.has(v.deckId) ? v.deckId : null;
      const wanted = typeof v.presetId === 'string' ? v.presetId : null;
      sessions.set(code, {
        code,
        name: typeof v.name === 'string' ? v.name : 'Session',
        deckId,
        slide: Number.isFinite(v.slide) ? v.slide : 0,
        question: deserializeQuestion(v.question),
        // A saved preset may have been deleted while the app was down.
        presetId: presetById(deckId, wanted) ? wanted : latestPresetId(deckId),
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
          presetId: s.presetId,
          question: s.question
            ? {
                id: s.question.id,
                type: s.question.type,
                prompt: s.question.prompt,
                options: s.question.options,
                open: s.question.open,
                answers: Object.fromEntries(s.question.answers),
                createdAt: s.question.createdAt,
                fromPlan: s.question.fromPlan === true,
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
    presets: presetList(),
    editing: !!s.editing,
    presetId: s.presetId || null,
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

/** Push the shared library (decks and presets, which live side by side) to git.
 *  Never throws: a git problem is reported to the dashboard, not swallowed. */
async function mirrorLibrary(message) {
  try {
    const r = await syncDecks(DECKS_DIR, message);
    if (r.skipped) {
      console.log(`  git: skipped (${r.skipped})`);
      return { saved: null, gitProblem: null };
    }
    console.log(`  git: committed ${r.added} files as ${r.commit.slice(0, 7)}`);
    return { saved: r.commit, gitProblem: null };
  } catch (err) {
    console.error(`  git: commit failed — ${err.message}`);
    return { saved: null, gitProblem: err.message };
  }
}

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
    const { saved, gitProblem } = await mirrorLibrary(`Add deck: ${deck.name}`);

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
  // The deck's presets go with it: their slide numbers no longer mean anything.
  deckPresets.delete(id);
  savePresetsNow();
  // Anything that was using it goes back to "no deck chosen", so the dashboard
  // asks for one again rather than silently showing the placeholders.
  for (const s of sessions.values()) {
    if (s.deckId === id) {
      s.deckId = null;
      s.slide = 0;
      s.question = null;
      s.editing = false;
      s.presetId = null;
    }
  }
  saveDecksSoonNow();
  saveSoon();
  broadcastAll();

  const { saved, gitProblem } = await mirrorLibrary(`Remove deck: ${d.name}`);

  res.json({ ok: true, wasInUseBy: inUse, saved, gitProblem });
});

// ---------------------------------------------------------------------------
// Presets API
// ---------------------------------------------------------------------------

app.get('/api/presets', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  res.json({ presets: presetList() });
});

app.post('/api/presets/:deckId', async (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const deck = deckById(String(req.params.deckId || ''));
  if (!deck || !deck.files.length) return res.status(400).json({ error: 'no such deck' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  // Names are how TAs tell variants apart, so they must not collide on a deck.
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
  if (!name) return res.status(400).json({ error: 'give the preset a name' });
  const list = presetsForDeck(deck.id);
  if (list && [...list.values()].some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    return res.status(400).json({ error: 'that deck already has a preset with that name' });
  }

  const p = createPreset(deck.id, name);
  console.log(`  preset added — ${deck.name} / ${p.name}`);
  broadcastPresenters();
  const { saved, gitProblem } = await mirrorLibrary(`Add question preset: ${deck.name} / ${p.name}`);
  res.json({ preset: { id: p.id, name: p.name, questions: 0 }, saved, gitProblem });
});

/** Save one slide's question into a preset (autosaved while editing).
 *
 * Writing the preset also refreshes any editing session looking at that slide,
 * so the dashboard never shows text the preset does not have. No git commit
 * here: typing would otherwise make one commit per pause. Leaving edit mode,
 * renaming, or deleting commits the whole preset once. */
app.put('/api/presets/:deckId/:presetId/:slide', (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const deck = deckById(String(req.params.deckId || ''));
  if (!deck || !deck.files.length) return res.status(400).json({ error: 'no such deck' });
  const preset = presetById(deck.id, req.params.presetId);
  if (!preset) return res.status(404).json({ error: 'no such preset' });
  const slide = Math.trunc(Number(req.params.slide));
  if (!Number.isInteger(slide) || slide < 0 || slide >= deck.files.length) {
    return res.status(400).json({ error: 'no such slide in that deck' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (body.question == null) {
    dropPresetQuestion(deck.id, preset.id, slide);
  } else {
    const spec = cleanPresetQuestion(body.question);
    if (!spec) return res.status(400).json({ error: 'that question is not valid' });
    setPresetQuestion(deck.id, preset.id, slide, spec);
  }

  // Keep every editing session on this slide in step with the preset it just
  // wrote, so a broadcast can never show stale text in the composer.
  for (const s of sessions.values()) {
    if (!s.editing || s.deckId !== deck.id || s.presetId !== preset.id || s.slide !== slide) continue;
    const spec = presetQuestion(deck.id, preset.id, slide);
    if (!spec) {
      s.question = null;
    } else if (s.question && s.question.fromPlan) {
      s.question.type = spec.type;
      s.question.prompt = spec.prompt;
      s.question.options = spec.options.slice();
      s.question.open = false;
      s.question.answers.clear();
    } else {
      s.question = questionFromSpec(spec, false);
    }
  }
  broadcastPresenters();
  res.json({ ok: true, questions: preset.questions.size });
});

app.patch('/api/presets/:deckId/:presetId', async (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const deck = deckById(String(req.params.deckId || ''));
  const preset = deck ? presetById(deck.id, req.params.presetId) : null;
  if (!deck || !preset) return res.status(404).json({ error: 'no such preset' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
  if (!name) return res.status(400).json({ error: 'give the preset a name' });
  const list = presetsForDeck(deck.id);
  if ([...list.values()].some((p) => p.id !== preset.id && p.name.toLowerCase() === name.toLowerCase())) {
    return res.status(400).json({ error: 'that deck already has a preset with that name' });
  }
  const oldName = preset.name;
  renamePreset(deck.id, preset.id, name);
  broadcastPresenters();
  const { saved, gitProblem } = await mirrorLibrary(`Rename question preset: ${deck.name} / ${oldName} → ${name}`);
  res.json({ ok: true, saved, gitProblem });
});

app.delete('/api/presets/:deckId/:presetId', async (req, res) => {
  if (!presenterAllowed(req)) return res.status(401).json({ error: 'not signed in' });
  const deckId = String(req.params.deckId || '');
  const deck = deckById(deckId);
  const preset = deck ? presetById(deckId, req.params.presetId) : null;
  if (!deck || !preset) return res.status(404).json({ error: 'no such preset' });
  removePreset(deckId, preset.id);
  console.log(`  preset removed — ${deck.name} / ${preset.name}`);

  // Sessions running it fall back to the deck's newest remaining preset.
  for (const s of sessions.values()) {
    if (s.presetId !== preset.id) continue;
    s.presetId = latestPresetId(deckId);
    if (s.editing) {
      s.question = null;
      arriveAtSlide(s, { ask: false });
    }
  }
  broadcastPresenters();
  const { saved, gitProblem } = await mirrorLibrary(`Remove question preset: ${deck.name} / ${preset.name}`);
  res.json({ ok: true, saved, gitProblem });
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
    // In edit mode the composer IS the preset, so clearing it removes this
    // slide's question instead of just the live copy.
    if (s.editing && s.deckId && s.presetId) dropPresetQuestion(s.deckId, s.presetId, s.slide);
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
    // A preset question opens by arriving on its slide, never by hand while
    // planning: a stray click must not put a half-written question on screens.
    if (s.editing && action === 'open') return false;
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

/** Place the question that belongs to the slide the session just arrived on.
 *
 * A preset question is cleared the moment the class leaves its slide: if the
 * next slide has none, the card and results empty rather than showing a stale
 * question. Ad-hoc questions (asked by hand) are deliberately left alone, so the
 * manual workflow still works as before. */
function arriveAtSlide(s, { ask }) {
  if (s.question && s.question.fromPlan) s.question = null;
  const spec = presetQuestion(s.deckId, s.presetId, s.slide);
  if (spec) {
    s.question = questionFromSpec(spec, ask);
  } else if (s.editing) {
    // The composer shows this slide's preset; the last question is not it.
    s.question = null;
  }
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

    case 'edit-plan': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      const on = msg.on === true;
      if (on === !!s.editing) break;
      s.editing = on;
      // Start from the selected preset's question for this slide, not whatever
      // was live before.
      s.question = null;
      arriveAtSlide(s, { ask: false });
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastSession(s.code);
      // The whole editing session lands as one commit, not one per keystroke.
      if (!on) {
        const deckName = deckById(s.deckId)?.name || s.deckId || 'deck';
        const p = presetById(s.deckId, s.presetId);
        if (p) void mirrorLibrary(`Update question preset: ${deckName} / ${p.name}`);
      }
      break;
    }

    case 'select-preset': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      const p = presetById(s.deckId, msg.presetId);
      if (!p || p.id === s.presetId) break;
      s.presetId = p.id;
      // While planning, show the newly chosen preset's question for this slide.
      if (s.editing) {
        s.question = null;
        arriveAtSlide(s, { ask: false });
      }
      s.lastSeenAt = Date.now();
      saveSoon();
      broadcastSession(s.code);
      break;
    }

    case 'set-deck': {
      if (meta.role !== 'presenter') break;
      const s = sessions.get(meta.session);
      if (!s) break;
      const id = String(msg.deckId || '');
      if (!decks.has(id) || id === s.deckId) break;
      s.deckId = id;
      s.presetId = latestPresetId(id); // sessions start on the newest preset
      s.slide = 0;
      s.question = null; // answers belong to the old deck's question
      // Editing survives a deck switch: the preset being edited is the new deck's.
      arriveAtSlide(s, { ask: !s.editing });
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
      arriveAtSlide(s, { ask: !s.editing });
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
      // A reset is a deliberate clean slate: show the first slide's preset
      // question, but do not open it, even when there is one.
      if (s.editing) {
        const spec = presetQuestion(s.deckId, s.presetId, 0);
        if (spec) s.question = questionFromSpec(spec, false);
      }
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
loadPresets();
loadSessions();
server.listen(PORT, () => {
  console.log(`\n  CS 2200 Lab Feedback Meter`);
  console.log(`  presenter http://localhost:${PORT}/present${PRESENTER_KEY ? '  (key required)' : ''}`);
  console.log(`  decks     ${deckList().length} in the library`);
  console.log(`  presets   ${presetList().length} saved`);
  console.log(`  sessions  ${sessions.size} saved\n`);
});
