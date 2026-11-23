import type { AccountAnalytics } from './account-analytics.js';
import type { AccountRegistry, AccountRouteContext } from './accounts.js';
import { claudeAdapter } from './adapters/claude.js';
import { capReset } from './detector.js';
import type { EventLog } from './eventlog.js';
import { DEFAULT_CONTINUE_PROMPT } from './provider.js';
import type { ProviderAdapter } from './provider.js';
import type { TurnHandle, TurnOptions } from './turn.js';
import type { RawEvent, Verdict } from './types.js';

/** Re-exported for callers/tests that assert the post-failover resume prompt.
 *  The value a given session actually uses is `adapter.continuePrompt`. */
export const CONTINUE_PROMPT = DEFAULT_CONTINUE_PROMPT;

export interface SessionResult {
  status: 'completed' | 'parked' | 'failed' | 'stopped';
  finalAccount?: string;
  parkedUntil?: number;
  failovers: number;
  resultText?: string;
  reason?: string;
  /** The provider's real session id to resume next time. For Claude this equals
   *  the id we dictated; for Codex it's the thread id the CLI assigned and we
   *  captured. Lets the manager store the right id for a later continuation. */
  providerSessionId?: string;
}

export interface RunSessionOptions {
  accountEligibility?: () => Promise<Record<string, string[]>>;
  registry: AccountRegistry;
  analytics?: AccountAnalytics;
  accountLoads?: () => Record<string, number>;
  routing?: AccountRouteContext;
  log: EventLog;
  sessionId: string;
  cwd: string;
  prompt: string;
  resume?: boolean;
  /** The CLI's own session id to resume (Codex thread id). Only needed for
   *  providers that assign their own id; Claude resumes by `sessionId` directly. */
  providerSessionId?: string;
  /** Which agent CLI backs this session. Defaults to Claude, so every existing
   *  caller and test keeps its current behavior with no change. */
  adapter?: ProviderAdapter;
  startTurnFn?: (opts: TurnOptions) => TurnHandle;
  now?: () => number;
  maxFailoversPerHour?: number;
  claudePath?: string;
  model?: string;
  effort?: string;
  /** Codex Speed (fast | ultrafast); absent = off. */
  speed?: 'fast' | 'ultrafast';
  /** Claude advisor model, passed to every turn of this session. */
  advisor?: string;
  /** Agent team wiring (see TurnOptions.subagents / codexConfig). */
  subagents?: string;
  codexConfig?: Record<string, unknown>;
  /** Tools denied to every turn of this session (see TurnOptions.disallowedTools). Claude only. */
  disallowedTools?: string[];
  appendSystemPrompt?: string;
  /** The gateway's MCP bridge wiring, passed through to every turn (see
   *  TurnOptions.mcp) so sessions can read/message other conversations. */
  mcp?: TurnOptions['mcp'];
  tap?: (e: RawEvent) => void;
  forceSwitchSignal?: boolean;
  drainTimeoutMs?: number;
  interruptGraceMs?: number;
  /** How many times to retry a turn the API failed with a transient 5xx. */
  maxOverloadRetries?: number;
  /** Base backoff before an overload retry (multiplied by the attempt number). */
  overloadRetryDelayMs?: number;
  /** Hands the caller per-run controls so multiple concurrent runs can be
   *  driven individually (the process-wide SIGUSR1 path can't distinguish
   *  between them). Called once, synchronously, before the first turn. */
  control?: (c: RunControl) => void;
}

export interface RunControl {
  /** Drain the current turn and resume on another account. By default (a legacy
   *  or automatic switch) the account being left is benched for a cooldown; pass
   *  { bench: false } for a user-directed switch to a specific account (the
   *  caller passes the destination account) so the old one stays available. */
  forceSwitch: (opts?: { bench?: boolean; account?: string }) => void;
  abort: () => void;
}

// A limit signal without a reset time (synthetic transcript entry, result 429)
// means "the CLI gave up on a 429" but not when it clears — bench for 30m and
// re-check, rather than assuming a full 5h window and over-benching.
const LIMIT_NO_RESET_FALLBACK = 30 * 60;
const FORCED_COOLDOWN = 30 * 60;

/** Two limited verdicts of one turn as one: the later of each reset (the R2
 *  guess, see where `until` is computed), and the more specific kind. */
function mergeLimits(a: Verdict, b: Verdict): Verdict {
  const later = (x?: number, y?: number) => (x == null ? y : y == null ? x : Math.max(x, y));
  const limitKind = a.limitKind && a.limitKind !== 'unknown' ? a.limitKind : b.limitKind ?? a.limitKind;
  const out: Verdict = { ...a, ...(limitKind ? { limitKind } : {}) };
  const resetsAt = later(a.resetsAt, b.resetsAt), resetsInSeconds = later(a.resetsInSeconds, b.resetsInSeconds);
  if (resetsAt != null) out.resetsAt = resetsAt;
  if (resetsInSeconds != null) out.resetsInSeconds = resetsInSeconds;
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function runSession(opts: RunSessionOptions): Promise<SessionResult> {
  const { registry, log, sessionId, cwd } = opts;
  const adapter = opts.adapter ?? claudeAdapter;
  const startTurnFn = opts.startTurnFn ?? adapter.startTurn;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const maxPerHour = opts.maxFailoversPerHour ?? 3;
  const drainTimeoutMs = opts.drainTimeoutMs ?? 30_000;
  const graceMs = opts.interruptGraceMs ?? 10_000;
  const failoverTimes: number[] = [];
  // Transient API 5xx retries are bounded and on the SAME account (a different
  // account would hit the same overloaded servers).
  const maxOverloadRetries = opts.maxOverloadRetries ?? 2;
  const overloadRetryDelayMs = opts.overloadRetryDelayMs ?? 20_000;
  let overloadRetries = 0;

  let mode: 'new' | 'resume' = opts.resume ? 'resume' : 'new';
  let prompt = opts.prompt;
  // The id the CLI actually uses to resume. For Claude it's the id we dictate
  // (opts.sessionId). For a provider that assigns its own (Codex's thread id),
  // we start with what the caller knows — the real id when resuming an existing
  // session, else undefined — and capture the assigned id off the first turn's
  // stream so a failover resumes THE SAME session on the next account.
  // Claude takes the id it is given. That is the conversation id, except
  // after a fresh start for a conversation whose transcript was gone
  // (SessionManager.launch): then the caller passes the new id here.
  let cliSessionId: string | undefined = adapter.captureSessionId
    ? (opts.resume ? (opts.providerSessionId ?? opts.sessionId) : undefined)
    : (opts.providerSessionId ?? opts.sessionId);
  let aborted = false, wakeWait: (() => void) | undefined;
  let retryAccount: string | undefined;
  let requestedAccount: string | undefined;
  let waitSignature = '';
  let waitingUntil = 0;
  let forceSwitchRequested = false;
  let checkingEligibility = false;
  let forceBench = true; // whether the account being left is benched on the pending forced switch
  let currentHandle: TurnHandle | undefined;
  const onSigusr1 = () => {
    forceSwitchRequested = true;
  };
  const onTerminate = () => {
    currentHandle?.kill();
    process.exit(130);
  };
  if (opts.forceSwitchSignal !== false) {
    process.on('SIGUSR1', onSigusr1);
    process.on('SIGTERM', onTerminate);
    process.on('SIGINT', onTerminate);
  }
  opts.control?.({
    forceSwitch: (o) => {
      if(o?.account) requestedAccount=o.account;
      forceSwitchRequested = !wakeWait && !checkingEligibility;
      wakeWait?.();
      if (o && o.bench === false) forceBench = false;
    },
    abort: () => {
      aborted = true; wakeWait?.();
      currentHandle?.kill();
    },
  });

  try {
    for (;;) {
      if (aborted) return { status: 'stopped', failovers: failoverTimes.length, reason: 'Stopped by user.', providerSessionId: cliSessionId };
      checkingEligibility = true;
      const capabilityBlocks = opts.accountEligibility ? await opts.accountEligibility() : undefined;
      checkingEligibility = false;
      if (aborted) return { status: 'stopped', failovers: failoverTimes.length, reason: 'Stopped by user.', providerSessionId: cliSessionId };
      const destination = requestedAccount || retryAccount;
      const context = { ...opts.routing, ...(capabilityBlocks ? { capabilityBlocks } : {}), ...(destination ? { preferredAccount: destination, lockedAccount: opts.routing?.lockedAccount || destination } : {}) };
      const loads=opts.accountLoads?.()||{};
      const route=registry.explain(now(),adapter.id,loads,context);
      const account=registry.pickActive(now(),adapter.id,loads,context);
      if(!account&&(context.lockedAccount||route.candidates.some(c=>c.reasons.some(r=>/Concurrent-task|reserved|Required tool/.test(r))))){
        const signature=JSON.stringify(route);
        if(signature!==waitSignature){waitSignature=signature;log.append({type:'routing_wait',sessionId,...route});}
        await new Promise<void>(resolve=>{const timer=setTimeout(()=>{wakeWait=undefined;resolve();},2000);wakeWait=()=>{clearTimeout(timer);wakeWait=undefined;resolve();};});
        continue;
      }
      if(account){log.append({type:'routing_decision',sessionId,...route});requestedAccount=undefined;retryAccount=undefined;waitSignature='';}

      if (!account) {
        const preferred = registry.list().find(a => a.provider === adapter.id && a.name === (context.preferredAccount || registry.activeName(adapter.id)));
        const preferredState = preferred && registry.effectiveState(preferred.name, now());
        if (registry.routingPolicy(adapter.id).strategy === 'wait' && preferred && !preferred.paused && preferredState?.kind === 'limited' && preferredState.until > now()) {
          if (waitingUntil !== preferredState.until) {
            waitingUntil = preferredState.until;
            log.append({ type: 'waiting_for_reset', sessionId, account: preferred.name, until: waitingUntil });
          }
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => { wakeWait = undefined; resolve(); }, Math.min(30000, Math.max(1, (waitingUntil - now()) * 1000)));
            wakeWait = () => { clearTimeout(timer); wakeWait = undefined; resolve(); };
          });
          continue;
        }
        // No future reset among the limited accounts (all unauthenticated, or
        // every reset already passed but still unusable): estimate one.
        const reset = registry.earliestReset(adapter.id, now());
        const until = reset ?? now() + LIMIT_NO_RESET_FALLBACK;
        log.append({ type: 'parked', sessionId, until, ...(reset == null ? { estimated: true } : {}) });
        return { status: 'parked', parkedUntil: until, failovers: failoverTimes.length };
      }
      // Announce which account this turn runs on so the UI can show it live.
      log.append({ type: 'turn_started', sessionId, account: account.name });

      let metrics: ReturnType<AccountAnalytics['begin']> | undefined;
      try { metrics = opts.analytics?.begin(account.name, adapter.id, opts.model); } catch { /* storage must not stop a turn */ }
      const state = {
        limited: null as Verdict | null,
        authRequired: false,
        forced: false,
        resultText: undefined as string | undefined,
        resultOk: false,
        cancelled: false,
        drainTimer: null as NodeJS.Timeout | null,
        graceTimer: null as NodeJS.Timeout | null,
        killRequested: false,
        interruptRequested: false,
        // Set when the API reported a transient 5xx (529 Overloaded). Not a
        // limit — the account is fine and every account hits the same servers —
        // so the turn is retried on THIS account after a backoff.
        overloaded: false,
        // The last non-empty assistant text chunk streamed so far. Claude's own
        // resultText(e) always has a definitive answer (the `result` event carries
        // it directly); Codex streams its answer as separate agent_message items
        // and has no such single field, so its resultText(e) returns undefined —
        // this is the fallback that fills it in below. Without it, autopilot's
        // stop-phrase check and the question-card detector (both keyed on
        // resultText) silently never fire for Codex at all.
        lastAssistantText: undefined as string | undefined,
        // The last failure message the stream carried, for the reason a failed
        // turn reports. A persistent process does not exit when a turn fails,
        // so its exit is a synthetic code 0 and says nothing.
        lastError: undefined as string | undefined,
      };

      let handle: TurnHandle | undefined;
      // D7 hardening: some CLI builds can wedge and ignore SIGINT. Once we've asked for a
      // drain-interrupt on a forced switch, arm a one-shot grace-kill so the switch always
      // completes even if interrupt() never actually stops the child.
      const armGraceKill = () => {
        if (state.graceTimer === null) {
          state.graceTimer = setTimeout(() => {
            handle?.kill();
          }, graceMs);
        }
      };
      const processEvent = (e: RawEvent) => {
        try { metrics?.observe(e); } catch { /* metrics must not interrupt a turn */ }
        try { opts.tap?.(e); } catch { /* tap must never affect detection */ }
        // Capture a provider-assigned session id (Codex thread id) as soon as it
        // appears, so a mid-run failover — and later continuations — resume it.
        const captured = adapter.captureSessionId?.(e);
        if (captured) cliSessionId = captured;
        const v = adapter.classify(e);
        if (v.kind === 'cancelled') state.cancelled = true;
        if (v.kind === 'limited' && !state.limited && !state.authRequired && !state.forced) {
          state.limited = v;
          log.append({ type: 'limit_detected', sessionId, account: account.name, source: v.source, resetsAt: v.resetsAt ?? null, ...(v.limitKind ? { limitKind: v.limitKind } : {}) });
          state.killRequested = true;
          handle?.kill();
          return;
        }
        // A second limited verdict of the same limit (the rate_limit_event, then
        // the synthetic message the CLI writes as it exits): merged, see R2 below.
        if (v.kind === 'limited' && state.limited) state.limited = mergeLimits(state.limited, v);
        // The CLI's own "Not logged in" synthetic response — this account's stored
        // OAuth session is dead. No point letting the turn continue; end it and
        // fail over like a limit, but there's no reset time — it stays parked until
        // a human re-authenticates it (the UI surfaces a re-login prompt for this).
        if (v.kind === 'auth_required' && !state.limited && !state.authRequired && !state.forced) {
          state.authRequired = true;
          log.append({ type: 'auth_required', sessionId, account: account.name });
          state.killRequested = true;
          handle?.kill();
          return;
        }
        if (v.kind === 'warning') {
          log.append({ type: 'quota_warning', sessionId, account: account.name, resetsAt: v.resetsAt ?? null });
        }
        if (v.kind === 'transient' && v.source === 'api_overloaded') state.overloaded = true;
        const failure = adapter.failureText?.(e);
        if (failure) state.lastError = failure;
        // The transport gave up resuming a thread that has no history anywhere
        // and opened a fresh one (see persistent-codex.ts). Recorded so the
        // panel can say so and the event log explains a changed thread id.
        if (e.type === 'thread.reset') {
          log.append({ type: 'thread_reset', sessionId, account: account.name, from: typeof e.from === 'string' ? e.from : null });
        }
        const texts = adapter.assistantText?.(e);
        if (texts && texts.length) state.lastAssistantText = texts[texts.length - 1];
        if (adapter.isResult(e) && adapter.resultOk(e)) {
          state.resultOk = true;
          state.resultText = adapter.resultText(e) ?? state.lastAssistantText;
        }
        // forced switch: drain until the provider's next resumable boundary (D7)
        if (forceSwitchRequested && !state.forced && !state.limited && !state.authRequired && adapter.isDrainBoundary(e)) {
          state.forced = true;
          log.append({ type: 'forced_switch', sessionId, account: account.name });
          state.interruptRequested = true;
          handle?.interrupt();
          armGraceKill();
        }
      };

      try {
      handle = startTurnFn({
        claudePath: opts.claudePath,
        configDir: account.configDir,
        cwd,
        // On a resume turn, use the provider's real session id (the captured
        // Codex thread id) so it continues the SAME session; on a new turn the
        // provider either takes this id (Claude) or ignores it and assigns its
        // own (Codex).
        sessionId: mode === 'resume' || !adapter.captureSessionId ? (cliSessionId ?? sessionId) : sessionId,
        conversationId: sessionId,
        mode,
        prompt,
        model: opts.model,
        effort: opts.effort,
        speed: opts.speed,
        advisor: opts.advisor,
        subagents: opts.subagents,
        codexConfig: opts.codexConfig,
        disallowedTools: opts.disallowedTools,
        appendSystemPrompt: opts.appendSystemPrompt,
        mcp: opts.mcp,
        onEvent: (e) => processEvent(e),
      });
      } catch (err) {
        try { metrics?.finish('failed'); } catch { /* best effort */ }
        throw err;
      }
      currentHandle = handle;

      // The first scripted/streamed event can fire synchronously inside startTurnFn(...),
      // before `handle` is assigned above — processEvent records the request via the
      // state flags instead of calling handle.kill()/interrupt() directly. Apply it now
      // that `handle` definitely exists.
      if (state.killRequested) {
        handle.kill();
      } else if (state.interruptRequested) {
        handle.interrupt();
      }

      // forced-switch hard timeout: if requested but nothing drainable arrives, interrupt anyway
      const drainWatch = setInterval(() => {
        if (forceSwitchRequested && !state.forced && !state.limited && !state.authRequired && state.drainTimer === null) {
          state.drainTimer = setTimeout(() => {
            if (!state.forced && !state.limited && !state.authRequired) {
              state.forced = true;
              log.append({ type: 'forced_switch_timeout', sessionId, account: account.name });
              state.interruptRequested = true;
              handle?.interrupt();
              armGraceKill();
            }
          }, drainTimeoutMs);
        }
      }, 100);

      const exit = await handle.done;
      const stopped = aborted || (state.cancelled && !state.limited && !state.forced && !state.authRequired);
      try { metrics?.finish(stopped || state.limited || state.forced || state.authRequired ? 'interrupted' : state.resultOk ? 'completed' : 'failed'); } catch { /* preserve turn outcome if storage fails */ }
      clearInterval(drainWatch);
      if (state.drainTimer) clearTimeout(state.drainTimer);
      if (state.graceTimer) clearTimeout(state.graceTimer);

      if (stopped) {
        log.append({ type: 'turn_stopped', sessionId, account: account.name });
        return { status: 'stopped', finalAccount: account.name, failovers: failoverTimes.length, reason: aborted ? 'Stopped by user.' : 'Turn cancelled.', providerSessionId: cliSessionId };
      }

      if (!state.limited && !state.forced && !state.authRequired) {
        if (state.resultOk) {
          log.append({ type: 'turn_completed', sessionId, account: account.name });
          // The turn ran to a real result on this account: it is signed in and usable now.
          try { if (registry.markProven(account.name)) log.append({ type: 'account_proven', sessionId, account: account.name }); } catch { /* removed meanwhile, or a registry without it */ }
          return { status: 'completed', finalAccount: account.name, failovers: failoverTimes.length, resultText: state.resultText, providerSessionId: cliSessionId };
        }
        // A transient API 5xx: the CLI printed "try again in a moment" and quit.
        // Retry the SAME account (resuming, so no context is lost) rather than
        // reporting a failure the user has to notice and resend by hand.
        if (state.overloaded && overloadRetries < maxOverloadRetries) {
          overloadRetries++;
          retryAccount = account.name;
          log.append({ type: 'api_overloaded_retry', sessionId, account: account.name, attempt: overloadRetries });
          await sleep(overloadRetryDelayMs * overloadRetries); // linear backoff
          mode = 'resume';
          prompt = adapter.continuePrompt;
          continue;
        }
        const exitReason = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
        // The stream's own message first; else the CLI's last stderr line
        // ("No conversation found with session ID: ..."), never a bare exit code.
        // Claude only: Codex's app-server logs to stderr, so its last line is not a reason.
        if (!state.lastError && exit.stderr && adapter.id === 'claude') state.lastError = exit.stderr;
        const reason = state.overloaded
          ? `the API was overloaded (5xx) — still failing after ${overloadRetries} retr${overloadRetries === 1 ? 'y' : 'ies'}`
          : exit.spawnError
            ?? (state.lastError
              // The message is the reason; a real non-zero exit is still worth a note.
              ? state.lastError.slice(0, 300) + (exit.code ? ` (${exitReason})` : '')
              : exitReason);
        log.append({
          type: 'turn_failed',
          sessionId,
          account: account.name,
          code: exit.code,
          signal: exit.signal,
          spawnError: exit.spawnError ?? null,
          overloaded: state.overloaded,
          error: state.lastError ?? null,
          ...(exit.stderr && adapter.id === 'claude' ? { stderr: exit.stderr } : {}),
        });
        return { status: 'failed', finalAccount: account.name, failovers: failoverTimes.length, reason, providerSessionId: cliSessionId };
      }

      // failover path (limit, auth-required, or forced)
      // A force request that lost the race to a rate-limit verdict is moot — the
      // session is switching anyway — so clear it unconditionally to avoid a stale
      // flag triggering a spurious forced interrupt on the next account.
      forceSwitchRequested = false;
      const bench = forceBench; forceBench = true; // consume; default back to benching
      if (state.limited) {
        // Resolve the reset to an absolute unix time: prefer a provider-reported
        // absolute (Anthropic's rate_limit_event), else convert a relative
        // countdown (Codex's resets_in_seconds) with our OWN clock, else fall
        // back to a 30m guess. Only that last case is a guess, so only it is
        // flagged `estimated` — the UI must not show a guess as a hard countdown.
        // When the turn carried several resets (mergeLimits), the LATER one wins.
        // A guess: one live case suggested a weekly limit's structured resetsAt
        // may be the 5-hour window, so the earlier time would unbench an account
        // that is still out for days. A text reset is read, not guessed, so it
        // is not `estimated` either.
        const rel = state.limited.resetsInSeconds;
        const resets = [state.limited.resetsAt, rel != null ? now() + rel : undefined].filter((x): x is number => x != null);
        // Capped at now + 8 days: no window is longer than a week, and a misread
        // reset (a wrong year) would otherwise bench the account for good.
        const until = resets.length ? capReset(Math.max(...resets), now()) : now() + LIMIT_NO_RESET_FALLBACK;
        registry.markLimited(account.name, until, !resets.length);
      } else if (state.authRequired) {
        // No cooldown to wait out — this account is parked until a human
        // re-authenticates it via the UI.
        registry.markUnauthenticated(account.name);
      } else if (bench) {
        // A legacy/automatic forced switch benches the account being left (never
        // backed by an Anthropic-reported reset time). A user-directed switch to a
        // specific account (bench:false) leaves the old one available to return to.
        registry.markLimited(account.name, now() + FORCED_COOLDOWN, true);
      }
      if (!state.forced && (opts.routing?.lockedAccount || state.limited && registry.routingPolicy(adapter.id).strategy === 'wait')) {
        mode = 'resume'; prompt = adapter.continuePrompt;
        continue;
      }
      if (!state.forced && !registry.automaticSwitching(adapter.id)) {
        log.append({ type: 'parked', sessionId, account: account.name, reason: 'automatic switching disabled' });
        return { status: 'parked', finalAccount: account.name, failovers: failoverTimes.length, reason: 'Automatic switching is disabled for this provider.', providerSessionId: cliSessionId };
      }
      if (state.forced && bench && !registry.automaticSwitching(adapter.id)) {
        const next = registry.list().find(a => a.provider === adapter.id && a.name !== account.name && !a.paused && a.state.kind !== 'unauthenticated' && (a.state.kind !== 'limited' || a.state.until <= now()));
        if (next) registry.setActive(next.name);
      }
      // Count toward the flap guard only for limit-driven or legacy forced rotates;
      // a user-directed targeted switch is intentional, not flapping.
      if (state.limited || state.authRequired || bench) {
        failoverTimes.push(now());
        const recent = failoverTimes.filter((t) => t > now() - 3600);
        if (recent.length > maxPerHour) {
          log.append({ type: 'flap_guard_tripped', sessionId });
          return { status: 'failed', failovers: failoverTimes.length };
        }
      }
      log.append({ type: 'failover', sessionId, from: account.name });
      mode = 'resume';
      prompt = adapter.continuePrompt;
    }
  } finally {
    if (opts.forceSwitchSignal !== false) {
      process.off('SIGUSR1', onSigusr1);
      process.off('SIGTERM', onTerminate);
      process.off('SIGINT', onTerminate);
    }
  }
}
