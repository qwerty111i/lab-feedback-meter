// Verifies the "commit decks to GitHub" path against a FAKE GitHub API, so the
// whole call sequence is exercised without touching a real repository.
//
//   npm run test:git

import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDeckPdf } from './test-helpers.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4400 + Math.floor(Math.random() * 150);
const API_PORT = 4600 + Math.floor(Math.random() * 150);
const KEY = 'git-test-key';
const TMP = path.join(os.tmpdir(), `lfm-git-${process.pid}`);
const DECKS = path.join(TMP, 'decks');
const DATA = path.join(TMP, 'data');
const BASE = `http://127.0.0.1:${PORT}`;
const API = `http://127.0.0.1:${API_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} — ${msg}`);
  if (!cond) failures++;
};

fs.mkdirSync(DECKS, { recursive: true });

// ------------------------------------------------------------------ fake API
const calls = [];
// What the fake repo currently holds under decks/, kept in step with commits.
const repoTree = new Set(['decks/decks.json', 'decks/OLDONE/001.png', 'README.md']);
let blobSeq = 0;
let lastTree = null;
let lastCommit = null;
let lastRef = null;

const api = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let json = null;
    try { json = body ? JSON.parse(body) : null; } catch { /* ignore */ }
    calls.push({ method: req.method, url: req.url, json });
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && req.url === '/repos/o/r/git/ref/heads/main') {
      return send(200, { object: { sha: 'basecommit1' } });
    }
    if (req.method === 'GET' && req.url === '/repos/o/r/git/commits/basecommit1') {
      return send(200, { tree: { sha: 'basetree1' } });
    }
    if (req.method === 'GET' && req.url.startsWith('/repos/o/r/git/trees/basetree1')) {
      return send(200, { tree: [...repoTree].map((p) => ({ type: 'blob', path: p })) });
    }
    if (req.method === 'POST' && req.url === '/repos/o/r/git/blobs') {
      return send(201, { sha: `blob${++blobSeq}` });
    }
    if (req.method === 'POST' && req.url === '/repos/o/r/git/trees') {
      lastTree = json;
      // Keep the fake repo in step, so a later commit sees what this one added.
      for (const e of json.tree || []) {
        if (e.sha === null) repoTree.delete(e.path);
        else repoTree.add(e.path);
      }
      return send(201, { sha: 'newtree1' });
    }
    if (req.method === 'POST' && req.url === '/repos/o/r/git/commits') {
      lastCommit = json;
      return send(201, { sha: 'newcommit1' });
    }
    if (req.method === 'PATCH' && req.url === '/repos/o/r/git/refs/heads/main') {
      lastRef = json;
      return send(200, { ok: true });
    }
    return send(404, { message: `unexpected ${req.method} ${req.url}` });
  });
});

await new Promise((resolve) => api.listen(API_PORT, resolve));

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: DATA,
    DECKS_DIR: DECKS,
    SLIDES_DIR: path.join(TMP, 'slides'),
    PRESENTER_KEY: KEY,
    GITHUB_API: API,
    GITHUB_REPO: 'o/r',
    GITHUB_TOKEN: 'fake-token',
    GITHUB_BRANCH: 'main',
  },
  stdio: 'ignore',
});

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

try {
  if (!(await waitForServer())) throw new Error('server did not start');

  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: KEY }),
    redirect: 'manual',
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  ok(!!cookie, 'signed in for the upload');

  // A session, because /api/state is per session.
  const made = await (await fetch(`${BASE}/api/sessions`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'git' }),
  })).json();
  const S = made.code;

  const state = await (await fetch(`${BASE}/api/state?s=${S}`, { headers: { cookie } })).json();
  ok(state.persist === 'git', 'the dashboard is told decks are persisted to git');
  ok(Array.isArray(state.decks) && state.decks.length === 0, 'the library starts empty');

  // ---- upload ----
  const pdf = makeDeckPdf(['Git 1', 'Git 2']);
  const up = await fetch(`${BASE}/api/decks?name=GitTest`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/pdf' },
    body: pdf,
  });
  const body = await up.json();
  ok(up.status === 200 && body.slides === 2, `the deck rendered (${body.slides} slides)`);
  ok(body.saved === 'newcommit1', `the response reports the commit (${body.saved})`);
  ok(!body.gitProblem, 'no git problem reported');

  // ---- what the commit contained ----
  const blobPosts = calls.filter((c) => c.method === 'POST' && c.url === '/repos/o/r/git/blobs');
  // decks.json + the two rendered slides
  ok(blobPosts.length === 3, `three files were uploaded as blobs (got ${blobPosts.length})`);

  const treeEntries = lastTree?.tree || [];
  const added = treeEntries.filter((e) => e.sha !== null).map((e) => e.path).sort();
  ok(added.length === 3 && added.every((p) => p.startsWith('decks/')), `added paths are all under decks/ (${added.join(', ')})`);

  const deleted = treeEntries.filter((e) => e.sha === null).map((e) => e.path);
  ok(deleted.length === 1 && deleted[0] === 'decks/OLDONE/001.png', `the vanished deck is deleted upstream (${deleted.join(', ')})`);
  ok(!treeEntries.some((e) => e.path === 'README.md'), 'files outside decks/ are left alone');

  ok(lastTree?.base_tree === 'basetree1', 'the commit is based on the current tree');
  ok(/^Add deck: /.test(lastCommit?.message || ''), `the commit message describes it (${lastCommit?.message})`);
  ok(lastCommit?.parents?.[0] === 'basecommit1', 'the commit has the right parent');
  ok(lastRef?.sha === 'newcommit1', 'the branch is advanced to the new commit');

  // ---- a named preset lives beside the decks ----
  calls.length = 0;
  lastTree = null;
  lastCommit = null;
  const createdPreset = await fetch(`${BASE}/api/presets/${body.id}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Git preset' }),
  });
  const createdBody = await createdPreset.json();
  ok(
    createdPreset.status === 200 && createdBody.saved === 'newcommit1' && createdBody.preset,
    'creating a preset commits it',
  );
  const presetAdded = (lastTree?.tree || []).filter((e) => e.sha !== null).map((e) => e.path);
  ok(presetAdded.includes('decks/presets.json'), `presets.json lands beside the decks (${presetAdded.join(', ')})`);
  ok(
    /^Add question preset: /.test(lastCommit?.message || ''),
    `the commit message names the preset (${lastCommit?.message})`,
  );

  calls.length = 0;
  const savedQuestion = await fetch(`${BASE}/api/presets/${body.id}/${createdBody.preset.id}/1`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ question: { type: 'freetext', prompt: 'Why?' } }),
  });
  ok(savedQuestion.status === 200, 'a slide question saves into the preset');
  const planFile = JSON.parse(fs.readFileSync(path.join(DECKS, 'presets.json'), 'utf8'));
  const storedPreset = planFile.decks?.[body.id]?.presets?.[0];
  ok(storedPreset?.questions?.['1']?.prompt === 'Why?', 'the preset is written beside the decks');
  ok(calls.length === 0, 'autosaving a question does not commit on every keystroke');

  // ---- deleting the deck removes it upstream ----
  const deckId = body.id;
  calls.length = 0;
  lastTree = null;
  const del = await fetch(`${BASE}/api/decks/${deckId}`, { method: 'DELETE', headers: { cookie } });
  const delBody = await del.json();
  ok(del.status === 200 && !delBody.gitProblem, 'deleting the deck commits cleanly too');
  const delEntries = (lastTree?.tree || []).filter((e) => e.sha === null).map((e) => e.path);
  ok(delEntries.some((p) => p.startsWith(`decks/${deckId}/`)), 'its slides are removed from the repo');
  const delAdded = (lastTree?.tree || []).filter((e) => e.sha !== null).map((e) => e.path);
  ok(delAdded.includes('decks/presets.json'), 'the preset file is committed with the deletion');
  const planAfter = JSON.parse(fs.readFileSync(path.join(DECKS, 'presets.json'), 'utf8'));
  ok(!planAfter.decks?.[deckId], 'and the deleted deck’s presets go with it');

  // ---- the library is empty again, and the index was committed along the way ----
  const after = await (await fetch(`${BASE}/api/state?s=${S}`, { headers: { cookie } })).json();
  ok(after.decks.length === 0, 'the local library is empty again');
} catch (err) {
  console.log(`FAIL — ${err.message}`);
  failures++;
} finally {
  server.kill();
  api.close();
  await sleep(200);
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL GIT TESTS PASSED' : failures + ' TEST(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);
