import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { PersistentTurns } from '../src/persistent.js';
import { ClaudeTransport } from '../src/persistent-transport.js';
import { oneShotClaudeArgs, type TurnOptions } from '../src/turn.js';
import { DeltaCoalescer, partialMessagesEnabled, permissionPromptsArgs, textDeltaOf, type CoalescerClock } from '../src/stream-delta.js';

const base: TurnOptions = { configDir: '/cfg/a', cwd: '/work', sessionId: 's1', mode: 'new', prompt: 'hi', onEvent: () => {} };
const delta = (text: string, extra: Record<string, unknown> = {}, index = 0) => ({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text } }, ...extra });

afterEach(() => { delete process.env.X056_PERMISSION_PROMPTS; delete process.env.X056_PARTIAL_MESSAGES; });

describe('claude argv', () => {
  const persistent = () => new ClaudeTransport().spawnSpec(base).args;
  it('carries both flags by default, in both builders', () => {
    for (const args of [persistent(), oneShotClaudeArgs(base)]) {
      const i = args.indexOf('--permission-prompts');
      expect(args[i + 1]).toBe('none');
      expect(args).toContain('--dangerously-skip-permissions');
      expect(args).toContain('--include-partial-messages');
    }
  });
  it('omits them behind their switches', () => {
    process.env.X056_PERMISSION_PROMPTS = 'off';
    process.env.X056_PARTIAL_MESSAGES = 'off';
    for (const args of [persistent(), oneShotClaudeArgs(base)]) {
      expect(args).not.toContain('--permission-prompts');
      expect(args).not.toContain('--include-partial-messages');
      expect(args).toContain('--dangerously-skip-permissions');
    }
    expect(permissionPromptsArgs({})).toEqual(['--permission-prompts', 'none']);
    expect(partialMessagesEnabled({ X056_PARTIAL_MESSAGES: 'off' })).toBe(false);
  });
});

describe('textDeltaOf', () => {
  it('reads main-thread text deltas only', () => {
    expect(textDeltaOf(delta('hi', {}, 2))).toEqual({ blockIndex: 2, text: 'hi' });
    expect(textDeltaOf(delta('hi', { parent_tool_use_id: 'toolu_1' }))).toBeNull();
    expect(textDeltaOf(delta('hi', { isSidechain: true }))).toBeNull();
    expect(textDeltaOf({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } } })).toBeNull();
    expect(textDeltaOf({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'x' } } })).toBeNull();
    expect(textDeltaOf({ type: 'assistant', message: {} })).toBeNull();
  });
});

describe('DeltaCoalescer', () => {
  function rig() {
    let t = 1000; const timers: { at: number; fn: () => void; id: number }[] = []; let n = 0;
    const clock: CoalescerClock = {
      now: () => t,
      setTimer: (fn, ms) => { const id = ++n; timers.push({ at: t + ms, fn, id }); return id; },
      clearTimer: (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); },
    };
    const out: { messageId?: string; blockIndex: number; text: string }[] = [];
    const c = new DeltaCoalescer((d) => out.push(d), clock, 100);
    const advance = (ms: number) => { t += ms; for (const x of [...timers].filter((x) => x.at <= t)) { timers.splice(timers.indexOf(x), 1); x.fn(); } };
    return { c, out, advance };
  }
  it('emits the first delta at once and concatenates the rest within the window', () => {
    const { c, out, advance } = rig();
    c.observe({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1' } } });
    c.observe(delta('a')); advance(10);
    c.observe(delta('b')); advance(10);
    c.observe(delta('c'));
    expect(out).toEqual([{ messageId: 'msg_1', blockIndex: 0, text: 'a' }]);
    advance(100);
    expect(out).toHaveLength(2);
    expect(out[1].text).toBe('bc');
  });
  it('never exceeds ~10 events per second', () => {
    const { c, out, advance } = rig();
    for (let i = 0; i < 200; i++) { c.observe(delta('x')); advance(5); } // 1 s of 200 deltas/s
    advance(100);
    expect(out.length).toBeLessThanOrEqual(11);
    expect(out.map((d) => d.text).join('').length).toBe(200);
  });
  it('ignores sidechain events and cancel drops what is buffered', () => {
    const { c, out, advance } = rig();
    c.observe(delta('main'));
    c.observe(delta('side', { parent_tool_use_id: 'toolu_9' }));
    c.observe(delta('more'));
    c.cancel(); advance(500);
    expect(out.map((d) => d.text)).toEqual(['main']);
  });
});

describe('manager: live deltas are transient', () => {
  it('reaches subscribers but is never buffered for replay or written to the state dir', async () => {
    const { mkdtempSync, readdirSync, readFileSync, statSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { SessionManager } = await import('../server/manager.js');
    const dir = mkdtempSync(join(tmpdir(), 'x056-delta-'));
    const mgr = new SessionManager({ stateDir: join(dir, 'state'), workspaceRoot: dir });
    const live: string[] = [];
    mgr.subscribe((e) => live.push(e.kind));
    (mgr as unknown as { emitTransient(k: string, d: Record<string, unknown>): void }).emitTransient('assistant_delta', { sessionId: 's', text: 'SECRET-DELTA' });
    expect(live).toEqual(['assistant_delta']);
    const replay: string[] = [];
    mgr.subscribe((e) => replay.push(e.kind), 0);
    expect(replay).toEqual([]);
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
    for (const f of walk(dir)) expect(readFileSync(f, 'utf8')).not.toContain('SECRET-DELTA');
  });
});

describe('the pool keeps deltas out of the turn sink', () => {
  function rig() {
    const spawned: { stdout: EventEmitter; written: string[] }[] = [];
    const p = new PersistentTurns({ spawnFn: () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stdin: object; kill: () => void };
      child.stdout = new EventEmitter();
      const written: string[] = [];
      child.stdin = { write: (s: string) => { written.push(s); }, destroyed: false, writableEnded: false };
      child.kill = () => child.emit('close', null, 'SIGKILL');
      spawned.push({ stdout: child.stdout, written });
      return child as never;
    } });
    return { p, spawned };
  }
  it('routes stream_event to onDelta only, still counts as output', async () => {
    const { p, spawned } = rig();
    const turnEvents: unknown[] = [], deltas: unknown[] = [], idle: unknown[] = [];
    const h = p.startTurn({ ...base, onEvent: (e) => turnEvents.push(e), onDelta: (e) => deltas.push(e), onIdleEvent: (e) => idle.push(e) });
    const send = (e: unknown) => spawned[0].stdout.emit('data', Buffer.from(JSON.stringify(e) + '\n'));
    send(delta('hello'));
    send({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } });
    send({ type: 'result', result: 'hello' });
    await h.done;
    expect(deltas).toHaveLength(1);
    expect(turnEvents.map((e) => (e as { type: string }).type)).toEqual(['assistant', 'result']);
    // out of turn: still not the idle sink (the limit watcher)
    send(delta('late'));
    expect(idle).toHaveLength(0);
    expect(deltas).toHaveLength(2);
    expect(p.workingSessions().length).toBe(1);
    p.shutdown();
  });
});
