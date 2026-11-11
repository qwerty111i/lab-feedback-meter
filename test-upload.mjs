// Deck upload tests: who may upload, what is rejected, that the new deck
// replaces and prunes the old one, and that a new deck restarts the session.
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
const PORT = 4100 + Math.floor(Math.random() * 300);
const KEY = 'upload-test+key=';
const TMP = path.join(os.tmpdir(), `lfm-upload-${process.pid}`);
const SLIDES = path.join(TMP, 'slides');
const DATA = path.join(TMP, 'data');
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) failures++;
};

writeSlides(SLIDES, 3);

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, SLIDES_DIR: SLIDES, PRESENTER_KEY: KEY },
  stdio: 'ignore',
});

async function waitForServer(ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${BASE}/`);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  return false;
}

let SESSION = '';
const state = async (code) => (await fetch(`${BASE}/api/state?key=${KEY}&s=${code || SESSION}`)).json();
const makeSession = async (name) =>
  (await fetch(`${BASE}/api/sessions?key=${KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  })).json();
const slideCode = async (name) => {
  try {
    return (await fetch(`${BASE}/slides/${name}`)).status;
  } catch {
    return 0;
  }
};

async function upload(body, contentType, key = KEY) {
  const q = key === null ? '' : `?key=${key}`;
  const r = await fetch(`${BASE}/api/deck${q}`, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body,
  });
  let json = null;
  try {
    json = await r.json();
  } catch {
    /* not json */
  }
  return { status: r.status, json };
}

try {
  if (!(await waitForServer())) throw new Error('server did not start');

  // Two sessions, to prove an upload resets every session (the deck is shared).
  SESSION = (await makeSession('upload A')).code;
  const SESSION_B = (await makeSession('upload B')).code;
  ok(
    /^[A-Z0-9]{6}$/.test(SESSION || '') && /^[A-Z0-9]{6}$/.test(SESSION_B || ''),
    `created two sessions (${SESSION}, ${SESSION_B})`,
  );

  const before = await state();
  ok(before.slideCount === 3, `started with the 3 fixture slides (got ${before.slideCount})`);

  // ---- who may upload ----
  const noKey = await upload(makeDeckPdf(['x']), 'application/pdf', null);
  ok(noKey.status === 401, `upload without a key is refused (got ${noKey.status})`);
  const wrongKey = await upload(makeDeckPdf(['x']), 'application/pdf', 'nope');
  ok(wrongKey.status === 401, `upload with a wrong key is refused (got ${wrongKey.status})`);

  // ---- what is rejected ----
  const notPdf = await upload('hello', 'text/plain');
  ok(notPdf.status === 400, `a non-PDF body is rejected (got ${notPdf.status})`);
  const garbage = await upload(Buffer.from('not really a pdf at all'), 'application/pdf');
  ok(garbage.status === 500 && /could not read/.test(garbage.json?.error || ''), 'a corrupt PDF fails cleanly, not fatally');
  ok((await state()).slideCount === 3, 'a failed upload leaves the existing deck alone');

  // ---- a real upload ----
  const five = await upload(makeDeckPdf(['Test 1', 'Test 2', 'Test 3', 'Test 4', 'Test 5']), 'application/pdf');
  ok(five.status === 200 && five.json?.slides === 5, `a 5 page PDF loads (status ${five.status}, slides ${five.json?.slides})`);
  ok((await state()).slideCount === 5, 'the dashboard now reports 5 slides');
  ok((await slideCode('005.png')) === 200, 'the new slide images are served');
  ok((await slideCode('003.png')) === 200, 'and the overlapping ones are kept');

  // ---- a new deck restarts the session, and prunes the old images ----
  const student = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((res) => student.on('open', res));
  student.send(JSON.stringify({ type: 'join', role: 'student', token: 'tok-up', session: SESSION }));
  await sleep(250);
  student.send(JSON.stringify({ type: 'respond', value: 'confused' }));
  await sleep(250);
  ok((await state()).current.confused === 1, 'a student response registers before the upload');

  const other = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((res) => other.on('open', res));
  other.send(JSON.stringify({ type: 'join', role: 'student', token: 'tok-up2', session: SESSION_B }));
  await sleep(250);
  other.send(JSON.stringify({ type: 'respond', value: 'confused' }));
  await sleep(250);
  ok((await state(SESSION_B)).current.confused === 1, 'the other session keeps its own responses');

  const two = await upload(makeDeckPdf(['Only one', 'Only two']), 'application/pdf');
  ok(two.status === 200 && two.json?.slides === 2, `a 2 page PDF replaces it (slides ${two.json?.slides})`);
  const after = await state();
  ok(after.slideCount === 2, `slide count follows the new deck (got ${after.slideCount})`);
  ok(after.slide === 0, 'the new deck starts at slide 1');
  ok(after.current.confused === 0 && after.current.responded === 0, 'the session is reset for the new deck');
  const afterB = await state(SESSION_B);
  ok(
    afterB.current.confused === 0 && afterB.slideCount === 2,
    'and so is every other session, because the deck is shared',
  );
  ok((await slideCode('003.png')) === 404, 'images from the old deck are pruned');
  ok((await slideCode('002.png')) === 200, 'the remaining images are still served');

  student.close();
  other.close();
} catch (err) {
  console.log(`FAIL — ${err.message}`);
  failures++;
} finally {
  server.kill();
  await sleep(200);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL UPLOAD TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
