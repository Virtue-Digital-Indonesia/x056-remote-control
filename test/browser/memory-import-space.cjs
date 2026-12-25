// "Import memories": other Projects' memories shared into this one, or this
// Project's own history, as a job on the gateway that the dialog follows.
// Start fixture.ts first (with X056_PROJECT_SPACES_ENABLED=1 X056_CHAT_ENABLED=1).
// SHOTS=<dir> also saves screenshots.
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('/usr/local/lib/node_modules/playwright');
const base = process.argv[2] || 'http://127.0.0.1:8775', token = 'browser-fixture-token-0123456789', shots = process.env.SHOTS;
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    await context.addInitScript((t) => localStorage.setItem('x056_token', t), token);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const api = async (path, data, status) => {
      const r = await context.request[data ? 'post' : 'get'](base + path, { headers: { Authorization: 'Bearer ' + token }, timeout: 120000, ...(data ? { data } : {}) });
      if (status) assert.equal(r.status(), status); else assert(r.ok(), await r.text());
      return r.json();
    };
    const idle = async () => { for (;;) { const { running } = await api('/api/memory/import-jobs'); if (!running) return; await new Promise((r) => setTimeout(r, 100)); } };
    const shot = async (name) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, name + '.png') }); } };
    const theme = (t) => page.evaluate((x) => { document.documentElement.dataset.theme = x; }, t);

    // Fixture: one Project to import into, eight others, one with its own Work folder.
    const id = Date.now(), space = (name, n) => api('/api/project-spaces', { requestId: `import-space-${n}-${id}`, name });
    const to = await space('AHU Portal ' + id, 0), src = await space('AHU Services ' + id, 1), big = await space('Hotel Management ' + id, 2);
    for (const [n, name] of ['Recruitment', 'Sign-in Service', 'Design System', 'Team Workspace', 'Infrastructure', 'Spending Tracker with a rather long project name'].entries()) await space(name, n + 3);
    const chat = await api('/api/chats', { requestId: 'import-chat-' + id, spaceId: src.id, name: 'OCR questions', provider: 'claude' });
    await api('/api/chats', { requestId: 'import-chat-to-' + id, spaceId: to.id, name: 'Portal questions', provider: 'claude' });
    const entry = (title, patch) => api('/api/memory/entry', { entry: { title, content: title + ', in full.', kind: 'fact', status: 'confirmed', ...patch } });
    await entry('Forms are signed off by the notary desk', { spaceId: src.id, scope: 'space' });
    await entry('OCR retries twice, then asks a person', { projectId: chat.id, scope: 'project' });
    await entry('The portal opens at 08:00 WIB', { spaceId: to.id, scope: 'space' });
    const bulk = (spaceId, n, from) => api('/api/memory/import', { format: 'x056-memory', version: 1, entries: Array.from({ length: n }, (_, k) => k + from).map((i) => ({ id: `${spaceId}-${i}`, revision: 1, title: 'Room rule ' + i, content: 'Room rule number ' + i, summary: '', kind: 'fact', status: 'confirmed', scope: 'space', spaceId, sharedProjectIds: [], providers: ['claude', 'codex'], tags: [], pinned: false, sources: [], createdAt: 1, updatedAt: 1, actor: 'fixture' })) });
    for (let from = 0; from < 1500; from += 250) await bulk(big.id, 250, from);
    // The import sets every entry to review; confirm them as the panel would.
    for (;;) {
      const { items } = await api(`/api/memory/search?spaceId=${big.id}&status=proposed&limit=200`);
      if (!items.length) break;
      await api('/api/memory/bulk', { items: items.map(({ id, revision }) => ({ id, revision })), status: 'confirmed' });
    }

    const open = async () => {
      await page.goto(base + '/projects/' + to.id + '/memory');
      await page.waitForFunction((sid) => document.getElementById('memoryProject')?.value === sid && !document.getElementById('crMemory').hidden, to.id);
    };
    const dialog = page.locator('.memory-import-dialog'), step = dialog.locator('.mi-step'), alert = dialog.locator('[role=alert]'), main = dialog.locator('[data-main]');
    const box = () => dialog.boundingBox();
    await open();

    // 1. Choosing: this Project is preselected and not offered as a source.
    await page.getByRole('button', { name: 'Import memories' }).click();
    await dialog.getByRole('heading', { name: 'Import memories' }).waitFor();
    assert.equal(await dialog.locator('[name=to]').inputValue(), to.id);
    assert.equal(await dialog.getByRole('radio', { name: 'From other projects' }).isChecked(), true);
    assert.equal(await dialog.getByRole('checkbox', { name: 'Also import their Claude memory files' }).isChecked(), true);
    const list = dialog.locator('.mi-list');
    assert.equal(await list.locator('input').count(), 8);
    assert.equal(await list.getByText(to.name).count(), 0);
    const listBox = await list.boundingBox();
    assert(listBox.height <= 6.2 * 36, 'the list shows at most about six rows');
    await main.click();
    assert.match(await alert.textContent(), /Choose at least one project/);
    // Search keeps what was ticked; the keyboard is enough.
    await dialog.getByPlaceholder('Find a project').fill('ahu serv');
    assert.equal(await list.locator('input').count(), 1);
    await page.keyboard.press('Tab'); await page.keyboard.press('Space');
    await dialog.getByPlaceholder('Find a project').fill('');
    assert.equal(await list.getByRole('checkbox', { name: src.name }).isChecked(), true);
    const before = await box();
    await dialog.getByRole('radio', { name: 'This project’s own history' }).check();
    assert.equal(await dialog.getByRole('checkbox', { name: /^Recent user and assistant messages/ }).isVisible(), true);
    assert.equal(await list.isVisible(), false);
    assert.deepEqual(await box(), before, 'switching the choice moves nothing');
    await shot('own-choosing-light');
    await dialog.getByRole('radio', { name: 'From other projects' }).check();
    await shot('choosing-light');
    await theme('dark'); await shot('choosing-dark'); await theme('light');

    // 2. Share a small Project: result, then the main list shows both rows, marked.
    await main.click();
    await step.filter({ hasText: '2 memories shared.' }).waitFor();
    assert.equal(await main.textContent(), 'Done');
    assert.equal(await main.evaluate((b) => b === document.activeElement), true);
    await shot('done-small-light');
    await main.click();
    await dialog.waitFor({ state: 'detached' });
    const row = page.locator('.memory-row').filter({ hasText: 'OCR retries twice' });
    await row.waitFor();
    assert.match(await row.locator('.memory-meta').textContent(), new RegExp(`^Shared from ${src.name} · OCR questions · `));
    assert.match(await page.locator('.memory-row').filter({ hasText: 'Forms are signed off' }).locator('.memory-meta').textContent(), new RegExp(`^Shared from ${src.name} · space`));
    assert.doesNotMatch(await page.locator('.memory-row').filter({ hasText: 'The portal opens' }).textContent(), /Shared from/);
    await shot('memory-list-light');

    // 3. A big one: close while it runs, reopen, still the same job; the gateway keeps answering.
    // A Claude memory folder for the Work project, one file with a made-up password.
    const work = (await api('/api/projects')).projects.find((p) => p.name === 'Website refresh');
    const memory = join(work.cwd, 'primary', 'projects', work.cwd.replace(/[/.]/g, '-'), 'memory');
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'release-steps.md'), 'Run the smoke test before a release. ' + id);
    writeFileSync(join(memory, 'demo-login.md'), 'Demo login: `guest` / `Fak3-P@ss!` ' + id);
    await api('/api/memory/settings', { autoManage: true });
    await page.locator('#memoryImport').click();
    await list.getByRole('checkbox', { name: big.name }).check();
    await main.click();
    await dialog.locator('.mi-count').filter({ hasText: /^[\d,]+ of 1,500$/ }).waitFor();
    const running = await box();
    await step.filter({ hasText: 'Sharing the memories of ' + big.name }).waitFor();
    assert.equal(await main.textContent(), 'Cancel');
    const refused = await api('/api/memory/import-jobs', { to: to.id, from: [src.id] }, 409);
    assert.equal(refused.error, 'import_running');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.locator('#memoryImport').click();
    await step.filter({ hasText: 'Sharing the memories of ' + big.name }).waitFor();
    const again = await box();
    assert.deepEqual([again.y, again.height], [running.y, running.height]);
    await shot('running-light'); await theme('dark'); await shot('running-dark'); await theme('light');
    let slowest = 0;
    for (let i = 0; i < 4; i++) { const t = Date.now(); await api('/api/memory/settings'); slowest = Math.max(slowest, Date.now() - t); }
    // Cancel, then run again: what was shared stays, the rest follows.
    await main.click();
    await step.filter({ hasText: 'Import cancelled.' }).waitFor();
    await dialog.getByRole('button', { name: 'Import more' }).click();
    await list.getByRole('checkbox', { name: big.name }).check();
    await main.click();
    // Closed at the end: a short notice says how it went.
    await dialog.locator('header button').click();
    await idle();
    await page.locator('#crToast').filter({ hasText: /memories shared, [\d,]+ already there\./ }).waitFor();

    // 4. Its own history, with a file that looks like it holds a password.
    await page.locator('#memoryImport').click();
    await dialog.getByRole('radio', { name: 'This project’s own history' }).check();
    await main.click();
    await step.filter({ hasText: /No new sources\.|new sources?/ }).waitFor();
    await main.click();
    await page.goto(base + '/memory');
    await page.locator('#memoryProject').selectOption(work.id);
    await page.locator('#memoryImport').click();
    assert.equal(await dialog.locator('[name=to]').inputValue(), work.id);
    await dialog.getByRole('radio', { name: 'This project’s own history' }).check();
    await main.click();
    await step.filter({ hasText: '1 file needs your review: it looks like it contains a password.' }).waitFor();
    assert.match(await step.textContent(), /^1 memory added from Claude memory files, \d+ new sources/);
    await shot('done-light'); await theme('dark'); await shot('done-dark'); await theme('light');
    const review = dialog.getByRole('button', { name: 'Open the Inbox' });
    await review.click();
    await page.locator('.memory-row').filter({ hasText: 'demo-login' }).waitFor();
    assert.equal(await page.locator('.memory-row').filter({ hasText: 'release-steps' }).count(), 0);

    // 5. A gateway restart forgets the job; the dialog says so in plain words.
    await open();
    await page.route('**/api/memory/import-jobs', (route) => route.request().method() === 'POST'
      ? route.fulfill({ status: 202, json: { id: 'gone', to: to.id, from: [src.id], mode: 'share', status: 'running', step: 'Starting…', done: 0, total: 0, totals: {}, errors: [], startedAt: 1 } })
      : route.fulfill({ json: { running: null, jobs: [] } }));
    await page.locator('#memoryImport').click();
    await list.getByRole('checkbox', { name: src.name }).check();
    await main.click();
    await alert.filter({ hasText: 'The gateway restarted. Run the import again; finished items are skipped.' }).waitFor();
    assert.equal(await main.textContent(), 'Import');
    // …and a proxy error page while it is down is not an answer.
    await page.unroute('**/api/memory/import-jobs');
    await page.route('**/api/memory/import-jobs', (route) => route.fulfill({ status: 504, contentType: 'text/html', body: '<html>504</html>' }));
    await main.click();
    await alert.filter({ hasText: 'The server took too long to answer (HTTP 504).' }).waitFor();
    assert.equal(await main.isEnabled(), true);
    await page.unroute('**/api/memory/import-jobs');
    await page.keyboard.press('Escape');

    // 6. A phone: nothing wider than the screen, in every state.
    await page.setViewportSize({ width: 390, height: 844 });
    const fits = async (what) => {
      const wide = await dialog.evaluate((d) => { const r = d.getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, over: d.scrollWidth - d.clientWidth }; });
      assert(wide.left >= 0 && wide.right <= 390 && wide.bottom <= 844 && wide.over <= 0, what + ' ' + JSON.stringify(wide));
    };
    await open();
    await page.evaluate(() => document.getElementById('memoryImport').click()); // under Memory tools on a phone
    await dialog.waitFor(); await list.getByRole('checkbox', { name: big.name }).check();
    await fits('choosing'); await shot('choosing-390');
    // Held at the halfway mark, so the picture is of a running import.
    let held = true;
    const fake = (done, status) => ({ id: 'phone', to: to.id, from: [big.id, src.id], mode: 'share', status, step: status === 'running' ? 'Sharing the memories of ' + big.name : '', done, total: 236,
      totals: { shared: 230, alreadyThere: 3, stoppedEarlier: 0, heldBack: 2, filesImported: 12, filesForReview: 6, filesWithCredentials: 6, sourcesNew: 18, sourcesUpdated: 0, unchanged: 0 }, truncated: false, errors: [], startedAt: 1 });
    await page.route('**/api/memory/import-jobs', (route) => { const job = held ? fake(118, 'running') : fake(236, 'done'); return route.fulfill({ status: 200, json: route.request().method() === 'POST' ? job : { running: held ? job : null, jobs: [job] } }); });
    await main.click();
    await dialog.locator('.mi-count').filter({ hasText: '118 of 236' }).waitFor();
    await fits('running'); await shot('running-390'); await theme('dark'); await shot('running-390-dark'); await theme('light');
    held = false;
    await step.filter({ hasText: '230 memories shared, 3 already there, 2 not shared: they look like they contain a password, 6 files need your review: they look like they contain passwords.' }).waitFor();
    await fits('done'); await shot('done-390');
    assert.deepEqual(errors, []);
    console.log(`Memory import: choose, share, close and reopen, cancel, own history, review link, restart, 390 px. Slowest answer during an import: ${slowest} ms.`);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
