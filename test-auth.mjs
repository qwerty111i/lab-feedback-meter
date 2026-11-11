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

  // ---------- HTTP surface ----------
  ok((await status('/')) === 200, 'student page is public');
  ok((await status('/present')) === 401, '/present without a key is refused');
  ok((await status('/present?key=wrong')) === 401, '/present with a wrong key is refused');
  ok((await status(`/present?key=${KEY}`)) === 200, '/present with the key is served');
  ok((await status('/present.html')) === 404, 'the presenter file is not fetchable directly');
  ok((await status('/present.css')) === 200, "the dashboard's stylesheet is served");
  ok((await status('/qr')) === 200, 'the full-screen join QR page is public');
  const qrPage = await (await fetch(`${base}/qr`)).text();
  ok(
    /Responses are anonymous/.test(qrPage) && !/when your TA asks/.test(qrPage),
    'the join page says only that responses are anonymous',
  );
  ok((await status('/api/state')) === 401, '/api/state without a key is refused');
  ok((await status(`/api/state?key=${KEY}`)) === 200, '/api/state with the raw key is served (a "+" in a key is not a space)');
  ok((await status(`/api/state?key=${encodeURIComponent(KEY)}`)) === 200, '/api/state with a percent-encoded key is served too');
  ok((await status('/slides/001.png')) === 200, 'slide images stay public (students need them)');

  // ---------- a socket with no key cannot present ----------
  const anon = socket('');
  await anon.open();
  anon.send({ type: 'join', role: 'presenter' });
  ok(!!(await anon.wait((m) => m.type === 'error')), 'an unknown socket asking to present gets an error');
  await sleep(300);
  ok(anon.isClosed(), 'that socket is then closed');
  ok(!anon.gotPresenterData(), 'and it never receives presenter data');

  // ---------- a student cannot escalate to presenter ----------
  const stu = socket('');
  await stu.open();
  stu.send({ type: 'join', role: 'student', token: 'tok-x' });
  const sstate = await stu.wait((m) => m.type === 'state');
  ok(!!sstate && !('counts' in sstate), 'a student connection works and receives no counts');
  stu.send({ type: 'join', role: 'presenter' });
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
  pres.send({ type: 'join', role: 'presenter' });
  ok(!!(await pres.wait((m) => m.type === 'state' && 'counts' in m)), 'the keyed socket receives presenter data');
  pres.send({ type: 'set-enabled', enabled: false });
  ok(!!(await pres.wait((m) => m.type === 'state' && m.enabled === false)), 'and it can drive the session');

  // ---------- the dashboard page's own key parsing (client side) ----------
  // The page re-reads the key from location.search before handing it to the
  // WebSocket. URLSearchParams turns "+" into a space, which corrupted the key
  // and made the dashboard say "Not authorised" — the same trap the server had,
  // in a second place. This tests the SHIPPED function, extracted from the file.
  const pageHtml = fs.readFileSync(path.join(root, 'private', 'present.html'), 'utf8');
  const block = /\/\/ >>> keyFromSearch([\s\S]*?)\/\/ <<< keyFromSearch/.exec(pageHtml);
  const fnSrc = block && /function keyFromSearch\(search\)[\s\S]*?\n\s*\}/.exec(block[1]);
  if (!fnSrc) {
    ok(false, 'could not find keyFromSearch in present.html');
  } else {
    const keyFromSearch = eval(`(${fnSrc[0]})`); // eslint-disable-line no-eval
    ok(keyFromSearch('?key=a+b=') === 'a+b=', "the page keeps '+' in a key (this is what said 'Not authorised')");
    ok(keyFromSearch('?key=a%2Bb%3D') === 'a+b=', 'the page decodes a percent-encoded key');
    ok(keyFromSearch('?foo=1&key=xyz') === 'xyz', 'the page finds the key among other parameters');
    ok(keyFromSearch('?key=tok&x=1') === 'tok', 'the page stops at the end of the key value');
    ok(keyFromSearch('?key=') === '' && keyFromSearch('') === '', 'an absent key yields an empty string');
    ok(keyFromSearch(`?key=${KEY}`) === KEY, 'the page recovers the test key exactly');
  }

  for (const c of [anon, stu, rogue, pres]) { try { c.ws.close(); } catch { /* ignore */ } }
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
