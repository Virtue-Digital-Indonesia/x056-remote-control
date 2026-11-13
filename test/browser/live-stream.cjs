// Live reply streaming: assistant_delta grows one bubble, the real assistant_text replaces it.
// Start fixture.ts first, then: node test/browser/live-stream.cjs http://127.0.0.1:<port>
const assert = require('node:assert/strict');
const fs = require('node:fs');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:8768';
const TOKEN = 'browser-fixture-token-0123456789';
const shots = '/tmp/live-stream'; fs.mkdirSync(shots, { recursive: true });

(async () => {
  const browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const req = await playwright.request.newContext();
  const { projects } = await (await req.get(base + '/api/projects', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
  const project = projects.find((p) => p.name === 'Website refresh');
  const sid = project.conversations.find((c) => c.title === 'Build the new homepage').sessionId;

  for (const [name, width, height, mobile] of [['desktop', 1440, 900, false], ['phone', 390, 800, true]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: mobile, isMobile: mobile });
    await context.addInitScript((t) => {
      localStorage.setItem('x056_token', t); localStorage.setItem('x056_theme', 'dark');
      const Native = window.EventSource; window.EventSource = class extends Native { constructor(...a) { super(...a); window.fixtureStream = this; } };
    }, TOKEN);
    const page = await context.newPage(), errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base);
    await page.locator('.cr-task').filter({ hasText: 'Build the new homepage' }).click();
    await page.waitForFunction(() => window.fixtureStream && window.fixtureStream.readyState === 1);
    const fire = (kind, data) => page.evaluate(([k, d]) => window.fixtureStream.dispatchEvent(new MessageEvent(k, { data: JSON.stringify({ ts: new Date().toISOString(), data: d }) })), [kind, { projectId: project.id, sessionId: sid, ...data }]);
    const live = page.locator('.msg.live-stream');
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(800);
    const before = await page.locator('.msg.assistant').count();

    await fire('assistant_delta', { messageId: 'm1', blockIndex: 0, text: 'Hello ' });
    await live.waitFor();
    await fire('assistant_delta', { messageId: 'm1', blockIndex: 0, text: 'wor' });
    await fire('assistant_delta', { messageId: 'm1', blockIndex: 0, text: 'ld' });
    assert.equal(await live.locator('.content').innerText(), 'Hello world', name + ': bubble grows');
    assert.equal(await live.count(), 1, name + ': one bubble');
    // another conversation's deltas never show here
    await page.evaluate(([p]) => window.fixtureStream.dispatchEvent(new MessageEvent('assistant_delta', { data: JSON.stringify({ data: { projectId: p, sessionId: 'other', text: 'NOPE' } }) })), [project.id]);
    assert.ok(!(await live.innerText()).includes('NOPE'), name + ': other conversation ignored');
    await page.screenshot({ path: `${shots}/${name}-streaming.png` });

    // the real message replaces it: no duplicate
    await fire('assistant_text', { text: 'Hello world, final.' });
    await page.waitForFunction(() => !document.querySelector('.msg.live-stream'));
    assert.equal(await page.locator('.msg.assistant').count(), before + 1, name + ': exactly one new assistant bubble');
    assert.equal(await page.locator('.msg.assistant .content').last().innerText(), 'Hello world, final.');
    await page.screenshot({ path: `${shots}/${name}-final.png` });

    // the turn ending clears an orphaned live bubble too
    await fire('assistant_delta', { messageId: 'm2', blockIndex: 0, text: 'half' });
    await live.waitFor();
    await fire('session_done', { status: 'completed' });
    await page.waitForFunction(() => !document.querySelector('.msg.live-stream'));

    // scroll: sticks only when already at the bottom
    const big = 'line of streamed text that wraps around the column\n'.repeat(60);
    await fire('assistant_delta', { messageId: 'm3', blockIndex: 0, text: big });
    await live.waitFor();
    const gap = () => page.evaluate(() => { const s = document.querySelector('.scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight; });
    assert.ok((await gap()) < 140, name + ': at bottom stays at bottom (gap ' + await gap() + ')');
    await fire('assistant_delta', { messageId: 'm3', blockIndex: 0, text: big });
    assert.ok((await gap()) < 140, name + ': follows growth');
    await page.evaluate(() => { document.querySelector('.scroll').scrollTop = 0; });
    const top = await page.evaluate(() => document.querySelector('.scroll').scrollTop);
    await fire('assistant_delta', { messageId: 'm3', blockIndex: 0, text: big });
    assert.equal(await page.evaluate(() => document.querySelector('.scroll').scrollTop), top, name + ': does not yank a reader who scrolled up');
    await page.screenshot({ path: `${shots}/${name}-scrolled.png` });
    await fire('assistant_text', { text: 'done' });
    assert.deepEqual(errors, [], name + ' page errors');
    await context.close();
  }
  await browser.close();
  console.log('live-stream OK');
})().catch((e) => { console.error(e); process.exit(1); });
