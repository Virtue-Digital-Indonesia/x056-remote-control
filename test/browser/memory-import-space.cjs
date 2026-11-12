// "Import source material" for a Primary Project: one request per conversation
// with visible progress, and a proxy timeout (HTML 504) reads as plain words,
// not Safari's "The string did not match the expected pattern".
// Start fixture.ts first (with X056_PROJECT_SPACES_ENABLED=1 X056_CHAT_ENABLED=1).
const assert = require('node:assert/strict');
const { chromium } = require('/usr/local/lib/node_modules/playwright');
const base = process.argv[2] || 'http://127.0.0.1:8775', token = 'browser-fixture-token-0123456789';
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.addInitScript((t) => localStorage.setItem('x056_token', t), token);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const api = async (path, data) => {
      const r = await context.request[data ? 'post' : 'get'](base + path, { headers: { Authorization: 'Bearer ' + token }, ...(data ? { data } : {}) });
      assert(r.ok(), await r.text());
      return r.json();
    };
    const id = Date.now(), space = await api('/api/project-spaces', { requestId: 'import-space-' + id, name: 'Import rebuild ' + id });
    const chats = [];
    for (const n of [1, 2, 3]) chats.push(await api('/api/chats', { requestId: `import-chat-${n}-${id}`, spaceId: space.id, name: `Import chat ${n}`, provider: 'claude' }));

    // 1. One request per conversation, each naming the member, with progress.
    const bodies = [], seen = [];
    await page.route('**/api/memory/ingest', async (route) => {
      bodies.push(JSON.parse(route.request().postData()));
      await new Promise((r) => setTimeout(r, 400));
      await route.continue();
    });
    await page.goto(base + '/projects/' + space.id + '/memory');
    await page.waitForFunction((sid) => document.getElementById('memoryProject')?.value === sid && !document.getElementById('crMemory').hidden, space.id);
    await page.locator('#memoryImport').click();
    const dialog = page.locator('dialog[open]').last(), status = dialog.locator('[role=status]'), alert = dialog.locator('[role=alert]');
    await dialog.getByRole('button', { name: 'Import sources', exact: true }).click();
    for (const k of [1, 2, 3]) {
      await status.filter({ hasText: `conversation ${k} of 3` }).waitFor();
      seen.push(await status.textContent());
    }
    await status.filter({ hasText: 'new sources' }).waitFor();
    assert.equal(bodies.length, 3);
    assert.deepEqual(bodies.map((b) => [b.spaceId, b.projectId, b.sessionId]).sort(), chats.map((c) => [space.id, c.id, c.lastSessionId]).sort());
    assert(seen.every((s) => s.startsWith(`Importing Import rebuild ${id}: conversation `)), seen.join(' | '));
    assert.equal(await alert.textContent(), '');

    // 2. A proxy timeout: nginx's HTML 504 page on every request.
    await page.unroute('**/api/memory/ingest');
    await page.route('**/api/memory/ingest', (route) => route.fulfill({ status: 504, contentType: 'text/html',
      body: '<html><head><title>504 Gateway Time-out</title></head><body><center><h1>504 Gateway Time-out</h1></center><hr><center>nginx</center></body></html>' }));
    await dialog.getByRole('button', { name: 'Import again', exact: true }).click();
    await alert.filter({ hasText: 'HTTP 504' }).waitFor();
    const text = await alert.textContent();
    assert.match(text, /^The server took too long to answer \(HTTP 504\)\. It may still be working; try again in a minute\.$/);
    assert.doesNotMatch(text, /expected pattern|Unexpected token|JSON/);
    assert.equal(await dialog.getByRole('button', { name: 'Import again', exact: true }).isEnabled(), true);

    // 3. One conversation timing out does not lose the others.
    await page.unroute('**/api/memory/ingest');
    let n = 0;
    await page.route('**/api/memory/ingest', (route) => (++n === 2
      ? route.fulfill({ status: 504, contentType: 'text/html', body: '<html>504</html>' })
      : route.continue()));
    await dialog.getByRole('button', { name: 'Import again', exact: true }).click();
    await status.filter({ hasText: 'unchanged' }).waitFor();
    assert.equal(n, 3);
    assert.match(await alert.textContent(), /^Import chat \d: The server took too long to answer \(HTTP 504\)/);
    await page.screenshot({ path: '/tmp/memory-import-space.png' });
    assert.deepEqual(errors, []);
    console.log('Memory import: per-conversation progress, readable 504, partial failure kept the rest.');
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
