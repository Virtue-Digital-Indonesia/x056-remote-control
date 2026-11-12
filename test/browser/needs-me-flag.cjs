// flag_needs_me in the panel: a needs-me flag (kind 'attention' in the question batch) shows as an amber strip,
// not an answer card.
//  1. A flag alone: "Needs you", the action label, the reason, a link that opens in a new tab (noopener), a Done
//     button, and no answer box. Home lists the conversation as Needs input; the bell says "Needs you: <reason>".
//  2. Done clears it (POST /api/questions/dismiss with the item's id): the strip goes, the server has nothing open
//     and Home no longer lists it.
//  3. A flag and a real question in one batch: the strip and the normal card for the question; Done clears only the
//     flag and the question card stays.
// Screenshots go to /tmp/needs-me/ (flag-1440-light, flag-1440-dark, flag-390-light, mixed-1440-light, mixed-390-light,
// mixed-1440-dark, home-1440-light, bell-1440-light).
// Run against the isolated browser fixture with Chat and Project spaces enabled:
//   X056_CHAT_ENABLED=1 X056_PROJECT_SPACES_ENABLED=1 X056_TEST_PORT=<port> node --import tsx test/browser/fixture.ts
//   node test/browser/needs-me-flag.cjs http://127.0.0.1:<port>
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:4393';
const token = 'browser-fixture-token-0123456789';
const shots = process.env.X056_QA_SHOTS || '/tmp/needs-me';
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);

(async () => {
  const browser = await playwright.chromium.launch({ args: ['--no-sandbox'] });
  const checks = [], errors = [];
  const check = (name, ok, detail) => { assert.ok(ok, name + (detail === undefined ? '' : ': ' + JSON.stringify(detail))); checks.push(name); };
  fs.mkdirSync(shots, { recursive: true });
  const H = { Authorization: 'Bearer ' + token };
  try {
    const admin = await browser.newContext();
    const post = async (path, data) => { const r = await admin.request.post(base + path, { headers: H, data }); const body = await r.json().catch(() => null); assert.ok(r.ok(), path + ' ' + r.status() + ' ' + JSON.stringify(body)); return body; };
    const tag = randomUUID().slice(0, 6);
    const chat = async (name) => { const c = await post('/api/chats', { requestId: randomUUID(), name: name + ' ' + tag, provider: 'claude' }); return { projectId: c.id, sessionId: c.lastSessionId, name: name + ' ' + tag }; };
    const flag = (ids, extra) => post('/api/questions/flag', { from: ids.sessionId, ...ids, ...extra });
    const ask = (ids, questions) => post('/api/questions/ask', { from: ids.sessionId, ...ids, questions });
    const serverOpen = async (ids) => (await (await admin.request.get(base + '/api/questions', { headers: H })).json()).filter(q => q.sessionId === ids.sessionId);
    const open = async (ids, opts = {}) => {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: opts.width || 1440, height: opts.height || 900 } });
      await context.addInitScript(([t, theme]) => { if (location.protocol === 'http:') { localStorage.setItem('x056_token', t); localStorage.setItem('x056_theme', theme); } }, [token, opts.theme || 'light']);
      const page = await context.newPage();
      page.on('pageerror', e => { if (!/ResizeObserver loop completed/.test(e.message)) errors.push(e.message); });
      await page.goto(base + (opts.path || '/chat/' + ids.projectId));
      await page.waitForFunction(() => window.rcWorkspace?.ready());
      if (!opts.path) await page.locator('#chat .qcard.pending .qneed').first().waitFor();
      await page.waitForTimeout(400);
      return { context, page };
    };
    const REASON = 'Sign in to Carbon again: the MCP token expired, so the import cannot run.';
    const LINK = 'https://carbon.example.test/login';

    // 1 + 2. A flag alone.
    {
      const ids = await chat('Needs me');
      const flagged = await flag(ids, { reason: REASON, action: 'sign_in', link: LINK });
      check('the route answers flagged with an id', flagged.status === 'flagged' && /^[0-9a-f]{8}$/.test(flagged.id), flagged);

      for (const [w, theme] of [[1440, 'dark'], [390, 'light']]) {
        const v = await open(ids, { width: w, height: w === 390 ? 844 : 900, theme });
        await v.page.screenshot({ path: `${shots}/flag-${w}-${theme}.png` });
        const strip = v.page.locator('#chat .qneed');
        const box = await strip.boundingBox(), host = await v.page.locator('#chat').boundingBox();
        check(`${w} ${theme}: the strip sits inside the chat column`, box && host && box.x >= host.x + 4 && box.x + box.width <= host.x + host.width - 4, { box, host });
        await v.context.close();
      }

      const { context, page } = await open(ids);
      const strip = page.locator('#chat .qcard.pending .qneed');
      check('one strip', await strip.count() === 1);
      check('it says Needs you and the action', /Needs you/i.test(await strip.locator('.qneed-label').innerText()) && await strip.locator('.qneed-action').innerText() === 'Sign in');
      check('it shows the reason', (await strip.locator('.qneed-text').innerText()).trim() === REASON);
      const a = strip.locator('a.qneed-link');
      check('the link opens in a new tab with noopener', await a.getAttribute('href') === LINK && await a.getAttribute('target') === '_blank' && /noopener/.test(await a.getAttribute('rel') || ''));
      check('no answer box and no option buttons', await page.locator('#chat .qcard.pending input.qcustom').count() === 0 && await page.locator('#chat .qcard.pending .qopt').count() === 0);
      check('a real Done button', await strip.locator('button.qneed-done').innerText() === 'Done');
      const color = await strip.evaluate((el) => getComputedStyle(el).borderTopColor);
      check('amber border', color !== 'rgba(0, 0, 0, 0)', color);
      await page.screenshot({ path: `${shots}/flag-1440-light.png` });

      // Home lists it under Needs input, worded as a flag.
      const home = await open(ids, { path: '/home' });
      const row = home.page.locator(`.cr-conversation-row.question[data-row="${ids.sessionId}"]`);
      await row.first().waitFor({ timeout: 5000 });
      check('Home lists the conversation as Needs input', await row.count() >= 1);
      check('Home marks it Needs input', (await row.first().innerText()).includes('Needs input'));
      await home.page.screenshot({ path: `${shots}/home-1440-light.png` });
      // The bell lists it under Needs you with the reason, worded as a flag.
      await home.page.locator('#crNotifications').click();
      const bellItem = home.page.locator('.rc-notification-dialog .rc-notification-item.tier-urgent', { hasText: ids.name });
      await bellItem.first().waitFor({ timeout: 5000 });
      check('the bell shows "Needs you: <reason>"', (await bellItem.first().innerText()).includes('Needs you: ' + REASON.slice(0, 30)), await bellItem.first().innerText());
      await home.page.screenshot({ path: `${shots}/bell-1440-light.png` });
      await home.page.keyboard.press('Escape');

      await strip.locator('button.qneed-done').click();
      await page.locator('#chat .qneed').waitFor({ state: 'detached', timeout: 5000 });
      check('Done clears the strip', await page.locator('#chat .qcard.pending').count() === 0);
      check('the server has nothing open', (await serverOpen(ids)).length === 0);
      await home.page.waitForFunction((sid) => !document.querySelector(`.cr-conversation-row.question[data-row="${sid}"]`), ids.sessionId, { timeout: 5000 });
      check('Home no longer lists it', true);
      await home.context.close();
      await context.close();
    }

    // 3. A flag and a real question in one batch.
    {
      const ids = await chat('Mixed');
      await ask(ids, [{ question: 'Ship the import to production tonight?', options: ['Tonight', 'Tomorrow'] }]);
      const flagged = await flag(ids, { reason: 'Review the migration plan in the PR before it runs.', action: 'review', link: 'https://git.example.test/pr/42' });
      for (const [w, theme] of [[390, 'light'], [1440, 'dark']]) {
        const v = await open(ids, { width: w, height: w === 390 ? 844 : 900, theme });
        await v.page.screenshot({ path: `${shots}/mixed-${w}-${theme}.png` });
        await v.context.close();
      }
      const { context, page } = await open(ids);
      await page.screenshot({ path: `${shots}/mixed-1440-light.png` });
      check('the strip and the question card', await page.locator('#chat .qcard.pending .qneed').count() === 1 && await page.locator('#chat .qcard.pending .qcard .qopt').count() === 2);
      await page.locator('#chat .qneed button.qneed-done').click();
      await page.locator('#chat .qneed').waitFor({ state: 'detached', timeout: 5000 });
      check('Done cleared only the flag; the question card stays', await page.locator('#chat .qcard.pending .qopt').count() === 2);
      const left = await serverOpen(ids);
      check('the server keeps the question', left.length === 1 && left[0].question === 'Ship the import to production tonight?' && !(left[0].questions || []).some(x => x.id === flagged.id), left);
      await context.close();
    }

    check('no page errors', errors.length === 0, errors);
    console.log(JSON.stringify({ ok: true, checks: checks.length, shots }, null, 2));
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
