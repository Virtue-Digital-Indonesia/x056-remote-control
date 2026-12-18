import 'reflect-metadata';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { OWNER_HIDDEN_LINE, readMessageSender, stripTeamLine } from '../src/message-sender.js';
import type { RunSessionOptions, SessionResult } from '../src/failover.js';
import { SessionManager } from '../server/manager.js';
import { closeAllGatewayDbs } from '../server/gateway-db.js';
import { addTask, listTasks, taskCheckText, taskLineText, taskTurnLine, updateTask, type WaitingTask } from '../server/tasks.js';
import { taskUsage } from '../server/tasks-usage.js';
import { ownerRowView } from '../server/owner-view.js';
import { noticeFor, originOf } from '../server/notices.js';
import type { HistoryEntry } from '../src/provider.js';
import { cleanMemorySource } from '../server/memory-sources.js';

const owner = { kind: 'owner' as const, label: 'you' };
const agent = { kind: 'agent' as const, label: 'the agent' };
const dirs: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => f());
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); closeAllGatewayDbs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const timers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('the per-turn line names what waits on the owner', () => {
  const w = (n: number): WaitingTask[] => Array.from({ length: n }, (_, i) => ({ id: `id${i}`, title: `Task ${i}` }));

  it('owner turn: names up to 3 waiting tasks (titles cut to 60) and "and M more", with what to do', () => {
    const long = { id: 'abcd1234', title: 'Move the 14 tasks over as "him" and check every one of them against the board twice' };
    const line = taskLineText(6, [long, ...w(3)], true);
    expect(line).toBe(
      '[Task list: 6 open; 4 wait on the owner: "Move the 14 tasks over as \'him\' and check every one of them…" (id abcd1234), "Task 0" (id id0), "Task 1" (id id1) and 1 more. ' +
      'The owner just wrote: for each one this message answers, move it out of blocked now (task_update: in_progress, open or done); keep it blocked only if it still waits on them, with its reason updated.]');
    expect(taskLineText(2, w(2), true)).toBe('[Task list: 2 open; 2 wait on the owner: "Task 0" (id id0), "Task 1" (id id1). The owner just wrote: for each one this message answers, move it out of blocked now (task_update: in_progress, open or done); keep it blocked only if it still waits on them, with its reason updated.]');
    expect(line.includes('\n')).toBe(false);
    expect(stripTeamLine('ok\n\n' + line)).toBe('ok');
  });

  it('any other turn: appends that they wait on the owner; no waiting tasks = the old text', () => {
    expect(taskLineText(3, w(2), false)).toBe('[Task list: 3 open. Keep it current: mark a task in_progress when you start it and done when it is done (task_update); add steps you discover (task_add). 2 wait on the owner; leave them blocked until the owner answers.]');
    expect(taskLineText(3, [], true)).toBe('[Task list: 3 open. Keep it current: mark a task in_progress when you start it and done when it is done (task_update); add steps you discover (task_add).]');
    expect(taskLineText(0, [], true)).toMatch(/^\[Task list: empty\./);
  });

  it('taskTurnLine reads only tasks blocked WITH needs_owner', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-tu-line-')); dirs.push(dir);
    const a = addTask(dir, 'p', 's', { title: 'Needs the key' }, agent).task;
    const b = addTask(dir, 'p', 's', { title: 'Waits on CI' }, agent).task;
    updateTask(dir, 'p', 's', { id: a.id, status: 'blocked', blockedReason: 'key', needsOwner: true }, agent);
    updateTask(dir, 'p', 's', { id: b.id, status: 'blocked', blockedReason: 'ci' }, agent);
    expect(taskTurnLine(dir, 'p', 's', { ownerTurn: true })).toContain(`1 wait on the owner: "Needs the key" (id ${a.id}).`);
    expect(taskTurnLine(dir, 'p', 's')).toContain(' 1 wait on the owner; leave them blocked until the owner answers.]');
  });

  it('listTasks gives a blocked task blockedSince: when it moved into blocked, kept across a reason edit', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-tu-since-')); dirs.push(dir);
    const t0 = Date.parse('2026-12-18T08:00:00.000Z');
    const a = addTask(dir, 'p', 's', { title: 'A' }, agent, () => t0).task;
    updateTask(dir, 'p', 's', { id: a.id, status: 'blocked', blockedReason: 'key', needsOwner: true }, agent, () => t0 + 60_000);
    updateTask(dir, 'p', 's', { id: a.id, blockedReason: 'the sandbox key' }, agent, () => t0 + 120_000);
    const got = listTasks(dir, 'p', 's').tasks.find((t) => t.id === a.id)!;
    expect(got.blockedSince).toBe(new Date(t0 + 60_000).toISOString());
    expect(got.updatedAt).toBe(new Date(t0 + 120_000).toISOString());
  });
});

/** Turns stay running until `end()`; every call's options are kept. */
function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-tu-')); dirs.push(dir);
  const stateDir = join(dir, 'state'), cwd = join(dir, 'work');
  mkdirSync(stateDir, { recursive: true }); mkdirSync(cwd, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(dir, 'cfg') }]);
  writeFileSync(join(stateDir, 'projects.json'), JSON.stringify({ current: 'p1', projects: [{ id: 'p1', name: 'P', cwd, provider: 'claude',
    conversations: [{ sessionId: 'a', title: 'A' }, { sessionId: 'b', title: 'B' }], lastSessionId: 'a' }] }));
  const calls: { o: RunSessionOptions; resolve: (r: SessionResult) => void }[] = [];
  const runSessionFn = ((o: RunSessionOptions) => new Promise<SessionResult>((resolve) => {
    calls.push({ o, resolve });
    o.control?.({ abort: () => resolve({ status: 'stopped', failovers: 0 }), forceSwitch: () => {} } as never);
  })) as unknown as typeof import('../src/failover.js').runSession;
  const mgr = new SessionManager({ stateDir, workspaceRoot: dir, chatEnabled: true, runSessionFn, projectSpacesEnabled: false });
  vi.spyOn(mgr as never, 'pools').mockReturnValue([{
    activeSessions: () => [], workingSessions: () => [], workingAccounts: () => [], agentRunning: () => undefined,
    injectMessage: async () => false, interruptSession: () => false, retireIdleSession: () => true, shutdown: () => {},
  }] as never);
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  mgr.subscribe((e) => events.push({ kind: e.kind, data: e.data as Record<string, unknown> }));
  cleanups.push(() => mgr.onModuleDestroy());
  /** Ends the newest running call of `sid` and lets the completion gate settle. */
  const end = async (sid: string, status: SessionResult['status'] = 'completed') => {
    const c = [...calls].reverse().find((x) => x.o.sessionId === sid)!;
    c.resolve({ status, failovers: 0, finalAccount: 'a', resultText: 'Noted.' } as SessionResult);
    await tick(3000);
  };
  const checkRows = () => {
    const file = join(stateDir, 'events.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'task_check') : [];
  };
  const kinds = () => calls.map((c) => readMessageSender(c.o.prompt).sender?.kind ?? 'owner');
  /** Two tasks blocked on the owner, one blocked on something else, one open. */
  const seed = (sid = 'a', pid = 'p1') => {
    const t = (title: string) => addTask(stateDir, pid, sid, { title }, agent).task;
    const k = t('Get the sandbox key'), m = t('Move the 14 tasks'), ci = t('Wait for CI'); t('Write the notes');
    updateTask(stateDir, pid, sid, { id: k.id, status: 'blocked', blockedReason: 'the key is in your dashboard', needsOwner: true }, agent);
    updateTask(stateDir, pid, sid, { id: m.id, status: 'blocked', blockedReason: 'as you or as the bot?', needsOwner: true }, agent);
    updateTask(stateDir, pid, sid, { id: ci.id, status: 'blocked', blockedReason: 'CI is red' }, agent);
    return { k, m, ci };
  };
  return { stateDir, mgr, calls, events, end, checkRows, kinds, seed };
}

describe('the task list check after an owner reply', () => {
  it('owner turn left the waiting tasks untouched: ONE hidden, quiet task_check turn, logged; never after the check itself', async () => {
    timers();
    const f = fixture(); const { k, m } = f.seed();
    await tick(1000);
    f.mgr.continueSession('p1', 'a', 'Move them as me.');
    await tick(10);
    const ownerPrompt = readMessageSender(f.calls[0].o.prompt).text;
    expect(ownerPrompt).toContain(`[Task list: 4 open; 2 wait on the owner: "Get the sandbox key" (id ${k.id}), "Move the 14 tasks" (id ${m.id}). The owner just wrote:`);
    await f.end('a');
    expect(f.kinds()).toEqual(['owner', 'task_check']);
    const check = f.calls[1].o.prompt;
    expect(cleanMemorySource(check)).toBe(taskCheckText([{ id: k.id, title: 'Get the sandbox key' }, { id: m.id, title: 'Move the 14 tasks' }]));
    expect(cleanMemorySource(check)).toBe(`[Task list check from the gateway] The owner replied in the last turn while these tasks were waiting on them: Get the sandbox key (id ${k.id}), Move the 14 tasks (id ${m.id}). For each one the reply answered, move it out of blocked now (task_update). If a task still waits on the owner, keep it blocked and make sure its reason says what you need from them. Then end your turn with one short line; do not start new work.`);
    expect(check).not.toContain('[Task list:');           // carries its own instructions
    expect(check).not.toContain(OWNER_HIDDEN_LINE);        // not told it is an agent turn
    expect(f.checkRows()).toEqual([expect.objectContaining({ type: 'task_check', projectId: 'p1', sessionId: 'a', tasks: [k.id, m.id] })]);
    // The check turn is hidden and silent.
    const started = f.events.filter((e) => e.kind === 'session_started').pop()!;
    expect((started.data.sender as { kind?: string }).kind).toBe('task_check');
    await f.end('a');
    const done = f.events.filter((e) => e.kind === 'session_done').pop()!;
    expect(done.data).toMatchObject({ origin: 'task_check', ownerHidden: true });
    expect((done.data.notice as { tier?: string } | undefined)?.tier ?? 'none').toBe('none');
    expect(f.events.filter((e) => e.kind === 'conversation_settled').pop()?.data.notice).toMatchObject({ tier: 'none' });
    // Untouched again, but a check is never followed by another.
    expect(f.kinds()).toEqual(['owner', 'task_check']);
    expect(f.checkRows()).toHaveLength(1);
  });

  it('no check when one of the waiting tasks changed during the turn', async () => {
    timers();
    const f = fixture(); const { k } = f.seed();
    await tick(1000);
    f.mgr.continueSession('p1', 'a', 'Here is the key: abc.');
    await tick(10);
    updateTask(f.stateDir, 'p1', 'a', { id: k.id, status: 'in_progress' }, agent);
    await f.end('a');
    expect(f.kinds()).toEqual(['owner']);
    expect(f.checkRows()).toEqual([]);
  });

  it('a change to a task that was NOT waiting on the owner does not cancel the check', async () => {
    timers();
    const f = fixture(); const { ci } = f.seed();
    await tick(1000);
    f.mgr.continueSession('p1', 'a', 'ok');
    await tick(10);
    updateTask(f.stateDir, 'p1', 'a', { id: ci.id, status: 'open' }, agent);
    await f.end('a');
    expect(f.kinds()).toEqual(['owner', 'task_check']);
    await f.end('a');
  });

  it('never after a recap, an agent, a cron, a delegate or a task_check turn, nor a failed or stopped owner turn', async () => {
    timers();
    const f = fixture(); f.seed();
    await tick(1000);
    const senders = [{ kind: 'recap', recap: 'background' }, { kind: 'mcp' }, { kind: 'conversation', sessionId: 'b' }, { kind: 'automation' }, { kind: 'delegate' }, { kind: 'task_check' }] as const;
    for (const sender of senders) {
      f.mgr.continueSession('p1', 'a', 'go', { sender: sender as never });
      await tick(10);
      await f.end('a');
    }
    f.mgr.continueSession('p1', 'a', 'go');
    await tick(10);
    await f.end('a', 'failed');
    f.mgr.continueSession('p1', 'a', 'go');
    await tick(10);
    await f.end('a', 'stopped');
    expect(f.kinds()).toEqual(['recap', 'mcp', 'conversation', 'automation', 'delegate', 'task_check', 'owner', 'owner']);
    expect(f.checkRows()).toEqual([]);
  });

  it('not when a queue item already waits (that turn carries the line)', async () => {
    timers();
    const f = fixture(); f.seed();
    await tick(1000);
    f.mgr.continueSession('p1', 'a', 'Move them as me.');
    await tick(10);
    f.mgr.enqueue('p1', { sessionId: 'a', text: 'and also this', sender: { kind: 'mcp' } });
    await f.end('a');
    await f.end('a');
    expect(f.kinds()).toEqual(['owner', 'mcp']);
    expect(readMessageSender(f.calls[1].o.prompt).text).toContain('2 wait on the owner; leave them blocked until the owner answers.]');
    expect(f.checkRows()).toEqual([]);
  });

  it('not for the Bot\'s chat, not while autopilot is armed, not with X056_TASK_CHECK=off', async () => {
    timers();
    const f = fixture();
    const bot = f.mgr.bot().update({ enabled: true });
    f.seed(bot.sessionId!, bot.projectId!);
    f.seed('b');
    await tick(1000);
    f.mgr.continueSession(bot.projectId!, bot.sessionId!, 'hello');
    await tick(10);
    await f.end(bot.sessionId!);
    expect(f.kinds()).toEqual(['owner']);

    // Autopilot armed (not paused): its steps already see the line.
    f.seed('a');
    (f.mgr as unknown as { saveAutopilot: (m: Record<string, unknown>) => void }).saveAutopilot({ a: { projectId: 'p1', remaining: 3, count: 0, prompt: 'continue', stopPhrase: 'ALL DONE', paused: false } });
    f.mgr.continueSession('p1', 'a', 'go on');
    await tick(10);
    await f.end('a');
    expect(f.kinds().filter((k) => k === 'task_check')).toEqual([]);
    expect(f.checkRows()).toEqual([]);

    vi.stubEnv('X056_TASK_CHECK', 'off');
    const before = f.calls.length;
    f.mgr.continueSession('p1', 'b', 'Move them as me.');
    await tick(10);
    await f.end('b');
    expect(f.kinds().slice(before)).toEqual(['owner']);
    expect(f.checkRows()).toEqual([]);
  });

  it('a task_check turn leaves the relay chain and the question cards alone', async () => {
    timers();
    const f = fixture();
    // b's relay chain at depth 1 (an agent turn from a), and an open card on b.
    f.mgr.deliverMcpMessage('p1', 'b', 'work on it', { from: 'a', interactive: false });
    await tick(10);
    await f.end('b');
    expect(f.mgr.relayDepth('b')).toBe(1);
    f.mgr.askQuestions('p1', 'b', [{ question: 'Deploy tonight?', options: ['Yes', 'No'] }], false);
    f.mgr.continueSession('p1', 'b', 'Yes', { sender: { kind: 'task_check' } });
    await tick(10);
    await f.end('b');
    expect(f.mgr.relayDepth('b')).toBe(1);
    expect(f.mgr.pendingQuestionFor('b')).not.toBeNull();
    expect(f.events.some((e) => e.kind === 'question_answered')).toBe(false);
  });
});

describe('owner view and notices for a task_check turn', () => {
  it('is hidden like an agent turn; its task lines stay visible', () => {
    const rows = [
      { role: 'user', text: 'owner' },
      { role: 'user', text: 'check', sender: { kind: 'task_check', messageId: 'tc' } },
      { role: 'notice', text: 'Task started: X', messageId: 'task:x:started:1' },
      { role: 'assistant', text: 'Moved one.' },
    ] as HistoryEntry[];
    expect(ownerRowView(rows, { sessionId: 's' }).map((r) => r.ownerView)).toEqual(['show', 'hide', 'show', 'hide']);
  });

  it('origin task_check; completed = none, failed = quiet (never a push)', () => {
    expect(originOf({ kind: 'task_check' })).toBe('task_check');
    const base = { projectId: 'p', sessionId: 's', origin: 'task_check', durationMs: 120_000 };
    expect(noticeFor('conversation_settled', { ...base, status: 'completed', resultText: 'Moved.' })?.tier).toBe('none');
    expect(noticeFor('session_error', { ...base, message: 'boom' })?.tier).toBe('quiet');
  });
});

describe('GET /api/tasks/usage: stuck and checks', () => {
  it('counts tasks blocked on the owner > 24 h (since blocked), in progress untouched > 24 h, and task_check events', () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-tu-usage-')); dirs.push(dir);
    const now = Date.parse('2026-12-18T12:00:00.000Z'), h = (n: number) => () => now - n * 3600_000;
    const t = (title: string, at: () => number) => addTask(dir, 'p1', 'x', { title }, agent, at).task;
    const old = t('old block', h(50)), fresh = t('fresh block', h(50)), notOwner = t('ci block', h(50));
    updateTask(dir, 'p1', 'x', { id: old.id, status: 'blocked', blockedReason: 'r', needsOwner: true }, agent, h(30));
    updateTask(dir, 'p1', 'x', { id: old.id, blockedReason: 'r2' }, agent, h(2)); // a reason edit keeps "since"
    updateTask(dir, 'p1', 'x', { id: fresh.id, status: 'blocked', blockedReason: 'r', needsOwner: true }, agent, h(5));
    updateTask(dir, 'p1', 'x', { id: notOwner.id, status: 'blocked', blockedReason: 'ci' }, agent, h(40));
    const stale = t('stale work', h(50)), busy = t('busy work', h(50));
    updateTask(dir, 'p1', 'x', { id: stale.id, status: 'in_progress' }, agent, h(26));
    updateTask(dir, 'p1', 'x', { id: busy.id, status: 'in_progress' }, agent, h(1));
    addTask(dir, 'p1', 'other', { title: 'not listed' }, agent, h(50)); // a conversation not in the list
    writeFileSync(join(dir, 'events.jsonl'), [
      { ts: new Date(now - 3600_000).toISOString(), type: 'task_check', projectId: 'p1', sessionId: 'x', tasks: ['a'] },
      { ts: new Date(now - 30 * 3600_000).toISOString(), type: 'task_check', projectId: 'p1', sessionId: 'x', tasks: ['a'] }, // outside 24 h
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const u = taskUsage(dir, [{ projectId: 'p1', sessionId: 'x', title: 'X' }], 24, now);
    expect(u.stuck).toEqual({ blockedOnOwnerOver24h: 1, inProgressUntouchedOver24h: 1 });
    expect(u.checks).toBe(1);
    expect(u.byConversation.find((r) => r.sessionId === 'x')?.checks).toBe(1);
  });
});

void owner;
