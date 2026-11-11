// Demo traffic: simulates a class so the presenter dashboard has something to show.
// Not part of the app — used for rehearsal and screenshots.
import WebSocket from 'ws';

const PORT = process.env.PORT || 3000;
const url = `ws://127.0.0.1:${PORT}/ws`;

const CONFUSED = 5;
const UNDERSTOOD = 6;
const TOTAL = 14; // the rest stay silent

const confusedNotes = [
  'the pipeline diagram — which stage is which?',
  'why we save $t0 before the call',
  'what actually goes in the delay slot?',
];
const okNotes = ['the worked example helped'];

const sockets = [];
for (let i = 0; i < TOTAL; i++) {
  const ws = new WebSocket(url);
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', role: 'student', token: `demo-${i}` })));
  ws.on('error', () => {});
  sockets.push(ws);
}

setTimeout(() => {
  const send = (i, msg) => { if (sockets[i]?.readyState === 1) sockets[i].send(JSON.stringify(msg)); };
  for (let i = 0; i < CONFUSED; i++) send(i, { type: 'respond', value: 'confused' });
  for (let i = CONFUSED; i < CONFUSED + UNDERSTOOD; i++) send(i, { type: 'respond', value: 'ok' });
  confusedNotes.forEach((text, i) => send(i, { type: 'respond', value: 'confused', comment: text }));
  send(CONFUSED, { type: 'respond', value: 'ok', comment: okNotes[0] });
}, 900);

setInterval(() => {
  for (const ws of sockets) if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'heartbeat' }));
}, 20000);
