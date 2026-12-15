import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { readMessageSender } from '../src/message-sender.js';
import type { RunSessionOptions, SessionResult } from '../src/failover.js';
import { BACKGROUND_RECAP_PROMPT, SessionManager, TASK_LIST_RECAP_LINE, autopilotRecapPrompt, type GatewayEvent } from '../server/manager.js';
import { closeAllGatewayDbs } from '../server/gateway-db.js';
import { addTask, listTasks, updateTask } from '../server/tasks.js';

const managers: SessionManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.onModuleDestroy(); closeAllGatewayDbs(); vi.restoreAllMocks(); });
const done = (resultText = 'working'): SessionResult => ({ status: 'completed', finalAccount: 'a', failovers: 0, resultText });
async function until(check: () => boolean) {
  for (let i = 0; i < 800 && !check(); i++) await new Promise(r => setTimeout(r, 10));
  expect(check()).toBe(true);
}
const owner = { kind: 'owner' as const, label: 'you' };
function fixture(turn: (o: RunSessionOptions, n: number, f: { pid: string; sid: string; stateDir: string }) => Promise<SessionResult> | SessionResult) {
  const dir = mkdtempSync(join(tmpdir(), 'x056-tasks-ap-')), stateDir = join(dir, 'state'), configDir = join(dir, 'a');
  mkdirSync(stateDir); mkdirSync(configDir);
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir }]);
  const calls: RunSessionOptions[] = [];
  const ctx = { pid: '', sid: '', stateDir };
  const runSessionFn = (async (o: RunSessionOptions) => { calls.push(o); return turn(o, calls.length, ctx); }) as typeof import('../src/failover.js').runSession;
  const mgr = new SessionManager({ stateDir, workspaceRoot: dir, runSessionFn, autopilotIntervalMs: 100, projectSpacesEnabled: false }); managers.push(mgr);
  const p = mgr.createProject('P', dir), events: GatewayEvent[] = []; mgr.subscribe(e => events.push(e));
  ctx.pid = p.id;
  return { mgr, p, stateDir, calls, events, ctx };
}
const ended = (events: GatewayEvent[]) => events.filter(e => e.kind === 'autopilot' && e.data.active === false).at(-1)?.data;

describe('autopilot until the task list is done', () => {
  it('refuses to arm on a list with nothing open or in progress', () => {
    const f = fixture(() => done());
    const sid = 'conv';
    expect(() => f.mgr.setAutopilot(f.p.id, sid, { count: 5, untilTasksDone: true })).toThrow('The task list has nothing open: add tasks first');
    const t = addTask(f.stateDir, f.p.id, sid, { title: 'only blocked' }, owner).task;
    updateTask(f.stateDir, f.p.id, sid, { id: t.id, status: 'blocked', blockedReason: 'x' }, owner);
    expect(() => f.mgr.setAutopilot(f.p.id, sid, { count: 5, untilTasksDone: true })).toThrow('nothing open');
    expect(f.mgr.autopilotStatus()[sid]).toBeUndefined();
  });

  it('continues while tasks are open, names how many, then ends as done: "task list done"', async () => {
    const f = fixture((_o, n, c) => {
      if (n === 2) for (const t of listTasks(c.stateDir, c.pid, c.sid).tasks) updateTask(c.stateDir, c.pid, c.sid, { id: t.id, status: 'done' }, owner);
      return done();
    });
    const sid = f.mgr.start('begin', undefined, undefined, f.p.id);
    f.ctx.sid = sid;
    addTask(f.stateDir, f.p.id, sid, { title: 'one' }, owner); addTask(f.stateDir, f.p.id, sid, { title: 'two' }, owner);
    f.mgr.setAutopilot(f.p.id, sid, { count: 10, untilTasksDone: true });
    expect(f.mgr.autopilotStatus()[sid]).toMatchObject({ untilTasksDone: true, count: 10 });
    expect(f.events.filter(e => e.kind === 'autopilot' && e.data.active).at(-1)?.data).toMatchObject({ untilTasksDone: true });
    expect(f.mgr.autopilotLast(f.p.id, sid)).toMatchObject({ untilTasksDone: true });
    await until(() => ended(f.events)?.reason === 'done');
    expect(f.calls).toHaveLength(2);
    expect(readMessageSender(f.calls[1].prompt).text).toContain('2 tasks are still open or in progress');
    expect(ended(f.events)).toMatchObject({ reason: 'done', detail: 'task list done', untilTasksDone: true });
    expect(f.mgr.autopilotStatus()[sid]).toBeUndefined();
  });

  it('ends as done with "only blocked tasks left" when only blocked tasks remain', async () => {
    const f = fixture((_o, n, c) => {
      if (n === 2) for (const t of listTasks(c.stateDir, c.pid, c.sid).tasks) updateTask(c.stateDir, c.pid, c.sid, { id: t.id, status: 'blocked', blockedReason: 'needs a key' }, owner);
      return done();
    });
    const sid = f.mgr.start('begin', undefined, undefined, f.p.id);
    f.ctx.sid = sid;
    addTask(f.stateDir, f.p.id, sid, { title: 'one' }, owner);
    f.mgr.setAutopilot(f.p.id, sid, { count: 10, untilTasksDone: true });
    await until(() => ended(f.events)?.reason === 'done');
    expect(ended(f.events)).toMatchObject({ reason: 'done', detail: 'only blocked tasks left' });
  });

  it('the step budget still caps it, and the stop phrase still ends it', async () => {
    const f = fixture(() => done());
    const sid = f.mgr.start('begin', undefined, undefined, f.p.id);
    f.ctx.sid = sid;
    addTask(f.stateDir, f.p.id, sid, { title: 'never finished' }, owner);
    f.mgr.setAutopilot(f.p.id, sid, { count: 2, untilTasksDone: true });
    await until(() => ended(f.events)?.reason === 'exhausted');
    expect(ended(f.events)?.detail).toBeUndefined();

    const g = fixture((_o, n) => done(n === 2 ? 'AUTOPILOT_DONE' : 'working'));
    const gsid = g.mgr.start('begin', undefined, undefined, g.p.id);
    addTask(g.stateDir, g.p.id, gsid, { title: 'open' }, owner);
    g.mgr.setAutopilot(g.p.id, gsid, { count: 10, untilTasksDone: true });
    await until(() => ended(g.events)?.reason === 'done');
    expect(ended(g.events)?.detail).toBeUndefined();
  });

  it('a normal run is unchanged: no field, no task line', async () => {
    const f = fixture(() => done());
    const sid = f.mgr.start('begin', undefined, undefined, f.p.id);
    f.mgr.setAutopilot(f.p.id, sid, { count: 1 });
    expect('untilTasksDone' in f.mgr.autopilotStatus()[sid]).toBe(false);
    await until(() => !!ended(f.events));
    expect(f.calls.every(c => !readMessageSender(c.prompt).text.includes('task list is done'))).toBe(true);
  });
});

describe('every recap ends with the open tasks', () => {
  it('the autopilot recap and the background recap carry the task-list instruction and keep their rules', () => {
    const a = autopilotRecapPrompt('done', 3, ['Q1'], 'task list done');
    expect(a).toContain(TASK_LIST_RECAP_LINE);
    expect(a).toContain('Task list: nothing open.');
    expect(a).toContain('task list done');
    expect(a).toContain('ask_user');
    expect(a).toContain('Do not start new work.');
    expect(autopilotRecapPrompt('exhausted', 1, [])).toContain('the step budget was used up');
    expect(autopilotRecapPrompt('done', 1, [])).toContain('the stop phrase was reached');
    expect(BACKGROUND_RECAP_PROMPT).toContain(TASK_LIST_RECAP_LINE);
    expect(BACKGROUND_RECAP_PROMPT).toContain('ask_user');
    expect(BACKGROUND_RECAP_PROMPT).toContain('Do not start new work.');
  });
});
