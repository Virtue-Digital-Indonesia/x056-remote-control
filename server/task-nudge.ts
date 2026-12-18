// The in-turn task list reminder (gateway-enforced). A per-turn line and a
// system-note line are still only asks; this watches the running turn and,
// when it has taken TASK_NUDGE_AFTER main-thread tool calls without touching
// the task list, steers ONE reminder into that turn. The manager owns the
// steer (not human: no relay reset, no question close) and the quiet chat line.
import type { RawEvent } from '../src/types.js';
import { TASK_NUDGE_PREFIX } from '../src/message-sender.js';

export const TASK_NUDGE_AFTER = 8;
export const TASK_NUDGE_TEXT = `${TASK_NUDGE_PREFIX}This turn has taken ${TASK_NUDGE_AFTER} steps without touching the task list. Put what you are working on there (task_add), mark it in_progress, and mark it done when it is finished. Then carry on.`;
/** The quiet notice line the owner sees in the chat instead of the steer. */
export const TASK_NUDGE_NOTICE = 'Reminded the agent to use the task list';

/** Kill switch: X056_TASK_NUDGE=off. */
export function taskNudgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.X056_TASK_NUDGE ?? '').toLowerCase() !== 'off';
}

const CLAUDE_TASK_TOOL = /^mcp__x056__task_[a-z_]+$/;
// The main-thread steps counted for Codex (child threads are filtered out by
// the transport before they reach the turn's stream).
const CODEX_STEP_ITEMS = new Set(['command_execution', 'mcp_tool_call', 'file_change']);

/**
 * Counts one turn's main-thread tool calls. Claude: `tool_use` blocks of
 * assistant events with no `parent_tool_use_id` (a subagent's calls carry
 * one), deduped by block id. Codex: completed command / MCP / file-change
 * items. A `task_*` call of the x056 server disarms it; otherwise `onNudge`
 * fires once, when the count reaches `after`.
 */
export class TaskNudgeWatcher {
  private steps = 0;
  private touched = false;
  private fired = false;
  private seen = new Set<string>();

  constructor(private readonly provider: 'claude' | 'codex' | string, private readonly onNudge: (steps: number) => void, private readonly after = TASK_NUDGE_AFTER) {}

  get done(): boolean { return this.fired || this.touched; }

  observe(e: RawEvent): void {
    if (this.done) return;
    const ev = e as Record<string, unknown>;
    if (this.provider === 'codex') {
      if (ev.type !== 'item.completed') return;
      const it = (ev.item ?? {}) as Record<string, unknown>;
      const type = String(it.type ?? '');
      if (!CODEX_STEP_ITEMS.has(type)) return;
      if (type === 'mcp_tool_call' && String(it.server ?? '') === 'x056' && /^task_/.test(String(it.tool ?? ''))) { this.touched = true; return; }
      this.step();
      return;
    }
    if (ev.type !== 'assistant' || ev.parent_tool_use_id) return;
    const content = ((ev.message as { content?: unknown } | undefined)?.content ?? []) as unknown;
    if (!Array.isArray(content)) return;
    for (const b of content as { type?: string; name?: string; id?: string }[]) {
      if (!b || b.type !== 'tool_use') continue;
      if (b.id) { if (this.seen.has(b.id)) continue; this.seen.add(b.id); }
      if (CLAUDE_TASK_TOOL.test(String(b.name ?? ''))) { this.touched = true; return; }
      this.step();
      if (this.done) return;
    }
  }

  private step(): void {
    this.steps++;
    if (this.steps >= this.after && !this.touched && !this.fired) {
      this.fired = true;
      this.onNudge(this.steps);
    }
  }
}
