// Commit the decks directory back to GitHub, so an uploaded deck survives a host
// with an ephemeral disk (Render's free tier).
//
// Uses the Git Data API so a whole deck lands as ONE commit rather than one
// commit per slide. Entirely optional: with no token configured, uploading still
// works — the deck just lives only on this host's disk, and the dashboard says so.
//
//   GITHUB_REPO        owner/name            (required to enable)
//   GITHUB_TOKEN       token with Contents: read+write on that repo
//   GITHUB_BRANCH      branch to commit to   (default: main)
//   GITHUB_API         API base              (default https://api.github.com)
//   DECKS_REPO_PATH    repo path to mirror   (default: decks)

import fs from 'node:fs';
import path from 'node:path';

const API = (process.env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const REPO = process.env.GITHUB_REPO || '';
const TOKEN = process.env.GITHUB_TOKEN || '';
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const PREFIX = (process.env.DECKS_REPO_PATH || 'decks').replace(/^\/+|\/+$/g, '');

export function gitEnabled() {
  return !!(REPO && TOKEN);
}

async function gh(method, routePath, body) {
  const res = await fetch(`${API}${routePath}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'lab-feedback-meter',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  if (!res.ok) {
    throw new Error(`GitHub ${method} ${routePath} → ${res.status} ${(json && json.message) || text.slice(0, 140)}`);
  }
  return json;
}

function walk(dir, rel, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(full, r, out);
    else out.push({ rel: r, buf: fs.readFileSync(full) });
  }
  return out;
}

/**
 * Mirror `dir` into `<PREFIX>/` on the configured branch, as a single commit.
 * Files present locally are added; files in the repo but gone locally are removed.
 * Returns { skipped } when git is not configured or nothing changed.
 */
export async function syncDecks(dir, message) {
  if (!gitEnabled()) return { skipped: 'git not configured' };
  if (!fs.existsSync(dir)) return { skipped: 'no decks directory' };

  const local = walk(dir, '', []);
  if (!local.length) return { skipped: 'nothing to commit' };

  const ref = await gh('GET', `/repos/${REPO}/git/ref/heads/${encodeURIComponent(BRANCH)}`);
  const baseSha = ref.object.sha;
  const baseCommit = await gh('GET', `/repos/${REPO}/git/commits/${baseSha}`);
  const baseTree = baseCommit.tree.sha;

  const listing = await gh('GET', `/repos/${REPO}/git/trees/${baseTree}?recursive=1`);
  const inRepo = new Set(
    (listing.tree || [])
      .filter((t) => t.type === 'blob' && t.path.startsWith(`${PREFIX}/`))
      .map((t) => t.path),
  );

  const entries = [];
  for (const f of local) {
    const blob = await gh('POST', `/repos/${REPO}/git/blobs`, {
      content: f.buf.toString('base64'),
      encoding: 'base64',
    });
    const p = `${PREFIX}/${f.rel}`;
    entries.push({ path: p, mode: '100644', type: 'blob', sha: blob.sha });
    inRepo.delete(p);
  }

  // Anything still in the repo but gone locally is a deleted deck.
  const removed = [...inRepo];
  for (const p of removed) entries.push({ path: p, mode: '100644', type: 'blob', sha: null });

  const tree = await gh('POST', `/repos/${REPO}/git/trees`, { base_tree: baseTree, tree: entries });
  const commit = await gh('POST', `/repos/${REPO}/git/commits`, {
    message,
    tree: tree.sha,
    parents: [baseSha],
  });
  await gh('PATCH', `/repos/${REPO}/git/refs/heads/${encodeURIComponent(BRANCH)}`, { sha: commit.sha });

  return { commit: commit.sha, added: local.length, removed: removed.length };
}
