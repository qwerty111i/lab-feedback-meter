// Demo traffic: simulates a class so the dashboard has something to show.
// Not part of the app — used for rehearsal and screenshots.
//
// Picks a session, creating one if none exist:
//   npm run demo
//   npm run demo -- ABC123        (a specific session)
// Honours PRESENTER_KEY when the server has one set.

import WebSocket from 'ws';

const BASE = process.env.DEMO_URL || `http://127.0.0.1:${process.env.PORT || 3000}`;
const KEY = process.env.PRESENTER_KEY || '';
const keyed = (path) => `${BASE}${path}${KEY ? `?key=${encodeURIComponent(KEY)}` : ''}`;

const TOTAL = 14;
// Ratings 1-5 for the first 11 students; the rest stay silent.
const RATINGS = [1, 1, 2, 2, 3, 3, 3, 4, 4, 5, 5];

const confusedNotes = [
  'the pipeline diagram — which stage is which?',
  'why we save $t0 before the call',
  'what actually goes in the delay slot?',
];

/** Use the code given on the command line, else the newest session, else make one. */
async function pickSession() {
  const arg = process.argv[2];
  if (arg) return arg.toUpperCase();

  const listed = await (await fetch(keyed('/api/sessions'))).json();
  if (listed.sessions && listed.sessions.length) return listed.sessions[0].code;

  const made = await (await fetch(keyed('/api/sessions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'demo' }),
  })).json();
  return made.code;
}

const SESSION = await pickSession();
console.log(`demo → session ${SESSION} at ${BASE}`);

const sockets = [];
for (let i = 0; i < TOTAL; i++) {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws${KEY ? `?key=${encodeURIComponent(KEY)}` : ''}`);
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', role: 'student', token: `demo-${i}`, session: SESSION })));
  ws.on('error', () => {});
  sockets.push(ws);
}

setTimeout(() => {
  const send = (i, msg) => { if (sockets[i]?.readyState === 1) sockets[i].send(JSON.stringify(msg)); };
  RATINGS.forEach((value, i) => send(i, { type: 'respond', value }));
  confusedNotes.forEach((text, i) => send(i, { type: 'respond', value: RATINGS[i], comment: text }));
}, 900);

setInterval(() => {
  for (const ws of sockets) if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'heartbeat' }));
}, 20000);
