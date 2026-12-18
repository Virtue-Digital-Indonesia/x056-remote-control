import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import type { RunSessionOptions } from '../src/failover.js';
import { SessionManager } from '../server/manager.js';
import { closeAllGatewayDbs } from '../server/gateway-db.js';
import { ConversationJournal } from '../server/conversation-journal.js';
import { TASK_NUDGE_AFTER, TASK_NUDGE_NOTICE, TASK_NUDGE_TEXT, TaskNudgeWatcher, taskNudgeEnabled } from '../server/task-nudge.js';

const dirs: string[] = [];
afterEach(() => { closeAllGatewayDbs(); vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// Claude stream shapes: a main-thread assistant tool_use, and a subagent's (parent_tool_use_id set).
let n = 0;
const tool = (name = 'Bash', parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id: 'tu' + (++n), name, input: {} }] } });
const codexItem = (item: Record<string, unknown>) => ({ type: 'item.completed', item });

describe('TaskNudgeWatcher', () => {
  it('Claude: fires once at 8 main-thread tool calls, never again', () => {
    const fired: number[] = [];
    const w = new TaskNudgeWatcher('claude', (s) => fired.push(s));
    for (let i = 0; i < 7; i++) w.observe(tool());
    expect(fired).toEqual([]);
    w.observe(tool());
    expect(fired).toEqual([TASK_NUDGE_AFTER]);
    for (let i = 0; i < 20; i++) w.observe(tool());
    expect(fired).toHaveLength(1);
  });

  it('Claude: a task_* call disarms it; subagent calls, duplicate block ids and text are not counted', () => {
    const fired: number[] = [];
    const touched = new TaskNudgeWatcher('claude', (s) => fired.push(s));
    touched.observe(tool()); touched.observe(tool('mcp__x056__task_list'));
    for (let i = 0; i < 20; i++) touched.observe(tool());
    expect(fired).toEqual([]);

    const sub = new TaskNudgeWatcher('claude', (s) => fired.push(s));
    for (let i = 0; i < 20; i++) sub.observe(tool('Bash', 'toolu_parent'));
    const dup = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'same', name: 'Read' }] } };
    for (let i = 0; i < 20; i++) sub.observe(dup);
    sub.observe({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });
    expect(fired).toEqual([]);
    // a tool of another MCP server named task_* does not count as the list
    const other = new TaskNudgeWatcher('claude', (s) => fired.push(s));
    other.observe(tool('mcp__other__task_add'));
    for (let i = 0; i < 7; i++) other.observe(tool());
    expect(fired).toEqual([8]);
  });

  it('Codex: counts commands, MCP calls and file changes; an x056 task_* MCP call disarms it', () => {
    const fired: number[] = [];
    const w = new TaskNudgeWatcher('codex', (s) => fired.push(s));
    w.observe(codexItem({ type: 'agent_message', text: 'x' }));
    w.observe(codexItem({ type: 'reasoning' }));
    for (let i = 0; i < 4; i++) w.observe(codexItem({ type: 'command_execution', command: 'ls', exit_code: 0 }));
    w.observe(codexItem({ type: 'file_change', changes: [] }));
    w.observe(codexItem({ type: 'mcp_tool_call', server: 'x056', tool: 'read_conversation' }));
    w.observe({ type: 'item.started', item: { type: 'command_execution' } });
    w.observe(codexItem({ type: 'command_execution', command: 'ls' }));
    expect(fired).toEqual([]);
    w.observe(codexItem({ type: 'command_execution', command: 'ls' }));
    expect(fired).toEqual([8]);

    const t = new TaskNudgeWatcher('codex', (s) => fired.push(s));
    t.observe(codexItem({ type: 'mcp_tool_call', server: 'x056', tool: 'task_add' }));
    for (let i = 0; i < 20; i++) t.observe(codexItem({ type: 'command_execution' }));
    expect(fired).toEqual([8]);
  });

  it('the kill switch is X056_TASK_NUDGE=off', () => {
    expect(taskNudgeEnabled({})).toBe(true);
    expect(taskNudgeEnabled({ X056_TASK_NUDGE: 'off' })).toBe(false);
    expect(taskNudgeEnabled({ X056_TASK_NUDGE: 'OFF' })).toBe(false);
  });
});

type Inject = { sid: string; text: string; requireTurn?: boolean };
function stubPools(mgr: SessionManager, accept: () => boolean = () => true): Inject[] {
  const injected: Inject[] = [];
  vi.spyOn(mgr as unknown as { pools: () => unknown[] }, 'pools').mockReturnValue([{
    injectMessage: async (sid: string, text: string, o: { requireTurn?: boolean } = {}) => {
      if (!accept()) return false;
      injected.push({ sid, text, requireTurn: o.requireTurn });
      return true;
    },
    activeSessions: () => [], workingSessions: () => [], workingAccounts: () => [], agentRunning: () => undefined,
    interruptSession: () => false, retireIdleSession: () => true, shutdown: () => {},
  }]);
  return injected;
}

/** Turns stay running until `end(sid)`; `opts(sid)` is the running turn's options (its tap). */
function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'x056-nudge-')); dirs.push(dir);
  const stateDir = join(dir, 'state'), cwd = join(dir, 'work');
  mkdirSync(stateDir, { recursive: true }); mkdirSync(cwd, { recursive: true });
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(dir, 'cfg') }]);
  writeFileSync(join(stateDir, 'projects.json'), JSON.stringify({ current: 'p1', projects: [{ id: 'p1', name: 'P', cwd, provider: 'claude',
    conversations: [{ sessionId: 'a', title: 'A' }, { sessionId: 'b', title: 'B' }], lastSessionId: 'a' }] }));
  const open = new Map<string, { done: () => void; o: RunSessionOptions }>();
  const runSessionFn = ((o: RunSessionOptions) => new Promise((resolve) => {
    const done = () => resolve({ status: 'completed', finalAccount: 'a', failovers: 0, resultText: 'ok' });
    open.set(o.sessionId, { done, o });
    o.control?.({ abort: done } as never);
  })) as unknown as typeof import('../src/failover.js').runSession;
  const mgr = new SessionManager({ stateDir, workspaceRoot: dir, chatEnabled: true, runSessionFn, projectSpacesEnabled: false });
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  mgr.subscribe((e) => events.push({ kind: e.kind, data: e.data as Record<string, unknown> }));
  const end = async (sid: string) => { const r = open.get(sid); open.delete(sid); r?.done(); await settle(30); };
  const tap = (sid: string, e: Record<string, unknown>) => open.get(sid)!.o.tap?.(e as never);
  const nudgeRows = () => {
    const file = join(stateDir, 'events.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.type === 'task_nudge') : [];
  };
  return { mgr, stateDir, events, end, tap, open, nudgeRows };
}

describe('the in-turn nudge', () => {
  it('steers ONE reminder into the running turn at 8 steps: not human, quiet line, task_nudge logged', async () => {
    const f = fixture(); const injected = stubPools(f.mgr);
    // An agent turn from conversation a: b's relay chain is at depth 1.
    f.mgr.deliverMcpMessage('p1', 'b', 'work on it', { from: 'a', interactive: false });
    await settle();
    expect(f.mgr.relayDepth('b')).toBe(1);
    f.mgr.askQuestions('p1', 'b', [{ question: 'Deploy tonight?', options: ['Yes', 'No'] }], false);
    expect(f.mgr.pendingQuestionFor('b')).not.toBeNull();
    for (let i = 0; i < 12; i++) f.tap('b', tool());
    await settle();
    expect(injected).toEqual([{ sid: 'b', text: TASK_NUDGE_TEXT, requireTurn: true }]);
    expect(f.mgr.relayDepth('b')).toBe(1);                 // relay chain kept
    expect(f.mgr.pendingQuestionFor('b')).not.toBeNull();  // card not closed
    expect(f.events.some((e) => e.kind === 'question_answered')).toBe(false);
    expect(f.events.some((e) => e.kind === 'steered')).toBe(false); // no "Steered into the running turn" bubble
    const notice = f.events.find((e) => e.kind === 'task_notice');
    expect(notice?.data).toMatchObject({ projectId: 'p1', sessionId: 'b', text: TASK_NUDGE_NOTICE });
    expect(String(notice?.data.messageId)).toMatch(/^task:nudge:reminded:\d+$/);
    const row = new ConversationJournal(f.stateDir).turnSource('p1', 'b').rows.find((r) => r.role === 'notice' && r.text === TASK_NUDGE_NOTICE);
    expect(row).toBeTruthy();
    expect(f.nudgeRows()).toEqual([expect.objectContaining({ type: 'task_nudge', projectId: 'p1', sessionId: 'b', steps: 8 })]);
    await f.end('b');
  });

  it('does nothing when the turn touched the task list, or on subagent calls', async () => {
    const f = fixture(); const injected = stubPools(f.mgr);
    f.mgr.continueSession('p1', 'a', 'go');
    f.mgr.continueSession('p1', 'b', 'go');
    await settle();
    f.tap('a', tool('mcp__x056__task_add'));
    for (let i = 0; i < 12; i++) f.tap('a', tool());
    for (let i = 0; i < 12; i++) f.tap('b', tool('Read', 'toolu_parent'));
    await settle();
    expect(injected).toEqual([]);
    expect(f.nudgeRows()).toEqual([]);
    await f.end('a'); await f.end('b');
  });

  it('not for a recap turn, the Bot\'s chat, or with X056_TASK_NUDGE=off', async () => {
    const f = fixture(); const injected = stubPools(f.mgr);
    f.mgr.continueSession('p1', 'a', 'Recap', { sender: { kind: 'recap', recap: 'background' } });
    const bot = f.mgr.bot().update({ enabled: true });
    f.mgr.continueSession(bot.projectId!, bot.sessionId!, 'hello');
    await settle();
    for (let i = 0; i < 12; i++) { f.tap('a', tool()); f.tap(bot.sessionId!, tool()); }
    await settle();
    expect(injected).toEqual([]);
    await f.end('a'); await f.end(bot.sessionId!);
    vi.stubEnv('X056_TASK_NUDGE', 'off');
    f.mgr.continueSession('p1', 'b', 'go');
    await settle();
    for (let i = 0; i < 12; i++) f.tap('b', tool());
    await settle();
    expect(injected).toEqual([]);
    await f.end('b');
  });

  it('a refused steer does nothing more: no line, no event', async () => {
    const f = fixture(); const injected = stubPools(f.mgr, () => false);
    f.mgr.continueSession('p1', 'a', 'go');
    await settle();
    for (let i = 0; i < 12; i++) f.tap('a', tool());
    await settle();
    expect(injected).toEqual([]);
    expect(f.events.some((e) => e.kind === 'task_notice')).toBe(false);
    expect(f.nudgeRows()).toEqual([]);
    await f.end('a');
  });
});
