// GET /api/tasks/usage: is the task list being used? Cheap and bounded: the
// last 8 MB of events.jsonl (turn_started / turn_completed / turn_failed and
// task_nudge rows) and the conversation_task_events table.
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { gatewayDb } from './gateway-db.js';

export const USAGE_TAIL_BYTES = 8 * 1024 * 1024;

export interface ConversationRef { projectId: string; sessionId: string; title?: string }
export interface TaskUsageRow { projectId: string; sessionId: string; title: string; turns: number; taskEvents: number; nudges: number }
export interface TaskUsage {
  sinceHours: number; since: string;
  turns: number; turnsWithTaskActivity: number; conversationsWithTasks: number; nudges: number;
  byConversation: TaskUsageRow[];
}

function tailLines(file: string, bytes: number): string[] {
  if (!existsSync(file)) return [];
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    let off = 0;
    while (off < buf.length) { const n = readSync(fd, buf, off, buf.length - off, start + off); if (n <= 0) break; off += n; }
    const lines = buf.subarray(0, off).toString('utf8').split('\n');
    if (start > 0) lines.shift(); // a partial first line
    return lines;
  } finally { closeSync(fd); }
}

/**
 * A turn is turn_started (the first one while none is open for that session:
 * a failover starts another) up to turn_completed / turn_failed, or now if
 * still open. A turn "with task activity" had a conversation_task_events row
 * for its conversation written inside that window. Only conversations in
 * `conversations` are counted (events.jsonl turn rows carry no projectId).
 */
export function taskUsage(stateDir: string, conversations: ConversationRef[], sinceHours = 24, now = Date.now(), tailBytes = USAGE_TAIL_BYTES): TaskUsage {
  const hours = Number.isFinite(sinceHours) && sinceHours > 0 ? Math.min(sinceHours, 24 * 30) : 24;
  const sinceMs = now - hours * 3600_000;
  const since = new Date(sinceMs).toISOString();
  const bySid = new Map(conversations.map((c) => [c.sessionId, c]));
  const turns = new Map<string, { start: number; end: number }[]>();
  const open = new Map<string, number>();
  const nudges = new Map<string, number>();
  for (const line of tailLines(join(stateDir, 'events.jsonl'), tailBytes)) {
    if (!line || (!line.includes('"turn_') && !line.includes('"task_nudge"'))) continue;
    let r: Record<string, unknown>;
    try { r = JSON.parse(line); } catch { continue; }
    const sid = typeof r.sessionId === 'string' ? r.sessionId : '';
    const at = Date.parse(String(r.ts ?? ''));
    if (!sid || !bySid.has(sid) || !Number.isFinite(at)) continue;
    if (r.type === 'turn_started') { if (!open.has(sid)) open.set(sid, at); }
    else if (r.type === 'turn_completed' || r.type === 'turn_failed') {
      const start = open.get(sid);
      if (start === undefined) continue;
      open.delete(sid);
      if (start >= sinceMs) (turns.get(sid) ?? turns.set(sid, []).get(sid)!).push({ start, end: at });
    } else if (r.type === 'task_nudge' && at >= sinceMs) nudges.set(sid, (nudges.get(sid) ?? 0) + 1);
  }
  for (const [sid, start] of open) if (start >= sinceMs) (turns.get(sid) ?? turns.set(sid, []).get(sid)!).push({ start, end: now });

  const taskAt = new Map<string, number[]>();
  try {
    const rows = gatewayDb(stateDir).prepare('SELECT session_id, at FROM conversation_task_events WHERE at >= ?').all(since) as { session_id: string; at: string }[];
    for (const row of rows) {
      if (!bySid.has(row.session_id)) continue;
      const t = Date.parse(row.at);
      if (Number.isFinite(t)) (taskAt.get(row.session_id) ?? taskAt.set(row.session_id, []).get(row.session_id)!).push(t);
    }
  } catch { /* no task tables yet: no task activity */ }

  let turnCount = 0, withTasks = 0, nudgeCount = 0;
  const out: TaskUsageRow[] = [];
  for (const sid of new Set([...turns.keys(), ...taskAt.keys(), ...nudges.keys()])) {
    const c = bySid.get(sid)!;
    const ts = turns.get(sid) ?? [], events = taskAt.get(sid) ?? [], n = nudges.get(sid) ?? 0;
    turnCount += ts.length; nudgeCount += n;
    withTasks += ts.filter((t) => events.some((e) => e >= t.start && e <= t.end)).length;
    out.push({ projectId: c.projectId, sessionId: sid, title: c.title || 'Conversation', turns: ts.length, taskEvents: events.length, nudges: n });
  }
  out.sort((a, b) => b.turns - a.turns || b.taskEvents - a.taskEvents);
  return { sinceHours: hours, since, turns: turnCount, turnsWithTaskActivity: withTasks, conversationsWithTasks: [...taskAt.values()].filter((v) => v.length).length, nudges: nudgeCount, byConversation: out };
}
