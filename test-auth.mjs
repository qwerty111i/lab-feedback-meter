// Who can reach what. Runs its own server with PRESENTER_KEY set.
//
//   npm run test:auth

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { writeSlides } from './test-helpers.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
// Odd characters on purpose: the key now travels in a JSON body, so nothing can
// URL-encode it into something else on the way in.
const KEY = 'auth-key+with=odd chars';
const TMP = path.join(os.tmpdir(), `lfm-auth-${process.pid}`);
const SLIDES = path.join(TMP, 'slides');
const DECKS = path.join(TMP, 'decks');
const DATA = path.join(TMP, 'data');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) failures++;
};

writeSlides(SLIDES, 3);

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

function socket(query, withCookie = false) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws${query}`, withCookie && cookie ? { headers: { cookie } } : {});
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
    ws,
    msgs,
    isClosed: () => closed,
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

  // ---------- signing in ----------
  ok(KEY.includes('+') && KEY.includes('=') && KEY.includes(' '), 'the test key contains +, = and a space');
  ok((await status('/api/login', { method: 'POST' })) === 401, 'a login with no key is refused');

  const wrong = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'nope' }),
  });
  ok(wrong.status === 401, 'a wrong key is refused');

  const good = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: KEY }),
  });
  const setCookie = good.headers.get('set-cookie') || '';
  cookie = setCookie.split(';')[0];
  ok(good.status === 200 && cookie.startsWith('lfm_key='), 'the right key sets a presenter cookie');
  ok(/HttpOnly/i.test(setCookie), 'the cookie is HttpOnly');
  ok(/SameSite=Strict/i.test(setCookie), 'the cookie is SameSite=Strict');
  ok(/Max-Age=\d+/i.test(setCookie), 'the cookie has a lifetime');

  // ---------- pages ----------
  const gate = await fetch(`${BASE}/present`, { redirect: 'manual' });
  const gateHtml = await gate.text();
  ok(gate.status === 200 && /Enter the presenter key/.test(gateHtml), '/present without the cookie is the sign-in card');
  ok(!/id="deckmodal"/.test(gateHtml), 'and it does not leak dashboard markup');

  ok(/id="newname"/.test(await (await fetch(`${BASE}/present`, authed())).text()), 'with the cookie it is the chooser');
  ok((await status('/')) === 200, 'the bare student page is public');
  ok((await status('/s/ABC123')) === 200, 'a session link serves the student page');
  for (const p of ['/present.html', '/sessions.html', '/login.html']) {
    ok((await status(p)) === 404, `${p} is not fetchable directly`);
  }
  ok((await status('/present.css')) === 200, "the dashboard's stylesheet is served");
  ok((await status('/qr')) === 200, 'the projection QR page is public');

  // ---------- APIs ----------
  for (const p of ['/api/state', '/api/sessions', '/api/decks']) {
    ok((await status(p)) === 401, `${p} without the cookie is refused`);
  }
  ok((await status(`/api/decks/builtin`, { method: 'DELETE' })) === 401, 'deleting a deck needs the cookie');
  ok((await status(`/api/decks`, { method: 'POST' })) === 401, 'uploading a deck needs the cookie');
  ok(
    (await status(`/api/state?key=${encodeURIComponent(KEY)}`)) === 404,
    'the ?key= fallback still works for scripts (and finds no session)',
  );

  // ---------- a session ----------
  const made = await (await fetch(`${BASE}/api/sessions`, authed({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'auth' }),
  }))).json();
  const S = made.code;
  ok(/^[A-Z0-9]{6}$/.test(S || ''), `the key can create a session (${S})`);
  const gate2 = await (await fetch(`${BASE}/present?s=${S}`, { redirect: 'manual' })).text();
  ok(/Enter the presenter key/.test(gate2), 'a session dashboard asks for the key without the cookie');
  ok(/id="deckmodal"/.test(await (await fetch(`${BASE}/present?s=${S}`, authed())).text()), 'and is served with it');
  ok((await status(`/api/state?s=${S}`)) === 401, 'the state API needs the cookie');

  // ---------- sockets ----------
  const anon = socket('', false);
  await anon.open();
  anon.send({ type: 'join', role: 'presenter', session: S });
  ok(!!(await anon.wait((m) => m.type === 'error')), 'an unknown socket cannot become the presenter');
  await sleep(300);
  ok(anon.isClosed(), 'and it is closed');
  ok(!anon.msgs.some((m) => m.type === 'state' && 'decks' in m), 'never receiving dashboard data');

  const bogus = socket(`?key=${encodeURIComponent(KEY)}`);
  await bogus.open();
  bogus.send({ type: 'join', role: 'presenter', session: 'ZZZZZZ' });
  ok(!!(await bogus.wait((m) => m.type === 'error')), 'a keyed socket naming an unknown session is refused');

  const stu = socket('', false);
  await stu.open();
  stu.send({ type: 'join', role: 'student', token: 'tok-x', session: S });
  const sstate = await stu.wait((m) => m.type === 'state');
  ok(!!sstate && !('decks' in sstate), 'a student sees state, never the dashboard data');
  stu.send({ type: 'join', role: 'presenter', session: S });
  ok(!!(await stu.wait((m) => m.type === 'error')), 'escalating a student socket to presenter is refused');
  ok(!stu.msgs.some((m) => m.type === 'state' && 'decks' in m), 'and it still never receives it');

  const pres = socket('', true); // the cookie rides the WebSocket handshake
  await pres.open();
  pres.send({ type: 'join', role: 'presenter', session: S });
  const psnap = await pres.wait((m) => m.type === 'state' && 'decks' in m);
  ok(!!psnap, 'the presenter cookie authorises the socket');
  ok(psnap.session.code === S, 'and the snapshot names its session');

  // ---------- the page's own query parsing ----------
  const pageHtml = fs.readFileSync(path.join(root, 'private', 'present.html'), 'utf8');
  const block = /\/\/ >>> paramFromSearch([\s\S]*?)\/\/ <<< paramFromSearch/.exec(pageHtml);
  const fnSrc = block && /function paramFromSearch\(search, name\)[\s\S]*?\n\s*\}/.exec(block[1]);
  if (!fnSrc) {
    ok(false, 'could not find paramFromSearch in present.html');
  } else {
    const param = eval(`(${fnSrc[0]})`); // eslint-disable-line no-eval
    ok(param('?s=XY12Z9', 's') === 'XY12Z9', 'the page reads the session code');
    ok(param('?s=AB&x=1', 's') === 'AB', 'and stops at the end of the value');
    ok(param('?key=a+b=', 'key') === 'a+b=', 'and keeps a "+" in a value it is given');
    ok(param('', 's') === '', 'a missing parameter is empty');
  }

  for (const c of [anon, bogus, stu, pres]) {
    try { c.ws.close(); } catch { /* ignore */ }
  }
} catch (err) {
  console.log(`FAIL — ${err.message}`);
  failures++;
} finally {
  server.kill();
  await sleep(200);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL SECURITY TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
