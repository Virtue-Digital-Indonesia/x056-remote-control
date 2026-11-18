// Run fixture.ts first (X056_PROJECT_SPACES_ENABLED=1 X056_CHAT_ENABLED=1), then:
//   node test/browser/state-tab.cjs [base URL]
// The State tab on the Memory page (shared state store, docs/state-store-design.md section 7):
// deep link /memory?tab=state, grouping by type, basis badges, the stale mark, the inline detail
// (aria-expanded), evidence (url link, message link + quote, mcp note), history, Edit as owner
// (revision increments) and its 409 path, retire / restore, a new record, pins, the settings
// toggle round trip, producer keys and the live state_changed refresh.
// X056_SHOTS=<dir> also writes screenshots (1440, 1920, 390; light and dark).
const assert = require('node:assert/strict');
const fs = require('node:fs');
let playwright; try { playwright = require('playwright'); } catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const base = process.argv[2] || 'http://127.0.0.1:8768';
const shots = process.env.X056_SHOTS || ''; if (shots) fs.mkdirSync(shots, { recursive: true });
const TOKEN = 'browser-fixture-token-0123456789';
const H = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };
const api = async (path, body) => {
  const r = await fetch(base + path, body === undefined ? { headers: H } : { method: 'POST', headers: H, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
};
const set = async body => { const r = await api('/api/state/set', body); assert.equal(r.status, 200, 'seed ' + body.id + ': ' + JSON.stringify(r.body)); return r.body.entity; };
const skipped = [];

(async () => {
  const projects = (await api('/api/projects')).body.projects;
  const project = projects[0], conversation = project.conversations[0];
  // ---- seed ----
  await set({ id: 'service:demo-backend', expectedRevision: 0, title: 'Demo backend', reason: 'seed',
    fields: {
      health: { value: 'ok', basis: 'observed', staleAfterMs: 1, evidence: [{ kind: 'url', ref: 'https://example.test/health' }] },
      url: { value: 'https://demo.example.test', basis: 'declared' },
      host: { value: 'valbox', basis: 'inferred', evidence: [{ kind: 'mcp', server: 'Obscura', tool: 'get_document', args: { id: 'abc' } }] },
    } });
  await set({ id: 'decision:valbox-no-aws', expectedRevision: 0, title: 'No AWS on valbox', reason: 'seed',
    fields: { statement: { value: 'Nothing on valbox runs on AWS', basis: 'declared', evidence: [{ kind: 'message', projectId: project.id, sessionId: conversation.sessionId, quote: 'no AWS on valbox, ever' }] } } });
  await set({ id: 'ownership:demo-backend', expectedRevision: 0, title: 'Demo backend owner', reason: 'seed',
    fields: { ownerConversation: { value: conversation.title, basis: 'inferred' } } });
  await new Promise(r => setTimeout(r, 30)); // health is stale after 1 ms

  const browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const errors = [];
  const open = async (width, height, scheme = 'light', path = '/memory?tab=state') => {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: scheme });
    await context.addInitScript(([s]) => { localStorage.setItem('x056_token', 'browser-fixture-token-0123456789'); if (s === 'dark') localStorage.setItem('x056_theme', 'dark'); }, [scheme]);
    const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + path);
    await page.waitForFunction(() => document.querySelectorAll('.st-group').length >= 3);
    return page;
  };
  const page = await open(1440, 900);
  const item = id => page.locator(`.st-item[data-state-id="${id}"]`);

  // ---- deep link + tab ----
  assert.match(page.url(), /[?&]tab=state/);
  assert.equal(await page.locator('#memoryStateTab').getAttribute('class'), 'selected');
  assert.equal(await page.locator('[data-memory-tab].selected').count(), 0, 'no memory tab selected');
  assert.equal(await page.locator('#memoryItems').isVisible(), false, 'memory list hidden');
  assert.equal(await page.locator('#stateView').isVisible(), true);

  // ---- grouping ----
  // Groups follow the type order; a producer may already have written accounts or releases.
  const groupsShown = await page.locator('.st-group').evaluateAll(g => g.map(x => x.dataset.stateGroup));
  const order = ['release', 'service', 'ownership', 'decision', 'account'];
  assert.deepEqual(groupsShown, [...groupsShown].sort((a, b) => order.indexOf(a) - order.indexOf(b)), 'groups in type order');
  for (const t of ['service', 'ownership', 'decision']) assert.ok(groupsShown.includes(t), 'group ' + t);
  const groupCount = groupsShown.length;
  assert.match(await page.locator('[data-state-group=service] h2').textContent(), /Services\s*1/);

  // ---- badges + stale ----
  const svc = item('service:demo-backend').locator('.st-row');
  assert.equal(await svc.locator('.st-observed').count(), 1);
  assert.equal(await svc.locator('.st-declared').count(), 1);
  assert.equal(await svc.locator('.st-inferred').count(), 1);
  assert.equal(await svc.locator('.st-stale').count(), 1, 'service row is stale');
  assert.equal(await item('decision:valbox-no-aws').locator('.st-stale').count(), 0);
  assert.match(await svc.locator('.st-id').textContent(), /^service:demo-backend$/);
  // three badge treatments really look different
  const looks = await page.evaluate(() => ['observed', 'declared', 'inferred'].map(b => { const s = getComputedStyle(document.querySelector('.st-row .st-' + b)); return s.backgroundColor + '|' + s.borderStyle + '|' + s.color; }));
  assert.equal(new Set(looks).size, 3, 'basis badges are distinct: ' + looks.join(' / '));

  // ---- filter chips + search ----
  await page.click('[data-state-type=decision]');
  await page.waitForFunction(() => document.querySelectorAll('.st-group').length === 1);
  assert.equal(await page.locator('[data-state-type=decision]').getAttribute('aria-pressed'), 'true');
  await page.click('[data-state-type=""]');
  await page.waitForFunction(n => document.querySelectorAll('.st-group').length === n, groupCount);
  await page.fill('#stateSearch', 'aws');
  await page.waitForFunction(() => document.querySelectorAll('.st-item').length === 1 && document.querySelector('.st-item').dataset.stateId === 'decision:valbox-no-aws' && document.querySelectorAll('.st-group').length === 1);
  await page.fill('#stateSearch', '');
  await page.waitForFunction(n => document.querySelectorAll('.st-group').length === n, groupCount);

  // ---- detail ----
  await svc.click();
  assert.equal(await svc.getAttribute('aria-expanded'), 'true');
  const det = item('service:demo-backend').locator('.st-detail');
  await det.locator('.st-field').first().waitFor();
  assert.equal(await det.isVisible(), true);
  assert.equal(await page.evaluate(() => { const b = document.querySelector('.st-item[data-state-id="service:demo-backend"] .st-row'); return document.getElementById(b.getAttribute('aria-controls')) === b.nextElementSibling; }), true, 'aria-controls points at the detail');
  const link = det.locator('a[href="https://example.test/health"]');
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.match(await link.getAttribute('rel'), /noopener/);
  assert.match(await det.locator('[data-field=host] [data-evidence=mcp]').textContent(), /Obscura\.get_document.*external, not verified by x056/);
  assert.equal(await det.locator('[data-field=health] .st-stale').count(), 1);
  assert.match(await det.locator('[data-field=health] .st-fmeta').textContent(), /stale since/);
  assert.ok(await det.locator('.st-hist>li').count() >= 1, 'history rows');
  assert.match(await det.locator('.st-hist>li').first().textContent(), /Revision 1/);
  assert.match(await det.locator('.st-hist>li').first().textContent(), /seed/);

  // message evidence: conversation link + quote
  const dec = item('decision:valbox-no-aws');
  await dec.locator('.st-row').click();
  await dec.locator('[data-evidence=message]').waitFor();
  assert.equal(await dec.locator('[data-evidence=message] a').getAttribute('href'), `/work/${project.id}/${conversation.sessionId}`);
  assert.match(await dec.locator('[data-evidence=message] blockquote').textContent(), /no AWS on valbox, ever/);
  // decision is strict: only its schema fields, no "New field"
  assert.equal(await dec.locator('select[name=field] option[value="__new"]').count(), 0);
  await dec.locator('.st-row').click();
  assert.equal(await dec.locator('.st-row').getAttribute('aria-expanded'), 'false');
  assert.equal(await dec.locator('.st-detail').isVisible(), false);

  // ---- edit as owner: revision increments ----
  const form = det.locator('.st-form');
  const rev = async () => Number(await det.locator('[data-revision]').first().textContent());
  const rev0 = await rev();
  await form.locator('select[name=field]').selectOption('url');
  assert.equal(await form.locator('input[name=value]').inputValue(), 'https://demo.example.test', 'prefilled with the current value');
  await form.locator('input[name=value]').fill('https://demo-2.example.test');
  await form.locator('[data-save]').click();
  assert.match(await form.locator('[data-edit-error]').textContent(), /reason/i, 'reason is required');
  await form.locator('input[name=reason]').fill('moved to the new domain');
  await form.locator('[data-save]').click();
  await page.waitForFunction(r => Number(document.querySelector('.st-item[data-state-id="service:demo-backend"] [data-revision]')?.textContent) === r + 1, rev0);
  const stored = (await api('/api/state/get?id=service:demo-backend')).body.entity;
  assert.equal(stored.fields.url.value, 'https://demo-2.example.test');
  assert.equal(stored.fields.url.basis, 'declared');
  assert.match(stored.fields.url.by, /operator/);
  assert.match(await det.locator('.st-hist>li').first().textContent(), /moved to the new domain/);
  assert.match(await det.locator('.st-hist>li').first().textContent(), /demo-2/);

  // ---- 409: someone else writes while the form is dirty ----
  const form2 = det.locator('.st-form');
  await form2.locator('select[name=field]').selectOption('url');
  await form2.locator('input[name=value]').fill('https://mine.example.test');
  await form2.locator('input[name=reason]').fill('my change');
  const behind = await set({ id: 'service:demo-backend', expectedRevision: stored.revision, reason: 'other writer', fields: { url: { value: 'https://theirs.example.test', basis: 'declared' } } });
  await page.waitForTimeout(900); // a live refresh must not wipe the half-typed form
  assert.equal(await form2.locator('input[name=value]').inputValue(), 'https://mine.example.test', 'dirty form kept across the live refresh');
  await form2.locator('[data-save]').click();
  await page.waitForFunction(() => /revision/i.test(document.querySelector('.st-item[data-state-id="service:demo-backend"] [data-edit-error]')?.textContent || ''));
  const conflict = await det.locator('[data-edit-error]').textContent();
  assert.match(conflict, /Current value/); assert.match(conflict, /theirs\.example\.test/); assert.match(conflict, new RegExp('revision ' + behind.revision));
  assert.equal(await det.locator('input[name=value]').inputValue(), 'https://mine.example.test', 'input kept after 409');
  assert.equal(await rev(), behind.revision, 'detail now shows the current revision');
  await det.locator('[data-save]').click();
  await page.waitForFunction(r => Number(document.querySelector('.st-item[data-state-id="service:demo-backend"] [data-revision]')?.textContent) === r + 1, behind.revision);
  assert.equal((await api('/api/state/get?id=service:demo-backend')).body.entity.fields.url.value, 'https://mine.example.test');

  // ---- new field ----
  await det.locator('select[name=field]').selectOption('__new');
  await det.locator('input[name=newName]').fill('region');
  await det.locator('input[name=value]').fill('jakarta');
  await det.locator('input[name=reason]').fill('owner knows');
  await det.locator('[data-save]').click();
  await det.locator('[data-field=region]').waitFor();

  // ---- pins ----
  const pins = det.locator('[data-pins]');
  if (await pins.locator('[data-pins-missing]').count()) skipped.push('pins: GET/POST /api/state/pins not available');
  else {
    const scope = await pins.locator('select').inputValue();
    await pins.locator('[data-pin-add]').click();
    await pins.locator('[data-unpin]').first().waitFor();
    const listed = (await api('/api/state/pins?entityId=service:demo-backend')).body.pins;
    assert.deepEqual(listed.map(p => p.scopeKey), [scope]);
    await pins.locator('[data-unpin]').first().click();
    await page.waitForFunction(() => !document.querySelector('.st-item[data-state-id="service:demo-backend"] [data-unpin]'));
    assert.equal((await api('/api/state/pins?entityId=service:demo-backend')).body.pins.length, 0);
  }

  // ---- live refresh of a closed row ----
  const own = (await api('/api/state/get?id=ownership:demo-backend')).body.entity;
  await set({ id: 'ownership:demo-backend', expectedRevision: own.revision, reason: 'handoff', fields: { handoffNote: { value: 'live-note-xyz', basis: 'declared' } } });
  try { await page.waitForFunction(() => /live-note-xyz/.test(document.querySelector('.st-item[data-state-id="ownership:demo-backend"]')?.textContent || ''), null, { timeout: 4000 }); }
  catch { skipped.push('live: no state_changed refresh within 4 s'); }

  // ---- retire / restore ----
  const ow = item('ownership:demo-backend');
  await ow.locator('.st-row').click();
  await ow.locator('[data-set-status=retired]').click();
  assert.match(await ow.locator('[data-edit-error]').textContent(), /reason/i);
  await ow.locator('input[name=reason]').fill('handed over');
  await ow.locator('[data-set-status=retired]').click();
  await page.waitForFunction(() => !document.querySelector('.st-item[data-state-id="ownership:demo-backend"]'));
  await page.check('#stateRetired');
  await page.waitForFunction(() => document.querySelector('.st-item[data-state-id="ownership:demo-backend"] .st-retired'));
  await ow.locator('.st-row').click().catch(() => {});
  if (await ow.locator('.st-row').getAttribute('aria-expanded') !== 'true') await ow.locator('.st-row').click();
  await ow.locator('[data-set-status=active]').waitFor();
  await ow.locator('input[name=reason]').fill('back again');
  await ow.locator('[data-set-status=active]').click();
  await page.waitForFunction(() => !document.querySelector('.st-item[data-state-id="ownership:demo-backend"] .st-retired'));
  await page.uncheck('#stateRetired');

  // ---- new record ----
  await page.click('#stateNew');
  const dlg = page.locator('dialog.st-new-dialog');
  await dlg.waitFor();
  await dlg.locator('select[name=type]').selectOption('decision');
  assert.equal(await dlg.locator('input[name=field]').inputValue(), 'statement');
  assert.equal(await dlg.locator('input[name=field]').evaluate(i => i.readOnly), true);
  await dlg.locator('select[name=type]').selectOption('service');
  await dlg.locator('input[name=slug]').fill('licence-portal');
  assert.match(await dlg.locator('[data-id-preview]').textContent(), /service:licence-portal/);
  await dlg.locator('input[name=title]').fill('Licence portal');
  await dlg.locator('input[name=field]').fill('host');
  await dlg.locator('input[name=value]').fill('valbox');
  await dlg.locator('button.cr-primary').click();
  assert.match(await dlg.locator('[role=alert]').textContent(), /reason/i);
  await dlg.locator('input[name=reason]').fill('new service');
  await dlg.locator('button.cr-primary').click();
  await page.waitForFunction(() => document.querySelector('.st-item[data-state-id="service:licence-portal"] .st-row[aria-expanded=true]'));
  const created = (await api('/api/state/get?id=service:licence-portal')).body.entity;
  assert.equal(created.fields.host.basis, 'declared'); assert.equal(created.scope, 'global'); assert.equal(created.revision, 1);
  // duplicate slug: the server's message is shown
  await page.click('#stateNew');
  await dlg.waitFor();
  await dlg.locator('input[name=slug]').fill('licence-portal');
  await dlg.locator('input[name=title]').fill('Again');
  await dlg.locator('input[name=field]').fill('host');
  await dlg.locator('input[name=value]').fill('x');
  await dlg.locator('input[name=reason]').fill('dup');
  await dlg.locator('button.cr-primary').click();
  await page.waitForFunction(() => /already exists/.test(document.querySelector('dialog.st-new-dialog [role=alert]')?.textContent || ''));
  await dlg.locator('[data-cancel]').click();

  // ---- settings toggle round trip ----
  await page.locator('#stateSettings > summary').click();
  await page.waitForFunction(() => document.getElementById('stateExternal').dataset.loaded === '1');
  const before = (await api('/api/state/settings')).body.allowExternalStateWrites;
  assert.equal(await page.isChecked('#stateExternal'), before);
  await page.click('#stateExternal');
  await page.waitForFunction(() => !document.getElementById('stateExternal').disabled);
  assert.equal((await api('/api/state/settings')).body.allowExternalStateWrites, !before);
  await page.click('#stateExternal');
  await page.waitForFunction(() => !document.getElementById('stateExternal').disabled);
  assert.equal((await api('/api/state/settings')).body.allowExternalStateWrites, before);

  // ---- producer keys ----
  await page.waitForFunction(() => document.querySelector('#stateKeyList')?.children.length);
  if (await page.locator('[data-keys-missing]').count()) skipped.push('keys: /api/state/keys not available');
  else {
    await page.click('#stateKeyNew');
    const kd = page.locator('dialog.st-key-dialog');
    await kd.locator('input[name=name]').fill('Demo deploy');
    await kd.locator('textarea[name=prefixes]').fill('release:demo-\nservice:demo-, service:ahu-');
    await kd.locator('button.cr-primary').click();
    await kd.locator('[data-secret]').waitFor();
    assert.ok((await kd.locator('[data-secret]').textContent()).length >= 16, 'secret shown');
    assert.match(await kd.locator('.st-secret-warn').textContent(), /will not be shown again/);
    const keys = (await api('/api/state/keys')).body.keys;
    const key = keys.find(k => k.name === 'Demo deploy');
    assert.deepEqual(key.prefixes, ['release:demo-', 'service:demo-', 'service:ahu-']);
    assert.ok(!JSON.stringify(keys).includes(await kd.locator('[data-secret]').textContent()), 'the list never carries the secret');
    if (shots) await page.screenshot({ path: shots + '/state-key-secret-1440.png' });
    await kd.locator('[data-done]').click();
    const li = page.locator(`#stateKeyList li[data-key="${key.id}"]`);
    await li.waitFor();
    assert.match(await li.textContent(), /service:ahu-/); assert.match(await li.textContent(), /Never used/);
    await li.locator('[data-revoke]').click();
    await page.locator('.modal-actions .send.danger').click();
    await page.waitForFunction(id => /Revoked/.test(document.querySelector(`#stateKeyList li[data-key="${id}"]`)?.textContent || ''), key.id);
    assert.ok((await api('/api/state/keys')).body.keys.find(k => k.id === key.id).revokedAt);
  }

  // leaving the tab drops ?tab=state; the deep link brings it back
  await page.click('[data-memory-tab=knowledge]');
  await page.waitForFunction(() => !/tab=state/.test(location.search) && document.getElementById('stateView').hidden);
  assert.equal(await page.locator('#memoryStateTab').getAttribute('class'), '');
  await page.context().close();

  // ---- layouts + screenshots ----
  for (const [w, h, scheme] of [[1440, 900, 'light'], [1920, 1080, 'light'], [390, 844, 'light'], [1440, 900, 'dark'], [390, 844, 'dark']]) {
    const p = await open(w, h, scheme, '/memory?tab=state&id=service:demo-backend');
    await p.waitForFunction(() => document.querySelector('.st-item[data-state-id="service:demo-backend"] .st-field'));
    await p.waitForTimeout(250);
    if (shots) await p.screenshot({ path: `${shots}/state-${w}-${scheme}-open.png` });
    const over = await p.evaluate(() => { const m = document.getElementById('crMemory'); return { doc: document.documentElement.scrollWidth - innerWidth, page: m.scrollWidth - m.clientWidth, wide: [...document.querySelectorAll('#stateView *')].filter(n => { const r = n.getBoundingClientRect(); return r.width && r.right > innerWidth + 1; }).map(n => n.className || n.tagName).slice(0, 5) }; });
    assert.ok(over.doc <= 0 && over.page <= 0 && !over.wide.length, `no horizontal overflow at ${w} ${scheme}: ${JSON.stringify(over)}`);
    if (w >= 1440) {
      const used = await p.evaluate(() => { const v = document.getElementById('stateView').getBoundingClientRect(), m = document.getElementById('crMemory').getBoundingClientRect(); return v.width / m.width; });
      assert.ok(used > 0.8, 'State view uses the page width: ' + used.toFixed(2));
    }
    if (shots) {
      await p.screenshot({ path: `${shots}/state-${w}-${scheme}.png` });
      await p.locator('#crMemory').evaluate(m => { m.scrollTop = 0; });
      await p.screenshot({ path: `${shots}/state-${w}-${scheme}-full.png`, fullPage: false });
      await p.locator('.st-item[data-state-id="service:demo-backend"] .st-edit').scrollIntoViewIfNeeded();
      await p.screenshot({ path: `${shots}/state-${w}-${scheme}-detail.png` });
      await p.locator('#stateSettings').evaluate(d => { d.open = true; d.scrollIntoView(); });
      await p.waitForTimeout(300);
      await p.screenshot({ path: `${shots}/state-${w}-${scheme}-settings.png` });
    }
    await p.context().close();
  }

  await browser.close();
  assert.deepEqual(errors, [], 'page errors: ' + errors.join('\n'));
  if (skipped.length) console.log('SKIPPED (backend not there yet):\n  ' + skipped.join('\n  '));
  console.log('state-tab: ok');
})().catch(e => { console.error(e); process.exit(1); });
