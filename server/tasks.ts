// Per-conversation task list (docs/task-list-contract.md). Tables
// `conversation_tasks` and `conversation_task_events` are gateway.sqlite
// migration 10. This module is the store and the per-turn "[Open tasks]"
// block; who may write, events and the needs-you flag live in
// server/tasks.controller.ts.
import { randomBytes } from 'node:crypto';
import { gatewayDb, transaction } from './gateway-db.js';
import { TASK_LINE_PREFIX } from '../src/message-sender.js';

/** Decision 2 (owner, 2026-12-15): may another conversation or the Bot ADD to this list? */
export const TASKS_CROSS_CHAT_ADD = true;
/** Decision 3 (owner, 2026-12-15): done is free; `evidence` stays an optional field.
 *  When true, an agent or delegate marking done must give evidence. */
export const TASKS_DONE_NEEDS_EVIDENCE = false;

export const TASK_STATUSES = ['open', 'in_progress', 'blocked', 'done', 'dropped'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskAction = 'added' | 'updated' | 'started' | 'blocked' | 'done' | 'dropped' | 'reopened' | 'removed';
export type TaskActorKind = 'owner' | 'agent' | 'delegate' | 'conversation' | 'bot';
export interface TaskActor { kind: TaskActorKind; label: string }

export const TASK_LIMIT_ACTIVE = 50;
export const TASK_SHOWN_FINISHED = 200;
export const TASK_BLOCK_ITEMS = 20;
export const TASK_BLOCK_CHARS = 1500;
export const EVIDENCE_REQUIRED_MESSAGE = 'Say what proves it is done in evidence (e.g. tests pass: 48 passed).';

export interface Task {
  id: string; title: string; details: string | null; status: TaskStatus; assignee: string | null;
  blockedReason: string | null; needsOwner: boolean; evidence: string | null;
  addedBy: { kind: TaskActorKind; label: string };
  position: number; createdAt: string; updatedAt: string; startedAt: string | null; doneAt: string | null; revision: number;
  /** listTasks only, for a blocked task: when it last became blocked (from its events; else updatedAt). */
  blockedSince?: string;
}
export type TaskCounts = Record<TaskStatus, number>;

export type TaskErrorCode = 'invalid' | 'evidence_required' | 'task_stale' | 'task_not_found' | 'tasks_read_only' | 'task_limit';
const HTTP: Record<TaskErrorCode, number> = { invalid: 400, evidence_required: 400, task_stale: 409, task_not_found: 404, tasks_read_only: 403, task_limit: 400 };
export class TaskError extends Error {
  readonly status: number;
  constructor(public readonly code: TaskErrorCode, message: string, public readonly task?: Task) {
    super(message);
    this.name = 'TaskError';
    this.status = HTTP[code];
  }
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const toTask = (r: Row): Task => ({
  id: String(r.id), title: String(r.title), details: str(r.details), status: String(r.status) as TaskStatus, assignee: str(r.assignee),
  blockedReason: str(r.blocked_reason), needsOwner: Number(r.needs_owner) === 1, evidence: str(r.evidence),
  addedBy: { kind: (str(r.added_by_kind) ?? 'agent') as TaskActorKind, label: str(r.added_by_label) ?? '' },
  position: Number(r.position), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
  startedAt: str(r.started_at), doneAt: str(r.done_at), revision: Number(r.revision),
});

const ORDER: Record<TaskStatus, number> = { in_progress: 0, blocked: 1, open: 2, done: 3, dropped: 3 };
const isFinished = (s: TaskStatus) => s === 'done' || s === 'dropped';

/** in_progress, blocked, open (each by position), then done/dropped newest first. */
function sortTasks(tasks: Task[]): Task[] {
  return tasks.sort((a, b) => {
    const d = ORDER[a.status] - ORDER[b.status];
    if (d) return d;
    if (isFinished(a.status)) return Date.parse(b.doneAt ?? b.updatedAt) - Date.parse(a.doneAt ?? a.updatedAt) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    return a.position - b.position || Date.parse(a.createdAt) - Date.parse(b.createdAt);
  });
}

export function taskCounts(stateDir: string, pid: string, sid: string): TaskCounts {
  const counts: TaskCounts = { open: 0, in_progress: 0, blocked: 0, done: 0, dropped: 0 };
  const rows = gatewayDb(stateDir).prepare('SELECT status, COUNT(*) AS n FROM conversation_tasks WHERE project_id=? AND session_id=? GROUP BY status').all(pid, sid) as Row[];
  for (const r of rows) if (String(r.status) in counts) counts[String(r.status) as TaskStatus] = Number(r.n);
  return counts;
}

/** The list in one line, for the iPhone's Lock Screen: finished out of all that
 *  still count, and the one in progress. */
export function taskProgress(stateDir: string, pid: string, sid: string): { done: number; total: number; now?: string } {
  const n = taskCounts(stateDir, pid, sid);
  const now = n.in_progress ? gatewayDb(stateDir).prepare("SELECT title FROM conversation_tasks WHERE project_id=? AND session_id=? AND status='in_progress' ORDER BY position, created_at LIMIT 1").get(pid, sid) as Row | undefined : undefined;
  return { done: n.done, total: n.open + n.in_progress + n.blocked + n.done, ...(now ? { now: String(now.title) } : {}) };
}

export function listTasks(stateDir: string, pid: string, sid: string): { tasks: Task[]; counts: TaskCounts; updatedAt: string | null } {
  const db = gatewayDb(stateDir);
  const all = (db.prepare('SELECT * FROM conversation_tasks WHERE project_id=? AND session_id=?').all(pid, sid) as Row[]).map(toTask);
  const blocked = all.filter((t) => t.status === 'blocked');
  if (blocked.length) {
    const since = blockedSinceMap(stateDir, pid, sid, blocked.map((t) => t.id));
    for (const t of blocked) t.blockedSince = since.get(t.id) ?? t.updatedAt;
  }
  const live = sortTasks(all.filter((t) => !isFinished(t.status)));
  const finished = sortTasks(all.filter((t) => isFinished(t.status))).slice(0, TASK_SHOWN_FINISHED);
  const last = db.prepare('SELECT MAX(at) AS at FROM conversation_task_events WHERE project_id=? AND session_id=?').get(pid, sid) as Row | undefined;
  return { tasks: [...live, ...finished], counts: taskCounts(stateDir, pid, sid), updatedAt: str(last?.at) };
}

/** For each id: when the task last moved INTO blocked (a blocked -> blocked
 *  edit of its reason or need keeps the earlier time). */
export function blockedSinceMap(stateDir: string, pid: string, sid: string, ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const rows = gatewayDb(stateDir).prepare(`SELECT task_id, at, detail FROM conversation_task_events WHERE project_id=? AND session_id=? AND task_id IN (${ids.map(() => '?').join(',')}) ORDER BY seq`).all(pid, sid, ...ids) as Row[];
  for (const r of rows) {
    const id = String(r.task_id);
    let d: { from?: unknown; to?: unknown; status?: unknown } = {};
    try { d = JSON.parse(String(r.detail ?? '{}')) ?? {}; } catch { /* no detail */ }
    const to = d.to ?? d.status;
    if (to === 'blocked') { if (d.from !== 'blocked' || !out.has(id)) out.set(id, String(r.at)); }
    else out.delete(id);
  }
  return out;
}

export function getTask(stateDir: string, pid: string, sid: string, id: string): Task | undefined {
  const r = gatewayDb(stateDir).prepare('SELECT * FROM conversation_tasks WHERE id=? AND project_id=? AND session_id=?').get(id, pid, sid) as Row | undefined;
  return r ? toTask(r) : undefined;
}

// ---- validation ----
function text(v: unknown, field: string, max: number, opts: { required?: boolean; oneLine?: boolean } = {}): string | null {
  if (v === undefined) return null;
  if (v === null) { if (opts.required) throw new TaskError('invalid', `${field} is required`); return ''; }
  if (typeof v !== 'string') throw new TaskError('invalid', `${field} must be text`);
  let s = v.trim();
  if (opts.oneLine) s = s.replace(/\s+/g, ' ');
  if (opts.required && !s) throw new TaskError('invalid', `${field} must not be empty`);
  if (s.length > max) throw new TaskError('invalid', `${field} must be at most ${max} characters`);
  return s;
}
const checkStatus = (v: unknown): TaskStatus => {
  if (typeof v !== 'string' || !(TASK_STATUSES as readonly string[]).includes(v)) throw new TaskError('invalid', `status must be one of ${TASK_STATUSES.join(', ')}`);
  return v as TaskStatus;
};

export interface TaskMutation { task: Task; action: TaskAction; counts: TaskCounts; needsFlag: boolean; line?: string }

function logEvent(stateDir: string, task: Pick<Task, 'id'>, pid: string, sid: string, action: TaskAction, actor: TaskActor, detail: Row, at: string): void {
  gatewayDb(stateDir).prepare('INSERT INTO conversation_task_events(task_id, project_id, session_id, at, action, actor, detail) VALUES(?,?,?,?,?,?,?)')
    .run(task.id, pid, sid, at, action, actor.label, JSON.stringify(detail));
}

const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…');

/** The one quiet chat line for started / done / blocked. */
function lineFor(action: TaskAction, t: Task): string | undefined {
  const title = cut(t.title, 120);
  if (action === 'started') return `Task started: ${title}${t.assignee ? ' · ' + cut(t.assignee, 60) : ''}`;
  if (action === 'done') return `Task done: ${title}${t.evidence ? ' · ' + cut(t.evidence, 120) : ''}`;
  if (action === 'blocked') return `Task blocked: ${title}${t.needsOwner ? ' · needs you' : t.blockedReason ? ' · ' + cut(t.blockedReason, 120) : ''}`;
  return undefined;
}

export function addTask(stateDir: string, pid: string, sid: string, input: { title?: unknown; details?: unknown; status?: unknown; assignee?: unknown }, actor: TaskActor, now: () => number = Date.now): TaskMutation {
  const title = text(input.title, 'title', 200, { required: true, oneLine: true });
  if (!title) throw new TaskError('invalid', 'title is required');
  const details = text(input.details, 'details', 2000);
  const assignee = text(input.assignee, 'assignee', 80, { oneLine: true });
  let status: TaskStatus = 'open';
  if (input.status !== undefined) {
    status = checkStatus(input.status);
    if (status !== 'open' && status !== 'in_progress') throw new TaskError('invalid', 'A new task can only start as open or in_progress');
  }
  const db = gatewayDb(stateDir);
  return transaction(db, () => {
    const stats = db.prepare("SELECT COUNT(*) AS n, MAX(position) AS maxPos FROM conversation_tasks WHERE project_id=? AND session_id=? AND status NOT IN ('done','dropped')").get(pid, sid) as Row;
    if (Number(stats.n) >= TASK_LIMIT_ACTIVE) throw new TaskError('task_limit', `This conversation already has ${TASK_LIMIT_ACTIVE} open tasks. Finish or drop some first.`);
    const maxAll = db.prepare('SELECT MAX(position) AS maxPos FROM conversation_tasks WHERE project_id=? AND session_id=?').get(pid, sid) as Row;
    const at = new Date(now()).toISOString();
    const id = randomBytes(4).toString('hex');
    const position = (maxAll.maxPos === null || maxAll.maxPos === undefined ? 0 : Number(maxAll.maxPos)) + 1;
    db.prepare(`INSERT INTO conversation_tasks(id, project_id, session_id, title, details, status, assignee, blocked_reason, needs_owner, evidence, added_by_kind, added_by_label, position, created_at, updated_at, started_at, done_at, revision)
      VALUES(?,?,?,?,?,?,?,NULL,0,NULL,?,?,?,?,?,?,NULL,1)`)
      .run(id, pid, sid, title, details || null, status, assignee || null, actor.kind, actor.label, position, at, at, status === 'in_progress' ? at : null);
    const task = getTask(stateDir, pid, sid, id)!;
    const action: TaskAction = status === 'in_progress' ? 'started' : 'added';
    logEvent(stateDir, task, pid, sid, action, actor, { title, status }, at);
    return { task, action, counts: taskCounts(stateDir, pid, sid), needsFlag: false, line: lineFor(action, task) };
  });
}

export interface UpdateInput {
  id?: unknown; revision?: unknown; title?: unknown; details?: unknown; status?: unknown; assignee?: unknown;
  blockedReason?: unknown; needsOwner?: unknown; evidence?: unknown; position?: unknown;
}

export function updateTask(stateDir: string, pid: string, sid: string, input: UpdateInput, actor: TaskActor, now: () => number = Date.now): TaskMutation {
  if (typeof input.id !== 'string' || !input.id) throw new TaskError('invalid', 'id is required');
  const db = gatewayDb(stateDir);
  return transaction(db, () => {
    const cur = getTask(stateDir, pid, sid, input.id as string);
    if (!cur) throw new TaskError('task_not_found', `No task ${input.id} in this conversation`);
    if (input.revision !== undefined && input.revision !== null) {
      if (!Number.isSafeInteger(input.revision)) throw new TaskError('invalid', 'revision must be an integer');
      if (input.revision !== cur.revision) throw new TaskError('task_stale', 'This task changed since you read it. Re-read it and try again.', cur);
    }
    const title = text(input.title, 'title', 200, { required: true, oneLine: true });
    const details = text(input.details, 'details', 2000);
    const assignee = text(input.assignee, 'assignee', 80, { oneLine: true });
    const blockedReason = text(input.blockedReason, 'blockedReason', 300, { oneLine: true });
    const evidence = text(input.evidence, 'evidence', 500);
    if (input.needsOwner !== undefined && typeof input.needsOwner !== 'boolean') throw new TaskError('invalid', 'needsOwner must be true or false');
    if (input.position !== undefined && (typeof input.position !== 'number' || !Number.isFinite(input.position))) throw new TaskError('invalid', 'position must be a number');
    const status = input.status === undefined ? cur.status : checkStatus(input.status);

    const next: Task = { ...cur };
    if (title !== null) next.title = title;
    if (details !== null) next.details = details || null;
    if (assignee !== null) next.assignee = assignee || null;
    if (evidence !== null) next.evidence = evidence || null;
    if (typeof input.position === 'number') next.position = input.position;
    next.status = status;

    const at = new Date(now()).toISOString();
    if (status === 'blocked') {
      if (blockedReason !== null) next.blockedReason = blockedReason || null;
      if (typeof input.needsOwner === 'boolean') next.needsOwner = input.needsOwner;
      if (next.needsOwner && !next.blockedReason) throw new TaskError('invalid', 'Give blocked_reason when you ask for the owner (what do they need to do?)');
    } else {
      if (input.needsOwner === true) throw new TaskError('invalid', 'needsOwner only applies to a blocked task: set status blocked and a blocked_reason too');
      next.blockedReason = null;
      next.needsOwner = false;
    }
    if (status === 'in_progress' && !next.startedAt) next.startedAt = at;
    if (status === 'done') {
      if (cur.status !== 'done') next.doneAt = at;
      const byAgent = actor.kind !== 'owner';
      if (TASKS_DONE_NEEDS_EVIDENCE && byAgent && !next.evidence) throw new TaskError('evidence_required', EVIDENCE_REQUIRED_MESSAGE);
    } else next.doneAt = null;

    let action: TaskAction = 'updated';
    if (status !== cur.status) {
      if (status === 'in_progress') action = isFinished(cur.status) ? 'reopened' : 'started';
      else if (status === 'blocked') action = 'blocked';
      else if (status === 'done') action = 'done';
      else if (status === 'dropped') action = 'dropped';
      else if (isFinished(cur.status)) action = 'reopened';
    } else if (status === 'blocked' && (next.blockedReason !== cur.blockedReason || next.needsOwner !== cur.needsOwner)) action = 'blocked';

    const changed = (Object.keys(next) as (keyof Task)[]).filter((k) => k !== 'revision' && k !== 'updatedAt' && JSON.stringify(next[k]) !== JSON.stringify(cur[k]));
    if (!changed.length) return { task: cur, action: 'updated', counts: taskCounts(stateDir, pid, sid), needsFlag: false };

    next.updatedAt = at;
    next.revision = cur.revision + 1;
    db.prepare(`UPDATE conversation_tasks SET title=?, details=?, status=?, assignee=?, blocked_reason=?, needs_owner=?, evidence=?, position=?, updated_at=?, started_at=?, done_at=?, revision=? WHERE id=?`)
      .run(next.title, next.details, next.status, next.assignee, next.blockedReason, next.needsOwner ? 1 : 0, next.evidence, next.position, next.updatedAt, next.startedAt, next.doneAt, next.revision, next.id);
    logEvent(stateDir, next, pid, sid, action, actor, { changed, from: cur.status, to: next.status }, at);
    // A line only when the status (or a blocked task's need) actually moved.
    const line = action === 'blocked' && status === cur.status && next.needsOwner === cur.needsOwner ? undefined : lineFor(action, next);
    // Once per transition into needs-owner.
    const needsFlag = next.status === 'blocked' && next.needsOwner && !(cur.status === 'blocked' && cur.needsOwner);
    return { task: next, action, counts: taskCounts(stateDir, pid, sid), needsFlag, ...(line ? { line } : {}) };
  });
}

export function removeTask(stateDir: string, pid: string, sid: string, id: unknown, actor: TaskActor, reason?: unknown, now: () => number = Date.now): TaskMutation {
  if (typeof id !== 'string' || !id) throw new TaskError('invalid', 'id is required');
  const why = text(reason, 'reason', 300);
  const db = gatewayDb(stateDir);
  return transaction(db, () => {
    const cur = getTask(stateDir, pid, sid, id);
    if (!cur) throw new TaskError('task_not_found', `No task ${id} in this conversation`);
    db.prepare('DELETE FROM conversation_tasks WHERE id=?').run(id);
    logEvent(stateDir, cur, pid, sid, 'removed', actor, { title: cur.title, status: cur.status, ...(why ? { reason: why } : {}) }, new Date(now()).toISOString());
    return { task: cur, action: 'removed', counts: taskCounts(stateDir, pid, sid), needsFlag: false };
  });
}

/** What the agent-tree view will show later: a task's recorded history. */
export function taskHistory(stateDir: string, pid: string, sid: string, limit = 100): { seq: number; taskId: string; at: string; action: string; actor: string; detail: unknown }[] {
  const rows = gatewayDb(stateDir).prepare('SELECT * FROM conversation_task_events WHERE project_id=? AND session_id=? ORDER BY seq DESC LIMIT ?').all(pid, sid, limit) as Row[];
  return rows.map((r) => ({ seq: Number(r.seq), taskId: String(r.task_id), at: String(r.at), action: String(r.action), actor: String(r.actor), detail: (() => { try { return JSON.parse(String(r.detail)); } catch { return {}; } })() }));
}

// ---- the turn's "[Open tasks]" block ----
export const OPEN_TASKS_HEADER = "[Open tasks] This conversation's task list (task_list / task_update):";

/** Empty when nothing is open, in progress or blocked. At most
 *  TASK_BLOCK_ITEMS items and TASK_BLOCK_CHARS characters; items past the cap
 *  become "(N more: call task_list)". */
export function openTasksBlock(stateDir: string, pid: string, sid: string): string {
  const { tasks, counts } = listTasks(stateDir, pid, sid);
  const live = tasks.filter((t) => !isFinished(t.status));
  if (!live.length) return '';
  const lines = live.map((t) => {
    const tag = t.status === 'in_progress' ? 'in progress' : t.status === 'blocked' ? (t.needsOwner ? 'blocked: needs you' : 'blocked') : 'open';
    const reason = t.status === 'blocked' && t.blockedReason ? `: ${cut(t.blockedReason, 160)}` : '';
    const who = t.status !== 'blocked' && t.assignee ? ` · ${cut(t.assignee, 60)}` : '';
    return `- [${tag}] ${cut(t.title, 160)}${reason}${who} · id ${t.id}`;
  });
  const footer = counts.done > 0 ? [`${counts.done} done.`] : [];
  const render = (n: number) => {
    const more = lines.length - n;
    return [OPEN_TASKS_HEADER, ...lines.slice(0, n), ...(more > 0 ? [`(${more} more: call task_list)`] : []), ...footer].join('\n');
  };
  let n = Math.min(lines.length, TASK_BLOCK_ITEMS);
  let out = render(n);
  while (n > 0 && out.length > TASK_BLOCK_CHARS) out = render(--n);
  return out;
}

// ---- the turn's one-line "[Task list: ...]" reminder ----
// The "[Open tasks]" block alone (and a system-note line) left the list
// unused: 11 turns after it went live, one conversation touched it. Like the
// advisor line, this rides in the MESSAGE (never the system prompt, which is
// process identity) and `stripTeamLine` removes it on read-back.

export interface WaitingTask { id: string; title: string }
export const TASK_LINE_WAITING_SHOWN = 3;

/** The line for a list with `active` tasks not done or dropped (open, in
 *  progress or blocked). `waiting` = the tasks blocked with needs_owner;
 *  `ownerTurn` = the owner started this turn (their message may be the answer
 *  those tasks wait on). Still ONE line. */
export function taskLineText(active: number, waiting: WaitingTask[] = [], ownerTurn = false): string {
  if (active <= 0) return `${TASK_LINE_PREFIX}empty. If this request takes more than one step, put its steps on the list with task_add before you start, then mark each in_progress and done (task_update) as you go.]`;
  const k = waiting.length;
  if (k && ownerTurn) {
    const shown = waiting.slice(0, TASK_LINE_WAITING_SHOWN).map((t) => `"${cut(t.title.replace(/\s+/g, ' ').trim(), 60).replace(/"/g, "'")}" (id ${t.id})`);
    const more = k > shown.length ? ` and ${k - shown.length} more` : '';
    return `${TASK_LINE_PREFIX}${active} open; ${k} wait on the owner: ${shown.join(', ')}${more}. The owner just wrote: for each one this message answers, move it out of blocked now (task_update: in_progress, open or done); keep it blocked only if it still waits on them, with its reason updated.]`;
  }
  const tail = k ? ` ${k} wait on the owner; leave them blocked until the owner answers.` : '';
  return `${TASK_LINE_PREFIX}${active} open. Keep it current: mark a task in_progress when you start it and done when it is done (task_update); add steps you discover (task_add).${tail}]`;
}

/** Tasks blocked with needs_owner, in list order. */
export function waitingOnOwner(stateDir: string, pid: string, sid: string): WaitingTask[] {
  const rows = gatewayDb(stateDir).prepare("SELECT id, title FROM conversation_tasks WHERE project_id=? AND session_id=? AND status='blocked' AND needs_owner=1 ORDER BY position, created_at").all(pid, sid) as Row[];
  return rows.map((r) => ({ id: String(r.id), title: String(r.title) }));
}

/** Of `ids`, those with a conversation_task_events row at or after `sinceIso`
 *  (updated, moved or removed during that window). */
export function tasksTouchedSince(stateDir: string, pid: string, sid: string, ids: string[], sinceIso: string): Set<string> {
  if (!ids.length) return new Set();
  const rows = gatewayDb(stateDir).prepare(`SELECT DISTINCT task_id FROM conversation_task_events WHERE project_id=? AND session_id=? AND at >= ? AND task_id IN (${ids.map(() => '?').join(',')})`).all(pid, sid, sinceIso, ...ids) as Row[];
  return new Set(rows.map((r) => String(r.task_id)));
}

/** This conversation's per-turn task line; undefined when the store cannot be
 *  read (fail open: the turn goes without it). */
export function taskTurnLine(stateDir: string, pid: string, sid: string, opts: { ownerTurn?: boolean } = {}): string | undefined {
  try {
    const c = taskCounts(stateDir, pid, sid);
    const active = c.open + c.in_progress + c.blocked;
    return taskLineText(active, c.blocked ? waitingOnOwner(stateDir, pid, sid) : [], !!opts.ownerTurn);
  } catch { return undefined; }
}

// ---- the check turn after an owner reply (gateway-enforced) ----
export const TASK_CHECK_PREFIX = '[Task list check from the gateway] ';
export function taskCheckText(waiting: WaitingTask[]): string {
  const list = waiting.map((t) => `${cut(t.title.replace(/\s+/g, ' ').trim(), 80)} (id ${t.id})`).join(', ');
  return `${TASK_CHECK_PREFIX}The owner replied in the last turn while these tasks were waiting on them: ${list}. For each one the reply answered, move it out of blocked now (task_update). If a task still waits on the owner, keep it blocked and make sure its reason says what you need from them. Then end your turn with one short line; do not start new work.`;
}
/** Kill switch: X056_TASK_CHECK=off. */
export function taskCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.X056_TASK_CHECK ?? '').toLowerCase() !== 'off';
}
