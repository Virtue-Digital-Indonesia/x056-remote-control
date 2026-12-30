// A notification clicked while a panel is already open: the service worker
// hands it to that panel ('x056-open'), which must open what it is about, also
// when the project is not in its list yet (the list is not refreshed while the
// tab is hidden) and when it is about no conversation at all.
//   node test/browser/notification-open.cjs http://127.0.0.1:<port>
const assert = require('node:assert/strict');
const { chromium } = require('/usr/local/lib/node_modules/playwright');
const base = process.argv[2] || 'http://127.0.0.1:4393', token = 'browser-fixture-token-0123456789';
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ extraHTTPHeaders: { Authorization: 'Bearer ' + token } });
    await context.addInitScript(t => localStorage.setItem('x056_token', t), token);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const { projects } = await (await context.request.get(base + '/api/projects')).json();
    const known = projects.find(p => p.name === 'Website refresh'), fresh = projects.find(p => p.name === 'Research workspace');
    const sid = p => p.conversations[0].sessionId;
    // Research workspace was made while this tab was hidden.
    let hidden = true;
    await page.route(u => u.pathname === '/api/projects', async route => {
      const response = await route.fetch(), body = await response.json();
      if (hidden) body.projects = body.projects.filter(p => p.id !== fresh.id);
      await route.fulfill({ response, json: body });
    });
    const click = data => page.evaluate(d => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'x056-open', ...d } })), data);
    const shows = title => page.waitForFunction(t => document.getElementById('projTitle')?.textContent.includes(t) || document.title.includes(t) || [...document.querySelectorAll('header')].some(h => h.innerText.includes(t)), title, { timeout: 6000 });

    await page.goto(base + '/');
    await page.waitForFunction(id => !!document.querySelector('.proj[data-id="' + id + '"]'), known.id, { state: 'attached' });
    await click({ projectId: known.id, sessionId: sid(known), url: '/' });
    await shows(known.conversations[0].title);

    hidden = false;
    await click({ projectId: fresh.id, sessionId: sid(fresh), url: '/' });
    await shows(fresh.conversations[0].title);

    await click({ projectId: '', sessionId: '', url: '//evil.example/' });
    await page.waitForTimeout(300);
    assert.equal(new URL(page.url()).origin, base, 'only this panel\'s own pages');
    const loaded = page.waitForEvent('framenavigated', { timeout: 6000 });
    await click({ projectId: '', sessionId: '', url: '/?accounts=1' });
    await loaded;
    await page.locator('#accountRows').first().waitFor({ timeout: 8000 });
    assert.deepEqual(errors, []);
    console.log('A clicked notification opens its conversation, a new one too, and its page when it has none.');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
