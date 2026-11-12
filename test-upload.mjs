// The deck library: who may upload, what is rejected, and what deleting does.
//
//   npm run test:upload

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { makeDeckPdf, writeSlides } from './test-helpers.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4100 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'upload-test+key=';
const TMP = path.join(os.tmpdir(), `lfm-decks-${process.pid}`);
const SLIDES = path.join(TMP, 'slides');
const DECKS = path.join(TMP, 'decks');
const DATA = path.join(TMP, 'data');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) failures++;
};

writeSlides(SLIDES, 3); // so there is a built-in deck to protect

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: DATA,
    DECKS_DIR: DECKS,
    SLIDES_DIR: SLIDES,
    PRESENTER_KEY: KEY,
  },
  stdio: 'ignore',
});

let cookie = '';
const authed = (opts = {}) => ({ ...opts, headers: { ...(opts.headers || {}), cookie } });

async function status(p, opts) {
  try {
    return (await fetch(BASE + p, { redirect: 'manual', ...opts })).status;
  } catch {
    return 0;
  }
}

async function waitForServer(ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(`${BASE}/`)).ok) return true;
    } catch { /* not up yet */ }
    await sleep(150);
  }
  return false;
}

const decks = async () => (await (await fetch(`${BASE}/api/decks`, { headers: { cookie } })).json()).decks;
const upload = async (buf, name) =>
  fetch(`${BASE}/api/decks?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/pdf' },
    body: buf,
  });

function presenterSocket() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { cookie } });
  const msgs = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    msgs.push(m);
    for (const w of waiters.slice()) {
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
    }
  });
  ws.on('error', () => {});
  return {
    ws,
    open: () => new Promise((res) => ws.on('open', res)),
    send: (o) => ws.send(JSON.stringify(o)),
    wait: (pred, ms = 5000) =>
      new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) {
            waiters.splice(i, 1);
            reject(new Error('timeout'));
          }
        }, ms);
      }),
  };
}

try {
  if (!(await waitForServer())) throw new Error('server did not start');

  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: KEY }),
  });
  cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  ok(!!cookie, 'signed in');
  ok((await decks()).length === 1, 'the library starts with just the built-in deck');

  // ---------- who may upload, and what is refused ----------
  ok(
    (await status('/api/decks', { method: 'POST', headers: { 'content-type': 'application/pdf' }, body: 'x' })) === 401,
    'uploading without the cookie is refused',
  );

  const notPdf = await fetch(`${BASE}/api/decks?name=X`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'text/plain' },
    body: 'hello',
  });
  ok(notPdf.status === 400, `a non-PDF body is rejected (${notPdf.status})`);

  const corrupt = await fetch(`${BASE}/api/decks?name=X`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/pdf' },
    body: Buffer.from('this is definitely not a pdf'),
  });
  ok(corrupt.status === 500, `a corrupt PDF fails cleanly (${corrupt.status})`);
  ok((await decks()).length === 1, 'and the library is left alone');

  // ---------- a real upload ----------
  const up = await upload(makeDeckPdf(['One', 'Two', 'Three', 'Four', 'Five']), 'FivePage');
  const upBody = await up.json();
  ok(up.status === 200 && upBody.slides === 5, `a 5 page PDF loads (${upBody.slides} slides)`);

  const after = await decks();
  ok(after.length === 2, `it joins the library (${after.length} decks)`);
  ok(after.some((d) => d.id === upBody.id && d.slides === 5), 'with its name and slide count');
  ok(after.every((d) => d.id !== upBody.id || d.name === 'FivePage'), 'named from the upload');
  // No session is showing this deck yet, so students cannot fetch its slides.
  ok((await status(`/slides/${upBody.id}/001.png`)) === 404, 'slides are unreachable until the class is shown them');
  ok((await status(`/slides/${upBody.id}/006.png`)) === 404, 'and pages that do not exist never are');

  // ---------- a session can show it ----------
  const made = await (await fetch(`${BASE}/api/sessions`, authed({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'decks' }),
  }))).json();
  const S = made.code;

  const p = presenterSocket();
  await p.open();
  p.send({ type: 'join', role: 'presenter', session: S });
  await p.wait((m) => m.type === 'state' && 'decks' in m);
  p.send({ type: 'set-deck', deckId: upBody.id });
  const showing = await p.wait((m) => m.type === 'state' && m.slideCount === 5);
  ok(showing.session.deckId === upBody.id, 'a session can choose it');
  ok(showing.files.length === 5, 'and gets its slides');

  // Students may look back, not ahead.
  ok((await status(`/slides/${upBody.id}/001.png`)) === 200, 'the current slide is now reachable');
  ok((await status(`/slides/${upBody.id}/002.png`)) === 404, 'but not the one after it');
  p.send({ type: 'goto', index: 1 });
  await p.wait((m) => m.type === 'state' && m.slide === 1);
  ok((await status(`/slides/${upBody.id}/002.png`)) === 200, 'once passed, it is reachable');
  ok((await status(`/slides/${upBody.id}/001.png`)) === 200, 'and earlier ones stay reachable');
  ok((await status(`/slides/${upBody.id}/003.png`)) === 404, 'still not the one ahead');

  // ---------- deleting ----------
  const delBuiltin = await fetch(`${BASE}/api/decks/builtin`, { method: 'DELETE', headers: { cookie } });
  ok(delBuiltin.status === 400, `the built-in deck cannot be deleted (${delBuiltin.status})`);
  const delMissing = await fetch(`${BASE}/api/decks/NOPE`, { method: 'DELETE', headers: { cookie } });
  ok(delMissing.status === 404, `deleting an unknown deck is a 404 (${delMissing.status})`);

  const del = await fetch(`${BASE}/api/decks/${upBody.id}`, { method: 'DELETE', headers: { cookie } });
  ok(del.status === 200, `the deck is deleted (${del.status})`);
  ok((await decks()).length === 1, 'and leaves the library');
  ok((await status(`/slides/${upBody.id}/001.png`)) === 404, 'its slides stop being served');

  const st = await (await fetch(`${BASE}/api/state?s=${S}`, { headers: { cookie } })).json();
  ok(st.session.deckId === null, 'a session showing it is cleared to no deck');
  ok(st.slideCount === 0, 'and has no slides');

  try { p.ws.close(); } catch { /* ignore */ }
} catch (err) {
  console.log(`FAIL — ${err.message}`);
  failures++;
} finally {
  server.kill();
  await sleep(200);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL DECK TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
