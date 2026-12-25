// The memory import job: other Projects' memories shared in, or a Project's own
// history indexed, in the background, one at a time.
import 'reflect-metadata';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../server/manager.js';
import { MemoryController } from '../server/memory.controller.js';
import { looksLikeCredential, type ImportJob } from '../server/memory-import.js';
import { projectDirName } from '../server/memories.js';
import { ProjectRegistry } from '../server/projects.js';
import { AccountRegistry } from '../src/accounts.js';
import type { MemoryEntry } from '../server/memory-store.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); vi.restoreAllMocks(); });

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'memory-import-')), workspaceRoot = join(stateDir, 'workspace'), cwd = join(workspaceRoot, 'app');
  mkdirSync(cwd, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(stateDir, 'a') }]);
  const reg = ProjectRegistry.load(join(stateDir, 'projects.json')), work = reg.create('App work', cwd), twin = reg.create('Same folder', cwd);
  reg.addConversation(work.id, 'work-one', 'Work one', 'claude');
  reg.addConversation(work.id, 'work-two', 'Work two', 'claude');
  reg.addConversation(twin.id, 'twin-one', 'Twin one', 'claude');
  const manager = new SessionManager({ stateDir, workspaceRoot, chatEnabled: true, projectSpacesEnabled: true, runSessionFn: async () => ({ status: 'completed', failovers: 0 }) });
  manager.setProjectAutomationPauser(() => {});
  const controller = new MemoryController(manager, stateDir), store = manager.memory();
  cleanups.push(async () => {
    controller.onModuleDestroy();
    while (controller.importJobs() && (controller.importJobs() as { running: unknown }).running) await new Promise((r) => setTimeout(r, 5));
    manager.onModuleDestroy(); store.close(); rmSync(stateDir, { recursive: true, force: true });
  });
  const to = manager.createProjectSpace({ requestId: 'import-space-to01', name: 'SOPAP' }),
    from = manager.createProjectSpace({ requestId: 'import-space-from', name: 'AHU AI' });
  const move = (target: Parameters<ReturnType<SessionManager['spaces']>['preview']>[0]['target'], spaceId: string) => {
    const spaces = manager.spaces(), assignment = { mode: 'space' as const, spaceId }, p = spaces.preview({ target, assignment });
    spaces.complete(spaces.apply({ target, assignment, operationId: randomUUID(), expectedRevision: p.revision, expectedTopology: p.topology, expectedImpactHash: p.impactHash }).id);
  };
  move({ kind: 'work-project', projectId: work.id }, from.id);
  move({ kind: 'work-project', projectId: twin.id }, from.id);
  const chat = manager.createChat({ requestId: 'import-chat-0001', spaceId: from.id });
  const note = (patch: Partial<MemoryEntry>) => store.create({ title: 'Note', content: 'Note ' + randomUUID(), status: 'confirmed', scope: patch.spaceId ? 'space' : 'project', ...patch });
  const dir = join(stateDir, 'a', 'projects', projectDirName(cwd), 'memory');
  const file = (name: string, text: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), text); };
  const granted = () => store.access.grants().filter((g) => g.active && g.recipient.id === to.id).map((g) => g.subject.id).sort();
  const start = (body: object = {}) => controller.startImport({ to: to.id, from: [from.id], memoryFiles: false, ...body }) as ImportJob;
  const finish = async (job: ImportJob) => { while (job.status === 'running') await new Promise((r) => setTimeout(r, 2)); return job; };
  const run = (body: object = {}) => finish(start(body));
  return { stateDir, manager, controller, store, to, from, work, twin, chat, note, file, granted, start, finish, run, move };
}

describe('memory import job', () => {
  it('shares every confirmed memory a Project, its Work and its conversations own', async () => {
    const f = fixture(), other = f.manager.createProjectSpace({ requestId: 'import-space-othr', name: 'Other' });
    f.move({ kind: 'work-conversation', projectId: f.work.id, sessionId: 'work-two' } as never, other.id);
    const mine = [
      f.note({ spaceId: f.from.id }), f.note({ projectId: f.work.id }), f.note({ projectId: f.chat.id }),
      f.note({ projectId: f.work.id, sessionId: 'work-one', scope: 'conversation' }),
    ].map((e) => e.id).sort();
    f.note({ spaceId: f.from.id, status: 'proposed' });
    f.note({ projectId: f.work.id, scope: 'global' });
    f.note({ projectId: f.work.id, sessionId: 'work-two', scope: 'conversation' }); // that conversation is Other's
    f.note({ spaceId: other.id });
    const job = await f.run();
    expect(job).toMatchObject({ status: 'done', mode: 'share', done: 4, total: 4, errors: [], totals: { shared: 4, alreadyThere: 0 } });
    expect(f.granted()).toEqual(mine);
    // The Project's own list shows them, and they still belong where they were.
    expect(f.store.search({ spaceId: f.to.id }).items.map((e) => e.id).sort()).toEqual(mine);
    expect(f.store.get(mine[0])!.spaceId).not.toBe(f.to.id);
  });

  it('skips what is there, keeps a revoked share revoked, and picks up only new ones', async () => {
    const f = fixture(), a = f.note({ spaceId: f.from.id }), b = f.note({ spaceId: f.from.id }), same = f.note({ spaceId: f.from.id, content: ' Same fact. ' });
    f.note({ spaceId: f.to.id, content: 'Same fact.' });
    expect((await f.run()).totals).toMatchObject({ shared: 2, alreadyThere: 1 });
    const grant = f.store.access.grants({ kind: 'entry', id: b.id })[0];
    f.store.access.setGrant({ operationId: randomUUID(), subject: grant.subject, expectedVersion: '1', recipient: grant.recipient, expectedRevision: grant.revision, active: false });
    const c = f.note({ spaceId: f.from.id });
    expect((await f.run()).totals).toMatchObject({ shared: 1, alreadyThere: 2, stoppedEarlier: 1 });
    expect(f.granted()).toEqual([a.id, c.id].sort());
    expect(f.store.access.grants({ kind: 'entry', id: same.id })).toEqual([]);
    expect((await f.run()).totals).toMatchObject({ shared: 0, alreadyThere: 3, stoppedEarlier: 1 });
  });

  it('does not share a memory that looks like it holds a password', async () => {
    const f = fixture(), plain = f.note({ spaceId: f.from.id }), login = f.note({ spaceId: f.from.id, title: 'Demo login', content: 'Sign in as `operator` / `Fak3-P@ss!`' });
    expect((await f.run()).totals).toMatchObject({ shared: 1, heldBack: 1, alreadyThere: 0 });
    expect(f.granted()).toEqual([plain.id]);
    // Shared by hand, it stays shared and counts as there.
    f.store.access.setGrant({ operationId: randomUUID(), subject: { kind: 'entry', id: login.id }, expectedVersion: '1', recipient: { kind: 'space', id: f.to.id }, expectedRevision: 0, active: true });
    expect((await f.run()).totals).toMatchObject({ shared: 0, heldBack: 0, alreadyThere: 2 });
  });

  it('imports a Project’s memory files once, and holds back one with a password', async () => {
    const f = fixture();
    f.store.setSettings({ autoManage: true });
    f.file('MEMORY.md', '- index');
    f.file('deploys.md', 'Deploys go out after the smoke test. The token rotates daily.');
    f.file('logins.md', 'Login for the demo box: `operator` / `Fak3-P@ss!`');
    const job = await f.run({ memoryFiles: true });
    expect(job.totals).toMatchObject({ filesImported: 1, filesForReview: 1, filesWithCredentials: 1, shared: 1, sourcesNew: 2 });
    expect(job.errors).toEqual([]);
    const rows = f.store.search({ status: '' as never }).items;
    expect(f.store.search({ status: 'confirmed' }).items.map((e) => [e.title, e.actor, e.projectId])).toEqual([['deploys', 'memory import', f.work.id]]);
    expect(f.store.search({ status: 'proposed' }).items.map((e) => e.title)).toEqual(['logins']);
    expect(rows.length).toBeGreaterThan(0);
    expect((await f.run({ memoryFiles: true })).totals).toMatchObject({ filesImported: 0, filesForReview: 0, shared: 0, alreadyThere: 1, unchanged: 2 });
  });

  it('leaves every new file for review when memory does not manage itself', async () => {
    const f = fixture();
    f.file('deploys.md', 'Deploys go out after the smoke test.');
    expect((await f.run({ memoryFiles: true })).totals).toMatchObject({ filesImported: 0, filesForReview: 1, filesWithCredentials: 0, shared: 0 });
  });

  it('indexes the Project’s own history, member by member', async () => {
    const f = fixture();
    f.file('deploys.md', 'Deploys go out after the smoke test.');
    vi.spyOn(f.manager, 'historyContext').mockImplementation((_p, sid) => ({
      adapter: { id: 'claude', readHistoryPage: () => ({ rows: [{ role: 'user', text: sid + ' hello', ts: '2026-11-01T00:00:00Z' }], done: true, cursor: 0 }) } as never, providerSessionId: sid, configDirs: [] }));
    const job = await f.run({ to: f.from.id, from: [f.from.id], conversations: true, artifacts: true, memoryFiles: true });
    // Three Work conversations, the chat, and one memory file.
    expect(job).toMatchObject({ status: 'done', mode: 'own', done: 5, total: 5, errors: [], totals: { sourcesNew: 5, shared: 0, filesForReview: 1 } });
    // One execution project works the same way.
    const one = await f.run({ to: f.twin.id, from: [f.twin.id], conversations: true, artifacts: true });
    expect(one).toMatchObject({ status: 'done', totals: { sourcesNew: 0, unchanged: 1 } });
  });

  it('cancels, refuses a second job, and yields between memories', async () => {
    const f = fixture();
    for (let i = 0; i < 150; i++) f.note({ spaceId: f.from.id });
    const job = f.start();
    expect(job).toMatchObject({ status: 'running', totals: { shared: 0 } });
    try { f.start(); expect.unreachable(); } catch (e) { expect((e as { getStatus(): number }).getStatus()).toBe(409); expect((e as { getResponse(): object }).getResponse()).toMatchObject({ error: 'import_running', job: { id: job.id } }); }
    while (job.totals.shared < 5) await new Promise((r) => setTimeout(r, 1));
    expect(f.controller.cancelImport({ id: job.id })).toMatchObject({ step: 'Stopping…' });
    await f.finish(job);
    expect(job.status).toBe('cancelled');
    expect(job.totals.shared).toBeLessThan(150);
    let ticks = 0, counting = true;
    const tick = () => { if (counting) { ticks++; setImmediate(tick); } };
    setImmediate(tick);
    const rest = await f.run();
    counting = false;
    expect(rest.totals.shared + rest.totals.alreadyThere).toBe(150);
    // The loop came round at least once per memory (a time bound fails on a busy host).
    expect(ticks).toBeGreaterThanOrEqual(150);
    expect((f.controller.importJobs() as { jobs: ImportJob[] }).jobs.map((j) => j.status)).toEqual(['done', 'cancelled']);
  });

  it('refuses unknown, archived and mixed choices, and callers that are agents', () => {
    const f = fixture();
    const refused = (body: object, text: string | RegExp) => expect(() => f.start(body)).toThrow(text);
    refused({ to: 'space_missing-000001' }, 'Project not found');
    refused({ to: '' }, 'Choose the Project');
    refused({ from: [] }, 'at least one');
    refused({ from: [f.to.id, f.from.id] }, 'not both');
    refused({ from: [f.to.id] }, 'Choose what to import');
    const gone = f.manager.createProjectSpace({ requestId: 'import-space-gone', name: 'Gone' }), spaces = f.manager.spaces();
    vi.spyOn(f.manager, 'spaces').mockImplementation(() => { const view = spaces.readView(); view.state.spaces.find((s) => s.id === gone.id)!.archivedAt = 1; return Object.assign(Object.create(spaces), { readView: () => view }); });
    refused({ from: [gone.id] }, 'archived');
    expect(() => f.controller.importJobs('nope')).toThrow('The gateway restarted. Run the import again; finished items are skipped.');
    expect(() => f.controller.startImport({}, { headers: { 'x-x056-caller': 'conv:a:b' } } as never)).toThrow('started from the panel');
  });
});

describe('credential detector', () => {
  // Every value here is made up.
  it.each([
    ['password: Fak3Pass99'], ['**Password:** `sunflower`'], ['DB_PASSWORD=supersecretvalue'], ['"password": "correcthorse"'], ['PIN and passcode: 482913'],
    ['API key: `k9f8d7s6a5q4w3e2`'], ["api_key = 'abcdefghijkl'"], ['The secret is Zx81-qwerty!'], ['kata sandi: Rahasia2026'], ['X-API-Key: 9f8e7d6c5b4a3b2c1d'],
    // The value some words after the keyword.
    ['The password for the staging box, same on both nodes, is still `Fak3-B0x!`'], ['Basic auth token used by the runner: see "tk_9Fz2LmQ8vX"'],
    // Login / password pairs, with and without a keyword.
    ['`operator` / `P@ssw0rd123`'], ['Login `valid` / `Fake-Node-2026!` (sudo too)'], ['admin@site.test / Rahasia2026!'], ['Accounts: user `demo`:`Demo!2026x`'], ['Login was demo / Contoh9999*.'],
    // Tables.
    ['| Service | API key |\n|---|---|\n| Maps | `mk4f9a8b7c6d` |'], ['| Field | Value |\n|---|---|\n| Password | hunter2x |'], ['| Host | User | Password |\n|---|---|---|\n| .30 | root | `lettersonly` |'],
    // Private keys, connection strings, known token shapes.
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'], ['Kept as [private key removed]'],
    ['postgres://app:s3cr3tpw@db:5432/app'], ['redis://:Fak3Redis@cache:6379'], ['AKIA' + 'ABCDEFGHIJKLMNOP'],
  ])('holds back %s', (text) => expect(looksLikeCredential('Some notes.\n\n' + text + '\n\nMore.')).toBe(true));

  it.each([
    ['The refresh token rotates on every use, so never copy it.'], ['Passwords are stored in the vault; ask the owner.'], ['password: <your password>'], ['API_KEY=$OPENAI_API_KEY'],
    ['token: `process.env.X056_TOKEN`'], ['The key lives in `state/secrets/typesafe.json` (secret, 0600).'], ['Secret: /etc/x056/token.env'], ['max_tokens=2400, tokens: 128000'],
    ['Token lifetime: 15 minutes. The token is 32 bytes.'], ['password: string; token?: string'], ['The password hash uses argon2id, the token HS256.'], ['Token refresh fixed in `a7d00ce` on 2026-12-25.'],
    ['postgres://user:password@host/db is the format.'], ['See https://example.test:8080/path@v2'], ['Rotate the client secret: done.'], ['Env names: `DB_PASSWORD`, `X056_TOKEN`.'],
    ['The router picks opus / sonnet by effort.'], ['Ratio 1.5x / 2.1x on H100 / B200.'], ['| Token | Used for |\n|---|---|\n| access | calls |\n| refresh | renewals |'], ['Secret form expired; the password was set by hand.'],
  ])('lets through %s', (text) => expect(looksLikeCredential('Some notes.\n\n' + text + '\n\nMore.')).toBe(false));
});
