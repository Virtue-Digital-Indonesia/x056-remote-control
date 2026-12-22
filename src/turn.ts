import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { RawEvent } from './types.js';
import { partialMessagesEnabled, permissionPromptsArgs } from './stream-delta.js';

export interface TurnExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: string;
  /** The last line the CLI wrote to stderr (forwarded to the gateway's own
   *  stderr as before), for a failure the stream did not explain. */
  stderr?: string;
}

/** Keeps the tail of a child's stderr while forwarding every byte to ours. */
export class StderrTail {
  private text = '';
  push(d: Buffer | string): void {
    try { process.stderr.write(d); } catch { /* never break the turn */ }
    this.text = (this.text + d.toString()).slice(-4096);
  }
  reset(): void { this.text = ''; }
  /** The last non-empty line, cut to 500 chars. */
  lastLine(): string | undefined {
    const lines = this.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines[lines.length - 1].slice(0, 500) : undefined;
  }
}

export interface TurnHandle {
  kill(): void;
  interrupt(): void;
  done: Promise<TurnExit>;
}

export interface TurnOptions {
  /** Legacy override for the Claude binary path (kept for existing callers). */
  claudePath?: string;
  /** Generic override for the CLI binary path (used by any adapter). */
  binPath?: string;
  configDir: string;
  cwd: string;
  /** The id the CLI is given: `--session-id`/`--resume` for Claude; for Codex
   *  the THREAD id on a resume, and the gateway's id on a new turn (ignored --
   *  Codex assigns its own). So for Codex this changes after the first turn. */
  sessionId: string;
  /** The gateway's own conversation id, the same on every turn. What a
   *  persistent process is keyed and looked up by -- keying on `sessionId`
   *  gave every Codex conversation a second process on its second turn, which
   *  the first still held: "thread already has an active writer". */
  conversationId?: string;
  mode: 'new' | 'resume';
  prompt: string;
  model?: string;
  effort?: string;
  /** Codex service tier for THIS turn (the Speed switch). Not process identity: it rides on every turn/start. */
  speed?: 'fast' | 'ultrafast';
  /** Claude Code's advisor model (`--advisor`), consulted by the main model at
   *  decision points. Claude only; Codex ignores it. */
  advisor?: string;
  /** Session-scoped subagents, as the JSON `--agents` takes. Claude only. */
  subagents?: string;
  /** Extra config for the Codex thread (merged into thread/start `config`).
   *  Codex only; the agent team sets its subagents' effort here. */
  codexConfig?: Record<string, unknown>;
  /** Tools the session may not use (`--disallowedTools`), e.g. the Bot's
   *  `Bash`, `Edit`, `mcp__x056__commit_project_file`. Claude only, and part of
   *  the persistent process identity; Codex ignores it. Absent or empty = no
   *  flag and today's identity, byte for byte. */
  disallowedTools?: string[];
  appendSystemPrompt?: string;
  /** The gateway's MCP bridge (scripts/x056-mcp.mjs), giving the session tools
   *  to read/message OTHER conversations and projects through the gateway. Each
   *  adapter wires it its own way: claude takes a --mcp-config file, codex takes
   *  -c mcp_servers.* overrides built from the command/args/env pieces. */
  mcp?: { configPath: string; command: string; args: string[]; env: Record<string, string> };
  onEvent: (e: RawEvent) => void;
  /**
   * Events produced OUTSIDE a turn — only possible with a persistent session,
   * where a finishing background task can wake the model after `result`.
   *
   * Deliberately separate from onEvent: those events must reach the UI, but must
   * NOT reach the failover classifier, which is scoped to a turn and would act on
   * a limit verdict for a turn that has already ended. The one-shot path never
   * calls this — its process is gone by then.
   */
  onIdleEvent?: (e: RawEvent) => void;
  /** Live `stream_event` partials (Claude `--include-partial-messages`). They go ONLY here: never to onEvent / onIdleEvent, so the failover classifier, metrics and tap never see them. */
  onDelta?: (e: RawEvent) => void;
  /** Lifecycle only; never enters transcript/classification. */
  onProviderActivity?: (state: { active: boolean; parentActive: boolean; agents: number; tasks: number }) => void;
}

/**
 * Spawn a CLI that streams NDJSON on stdout, parsing each `{...}` line into a
 * RawEvent. The spawn + line-parse + exit plumbing is identical across agent
 * CLIs (claude, codex) — only the argv and the per-account env var differ — so
 * each provider adapter builds those and delegates the rest here.
 */
/**
 * Claude Code 2.1.333 writes `keep_alive` lines into stream-json output (shape
 * not documented in this repo; assumed `{"type":"keep_alive", ...}`). They are
 * transport noise, never session content: counted as output they would make
 * an idle persistent process look "working" forever (violet spinner, no
 * eviction, the deployer never sees idle). Every Claude stream reader drops
 * them. Cheap on the hot path: only a short line naming keep_alive is parsed.
 */
export function isKeepAliveEvent(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { type?: unknown }).type === 'keep_alive';
}

export function isKeepAliveLine(line: string): boolean {
  if (line.length > 1024 || !line.includes('keep_alive')) return false;
  try { return isKeepAliveEvent(JSON.parse(line)); } catch { return false; }
}

/** A partial line still being buffered: true when it already reads as the start
 *  of a keep_alive, so its arrival is not taken for output either. */
export function looksLikeKeepAlivePrefix(partial: string): boolean {
  if (partial.length > 1024) return false;
  const p = partial.replace(/\s+/g, '');
  const k = '{"type":"keep_alive"';
  return k.startsWith(p) || p.startsWith(k);
}

export function spawnJsonlTurn(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onEvent: (e: RawEvent) => void,
): TurnHandle {
  // detached:true puts the turn in its OWN process group so kill() can take out
  // the whole tree. This matters for codex: its `codex` entrypoint is a Node
  // wrapper that spawns the real native binary as a child and forwards
  // SIGINT/SIGTERM/SIGHUP — but SIGKILL is uncatchable, so SIGKILLing just the
  // wrapper ORPHANED the native process, which kept running the task (observed
  // live: a "stopped" turn still executing minutes later with PPID 1). Claude
  // is a single process either way, so group-kill only widens the blast to its
  // own tool subprocesses — exactly what "stop this turn" should kill anyway.
  // stderr is piped (and forwarded) rather than inherited so its last line can
  // explain a failure: "No conversation found with session ID: ..." went only
  // to the container log, and the turn failed as "exit code 1".
  const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const stderr = new StderrTail();
  child.stderr?.on('data', (d: Buffer) => stderr.push(d));

  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim().startsWith('{')) return;
    try {
      const e = JSON.parse(line) as RawEvent;
      if (isKeepAliveEvent(e)) return;
      onEvent(e);
    } catch {
      // partial/garbled line — ignore
    }
  });

  const done = new Promise<TurnExit>((resolve) => {
    child.on('error', (err) => resolve({ code: null, signal: null, spawnError: err.message }));
    child.on('close', (code, signal) => { const line = stderr.lastLine(); resolve({ code, signal, ...(line ? { stderr: line } : {}) }); });
  });

  const killGroup = (): void => {
    // Negative pid = the whole process group (wrapper + native + running tools).
    try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
    catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  };

  return {
    kill: killGroup,
    // Interrupt stays targeted at the entry process: claude handles SIGINT
    // itself, and codex's wrapper forwards it — a group-wide SIGINT would
    // double-deliver to the native binary (second SIGINT = force quit in many
    // CLIs), breaking the graceful drain semantics this exists for.
    interrupt: () => { try { child.kill('SIGINT'); } catch { /* already gone */ } },
    done,
  };
}


/** The deny list as the CLI is given it: trimmed, empties and duplicates dropped,
 *  first occurrence order kept. Empty = no flag at all. */
export function normalizeDisallowedTools(list: string[] | undefined): string[] {
  const out: string[] = [];
  for (const t of list ?? []) {
    const v = typeof t === 'string' ? t.trim() : '';
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * `--disallowedTools A,B,C` as ONE comma-joined value, or nothing.
 *
 * The CLI declares the option variadic (`<tools...>`), so it would also take
 * any non-dash argument after it. Both Claude builders therefore place these
 * two elements IMMEDIATELY before `--session-id` / `--resume`, which is always
 * present and always starts with `--`: the parser stops there, so neither the
 * session id nor the positional prompt (one-shot, after `--`) can be swallowed.
 */
export function disallowedToolsArgs(list: string[] | undefined): string[] {
  const tools = normalizeDisallowedTools(list);
  return tools.length ? ['--disallowedTools', tools.join(',')] : [];
}

/**
 * Claude Code 2.1.341 made `claude -p` stop before continuing a session that
 * another account (or API key) started, unless `--allow-account-switch` or
 * `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`. Failover is exactly that: `--resume
 * <id>` under the next account's CLAUDE_CONFIG_DIR over the shared projects/
 * tree. So every Claude spawn carries the variable. It goes in the ENV, never
 * argv: argv is the persistent process's identity, and a new flag there would
 * respawn every conversation. The Dockerfile sets it too; this default makes a
 * non-Docker run behave the same. An explicit value in `base` wins.
 */
export const CLAUDE_ACCOUNT_DIALOG_ENV = 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG';

/**
 * What the `opus` and `sonnet` aliases mean on every Claude process the gateway
 * starts. The CLI resolves an alias itself, and one process on CLI 2.1.354 (the
 * first on its account after the update, 2026-12-22) resolved `opus` to
 * claude-opus-5-5 for its whole life, workers included, while the panel said
 * Opus 5.6. The cause was not reproduced; these are the CLI's documented
 * variables for pinning an alias, and they reach subagents and `--advisor` too.
 * A full id (`claude-opus-5-5`) is not an alias and still runs as asked. ENV
 * only, so process identity is unchanged; an explicit value in `base` wins.
 * Bump these with the panel's labels (test/claude-model-pins.test.ts).
 */
export const CLAUDE_ALIAS_PINS = {
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-6',
} as const;

export function claudeSpawnEnv(configDir: string, base: NodeJS.ProcessEnv = process.env, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { [CLAUDE_ACCOUNT_DIALOG_ENV]: '1', ...CLAUDE_ALIAS_PINS, ...base, ...extra, CLAUDE_CONFIG_DIR: configDir };
}

/**
 * `--allow-account-switch` on a RESUME only (2026-12-22). CLI 2.1.347+ shows
 * the account-switch prompt in more cases, and this flag (since 2.1.341) is
 * the documented `-p` override; the env above stays as a second guard. A new
 * session (`--session-id`) has nothing to switch from, so it never gets it.
 * Kill switch: `X056_ALLOW_ACCOUNT_SWITCH=off`.
 *
 * argv is what a persistent process was spawned with, and the pool key
 * (`ClaudeTransport.identity`) does NOT include this flag or the mode, so it
 * never causes a respawn by itself: a process spawned before this change just
 * runs without it until its next respawn (a deploy restarts all of them).
 */
export function accountSwitchArgs(mode: TurnOptions['mode'], env: NodeJS.ProcessEnv = process.env): string[] {
  if (mode !== 'resume') return [];
  if ((env.X056_ALLOW_ACCOUNT_SWITCH ?? '').trim().toLowerCase() === 'off') return [];
  return ['--allow-account-switch'];
}

export function oneShotClaudeArgs(opts: TurnOptions, env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    ...permissionPromptsArgs(env),
    ...(partialMessagesEnabled(env) ? ['--include-partial-messages'] : []),
    ...(opts.appendSystemPrompt ? ['--append-system-prompt', opts.appendSystemPrompt] : []),
    // Extra MCP config MERGES with the session's own servers (no --strict-mcp-config).
    ...(opts.mcp ? ['--mcp-config', opts.mcp.configPath] : []),
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.effort ? ['--effort', opts.effort] : []),
    ...(opts.advisor ? ['--advisor', opts.advisor] : []),
    ...(opts.subagents ? ['--agents', opts.subagents] : []),
    ...accountSwitchArgs(opts.mode, env),
    // Variadic: must be followed by a `--flag` (the session flag below).
    ...disallowedToolsArgs(opts.disallowedTools),
    ...(opts.mode === 'new' ? ['--session-id', opts.sessionId] : ['--resume', opts.sessionId]),
    // `--` ends option parsing so a prompt beginning with '-' (e.g. a markdown
    // bullet list) is taken as the positional prompt, not an unknown flag.
    '--',
    opts.prompt,
  ];
}

export function startTurn(opts: TurnOptions): TurnHandle {
  const args = oneShotClaudeArgs(opts);
  const partials = partialMessagesEnabled();
  return spawnJsonlTurn(
    opts.claudePath ?? opts.binPath ?? 'claude',
    args,
    opts.cwd,
    claudeSpawnEnv(opts.configDir),
    partials ? (e) => { if (e.type === 'stream_event') { try { opts.onDelta?.(e); } catch { /* never break the stream */ } } else opts.onEvent(e); } : opts.onEvent,
  );
}
