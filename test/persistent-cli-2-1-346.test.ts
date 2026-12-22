import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PersistentTurns } from '../src/persistent.js';
import { ClaudeTransport } from '../src/persistent-transport.js';
import { CodexTransport } from '../src/persistent-codex.js';
import { CLAUDE_ACCOUNT_DIALOG_ENV, accountSwitchArgs, claudeSpawnEnv, oneShotClaudeArgs, isKeepAliveLine, startTurn, type TurnOptions } from '../src/turn.js';

/** Claude Code 2.1.333 (keep_alive lines) and 2.1.341 (account-switch dialog). */

function fakeCli() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter; stdin: { write: (s: string) => void }; kill: (s?: string) => void; pid?: number;
  };
  child.stdout = new EventEmitter();
  child.stdin = { write: () => {}, destroyed: false, writableEnded: false } as never;
  child.kill = () => { child.emit('close', null, 'SIGKILL'); };
  return {
    child,
    raw: (s: string) => child.stdout.emit('data', Buffer.from(s)),
    emit: (e: unknown) => child.stdout.emit('data', Buffer.from(JSON.stringify(e) + '\n')),
  };
}

const turn = (over: Partial<TurnOptions> = {}): TurnOptions => ({
  configDir: '/cfg/a', cwd: '/work', sessionId: 's1', mode: 'new', prompt: 'hello', onEvent: () => {}, ...over,
});

function withoutDialogEnv<T>(fn: () => T): T {
  const saved = process.env[CLAUDE_ACCOUNT_DIALOG_ENV];
  delete process.env[CLAUDE_ACCOUNT_DIALOG_ENV];
  try { return fn(); } finally { if (saved !== undefined) process.env[CLAUDE_ACCOUNT_DIALOG_ENV] = saved; }
}

describe('account switch (CLI 2.1.341): every Claude spawn may continue another account\'s session', () => {
  it('claudeSpawnEnv defaults the variable and sets the config dir', () => {
    const env = claudeSpawnEnv('/cfg/b', { PATH: '/bin' });
    expect(env).toMatchObject({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1', CLAUDE_CONFIG_DIR: '/cfg/b', PATH: '/bin' });
  });

  it('the persistent transport carries it even when process.env lacks it, and not in argv or identity', () => {
    withoutDialogEnv(() => {
      const t = new ClaudeTransport();
      const spec = t.spawnSpec(turn({ mode: 'resume' }));
      expect(spec.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG).toBe('1');
      expect(spec.env.CLAUDE_CONFIG_DIR).toBe('/cfg/a');
      expect(spec.args.join(' ')).not.toMatch(/ACCOUNT_DIALOG/);
      expect(t.identity(turn())).not.toMatch(/ACCOUNT_DIALOG/);
    });
  });

  it('the pool spawns with it', () => {
    withoutDialogEnv(() => {
      const envs: NodeJS.ProcessEnv[] = [];
      const p = new PersistentTurns({ spawnFn: (_b, _a, _c, env) => { envs.push(env); return fakeCli().child as never; } });
      p.startTurn(turn());
      expect(envs[0].CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG).toBe('1');
      p.shutdown();
    });
  });

  it('the one-shot path carries it too, and drops keep_alive lines', async () => {
    // A fake "claude": prints a keep_alive, then a result naming the variable.
    const dir = mkdtempSync(join(tmpdir(), 'x056-fake-claude-'));
    const bin = join(dir, 'claude');
    writeFileSync(bin, '#!/bin/sh\necho \'{"type":"keep_alive"}\'\necho "{\\"type\\":\\"result\\",\\"result\\":\\"$CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG\\"}"\n');
    chmodSync(bin, 0o755);
    try {
      const events: Record<string, unknown>[] = [];
      const h = withoutDialogEnv(() => startTurn(turn({ claudePath: bin, cwd: dir, onEvent: (e) => events.push(e as Record<string, unknown>) })));
      expect(await h.done).toMatchObject({ code: 0 });
      expect(events).toEqual([{ type: 'result', result: '1' }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('--allow-account-switch (CLI 2.1.347+): on a resume only, with a kill switch', () => {
  const withSwitch = <T>(v: string | undefined, fn: () => T): T => {
    const saved = process.env.X056_ALLOW_ACCOUNT_SWITCH;
    if (v === undefined) delete process.env.X056_ALLOW_ACCOUNT_SWITCH; else process.env.X056_ALLOW_ACCOUNT_SWITCH = v;
    try { return fn(); } finally { if (saved === undefined) delete process.env.X056_ALLOW_ACCOUNT_SWITCH; else process.env.X056_ALLOW_ACCOUNT_SWITCH = saved; }
  };

  it('persistent transport: present with --resume, absent with --session-id', () => {
    withSwitch(undefined, () => {
      const t = new ClaudeTransport();
      const r = t.spawnSpec(turn({ mode: 'resume' })).args;
      expect(r).toContain('--allow-account-switch');
      expect(r.slice(-2)).toEqual(['--resume', 's1']);
      expect(t.spawnSpec(turn({ mode: 'new' })).args).not.toContain('--allow-account-switch');
      expect(t.identity(turn({ mode: 'resume' }))).toBe(t.identity(turn({ mode: 'new' })));
    });
  });

  it('one-shot: present with --resume, absent with --session-id', () => {
    const r = oneShotClaudeArgs(turn({ mode: 'resume' }), {});
    expect(r).toContain('--allow-account-switch');
    expect(r.slice(-4)).toEqual(['--resume', 's1', '--', 'hello']);
    expect(oneShotClaudeArgs(turn({ mode: 'new' }), {})).not.toContain('--allow-account-switch');
  });

  it('X056_ALLOW_ACCOUNT_SWITCH=off omits it on both paths', () => {
    expect(accountSwitchArgs('resume', { X056_ALLOW_ACCOUNT_SWITCH: 'off' })).toEqual([]);
    expect(oneShotClaudeArgs(turn({ mode: 'resume' }), { X056_ALLOW_ACCOUNT_SWITCH: 'OFF' })).not.toContain('--allow-account-switch');
    withSwitch('off', () => {
      expect(new ClaudeTransport().spawnSpec(turn({ mode: 'resume' })).args).not.toContain('--allow-account-switch');
    });
    expect(accountSwitchArgs('resume', {})).toEqual(['--allow-account-switch']);
  });
});

describe('keep_alive lines (CLI 2.1.333) are not output', () => {
  it('recognises the line', () => {
    expect(isKeepAliveLine('{"type":"keep_alive"}')).toBe(true);
    expect(isKeepAliveLine('{"uuid":"u","type":"keep_alive","session_id":"s"}')).toBe(true);
    expect(isKeepAliveLine('{"type":"assistant","message":{"content":[{"type":"text","text":"keep_alive"}]}}')).toBe(false);
  });

  it('does not bump lastOutput, keep an idle process working, or reach the turn or idle sinks', async () => {
    let t = 1000;
    const clis: ReturnType<typeof fakeCli>[] = [];
    const p = new PersistentTurns({ now: () => t, workingGraceMs: 100, spawnFn: () => { const c = fakeCli(); clis.push(c); return c.child as never; } });
    const toTurn: { type?: unknown }[] = [];
    const toIdle: { type?: unknown }[] = [];
    const h = p.startTurn(turn({ onEvent: (e) => toTurn.push(e as never), onIdleEvent: (e) => toIdle.push(e as never) }));
    clis[0].emit({ type: 'keep_alive' });
    clis[0].emit({ type: 'result', result: 'done' });
    await h.done;
    expect(toTurn.map((e) => e.type)).toEqual(['result']);

    // Idle now. Past the grace, keep_alives (whole, split, extra fields) must
    // not make it look working again.
    t += 500;
    expect(p.workingSessions()).toEqual([]);
    const before = t;
    t += 10;
    clis[0].emit({ type: 'keep_alive' });
    clis[0].raw('{"type":"keep_al');
    t += 10;
    clis[0].raw('ive","uuid":"x"}\n');
    clis[0].emit({ uuid: 'y', type: 'keep_alive' });
    expect(p.workingSessions()).toEqual([]);
    expect(toIdle).toEqual([]);

    // A real line still counts.
    clis[0].emit({ type: 'system', subtype: 'status' });
    expect(p.workingSessions()).toEqual([{ sessionId: 's1', busy: false, lastOutput: t }]);
    expect(t).toBeGreaterThan(before);
    expect(toIdle.map((e) => e.type)).toEqual(['system']);
    p.shutdown();
  });

  it('the transport drops it even if handed one', () => {
    const t = new ClaudeTransport();
    expect(t.ingest({ buf: '', ext: {} }, '{"type":"keep_alive"}')).toEqual({ events: [], turnEnded: false });
  });
});

describe('codex 0.176+: approvals route to the user by default', () => {
  it('thread/start AND thread/resume both send approvalPolicy never + danger-full-access', () => {
    for (const mode of ['new', 'resume'] as const) {
      const lines: string[] = [];
      new CodexTransport().open({ buf: '', ext: {} }, turn({ mode, sessionId: 'thr_1' }), (l) => lines.push(l));
      const thread = lines.map((l) => JSON.parse(l)).find((m) => m.method === (mode === 'new' ? 'thread/start' : 'thread/resume'));
      expect(thread.params).toMatchObject({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
    }
  });

  it('an unknown app-server notification (new event types) is dropped, not an error', () => {
    const t = new CodexTransport();
    const st = { buf: '', ext: {} };
    t.open(st, turn(), () => {});
    expect(t.ingest(st, JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/phase', params: { threadId: 't', phase: 'final' } })))
      .toMatchObject({ events: [], turnEnded: false });
  });
});
