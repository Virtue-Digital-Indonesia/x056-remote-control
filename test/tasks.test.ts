import 'reflect-metadata';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { SessionManager } from '../server/manager.js';
import { closeAllGatewayDbs, gatewayDb } from '../server/gateway-db.js';
import { TasksController } from '../server/tasks.controller.js';
import { mcpViaHeaders } from '../server/mcp-via.js';
import { ConversationJournal } from '../server/conversation-journal.js';
import { botRowKind } from '../server/bot-view.js';
import { stripMemoryContext, withMemoryContext } from '../src/memory-context.js';
import {
  OPEN_TASKS_HEADER, TASKS_CROSS_CHAT_ADD, TASKS_DONE_NEEDS_EVIDENCE, TASK_BLOCK_CHARS, TASK_LIMIT_ACTIVE, TaskError,
  addTask, listTasks, openTasksBlock, removeTask, taskHistory, updateTask, type TaskActor,
} from '../server/tasks.js';

const owner: TaskActor = { kind: 'owner', label: 'you' };
const agent: TaskActor = { kind: 'agent', label: 'the agent' };

function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-tasks-'));
  const stateDir = join(dir, 'state'), work = join(dir, 'work');
  mkdirSync(stateDir, { recursive: true }); mkdirSync(work, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(dir, 'cfg') }]);
  writeFileSync(join(stateDir, 'projects.json'), JSON.stringify({ current: 'p1', projects: [{
    id: 'p1', name: 'Work', cwd: work, provider: 'claude', conversations: [{ sessionId: 'x', title: 'Asker' }, { sessionId: 'y', title: 'Helper' }], lastSessionId: 'x',
  }] }));
  const manager = new SessionManager({ stateDir, workspaceRoot: dir, chatEnabled: true });
  const events: { kind: string; data: Record<string, any> }[] = [];
  manager.subscribe((e) => events.push({ kind: e.kind, data: e.data as Record<string, any> }));
  const api = new TasksController(manager, stateDir);
  return { dir, stateDir, manager, events, api };
}
type F = ReturnType<typeof fixture>;
afterEach(() => { closeAllGatewayDbs(); });

const T = { projectId: 'p1', sessionId: 'x' };
const own = { callerProjectId: 'p1', callerSessionId: 'x' };
const other = { callerProjectId: 'p1', callerSessionId: 'y' };
const delegate = { delegate: { of: 'p1/x', id: 'worker-2' }, from: 'x' };
function http(fn: () => unknown): { status: number; body: any } {
  try { fn(); } catch (err) {
    const e = err as { getStatus?: () => number; getResponse?: () => unknown };
    if (e.getStatus) return { status: e.getStatus(), body: e.getResponse!() };
    throw err;
  }
  throw new Error('expected the route to throw');
}
const add = (f: F, extra: Record<string, unknown> = {}) => (f.api.add({ ...T, title: 'Fix tax rounding', ...extra } as never) as { task: any }).task;
const kinds = (f: F, k: string) => f.events.filter((e) => e.kind === k);

describe('store', () => {
  it('migration 10 creates both tables and is idempotent', () => {
    const { stateDir } = fixture();
    const db = gatewayDb(stateDir);
    for (const t of ['conversation_tasks', 'conversation_task_events']) expect(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get(t)).toBeTruthy();
    expect(() => db.exec('CREATE TABLE IF NOT EXISTS conversation_tasks(id TEXT PRIMARY KEY)')).not.toThrow();
  });

  it('adds with an 8-hex id, defaults, ordering by position and the exact object shape', () => {
    const { stateDir } = fixture();
    const a = addTask(stateDir, 'p', 's', { title: ' First  task ' }, owner).task;
    const b = addTask(stateDir, 'p', 's', { title: 'Second', details: 'd', assignee: 'worker · Sonnet' }, agent).task;
    expect(a.id).toMatch(/^[0-9a-f]{8}$/);
    expect(a).toEqual({ id: a.id, title: 'First task', details: null, status: 'open', assignee: null, blockedReason: null, needsOwner: false, evidence: null,
      addedBy: { kind: 'owner', label: 'you' }, position: 1, createdAt: a.createdAt, updatedAt: a.updatedAt, startedAt: null, doneAt: null, revision: 1 });
    expect(b.position).toBe(2);
    expect(b.addedBy).toEqual({ kind: 'agent', label: 'the agent' });
    expect(listTasks(stateDir, 'p', 's').tasks.map((t) => t.title)).toEqual(['First task', 'Second']);
    // Another conversation's list is separate.
    expect(listTasks(stateDir, 'p', 'other').tasks).toEqual([]);
  });

  it('orders in_progress, blocked, open, then done/dropped newest first; counts; updatedAt', () => {
    const { stateDir } = fixture();
    let n = 1_000;
    const now = () => (n += 1000);
    const mk = (title: string) => addTask(stateDir, 'p', 's', { title }, owner, now).task;
    const o1 = mk('open1'), o2 = mk('open2'), ip = mk('ip'), bl = mk('bl'), d1 = mk('d1'), d2 = mk('d2'), dr = mk('dr');
    updateTask(stateDir, 'p', 's', { id: ip.id, status: 'in_progress' }, owner, now);
    updateTask(stateDir, 'p', 's', { id: bl.id, status: 'blocked', blockedReason: 'waiting' }, owner, now);
    updateTask(stateDir, 'p', 's', { id: d1.id, status: 'done' }, owner, now);
    updateTask(stateDir, 'p', 's', { id: d2.id, status: 'done' }, owner, now);
    updateTask(stateDir, 'p', 's', { id: dr.id, status: 'dropped' }, owner, now);
    updateTask(stateDir, 'p', 's', { id: o2.id, position: 0 }, owner, now);
    const r = listTasks(stateDir, 'p', 's');
    expect(r.tasks.map((t) => t.title)).toEqual(['ip', 'bl', 'open2', 'open1', 'dr', 'd2', 'd1']);
    expect(r.counts).toEqual({ open: 2, in_progress: 1, blocked: 1, done: 2, dropped: 1 });
    expect(r.updatedAt).toBeTruthy();
    expect(o1.status).toBe('open');
  });

  it('validates: title required, one line, 200 chars; details 2000; assignee 80; add status; unknown id', () => {
    const { stateDir } = fixture();
    const bad = (fn: () => unknown, code = 'invalid') => { try { fn(); } catch (e) { expect((e as TaskError).code).toBe(code); return; } throw new Error('did not throw'); };
    bad(() => addTask(stateDir, 'p', 's', {}, owner));
    bad(() => addTask(stateDir, 'p', 's', { title: '   ' }, owner));
    bad(() => addTask(stateDir, 'p', 's', { title: 'x'.repeat(201) }, owner));
    bad(() => addTask(stateDir, 'p', 's', { title: 'ok', details: 'x'.repeat(2001) }, owner));
    bad(() => addTask(stateDir, 'p', 's', { title: 'ok', assignee: 'x'.repeat(81) }, owner));
    bad(() => addTask(stateDir, 'p', 's', { title: 'ok', status: 'done' }, owner));
    bad(() => addTask(stateDir, 'p', 's', { title: 'ok', status: 'nope' }, owner));
    expect(addTask(stateDir, 'p', 's', { title: 'a\nb\tc' }, owner).task.title).toBe('a b c');
    bad(() => updateTask(stateDir, 'p', 's', { id: 'deadbeef', status: 'done' }, owner), 'task_not_found');
    const t = addTask(stateDir, 'p', 's', { title: 'ok' }, owner).task;
    bad(() => updateTask(stateDir, 'p', 's', { id: t.id, evidence: 'x'.repeat(501) }, owner));
    bad(() => updateTask(stateDir, 'p', 's', { id: t.id, blockedReason: 'x'.repeat(301), status: 'blocked' }, owner));
    bad(() => updateTask(stateDir, 'p', 's', { id: t.id, needsOwner: true }, owner));
    bad(() => updateTask(stateDir, 'p', 's', { id: t.id, status: 'blocked', needsOwner: true }, owner));
  });

  it('limits 50 not done/dropped; done and dropped do not count; only the newest 200 finished are shown', () => {
    const { stateDir } = fixture();
    const ids: string[] = [];
    for (let i = 0; i < TASK_LIMIT_ACTIVE; i++) ids.push(addTask(stateDir, 'p', 's', { title: `t${i}` }, owner).task.id);
    try { addTask(stateDir, 'p', 's', { title: 'one more' }, owner); throw new Error('no'); } catch (e) { expect((e as TaskError).code).toBe('task_limit'); }
    updateTask(stateDir, 'p', 's', { id: ids[0], status: 'done' }, owner);
    expect(() => addTask(stateDir, 'p', 's', { title: 'fits now' }, owner)).not.toThrow();
    const db = gatewayDb(stateDir);
    const ins = db.prepare("INSERT INTO conversation_tasks(id, project_id, session_id, title, status, position, created_at, updated_at, done_at) VALUES(?,?,?,?,?,?,?,?,?)");
    for (let i = 0; i < 250; i++) ins.run(`f${String(i).padStart(7, '0')}`, 'p', 'big', `f${i}`, 'done', i, new Date(1e12 + i * 1000).toISOString(), new Date(1e12 + i * 1000).toISOString(), new Date(1e12 + i * 1000).toISOString());
    const r = listTasks(stateDir, 'p', 'big');
    expect(r.tasks).toHaveLength(200);
    expect(r.tasks[0].title).toBe('f249');
    expect(r.counts.done).toBe(250);
  });

  it('revision mismatch is task_stale with the current task; a match bumps the revision', () => {
    const { stateDir } = fixture();
    const t = addTask(stateDir, 'p', 's', { title: 'x' }, owner).task;
    const u = updateTask(stateDir, 'p', 's', { id: t.id, revision: 1, title: 'y' }, owner).task;
    expect(u.revision).toBe(2);
    try { updateTask(stateDir, 'p', 's', { id: t.id, revision: 1, title: 'z' }, owner); throw new Error('no'); } catch (e) {
      expect((e as TaskError).code).toBe('task_stale');
      expect((e as TaskError).status).toBe(409);
      expect((e as TaskError).task!.title).toBe('y');
    }
    // No change = no revision.
    expect(updateTask(stateDir, 'p', 's', { id: t.id, title: 'y' }, owner).task.revision).toBe(2);
  });

  it('timestamps: startedAt once, doneAt on done, cleared on reopen; blocked clears when left', () => {
    const { stateDir } = fixture();
    let n = 1_700_000_000_000;
    const now = () => (n += 60_000);
    const t = addTask(stateDir, 'p', 's', { title: 'x' }, owner, now).task;
    const s1 = updateTask(stateDir, 'p', 's', { id: t.id, status: 'in_progress' }, owner, now);
    expect(s1.action).toBe('started');
    const started = s1.task.startedAt;
    expect(started).toBeTruthy();
    const b = updateTask(stateDir, 'p', 's', { id: t.id, status: 'blocked', blockedReason: 'key', needsOwner: true }, owner, now);
    expect(b.task).toMatchObject({ blockedReason: 'key', needsOwner: true });
    const back = updateTask(stateDir, 'p', 's', { id: t.id, status: 'in_progress' }, owner, now).task;
    expect(back).toMatchObject({ blockedReason: null, needsOwner: false, startedAt: started });
    const d = updateTask(stateDir, 'p', 's', { id: t.id, status: 'done' }, owner, now).task;
    expect(d.doneAt).toBeTruthy();
    const re = updateTask(stateDir, 'p', 's', { id: t.id, status: 'open' }, owner, now);
    expect(re.action).toBe('reopened');
    expect(re.task.doneAt).toBeNull();
    expect(re.task.startedAt).toBe(started);
    expect(updateTask(stateDir, 'p', 's', { id: t.id, status: 'in_progress' }, owner, now).task.startedAt).toBe(started);
  });

  it('done is free for everyone; evidence stays an optional field', () => {
    const { stateDir } = fixture();
    const a = addTask(stateDir, 'p', 's', { title: 'a' }, agent).task;
    expect(updateTask(stateDir, 'p', 's', { id: a.id, status: 'done' }, agent).task).toMatchObject({ status: 'done', evidence: null });
    const b = addTask(stateDir, 'p', 's', { title: 'b' }, agent).task;
    expect(updateTask(stateDir, 'p', 's', { id: b.id, status: 'done', evidence: 'tests pass: 48 passed' }, { kind: 'delegate', label: 'delegate d' }).task).toMatchObject({ status: 'done', evidence: 'tests pass: 48 passed' });
    const c = addTask(stateDir, 'p', 's', { title: 'c' }, agent).task;
    expect(updateTask(stateDir, 'p', 's', { id: c.id, status: 'done' }, owner).task.status).toBe('done');
  });

  it('remove deletes the row, keeps the history; events record every change', () => {
    const { stateDir } = fixture();
    const t = addTask(stateDir, 'p', 's', { title: 'x' }, owner).task;
    updateTask(stateDir, 'p', 's', { id: t.id, status: 'in_progress' }, owner);
    removeTask(stateDir, 'p', 's', t.id, agent, 'added by mistake');
    expect(listTasks(stateDir, 'p', 's').tasks).toEqual([]);
    const h = taskHistory(stateDir, 'p', 's');
    expect(h.map((e) => e.action).reverse()).toEqual(['added', 'started', 'removed']);
    expect(h[0]).toMatchObject({ actor: 'the agent', taskId: t.id });
    expect(h[0].detail).toMatchObject({ reason: 'added by mistake' });
  });
});

describe('routes and writers', () => {
  it('operator (no marker) writes anything; an own agent, signed or not, writes its own list', () => {
    const f = fixture();
    const t = add(f);
    expect(t.addedBy).toEqual({ kind: 'owner', label: 'you' });
    const a = (f.api.add({ ...T, ...own, title: 'agent task' } as never) as any).task;
    expect(a.addedBy).toEqual({ kind: 'agent', label: 'the agent' });
    const u = (f.api.update({ ...T, ...own, id: a.id, status: 'in_progress', assignee: 'worker · Sonnet' } as never) as any).task;
    expect(u).toMatchObject({ status: 'in_progress', assignee: 'worker · Sonnet' });
    expect(f.api.remove({ ...T, ...own, id: a.id } as never)).toEqual({ ok: true });
    const list = f.api.list(T) as any;
    expect(list.tasks).toHaveLength(1);
    expect(list.counts.open).toBe(1);
  });

  it('a delegate writes its orchestrator list as delegate <id>; on another conversation it is read only', () => {
    const f = fixture();
    const t = (f.api.add({ ...T, ...delegate, title: 'from the delegate' } as never) as any).task;
    expect(t.addedBy).toEqual({ kind: 'delegate', label: 'delegate worker-2' });
    expect(http(() => f.api.add({ projectId: 'p1', sessionId: 'y', ...delegate, title: 'no' } as never))).toMatchObject({ status: 403, body: { error: 'tasks_read_only' } });
    expect(http(() => f.api.update({ ...T, delegate: { of: 'p1', id: 'd' }, id: t.id, title: 'z' } as never)).status).toBe(400);
  });

  it('another conversation may ADD (kind conversation, label = its title) but not update or remove; reading works', () => {
    const f = fixture();
    const t = add(f);
    const added = (f.api.add({ ...T, ...other, title: 'from Helper' } as never) as any).task;
    expect(added.addedBy).toEqual({ kind: 'conversation', label: 'Helper' });
    expect(http(() => f.api.update({ ...T, ...other, id: added.id, title: 'x' } as never)).body.error).toBe('tasks_read_only');
    expect(http(() => f.api.update({ ...T, ...other, id: t.id, title: 'x' } as never)).status).toBe(403);
    expect(http(() => f.api.remove({ ...T, ...other, id: t.id } as never)).status).toBe(403);
    expect((f.api.list(T) as any).tasks).toHaveLength(2);
  });

  it('the Bot adds as kind bot', () => {
    const f = fixture();
    (f.manager as any).listProjects = () => ({ projects: [{ id: 'p1' }, { id: 'botp', bot: true }] });
    const added = (f.api.add({ ...T, callerProjectId: 'botp', callerSessionId: 'bs', title: 'from the bot' } as never) as any).task;
    expect(added.addedBy.kind).toBe('bot');
  });

  it('the external /mcp endpoint is read only', () => {
    const f = fixture();
    const t = add(f);
    const req = { headers: Object.fromEntries(Object.entries(mcpViaHeaders({ kind: 'token' }))) } as never;
    expect(http(() => f.api.add({ ...T, title: 'x' } as never, req))).toMatchObject({ status: 403, body: { error: 'tasks_read_only' } });
    expect(http(() => f.api.update({ ...T, id: t.id, title: 'x' } as never, req)).status).toBe(403);
    // A request that merely claims the header without the secret is just the operator, as any panel call.
    const fake = { headers: { 'x-x056-mcp-via': 'token', 'x-x056-mcp-secret': 'wrong' } } as never;
    expect(() => f.api.add({ ...T, title: 'plain' } as never, fake)).not.toThrow();
  });

  it('error shapes: 400 invalid, 404 task_not_found, 409 task_stale with the task, done without evidence is fine', () => {
    const f = fixture();
    const t = add(f);
    expect(http(() => f.api.add({ ...T, title: '' } as never))).toMatchObject({ status: 400, body: { error: 'invalid' } });
    expect(http(() => f.api.add({ projectId: 'nope', sessionId: 'x', title: 'a' } as never)).status).toBe(400);
    expect(http(() => f.api.update({ ...T, id: 'ffffffff', title: 'a' } as never)).status).toBe(404);
    f.api.update({ ...T, id: t.id, title: 'v2' } as never);
    const stale = http(() => f.api.update({ ...T, id: t.id, revision: 1, title: 'v3' } as never));
    expect(stale).toMatchObject({ status: 409, body: { error: 'task_stale', task: { title: 'v2', revision: 2 } } });
    expect((f.api.update({ ...T, ...own, id: t.id, status: 'done' } as never) as any).task.status).toBe('done');
  });

  it('every change emits a transient tasks_changed (never a push notice) with counts', () => {
    const f = fixture();
    const t = add(f);
    f.api.update({ ...T, id: t.id, status: 'in_progress' } as never);
    f.api.remove({ ...T, id: t.id } as never);
    const ev = kinds(f, 'tasks_changed');
    expect(ev.map((e) => e.data.action)).toEqual(['added', 'started', 'removed']);
    expect(ev[1].data).toMatchObject({ projectId: 'p1', sessionId: 'x', task: { id: t.id, status: 'in_progress' }, counts: { in_progress: 1 } });
    expect(ev.every((e) => e.data.notice === undefined)).toBe(true);
    // Transient: not in the replay buffer.
    expect((f.manager as any).buffer.some((e: any) => e.kind === 'tasks_changed')).toBe(false);
  });
});

describe('chat lines', () => {
  it('started, done and blocked each journal ONE quiet notice row with task:<id>:<action>:<ms>; other changes none', () => {
    const f = fixture();
    const t = (f.api.add({ ...T, title: 'Rebuild the address form' } as never) as any).task;
    f.api.update({ ...T, id: t.id, title: 'Rebuild the address form', assignee: 'worker · Sonnet' } as never);
    f.api.update({ ...T, id: t.id, status: 'in_progress' } as never);
    f.api.update({ ...T, id: t.id, status: 'blocked', blockedReason: 'key only in dashboard', needsOwner: true } as never);
    f.api.update({ ...T, id: t.id, status: 'in_progress', evidence: 'x' } as never);
    f.api.update({ ...T, id: t.id, status: 'done', evidence: 'tests pass' } as never);
    const rows = (new ConversationJournal(f.stateDir) as any).turnSource('p1', 'x').rows.filter((r: any) => r.messageId?.startsWith('task:'));
    expect(rows.map((r: any) => r.text)).toEqual([
      'Task started: Rebuild the address form · worker · Sonnet',
      'Task blocked: Rebuild the address form · needs you',
      'Task started: Rebuild the address form · worker · Sonnet',
      'Task done: Rebuild the address form · tests pass',
    ]);
    expect(rows.every((r: any) => r.role === 'notice' && new RegExp(`^task:${t.id}:(started|blocked|done):\\d+$`).test(r.messageId))).toBe(true);
    // Quiet: no push, bell, unread (no notice rides on the event).
    expect(kinds(f, 'task_notice').every((e) => e.data.notice === undefined)).toBe(true);
    expect(rows.map((r: any) => botRowKind({ ...r }))).toEqual(['keep', 'keep', 'keep', 'keep']);
  });

  it('is a keep row in the owner view and the bot view fixtures', () => {
    for (const file of ['owner-view-table.json', 'bot-view-table.json']) {
      const raw = readFileSync(join(__dirname, 'fixtures', file), 'utf8');
      expect(raw).toContain('"messageId": "task:');
    }
  });
});

describe('needs-you flag', () => {
  it('blocked + needsOwner raises exactly one attention flag, once per transition', () => {
    const f = fixture();
    const t = add(f, { title: 'Switch sandbox key' });
    const blockBody = { ...T, id: t.id, status: 'blocked', blockedReason: 'key only in the provider dashboard', needsOwner: true };
    f.api.update(blockBody as never);
    const flags = () => f.manager.listPendingQuestions().find((q) => q.sessionId === 'x') as any;
    const items = () => (flags().questions ?? [flags()]);
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ kind: 'attention', action: 'unblock', question: 'Task blocked: Switch sandbox key: key only in the provider dashboard' });
    expect(kinds(f, 'question')).toHaveLength(1);
    // Same state again, or an unrelated edit while blocked: no second flag.
    f.api.update({ ...blockBody, details: 'more' } as never);
    f.api.update({ ...T, id: t.id, title: 'Switch sandbox key' } as never);
    expect(items()).toHaveLength(1);
    expect(kinds(f, 'question')).toHaveLength(1);
  });

  it('blocked without needsOwner raises none', () => {
    const f = fixture();
    const t = add(f);
    f.api.update({ ...T, id: t.id, status: 'blocked', blockedReason: 'waiting for CI' } as never);
    expect(f.manager.listPendingQuestions().find((q) => q.sessionId === 'x')).toBeUndefined();
  });
});

describe('the [Open tasks] turn block', () => {
  it('has the contract format: header, tagged lines with ids, a done footer', () => {
    const { stateDir } = fixture();
    const a = addTask(stateDir, 'p', 's', { title: 'Rebuild the address form', assignee: 'worker · Sonnet' }, owner).task;
    updateTask(stateDir, 'p', 's', { id: a.id, status: 'in_progress' }, owner);
    const b = addTask(stateDir, 'p', 's', { title: 'Switch payment provider sandbox key' }, owner).task;
    updateTask(stateDir, 'p', 's', { id: b.id, status: 'blocked', blockedReason: 'key only in the provider dashboard', needsOwner: true }, owner);
    const c = addTask(stateDir, 'p', 's', { title: 'Add Safari test for card entry' }, owner).task;
    for (const t of ['d1', 'd2']) { const d = addTask(stateDir, 'p', 's', { title: t }, owner).task; updateTask(stateDir, 'p', 's', { id: d.id, status: 'done' }, owner); }
    expect(openTasksBlock(stateDir, 'p', 's')).toBe([
      "[Open tasks] This conversation's task list (task_list / task_update):",
      `- [in progress] Rebuild the address form · worker · Sonnet · id ${a.id}`,
      `- [blocked: needs you] Switch payment provider sandbox key: key only in the provider dashboard · id ${b.id}`,
      `- [open] Add Safari test for card entry · id ${c.id}`,
      '2 done.',
    ].join('\n'));
    expect(OPEN_TASKS_HEADER).toContain('[Open tasks]');
  });

  it('is empty without live tasks (done and dropped only, or nothing)', () => {
    const { stateDir } = fixture();
    expect(openTasksBlock(stateDir, 'p', 's')).toBe('');
    const a = addTask(stateDir, 'p', 's', { title: 'a' }, owner).task;
    updateTask(stateDir, 'p', 's', { id: a.id, status: 'done' }, owner);
    expect(openTasksBlock(stateDir, 'p', 's')).toBe('');
  });

  it('caps at 20 items and 1500 characters with a "(N more: call task_list)" line', () => {
    const { stateDir } = fixture();
    for (let i = 0; i < 30; i++) addTask(stateDir, 'p', 's', { title: `short ${i}` }, owner);
    let b = openTasksBlock(stateDir, 'p', 's');
    expect(b.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(20);
    expect(b).toContain('(10 more: call task_list)');
    for (let i = 0; i < 20; i++) addTask(stateDir, 'p', 'long', { title: 'L'.repeat(190) + i }, owner);
    b = openTasksBlock(stateDir, 'p', 'long');
    expect(b.length).toBeLessThanOrEqual(TASK_BLOCK_CHARS);
    expect(b).toMatch(/\(\d+ more: call task_list\)/);
  });

  it('is in the turn prompt even with memory off, and stripMemoryContext removes it', () => {
    const f = fixture();
    add(f, { title: 'Write the migration' });
    const block = f.manager.openTasks('p1', 'x');
    expect(block).toContain('Write the migration');
    // Memory on: after pinned state, before the notes.
    const withNotes = f.manager.withPinnedState('p1', 'x', 'MEMORY NOTES');
    expect(withNotes.indexOf('[Open tasks]')).toBeLessThan(withNotes.indexOf('MEMORY NOTES'));
    // Memory off / empty: the wrapper carries only this section.
    const wrapped = withMemoryContext('do the thing', f.manager.withPinnedState('p1', 'x', ''));
    expect(wrapped.startsWith('[Shared memory reference]\n[Open tasks]')).toBe(true);
    expect(stripMemoryContext(wrapped)).toBe('do the thing');
    expect(stripMemoryContext(withMemoryContext('hi', withNotes))).toBe('hi');
    // No tasks: nothing is added.
    expect(f.manager.openTasks('p1', 'y')).toBe('');
  });

  it('the agent tree payload carries tasks.counts', () => {
    const f = fixture();
    add(f);
    expect((f.manager.agentTree('p1', 'x') as any).tasks).toEqual({ counts: { open: 1, in_progress: 0, blocked: 0, done: 0, dropped: 0 } });
  });

  it('the base system note tells the model to keep the task list', async () => {
    const src = readFileSync(join(__dirname, '..', 'server', 'manager.ts'), 'utf8');
    expect(src).toContain('(5c) TASK LIST');
    expect(src).toContain('mark it done when it is done, with a short evidence note');
    expect(src).not.toMatch(/done only with evidence/);
    expect(existsSync(join(__dirname, '..', 'server', 'tasks.ts'))).toBe(true);
  });
});
