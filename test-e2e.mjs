// End-to-end tests for the current model: cookie sign-in, sessions, the four
// question types, and the deck library.
//
//   npm test

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { writeSlides } from './test-helpers.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3300 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'e2e-key+1='; // a "+" in the key, as a real generated key can have
const TMP = path.join(os.tmpdir(), `lfm-e2e-${process.pid}`);
const SLIDES = path.join(TMP, 'slides');
const DATA = path.join(TMP, 'data');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) failures++;
};

writeSlides(SLIDES, 4);

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: DATA,
    DECKS_DIR: path.join(TMP, 'decks'),
    SLIDES_DIR: SLIDES,
    PRESENTER_KEY: KEY,
  },
  stdio: 'ignore',
});

let cookie = '';

async function api(p, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (cookie) headers.cookie = cookie;
  return fetch(BASE + p, { ...opts, headers, redirect: 'manual' });
}

async function json(p, opts) {
  const r = await api(p, opts);
  let body = null;
  try { body = await r.json(); } catch { /* not json */ }
  return { status: r.status, body };
}

async function waitForServer(ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${BASE}/`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await sleep(150);
  }
  return false;
}

function client(name) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, cookie ? { headers: { cookie } } : {});
  const msgs = [];
  const waiters = [];
  let closed = false;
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
  ws.on('close', () => { closed = true; });
  ws.on('error', () => {});
  return {
    name,
    ws,
    msgs,
    isClosed: () => closed,
    open: () => new Promise((res) => ws.on('open', res)),
    send: (o) => ws.send(JSON.stringify(o)),
    last: (t) => [...msgs].reverse().find((m) => m.type === t),
    // Like wait(), but a message that ALREADY arrived also counts. Only use
    // where the condition can become true once and stay true (a question
    // appearing), so a stale match cannot mislead. `from` pins it to messages
    // after a marker when the condition is true both before and after.
    until: (pred, { ms = 5000, from = 0 } = {}) =>
      new Promise((resolve, reject) => {
        const hit = msgs.slice(from).find(pred);
        if (hit) return resolve(hit);
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) {
            waiters.splice(i, 1);
            reject(new Error(`timeout waiting on ${name}`));
          }
        }, ms);
      }),
    // Only messages arriving AFTER this call can satisfy the predicate, so a
    // stale earlier state can never produce a false pass.
    wait: (pred, ms = 5000) =>
      new Promise((resolve, reject) => {
        const hit = msgs.slice(msgs.length).find(pred);
        if (hit) return resolve(hit);
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) {
            waiters.splice(i, 1);
            reject(new Error(`timeout waiting on ${name}`));
          }
        }, ms);
      }),
  };
}

try {
  if (!(await waitForServer())) throw new Error('server did not start');

  // ---------- sign in ----------
  const bad = await json('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'nope' }),
  });
  ok(bad.status === 401, `a wrong key is refused (${bad.status})`);

  const good = await api('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: KEY }),
  });
  const setCookie = good.headers.get('set-cookie') || '';
  cookie = setCookie.split(';')[0];
  ok(good.status === 200 && /^lfm_key=/.test(cookie), 'the right key sets a presenter cookie');
  ok(/HttpOnly/i.test(setCookie), 'the cookie is HttpOnly');
  ok(/SameSite=Strict/i.test(setCookie), 'the cookie is SameSite=Strict');

  const gate = await fetch(`${BASE}/present`, { redirect: 'manual' });
  const gateHtml = await gate.text();
  ok(gate.status === 200 && /Enter the presenter key/.test(gateHtml), 'without the cookie, /present is the sign-in card');
  ok(!/id="deckmodal"/.test(gateHtml), 'and it does not leak the dashboard markup');

  const withCookie = await (await api('/present')).text();
  ok(/id="newname"/.test(withCookie), 'with the cookie, /present is the session chooser');

  const anonSessions = await fetch(`${BASE}/api/sessions`);
  ok(anonSessions.status === 401, 'the sessions API needs the cookie');

  // ---------- sessions ----------
  const made = await json('/api/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'e2e' }),
  });
  const SESSION = made.body.code;
  ok(/^[A-Z0-9]{6}$/.test(SESSION || ''), `created a session (${SESSION})`);
  ok(
    /id="deckmodal"/.test(await (await api(`/present?s=${SESSION}`)).text()),
    'a session dashboard is served to a signed-in presenter',
  );

  // ---------- clients ----------
  const p = client('presenter');
  const a = client('studentA');
  const b = client('studentB');
  await Promise.all([p.open(), a.open(), b.open()]);

  p.send({ type: 'join', role: 'presenter', session: SESSION });
  a.send({ type: 'join', role: 'student', token: 'tok-A', session: SESSION });
  b.send({ type: 'join', role: 'student', token: 'tok-B', session: SESSION });

  const s0 = await p.wait((m) => m.type === 'state' && m.students >= 2);
  ok(s0.slideCount === 0 && s0.session.deckId === null, 'a new session starts with no deck chosen');
  ok(/\/s\/[A-Z0-9]{6}$/.test(s0.joinUrl || ''), `joinUrl is the session link (${s0.joinUrl})`);
  ok(Array.isArray(s0.decks) && s0.decks.some((d) => d.id === 'builtin'), 'the deck library is listed');
  ok(s0.question === null, 'a new session has no question');

  p.send({ type: 'set-deck', deckId: 'builtin' });
  const s1 = await p.wait((m) => m.type === 'state' && m.slideCount === 4);
  ok(s1.slideCount === 4, `choosing a deck brings its slides (got ${s1.slideCount})`);
  ok(s1.session.deckId === 'builtin', 'and the session remembers which deck it is showing');

  // ---------- comprehension ----------
  p.send({ type: 'question', action: 'create', question: { type: 'comprehension', prompt: 'How was that?' } });
  p.send({ type: 'question', action: 'open' });
  const q0 = await p.wait((m) => m.type === 'state' && m.question && m.question.open);
  ok(q0.question.type === 'comprehension', 'a comprehension question opens');
  const QID = q0.question.id;

  // The student's copy of a broadcast can land before or after the presenter's,
  // so accept one that has already arrived — this condition only becomes true.
  const seen = await a.until((m) => m.type === 'state' && m.question);
  ok(seen.question && seen.question.type === 'comprehension' && seen.question.prompt === 'How was that?', 'students see the open question');
  ok(!('results' in (seen.question || {})), 'and never see the results');

  a.send({ type: 'answer', questionId: QID, value: 'ok' });
  b.send({ type: 'answer', questionId: QID, value: 'no' });
  const r1 = await p.wait((m) => m.type === 'state' && m.question && m.question.results.answered === 2);
  ok(r1.question.results.ok === 1 && r1.question.results.no === 1, `counts split 1 / 1 (got ${r1.question.results.ok} / ${r1.question.results.no})`);

  a.send({ type: 'answer', questionId: QID, value: 'ok' });
  await sleep(200);
  const r1b = p.last('state').question.results;
  ok(r1b.answered === 2 && r1b.ok === 1, 'repeating the same answer is not double-counted');

  a.send({ type: 'answer', questionId: QID, value: null });
  const r2 = await p.wait((m) => m.type === 'state' && m.question.results.ok === 0);
  ok(r2.question.results.answered === 1, 'withdrawing an answer removes it');

  // ---------- multiple choice ----------
  p.send({ type: 'question', action: 'create', question: { type: 'mcq', prompt: 'Which phase?', options: ['Fetch', 'Decode'] } });
  p.send({ type: 'question', action: 'open' });
  const q1 = await p.wait((m) => m.type === 'state' && m.question && m.question.type === 'mcq' && m.question.open);
  ok(q1.question.options.length === 2, 'an MCQ carries its options');
  ok(q1.question.results.answered === 0, 'and starts with no answers');

  a.send({ type: 'answer', questionId: q1.question.id, value: 0 });
  b.send({ type: 'answer', questionId: q1.question.id, value: 1 });
  const r3 = await p.wait((m) => m.type === 'state' && m.question.results.answered === 2);
  ok(r3.question.results.counts[0] === 1 && r3.question.results.counts[1] === 1, 'MCQ counts land on the right options');

  a.send({ type: 'answer', questionId: q1.question.id, value: 9 });
  await sleep(200);
  ok(p.last('state').question.results.answered === 2, 'an out-of-range option is rejected');

  a.send({ type: 'answer', questionId: 'stale-id', value: 0 });
  await sleep(200);
  ok(p.last('state').question.results.answered === 2, 'an answer for a stale question id is ignored');

  // ---------- multiple answers ----------
  p.send({ type: 'question', action: 'create', question: { type: 'multi', prompt: 'Which of these?', options: ['A', 'B', 'C'] } });
  p.send({ type: 'question', action: 'open' });
  const q5 = await p.wait((m) => m.type === 'state' && m.question && m.question.type === 'multi' && m.question.open);
  ok(q5.question.options.length === 3, 'a multi-select question carries its options');

  a.send({ type: 'answer', questionId: q5.question.id, value: [0, 2] });
  b.send({ type: 'answer', questionId: q5.question.id, value: [1] });
  const r6 = await p.wait((m) => m.type === 'state' && m.question.results.answered === 2);
  ok(
    JSON.stringify(r6.question.results.counts) === JSON.stringify([1, 1, 1]),
    `each option counts its own picks (${JSON.stringify(r6.question.results.counts)})`,
  );

  a.send({ type: 'answer', questionId: q5.question.id, value: [0] });
  const r7 = await p.wait((m) => m.type === 'state' && m.question.results.counts[2] === 0);
  ok(r7.question.results.answered === 2, 'unticking one option keeps the rest');

  a.send({ type: 'answer', questionId: q5.question.id, value: [0, 9] });
  await sleep(200);
  ok(
    JSON.stringify(p.last('state').question.results.counts) === JSON.stringify([1, 1, 0]),
    'a payload with an out-of-range pick is rejected whole',
  );

  a.send({ type: 'answer', questionId: q5.question.id, value: [] });
  const r8 = await p.wait((m) => m.type === 'state' && m.question.results.answered === 1);
  ok(r8.question.results.answered === 1, 'clearing every pick removes the answer');

  const seenMulti = a.last('state');
  ok(seenMulti.question && seenMulti.question.type === 'multi', 'a student is told it is multi-select');
  ok(!('results' in (seenMulti.question || {})), 'and still never sees the counts');

  // ---------- number ----------
  p.send({ type: 'question', action: 'create', question: { type: 'number', prompt: 'How many?' } });
  p.send({ type: 'question', action: 'open' });
  const q2 = await p.wait((m) => m.type === 'state' && m.question && m.question.type === 'number' && m.question.open);
  a.send({ type: 'answer', questionId: q2.question.id, value: 4 });
  b.send({ type: 'answer', questionId: q2.question.id, value: 6 });
  const r4 = await p.wait((m) => m.type === 'state' && m.question.results.count === 2);
  ok(r4.question.results.mean === 5 && r4.question.results.median === 5, `numbers summarise (mean ${r4.question.results.mean}, median ${r4.question.results.median})`);

  // ---------- free text ----------
  p.send({ type: 'question', action: 'create', question: { type: 'freetext', prompt: 'In your words?' } });
  p.send({ type: 'question', action: 'open' });
  const q3 = await p.wait((m) => m.type === 'state' && m.question && m.question.type === 'freetext' && m.question.open);
  a.send({ type: 'answer', questionId: q3.question.id, value: '  the delay slot  ' });
  const r5 = await p.wait((m) => m.type === 'state' && m.question.results.answered === 1);
  ok(r5.question.results.items[0] === 'the delay slot', 'free text is trimmed and listed');

  // ---------- opening and closing ----------
  const beforeClose = a.msgs.length;
  p.send({ type: 'question', action: 'close' });
  const closed = await p.wait((m) => m.type === 'state' && m.question && m.question.open === false);
  ok(closed.question.open === false, 'a question can be closed');
  const notSeen = await a.until((m) => m.type === 'state' && !m.question, { from: beforeClose });
  ok(!notSeen.question, 'a closed question disappears for students');

  a.send({ type: 'answer', questionId: QID, value: 'ok' });
  await sleep(200);
  const afterClose = p.last('state').question.results.answered;
  a.send({ type: 'answer', questionId: closed.question.id, value: 'ok' });
  await sleep(250);
  ok(p.last('state').question.results.answered === afterClose, 'answers are refused while closed');

  // ---------- reset ----------
  p.send({ type: 'reset' });
  const reset = await p.wait((m) => m.type === 'state' && m.question === null);
  ok(reset.question === null && reset.slide === 0, 'reset clears the question and returns to slide 1');

  // ---------- question presets (several named per deck) ----------
  const anonPresets = await fetch(`${BASE}/api/presets`);
  ok(anonPresets.status === 401, 'the presets API needs the cookie');

  const madeOne = await json('/api/presets/builtin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Week 1' }),
  });
  const ONE = madeOne.body && madeOne.body.preset;
  ok(madeOne.status === 200 && !!ONE, 'a named preset can be created for a deck');

  const duplicateName = await json('/api/presets/builtin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'week 1' }),
  });
  ok(duplicateName.status === 400, 'preset names are unique inside a deck');

  const madeTwo = await json('/api/presets/builtin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Week 2' }),
  });
  const TWO = madeTwo.body && madeTwo.body.preset;
  ok(madeTwo.status === 200 && !!TWO && TWO.id !== ONE.id, 'a second preset can live on the same deck');
  const listedPresets = (await json('/api/presets')).body.presets;
  ok(
    listedPresets.length === 2 && listedPresets.every((p) => p.deckId === 'builtin'),
    'both presets are listed for that deck',
  );

  // Planning is a mode of the same dashboard, not a separate page.
  p.send({ type: 'edit-plan', on: true });
  await p.wait((m) => m.type === 'state' && m.editing === true);
  p.send({ type: 'select-preset', presetId: ONE.id });
  const chosen = await p.wait((m) => m.type === 'state' && m.presetId === ONE.id);
  ok(chosen.question === null, 'selecting a preset starts on an empty slide');

  // Autosave: the dashboard PUTs one slide's question into that preset.
  const savedOne = await json(`/api/presets/builtin/${ONE.id}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'mcq', prompt: 'Week 1 phase?', options: ['Fetch', 'Decode'] } }),
  });
  ok(savedOne.status === 200 && savedOne.body.questions === 1, 'a slide question saves into that preset');
  const loadedOne = await p.until((m) => m.type === 'state' && m.question && m.question.prompt === 'Week 1 phase?');
  ok(loadedOne.question.open === false && loadedOne.question.type === 'mcq', 'the editor shows it without asking students');
  ok(
    loadedOne.presets.some((x) => x.id === ONE.id && x.questions === 1),
    'the preset is listed with its question count',
  );

  p.send({ type: 'question', action: 'open' });
  await sleep(150);
  ok(p.last('state').question.open === false, 'a preset question cannot be opened by hand while planning');

  p.send({ type: 'goto', index: 2 });
  const unplanned = await p.wait((m) => m.type === 'state' && m.slide === 2);
  ok(unplanned.question === null, 'moving to a slide with no question opens an empty one');

  const savedTwo = await json(`/api/presets/builtin/${ONE.id}/2`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'freetext', prompt: 'Week 1 second?' } }),
  });
  ok(savedTwo.status === 200 && savedTwo.body.questions === 2, 'a second slide gets its own question');
  await p.until((m) => m.type === 'state' && m.question && m.question.prompt === 'Week 1 second?');

  p.send({ type: 'goto', index: 0 });
  const back = await p.wait((m) => m.type === 'state' && m.slide === 0 && m.question);
  ok(
    back.question.prompt === 'Week 1 phase?' && back.question.open === false,
    'coming back to a slide reloads its saved question paused',
  );

  // The second preset keeps its own questions: switching does not share them.
  p.send({ type: 'select-preset', presetId: TWO.id });
  const switched = await p.wait((m) => m.type === 'state' && m.presetId === TWO.id);
  ok(switched.question === null, 'switching presets shows the other preset’s slide, not its neighbour’s');
  const savedOther = await json(`/api/presets/builtin/${TWO.id}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'freetext', prompt: 'Week 2 question?' } }),
  });
  ok(savedOther.status === 200 && savedOther.body.questions === 1, 'the second preset stores its own question');
  await p.until((m) => m.type === 'state' && m.question && m.question.prompt === 'Week 2 question?');

  p.send({ type: 'select-preset', presetId: ONE.id });
  const backToOne = await p.wait(
    (m) => m.type === 'state' && m.presetId === ONE.id && m.question && m.question.prompt === 'Week 1 phase?',
  );
  ok(backToOne.question.prompt === 'Week 1 phase?', 'switching back restores the first preset’s question');

  p.send({ type: 'edit-plan', on: false });
  const finished = await p.wait((m) => m.type === 'state' && m.editing === false);
  ok(finished.question && finished.question.open === false, 'finishing the plan does not ask students by itself');

  // ---------- presenting a preset ----------
  p.send({ type: 'goto', index: 1 });
  await p.wait((m) => m.type === 'state' && m.slide === 1);
  p.send({ type: 'goto', index: 0 });
  const auto = await p.wait((m) => m.type === 'state' && m.slide === 0 && m.question && m.question.open === true);
  ok(auto.question.prompt === 'Week 1 phase?', 'arriving at a planned slide asks its question by itself');
  const studentAuto = await a.until((m) => m.question && m.question.prompt === 'Week 1 phase?');
  ok(!!studentAuto.question, 'students see it without anyone pressing anything');

  const beforeMove = a.msgs.length;
  p.send({ type: 'goto', index: 1 });
  const movedOn = await p.wait((m) => m.type === 'state' && m.slide === 1);
  ok(movedOn.question === null, 'moving to a slide with no question stops and clears it');
  const goneForStudents = await a.until((m) => m.type === 'state' && !m.question, { from: beforeMove });
  ok(!goneForStudents.question, 'and the question disappears for students');

  p.send({ type: 'goto', index: 2 });
  const autoTwo = await p.wait((m) => m.type === 'state' && m.slide === 2 && m.question && m.question.open === true);
  ok(autoTwo.question.prompt === 'Week 1 second?', 'the next planned slide asks its own question');

  // ---------- managing presets ----------
  const renamed = await json(`/api/presets/builtin/${TWO.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Week 2 recap' }),
  });
  ok(renamed.status === 200, 'a preset can be renamed');
  const afterRename = (await json('/api/presets')).body.presets;
  ok(afterRename.some((p) => p.id === TWO.id && p.name === 'Week 2 recap'), 'the new name is listed');

  const badSlide = await json(`/api/presets/builtin/${ONE.id}/99`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'freetext', prompt: 'Nowhere?' } }),
  });
  ok(badSlide.status === 400, 'a question for a slide that does not exist is refused');
  const badDeck = await json(`/api/presets/NOPE/${ONE.id}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'freetext', prompt: 'Nowhere?' } }),
  });
  ok(badDeck.status === 400, 'a question for an unknown deck is refused');
  const badPreset = await json('/api/presets/builtin/NOPE00/0', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'freetext', prompt: 'Nowhere?' } }),
  });
  ok(badPreset.status === 404, 'a question for an unknown preset is refused');
  const badType = await json(`/api/presets/builtin/${ONE.id}/1`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'nonsense', prompt: 'Nope' } }),
  });
  ok(badType.status === 400, 'an unknown question type is refused');
  const anonPut = await fetch(`${BASE}/api/presets/builtin/${ONE.id}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: null }),
  });
  ok(anonPut.status === 401, 'saving a question needs the cookie');

  const clearedOne = await json(`/api/presets/builtin/${ONE.id}/0`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: null }),
  });
  ok(clearedOne.status === 200 && clearedOne.body.questions === 1, 'one slide can be cleared from a preset');

  // Deleting the preset a session runs makes it fall back to the deck's newest.
  ok(
    (await json(`/api/presets/builtin/${ONE.id}`, { method: 'DELETE' })).status === 200,
    'a preset can be deleted on its own',
  );
  const fellBack = await p.wait((m) => m.type === 'state' && m.presetId === TWO.id);
  ok(fellBack.presetId === TWO.id, 'the session falls back to the deck’s other preset');
  ok(
    (await json(`/api/presets/builtin/${ONE.id}`, { method: 'DELETE' })).status === 404,
    'deleting it twice is a 404',
  );
  ok(
    (await json(`/api/presets/builtin/${TWO.id}`, { method: 'DELETE' })).status === 200,
    'the last preset can be deleted',
  );
  const emptyPlans = (await json('/api/presets')).body.presets;
  ok(emptyPlans.length === 0, 'and the preset library is empty again');

  // Back to the start, so the slide-visibility checks below begin from slide 1.
  p.send({ type: 'reset' });
  await p.wait((m) => m.type === 'state' && m.slide === 0 && m.question === null);

  // ---------- decks ----------
  const decks = (await json('/api/decks')).body;
  ok(decks.decks.length === 1 && decks.decks[0].id === 'builtin', 'the library starts with just the built-in deck');
  ok(decks.decks[0].slides === 4, 'and reports its slide count');
  ok((await json('/api/decks/builtin', { method: 'DELETE' })).status === 400, 'the built-in deck cannot be deleted');
  ok((await json('/api/decks/NOPE', { method: 'DELETE' })).status === 404, 'deleting an unknown deck is a 404');

  p.send({ type: 'set-deck', deckId: 'NOPE' });
  await sleep(200);
  ok(p.last('state').session.deckId === 'builtin', 'an unknown deck cannot be selected');

  // ---------- slides are served per deck ----------
  const img = await api('/slides/builtin/001.png');
  ok(img.status === 200, 'built-in slides are served under /slides/<deck>/<file>');
  ok((await api('/slides/builtin/nope.png')).status === 404, 'an unknown slide file is a 404');
  ok((await api('/slides/NOPE/001.png')).status === 404, 'an unknown deck is a 404');

  // ---------- students see only what they have been shown ----------
  const seenSlides = a.last('state'); // the most recent state, not a fresh one
  if (seenSlides) {
    ok(seenSlides.deckId === 'builtin', 'a student is told which deck this is');
    ok(
      seenSlides.files.length === seenSlides.slide + 1,
      `a student receives ${seenSlides.files.length} slide(s) while on slide ${seenSlides.slide + 1}`,
    );
  } else {
    ok(false, 'a student never received its slide list');
  }

  // Without the presenter cookie, slides ahead of the class stay out of reach.
  p.send({ type: 'goto', index: 2 });
  await a.wait((m) => m.type === 'state' && m.slide === 2);
  const anonSlide = await fetch(`${BASE}/slides/builtin/003.png`);
  const aheadSlide = await fetch(`${BASE}/slides/builtin/004.png`);
  ok(anonSlide.status === 200, 'a passed slide is fetchable without the cookie');
  ok(aheadSlide.status === 404, 'a slide the class has not reached is not');
  ok((await fetch(`${BASE}/slides/builtin/099.png`)).status === 404, 'nor one that does not exist');

  for (const c of [p, a, b]) { try { c.ws.close(); } catch { /* ignore */ } }
} catch (err) {
  console.log(`FAIL — ${err.message}`);
  failures++;
} finally {
  server.kill();
  await sleep(200);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
