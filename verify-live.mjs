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

// The key in both forms: raw (pasted into the address bar) and percent-encoded
// (what the dashboard's own JavaScript builds before opening the socket).
const forms = [
  ['raw', KEY],
  ['percent-encoded', encodeURIComponent(KEY)],
];
let stateJson = null;
for (const [label, k] of forms) {
  const code = await status(`/api/state?key=${k}`);
  ok(code === 200, `/api/state with the ${label} key -> 200 (got ${code})`);
  if (code === 200 && !stateJson) {
    stateJson = await (await fetch(`${BASE}/api/state?key=${k}`)).json();
  }
}
if (stateJson) {
  console.log(`  joinUrl  ${stateJson.joinUrl}`);
  console.log(`  slides   ${stateJson.slideCount}`);
  console.log(`  students ${stateJson.students}`);
  console.log(`  enabled  ${stateJson.enabled}`);
  ok(stateJson.joinUrl === `${BASE}/`, 'the QR / join URL points at the public address');
  ok(stateJson.slideCount > 0, `the deployed deck has slides (${stateJson.slideCount})`);
}

// The DEPLOYED page's own key parsing — this is what reported "Not authorised".
try {
  const html = await (await fetch(`${BASE}/present?key=${KEY}`)).text();
  const block = /\/\/ >>> keyFromSearch([\s\S]*?)\/\/ <<< keyFromSearch/.exec(html);
  const fnSrc = block && /function keyFromSearch\(search\)[\s\S]*?\n\s*\}/.exec(block[1]);
  if (!fnSrc) {
    ok(false, 'could not find keyFromSearch in the deployed dashboard page');
  } else {
    const keyFromSearch = eval(`(${fnSrc[0]})`); // eslint-disable-line no-eval
    ok(keyFromSearch(`?key=${KEY}`) === KEY, "the deployed page keeps '+' in the key");
  }
} catch (e) {
  ok(false, `deployed page check failed: ${e.message}`);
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

// Both key forms on the socket too: the raw one a browser sends, and the
// percent-encoded one the dashboard page builds. The second is the one that
// produced "Not authorised".
for (const [label, k] of forms) {
  const c = sock(`?key=${k}`);
  await c.open();
  c.send({ type: 'join', role: 'presenter' });
  const got = await waitFor(c.msgs, (m) => m.type === 'state' && 'counts' in m);
  ok(!!got, `presenter socket with the ${label} key works`);
  try { c.ws.close(); } catch { /* ignore */ }
}

try { anon.ws.close(); } catch { /* ignore */ }

console.log(`\n${fails === 0 ? 'ALL LIVE CHECKS PASSED' : fails + ' LIVE CHECK(S) FAILED'}`);
process.exit(fails ? 1 : 0);
