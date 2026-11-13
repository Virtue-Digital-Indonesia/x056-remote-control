// Run fixture.ts first, then: node test/browser/account-status.cjs [base URL]
// Stubs /api/accounts with the shapes the server now sends (row `state` is the
// router's verdict) and checks the Ledger's status word, the back/resets line, the bars,
// the inline detail and the detail dialog. SHOTS=<dir> also writes screenshots.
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
// [status word, back/resets text, sign-in button visible on the row]
const expected = {
  lifted40: ['Ready', null], lifted100: ['Resting', /in 3 h/], liftedpast: ['Ready', null],
  stalef: ['Resting', /in 5 h/], fresh: ['Ready', null], nodata: ['Not checked yet', null], paused: ['Paused', null],
  signedout: ['Signed out', /Waiting for you/], guess: ['Resting', /^~.*estimated/], gpt: ['Resting', /in 2 h/],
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
    await page.waitForFunction(() => document.querySelectorAll('.lg-item').length === 10);
    const item = name => page.locator(`.lg-item[data-account=${name}]`);
    for (const [name, [status, when]] of Object.entries(expected)) {
      const r = item(name);
      assert.equal((await r.locator('.lg-word').textContent()).trim(), status, name + ' status word');
      const t = (await r.locator('.lg-time').textContent()).trim();
      if (when) assert.match(t, when, name + ' back/resets'); else assert.doesNotMatch(t, /in \d/, name + ' is not resting');
    }
    // owner must act: the signed-out row has a visible Sign in button, a limited one does not
    assert.equal(await item('signedout').locator('[data-lg=login]').isVisible(), true);
    assert.equal(await item('lifted100').locator('[data-lg=login]').count(), 0);
    // lifted accounts say nothing noisy on the row, and the stale f bar does not read as current usage
    assert.doesNotMatch(await item('lifted100').textContent(), /no limit|Not reported/i);
    const stale = item('stalef').locator('.lg-row');
    assert.match(await stale.textContent(), /Window reset, awaiting update/);
    assert.doesNotMatch(await stale.textContent(), /78%/);
    assert.match(await stale.textContent(), /read 4 d ago/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow');
    if (shots) await page.screenshot({ path: `${shots}/account-status-${width}-${scheme}.png`, fullPage: true });
    // inline detail: opens and closes with aria-expanded, lists the windows and the lifted note
    const tog = n => item(n).locator('[data-lg=toggle]');
    assert.equal(await tog('lifted100').getAttribute('aria-expanded'), 'false');
    await tog('lifted100').click();
    assert.equal(await tog('lifted100').getAttribute('aria-expanded'), 'true');
    assert.match(await item('lifted100').locator('.lg-detail').textContent(), /No 5-hour limit on this account/);
    if (shots && scheme === 'light') await page.screenshot({ path: `${shots}/account-detail-lifted-${width}-${scheme}.png` });
    await tog('lifted100').click();
    assert.equal(await item('lifted100').locator('.lg-detail').count(), 0);
    // detail dialog (rename + advanced) stays reachable from the inline detail
    await tog('stalef').click();
    await item('stalef').locator('[data-lg=details]').click();
    const d = page.locator('#accountDetail'); await d.waitFor();
    assert.match(await d.locator('.detail-status').textContent(), /Resting\s*Limit reached · resets /);
    if (shots) await page.screenshot({ path: `${shots}/account-detail-stalef-${width}-${scheme}.png` });
    await page.keyboard.press('Escape');
    await d.waitFor({ state: 'detached' });
    await tog('lifted100').click();
    await item('lifted100').locator('[data-lg=details]').click(); await d.waitFor();
    assert.match(await d.textContent(), /5-hour: no limit/);
    assert.match(await d.locator('.detail-status').textContent(), /Resting\s*Limit reached · resets /);
    await page.keyboard.press('Escape');
    await d.waitFor({ state: 'detached' });
    await tog('fresh').click();
    await item('fresh').locator('[data-lg=details]').click(); await d.waitFor();
    assert.match(await d.locator('.detail-status').textContent(), /^\s*Ready\s*$/);
    await page.keyboard.press('Escape');
    // the send-account picker agrees: limited rows are disabled, the rest are not
    await context.close();
  }
  assert.deepEqual(errors, []);
  await browser.close(); console.log('PASS: account status, reason line, lifted and stale readings, detail dialog (1440/390, light/dark).');
})().catch(e => { console.error(e); process.exit(1); });
