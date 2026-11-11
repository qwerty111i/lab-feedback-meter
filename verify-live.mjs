// Live deployment check. Verifies the hosted app is up, that the dashboard is
// actually locked, and that the key works the way a browser would send it.
//
//   node verify-live.mjs https://your-app.onrender.com 'your-key'
//
// Sends the key RAW (with a literal + if it has one), because that is what a
// browser transmits when you paste a key into the address bar.

import WebSocket from 'ws';

const BASE = (process.argv[2] || '').replace(/\/+$/, '');
const KEY = process.argv[3] || '';
if (!BASE) {
  console.error("usage: node verify-live.mjs <base-url> <key>");
  process.exit(1);
}

let fails = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) fails++;
};

const started = Date.now();
const elapsed = () => `${Math.round((Date.now() - started) / 1000)}s`;

async function status(path) {
  try {
    const r = await fetch(BASE + path, { redirect: 'manual' });
    return r.status;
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

ok((await status('/present')) === 401, '/present without a key is refused');
ok((await status('/present.html')) === 404, '/present.html is not fetchable directly');
ok((await status('/api/state')) === 401, '/api/state without a key is refused');

// The key, sent raw — exactly as a browser would.
const raw = `/api/state?key=${KEY}`;
const rawStatus = await status(raw);
ok(rawStatus === 200, `/api/state with the raw key -> 200 (got ${rawStatus})`);

if (rawStatus === 200) {
  const s = await (await fetch(BASE + raw)).json();
  console.log(`  joinUrl  ${s.joinUrl}`);
  console.log(`  slides   ${s.slideCount}`);
  console.log(`  students ${s.students}`);
  console.log(`  enabled  ${s.enabled}`);
  ok(s.joinUrl === `${BASE}/`, 'the QR / join URL points at the public address');
  ok(s.slideCount > 0, `the deployed deck has slides (${s.slideCount})`);
} else {
  const enc = await status(`/api/state?key=${encodeURIComponent(KEY)}`);
  console.log(`  (percent-encoded key gives ${enc})`);
}

const qr = await fetch(`${BASE}/api/qr.png`);
ok(qr.status === 200 && String(qr.headers.get('content-type')).includes('image/png'), `qr.png is served as a PNG (${qr.status})`);

// ---- WebSocket ----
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
    await new Promise((r) => setTimeout(r, 60));
  }
  return null;
}

console.log('');
const anon = sock('');
await anon.open();
anon.send({ type: 'join', role: 'presenter' });
ok(!!(await waitFor(anon.msgs, (m) => m.type === 'error')), 'an unknown socket cannot become the presenter');
ok(!anon.msgs.some((m) => m.type === 'state' && 'counts' in m), 'and it never receives dashboard data');

const good = sock(`?key=${KEY}`);
await good.open();
good.send({ type: 'join', role: 'presenter' });
const st = await waitFor(good.msgs, (m) => m.type === 'state' && 'counts' in m);
ok(!!st, 'the keyed socket IS the presenter (your dashboard works)');

try { anon.ws.close(); good.ws.close(); } catch { /* ignore */ }

console.log(`\n${fails === 0 ? 'ALL LIVE CHECKS PASSED' : fails + ' LIVE CHECK(S) FAILED'}`);
process.exit(fails ? 1 : 0);
