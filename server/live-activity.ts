import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOKEN_RE, type ApnsEnv, type ApnsReply } from './apns.js';
import { cutWords, failureReason, replyExcerpt } from './notices.js';

/**
 * Live Activities: a conversation's work on the iPhone's Lock Screen and
 * Dynamic Island. The app starts one (when it sends a message, or "Follow on
 * Lock Screen") and registers it here. From then on THIS file alone decides
 * what it shows. It goes out twice: as an ActivityKit push, because a locked
 * phone's app is suspended and cannot read the event stream, and as a
 * `live_activity` event for the app while it is open. The app draws what it is
 * sent and keeps no rules of its own.
 *
 * One registration per activity, dropped when the work is over. The work is
 * not over when the turn is: agents it launched run on, a question waits for
 * the owner, autopilot has steps left, a usage limit resets. It ends with what
 * the reply said (`conversation_settled`).
 */

/** What the Lock Screen shows. The keys match
 *  `TurnActivityAttributes.ContentState` in the iOS app (ios/Shared). An older
 *  app ignores the ones it does not know and reads an unknown status as
 *  running, so `activity` must make sense with every status. */
export interface TurnContent {
  status: 'running' | 'waiting' | 'paused' | 'done' | 'failed' | 'stopped';
  /** Tool calls this turn (or this autopilot run). */
  steps: number;
  /** Unix seconds. */
  startedAt: number;
  /** The step in progress, as the chat labels it ("Running: npm test"). */
  activity?: string;
  endedAt?: number;
  autopilotLeft?: number;
  autopilotCount?: number;
  /** In words: the reply once done, the question, the failure, why it stopped. */
  detail?: string;
  /** Subagents working for it now. */
  agents?: number;
  /** The conversation's task list: finished, all but dropped, the one in progress. */
  tasksDone?: number;
  tasksTotal?: number;
  task?: string;
  /** While waiting: the card's `at`, which an answer must name. */
  questionAt?: string;
  /** Answers short enough to be buttons; absent when it has to be read in the app. */
  options?: string[];
  /** Waiting on something to do (flag_needs_me), not on an answer. */
  flag?: boolean;
  /** Paused by a usage limit: when it goes on, Unix seconds. */
  resumesAt?: number;
}

export interface LiveActivity {
  /** The app's activity id; an older app sends none, then it is the token. */
  id: string;
  /** Its push token. Comes a moment after the activity, and can change. */
  token?: string;
  env: ApnsEnv;
  projectId: string;
  sessionId: string;
  at: number;
  content: TurnContent;
  /** No turn is running for it (it holds for agents, an answer, a reset). */
  turnOver?: boolean;
  /** Something was asked during this turn. */
  asked?: boolean;
  /** What the last reply said, for an end that carries none. */
  reply?: string;
}

/** The app's copy of a change (`live_activity`). */
export interface LiveActivityEvent {
  projectId: string;
  sessionId: string;
  activityId: string;
  content: TurnContent;
  ended: boolean;
  dismissAt?: number;
}

export interface OpenCard { question: string; options?: string[]; kind?: string; at?: string; questions?: { question: string; options?: string[]; kind?: string }[] }

/** What it asks the gateway. All optional: without them those parts stay blank. */
export interface LiveActivityFacts {
  tasks?(projectId: string, sessionId: string): { done: number; total: number; now?: string } | null;
  question?(sessionId: string): OpenCard | null;
  /** A turn, background work, a queued message or autopilot has it going. */
  working?(sessionId: string): boolean;
  publish?(event: LiveActivityEvent): void;
}

export type ActivitySender = (token: string, env: ApnsEnv, payload: Record<string, unknown>, priority: 5 | 10) => Promise<ApnsReply>;

/** How long an ended activity stays on the Lock Screen. The app takes it down
 *  sooner, once the conversation is opened. */
const LINGER_S = 20 * 60;
/** One the owner stopped needs no reading. */
const LINGER_STOPPED_S = 60;
/** Step updates are low priority and at most this often per activity. */
const MIN_GAP_MS = 8000;
/** Registrations whose turn never reported back are dropped after a day. */
const STALE_MS = 24 * 3600_000;
/** With no news this long, the phone says so instead of counting on. */
const QUIET_S = 20 * 60;
/** iOS ends an activity after 8 h: a later reset is not worth holding for. */
const PAUSE_MAX_S = 7 * 3600;
/** A resume this late is not coming. */
const PAUSE_GRACE_S = 15 * 60;
/** The reply, about four lines on the Lock Screen. */
const REPLY_MAX = 220;
/** What fits a button, by how many share the row. More options, or longer
 *  ones, and the card has to be read in the app. */
const BUTTON_CHARS: Record<number, number> = { 2: 20, 3: 12 };
/** Two lines, which is what is left above a row of buttons. */
const BUTTON_QUESTION_CHARS = 76;
/** Turns the gateway starts to carry the same work on. */
const GOES_ON = new Set(['autopilot', 'recap', 'limit_resume', 'advisor', 'delegate', 'task_check']);

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** The card as the Lock Screen puts it. Buttons only for one question that
 *  fits whole, options and all: nobody should answer what they could not read. */
export function askContent(q: OpenCard): Pick<TurnContent, 'detail' | 'questionAt' | 'options' | 'flag'> {
  const items = q.questions?.length ? q.questions : [q];
  const first = items[0];
  const flag = first.kind === 'attention';
  const more = items.length - 1;
  const detail = cutWords(String(first.question || 'It asked you something'), 300);
  const options = (first.options ?? []).map((o) => String(o).trim());
  const room = BUTTON_CHARS[options.length] ?? 0;
  const fits = !flag && !more && room > 0 && detail.length <= BUTTON_QUESTION_CHARS && options.every((o) => o && o.length <= room);
  return {
    detail: detail + (more ? ` (+${more} more)` : ''),
    questionAt: q.at,
    options: fits && q.at ? options : undefined,
    flag: flag || undefined,
  };
}

export class LiveActivities {
  private items: LiveActivity[];
  private readonly lastPush = new Map<string, number>();
  private readonly trailing = new Map<string, ReturnType<typeof setTimeout>>();
  /** Armed autopilot per conversation, from its events. */
  private readonly autopilot = new Map<string, { left: number; count?: number }>();
  /** Conversations with a turn running now. */
  private readonly running = new Set<string>();
  /** Loaded from disk and silent since: the gateway restarted under them. */
  private readonly fromDisk: Set<string>;
  /** Shown as running by the last sweep, with nothing behind it. */
  private readonly idle = new Set<string>();

  constructor(
    private readonly stateDir: string,
    private readonly send: ActivitySender,
    private readonly now: () => number = Date.now,
    private readonly minGapMs = MIN_GAP_MS,
    private readonly facts: LiveActivityFacts = {},
  ) {
    this.items = this.load().filter((a) => this.now() - a.at < STALE_MS);
    this.fromDisk = new Set(this.items.map((a) => a.id));
  }

  private get file(): string { return join(this.stateDir, 'push', 'live-activities.json'); }

  list(): LiveActivity[] { return this.items.map((a) => ({ ...a, ...(a.token ? { token: '…' + a.token.slice(-8) } : {}) })); }

  /** The app's activity for a conversation, with what it already shows. It
   *  comes twice: at the start with its id alone, then with its token. */
  register(body: { id?: unknown; token?: unknown; env?: unknown; projectId?: unknown; sessionId?: unknown; content?: Partial<TurnContent> }): void {
    const token = String(body.token ?? '').toLowerCase();
    const id = typeof body.id === 'string' && /^[\w-]{8,64}$/.test(body.id) ? body.id : '';
    if (token ? !TOKEN_RE.test(token) : !id) throw new Error('invalid activity token');
    const env = body.env === 'sandbox' ? 'sandbox' : body.env === 'production' ? 'production' : null;
    if (!env) throw new Error('env must be production or sandbox');
    if (typeof body.projectId !== 'string' || !body.projectId || typeof body.sessionId !== 'string' || !body.sessionId) throw new Error('projectId and sessionId required');
    const known = id ? this.items.find((a) => a.id === id) : undefined;
    if (known) {
      if (!token || known.token === token) return;
      known.token = token;
      known.env = env;
      // The phone may have been locked since it started: catch it up.
      return this.push(known, 5);
    }
    const seed = body.content ?? {};
    const sid = body.sessionId;
    const content: TurnContent = {
      status: 'running',
      steps: Number.isFinite(seed.steps) ? Math.max(0, Math.floor(seed.steps!)) : 0,
      startedAt: Number.isFinite(seed.startedAt) ? seed.startedAt! : this.secs(),
      ...(typeof seed.activity === 'string' ? { activity: seed.activity.slice(0, 200) } : {}),
    };
    const a: LiveActivity = {
      id: id || token, ...(token ? { token } : {}), env, projectId: body.projectId, sessionId: sid, at: this.now(),
      content: this.dress(body.projectId, sid, content), turnOver: !this.running.has(sid),
    };
    this.items = this.items.filter((x) => x.id !== a.id && (!token || x.token !== token));
    this.items.push(a);
    if (a.content.tasksTotal || a.content.autopilotLeft !== undefined) this.push(a, 5);
    else this.save();
  }

  /** The app ended it (dismissed, turned off, or the conversation was read). */
  unregister(ref: { id?: string; token?: string } | string): void {
    const { id, token } = typeof ref === 'string' ? { id: ref, token: ref } : ref;
    const t = token?.toLowerCase();
    this.drop((a) => (!!id && a.id === id) || (!!t && a.token === t));
  }

  /** Gateway events in; pushes out for the conversations that have one. */
  observe(kind: string, data: Record<string, unknown>): void {
    if (kind === 'live_activity') return; // our own
    const sid = typeof data.sessionId === 'string' ? data.sessionId : '';
    if (!sid) return;
    if (kind === 'autopilot') this.trackAutopilot(sid, data);
    if (kind === 'session_started') this.running.add(sid);
    if (kind === 'session_done' || kind === 'session_error' || kind === 'turn_orphaned') this.running.delete(sid);
    const mine = this.items.filter((a) => a.sessionId === sid);
    if (!mine.length) return;
    for (const a of mine) {
      this.fromDisk.delete(a.id);
      this.idle.delete(a.id);
      this.apply(a, kind, data);
    }
  }

  /** Once a minute: ends what still shows as going with nothing behind it (a
   *  restart, a recap that was called off, a turn over before the app had
   *  registered), and a pause whose resume never came. Seen idle twice, so a
   *  gap between two turns does not count. */
  sweep(): void {
    for (const a of [...this.items]) {
      const c = a.content;
      if (this.now() - a.at >= STALE_MS) { this.drop((x) => x.id === a.id); continue; }
      if (c.status === 'paused') {
        if (c.resumesAt && this.secs() > c.resumesAt + PAUSE_GRACE_S) this.finish(a, 'failed', 'It did not go on after the usage limit');
        continue;
      }
      if (c.status !== 'running' || !this.facts.working || this.running.has(a.sessionId) || this.facts.working(a.sessionId)) { this.idle.delete(a.id); continue; }
      if (!this.idle.has(a.id)) { this.idle.add(a.id); continue; }
      if (this.fromDisk.has(a.id)) this.finish(a, 'stopped', 'Interrupted when the gateway restarted');
      else this.finish(a, 'done', a.reply);
    }
  }

  private apply(a: LiveActivity, kind: string, d: Record<string, unknown>): void {
    const c = a.content;
    switch (kind) {
      case 'session_started': {
        // A new turn. One that carries the same work on (an autopilot step, a
        // recap, a continue after a limit) keeps its steps and its clock.
        const from = (d.sender as { kind?: string } | null | undefined)?.kind ?? '';
        const goesOn = c.status !== 'waiting' && (this.autopilot.has(a.sessionId) || GOES_ON.has(from));
        a.turnOver = false;
        a.asked = false;
        a.reply = undefined;
        a.content = this.dress(a.projectId, a.sessionId, {
          status: 'running',
          steps: goesOn ? c.steps : 0,
          startedAt: goesOn ? c.startedAt : this.secs(),
        });
        return this.push(a, 10);
      }
      case 'activity': {
        if (d.parentToolUseId) return; // a subagent's own tools
        const label = String(d.label ?? d.tool ?? 'Working');
        if (d.status === 'start') c.steps += 1;
        // It may work on while something waits for the owner; that stays up.
        if (c.status === 'waiting') return this.push(a, 5);
        if (d.status === 'start') c.activity = label.slice(0, 200);
        else if (d.status === 'error') c.activity = 'Failed: ' + label.slice(0, 190);
        c.status = 'running';
        c.resumesAt = undefined;
        return this.push(a, 5);
      }
      case 'question': {
        // `remainder`: the owner answered part of it, or the chat reworded it.
        if (d.remainder === true && c.status !== 'waiting') return;
        a.asked = true;
        this.ask(a, d as unknown as OpenCard);
        return this.push(a, 10);
      }
      case 'question_answered':
      case 'question_dismissed': {
        a.asked = false;
        if (c.status !== 'waiting') return;
        this.clearAsk(c);
        c.detail = undefined;
        c.endedAt = undefined;
        c.status = 'running';
        // Closed by the owner with nothing said to the chat: no turn follows.
        const silent = kind === 'question_dismissed' ? !d.byAgent : d.by === 'owner';
        if (a.turnOver && silent) return this.finish(a, 'done', a.reply);
        c.activity = a.turnOver ? 'Answer sent' : undefined;
        return this.push(a, 10);
      }
      case 'tasks_changed': {
        const before = JSON.stringify([c.tasksDone, c.tasksTotal, c.task]);
        this.withTasks(a.projectId, a.sessionId, c);
        if (JSON.stringify([c.tasksDone, c.tasksTotal, c.task]) !== before) this.push(a, 5);
        return;
      }
      case 'background_state': {
        const agents = isCount(d.agents) ? d.agents : undefined;
        const holds = a.turnOver && c.status === 'running' && !this.autopilot.has(a.sessionId);
        // The last agent is back: the reply it wakes is still to come.
        const line = holds ? this.background(agents, d.active === true && isCount(d.shells)) ?? (c.agents ? 'Wrapping up' : undefined) : undefined;
        if (agents === c.agents && (!line || c.activity === line)) return;
        c.agents = agents;
        if (line) c.activity = line;
        return this.push(a, 5);
      }
      case 'autopilot': {
        if (d.active === true) {
          a.content = this.withAutopilot(a.sessionId, c);
          return this.push(a, 5);
        }
        c.autopilotLeft = undefined;
        c.autopilotCount = undefined;
        // Its step was parked by a limit and goes on by itself.
        if (c.status === 'paused') return this.push(a, 5);
        // The run is over (stopped, done, out of steps, paused). If no turn
        // is running the activity ends now; else that turn's end does it.
        if (!this.running.has(a.sessionId) && c.status !== 'waiting') {
          if (d.reason === 'stopped') return this.finish(a, 'stopped', this.autopilotReason(d));
          return this.finish(a, 'done', this.autopilotReason(d) ?? a.reply);
        }
        return this.push(a, 5);
      }
      case 'session_done': return this.turnDone(a, d);
      case 'conversation_settled': {
        if (!a.turnOver || c.status === 'waiting' || c.status === 'paused') return;
        // Not the end yet: the gateway asks for a summary, or goes on after a limit.
        if (d.recap === true || d.limit === true) {
          c.activity = d.recap === true ? 'Writing a summary' : 'Usage limit reached, going on';
          return this.push(a, 5);
        }
        return this.finish(a, 'done', this.excerpt(d) ?? a.reply);
      }
      case 'limit_continue':
        if (d.waiting === true && d.estimated !== true) this.pause(a, d.continueAt);
        return;
      case 'limit_resume':
        if (c.status === 'paused' && d.state !== 'fired') this.finish(a, 'failed', 'It could not go on after the usage limit');
        return;
      case 'turn_orphaned':
        return this.finish(a, 'failed', 'Interrupted when the gateway restarted');
      case 'session_error':
        return this.finish(a, 'failed', this.failure(d));
      default:
        return;
    }
  }

  private turnDone(a: LiveActivity, d: Record<string, unknown>): void {
    const c = a.content;
    a.turnOver = true;
    if (d.status === 'stopped') return this.finish(a, 'stopped', typeof d.reason === 'string' ? d.reason : undefined);
    if (d.status === 'parked') {
      const resume = d.autoResume as { at?: unknown; estimated?: unknown } | undefined;
      // An estimated reset means no account is limited at all (signed out,
      // paused): that takes a person, not time.
      if (resume && resume.estimated !== true && this.pause(a, resume.at)) return;
      return this.finish(a, 'failed', this.failure(d));
    }
    if (d.status === 'failed') return this.finish(a, 'failed', this.failure(d));
    a.reply = this.excerpt(d);
    // It asked something, now or earlier: that is what to show, and it stays
    // until it is answered.
    const open = this.facts.question?.(a.sessionId) ?? null;
    if (open) this.ask(a, open);
    if (open || (a.asked && c.status === 'waiting')) {
      c.endedAt = this.secs();
      c.agents = undefined;
      return this.push(a, 10);
    }
    // Autopilot will send the next step: keep the activity up.
    const run = this.autopilot.get(a.sessionId);
    if (run && run.left > 0) {
      c.activity = 'Next step in a moment';
      return this.push(a, 5);
    }
    // The gateway settles it once what the turn launched is quiet.
    if (d.completionPending === true && d.notificationSuppressed !== true && !run) {
      const line = this.background(c.agents, false);
      if (!line) return this.save();
      c.activity = line;
      return this.push(a, 5);
    }
    this.finish(a, 'done', a.reply);
  }

  /** False when the reset is too far off, or already past. */
  private pause(a: LiveActivity, at: unknown): boolean {
    const until = Math.floor(Number(at) / 1000);
    const wait = until - this.secs();
    if (!Number.isFinite(until) || wait <= 0 || wait > PAUSE_MAX_S) return false;
    const c = a.content;
    c.status = 'paused';
    c.activity = 'Paused by a usage limit';
    c.resumesAt = until;
    c.agents = undefined;
    this.push(a, 10);
    return true;
  }

  private ask(a: LiveActivity, q: OpenCard): void {
    a.content.status = 'waiting';
    a.content.activity = undefined;
    Object.assign(a.content, askContent(q));
  }

  private clearAsk(c: TurnContent): void {
    c.questionAt = undefined;
    c.options = undefined;
    c.flag = undefined;
  }

  private background(agents: number | undefined, shells: boolean): string | undefined {
    if (agents) return agents === 1 ? '1 agent still working' : `${agents} agents still working`;
    return shells ? 'Background work still running' : undefined;
  }

  /** The reply, unless an agent asked for it and it is not the owner's to read. */
  private excerpt(d: Record<string, unknown>): string | undefined {
    if (d.ownerHidden === true || typeof d.resultText !== 'string') return undefined;
    // On one line a list needs its full stops, or its items run together.
    const text = d.resultText.replace(/^(\s*(?:[-*+]|\d+[.)])\s.*[^\s.!?:;,])[ \t]*$/gm, '$1.');
    return replyExcerpt(text, REPLY_MAX, false) || undefined;
  }

  private failure(d: Record<string, unknown>): string | undefined {
    // The Lock Screen already says it failed.
    return failureReason(d).replace(/^Turn failed(: )?/, '') || undefined;
  }

  private finish(a: LiveActivity, status: 'done' | 'failed' | 'stopped', detail?: string): void {
    const c = a.content;
    this.clearAsk(c);
    c.status = status;
    c.endedAt = this.secs();
    c.activity = undefined;
    c.agents = undefined;
    c.resumesAt = undefined;
    c.detail = detail ? detail.slice(0, 300) : undefined;
    this.cancelTrailing(a.id);
    const dismissAt = this.secs() + (status === 'stopped' ? LINGER_STOPPED_S : LINGER_S);
    this.publish(a, dismissAt);
    void this.deliver(a, {
      aps: { timestamp: this.secs(), event: 'end', 'content-state': c, 'dismissal-date': dismissAt },
    }, 10);
    this.drop((x) => x.id === a.id);
  }

  /** An update now, or (low priority, too soon after the last) once the gap
   *  has passed, with whatever the content is by then. The open app gets
   *  every one at once: only pushes are rationed. */
  private push(a: LiveActivity, priority: 5 | 10): void {
    this.save();
    this.publish(a);
    const last = this.lastPush.get(a.id) ?? 0;
    const wait = last + this.minGapMs - this.now();
    if (priority === 5 && wait > 0) {
      if (!this.trailing.has(a.id)) {
        const t = setTimeout(() => {
          this.trailing.delete(a.id);
          const cur = this.items.find((x) => x.id === a.id);
          if (cur) this.update(cur, 5);
        }, wait);
        t.unref?.();
        this.trailing.set(a.id, t);
      }
      return;
    }
    this.cancelTrailing(a.id);
    this.update(a, priority);
  }

  private update(a: LiveActivity, priority: 5 | 10): void {
    const c = a.content;
    // A question can wait; a clock that counts on over a dead link lies.
    const stale = c.status === 'running' ? this.secs() + QUIET_S : c.status === 'paused' && c.resumesAt ? c.resumesAt + PAUSE_GRACE_S : undefined;
    void this.deliver(a, { aps: { timestamp: this.secs(), event: 'update', 'content-state': c, ...(stale ? { 'stale-date': stale } : {}) } }, priority);
  }

  private publish(a: LiveActivity, dismissAt?: number): void {
    try {
      this.facts.publish?.({
        projectId: a.projectId, sessionId: a.sessionId, activityId: a.id,
        content: { ...a.content }, ended: dismissAt !== undefined, ...(dismissAt !== undefined ? { dismissAt } : {}),
      });
    } catch { /* the push still goes */ }
  }

  private async deliver(a: LiveActivity, payload: Record<string, unknown>, priority: 5 | 10): Promise<void> {
    if (!a.token) return;
    const token = a.token;
    this.lastPush.set(a.id, this.now());
    let reply: ApnsReply;
    try { reply = await this.send(token, a.env, payload, priority); } catch { return; }
    // 410: the activity ended on the phone. 400 BadDeviceToken: a token from
    // the other APNs environment, or one that never was.
    if (reply.status === 410 || (reply.status === 400 && reply.reason === 'BadDeviceToken')) this.unregister({ token });
  }

  private trackAutopilot(sid: string, d: Record<string, unknown>): void {
    if (d.active === true) {
      const left = typeof d.remaining === 'number' ? d.remaining : this.autopilot.get(sid)?.left ?? 0;
      const count = typeof d.count === 'number' ? d.count : this.autopilot.get(sid)?.count;
      this.autopilot.set(sid, { left, ...(count ? { count } : {}) });
    } else {
      this.autopilot.delete(sid);
    }
  }

  private dress(pid: string, sid: string, c: TurnContent): TurnContent {
    return this.withTasks(pid, sid, this.withAutopilot(sid, c));
  }

  private withAutopilot(sid: string, c: TurnContent): TurnContent {
    const run = this.autopilot.get(sid);
    return run ? { ...c, autopilotLeft: run.left, ...(run.count ? { autopilotCount: run.count } : {}) } : c;
  }

  private withTasks(pid: string, sid: string, c: TurnContent): TurnContent {
    let t: ReturnType<NonNullable<LiveActivityFacts['tasks']>> = null;
    try { t = this.facts.tasks?.(pid, sid) ?? null; } catch { /* the list is an extra */ }
    c.tasksDone = t?.total ? t.done : undefined;
    c.tasksTotal = t?.total || undefined;
    c.task = t?.total && t.now ? cutWords(t.now, 90) : undefined;
    return c;
  }

  private autopilotReason(d: Record<string, unknown>): string | undefined {
    const r = typeof d.reason === 'string' ? d.reason : '';
    if (!r || r === 'done' || r === 'complete' || r === 'completed') return undefined;
    if (r === 'stopped') return 'Autopilot stopped';
    return r === 'exhausted' ? 'Autopilot used all its steps' : r;
  }

  private cancelTrailing(id: string): void {
    const t = this.trailing.get(id);
    if (t) { clearTimeout(t); this.trailing.delete(id); }
  }

  private drop(match: (a: LiveActivity) => boolean): void {
    const before = this.items.length;
    for (const a of this.items.filter(match)) { this.cancelTrailing(a.id); this.lastPush.delete(a.id); this.fromDisk.delete(a.id); this.idle.delete(a.id); }
    this.items = this.items.filter((a) => !match(a));
    if (this.items.length !== before) this.save();
  }

  private secs(): number { return Math.floor(this.now() / 1000); }

  private load(): LiveActivity[] {
    if (!existsSync(this.file)) return [];
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8')) as LiveActivity[];
      // A file from before ids: the token was the key.
      return Array.isArray(v) ? v.filter((a) => a && (a.id || a.token) && a.content).map((a) => ({ ...a, id: a.id || a.token! })) : [];
    } catch { return []; }
  }

  private save(): void {
    mkdirSync(join(this.stateDir, 'push'), { recursive: true });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.items), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
