// The composer's context chip: "ctx N%" for the open Claude conversation, from
// the last turn-results row (contextTokens / contextWindow).
// Start fixture.ts first, then: node test/browser/context-chip.cjs http://127.0.0.1:<port>
// Screenshots land in /tmp/context-chip/.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:8779';
const TOKEN = 'browser-fixture-token-0123456789';
const OUT = '/tmp/context-chip';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const req = await playwright.request.newContext();
  const { projects } = await (await req.fetch(base + '/api/projects', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
  const project = projects.find((p) => p.name === 'Website refresh');
  const conv = project.conversations.find((c) => c.title === 'Build the new homepage');
  const other = project.conversations.find((c) => c.sessionId !== conv.sessionId);
  const transcript = execSync(`find /tmp -path '*primary/projects/fixture/${conv.sessionId}.jsonl' 2>/dev/null | head -1`).toString().trim();
  assert.ok(transcript, 'fixture transcript not found');
  const stateDir = path.join(transcript.split('/primary/')[0], 'state');
  const dir = path.join(stateDir, 'turn-results');
  fs.mkdirSync(dir, { recursive: true });
  const seed = (sid, extra) => fs.writeFileSync(path.join(dir, sid + '.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), sessionId: sid, ok: true, models: [], ...extra }) + '\n');

  const run = async (name, viewport, theme) => {
    const ctx = await browser.newContext({ viewport });
    await ctx.addInitScript((a) => { localStorage.setItem('x056_token', a.t); localStorage.setItem('x056_theme', a.theme); }, { t: TOKEN, theme });
    const page = await ctx.newPage(), errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const url = base + '/work/' + encodeURIComponent(project.id) + '/' + encodeURIComponent(conv.sessionId);
    const chip = page.locator('#ctxChip');
    const openAs = async (extra) => {
      seed(conv.sessionId, extra);
      await page.goto(url); await page.waitForSelector('#composerFooter');
      await page.waitForTimeout(900);
    };
    const box = async () => (await page.locator('#composerFooter').boundingBox()).height;

    await openAs({ contextTokens: 84000, contextWindow: 200000 });
    await chip.waitFor({ state: 'visible' });
    assert.equal((await chip.textContent()).trim(), 'ctx 42%');
    assert.equal(await chip.getAttribute('data-level'), 'ok');
    assert.match(await chip.getAttribute('title'), /Context 84,000 of 200,000 tokens; the CLI auto-compacts near the limit/);
    const h42 = await box();
    await page.screenshot({ path: `${OUT}/${name}-42.png` });

    await openAs({ contextTokens: 150000, contextWindow: 200000 });
    assert.equal((await chip.textContent()).trim(), 'ctx 75%');
    assert.equal(await chip.getAttribute('data-level'), 'warn');
    await page.screenshot({ path: `${OUT}/${name}-75.png` });

    await openAs({ contextTokens: 190000, contextWindow: 200000 });
    assert.equal((await chip.textContent()).trim(), 'ctx 95%');
    assert.equal(await chip.getAttribute('data-level'), 'high');
    assert.equal(await box(), h42, 'the footer keeps its height across levels');
    await page.screenshot({ path: `${OUT}/${name}-95.png` });

    // A 1M window reads against 1,000,000.
    await openAs({ contextTokens: 420000, contextWindow: 1000000 });
    assert.equal((await chip.textContent()).trim(), 'ctx 42%');

    // No data (old row, no window, Codex row): hidden.
    await openAs({});
    assert.equal(await chip.isHidden(), true, 'an old row with no context fields hides the chip');
    await openAs({ contextTokens: 5000 });
    assert.equal(await chip.isHidden(), true, 'no window means no chip (never guessed)');
    await openAs({ provider: 'codex', contextTokens: 5000, contextWindow: 200000 });
    assert.equal(await chip.isHidden(), true, 'a Codex row never shows it');
    await page.screenshot({ path: `${OUT}/${name}-hidden.png` });

    // Cache per conversation on a switch.
    await openAs({ contextTokens: 84000, contextWindow: 200000 });
    if (other) {
      seed(other.sessionId, { contextTokens: 180000, contextWindow: 200000 });
      await page.goto(base + '/work/' + encodeURIComponent(project.id) + '/' + encodeURIComponent(other.sessionId));
      await page.waitForTimeout(900);
      assert.equal((await chip.textContent()).trim(), 'ctx 90%');
      assert.equal(await chip.getAttribute('data-level'), 'high');
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  };

  await run('desktop-dark', { width: 1280, height: 900 }, 'dark');
  await run('desktop-light', { width: 1280, height: 900 }, 'light');
  await run('phone-390-dark', { width: 390, height: 800 }, 'dark');
  await run('phone-390-light', { width: 390, height: 800 }, 'light');
  await browser.close();
  console.log('context-chip: ok');
})().catch((e) => { console.error(e); process.exit(1); });
