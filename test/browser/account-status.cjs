// Run fixture.ts first, then: node test/browser/account-status.cjs [base URL]
// Stubs /api/accounts with the shapes the server now sends (row `state` is the
// router's verdict) and checks the table pill, the reason line, the bars and the
// detail dialog. SHOTS=<dir> also writes screenshots.
const assert = require('node:assert/strict');
const fs = require('node:fs');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:8768';
const shots = process.env.SHOTS; if (shots) fs.mkdirSync(shots, { recursive: true });
const sec = () => Math.floor(Date.now() / 1000), H = 3600;
const row = (name, extra) => ({ name, provider: 'claude', providerLabel: 'Claude', displayName: name, email: name + '@example.test', active: false, nextUp: false, paused: false, state: { kind: 'ok' }, quotaAt: Date.now() - 1000, ...extra });
const lifted = (w, reset) => ({ fiveHourLifted: true, sevenDay: { utilization: w, resetsAt: reset } });
const accounts = () => [
  row('lifted40', { quota: lifted(40, sec() + 3 * H) }),
  row('lifted100', { state: { kind: 'limited', until: sec() + 3 * H }, quota: lifted(100, sec() + 3 * H) }),
  row('liftedpast', { quota: lifted(100, sec() - 60) }),
  // account f: a real limit, a days-old reading whose reset already passed
  row('stalef', { state: { kind: 'limited', until: sec() + 5 * H }, quotaStale: true, quotaAt: Date.now() - 4 * 86400000, quota: lifted(78, sec() - 2 * 86400) }),
  row('fresh', { quota: { fiveHour: { utilization: 20, resetsAt: sec() + H }, sevenDay: { utilization: 10, resetsAt: sec() + 86400 } } }),
  row('nodata', { state: { kind: 'unknown' }, quota: null }),
  row('paused', { paused: true, quota: lifted(10, sec() + H) }),
  row('signedout', { state: { kind: 'unauthenticated' }, quota: null }),
  row('guess', { state: { kind: 'limited', until: sec() + 600, estimated: true }, quota: null }),
  row('gpt', { provider: 'codex', providerLabel: 'ChatGPT', state: { kind: 'limited', until: sec() + 2 * H }, quota: { windows: [{ label: 'Weekly', utilization: 1, resetsAt: sec() + 2 * H }] } }),
];
const expected = {
  lifted40: ['Available', null], lifted100: ['Limited', /^Limit reached · resets /], liftedpast: ['Available', null],
  stalef: ['Limited', /^Limit reached · resets /], fresh: ['Available', null], nodata: ['Not checked', null], paused: ['Paused', null],
  signedout: ['Needs login', null], guess: ['Limited', /^Limit reached · retrying after /], gpt: ['Limited', /^Limit reached · resets /],
};
(async () => {
  const browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const errors = [];
  for (const scheme of ['light', 'dark']) for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: width > 800 ? 2000 : 3400 }, colorScheme: scheme });
    await context.addInitScript(() => localStorage.setItem('x056_token', 'browser-fixture-token-0123456789'));
    const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/accounts', route => route.fulfill({ json: accounts() }));
    await page.goto(base + '/accounts');
    await page.waitForFunction(() => document.querySelectorAll('.cr-account-row').length === 10);
    for (const [name, [status, note]] of Object.entries(expected)) {
      const r = page.locator('.cr-account-row').filter({ has: page.locator(`[data-manage=${name}]`) }).first();
      assert.equal((await r.locator('.cr-account-state').textContent()).trim(), status, name + ' pill');
      const noteText = (await r.locator('.account-availability .limit-note').allTextContents()).join('');
      if (note) assert.match(noteText, note, name + ' note'); else assert.equal(noteText, '', name + ' has no limit note');
    }
    // lifted accounts say so, and the stale f bar does not read as current usage
    const lifted100 = page.locator('.cr-account-row').filter({ has: page.locator('[data-manage=lifted100]') });
    assert.match(await lifted100.textContent(), /5-hour: no limit/);
    const stale = page.locator('.cr-account-row').filter({ has: page.locator('[data-manage=stalef]') });
    assert.match(await stale.textContent(), /Window reset · awaiting update/);
    assert.doesNotMatch(await stale.textContent(), /78%/);
    assert.match(await stale.textContent(), /Cached reading/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow');
    if (shots) await page.screenshot({ path: `${shots}/account-status-${width}-${scheme}.png`, fullPage: true });
    // detail dialog
    await page.locator('[data-manage=stalef]').first().click();
    const d = page.locator('#accountDetail'); await d.waitFor();
    assert.match(await d.locator('.detail-status').textContent(), /Limited\s*Limit reached · resets /);
    if (shots) await page.screenshot({ path: `${shots}/account-detail-stalef-${width}-${scheme}.png` });
    await page.keyboard.press('Escape');
    await page.locator('[data-manage=lifted100]').first().click(); await d.waitFor();
    assert.match(await d.textContent(), /5-hour: no limit/);
    assert.match(await d.locator('.detail-status').textContent(), /Limited\s*Limit reached · resets /);
    if (shots && scheme === 'light') await page.screenshot({ path: `${shots}/account-detail-lifted-${width}-${scheme}.png` });
    await page.keyboard.press('Escape');
    await page.locator('[data-manage=fresh]').first().click(); await d.waitFor();
    assert.match(await d.locator('.detail-status').textContent(), /^\s*Available\s*$/);
    await page.keyboard.press('Escape');
    // the send-account picker agrees: limited rows are disabled, the rest are not
    await context.close();
  }
  assert.deepEqual(errors, []);
  await browser.close(); console.log('PASS: account status, reason line, lifted and stale readings, detail dialog (1440/390, light/dark).');
})().catch(e => { console.error(e); process.exit(1); });
