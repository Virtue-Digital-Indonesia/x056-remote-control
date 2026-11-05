/* The artifact page and the Results popover over a store of 5,000 artifacts.
 * Start the fixture with the workspace on and the seeded store:
 *   X056_TEST_ARTIFACTS=5000 X056_PROJECT_SPACES_ENABLED=1 X056_CHAT_ENABLED=1 \
 *     X056_TEST_PORT=8810 node --import tsx test/browser/fixture.ts
 * then: node test/browser/artifacts-page.cjs http://127.0.0.1:8810 */
const assert = require('node:assert/strict');
const { chromium } = require('/usr/local/lib/node_modules/playwright');
const base = process.argv[2] || 'http://127.0.0.1:8810';
const token = 'browser-fixture-token-0123456789';
const headers = { Authorization: 'Bearer ' + token };
const ok = (name) => console.log('ok - ' + name);

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript((t) => localStorage.setItem('x056_token', t), token);
  const api = async (path) => (await context.request.get(base + path, { headers })).json();
  const agentsApi = await api('/api/workspace/artifacts/agents');
  assert.ok(agentsApi.agents.length >= 2, 'seeded store has several agents');
  const totalSeeded = agentsApi.agents.reduce((n, a) => n + a.count, 0);
  assert.ok(totalSeeded >= 5000, 'at least 5,000 artifacts are seeded, got ' + totalSeeded);

  const page = await context.newPage();
  const errors = [], requests = [];
  page.on('pageerror', (e) => errors.push(e.stack));
  page.on('request', (r) => { if (r.url().includes('/api/workspace/artifact')) requests.push(r.url().replace(base, '')); });
  let failImages = false;
  await page.route('**/api/workspace/artifact-file*', async (route) => {
    await new Promise((r) => setTimeout(r, 120));
    if (failImages) await route.fulfill({ status: 404, body: 'File not found' });
    else await route.continue();
  });
  const files = () => requests.filter((u) => u.includes('artifact-file')).length;
  const pageReqs = () => requests.filter((u) => u.includes('/artifacts/page'));

  // 1440: the button is in the sidebar, next to Activity, and the route highlights it.
  await page.goto(base + '/home');
  await page.locator('#workspaceArtifacts').waitFor({ state: 'visible' });
  const labels = await page.locator('.workspace-global-nav a').allInnerTexts();
  assert.deepEqual(labels.map((x) => x.trim()).slice(0, 2), ['Activity', 'Artifacts'], 'Artifacts sits next to Activity');
  ok('sidebar button is visible at 1440 beside Activity');
  await page.locator('#workspaceArtifacts').click();
  await page.waitForURL(base + '/activity/outputs');
  await page.locator('#artifactItems .artifact-card').first().waitFor();
  assert.equal(await page.locator('#workspaceArtifacts').getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('#workspaceActivity').getAttribute('aria-current'), null, 'Activity is not also highlighted');
  ok('button navigates and is the only highlighted destination');

  // First load: one paged request, never the whole list, bounded image fetches.
  await page.goto(base + '/activity/outputs');
  requests.length = 0;
  await page.reload();
  await page.locator('#artifactItems .artifact-card').first().waitFor();
  await page.waitForTimeout(2500);
  assert.equal(pageReqs().length, 1, 'one paged request on first load: ' + pageReqs().join(', '));
  assert.equal(requests.filter((u) => /\/api\/workspace\/artifacts(\?|$)/.test(u)).length, 0, 'the full list is never requested');
  assert.equal(await page.locator('#artifactItems .artifact-card').count(), 48);
  const firstLoadFiles = files();
  assert.ok(firstLoadFiles > 0 && firstLoadFiles <= 24, 'artifact-file fetches before scrolling: ' + firstLoadFiles);
  assert.ok((await page.evaluate(() => window.rcArtifactImages.stats().peak)) <= 4, 'at most 4 concurrent image fetches');
  const imageCards = await page.locator('#artifactItems .artifact-image').count();
  assert.ok(imageCards > firstLoadFiles, 'cards below the fold fetched nothing (' + imageCards + ' image cards, ' + firstLoadFiles + ' fetches)');
  console.log('first load: ' + pageReqs().length + ' page request, ' + firstLoadFiles + ' artifact-file fetches for ' + imageCards + ' image cards');
  ok('first load is one paged request with bounded image fetches');

  const lag = await page.evaluate(() => new Promise((resolve) => { const t = performance.now(); requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - t), 0)); }));
  assert.ok(lag < 500, 'tab responds, frame took ' + lag);
  const summary = (await page.locator('#artifactSummary').innerText()).replace(/,/g, '');
  assert.match(summary, new RegExp('showing 48 of ' + totalSeeded), summary);
  ok('summary shows the true total');

  // Agents: newest first, picking one filters the grid and the URL.
  const names = await page.locator('.art-agent').count();
  assert.equal(names, Math.min(agentsApi.agents.length, 150) + 1, 'All agents plus one row per agent (the list shows 150 at most)');
  const second = agentsApi.agents[1];
  requests.length = 0;
  await page.locator('.art-agent').nth(2).click();
  await page.waitForFunction(() => !document.querySelector('#artifactItems .art-loading') && document.querySelector('#artifactSummary').textContent.includes('showing'));
  assert.ok(pageReqs().some((u) => u.includes('sessionId=' + second.sessionId)), 'filtered by the picked agent: ' + pageReqs().join(', '));
  const label = await page.locator('.art-agent[aria-pressed=true] strong').innerText();
  const count = (await page.locator('#artifactSummary').innerText()).replace(/,/g, '');
  assert.match(count, new RegExp('of ' + second.count + '\\b'), count);
  assert.ok(new URL(page.url()).searchParams.get('agent')?.endsWith('::' + second.sessionId), 'agent in the URL');
  const convs = new Set(await page.locator('#artifactItems .artifact-where').allInnerTexts());
  assert.equal(convs.size, 1, 'every card belongs to the picked conversation: ' + [...convs].join(' | '));
  assert.ok([...convs][0].includes(label), 'cards name the picked agent');
  ok('selecting an agent filters the grid and writes the URL');

  await page.reload();
  await page.locator('#artifactItems .artifact-card').first().waitFor();
  assert.equal(await page.locator('.art-agent[aria-pressed=true] strong').innerText(), label, 'selection survives reload');
  ok('agent selection survives a reload');

  // Kind filter and Load more, server side (over all agents, which has several pages).
  await page.locator('.art-agent').first().click();
  await page.waitForFunction(() => document.querySelectorAll('#artifactItems .artifact-card').length === 48);
  requests.length = 0;
  await page.locator('#artifactKinds [data-kind=test]').click();
  await page.waitForFunction(() => !document.querySelector('#artifactItems .art-loading'));
  assert.ok(pageReqs().some((u) => u.includes('kind=test')));
  const kinds = new Set(await page.locator('#artifactItems .art-kind').allInnerTexts());
  assert.deepEqual([...kinds], ['Test result']);
  await page.locator('#artifactKinds [data-kind=image]').click();
  await page.waitForFunction(() => document.querySelectorAll('#artifactItems .artifact-card').length === 48);
  assert.equal(await page.locator('#artifactMore').isVisible(), true);
  requests.length = 0;
  await page.locator('#artifactMore').click();
  await page.waitForFunction(() => document.querySelectorAll('#artifactItems .artifact-card').length === 96);
  assert.ok(pageReqs().length === 1 && pageReqs()[0].includes('cursor='), 'Load more sends the cursor');
  const ids = await page.locator('#artifactItems .artifact-card').evaluateAll((els) => els.map((e) => e.dataset.artifact));
  assert.equal(new Set(ids).size, 96, 'no duplicate cards across pages');
  ok('kind filters and Load more work server side');

  // Search is debounced into one request.
  await page.locator('#artifactKinds [data-kind=""]').click();
  await page.waitForFunction(() => !document.querySelector('#artifactItems .art-loading'));
  requests.length = 0;
  await page.locator('#artifactSearch').pressSequentially('checkout', { delay: 30 });
  await page.waitForTimeout(900);
  assert.equal(pageReqs().length, 1, 'typing makes one request: ' + pageReqs().join(', '));
  const titles = await page.locator('#artifactItems .artifact-card strong').allInnerTexts();
  assert.ok(titles.length > 0 && titles.every((t) => /checkout/i.test(t)), 'search matches titles');
  await page.locator('#artifactSearch').fill('zzzzqqq');
  await page.locator('#artifactItems .cr-empty:not(.art-loading)').waitFor();
  assert.match(await page.locator('#artifactItems .cr-empty:not(.art-loading)').innerText(), /Nothing matches/);
  await page.locator('#artifactSearch').fill('');
  ok('search is debounced and has an empty state');

  // All agents + far scroll: memory stays bounded, loaded thumbnails far away are released.
  await page.locator('.art-agent').first().click();
  await page.waitForFunction(() => document.querySelectorAll('#artifactItems .artifact-card').length === 48);
  for (let i = 0; i < 3; i++) {
    await page.locator('#artifactMore').click();
    await page.waitForFunction((n) => document.querySelectorAll('#artifactItems .artifact-card').length === n, 48 * (i + 2));
  }
  const scroller = page.locator('#crArtifacts');
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(1500);
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(3000);
  const stats = await page.evaluate(() => window.rcArtifactImages.stats());
  const total = await page.locator('#artifactItems .artifact-image').count();
  assert.ok(stats.loaded < total / 2, 'far thumbnails were released: ' + JSON.stringify(stats) + ' of ' + total);
  assert.ok(stats.peak <= 4, 'still at most 4 concurrent, saw ' + stats.peak);
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await page.waitForFunction(() => [...document.querySelectorAll('#artifactItems .artifact-image img')].slice(0, 3).every((i) => i.naturalWidth > 0));
  ok('far thumbnails are released and come back when scrolled to');

  // A failing thumbnail shows a neutral placeholder.
  failImages = true;
  await page.locator('.art-agent').nth(1).click();
  await page.waitForFunction(() => document.querySelector('#artifactItems .artifact-image[data-state=failed]'));
  const failed = page.locator('#artifactItems .artifact-image[data-state=failed]').first();
  assert.equal(await failed.locator('img').evaluate((i) => getComputedStyle(i).visibility), 'hidden');
  assert.equal(await failed.evaluate((e) => getComputedStyle(e, '::after').content), '"Preview unavailable"');
  failImages = false;
  ok('a failed thumbnail shows a placeholder, not a broken image');

  // Layout checklist at 1440: full width, nothing clipped.
  const box = await page.evaluate(() => {
    const p = document.getElementById('crArtifacts').getBoundingClientRect(), g = document.getElementById('artifactItems').getBoundingClientRect();
    return { pageW: p.width, gridRight: g.right, pageRight: p.right, overflow: document.documentElement.scrollWidth - innerWidth };
  });
  assert.ok(box.pageRight - box.gridRight <= 40, 'grid reaches the page padding: ' + JSON.stringify(box));
  assert.ok(box.overflow <= 0, 'no horizontal overflow');
  ok('page uses the full width');

  // Results popover: a conversation with ~1,250 artifacts loads one page.
  const target = [...agentsApi.agents].sort((a, b) => b.count - a.count)[0];
  await page.goto(base + '/work/' + encodeURIComponent(target.projectId) + '/' + encodeURIComponent(target.sessionId));
  await page.locator('#chatResults').waitFor({ state: 'visible' });
  requests.length = 0;
  await page.locator('#chatResults').click();
  await page.locator('.results-dialog .artifact-card').first().waitFor();
  await page.waitForTimeout(1500);
  assert.ok(await page.locator('.results-dialog .artifact-card').count() <= 48, 'popover renders one page');
  assert.equal(requests.filter((u) => /\/api\/workspace\/artifacts\?/.test(u)).length, 0, 'popover never loads the whole conversation');
  assert.ok(pageReqs().length >= 1 && pageReqs().every((u) => u.includes('sessionId=' + target.sessionId)), 'popover pages: ' + pageReqs().join(', '));
  assert.ok(files() <= 16, 'popover thumbnails stay bounded: ' + files());
  if (target.count > 120) {
    assert.equal(await page.locator('.results-dialog [data-more]').isVisible(), true);
    const before = await page.locator('.results-dialog .artifact-card').count();
    await page.locator('.results-dialog [data-more]').click();
    await page.waitForFunction((n) => document.querySelectorAll('.results-dialog .artifact-card').length > n, before);
  }
  await page.locator('.results-dialog [data-result-kind=test]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('.results-dialog .art-kind')].every((e) => e.textContent === 'Test result'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  assert.equal((await page.evaluate(() => window.rcArtifactImages.stats())).tracked, 0, 'page loader untouched by the popover');
  ok('Results popover is paged and bounded');

  // 390: the button is reachable from the phone menu.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await phone.addInitScript((t) => localStorage.setItem('x056_token', t), token);
  const mobile = await phone.newPage();
  const mobileErrors = [];
  mobile.on('pageerror', (e) => mobileErrors.push(e.stack));
  await mobile.goto(base + '/home');
  await mobile.locator('#crProjects').click();
  await mobile.locator('#workspaceArtifacts').waitFor({ state: 'visible' });
  await mobile.locator('#workspaceArtifacts').click();
  await mobile.waitForURL(base + '/activity/outputs');
  await mobile.locator('#artifactItems .artifact-card').first().waitFor();
  assert.equal(await mobile.locator('.art-agents').isVisible(), false, 'the long list is hidden on a phone');
  assert.equal(await mobile.locator('#artifactAgentPick').isVisible(), true, 'a compact picker is shown instead');
  const target2 = agentsApi.agents[1];
  await mobile.locator('#artifactAgentPick').selectOption(target2.projectId + '::' + target2.sessionId);
  await mobile.waitForFunction((n) => document.querySelector('#artifactSummary').textContent.replace(/,/g, '').includes('of ' + n), target2.count);
  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(overflow <= 0, 'no horizontal overflow at 390: ' + overflow);
  const cut = await mobile.evaluate(() => [...document.querySelectorAll('#artifactItems .artifact-card')].some((c) => c.getBoundingClientRect().right > innerWidth + 1));
  assert.equal(cut, false, 'no card is clipped at 390');
  ok('phone: button reachable, picker replaces the list, nothing clipped');
  await phone.close();

  assert.deepEqual(errors, []);
  assert.deepEqual(mobileErrors, []);
  console.log('Artifact page: paging, agents, filters, lazy thumbnails, phone layout passed.');
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
