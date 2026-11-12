// Live deployment check. Verifies the hosted app is up, that the dashboard is
// actually locked, and that the key works the way a browser sends it.
//
//   node verify-live.mjs https://your-app.onrender.com 'your-key'
//
// Creates a temporary session for the socket checks and deletes it afterwards,
// so it never disturbs a session you are actually using.

import WebSocket from 'ws';

const BASE = (process.argv[2] || '').replace(/\/+$/, '');
const KEY = process.argv[3] || '';
if (!BASE) {
  console.error('usage: node verify-live.mjs <base-url> <key>');
  process.exit(1);
}

let fails = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) fails++;
};

const started = Date.now();
const elapsed = () => `${Math.round((Date.now() - started) / 1000)}s`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// URLSearchParams is safe for *building*: it encodes "+" as %2B, which the
// server decodes back correctly. Only reading a query with it is the trap.
function url(path, extra) {
  const p = new URLSearchParams();
  if (KEY) p.set('key', KEY);
  for (const [k, v] of Object.entries(extra || {})) p.set(k, v);
  const qs = p.toString();
  return `${BASE}${path}${qs ? `?${qs}` : ''}`;
}

async function status(path) {
  try {
    return (await fetch(BASE + path, { redirect: 'manual' })).status;
  } catch (e) {
    return `ERR(${e.message})`;
  }
}

console.log(`target     ${BASE}`);
console.log(`key        ${KEY.length} chars${KEY.includes('+') ? ' (contains a literal +)' : ''}`);
console.log('warming up — the first request may take 30-60s on a free instance…\n');

const home = await status('/');
console.log(`  GET /            ${home}   (after ${elapsed()})\n`);
ok(home === 200, 'the student page loads');

// ---------- locks ----------
const gateRes = await fetch(`${BASE}/present`, { redirect: 'manual' });
const gateHtml = await gateRes.text();
ok(
  gateRes.status === 200 && /Enter the presenter key/.test(gateHtml),
  '/present without the cookie serves the sign-in card',
);
ok(!/id="deckmodal"/.test(gateHtml), 'and does not leak the dashboard markup');
ok((await status('/present.html')) === 404, '/present.html is not fetchable directly');
ok((await status('/sessions.html')) === 404, '/sessions.html is not fetchable directly');
ok((await status('/api/state')) === 401, '/api/state without a key is refused');
ok((await status('/api/sessions')) === 401, '/api/sessions without a key is refused');

// ---------- a temporary session ----------
let SESSION = '';
let tempCode = '';
try {
  const made = await (await fetch(url('/api/sessions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'verify (temporary)' }),
  })).json();
  tempCode = made.code || '';
  SESSION = tempCode;
  ok(/^[A-Z0-9]{6}$/.test(tempCode), `created a temporary session (${tempCode})`);
  ok((await status(`/s/${tempCode}`)) === 200, 'the session link serves the student page');
} catch (e) {
  ok(false, `could not create a session: ${e.message}`);
}

if (SESSION) {
  const snapshot = await (await fetch(url('/api/state', { s: SESSION }))).json();
  console.log(`  joinUrl  ${snapshot.joinUrl}`);
  console.log(`  decks    ${(snapshot.decks || []).map((d) => `${d.name} (${d.slides} slides)`).join(', ') || 'none'}`);
  ok(snapshot.session && snapshot.session.code === SESSION, 'the snapshot names its session');
  ok(/\/s\/[A-Z0-9]{6}$/.test(snapshot.joinUrl || ''), 'the QR / join URL is the session link');
  ok(snapshot.session.deckId === null && snapshot.slideCount === 0, 'a new session starts with no deck chosen');
  ok(
    (snapshot.decks || []).some((d) => d.slides > 0),
    'the deck library survived the deploy',
  );
  ok((await status(`/api/state?key=${KEY}&s=${SESSION}`)) === 200, '/api/state with the raw key is served');
  ok(
    (await status(`/api/state?key=${encodeURIComponent(KEY)}&s=${SESSION}`)) === 200,
    '/api/state with a percent-encoded key is served too',
  );
  ok((await status(`/api/state?key=${KEY}&s=ZZZZZZ`)) === 404, 'an unknown session is refused');

  const qr = await fetch(url('/api/qr.png', { s: SESSION }));
  ok(qr.status === 200 && String(qr.headers.get('content-type')).includes('image/png'), `a session QR is a PNG (${qr.status})`);
  const qrPage = await fetch(url('/qr', { s: SESSION }));
  ok(qrPage.status === 200, 'the full-screen join page is served');
}

// ---------- the dashboard page parses the key correctly ----------
try {
  const html = await (await fetch(url('/present', { s: SESSION }))).text();
  const block = /\/\/ >>> paramFromSearch([\s\S]*?)\/\/ <<< paramFromSearch/.exec(html);
  const fnSrc = block && /function paramFromSearch\(search, name\)[\s\S]*?\n\s*\}/.exec(block[1]);
  if (!fnSrc) {
    ok(false, 'could not find paramFromSearch in the deployed dashboard page');
  } else {
    const param = eval(`(${fnSrc[0]})`); // eslint-disable-line no-eval
    ok(param(`?key=${KEY}`, 'key') === KEY, "the deployed page keeps '+' in the key");
    ok(param(`?s=${SESSION}`, 's') === SESSION, 'and reads the session code');
  }
} catch (e) {
  ok(false, `deployed page check failed: ${e.message}`);
}

// ---------- WebSocket ----------
function sock(query) {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws${query}`);
  const msgs = [];
  let closed = false;
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  ws.on('close', () => { closed = true; });
  ws.on('error', () => {});
  return {
    ws,
    msgs,
    isClosed: () => closed,
    open: () => new Promise((res) => ws.on('open', res)),
    send: (o) => ws.send(JSON.stringify(o)),
  };
}

async function waitFor(msgs, pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = msgs.find(pred);
    if (hit) return hit;
    await sleep(60);
  }
  return null;
}

console.log('');
const anon = sock('');
await anon.open();
anon.send({ type: 'join', role: 'presenter', session: SESSION || 'AAAAAA' });
ok(!!(await waitFor(anon.msgs, (m) => m.type === 'error')), 'an unknown socket cannot become the presenter');
ok(!anon.msgs.some((m) => m.type === 'state' && 'counts' in m), 'and it never receives dashboard data');

for (const [label, k] of [['raw', KEY], ['percent-encoded', encodeURIComponent(KEY)]]) {
  const c = sock(`?key=${k}`);
  await c.open();
  c.send({ type: 'join', role: 'presenter', session: SESSION });
  const got = await waitFor(c.msgs, (m) => m.type === 'state' && 'decks' in m);
  ok(!!got, `presenter socket with the ${label} key works`);
  try { c.ws.close(); } catch { /* ignore */ }
}

// ---------- clean up the temporary session ----------
if (tempCode) {
  const del = await fetch(url(`/api/sessions/${tempCode}`), { method: 'DELETE' });
  ok(del.status === 200, 'the temporary session is deleted again');
  ok((await status(`/api/state?key=${KEY}&s=${tempCode}`)) === 404, 'and is gone');
}

try { anon.ws.close(); } catch { /* ignore */ }

console.log(`\n${fails === 0 ? 'ALL LIVE CHECKS PASSED' : fails + ' LIVE CHECK(S) FAILED'}`);
process.exit(fails ? 1 : 0);
