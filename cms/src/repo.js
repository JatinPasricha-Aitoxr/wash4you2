'use strict';
// Content repository adapter. The site's content (src/data/*.json and
// src/assets/images/**) lives in Git. Two drivers behind one interface:
//   github - production: reads/writes through the GitHub REST API
//   local  - development/tests: a plain directory on disk
const fs = require('fs');
const path = require('path');
const config = require('./config');

const SAFE_PATH = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_\-./ ]+$/;
// The admin may only ever touch these locations in the repo.
const WRITABLE = [
  /^src\/data\/[A-Za-z0-9_\-/]+\.json$/,
  /^src\/assets\/images\/[A-Za-z0-9_\-/.]+$/,
  /^content\/posts\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/,   // blog posts: one Markdown file each
];
function assertWritable(p) {
  if (!SAFE_PATH.test(p) || !WRITABLE.some((re) => re.test(p))) throw new Error(`path not allowed: ${p}`);
}

// ---------------------------------------------------------------- local
function localDriver(root) {
  const abs = (p) => {
    const full = path.resolve(root, p);
    if (!full.startsWith(path.resolve(root) + path.sep)) throw new Error('path escapes repository');
    return full;
  };
  const walk = (dir, out) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f, out); else out.push(f);
    }
  };
  return {
    name: 'local',
    async health() { return { ok: true }; },
    async read(p) { const f = abs(p); return fs.existsSync(f) ? fs.readFileSync(f) : null; },
    async list(prefix) {
      const out = []; walk(abs(prefix), out);
      return out.map((f) => { const st = fs.statSync(f); return { path: path.relative(root, f).split(path.sep).join('/'), size: st.size, sha: `${st.mtimeMs}-${st.size}` }; });
    },
    // Names at the top of the repo (the site's page folders and files).
    async topLevel() { return new Set(fs.readdirSync(root)); },
    async commit(files, message) {
      for (const [p, v] of Object.entries(files)) {
        assertWritable(p);
        const f = abs(p);
        if (v === null) { if (fs.existsSync(f)) fs.unlinkSync(f); continue; }
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, v);
      }
      return `local-${Date.now()}`;
    },
  };
}

// --------------------------------------------------------------- github
function githubDriver(g) {
  const api = (p, opts = {}) => fetch(`https://api.github.com/repos/${g.owner}/${g.repo}${p}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${g.token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'wash4you-cms', ...(opts.headers || {}),
    },
  });
  // GitHub refusing the access token is the one failure the owner can fix in a minute, so say exactly that
  // (the generic "Something went wrong" hid it for days). `expose` lets the error handler show the message.
  const authError = (status) => Object.assign(new Error(
    `GitHub rejected the admin's access token (HTTP ${status}). Create a new fine-grained token for the ${g.repo} repository `
    + '(Contents: Read and write) and put it in the GITHUB_TOKEN environment variable of the admin app in Hostinger, then restart the app. '
    + 'Your drafts are safe in the admin and publish as soon as the token works.'), { status: 503, expose: true, code: 'github_auth' });
  const json = async (res) => {
    if (res.status === 401 || res.status === 403 && res.headers.get('x-ratelimit-remaining') !== '0') throw authError(res.status);
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
  let healthCache = null;
  async function health() {
    if (healthCache && Date.now() - healthCache.at < 60e3) return healthCache.value;
    let value;
    try {
      const res = await api('');
      if (res.ok) {
        const d = await res.json();
        value = d.permissions && d.permissions.push === false ? { ok: false, problem: 'The access token can read the repository but not write to it, so nothing can be published. Give it Contents: Read and write.' } : { ok: true };
      } else if (res.status === 401 || res.status === 403) value = { ok: false, problem: authError(res.status).message };
      else value = { ok: false, problem: `GitHub answered HTTP ${res.status}.` };
    } catch (e) { value = { ok: false, problem: `Could not reach GitHub: ${e.message}` }; }
    healthCache = { at: Date.now(), value };
    return value;
  }
  let treeCache = null;
  const invalidate = () => { treeCache = null; };
  async function tree() {
    if (treeCache && Date.now() - treeCache.at < 60e3) return treeCache.items;
    const d = await json(await api(`/git/trees/${encodeURIComponent(g.branch)}?recursive=1`));
    treeCache = { at: Date.now(), items: d.tree.filter((t) => t.type === 'blob') };
    return treeCache.items;
  }
  return {
    name: 'github',
    health,
    async read(p) {
      const res = await api(`/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(g.branch)}`,
        { headers: { Accept: 'application/vnd.github.raw+json' } });
      if (res.status === 404) return null;
      if (res.status === 401) throw authError(401);
      if (!res.ok) throw new Error(`GitHub ${res.status} reading ${p}`);
      return Buffer.from(await res.arrayBuffer());
    },
    async list(prefix) {
      return (await tree()).filter((t) => t.path.startsWith(prefix)).map((t) => ({ path: t.path, size: t.size, sha: t.sha }));
    },
    async topLevel() { return new Set((await tree()).map((t) => t.path.split('/')[0])); },
    // One atomic commit for all files (Git Data API).
    async commit(files, message) {
      for (const p of Object.keys(files)) assertWritable(p);
      const ref = await json(await api(`/git/ref/heads/${encodeURIComponent(g.branch)}`));
      const base = await json(await api(`/git/commits/${ref.object.sha}`));
      const entries = [];
      for (const [p, v] of Object.entries(files)) {
        if (v === null) { entries.push({ path: p, mode: '100644', type: 'blob', sha: null }); continue; }
        const blob = await json(await api('/git/blobs', { method: 'POST',
          body: JSON.stringify({ content: Buffer.from(v).toString('base64'), encoding: 'base64' }) }));
        entries.push({ path: p, mode: '100644', type: 'blob', sha: blob.sha });
      }
      const t = await json(await api('/git/trees', { method: 'POST',
        body: JSON.stringify({ base_tree: base.tree.sha, tree: entries }) }));
      const c = await json(await api('/git/commits', { method: 'POST',
        body: JSON.stringify({ message, tree: t.sha, parents: [ref.object.sha] }) }));
      await json(await api(`/git/refs/heads/${encodeURIComponent(g.branch)}`, { method: 'PATCH',
        body: JSON.stringify({ sha: c.sha, force: false }) }));
      invalidate();
      return c.sha;
    },
  };
}

function create(overrides = {}) {
  const driver = overrides.driver || config.repoDriver;
  if (driver === 'local') return localDriver(overrides.root || config.localRepoDir);
  if (!config.github.token && !overrides.github) throw new Error('GITHUB_TOKEN is not set');
  return githubDriver(overrides.github || config.github);
}
module.exports = { create, assertWritable, SAFE_PATH, githubDriver };
