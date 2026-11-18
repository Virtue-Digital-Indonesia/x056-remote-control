// Run fixture.ts first (X056_PROJECT_SPACES_ENABLED=1 X056_CHAT_ENABLED=1), then:
//   node test/browser/palette-anywhere.cjs [base URL]
// WebKit: . /app/state/pw-webkit/env.sh && node -r ./test/browser/webkit-preload.cjs test/browser/palette-anywhere.cjs <base>
// 1. Cmd+K and Ctrl+K open the quick-switch palette on every page (Home, All Projects,
//    Activity, Accounts, Artifacts, Memory, Settings, Bot, an open conversation), with focus
//    on the body and with focus in a text field where the page has one; Escape closes it.
// 2. Long result titles never overflow: no horizontal scroll in the list or the dialog, each
//    row fits, the title is ellipsized, and the space above the search field matches the
//    space below it. At 1512x860 and 390x844, light and dark.
// X056_SHOTS=<dir> writes screenshots of the open palette with long titles.
const assert = require('node:assert/strict');
const fs = require('node:fs');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:8768';
const shots = process.env.X056_SHOTS || ''; if (shots) fs.mkdirSync(shots, { recursive: true });
const token = 'browser-fixture-token-0123456789';
const LONG = 'Rank/prefix sync: core done, owner decisions after the core, extras deployed and verified across every gateway, with a very long tail that must never widen the dialog';
const memories = Array.from({ length: 8 }, (_, i) => ({ id: 'mem-' + i, title: (i % 2 ? 'Paper 2 core results (3 reps) + LuckyCore F1 re-run with reconnect fix (2026-10-' + (10 + i) + ') and more words to overflow ' : LONG + ' #' + i), spaceId: null }));

const routes = ['/home', '/projects', '/activity', '/accounts', '/activity/outputs', '/memory', '/settings', '/bot'];
const paletteOpen = page => page.locator('dialog[open] .palette .pal-input').count().then(n => n > 0);

async function newPage(browser, viewport, theme) {
  const context = await browser.newContext({ viewport, colorScheme: theme });
  await context.addInitScript(([t, th]) => { localStorage.setItem('x056_token', t); localStorage.setItem('x056_theme', th); }, [token, theme]);
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  await page.route('**/api/memory/search**', route => route.fulfill({ json: { items: memories } }));
  return { context, page };
}

async function pressOpensAndEscapeCloses(page, where, combo) {
  await page.keyboard.press(combo);
  await page.waitForFunction(() => !!document.querySelector('dialog[open] .palette .pal-input'), null, { timeout: 3000 })
    .catch(() => { throw new Error(`${combo} did not open the palette on ${where}`); });
  await page.waitForTimeout(80);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open] .palette'), null, { timeout: 3000 })
    .catch(() => { throw new Error(`Escape did not close the palette on ${where}`); });
}

async function checkPage(page, where) {
  // focus on the body
  await page.evaluate(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); });
  for (const combo of ['Meta+K', 'Control+K']) await pressOpensAndEscapeCloses(page, where + ' (body focus)', combo);
  // focus in a visible text field, if the page has one
  const focused = await page.evaluate(() => {
    const fields = [...document.querySelectorAll('textarea, input:not([type]), input[type=text], input[type=search]')]
      .filter(n => !n.disabled && !n.closest('dialog') && n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden');
    const f = fields.find(n => n.id === 'prompt') || fields.find(n => !n.closest('#crProjectNav')) || fields[0];
    if (!f) return '';
    f.focus(); return document.activeElement === f ? (f.id || f.placeholder || f.tagName) : '';
  });
  if (focused) for (const combo of ['Meta+K', 'Control+K']) await pressOpensAndEscapeCloses(page, `${where} (focus in "${focused}")`, combo);
  return focused;
}

async function overflowCheck(page, label) {
  await page.keyboard.press('Control+K');
  const input = page.locator('dialog[open] .palette .pal-input');
  await input.waitFor();
  await input.fill('core');
  await page.waitForFunction(() => document.querySelectorAll('dialog[open] .pal-item').length >= 8 && [...document.querySelectorAll('dialog[open] .pal-text strong')].some(s => s.textContent.startsWith('Rank/prefix')));
  await page.waitForTimeout(400); // motion settles
  const m = await page.evaluate(() => {
    const dlg = document.querySelector('dialog[open]:has(.palette)');
    const card = dlg.querySelector('.palette'), list = card.querySelector('.palette-list');
    const head = card.querySelector('.pal-head'), inp = card.querySelector('.pal-input');
    const cr = card.getBoundingClientRect(), lr = list.getBoundingClientRect();
    const rows = [...list.querySelectorAll('.pal-item')].map(r => { const b = r.getBoundingClientRect(); return { left: b.left - lr.left, right: lr.right - b.right, w: b.width }; });
    const long = [...list.querySelectorAll('.pal-text strong')].find(s => s.textContent.startsWith('Rank/prefix'));
    const ir = inp.getBoundingClientRect();
    return {
      vw: innerWidth, dlgW: dlg.getBoundingClientRect().width,
      dlgScroll: [dlg.scrollWidth, dlg.clientWidth], cardScroll: [card.scrollWidth, card.clientWidth], listScroll: [list.scrollWidth, list.clientWidth],
      cardRight: cr.right, rows, longTitle: [long.scrollWidth, long.clientWidth], longOverflow: getComputedStyle(long).textOverflow,
      above: ir.top - cr.top, below: lr.top - ir.bottom, headW: head.scrollWidth - head.clientWidth,
    };
  });
  assert.ok(m.dlgScroll[0] <= m.dlgScroll[1], `${label}: the dialog scrolls sideways ${m.dlgScroll}`);
  assert.ok(m.cardScroll[0] <= m.cardScroll[1], `${label}: the card overflows ${m.cardScroll}`);
  assert.ok(m.listScroll[0] <= m.listScroll[1], `${label}: the results list overflows ${m.listScroll}`);
  assert.ok(m.dlgW <= m.vw, `${label}: dialog wider than the viewport`);
  assert.ok(m.cardRight <= m.vw, `${label}: card runs off the screen`);
  for (const r of m.rows) assert.ok(Math.abs(r.left - r.right) <= 1.5, `${label}: row padding is uneven ${JSON.stringify(r)}`);
  assert.ok(m.longTitle[0] > m.longTitle[1], `${label}: the long title is not truncated ${m.longTitle}`);
  assert.equal(m.longOverflow, 'ellipsis', `${label}: the long title has no ellipsis`);
  assert.ok(m.headW <= 0, `${label}: the search row overflows`);
  assert.ok(Math.abs(m.above - m.below) <= 4, `${label}: space above the field (${m.above}) and below it (${m.below}) differ`);
  return m;
}

(async () => {
  const browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const errors = [];
  try {
    // 1. Shortcut on every page.
    {
      const { context, page } = await newPage(browser, { width: 1512, height: 860 }, 'light');
      for (const r of routes) {
        await page.goto(base + r);
        await page.waitForFunction(() => window.rcWorkspace?.ready());
        await page.waitForTimeout(500);
        const f = await checkPage(page, r);
        console.log('ok', r, f ? '(+ input: ' + f + ')' : '(no text field)');
      }
      // an open conversation, opened through the palette itself
      await page.goto(base + '/home');
      await page.waitForFunction(() => window.rcWorkspace?.ready());
      await page.keyboard.press('Meta+K');
      await page.locator('dialog[open] .palette .pal-input').fill('Compare deployment options');
      await page.waitForTimeout(250);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => { const p = document.getElementById('prompt'); return p && p.getClientRects().length; });
      await page.waitForTimeout(500);
      const f = await checkPage(page, 'conversation');
      assert.equal(f, 'prompt', 'the conversation check focused the composer');
      console.log('ok conversation (+ input: prompt)');
      errors.push(...page.errors);
      await context.close();
    }
    // 2. Long titles: no overflow, ellipsis, balanced head.
    for (const theme of ['light', 'dark']) for (const [width, height] of [[1512, 860], [390, 844]]) {
      const { context, page } = await newPage(browser, { width, height }, theme);
      await page.goto(base + '/home');
      await page.waitForFunction(() => window.rcWorkspace?.ready());
      await page.waitForTimeout(400);
      const m = await overflowCheck(page, `${width}x${height} ${theme}`);
      console.log('ok overflow', width + 'x' + height, theme, 'list', m.listScroll.join('/'), 'title', m.longTitle.join('/'), 'above/below', m.above.toFixed(1) + '/' + m.below.toFixed(1));
      if (shots) await page.screenshot({ path: `${shots}/palette-${width}x${height}-${theme}.png` });
      errors.push(...page.errors);
      await context.close();
    }
    assert.deepEqual(errors, [], 'page errors');
    console.log('PASS palette-anywhere');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
