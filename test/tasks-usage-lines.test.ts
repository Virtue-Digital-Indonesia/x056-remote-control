import 'reflect-metadata';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { readMessageSender, stripTeamLine, withMessageSender, withTeamLine, OWNER_HIDDEN_LINE } from '../src/message-sender.js';
import { readFilePage } from '../src/adapters/claude.js';
import type { RunSessionOptions } from '../src/failover.js';
import { SessionManager } from '../server/manager.js';
import { closeAllGatewayDbs, gatewayDb } from '../server/gateway-db.js';
import { cleanMemorySource } from '../server/memory-sources.js';
import { addTask, taskLineText, taskTurnLine, updateTask } from '../server/tasks.js';
import { taskUsage } from '../server/tasks-usage.js';
import { TasksController } from '../server/tasks.controller.js';
import { TASK_NUDGE_TEXT } from '../server/task-nudge.js';

const EMPTY = '[Task list: empty. If this request takes more than one step, put its steps on the list with task_add before you start, then mark each in_progress and done (task_update) as you go.]';
const OPEN = (n: number) => `[Task list: ${n} open. Keep it current: mark a task in_progress when you start it and done when it is done (task_update); add steps you discover (task_add).]`;
const owner = { kind: 'owner' as const, label: 'you' };

const dirs: string[] = [];
afterEach(() => { closeAllGatewayDbs(); vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-tasklines-')); dirs.push(dir);
  const stateDir = join(dir, 'state'), work = join(dir, 'work');
  mkdirSync(stateDir, { recursive: true }); mkdirSync(work, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(dir, 'cfg') }]);
  writeFileSync(join(stateDir, 'projects.json'), JSON.stringify({ current: 'p1', projects: [{
    id: 'p1', name: 'Work', cwd: work, provider: 'claude', conversations: [{ sessionId: 'x', title: 'X' }, { sessionId: 'y', title: 'Y' }], lastSessionId: 'x',
  }] }));
  const calls: RunSessionOptions[] = [];
  const runSessionFn = (async (o: RunSessionOptions) => { calls.push(o); return { status: 'completed', resultText: 'ok', sessionId: o.sessionId, finalAccount: 'a', failovers: 0 }; }) as unknown as typeof import('../src/failover.js').runSession;
  const mcp = { configPath: join(stateDir, 'mcp-x056.json'), command: 'node', args: ['bridge.mjs'], env: { X056_URL: 'http://x', X056_TOKEN: 't' } };
  const mgr = new SessionManager({ stateDir, workspaceRoot: dir, chatEnabled: true, runSessionFn, mcp, projectSpacesEnabled: false });
  return { dir, stateDir, mgr, calls };
}
/** The text the CLI got, without the sender marker. */
const sentText = (o: RunSessionOptions) => readMessageSender(o.prompt).text;

describe('the per-turn task line', () => {
  it('reads "empty" with nothing open, "N open" counting open, in progress and blocked (not done or dropped)', () => {
    expect(taskLineText(0)).toBe(EMPTY);
    expect(taskLineText(3)).toBe(OPEN(3));
    const f = fixture();
    expect(taskTurnLine(f.stateDir, 'p1', 'x')).toBe(EMPTY);
    const a = addTask(f.stateDir, 'p1', 'x', { title: 'a' }, owner).task;
    const b = addTask(f.stateDir, 'p1', 'x', { title: 'b' }, owner).task;
    const c = addTask(f.stateDir, 'p1', 'x', { title: 'c' }, owner).task;
    const d = addTask(f.stateDir, 'p1', 'x', { title: 'd' }, owner).task;
    updateTask(f.stateDir, 'p1', 'x', { id: a.id, status: 'in_progress' }, owner);
    updateTask(f.stateDir, 'p1', 'x', { id: b.id, status: 'blocked', blockedReason: 'key' }, owner);
    updateTask(f.stateDir, 'p1', 'x', { id: c.id, status: 'done' }, owner);
    updateTask(f.stateDir, 'p1', 'x', { id: d.id, status: 'dropped' }, owner);
    addTask(f.stateDir, 'p1', 'x', { title: 'e' }, owner);
    expect(taskTurnLine(f.stateDir, 'p1', 'x')).toBe(OPEN(3));
  });

  it('fails open: a store that cannot be read gives no line', () => {
    expect(taskTurnLine('/nonexistent/x056/state\0bad', 'p1', 'x')).toBeUndefined();
  });

  it('rides in every ordinary turn\'s message, before the sender marker, and follows the list', async () => {
    const f = fixture();
    f.mgr.continueSession('p1', 'x', 'do it', { sender: { kind: 'mcp' } });
    await settle();
    const first = sentText(f.calls[0]);
    expect(first).toContain('\n\n' + EMPTY);
    expect(stripTeamLine(first)).toBe('do it'); // stacked with the hidden-from-owner line of an agent turn
    expect(readMessageSender(f.calls[0].prompt).sender?.kind).toBe('mcp');
    addTask(f.stateDir, 'p1', 'x', { title: 'one' }, owner); addTask(f.stateDir, 'p1', 'x', { title: 'two' }, owner);
    f.mgr.continueSession('p1', 'x', 'next');
    await settle();
    expect(f.calls[1].prompt.endsWith('\n\n' + OPEN(2))).toBe(true);
    expect(cleanMemorySource(f.calls[1].prompt)).toBe('next'); // with the [Open tasks] block stripped too
  });

  it('is absent for a recap turn, a slash command and the Bot\'s chat', async () => {
    const f = fixture();
    f.mgr.continueSession('p1', 'x', 'Recap please', { sender: { kind: 'recap', recap: 'background' } });
    await settle();
    expect(f.calls[0].prompt).not.toContain('[Task list:');
    f.mgr.continueSession('p1', 'y', '/compact');
    await settle();
    expect(f.calls[1].prompt).not.toContain('[Task list:');
    const bot = f.mgr.bot().update({ enabled: true });
    f.mgr.continueSession(bot.projectId!, bot.sessionId!, 'hello');
    await settle();
    expect(f.calls[2].prompt).not.toContain('[Task list:');
  });

  it('is stripped wherever a prompt is read back: alone, stacked with other lines, before the sender marker', () => {
    expect(stripTeamLine('hi\n\n' + EMPTY)).toBe('hi');
    const stacked = withTeamLine(withTeamLine(withTeamLine('hi', '[Advisor on: consult it.]'), OPEN(2)), OWNER_HIDDEN_LINE);
    expect(stripTeamLine(stacked)).toBe('hi');
    const withSender = withMessageSender(withTeamLine('hi', EMPTY), { kind: 'mcp', messageId: 'm1' });
    expect(withSender.indexOf(EMPTY)).toBeLessThan(withSender.indexOf('[x056 message sender v1]'));
    // memory readback, titles, Jev's previousRequest all go through cleanMemorySource
    expect(cleanMemorySource(withSender)).toBe('hi');
    // the nudge steer is a message of its own: it reads back as nothing
    expect(stripTeamLine(TASK_NUDGE_TEXT)).toBe('');
    expect(stripTeamLine('<system-reminder>\n' + TASK_NUDGE_TEXT + '\n</system-reminder>')).toBe('');
    expect(stripTeamLine('real text ' + TASK_NUDGE_TEXT)).toBe('real text ' + TASK_NUDGE_TEXT);
  });

  it('Claude history: the line is gone from the user row, and a steered nudge leaves no row', () => {
    const f = fixture();
    const file = join(f.dir, 't.jsonl');
    const lines = [
      { type: 'user', timestamp: '2026-12-18T10:00:00.000Z', message: { role: 'user', content: withMessageSender(withTeamLine('fix the bug', EMPTY), { kind: 'mcp', messageId: 'm' }) } },
      { type: 'attachment', timestamp: '2026-12-18T10:00:05.000Z', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: TASK_NUDGE_TEXT } },
      { type: 'assistant', timestamp: '2026-12-18T10:00:06.000Z', message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'done' }] } },
    ];
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const rows = readFilePage(file, 100).rows.filter((r) => r.role === 'user' || r.role === 'assistant');
    expect(rows.map((r) => [r.role, r.text])).toEqual([['user', 'fix the bug'], ['assistant', 'done']]);
  });
});

describe('GET /api/tasks/usage', () => {
  const ev = (stateDir: string, rows: Record<string, unknown>[]) => appendFileSync(join(stateDir, 'events.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  it('counts turns, turns with task activity (inside the turn window), conversations with tasks and nudges', () => {
    const f = fixture();
    const now = Date.parse('2026-12-18T12:00:00.000Z');
    const iso = (min: number) => new Date(now - min * 60_000).toISOString();
    ev(f.stateDir, [
      // too old: before the window
      { ts: iso(60 * 30), type: 'turn_started', sessionId: 'x' }, { ts: iso(60 * 30 - 1), type: 'turn_completed', sessionId: 'x' },
      // x turn 1, with a failover restart inside it
      { ts: iso(50), type: 'turn_started', sessionId: 'x' }, { ts: iso(48), type: 'turn_started', sessionId: 'x' }, { ts: iso(40), type: 'turn_completed', sessionId: 'x' },
      { ts: iso(45), type: 'task_nudge', projectId: 'p1', sessionId: 'x', steps: 8 },
      // x turn 2: no task activity
      { ts: iso(30), type: 'turn_started', sessionId: 'x' }, { ts: iso(25), type: 'turn_failed', sessionId: 'x' },
      // y: one turn, still running
      { ts: iso(10), type: 'turn_started', sessionId: 'y' },
      // unknown session: ignored
      { ts: iso(10), type: 'turn_started', sessionId: 'zzz' },
    ]);
    {
      const g = gatewayDb(f.stateDir);
      addTask(f.stateDir, 'p1', 'x', { title: 'warm the db' }, owner); // creates the tables
      g.prepare('DELETE FROM conversation_task_events').run();
      const ins = g.prepare('INSERT INTO conversation_task_events(task_id, project_id, session_id, at, action, actor, detail) VALUES(?,?,?,?,?,?,?)');
      ins.run('t1', 'p1', 'x', iso(44), 'added', 'the agent', '{}');
      ins.run('t1', 'p1', 'x', iso(42), 'started', 'the agent', '{}');
      ins.run('t2', 'p1', 'y', iso(5), 'added', 'the agent', '{}');
      ins.run('t3', 'p1', 'x', iso(60 * 40), 'added', 'the agent', '{}'); // outside the window
      const convs = [{ projectId: 'p1', sessionId: 'x', title: 'X' }, { projectId: 'p1', sessionId: 'y', title: 'Y' }];
      const u = taskUsage(f.stateDir, convs, 24, now);
      expect(u).toMatchObject({ sinceHours: 24, turns: 3, turnsWithTaskActivity: 2, conversationsWithTasks: 2, nudges: 1 });
      expect(u.byConversation).toEqual([
        { projectId: 'p1', sessionId: 'x', title: 'X', turns: 2, taskEvents: 2, nudges: 1, checks: 0 },
        { projectId: 'p1', sessionId: 'y', title: 'Y', turns: 1, taskEvents: 1, nudges: 0, checks: 0 },
      ]);
      // the route: conversations from the manager, a bad sinceHours refused
      const api = new TasksController(f.mgr, f.stateDir);
      // The route reads the real clock: pin it to the fixture's `now`, or the
      // test breaks once that date is more than 24 h in the past.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      let r;
      try { r = api.usage({ sinceHours: '24' }); } finally { vi.useRealTimers(); }
      expect(r.byConversation.map((c) => c.sessionId).sort()).toEqual(['x', 'y']);
      expect(() => api.usage({ sinceHours: 'nope' })).toThrow();
    }
  });

  it('reads only the tail of events.jsonl', () => {
    const f = fixture();
    const now = Date.now();
    ev(f.stateDir, [{ ts: new Date(now - 1000).toISOString(), type: 'turn_started', sessionId: 'x' }]);
    appendFileSync(join(f.stateDir, 'events.jsonl'), (JSON.stringify({ ts: new Date(now).toISOString(), type: 'routing_decision', pad: 'x'.repeat(200) }) + '\n').repeat(20));
    ev(f.stateDir, [{ ts: new Date(now - 500).toISOString(), type: 'turn_started', sessionId: 'y' }, { ts: new Date(now).toISOString(), type: 'turn_completed', sessionId: 'y' }]);
    const u = taskUsage(f.stateDir, [{ projectId: 'p1', sessionId: 'x' }, { projectId: 'p1', sessionId: 'y' }], 24, now, 1000);
    expect(u.turns).toBe(1);
    expect(u.byConversation.map((c) => c.sessionId)).toEqual(['y']);
  });
});
