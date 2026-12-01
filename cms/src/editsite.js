'use strict';
// The editable build of the site (every page rendered with data-cms bindings).
// Production: downloaded from the repo's `cms-edit` branch (built by GitHub Actions).
// Local development: just the repo's dist-edit/ folder.
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const config = require('./config');

function dir() { return config.repoDriver === 'local' && !process.env.EDIT_SITE_DIR ? path.join(config.localRepoDir, 'dist-edit') : config.editSiteDir; }

function safeFile(rel) {
  const root = path.resolve(dir());
  let full = path.resolve(root, rel.replace(/^\/+/, ''));
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  if (fs.existsSync(full) && fs.statSync(full).isDirectory()) full = path.join(full, 'index.html');
  return fs.existsSync(full) && fs.statSync(full).isFile() ? full : null;
}
function status() {
  const root = dir();
  const has = fs.existsSync(path.join(root, 'index.html'));
  return { ready: has, dir: root, builtAt: has ? fs.statSync(path.join(root, 'index.html')).mtimeMs : null, downloadedWithoutToken: !!lastRefresh.anonymous };
}
let lastRefresh = { at: null, anonymous: false };
// The site's repository is public, so the editor copy can be downloaded without the access token. A rejected
// or missing token therefore no longer leaves the editor empty or stale; only publishing needs the token.
async function download(branch, token) {
  const g = config.github;
  const headers = { 'User-Agent': 'wash4you-cms', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`https://api.github.com/repos/${g.owner}/${g.repo}/zipball/${encodeURIComponent(branch)}`, { headers, redirect: 'follow' });
}
async function refresh() {
  const g = config.github;
  let anonymous = false;
  let res = g.token ? await download(g.editBranch, g.token) : null;
  if (!res || res.status === 401 || res.status === 403) { res = await download(g.editBranch, null); anonymous = true; }
  if (!res.ok) throw new Error(`GitHub ${res.status} downloading the ${g.editBranch} branch. Has the "Publish site (admin)" workflow run yet?`);
  const zip = new AdmZip(Buffer.from(await res.arrayBuffer()));
  const root = path.resolve(config.editSiteDir);
  const tmp = root + '.new';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  for (const e of zip.getEntries()) {
    if (e.isDirectory) continue;
    const rel = e.entryName.split('/').slice(1).join('/');          // drop the "<repo>-<sha>/" prefix
    if (!rel || rel.includes('..')) continue;
    const dest = path.resolve(tmp, rel);
    if (!dest.startsWith(tmp + path.sep)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.getData());
  }
  fs.rmSync(root + '.old', { recursive: true, force: true });
  if (fs.existsSync(root)) fs.renameSync(root, root + '.old');
  fs.renameSync(tmp, root);
  fs.rmSync(root + '.old', { recursive: true, force: true });
  lastRefresh = { at: Date.now(), anonymous };
  return status();
}
// Make sure the editor copy exists. If it is missing (first start, or the host wiped it on a
// redeploy) download it once, shared between concurrent callers. Never throws.
let pending = null;
function ensure() {
  if (status().ready || config.repoDriver === 'local') return Promise.resolve(status());
  if (!pending) pending = refresh().catch((e) => { console.error('Editor build download failed:', e.message); return status(); }).finally(() => { pending = null; });
  return pending;
}
// After a publish the site rebuild takes a few minutes; fetch the new editor build when it should be ready.
function refreshLater() {
  if (config.repoDriver === 'local') return;
  for (const sec of [150, 330]) setTimeout(() => refresh().catch((e) => console.error('Scheduled editor refresh failed:', e.message)), sec * 1000).unref();
}
// Keep the editor copy current without anyone pressing a button: on start-up (a redeploy often changes what the
// editor needs) and then every 30 minutes (the site is also rebuilt by code changes, not only by admin publishes).
function keepFresh() {
  if (config.repoDriver === 'local') return;
  const run = () => refresh().catch((e) => console.error('Editor build download failed:', e.message));
  run();
  setInterval(run, 30 * 60 * 1000).unref();
}
module.exports = { dir, safeFile, status, refresh, ensure, refreshLater, keepFresh };
