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
      await page.waitForSelector('.cr-account-row');
      const rows = await page.locator('.cr-account-row').evaluateAll(rs => rs.map(r => ({ name: r.querySelector('.identity-button')?.dataset.manage, note: r.querySelector('[data-login-note]')?.textContent || null, soon: !!r.querySelector('.login-note.soon') })));
      const by = Object.fromEntries(rows.map(r => [r.name, r]));
      assert.match(by.primary.note, /^Signs in again by .+ \(3 days\)$/, JSON.stringify(by.primary));
      assert.equal(by.primary.soon, true);
      assert.match(by.backup.note, /\(60 days\)$/);
      assert.equal(by.backup.soon, false);
      assert.equal(by.chatgpt.note, null);
      // Nothing touches an edge: the note stays inside its row.
      const fit = await page.locator('.cr-account-row').evaluateAll(rs => rs.every(r => { const b = r.getBoundingClientRect(); const n = r.querySelector('[data-login-note]'); if (!n) return true; const nb = n.getBoundingClientRect(); return nb.left >= b.left + 8 && nb.right <= b.right - 8 && nb.bottom <= b.bottom - 8; }));
      assert.ok(fit, 'login note keeps clear of the row edges at ' + name);
      if (shots) await page.locator('#accountRows').screenshot({ path: `${shots}/accounts-${name}.png` });
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('PASS: login expiry line shows for near and far dates, never for accounts without data');
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exit(1); });
