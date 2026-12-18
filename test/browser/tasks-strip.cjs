// The task list: one fixed-height bar above the composer, the list a POPOVER over the chat.
// The server routes are mocked here (page.route), so this runs against the plain fixture:
//   X056_TEST_PORT=<port> node --import tsx test/browser/fixture.ts   (project spaces + chat on, like composer-quiet-focus)
//   node test/browser/tasks-strip.cjs http://127.0.0.1:<port>
// Screenshots: design/panel-drafts/task-list-2026-12-15/built-*.png
const assert = require('node:assert/strict');
const path = require('node:path');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:8779';
const TOKEN = 'browser-fixture-token-0123456789';
const OUT = path.join(__dirname, '../../design/panel-drafts/task-list-2026-12-15');
const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
const mk = (id, title, status, extra) => Object.assign({ id, title, details: null, status, assignee: null, blockedReason: null, needsOwner: false, evidence: null,
  addedBy: { kind: 'agent', label: 'the agent' }, position: 1, createdAt: iso(120), updatedAt: iso(5), startedAt: null, doneAt: null, revision: 1 }, extra || {});
const seed = () => [
  mk('ab12cd34', 'Rebuild the address form', 'in_progress', { assignee: 'worker · Sonnet', startedAt: iso(55), position: 1 }),
  mk('cd34ef56', 'Switch payment provider sandbox key', 'blocked', { blockedReason: 'the new sandbox key is only in your provider dashboard.', needsOwner: true, position: 2, createdAt: iso(60) }),
  mk('ef56ab12', 'Add Safari test for card entry', 'open', { addedBy: { kind: 'owner', label: 'you' }, position: 3 }),
  mk('12aa34bb', 'Update the help page', 'open', { addedBy: { kind: 'delegate', label: 'delegate worker-2' }, position: 4, createdAt: iso(40) }),
  mk('d1', 'Fix tax rounding on IDR totals', 'done', { evidence: 'tests pass: 48 passed', doneAt: iso(38), position: 5, addedBy: { kind: 'owner', label: 'you' } }),
  mk('d2', 'Map the current checkout flow', 'done', { evidence: '6 steps mapped, 3 forms.', doneAt: iso(110), position: 6 }),
];

(async () => {
  const browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const req = await playwright.request.newContext();
  const { projects } = await (await req.fetch(base + '/api/projects', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
  const work = projects.find((p) => p.kind !== 'chat' && p.conversations?.length);
  const conv = work.conversations[0];
  const url = base + '/work/' + encodeURIComponent(work.id) + '/' + encodeURIComponent(conv.sessionId);

  const run = async (viewport, theme, fn, tasks0) => {
    const ctx = await browser.newContext({ viewport });
    await ctx.addInitScript(([t, th]) => { localStorage.setItem('x056_token', t); localStorage.setItem('x056_theme', th); }, [TOKEN, theme]);
    const page = await ctx.newPage(), errors = [], calls = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const st = { tasks: tasks0 === undefined ? seed() : tasks0, staleOnce: false };
    await page.route('**/api/tasks**', async (route) => {
      const r = route.request(), u = new URL(r.url()), body = r.method() === 'POST' ? r.postDataJSON() : null;
      const json = (status, o) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
      if (r.method() === 'GET') { calls.push({ get: u.search }); return json(200, { tasks: st.tasks, counts: {}, updatedAt: iso(0) }); }
      calls.push({ path: u.pathname, body });
      if (u.pathname.endsWith('/add')) { const t = mk('n' + st.tasks.length, body.title, 'open', { addedBy: { kind: 'owner', label: 'you' }, position: 99 }); st.tasks.push(t); return json(200, { task: t }); }
      if (u.pathname.endsWith('/update')) {
        const t = st.tasks.find((x) => x.id === body.id);
        if (st.staleOnce) { st.staleOnce = false; t.revision += 1; return json(409, { error: 'task_stale', task: t }); }
        if (body.revision && body.revision !== t.revision) return json(409, { error: 'task_stale', task: t });
        Object.assign(t, { revision: t.revision + 1 }, body.status ? { status: body.status, doneAt: body.status === 'done' ? iso(0) : null } : {}, body.title ? { title: body.title } : {}, body.position != null ? { position: body.position } : {});
        return json(200, { task: t });
      }
      if (u.pathname.endsWith('/remove')) { st.tasks = st.tasks.filter((x) => x.id !== body.id); return json(200, { ok: true }); }
      return json(404, { error: 'nope' });
    });
    await page.goto(url);
    await page.locator('#prompt').waitFor();
    await page.waitForFunction(() => !document.getElementById('helperBtn').disabled);
    try { await fn(page, st, calls); } finally { await ctx.close(); }
    assert.deepEqual(errors, [], 'no page errors');
  };
  const box = (page, sel) => page.locator(sel).evaluate((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const chatState = (page) => page.evaluate(() => { const s = document.querySelector('.scroll'), c = document.getElementById('chat'); const r = c.getBoundingClientRect(), sr = s.getBoundingClientRect(); return { top: s.scrollTop, h: s.clientHeight, sh: s.scrollHeight, cy: r.y, ch: r.height, sy: sr.y, sH: sr.height }; });
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, name) });

  // ---- desktop, light ----
  await run({ width: 1440, height: 900 }, 'light', async (page, st, calls) => {
    // Give the chat enough rows to scroll, then park it mid-way.
    await page.evaluate(() => { const c = document.getElementById('chat'); for (let i = 0; i < 60; i++) { const d = document.createElement('div'); d.className = 'sysline'; d.textContent = 'filler row ' + i; d.style.padding = '12px'; c.appendChild(d); } const s = document.querySelector('.scroll'); s.scrollTop = 300; });
    await page.waitForSelector('#tasksBar:not([hidden])');
    assert.ok(calls.some((c) => c.get && c.get.includes('projectId=') && c.get.includes('sessionId=')), 'fetched once for the open conversation');
    const sum = (await page.locator('#tasksSum').innerText()).replace(/\s+/g, ' ');
    assert.match(sum, /3 open · 2 done · 1 blocked/); assert.match(sum, /now: Rebuild the address form/);
    assert.equal(await page.locator('#tasksPop').isHidden(), true, 'collapsed at rest');
    const barBefore = await box(page, '#tasksBar'), compBefore = await box(page, '#composerBox'), chatBefore = await chatState(page);
    assert.equal(barBefore.h, 46, 'bar is one fixed-height line');
    await shot(page, 'built-desktop-collapsed.png');

    await page.locator('#tasksHead').click();
    await page.waitForSelector('#tasksPop:not([hidden])');
    assert.equal(await page.locator('#tasksHead').getAttribute('aria-expanded'), 'true');
    const pop = await box(page, '#tasksPop'), barOpen = await box(page, '#tasksBar');
    assert.ok(Math.abs(pop.w - barOpen.w) <= 2, 'popover width = bar width ' + pop.w + ' vs ' + barOpen.w);
    assert.ok(pop.y + pop.h <= barOpen.y, 'popover sits above the bar');
    assert.ok(pop.h <= 520.5, 'max-height 520');
    assert.deepEqual(await box(page, '#tasksBar'), barBefore, 'bar unchanged by opening');
    assert.deepEqual(await box(page, '#composerBox'), compBefore, 'composer box unchanged');
    assert.deepEqual(await chatState(page), chatBefore, 'chat scroll position and size unchanged');
    const order = await page.locator('#tasksList .tk-row').evaluateAll((rs) => rs.map((r) => r.dataset.id));
    assert.deepEqual(order, ['ab12cd34', 'cd34ef56', 'ef56ab12', '12aa34bb'], 'in progress, blocked, open; done folded');
    assert.equal((await page.locator('.tk-fold').innerText()).trim(), '2 done');
    assert.match(await page.locator('.tk-row.blocked').innerText(), /Needs you/);
    // done fold expands in place
    await page.locator('.tk-fold').click();
    assert.equal(await page.locator('#tasksList .tk-row.done').count(), 2);
    assert.match(await page.locator('#tasksList .tk-row.done').first().innerText(), /48 passed/);
    await page.locator('.tk-fold').click();
    await shot(page, 'built-desktop-expanded.png');

    // add: POST body checked, list refreshed, field cleared
    await page.fill('#tasksAdd', '  Write the release notes ');
    await page.locator('#tasksAddBtn').click();
    await page.waitForFunction(() => document.querySelectorAll('#tasksList .tk-row').length === 5);
    const add = calls.find((c) => c.path && c.path.endsWith('/tasks/add'));
    assert.equal(add.body.title, 'Write the release notes'); assert.equal(add.body.projectId, work.id); assert.equal(add.body.sessionId, conv.sessionId);
    assert.equal(await page.inputValue('#tasksAdd'), '');
    assert.deepEqual(await box(page, '#tasksBar'), barBefore, 'bar height still fixed');
    assert.deepEqual(await chatState(page), chatBefore, 'chat unchanged after add');

    // mark done through the row menu, with a 409 task_stale first (refetch + retry once)
    st.staleOnce = true;
    await page.locator('.tk-row[data-id="ef56ab12"] .mini').click();
    assert.equal(await page.locator('#tasksMenu button').allInnerTexts().then((a) => a.map((s) => s.trim()).join('|')), 'Edit|Mark done|Move to top|Remove');
    await page.locator('#tasksMenu button', { hasText: 'Mark done' }).click();
    await page.waitForFunction(() => !document.querySelector('#tasksList .tk-row[data-id="ef56ab12"]'));
    const ups = calls.filter((c) => c.path && c.path.endsWith('/update'));
    assert.equal(ups.length, 2, 'one retry after task_stale'); assert.equal(ups[1].body.status, 'done'); assert.equal(ups[1].body.revision, 2);
    assert.match((await page.locator('#tasksSum').innerText()).replace(/\s+/g, ' '), /3 open · 3 done/);
    // move to top, edit, remove
    await page.locator('.tk-row[data-id="12aa34bb"] .mini').click();
    await page.locator('#tasksMenu button', { hasText: 'Move to top' }).click();
    await page.waitForTimeout(150);
    assert.ok(calls.filter((c) => c.path && c.path.endsWith('/update')).pop().body.position < 1, 'moved above the first task');
    await page.locator('.tk-row[data-id="12aa34bb"] .mini').click();
    await page.locator('#tasksMenu button', { hasText: 'Edit' }).click();
    await page.fill('.tk-edit input', 'Update the help centre'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => /help centre/.test(document.getElementById('tasksList').innerText));
    await page.locator('.tk-row[data-id="12aa34bb"] .mini').click();
    await page.locator('#tasksMenu button', { hasText: 'Remove' }).click();
    await page.waitForFunction(() => !document.querySelector('#tasksList .tk-row[data-id="12aa34bb"]'));
    assert.ok(calls.some((c) => c.path && c.path.endsWith('/remove') && c.body.id === '12aa34bb'));

    // Escape closes and returns focus to the bar
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#tasksPop').isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'tasksHead');
    assert.deepEqual(await chatState(page), chatBefore, 'chat unchanged after closing');
    // outside click closes
    await page.locator('#tasksHead').click(); await page.waitForSelector('#tasksPop:not([hidden])');
    await page.locator('#chat').click({ position: { x: 5, y: 5 }, force: true });
    assert.equal(await page.locator('#tasksPop').isHidden(), true, 'outside click closes');
    // keyboard: Enter on the bar opens, Tab reaches a row action
    await page.locator('#tasksHead').focus(); await page.keyboard.press('Enter');
    await page.waitForSelector('#tasksPop:not([hidden])');
    await page.keyboard.press('Tab');
    assert.ok(await page.evaluate(() => document.activeElement.classList.contains('mini')), 'Tab goes to the first row action');
    await page.keyboard.press('Escape');
    // "Add a task" in the + menu opens it with the field focused
    await page.locator('#composerCaption').click(); await page.keyboard.press('Escape'); // the + button is in the open pill
    await page.waitForSelector('#composerPlusBtn', { state: 'visible' });
    const pillOpen = await box(page, '#composerBox');
    await page.locator('#composerPlusBtn').click();
    await page.locator('#composerTaskItem').click();
    await page.waitForSelector('#tasksPop:not([hidden])');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'tasksAdd');
    assert.deepEqual(await box(page, '#composerBox'), compBefore, 'composer is back at its quiet size (focus left it empty) and the popover did not move it');
  });

  // ---- dark ----
  await run({ width: 1440, height: 900 }, 'dark', async (page) => {
    await page.waitForSelector('#tasksBar:not([hidden])');
    await page.locator('#tasksHead').click(); await page.waitForSelector('#tasksPop:not([hidden])');
    await page.locator('.tk-row[data-id="ef56ab12"] .mini').click();
    await shot(page, 'built-desktop-expanded-dark.png');
  });

  // ---- a blocked task: "waiting on you since", and Unblock by hand ----
  const blockedSeed = seed(); blockedSeed.find((t) => t.id === 'cd34ef56').blockedSince = iso(30);
  await run({ width: 1440, height: 900 }, 'light', async (page, st, calls) => {
    await page.waitForSelector('#tasksBar:not([hidden])');
    await page.locator('#tasksHead').click(); await page.waitForSelector('#tasksPop:not([hidden])');
    const want = await page.evaluate((s) => { const d = new Date(s), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }); return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + t; }, st.tasks.find((t) => t.id === 'cd34ef56').blockedSince);
    assert.ok((await page.locator('.tk-row[data-id="cd34ef56"] .tk-sub').innerText()).includes('waiting on you since ' + want), 'blocked-on-owner row says since when');
    assert.ok(!(await page.locator('.tk-row[data-id="ef56ab12"]').innerText()).includes('waiting on you'), 'an open row does not');
    await page.locator('.tk-row[data-id="cd34ef56"] .mini').click();
    assert.equal(await page.locator('#tasksMenu button').allInnerTexts().then((a) => a.map((s) => s.trim()).join('|')), 'Edit|Mark done|Unblock|Move to top|Remove');
    await page.locator('#tasksMenu button', { hasText: 'Unblock' }).click();
    await page.waitForFunction(() => !document.querySelector('#tasksList .tk-row.blocked'));
    const up = calls.filter((c) => c.path && c.path.endsWith('/update')).pop();
    assert.equal(up.body.id, 'cd34ef56'); assert.equal(up.body.status, 'open'); assert.equal(up.body.revision, 1);
    assert.equal(await page.locator('#tasksPop').isHidden(), false, 'the popover stays open');
    assert.doesNotMatch((await page.locator('#tasksSum').innerText()).replace(/\s+/g, ' '), /blocked/);
  }, blockedSeed);

  // ---- phone ----
  await run({ width: 390, height: 844 }, 'light', async (page) => {
    await page.waitForSelector('#tasksBar:not([hidden])');
    const compBefore = await box(page, '#composerBox'), barBefore = await box(page, '#tasksBar');
    assert.equal(barBefore.h, 46);
    await shot(page, 'built-phone-collapsed.png');
    await page.locator('#tasksHead').click(); await page.waitForSelector('#tasksPop:not([hidden])');
    const pop = await box(page, '#tasksPop'), wrap = await box(page, '.composer-wrap');
    assert.ok(pop.w <= wrap.w + 1 && pop.x >= 0 && pop.x + pop.w <= 390, 'popover inside the screen');
    assert.ok(pop.h <= 844 * 0.7 + 1, 'max 70vh');
    assert.equal(await page.locator('#tasksAdd').evaluate((e) => getComputedStyle(e).fontSize), '16px');
    assert.deepEqual(await box(page, '#composerBox'), compBefore);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow');
    await shot(page, 'built-phone-expanded.png');
    await page.keyboard.press('Escape');
  });

  // ---- no tasks: the bar is hidden; a task arriving shows it ----
  await run({ width: 1440, height: 900 }, 'light', async (page, st) => {
    await page.waitForTimeout(400);
    assert.equal(await page.locator('#tasksBar').isHidden(), true, 'hidden with no tasks');
  }, []);


  // ---- autopilot "Run until the task list is done" (arm route mocked) ----
  const apRun = async (tasks, fn) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(([t]) => { localStorage.setItem('x056_token', t); localStorage.setItem('x056_theme', 'light'); }, [TOKEN]);
    const page = await ctx.newPage(), errors = [], arms = [], ap = { state: {}, fail: false };
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/api/tasks**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tasks, counts: {}, updatedAt: iso(0) }) }));
    await page.route('**/api/autopilot', (route) => {
      const r = route.request();
      if (r.method() === 'POST') {
        const body = r.postDataJSON(); arms.push(body);
        if (ap.fail) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'bad', message: 'The task list has nothing open: add tasks first' }) });
        ap.state[body.sessionId] = { projectId: body.projectId, remaining: body.count, count: body.count, ...(body.untilTasksDone ? { untilTasksDone: true } : {}) };
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ap.state) });
    });
    await page.goto(url);
    await page.locator('#prompt').waitFor();
    await page.waitForFunction(() => !document.getElementById('helperBtn').disabled);
    await page.waitForTimeout(300);
    try { await fn(page, arms, ap); } finally { await ctx.close(); }
    assert.deepEqual(errors, [], 'no page errors');
  };
  const openApDialog = async (page) => { await page.locator('#autopilotBtn').click(); await page.getByRole('dialog', { name: 'Enable autopilot' }).waitFor(); };
  await apRun(seed(), async (page, arms) => {
    await openApDialog(page);
    const cb = page.locator('#autopilotUntilTasks');
    assert.equal(await cb.isChecked(), false, 'unchecked by default'); assert.equal(await cb.isDisabled(), false);
    assert.equal(await page.locator('#autopilotCount').inputValue(), '20', 'existing controls unchanged');
    await cb.check();
    await shot(page, 'built-autopilot.png');
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    await page.locator('#autopilotBar .apbar').waitFor();
    assert.equal(arms.length, 1); assert.equal(arms[0].untilTasksDone, true); assert.equal(arms[0].count, 20);
    assert.match(await page.locator('#autopilotBar .lbl').innerText(), /until the task list is done · 3 open/);
  });
  await apRun(seed(), async (page, arms, ap) => {   // unchecked: the field is not sent
    await openApDialog(page);
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    await page.locator('#autopilotBar .apbar').waitFor();
    assert.equal('untilTasksDone' in arms[0], false);
    assert.doesNotMatch(await page.locator('#autopilotBar .lbl').innerText(), /task list/);
  });
  await apRun(seed(), async (page, arms, ap) => {   // the server's 400 is shown
    ap.fail = true;
    await openApDialog(page); await page.locator('#autopilotUntilTasks').check();
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    await page.waitForFunction(() => /nothing open: add tasks first/.test(document.getElementById('chat').innerText));
  });
  await apRun([], async (page) => {                 // nothing open: disabled with the hint
    await openApDialog(page);
    assert.equal(await page.locator('#autopilotUntilTasks').isDisabled(), true);
    assert.equal((await page.locator('#autopilotUntilHint').innerText()).trim(), 'Add tasks first');
  });

  // ---- REAL routes (no mocks): add two through the UI, mark one done, reload ----
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript(([t]) => { localStorage.setItem('x056_token', t); localStorage.setItem('x056_theme', 'light'); }, [TOKEN]);
    const page = await ctx.newPage(), errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url);
    await page.locator('#prompt').waitFor();
    await page.waitForFunction(() => !document.getElementById('helperBtn').disabled);
    await page.locator('#composerCaption').click(); await page.keyboard.press('Escape');
    await page.locator('#composerPlusBtn').click(); await page.locator('#composerTaskItem').click();
    await page.waitForSelector('#tasksPop:not([hidden])');
    const stamp = Date.now();
    for (const t of ['Real task A ' + stamp, 'Real task B ' + stamp]) {
      await page.fill('#tasksAdd', t); await page.keyboard.press('Enter');
      await page.waitForFunction((x) => document.getElementById('tasksList').innerText.includes(x), t);
    }
    assert.match((await page.locator('#tasksSum').innerText()).replace(/\s+/g, ' '), /2 open · 0 done/);
    await page.locator('.tk-row', { hasText: 'Real task A' }).locator('.mini').click();
    await page.locator('#tasksMenu button', { hasText: 'Mark done' }).click();
    await page.waitForFunction(() => /1 open · 1 done/.test(document.getElementById('tasksSum').innerText));
    // the server's quiet notice row arrives live over the event stream, once
    await page.waitForFunction(() => [...document.querySelectorAll('#chat .notice.task-line')].some((n) => /Task done/.test(n.innerText)));
    const idOf = () => page.evaluate(() => [...document.querySelectorAll('#chat .notice.task-line')].map((n) => n.dataset.messageSourceId));
    const liveIds = await idOf();
    assert.equal(liveIds.length, 1); assert.match(liveIds[0], /^task:[0-9a-f]{8}:done:\d+$/);
    await page.reload(); await page.locator('#prompt').waitFor();
    await page.waitForSelector('#tasksBar:not([hidden])');
    await page.waitForTimeout(800);
    assert.deepEqual(await idOf(), liveIds, 'after a reload the notice row is there exactly once');
    assert.match((await page.locator('#tasksSum').innerText()).replace(/\s+/g, ' '), /1 open · 1 done/);
    await page.locator('#tasksHead').click(); await page.waitForSelector('#tasksPop:not([hidden])');
    assert.equal(await page.locator('#tasksList .tk-row').count(), 1);
    assert.match(await page.locator('#tasksList .tk-row').innerText(), /Real task B/);
    await page.locator('.tk-fold').click();
    assert.match(await page.locator('#tasksList').innerText(), /Real task A/);
    await shot(page, 'built-real-expanded.png');
    // clean up so a rerun starts from the same counts
    for (const id of await page.locator('#tasksList .tk-row').evaluateAll((r) => r.map((x) => x.dataset.id))) {
      await page.locator('.tk-row[data-id="' + id + '"] .mini').click(); await page.locator('#tasksMenu button', { hasText: 'Remove' }).click();
      await page.waitForFunction((i) => !document.querySelector('.tk-row[data-id="' + i + '"]'), id);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  await browser.close();
  console.log('tasks-strip: ok');
})().catch((e) => { console.error(e); process.exit(1); });
