// Standalone end-to-end test. Spawns its own server, drives a presenter and
// three students over WebSocket, and checks the counting rules.
//
//   npm test
//
// Needs at least one file in ./slides (the repo ships three placeholder slides).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3300 + Math.floor(Math.random() * 400);
// Its own data directory, so a server you already have running cannot leak
// saved session state into this test.
const DATA_DIR = path.join(os.tmpdir(), `lfm-test-${process.pid}`);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) failures++;
};

function client(name) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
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
  return {
    name,
    open: () => new Promise((res) => ws.on('open', res)),
    send: (o) => ws.send(JSON.stringify(o)),
    last: (t) => [...msgs].reverse().find((m) => m.type === t),
    // By default only messages arriving after this call can satisfy the
    // predicate, so a stale earlier state can never produce a false pass.
    // Pass allowPast for events that may already have arrived (e.g. join-info).
    wait: (pred, { ms = 5000, allowPast = false } = {}) =>
      new Promise((resolve, reject) => {
        const from = allowPast ? 0 : msgs.length;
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
    close: () => ws.close(),
  };
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DATA_DIR },
  stdio: 'ignore',
});

async function waitForServer(ms = 15000) {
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

try {
  if (!(await waitForServer())) throw new Error('server did not start');

  // Sessions own the live state. The deck is shared, so the slide assertions
  // below are unchanged — but every client must name its session.
  const made = await (await fetch(`${BASE}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'e2e' }),
  })).json();
  const SESSION = made.code;
  ok(/^[A-Z0-9]{6}$/.test(SESSION || ''), `created a session (${SESSION})`);

  const p = client('presenter');
  const a = client('studentA');
  const b = client('studentB');
  await Promise.all([p.open(), a.open(), b.open()]);

  p.send({ type: 'join', role: 'presenter', session: SESSION });
  a.send({ type: 'join', role: 'student', token: 'tok-A', session: SESSION });
  b.send({ type: 'join', role: 'student', token: 'tok-B', session: SESSION });

  const s0 = await p.wait((m) => m.type === 'state' && m.students >= 2);
  const slideCount = s0.slideCount;
  ok(slideCount >= 1, `deck has slides (found ${slideCount})`);
  ok(s0.files.length === slideCount, 'presenter receives one filename per slide');
  ok(typeof s0.counts[0] === 'object' && Array.isArray(s0.counts[0].dist) && s0.counts[0].dist.length === 5, 'per-slide counts carry a 5-bucket distribution');

  ok(/^https?:\/\/.+\/s\/[A-Z0-9]+\/?$/.test(s0.joinUrl || ''), `joinUrl is the session link: ${s0.joinUrl}`);
  ok(!!s0.session && s0.session.code === SESSION, 'the snapshot names its session');

  // One confused out of two present.
  a.send({ type: 'respond', value: 1 });
  const s1 = await p.wait((m) => m.type === 'state' && m.current.confused === 1);
  ok(s1.current.pct === 50, `1 of 2 confused = 50% (got ${s1.current.pct})`);
  ok(s1.current.alert === false, 'no alert with only 2 students (threshold is 3)');

  // "Understood" is counted separately and does not move the confused %.
  b.send({ type: 'respond', value: 5 });
  const s2 = await p.wait((m) => m.type === 'state' && m.current.responded === 2);
  ok(s2.current.confused === 1 && s2.current.dist[4] === 1 && s2.current.dist[0] === 1, 'a 1 and a 5 land in different buckets');
  ok(s2.current.avg === 3, `average of 1 and 5 is 3 (got ${s2.current.avg})`);
  ok(s2.current.responded === 2, `responded = 2 (got ${s2.current.responded})`);
  ok(s2.current.pct === 50, `% confused is confused ÷ present, unchanged by "understood" (got ${s2.current.pct})`);
  ok(s2.counts[0].avg === 3 && s2.counts[0].responded === 2, 'per-slide tally carries the average');

  // A note, and switching sides.
  a.send({ type: 'respond', value: 1, comment: 'stuck on step 3' });
  const s3 = await p.wait((m) => m.type === 'state' && m.comments.length === 1);
  ok(s3.comments[0].text === 'stuck on step 3', 'comment text captured');
  ok(s3.comments[0].slide === 0, 'comment tagged to slide 1');

  a.send({ type: 'respond', value: 5 });
  const s4 = await p.wait((m) => m.type === 'state' && m.current.confused === 0);
  ok(s4.current.dist[4] === 2, 'changing a rating moves the student between buckets');
  a.send({ type: 'respond', value: 1 });
  await p.wait((m) => m.type === 'state' && m.current.confused === 1);

  // Clearing.
  b.send({ type: 'respond', value: null });
  const s5 = await p.wait((m) => m.type === 'state' && m.current.dist[4] === 0);
  ok(s5.current.responded === 1, 'clearing a response removes it (one response left)');
  b.send({ type: 'respond', value: 1 });
  await p.wait((m) => m.type === 'state' && m.current.confused === 2);

  // A third student makes 3, so the alert can fire.
  const c = client('studentC');
  await c.open();
  c.send({ type: 'join', role: 'student', token: 'tok-C', session: SESSION });
  const s6 = await p.wait((m) => m.type === 'state' && m.students >= 3 && m.current.confused === 2);
  ok(s6.current.pct === 67, `2 of 3 = 67% (got ${s6.current.pct})`);
  c.send({ type: 'respond', value: 1 });
  const s7 = await p.wait((m) => m.type === 'state' && m.current.confused === 3);
  ok(s7.current.alert === true, 'alert fires at 3 students / 100%');

  const before = s7.current.confused;
  b.send({ type: 'respond', value: 1 });
  await sleep(200);
  ok(p.last('state').current.confused === before, 'repeating the same response is not double-counted');

  // Navigation keeps per-slide tallies.
  if (slideCount >= 2) {
    p.send({ type: 'goto', index: 1 });
    const aSlide = await a.wait((m) => m.type === 'state' && m.slide === 1);
    ok(aSlide.slide === 1, 'student follows the slide change');
    const s8 = await p.wait((m) => m.type === 'state' && m.slide === 1 && m.current.confused === 0);
    ok(s8.current.confused === 0, 'a new slide starts with nothing marked');
    ok(s8.counts[0].confused === 3, `previous slide keeps its tally: ${s8.counts[0].confused}`);
  }

  p.send({ type: 'goto', index: 9999 });
  const s9 = await p.wait((m) => m.type === 'state' && m.slide === slideCount - 1);
  ok(s9.slide === slideCount - 1, 'slide index clamps to the last slide');

  ok(!('counts' in a.last('state')), 'student state does not leak counts');

  p.send({ type: 'reset' });
  const s10 = await p.wait((m) => m.type === 'state' && m.slide === 0 && m.counts.every((x) => x.responded === 0));
  ok(s10.comments.length === 0, 'reset clears comments');
  ok(s10.counts.every((x) => x.responded === 0 && x.avg === null), 'reset clears all responses');

  // A presenter heartbeat keeps a free host awake and must disturb nothing.
  p.send({ type: 'heartbeat' });
  a.send({ type: 'respond', value: 5 });
  const hb = await p.wait((m) => m.type === 'state' && m.current.dist[4] === 1);
  ok(hb.current.dist[4] === 1, 'a presenter heartbeat is harmless and updates keep flowing');
  a.send({ type: 'respond', value: null });

  // The 1-5 scale: every point lands in its own bucket; junk is rejected.
  for (const v of [1, 2, 3, 4, 5]) {
    a.send({ type: 'respond', value: v });
    const st = await p.wait((m) => m.type === 'state' && m.current.dist[v - 1] === 1);
    ok(st.current.avg === v && st.current.responded === 1, `rating ${v} is recorded in bucket ${v}`);
  }
  a.send({ type: 'respond', value: 3 });
  await p.wait((m) => m.type === 'state' && m.current.dist[2] === 1);
  a.send({ type: 'respond', value: 6 }); // out of range -> treated as a clear
  const bad6 = await p.wait((m) => m.type === 'state' && m.current.responded === 0);
  ok(bad6.current.responded === 0, 'an out-of-range rating is not recorded');
  a.send({ type: 'respond', value: 3 });
  await p.wait((m) => m.type === 'state' && m.current.responded === 1);
  a.send({ type: 'respond', value: 'banana' });
  await p.wait((m) => m.type === 'state' && m.current.responded === 0);
  a.send({ type: 'respond', value: 3.5 });
  await sleep(200);
  ok(p.last('state').current.responded === 0, 'a fractional rating is not recorded');
  a.send({ type: 'respond', value: null });
  ok(s0.scaleMax === 5, 'the snapshot advertises the scale');

  // Feedback on/off, for intro slides.
  ok(s0.enabled === true, 'feedback starts switched on');

  p.send({ type: 'set-enabled', enabled: false });
  const off = await a.wait((m) => m.type === 'state' && m.enabled === false);
  ok(off.enabled === false, 'students are told when the question is switched off');
  a.send({ type: 'respond', value: 1 });
  await sleep(300);
  ok(p.last('state').current.confused === 0, 'taps are ignored while feedback is off');

  p.send({ type: 'set-enabled', enabled: true });
  await p.wait((m) => m.type === 'state' && m.enabled === true);
  a.send({ type: 'respond', value: 1 });
  const back = await p.wait((m) => m.type === 'state' && m.current.confused === 1);
  ok(back.current.confused === 1, 'taps count again once feedback is switched back on');

  p.close();
  a.close();
  b.close();
  c.close();
} catch (err) {
  console.log(`FAIL — ${err.message}`);
  failures++;
} finally {
  server.kill();
  await sleep(200);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
