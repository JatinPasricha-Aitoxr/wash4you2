'use strict';
// GitHub trouble must be explained, not hidden: a rejected token gives a clear message (and still lets the
// editor copy download, because the repository is public), and the overview survives it.
const test = require('node:test');
const assert = require('node:assert/strict');
const AdmZip = require('adm-zip');

test('the overview still loads and reports the repository as healthy when it is', async () => {
  const { boot } = require('./helper');
  const env = await boot(); const c = env.client; await c.login();
  try {
    const r = await c.get('/admin/api/overview');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.github, { ok: true });
  } finally { await env.close(); }
});

const zip = () => { const z = new AdmZip(); z.addFile('repo-abc/index.html', Buffer.from('<html>edit copy</html>')); z.addFile('repo-abc/about-us/index.html', Buffer.from('<html>about</html>')); return z.toBuffer(); };

test('the editor copy downloads without the token when GitHub rejects it, and says so', async () => {
  const config = require('../src/config');
  config.editSiteDir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'w4u-es-')) + '/site';
  config.github.token = 'revoked'; config.github.owner = 'o'; config.github.repo = 'r'; config.github.editBranch = 'cms-edit';
  const editsite = require('../src/editsite');
  const calls = [];
  const real = global.fetch;
  global.fetch = async (url, opts) => {
    const auth = opts && opts.headers && opts.headers.Authorization; calls.push(auth ? 'token' : 'anonymous');
    return auth ? new Response('{"message":"Bad credentials"}', { status: 401 }) : new Response(zip(), { status: 200 });
  };
  try {
    const st = await editsite.refresh();
    assert.deepEqual(calls, ['token', 'anonymous']);
    assert.equal(st.ready, true); assert.equal(st.downloadedWithoutToken, true);
    assert.ok(editsite.safeFile('about-us/'), 'pages are readable');
  } finally { global.fetch = real; }
});

test('a rejected token produces a message that names the fix, and the error handler shows it', async () => {
  const { githubDriver } = require('../src/repo');
  assert.equal(typeof githubDriver, 'function');
  const real = global.fetch;
  global.fetch = async () => new Response('{"message":"Bad credentials"}', { status: 401 });
  try {
    const d = githubDriver({ owner: 'o', repo: 'r', branch: 'main', token: 'x' });
    const h = await d.health();
    assert.equal(h.ok, false); assert.match(h.problem, /GITHUB_TOKEN/);
    await assert.rejects(() => d.list('src/'), (e) => e.status === 503 && e.expose === true && /GITHUB_TOKEN/.test(e.message));
    await assert.rejects(() => d.read('src/data/site.json'), (e) => e.expose === true);
  } finally { global.fetch = real; }
});

