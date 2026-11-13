import type { RawEvent } from './types.js';

/**
 * Live token streaming (Claude `--include-partial-messages`).
 *
 * The CLI then emits `stream_event` lines wrapping the API's raw stream. Only
 * the MAIN thread's text deltas matter here: a subagent's events carry
 * `parent_tool_use_id`, and tool-input / thinking deltas are not shown.
 * Deltas are live-only: never journalled, never classified.
 */

export const PARTIAL_MESSAGES_ENV = 'X056_PARTIAL_MESSAGES';
export const PERMISSION_PROMPTS_ENV = 'X056_PERMISSION_PROMPTS';

/** Default on; `off` omits `--include-partial-messages` and the whole path. */
export function partialMessagesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[PARTIAL_MESSAGES_ENV] ?? '').trim().toLowerCase() !== 'off';
}

/** `--permission-prompts none` unless `X056_PERMISSION_PROMPTS=off`. */
export function permissionPromptsArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env[PERMISSION_PROMPTS_ENV] ?? '').trim().toLowerCase() === 'off' ? [] : ['--permission-prompts', 'none'];
}

export interface TextDelta { messageId?: string; blockIndex: number; text: string }

/** The main-thread text delta of a stream_event, or null. `messageId` comes from message_start. */
export function textDeltaOf(e: RawEvent): TextDelta | { start: string } | null {
  if (e.type !== 'stream_event' || e.parent_tool_use_id || e.isSidechain === true) return null;
  const ev = e.event as { type?: string; index?: unknown; delta?: { type?: string; text?: unknown }; message?: { id?: unknown } } | undefined;
  if (!ev) return null;
  if (ev.type === 'message_start') return typeof ev.message?.id === 'string' ? { start: ev.message.id } : null;
  if (ev.type !== 'content_block_delta' || ev.delta?.type !== 'text_delta' || typeof ev.delta.text !== 'string' || !ev.delta.text) return null;
  return { blockIndex: typeof ev.index === 'number' ? ev.index : 0, text: ev.delta.text };
}

export interface CoalescerClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
}

const realClock: CoalescerClock = { now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (t) => clearTimeout(t as NodeJS.Timeout) };

/** Concatenates text deltas, emitting at most one event per `windowMs` (default 100 ms, ~10/s). */
export class DeltaCoalescer {
  private messageId: string | undefined;
  private pending: { blockIndex: number; text: string } | null = null;
  private lastEmit = -Infinity;
  private timer: unknown = null;

  constructor(private readonly out: (d: { messageId?: string; blockIndex: number; text: string }) => void, private readonly clock: CoalescerClock = realClock, private readonly windowMs = 100) {}

  /** Feed one raw event; anything that is not a main-thread text delta is ignored. */
  observe(e: RawEvent): void {
    const d = textDeltaOf(e);
    if (!d) return;
    if ('start' in d) { this.flush(); this.messageId = d.start; return; }
    if (this.pending && this.pending.blockIndex !== d.blockIndex) this.flush();
    this.pending = this.pending ? { blockIndex: d.blockIndex, text: this.pending.text + d.text } : { blockIndex: d.blockIndex, text: d.text };
    const wait = this.lastEmit + this.windowMs - this.clock.now();
    if (wait <= 0) this.flush();
    else if (this.timer === null) this.timer = this.clock.setTimer(() => { this.timer = null; this.flush(); }, wait);
  }

  flush(): void {
    if (this.timer !== null) { this.clock.clearTimer(this.timer); this.timer = null; }
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.lastEmit = this.clock.now();
    this.out({ ...(this.messageId ? { messageId: this.messageId } : {}), blockIndex: p.blockIndex, text: p.text });
  }

  /** Drop what is buffered (the real message arrived, or the turn ended). */
  cancel(): void {
    if (this.timer !== null) { this.clock.clearTimer(this.timer); this.timer = null; }
    this.pending = null;
  }
}
