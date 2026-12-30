/**
 * Notices: the ONE place that decides whether a gateway event is worth a
 * person's attention, how loudly, and in what words. Push (server/push.ts),
 * the panel's bell, the sidebar dots and the desktop fallback all read the
 * `notice` this returns, so a phone and the panel never describe the same
 * event differently.
 *
 * Tiers:
 *   urgent  needs you: a question, a send waiting for approval, a delegate that
 *           needs a human, no account able to take a turn, a failed turn, a
 *           failed scheduled task. Pushed even when the turn was automated.
 *   normal  worth a buzz when you are away: a long turn you started finished,
 *           a recap turn finished, an autopilot run ended (quiet when a recap
 *           follows), a parked turn, a restart interrupted work, the Bot's
 *           morning brief, a Bot notify_user that is not urgent.
 *   quiet   bell + dot only: short turns, relays, cron, delegate wakes,
 *           advisor follow-ups, delegate progress, a failover that worked,
 *           an out-of-turn usage limit that continues at once on another
 *           account; a storage cleanup manifest waiting for approval.
 *   none    nothing at all: stopped turns, autopilot steps, per-conversation
 *           orphans (collapsed into one restart notice).
 *
 * A usage limit the gateway continues by itself (a parked turn waiting on a
 * real limit, an out-of-turn limit that has to wait for the reset) is
 * `normal`, never urgent: the owner does not have to act. A park with NO
 * account actually limited (all signed out or paused), an auto-continue that
 * gave up or hit the loop brake, and a parked message that will not be sent
 * are urgent `needs_you`: the owner has to act.
 */
import { stripTeamLine } from '../src/message-sender.js';
import { serverLabel } from './mcp-oauth.js';

export type NoticeTier = 'urgent' | 'normal' | 'quiet' | 'none';
/** What a device's settings switch on or off. `needs_you` cannot be turned off. */
export type NoticeCategory = 'needs_you' | 'finished' | 'automation';
export type TurnOrigin = 'human' | 'relay' | 'cron' | 'autopilot' | 'advisor' | 'delegate' | 'recap' | 'brief' | 'limit_resume' | 'task_check';

export interface Notice {
  tier: NoticeTier;
  category: NoticeCategory;
  /** The gateway event kind this came from. */
  kind: string;
  title: string;
  body: string;
  link: string;
  /** Notification tag: one per conversation (a newer one replaces the older),
   *  or one per urgent item so an answer request is never overwritten. */
  tag: string;
  /** Stable dedup id: replays and duplicate terminal events share it. */
  id?: string;
  projectId?: string;
  sessionId?: string;
  /** Retained in events/history, but omitted from presentation and device pushes. */
  screenSuppressed?: boolean;
  /** About the Bot's project: a phone shows it with the Bot's face and opens the Bot. */
  bot?: boolean;
}

export interface NoticeContext {
  bot?: boolean;
  /** The conversation's own title (for a chat: the chat's title). */
  conversationTitle?: string;
  projectName?: string;
  /** 'chat' when the project IS the conversation. */
  projectKind?: string;
  provider?: string;
  link?: string;
  /** Event timestamp (ISO): the dedup id of last resort. */
  at?: string;
  /** Zone used to show reset times. */
  timeZone?: string;
}

/** A turn a human started counts as worth a push only past this. */
export const LONG_TURN_MS = 45_000;
export const TITLE_MAX = 60;
export const EXCERPT_MAX = 110;
export const QUESTION_MAX = 140;
/** The morning brief's push body. */
export const BRIEF_MAX = 240;
export const DEFAULT_NOTICE_TZ = 'Asia/Jakarta';

const PROVIDER_LABEL: Record<string, string> = { claude: 'Claude', codex: 'ChatGPT' };

export function originOf(sender?: { kind?: string } | null): TurnOrigin {
  switch (sender?.kind) {
    case undefined: case null: case '': return 'human';
    case 'automation': return 'cron';
    case 'conversation': case 'mcp': return 'relay';
    case 'autopilot': return 'autopilot';
    case 'advisor': return 'advisor';
    case 'delegate': return 'delegate';
    // The gateway asked for the ending of a long piece of work.
    case 'recap': return 'recap';
    // The Bot's morning brief: its reply is the push.
    case 'bot_brief': return 'brief';
    // A digest handed to the Bot: its reply is silent unless it notifies.
    case 'bot_event': return 'relay';
    // The gateway carrying the owner's work on after a usage limit.
    case 'limit_resume': return 'limit_resume';
    // The gateway's task list check after an owner reply: hidden and silent.
    case 'task_check': return 'task_check';
    default: return 'relay';
  }
}

/** Cut at a word boundary with an ellipsis; never mid-word unless one word is
 *  longer than the whole budget. */
export function cutWords(text: string, max: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const room = s.slice(0, max - 1);
  // A word that ends exactly at the cut is whole; otherwise back up to a space.
  const space = s[max - 1] === ' ' ? room.length : room.lastIndexOf(' ');
  const head = (space > max * 0.5 ? room.slice(0, space) : room).replace(/[\s,;:.\-–—(]+$/, '');
  return head + '…';
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** A reply as a sentence a lock screen can hold: no markdown, no protocol
 *  blocks, no memory preamble. A reply that ends by asking something leads
 *  with that question. */
export function replyExcerpt(text: string, max = EXCERPT_MAX, leadWithQuestion = true): string {
  let s = stripTeamLine(String(text || ''));
  s = s
    .replace(/<<<ASK[\s\S]*?(>>>|$)/g, ' ')
    .replace(/<<<RESOLVED>>>/g, ' ')
    .replace(/<<<FOR_OWNER>>>/g, ' ')
    .replace(/<(system-reminder|memory|x056[-\w]*)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/\[x056 message sender v1\][^\n]*/g, ' ')
    .replace(/\[(Shared memory|Memory context|Referenced conversations|Attached saved files)[\s\S]*?\n\]/g, ' ')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|\W)[*_](\S[^*_]*?)[*_](?=\W|$)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s*(---+|\*\*\*+)\s*$/gm, ' ');
  const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
  // Lead-ins that say nothing on their own.
  while (lines.length > 1 && /^(done|ok(ay)?|all set|here(?:'s| is) (?:what|the)[^.]*:?|summary:?)\.?!?$/i.test(lines[0])) lines.shift();
  const flat = lines.join(' ').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (leadWithQuestion && /\?\s*$/.test(flat)) {
    const sentences = flat.match(/[^.!?]+[.!?]+/g) ?? [flat];
    const q = sentences[sentences.length - 1].trim();
    if (q.length < flat.length) return cutWords(q + ' ' + flat.slice(0, flat.length - q.length).trim(), max);
  }
  return cutWords(flat, max);
}

const GENERIC = /^(new chat|new conversation|conversation|untitled|chat)$/i;
const generic = (t?: string) => !t || !t.trim() || GENERIC.test(t.trim());

/** The conversation, never "New chat" alone. */
export function noticeTitle(ctx: NoticeContext): string {
  const own = ctx.conversationTitle?.trim();
  const project = ctx.projectName?.trim();
  if (!generic(own)) return cutWords(own!, TITLE_MAX);
  if (project && !generic(project)) return cutWords(`New chat · ${project}`, TITLE_MAX);
  return own || 'New chat';
}

/** "{project} · {provider}" when the project is something other than the
 *  conversation itself (a Work project); nothing for a chat. */
function bodyPrefix(ctx: NoticeContext): string {
  if (ctx.projectKind === 'chat') return '';
  const parts = [ctx.projectName?.trim(), ctx.provider ? PROVIDER_LABEL[ctx.provider] ?? ctx.provider : ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : '';
}
function withPrefix(ctx: NoticeContext, body: string): string {
  const p = bodyPrefix(ctx);
  return p ? `${p}\n${body}` : body;
}

export function formatReset(until: number | undefined, tz = DEFAULT_NOTICE_TZ, now = Date.now()): string {
  if (!until || !Number.isFinite(until)) return '';
  const ms = until < 1e12 ? until * 1000 : until;
  const opts: Intl.DateTimeFormatOptions = { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  if (ms - now > 20 * 3600_000) opts.weekday = 'short';
  try { return new Intl.DateTimeFormat('en-GB', opts).format(new Date(ms)).replace(',', ''); }
  catch { return new Date(ms).toISOString().slice(11, 16); }
}

/** "Paused by a usage limit until HH:MM; continues automatically". */
export function pausedUntil(at: number, tz?: string): string {
  const when = formatReset(at, tz);
  return when ? `Paused by a usage limit until ${when}; continues automatically` : 'Paused by a usage limit; continues automatically';
}

/** Why a parked message was not sent after the limit, in plain words. */
function skipWords(reason: string): string {
  switch (reason) {
    case 'question': return 'a question is waiting for you';
    case 'archived': return 'the conversation was archived';
    case 'autopilot_changed': return 'autopilot changed meanwhile';
    case 'stopped': return 'it was stopped';
    default: return reason || 'skipped';
  }
}

/** Why a turn failed, in plain words. */
export function failureReason(data: Record<string, unknown>, tz?: string): string {
  const raw = String(data.reason || data.message || data.error || '').trim();
  const account = typeof data.finalAccount === 'string' ? data.finalAccount : typeof data.account === 'string' ? data.account : '';
  if (/usage limit|rate[ -]?limit|limit (reached|hit)|hit (your|the|its) limit|out of (credits|usage)|quota|insufficient credit/i.test(raw)) {
    return `Account limit reached${account ? ` on account ${account}` : ''}`;
  }
  if (/\b401\b|unauthori[sz]ed|oauth|sign[ -]?in|log ?in|authenticat|token (has )?expired|session expired/i.test(raw)) {
    return `Sign-in expired${account ? ` for account ${account}` : ''}`;
  }
  if (!raw) {
    if (Number(data.failovers) > 0) return 'Switched accounts too often in an hour, so it stopped';
    return 'Turn failed';
  }
  const first = raw.split('\n').map((l) => l.trim()).find(Boolean) ?? raw;
  return cutWords(`Turn failed: ${first.replace(/^(error|turn failed):\s*/i, '')}`, EXCERPT_MAX);
}

const STOPPED = new Set(['stopped', 'cancelled', 'canceled']);

const TURN_KINDS = new Set(['session_done', 'session_error', 'conversation_settled']);

/**
 * Automated Bot notices stay off the owner's screen (no push, hidden in the
 * panel); the events themselves are kept. Suppressed: the Bot's own non-urgent
 * notify_user, the morning brief anywhere, and in the Bot's project everything
 * except a turn the owner himself started. "Himself" must be SAID
 * (`origin: 'human'`): a Bot event with no origin counts as automated, so a
 * kind that forgets to carry one cannot leak onto the screen. Urgent and
 * needs-you notices are exempt at the call site.
 */
function screenSuppressed(kind: string, data: Record<string, unknown>, ctx: NoticeContext): boolean {
  if (kind === 'bot_notice' || data.origin === 'brief') return true;
  if (!ctx.bot) return false;
  return !(TURN_KINDS.has(kind) && data.origin === 'human');
}

/**
 * The notice for one gateway event, or null when the event is not one people
 * are told about at all. `none` is returned (rather than null) for events that
 * ARE notable kinds but are deliberately silent, so callers can tell "decided
 * quiet" from "not a notice".
 */
export function noticeFor(kind: string, data: Record<string, unknown>, ctx: NoticeContext = {}): Notice | null {
  const pid = typeof data.projectId === 'string' ? data.projectId : undefined;
  const sid = typeof data.sessionId === 'string' ? data.sessionId : undefined;
  const link = ctx.link || '/';
  const title = noticeTitle(ctx);
  const turnId = String(data.notificationId || data.requestId || ctx.at || '');
  const convTag = `x056-conv-${sid || pid || 'general'}`;
  const make = (tier: NoticeTier, category: NoticeCategory, body: string, id?: string, over: Partial<Notice> = {}): Notice => ({
    tier, category, kind, title, body, link,
    tag: tier === 'urgent' ? `x056-urgent-${id || sid || pid || 'general'}` : convTag,
    ...(id ? { id } : {}),
    ...(pid ? { projectId: pid } : {}),
    ...(sid ? { sessionId: sid } : {}),
    ...(ctx.bot ? { bot: true } : {}),
    ...over,
    ...(screenSuppressed(kind, data, ctx) && category !== 'needs_you' && tier !== 'urgent' ? { screenSuppressed: true } : {}),
  });
  const none = () => make('none', 'finished', '');

  switch (kind) {
    case 'question': {
      // `latest` = the question that just joined an open batch: push that one.
      const joined = typeof data.latest === 'string' && data.latest.trim();
      const asked = joined ? data.latest : data.question;
      // A needs-me flag (flag_needs_me) is not a question: "Needs you: <reason>".
      const flag = joined ? data.latestKind === 'attention' : data.kind === 'attention';
      const q = typeof asked === 'string' && asked.trim() ? cutWords(flag ? `Needs you: ${asked.trim()}` : asked, QUESTION_MAX) : 'The assistant asked you something.';
      // pushDeduped: the Bot's ask about an item the gateway already pushed. It
      // stays a pending question (needs-me, card) but is not pushed again.
      // remainder: the owner answered part of an open batch and the rest stays
      // open under the same `at`: nothing new to push or pop up.
      return make('urgent', 'needs_you', withPrefix(ctx, q), `question:${sid}:${data.at || turnId}`, data.pushDeduped === true || data.remainder === true ? { screenSuppressed: true } : {});
    }

    case 'mcp_approval': {
      if (data.status !== 'pending') return null;
      const sender = (data.sender ?? {}) as { kind?: string; conversationTitle?: string };
      const who = PROVIDER_LABEL[ctx.provider || ''] ?? (ctx.provider || 'An assistant');
      const from = sender.conversationTitle || ctx.conversationTitle;
      const target = String(data.targetLabel || 'a new conversation');
      const preview = cutWords(String(data.message || ''), 80);
      const body = `${from ? `${who} in ${from}` : who} wants to message ${target}: “${preview}”`;
      const id = `approval:${data.id}`;
      return make('urgent', 'needs_you', body, id, { title: from ? noticeTitle(ctx) : 'Message waiting for approval', tag: `x056-urgent-${id}` });
    }

    case 'session_done':
    case 'session_error':
    case 'conversation_settled': {
      const status = kind === 'session_error' ? 'failed' : String(data.status || '');
      if (data.notificationSuppressed || STOPPED.has(status) || data.reason === 'Stopped by user.') return none();
      let origin = (data.origin as TurnOrigin | undefined) ?? 'human';
      // A usage-limit continue ends as the turn it continued would have: a
      // cron's, a relay's or a delegate's stays quiet and never pushes.
      if (origin === 'limit_resume' && typeof data.resumeOrigin === 'string' && data.resumeOrigin !== 'human') origin = data.resumeOrigin as TurnOrigin;
      const id = `turn:${sid}:${turnId}`;
      if (status === 'completed') {
        // The settled event is the one that counts; a raw completed
        // session_done is either still pending or owned by something else
        // (a question, autopilot).
        if (kind !== 'conversation_settled' || data.completionPending) return null;
        if (origin === 'autopilot' || origin === 'task_check') return none();
        // An agent-started turn nobody marked for the owner: no push, no bell, no dot.
        if (data.ownerHidden === true) return none();
        const dur = Number(data.durationMs);
        const head = Number.isFinite(dur) && dur > 0 ? formatDuration(dur) : '';
        const excerpt = replyExcerpt(String(data.resultText || ''));
        const body = withPrefix(ctx, [head, excerpt || 'Finished.'].filter(Boolean).join(' · '));
        // A recap is the real end of background work or an autopilot run:
        // the one buzz for that ending.
        // A continue after a usage limit ends the owner's work the same way.
        if (origin === 'recap' || origin === 'limit_resume') return make('normal', 'finished', body, id);
        // The Bot's morning brief pushes even when short: the reply IS the
        // brief, in its own order (its closing question stays last).
        if (origin === 'brief') return make('normal', 'finished', withPrefix(ctx, replyExcerpt(String(data.resultText || ''), BRIEF_MAX, false) || 'Your morning brief is ready.'), id);
        if (origin !== 'human') return make('quiet', 'automation', body, id);
        return make(Number.isFinite(dur) && dur >= LONG_TURN_MS ? 'normal' : 'quiet', 'finished', body, id);
      }
      if (status === 'parked') {
        // The gateway continues it by itself (contract R5): worth a buzz, not a
        // need -- when it waits on a REAL limit. An estimated reset means no
        // account is limited at all (signed out, paused): a person has to act.
        const resume = data.autoResume as { at?: number; until?: number; estimated?: boolean } | undefined;
        if (resume && resume.estimated !== true && Number.isFinite(Number(resume.until ?? resume.at))) return make('normal', 'finished', withPrefix(ctx, pausedUntil(Number(resume.until ?? resume.at), ctx.timeZone)), id);
        // Parked with no reason = no account could take the turn: every one is
        // at its limit or signed out. That needs a person.
        if (!data.reason) {
          const at = formatReset(Number(data.parkedUntil), ctx.timeZone);
          return make('urgent', 'needs_you', withPrefix(ctx, `Account limit reached on every account${at ? ` — resets ${at}` : ''}`), id);
        }
        return make('normal', 'finished', withPrefix(ctx, `Parked: ${cutWords(String(data.reason), EXCERPT_MAX)}`), id);
      }
      if (status === 'failed') {
        // A failed task list check is the gateway's own housekeeping: bell only.
        if (origin === 'task_check') return make('quiet', 'automation', withPrefix(ctx, failureReason(data, ctx.timeZone)), id);
        const tier: NoticeTier = origin === 'advisor' || origin === 'autopilot' ? 'normal' : 'urgent';
        return make(tier, tier === 'urgent' ? 'needs_you' : 'finished', withPrefix(ctx, failureReason(data, ctx.timeZone)), id);
      }
      return null;
    }

    case 'supervisor': {
      const type = String(data.type || '');
      if (type === 'waiting_for_reset') {
        const at = formatReset(Number(data.until), ctx.timeZone);
        const acct = typeof data.account === 'string' ? ` ${data.account}` : '';
        return make('urgent', 'needs_you', withPrefix(ctx, `Account${acct} is at its limit and no other can take the turn${at ? ` — waiting for the reset at ${at}` : ''}`), `wait:${sid}:${data.until}`);
      }
      if (type === 'failover') {
        const from = typeof data.from === 'string' ? ` ${data.from}` : '';
        return make('quiet', 'automation', withPrefix(ctx, `Account${from} hit a limit; continued on another account`), `failover:${sid}:${ctx.at || ''}`);
      }
      return null;
    }

    case 'autopilot': {
      if (data.active !== false) return null;
      const reason = String(data.reason || '');
      if (!reason || STOPPED.has(reason)) return none();
      const steps = Number(data.steps);
      const n = Number.isFinite(steps) && steps > 0 ? ` after ${steps} step${steps === 1 ? '' : 's'}` : '';
      const body = reason === 'done' ? `Autopilot finished${n}`
        : reason === 'exhausted' ? 'Autopilot stopped: step budget used'
        : reason === 'failed' ? 'Autopilot paused: a turn failed'
        : reason === 'parked' ? 'Autopilot paused: no account could take the next step'
        : `Autopilot paused: ${cutWords(reason, 80)}`;
      // A recap turn follows and its own ending is the one push; a park the
      // limit scheduler resumes has its own (the parked notice).
      return make(data.recap || data.autoResume ? 'quiet' : 'normal', 'finished', withPrefix(ctx, body), `autopilot:${sid}:${reason}:${data.notificationId || ctx.at || ''}`);
    }

    case 'delegate_report': {
      const role = String(data.role || 'A delegate');
      const first = String(data.text || '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
      const body = withPrefix(ctx, cutWords(`${role}: ${first || 'reported back'}`, QUESTION_MAX));
      const id = `delegate:${data.delegateId || role}:${data.at || ctx.at || ''}`;
      if (data.gate === 'needs_human') return make('urgent', 'needs_you', body, id);
      return make('quiet', 'automation', body, id);
    }

    case 'cron_failed': {
      const name = cutWords(String(data.name || 'A scheduled task'), 50);
      const reason = cutWords(String(data.reason || 'unknown error'), 90);
      // A job with no conversation is named as the task, not as a "New chat".
      return make('urgent', 'needs_you', withPrefix(ctx, `${name} failed: ${reason}`), `cron:${data.jobId}:${data.at || ctx.at || ''}`,
        generic(ctx.conversationTitle) ? { title: cutWords(ctx.projectName ? `Scheduled task · ${ctx.projectName}` : 'Scheduled task', TITLE_MAX) } : {});
    }

    case 'mcp_oauth': {
      if (data.error !== 'signin_required') return null;
      const name = String(data.name || 'An MCP server');
      return make('normal', 'needs_you', `${serverLabel(name)} needs you to sign in again`, `mcp-oauth:${name}:${data.at || ctx.at || ''}`,
        { title: 'MCP sign-in', tag: `x056-mcp-oauth-${name}`, link: '/?mcp=servers' });
    }

    case 'login_expiry': {
      // A Claude login's refresh token is about to run out (server/login-expiry.ts).
      const name = cutWords(String(data.label || data.account || 'A Claude account'), 40);
      const threshold = Number(data.threshold);
      const days = Math.max(0, Number(data.daysLeft) || 0);
      const exp = Number(data.expiresAt);
      const date = Number.isFinite(exp) ? new Date(exp).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: ctx.timeZone || 'Asia/Jakarta' }) : '';
      const expired = threshold === 0;
      const heading = expired ? `Account ${name} login has expired` : `Account ${name} signs out in ${days} day${days === 1 ? '' : 's'}`;
      const body = expired ? 'Sign in again from Accounts now.' : `Sign in again from Accounts before ${date}.`;
      const urgent = threshold <= 3;
      return make(urgent ? 'urgent' : 'normal', 'needs_you', body, `login-expiry:${data.account}:${threshold}:${exp}`,
        { title: cutWords(heading, TITLE_MAX), tag: `x056-login-expiry-${data.account}`, link: '/?accounts=1' });
    }

    case 'bot_notice': {
      // The Bot's own push (notify_user): its words, its link.
      const at = String(data.at || ctx.at || '');
      const urgent = data.tier === 'urgent';
      const link = typeof data.link === 'string' && data.link.startsWith('/') && !data.link.startsWith('//') ? data.link : ctx.link || '/';
      return make(urgent ? 'urgent' : 'normal', urgent ? 'needs_you' : 'finished', String(data.body || ''), `bot:${at}`,
        { title: cutWords(String(data.title || ctx.conversationTitle || 'Bot'), TITLE_MAX), link, tag: `x056-bot-${at}` });
    }

    case 'limit_continue': {
      // A gateway turn was already running: nothing was scheduled (see the manager).
      if (data.skipped) return null;
      const id = `limit:${sid}:${data.until ?? ctx.at ?? ''}`;
      // A cron's, a relay's or an agent's background work waits quietly.
      const owners = data.origin === undefined || data.origin === 'human';
      if (data.waiting === true) return make(owners ? 'normal' : 'quiet', owners ? 'finished' : 'automation', withPrefix(ctx, pausedUntil(Number(data.until ?? data.continueAt), ctx.timeZone)), id);
      const acct = typeof data.account === 'string' ? ` ${data.account}` : '';
      const window = data.kind === 'session' || data.kind === 'weekly' ? `its ${data.kind} limit` : 'a usage limit';
      return make('quiet', 'automation', withPrefix(ctx, `Account${acct} hit ${window}; continuing on another account`), id);
    }

    case 'limit_resume': {
      // The owner must act on each of these: urgent, needs_you.
      const id = `limit-resume:${sid}:${data.state}:${ctx.at ?? ''}`;
      const quote = typeof data.prompt === 'string' && data.prompt ? ` Not sent: “${data.prompt}”` : '';
      if (data.state === 'gave_up') return make('urgent', 'needs_you', withPrefix(ctx, `Auto-continue gave up: ${cutWords(String(data.reason || 'no account could take it'), EXCERPT_MAX)}.${quote}`), id);
      if (data.state === 'braked') return make('urgent', 'needs_you', withPrefix(ctx, `Auto-continue stopped after ${Number(data.count) || 3} tries in a row; send a message to go on.${quote}`), id);
      if (data.state === 'skipped' && quote) return make('urgent', 'needs_you', withPrefix(ctx, `A message parked by a usage limit was not sent (${skipWords(String(data.reason || ''))}).${quote}`), id);
      return null;
    }

    case 'state_conflict': {
      // Two writers disagreed about an observed value within minutes
      // (server/state-store.ts). Normal tier: bell, dot and the panel.
      const val = (v: unknown) => cutWords(v === undefined ? 'unset' : typeof v === 'string' ? v : JSON.stringify(v), 60);
      const prev = (data.previous || {}) as { value?: unknown; by?: unknown };
      const next = (data.next || {}) as { value?: unknown; by?: unknown };
      return make('normal', 'finished', `${cutWords(String(data.field || 'field'), 40)}: ${val(prev.value)} (${cutWords(String(prev.by || '?'), 60)}) vs ${val(next.value)} (${cutWords(String(next.by || '?'), 60)})`,
        `state-conflict:${data.id}:${data.field}:${data.at || ctx.at || ''}`, { title: cutWords(`State conflict: ${data.id}`, TITLE_MAX), tag: `x056-state-${data.id}`, link: '/memory' });
    }

    case 'storage_manifest': {
      // Quiet on purpose (bell + dot, never a push): a cleanup can wait for
      // the owner. Category `finished`, not `automation`: a device with
      // "Automation and background" on would push an automation notice.
      const items = Number(data.items) || 0;
      const gb = (Number(data.bytes) || 0) / 1024 ** 3;
      return make('quiet', 'finished', `${items} item${items === 1 ? '' : 's'} (${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB) wait for your approval`,
        `storage-manifest:${data.manifestId}`, { title: 'Storage cleanup', tag: 'x056-storage', link: '/settings/storage' });
    }

    case 'question_agent_action': {
      // An agent edited, dismissed or answered a question card: the owner is
      // told (bell + dot), never pushed. Category `finished`, not
      // `automation`, for the same reason as storage_manifest.
      const text = typeof data.text === 'string' && data.text ? data.text : 'An agent changed a question card';
      return make('quiet', 'finished', withPrefix(ctx, cutWords(text, EXCERPT_MAX)), `question-action:${data.actionId || ctx.at || ''}`);
    }

    case 'turn_orphaned':
      return none();

    case 'restart_interrupted': {
      const n = Number(data.count) || 0;
      if (n <= 0) return null;
      // "Open it to resume": a tap opens it. Several have no one place to go.
      const only = n === 1 && Array.isArray(data.sessions) ? data.sessions[0] as { projectId?: string; sessionId?: string | null } | undefined : undefined;
      return make('normal', 'needs_you', n === 1 ? '1 conversation was interrupted by a restart. Open it to resume.' : `${n} conversations were interrupted by a restart. Open them to resume.`,
        `restart:${data.bootAt}`, { title: 'x056 restarted', tag: 'x056-restart', ...(only?.projectId && only.sessionId ? { projectId: only.projectId, sessionId: only.sessionId, link } : { link: '/' }) });
    }
  }
  return null;
}

/** Which kinds noticeFor can answer, so the emitter skips the rest cheaply. */
export const NOTICE_KINDS = new Set(['question', 'mcp_approval', 'session_done', 'session_error', 'conversation_settled', 'supervisor', 'autopilot', 'delegate_report', 'cron_failed', 'mcp_oauth', 'login_expiry', 'turn_orphaned', 'restart_interrupted', 'bot_notice', 'limit_continue', 'limit_resume', 'storage_manifest', 'question_agent_action', 'state_conflict']);
