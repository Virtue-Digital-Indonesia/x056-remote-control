// Run fixture.ts first, then: node test/browser/accounts-ledger.cjs [base URL]
// The Connected accounts Ledger with mocked /api/accounts: grouping and subheader counts, the
// serving marker, a Sign in button on a signed-out row, distinct state words, the inline detail
// (aria-expanded), the Sign in / Use for next message actions, and no overflow at 390 and 1440.
// X056_SHOTS=<dir> also writes screenshots (1440x900 and 390x844, light and dark).
const assert = require('node:assert/strict');
const fs = require('node:fs');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:8768';
const shots = process.env.X056_SHOTS || ''; if (shots) fs.mkdirSync(shots, { recursive: true });
const sec = () => Math.floor(Date.now() / 1000), H = 3600, iso = s => new Date(s * 1000).toISOString();
const row = (name, extra) => ({ name, provider: 'claude', providerLabel: 'Claude', displayName: name.toUpperCase(), email: name + '@example.test', active: false, nextUp: false, paused: false, state: { kind: 'ok' }, quotaAt: Date.now() - 60000, ...extra });
const claude = (five, seven) => ({ fiveHour: five == null ? undefined : { utilization: five, resetsAt: iso(sec() + 2 * H) }, fiveHourLifted: five == null, sevenDay: { utilization: seven, resetsAt: iso(sec() + 3 * 86400) }, weeklyScoped: [] });
const accounts = () => [
  row('c1', { active: true, nextUp: true, quota: claude(34, 20), loginExpiresAt: Date.now() + 2.5 * 86400000, loginDaysLeft: 2 }),
  row('c2', { quota: claude(null, 58) }),
  row('c3', { state: { kind: 'limited', until: sec() + 5760 }, quota: claude(100, 61) }),
  row('c4', { state: { kind: 'unauthenticated' }, quota: null }),
  row('c5', { state: { kind: 'unauthenticated' }, signingIn: true, quota: null }),
  row('c6', { paused: true, quota: claude(10, 10) }),
  row('c7', { state: { kind: 'unknown' }, quota: null }),
  row('c8', { quota: claude(40, 90), quotaStale: true, quotaAt: Date.now() - 5 * 86400000 }),
  row('c9', { idle: true, quota: claude(100, 61), quotaStale: true, quotaAt: Date.now() - 8 * 86400000 }),
  row('c10', { state: { kind: 'unauthenticated' }, canTestSignin: true, quota: null }),
  row('c11', { state: { kind: 'unauthenticated' }, loginExpired: true, loginExpiredAt: Date.now() - 1.1 * 86400000, skipReasons: ['Login expired: sign in again'], quota: null }),
  row('g1', { provider: 'codex', providerLabel: 'ChatGPT', active: true, plan: 'Pro', quota: { windows: [{ label: '5-hour', utilization: 0.4, resetsAt: iso(sec() + H) }, { label: '7-day', utilization: 0.1, resetsAt: iso(sec() + 86400) }] } }),
  row('g2', { provider: 'codex', providerLabel: 'ChatGPT', state: { kind: 'limited', until: sec() + 3 * H, estimated: true }, quota: null }),
  row('g3', { provider: 'codex', providerLabel: 'ChatGPT', state: { kind: 'ok' }, notReadyReason: 'Indexing the shared session store', skipReasons: ['Indexing the shared session store', 'Concurrent-task limit reached'], quota: null }),
];
(async () => {
  const browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const errors = [];
  for (const scheme of ['light', 'dark']) for (const [width, height] of [[1440, 900], [390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
    await context.addInitScript(() => localStorage.setItem('x056_token', 'browser-fixture-token-0123456789'));
    const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
    const posts = [];
    await page.route('**/api/accounts', route => route.request().method() === 'GET' ? route.fulfill({ json: accounts() }) : route.continue());
    // rows follow the router's own order (Settings > Routing), not state or name
    const order = { claude: ['c7', 'c4', 'c10', 'c11', 'c9', 'c1', 'c8', 'c2', 'c3', 'c5', 'c6'], codex: ['g3', 'g1', 'g2'] };
    await page.route('**/api/accounts/routing', route => route.request().method() === 'GET' ? route.fulfill({ json: { autoSwitch: { claude: true, codex: true }, policies: { claude: { strategy: 'priority', order: order.claude, allowCredits: false }, codex: { strategy: 'priority', order: order.codex, allowCredits: false } } } }) : route.continue());
    await page.route('**/api/accounts/test-signin', route => { posts.push({ test: route.request().postDataJSON() }); route.fulfill({ json: { name: 'c10', outcome: 'works', at: Date.now() } }); });
    await page.route('**/api/accounts/active', route => { posts.push(route.request().postDataJSON()); route.fulfill({ json: { ok: true } }); });
    await page.goto(base + '/accounts');
    await page.waitForFunction(() => document.querySelectorAll('.lg-item').length === 14);
    const item = n => page.locator(`.lg-item[data-account=${n}]`);
    const word = async n => (await item(n).locator('.lg-word').textContent()).trim();

    // grouping and subheader counts
    assert.equal(await page.locator('.lg-group').count(), 2);
    const heads = await page.locator('.lg-ghead').allTextContents();
    assert.match(heads[0], /ChatGPT/); assert.match(heads[0], /1 of 3 ready/); assert.match(heads[0], /serving: G1/);
    assert.match(heads[1], /Claude/); assert.match(heads[1], /4 of 11 ready/); assert.match(heads[1], /serving: C1/); assert.match(heads[1], /3 signed out/);
    assert.equal(await page.locator('.lg-group').nth(0).locator('.lg-item').count(), 3);
    assert.equal(await page.locator('.lg-group').nth(1).locator('.lg-item').count(), 11);
    assert.equal(await page.locator('#accountCount').textContent(), '14');
    await page.waitForFunction(o => [...document.querySelectorAll('.lg-group')[1].querySelectorAll('.lg-item')].map(e => e.dataset.account).join() === o, order.claude.join());
    assert.deepEqual(await page.locator('.lg-group').nth(0).locator('.lg-item').evaluateAll(r => r.map(e => e.dataset.account)), order.codex, 'ChatGPT rows follow the routing order');

    // serving marker on the active account only, per provider
    assert.deepEqual(await page.locator('.lg-item.is-serving').evaluateAll(r => r.map(x => x.dataset.account).sort()), ['c1', 'g1']);
    assert.equal(await word('c1'), 'Serving'); assert.equal(await word('c2'), 'Ready');
    assert.equal(await item('c2').locator('.lg-next').count(), 0);

    // distinct states: signed out is not resting, not checked is not ready, paused is its own
    const words = { c3: 'Resting', c4: 'Signed out', c5: 'Signing in', c6: 'Paused', c7: 'Not checked yet', g2: 'Resting', g3: 'Preparing' };
    for (const [n, w] of Object.entries(words)) assert.equal(await word(n), w, n);
    assert.notEqual(await word('c4'), await word('c3'));
    assert.match(await item('c3').locator('.lg-time').textContent(), /in 1 h 36 m/);
    assert.match(await item('g2').locator('.lg-time').textContent(), /^~.*estimated/);
    assert.match(await item('c8').locator('.lg-row').textContent(), /read 5 d ago/);
    assert.match(await item('g3').locator('.lg-row').textContent(), /Indexing the shared session store/);

    // idle: Ready with a quiet note, never an error; a limited-looking old reading does not make it Resting
    assert.equal(await word('c9'), 'Ready');
    assert.match(await item('c9').locator('.lg-time').textContent(), /idle · usage read on next use/);
    assert.doesNotMatch(await item('c9').locator('.lg-row').textContent(), /failed|error|read 8 d ago/i);
    // expired login: Signed out, with the date and a Sign in button
    assert.equal(await word('c11'), 'Signed out');
    assert.match(await item('c11').locator('.lg-time').textContent(), /Login expired/);
    assert.equal(await item('c11').locator('.lg-act [data-lg=login]').count(), 1);
    // a signed-out row has a visible Sign in button; the others do not
    const signIn = item('c4').locator('.lg-act [data-lg=login]');
    assert.equal(await signIn.isVisible(), true); assert.equal((await signIn.textContent()).trim(), 'Sign in');
    assert.equal(await item('c2').locator('.lg-act [data-lg=login]').count(), 0);
    // login lifetime shows only when it matters (<= 10 days)
    assert.match(await item('c1').locator('.lg-life').first().textContent(), /2 d left/);
    assert.equal(await item('c2').locator('.lg-life').count(), 0);
    // only windows that apply: c2 has a lifted 5-hour window, so no 5h bar and no noise
    assert.doesNotMatch(await item('c2').locator('.lg-usage').textContent(), /5h|no limit|Not reported/i);
    assert.match(await item('g1').locator('.lg-usage').textContent(), /40%/, 'Codex fraction is shown as a percent');

    if (shots) {
      await page.evaluate(() => document.querySelector('.cr-section-head').scrollIntoView());
      await page.screenshot({ path: `${shots}/ledger-${width}x${height}-${scheme}.png` });
      await page.locator('#accountRows').screenshot({ path: `${shots}/ledger-table-${width}-${scheme}.png` });
    }
    // the group footer carries routing and the credits switch
    assert.equal(await page.locator('.lg-gfoot').count(), 2);
    assert.equal(await page.locator('.lg-gfoot [data-allow-credits]').count(), 2);

    // the inline detail opens and closes with aria-expanded
    const tog = item('c3').locator('[data-lg=toggle]');
    assert.equal(await tog.getAttribute('aria-expanded'), 'false');
    await tog.click();
    assert.equal(await tog.getAttribute('aria-expanded'), 'true');
    const detail = item('c3').locator('.lg-detail'); await detail.waitFor();
    assert.equal(await tog.getAttribute('aria-controls'), await detail.getAttribute('id'));
    assert.match(await detail.textContent(), /Usage windows/); assert.match(await detail.textContent(), /Override reported limit/);
    assert.match(await detail.textContent(), /Remove account/);
    if (shots) {
      await item('c3').scrollIntoViewIfNeeded();
      await item('c3').screenshot({ path: `${shots}/ledger-expanded-${width}-${scheme}.png` });
    }
    await item('c3').locator('.lg-row').click({ position: { x: 20, y: 8 } });
    assert.equal(await item('c3').locator('.lg-detail').count(), 0, 'a second click closes it');
    // a row the router skips for a reason the status word does not give says why in its detail; an ok row never reads Ready then
    await item('g3').locator('[data-lg=toggle]').click();
    const why = await item('g3').locator('.lg-detail').textContent();
    assert.match(why, /Not used because/); assert.match(why, /Concurrent-task limit reached/);
    assert.doesNotMatch(why.replace(/Indexing the shared session store/, ''), /Indexing the shared session store;/, 'the status word is not repeated');
    await item('g3').locator('[data-lg=toggle]').click();
    await item('c3').locator('[data-lg=toggle]').focus(); await page.keyboard.press('Enter');
    assert.equal(await item('c3').locator('[data-lg=toggle]').getAttribute('aria-expanded'), 'true', 'keyboard opens it');
    await page.keyboard.press('Enter');
    assert.equal(await item('c3').locator('[data-lg=toggle]').getAttribute('aria-expanded'), 'false');

    await item('c9').locator('[data-lg=toggle]').click();
    assert.match(await item('c9').locator('.lg-detail').textContent(), /renews on this account's next use/);
    await item('c9').locator('[data-lg=toggle]').click();
    await item('c11').locator('[data-lg=toggle]').click();
    const expd = await item('c11').locator('.lg-detail').textContent();
    assert.match(expd, /Login expired on/); assert.equal(await item('c11').locator('[data-lg=signin-test]').count(), 0, 'no test for an ended login');
    await item('c11').locator('[data-lg=toggle]').click();
    // Test sign-in: only where the server offers it
    await item('c10').locator('[data-lg=toggle]').click();
    assert.equal(await item('c4').locator('[data-lg=signin-test]').count(), 0);
    await item('c10').locator('[data-lg=signin-test]').click();
    await page.waitForFunction(() => true); await page.waitForTimeout(300);
    assert.deepEqual(posts, [{ test: { name: 'c10' } }]); posts.length = 0;
    await item('c10').locator('[data-lg=toggle]').click();
    // actions reach the same endpoints and dialogs
    await item('c2').locator('[data-lg=toggle]').click();
    await item('c2').locator('[data-lg=next]').click();
    await page.waitForFunction(() => true); await page.waitForTimeout(300);
    assert.deepEqual(posts, [{ name: 'c2' }]);
    await signIn.click();
    await page.waitForSelector('#utilityDialog[open] #addAcctPop', { state: 'visible' });
    await page.keyboard.press('Escape');

    // no horizontal overflow, and fixed-height rows stay one height per layout
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow at ' + width);
    // nothing inside a collapsed row spills past it (a third line in a cell would touch the border)
    const spill = await page.locator('.lg-item:not(.is-open) .lg-row').evaluateAll(rs => rs.filter(r => { const b = r.getBoundingClientRect(); return [...r.querySelectorAll('.lg-c > *')].some(n => n.getClientRects().length && (n.getBoundingClientRect().bottom > b.bottom - 1 || n.getBoundingClientRect().top < b.top + 1)); }).map(r => r.parentElement.dataset.account));
    assert.deepEqual(spill, [], 'content stays inside its row at ' + width);
    assert.match(await item('c8').locator('.lg-time').textContent(), /read 5 d ago/, 'stale note sits in the Back/resets cell');
    if (width > 800) assert.equal(await item('c8').locator('.lg-usage .lg-mnote:visible').count(), 0, 'no note in the usage cell on desktop');
    const heights = await page.locator('.lg-item:not(.is-open) .lg-row').evaluateAll(r => [...new Set(r.map(x => Math.round(x.getBoundingClientRect().height)))]);
    assert.equal(heights.length, 1, 'rows share one height: ' + heights);
    await context.close();
  }
  assert.deepEqual(errors, []);
  await browser.close(); console.log('PASS: accounts ledger grouping, states, detail, actions (1440/390, light/dark).');
})().catch(e => { console.error(e); process.exit(1); });
