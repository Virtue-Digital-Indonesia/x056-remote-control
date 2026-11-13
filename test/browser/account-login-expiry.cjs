// Fixture must run with X056_TEST_LOGIN_EXPIRY=1 (primary: 3 days left, backup: 60, chatgpt: none).
const assert = require('node:assert/strict');
const { mkdirSync } = require('node:fs');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const { chromium } = playwright;
const base = process.argv[2] || 'http://127.0.0.1:8768';
const shots = process.env.X056_SHOTS || '';

(async () => {
  if (shots) mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    for (const [name, w, h, scheme] of [['1440-light', 1440, 900, 'light'], ['1440-dark', 1440, 900, 'dark'], ['390', 390, 844, 'light']]) {
      const context = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme });
      await context.addInitScript(() => localStorage.setItem('x056_token', 'browser-fixture-token-0123456789'));
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      if (w < 700) await page.goto(base + '/accounts'); // phones have no tab: the route opens it
      else { await page.goto(base); await page.locator('#crAccountsTab').click(); }
      await page.waitForSelector('.lg-item');
      // The row shows a chip only when the login ends within 10 days; the inline detail always has the date.
      const note = async n => { const it = page.locator(`.lg-item[data-account=${n}]`); if (!(await it.locator('.lg-detail').count())) await it.locator('[data-lg=toggle]').click(); return it.locator('[data-login-note]'); };
      assert.equal(await page.locator('.lg-item[data-account=primary] .lg-life').first().textContent(), '3 d left');
      assert.match(await page.locator('.lg-item[data-account=primary] .lg-life').first().getAttribute('class'), /warn|urgent/);
      assert.match(await page.locator('.lg-item[data-account=primary] .lg-life').first().getAttribute('class'), /urgent/, 'three days is urgent');
      assert.equal(await page.locator('.lg-item[data-account=backup] .lg-life').count(), 0, 'a far date shows no chip');
      assert.equal(await page.locator('.lg-item[data-account=chatgpt] .lg-life').count(), 0);
      assert.match(await (await note('primary')).textContent(), /^Signs in again by .+ \(3 days\)$/);
      assert.equal(await (await note('primary')).getAttribute('class'), 'lg-soon');
      assert.match(await (await note('backup')).textContent(), /\(60 days\)$/);
      assert.equal(await (await note('backup')).getAttribute('class'), '');
      assert.equal(await page.locator('.lg-item[data-account=chatgpt] [data-login-note]').count(), 0);
      // Nothing touches an edge: the chip stays inside its row.
      const fit = await page.locator('.lg-row').evaluateAll(rs => rs.every(r => { const b = r.getBoundingClientRect(); return [...r.querySelectorAll('.lg-life')].filter(n => n.getClientRects().length).every(n => { const nb = n.getBoundingClientRect(); return nb.left >= b.left && nb.right <= b.right && nb.top >= b.top && nb.bottom <= b.bottom; }); }));
      assert.ok(fit, 'login chip keeps inside its row at ' + name);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow at ' + name);
      if (shots) await page.locator('#accountRows').screenshot({ path: `${shots}/accounts-${name}.png` });
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('PASS: login expiry chip shows within 10 days, the detail always has the date, never for accounts without data');
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
