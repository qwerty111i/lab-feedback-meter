// Security tests: the dashboard page AND its data must be unreachable without
// the key. Runs its own server with PRESENTER_KEY set.
//
//   npm run test:auth

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3900 + Math.floor(Math.random() * 90);
const KEY = 'test-key-123+AB=';
const DATA_DIR = path.join(os.tmpdir(), `lfm-auth-${process.pid}`);
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) failures++;
};

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DATA_DIR, PRESENTER_KEY: KEY },
  stdio: 'ignore',
});

async function waitForServer(ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${base}/`);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  return false;
}

async function status(pathname) {
  try {
    return (await fetch(base + pathname)).status;
  } catch {
    return 0;
  }
}

function socket(query) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws${query}`);
  const msgs = [];
  let closed = false;
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  ws.on('close', () => { closed = true; });
  ws.on('error', () => {});
  return {
    ws,
    msgs,
    open: () => new Promise((res) => ws.on('open', res)),
    send: (o) => ws.send(JSON.stringify(o)),
    isClosed: () => closed,
    wait: async (pred, timeout = 4000) => {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const hit = msgs.find(pred);
        if (hit) return hit;
        await sleep(50);
      }
      return null;
    },
    gotPresenterData: () => msgs.some((m) => m.type === 'state' && 'counts' in m),
  };
}

try {
  if (!(await waitForServer())) throw new Error('server did not start');

  // ---------- sessions ----------
  const made = await (await fetch(`${base}/api/sessions?key=${KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'auth test' }),
  })).json();
  const S = made.code;
  ok(/^[A-Z0-9]{6}$/.test(S || ''), `the key can create a session (${S})`);

  // ---------- HTTP surface ----------
  ok((await status('/')) === 200, 'student page is public');
  ok((await status(`/s/${S}`)) === 200, 'a session link serves the student page');
  ok((await status('/api/state')) === 401, '/api/state without a key is refused');
  ok((await status('/api/sessions')) === 401, '/api/sessions without a key is refused');
  ok((await status('/present')) === 401, '/present without a key is refused');
  ok((await status('/present?key=wrong')) === 401, '/present with a wrong key is refused');
  ok((await status('/present?key=' + KEY)) === 200, '/present with the key serves the session chooser');
  ok((await status(`/present?key=${KEY}&s=${S}`)) === 200, '/present with a session serves the dashboard');
  ok((await status('/present.html')) === 404, 'the presenter file is not fetchable directly');
  ok((await status('/sessions.html')) === 404, 'the sessions page is not fetchable directly');
  ok((await status('/present.css')) === 200, "the dashboard's stylesheet is served");
  ok((await status('/qr')) === 200, 'the full-screen join QR page is public');
  const qrPage = await (await fetch(`${base}/qr`)).text();
  ok(
    /Responses are anonymous/.test(qrPage) && !/when your TA asks/.test(qrPage),
    'the join page says only that responses are anonymous',
  );
  ok((await status('/slides/001.png')) === 200, 'slide images stay public (students need them)');
  ok((await status(`/api/qr.png?s=${S}`)) === 200, 'a session QR code is served');

  ok((await status(`/api/state?key=${KEY}`)) === 404, '/api/state with no session is refused');
  ok((await status(`/api/state?key=${KEY}&s=ZZZZZZ`)) === 404, 'an unknown session is refused');
  ok((await status(`/api/state?key=${KEY}&s=${S}`)) === 200, 'a session snapshot needs the key');
  ok(
    (await status(`/api/state?key=${KEY}&s=${S}`)) === 200,
    '/api/state with the raw key is served (a "+" in a key is not a space)',
  );
  ok(
    (await status(`/api/state?key=${encodeURIComponent(KEY)}&s=${S}`)) === 200,
    '/api/state with a percent-encoded key is served too',
  );

  // ---------- a socket with no key cannot present ----------
  const anon = socket('');
  await anon.open();
  anon.send({ type: 'join', role: 'presenter', session: S });
  ok(!!(await anon.wait((m) => m.type === 'error')), 'an unknown socket asking to present gets an error');
  await sleep(300);
  ok(anon.isClosed(), 'that socket is then closed');
  ok(!anon.gotPresenterData(), 'and it never receives presenter data');

  // ---------- a valid key naming a session that does not exist ----------
  const bogus = socket(`?key=${KEY}`);
  await bogus.open();
  bogus.send({ type: 'join', role: 'presenter', session: 'ZZZZZZ' });
  ok(!!(await bogus.wait((m) => m.type === 'error')), 'a keyed socket naming an unknown session is refused');
  ok(!bogus.gotPresenterData(), 'and receives nothing for it');

  // ---------- a student cannot escalate to presenter ----------
  const stu = socket('');
  await stu.open();
  stu.send({ type: 'join', role: 'student', token: 'tok-x', session: S });
  const sstate = await stu.wait((m) => m.type === 'state');
  ok(!!sstate && !('counts' in sstate), 'a student connection works and receives no counts');
  stu.send({ type: 'join', role: 'presenter', session: S });
  ok(!!(await stu.wait((m) => m.type === 'error')), 'escalating a student socket to presenter is refused');
  ok(!stu.gotPresenterData(), 'and it still never receives counts');

  // ---------- an unjoined socket cannot drive the session ----------
  const rogue = socket('');
  await rogue.open();
  rogue.send({ type: 'reset' });
  rogue.send({ type: 'set-enabled', enabled: false });
  await sleep(300);
  ok(!rogue.gotPresenterData(), 'an unjoined socket cannot drive the session (no data at all)');

  // ---------- the real key works ----------
  // Sent RAW, the way a browser transmits a pasted key — punctuation intact.
  const pres = socket(`?key=${KEY}`);
  await pres.open();
  pres.send({ type: 'join', role: 'presenter', session: S });
  const snap = await pres.wait((m) => m.type === 'state' && 'counts' in m);
  ok(!!snap, 'the keyed socket receives presenter data');
  ok(!!snap && snap.session && snap.session.code === S, 'and the snapshot names its session');
  pres.send({ type: 'set-enabled', enabled: false });
  ok(!!(await pres.wait((m) => m.type === 'state' && m.enabled === false)), 'and it can drive the session');

  // ---------- the dashboard page's own key parsing (client side) ----------
  // The page re-reads the key from location.search before handing it to the
  // WebSocket. URLSearchParams turns "+" into a space, which corrupted the key
  // and made the dashboard say "Not authorised" — the same trap the server had,
  // in a second place. This tests the SHIPPED function, extracted from the file.
  const pageHtml = fs.readFileSync(path.join(root, 'private', 'present.html'), 'utf8');
  const block = /\/\/ >>> paramFromSearch([\s\S]*?)\/\/ <<< paramFromSearch/.exec(pageHtml);
  const fnSrc = block && /function paramFromSearch\(search, name\)[\s\S]*?\n\s*\}/.exec(block[1]);
  if (!fnSrc) {
    ok(false, 'could not find paramFromSearch in present.html');
  } else {
    const param = eval(`(${fnSrc[0]})`); // eslint-disable-line no-eval
    ok(param('?key=a+b=', 'key') === 'a+b=', "the page keeps '+' in a key (this is what said 'Not authorised')");
    ok(param('?key=a%2Bb%3D', 'key') === 'a+b=', 'the page decodes a percent-encoded key');
    ok(param('?foo=1&key=xyz', 'key') === 'xyz', 'the page finds the key among other parameters');
    ok(param('?key=tok&x=1', 'key') === 'tok', 'the page stops at the end of the key value');
    ok(param('?key=', 'key') === '' && param('', 'key') === '', 'an absent key yields an empty string');
    ok(param(`?key=${KEY}`, 'key') === KEY, 'the page recovers the test key exactly');
    ok(param('?key=abc&s=XY12Z9', 's') === 'XY12Z9', 'the page reads the session code too');
    ok(param('?s=XY12Z9', 's') === 'XY12Z9', 'and finds it when it comes first');
  }

  for (const c of [anon, bogus, stu, rogue, pres]) { try { c.ws.close(); } catch { /* ignore */ } }
} catch (err) {
  console.log(`FAIL — ${err.message}`);
  failures++;
} finally {
  server.kill();
  await sleep(200);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL SECURITY TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
