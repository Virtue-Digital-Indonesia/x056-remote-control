import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccountRegistry, type Account } from '../src/accounts.js';
import { getAdapter } from '../src/adapters/registry.js';
import { EventLog } from '../src/eventlog.js';
import { loginExpiry } from '../src/login-expiry.js';
import { claudeSpawnEnv, spawnJsonlTurn, type TurnHandle } from '../src/turn.js';
import type { RawEvent } from '../src/types.js';

/** Long enough for a token refresh plus one tiny turn. Killing a CLI in the
 *  middle of a refresh can sign the account out, so nothing ends it earlier. */
export const SIGNIN_TEST_TIMEOUT_MS = 180_000;

export type SigninOutcome = 'works' | 'limited' | 'expired' | 'unknown';
export interface SigninTestResult { name: string; outcome: SigninOutcome; at: number; text?: string }
export type SigninSpawn = (bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onEvent: (e: RawEvent) => void) => TurnHandle;

export class SigninTestBusy extends Error { constructor(name: string) { super(`a sign-in test is already running for ${name}`); } }

const EXPIRED_RE = /oauth (session|token)[^.]*(expired|revoked)|could not be refreshed|not logged in|please run \/login|invalid (api key|authentication|credentials)|authentication[_ ](failed|error)|unauthori[sz]ed|\b401\b|refresh token/i;

/**
 * "Test sign-in": ONE tiny headless turn on a Claude account whose stored state
 * says signed out although its credentials still hold a refresh token. A turn
 * is the only thing that can renew an expired access token, so it settles
 * whether the login still works. Manual only (never the availability loop).
 * Works, or a usage-limit answer, proves the login; an auth failure confirms it
 * is gone; anything else changes nothing.
 */
export class SigninTester {
  private readonly running = new Map<string, Promise<SigninTestResult>>();
  private readonly lastResult = new Map<string, SigninTestResult>();
  constructor(
    private readonly stateDir: string,
    private readonly o: { spawn?: SigninSpawn; timeoutMs?: number; claudePath?: string; now?: () => number; onDone?: () => void } = {},
  ) {}

  isRunning(name: string): boolean { return this.running.has(name); }
  last(name: string): SigninTestResult | undefined { return this.lastResult.get(name); }

  /** Rejects with SigninTestBusy when this account's test is already running. */
  start(acct: Account): Promise<SigninTestResult> {
    if (this.running.has(acct.name)) throw new SigninTestBusy(acct.name);
    const run = this.run(acct).finally(() => { this.running.delete(acct.name); try { this.o.onDone?.(); } catch { /* listener */ } });
    this.running.set(acct.name, run);
    return run;
  }

  private async run(acct: Account): Promise<SigninTestResult> {
    const now = this.o.now ?? Date.now;
    const adapter = getAdapter('claude');
    const registryFile = join(this.stateDir, 'accounts.json');
    const cwd = join(this.stateDir, 'signin-test');
    mkdirSync(cwd, { recursive: true });
    let failure = '';
    let ok = false;
    let limitedUntil: { until: number; estimated: boolean } | undefined;
    let authVerdict = false;
    const handle = (this.o.spawn ?? spawnJsonlTurn)(
      this.o.claudePath || 'claude',
      ['-p', 'Reply with the single word OK', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
      cwd,
      claudeSpawnEnv(acct.configDir, process.env, { WRITING_STYLE_HOOK: 'off' }),
      (e) => {
        const v = adapter.classify(e);
        if (v.kind === 'limited') {
          const sec = Math.floor(now() / 1000);
          limitedUntil = v.resetsAt ? { until: v.resetsAt, estimated: false }
            : v.resetsInSeconds ? { until: sec + v.resetsInSeconds, estimated: false }
            : { until: sec + 1800, estimated: true };
        } else if (v.kind === 'auth_required') authVerdict = true;
        if (adapter.isResult(e) && adapter.resultOk(e)) ok = true;
        const text = adapter.failureText?.(e);
        if (text) failure = text;
      },
    );
    // Only now is the CLI killed, and only when it never answered.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; handle.kill(); }, this.o.timeoutMs ?? SIGNIN_TEST_TIMEOUT_MS);
    let exit: Awaited<TurnHandle['done']>;
    try { exit = await handle.done; } finally { clearTimeout(timer); }

    let outcome: SigninOutcome;
    let text: string | undefined;
    const tokensGone = !loginExpiry(acct.configDir).hasTokens;
    if (ok) outcome = 'works';
    else if (limitedUntil) outcome = 'limited';
    else if (authVerdict || tokensGone || EXPIRED_RE.test(failure)) outcome = 'expired';
    else {
      outcome = 'unknown';
      text = (timedOut ? 'the test timed out' : failure || exit.spawnError || exit.stderr || `exit code ${exit.code}`).slice(0, 300);
    }
    try {
      const reg = AccountRegistry.load(registryFile);
      if (outcome === 'works') reg.markProven(acct.name);
      else if (outcome === 'limited') reg.markLimited(acct.name, limitedUntil!.until, limitedUntil!.estimated);
      else if (outcome === 'expired') reg.markUnauthenticated(acct.name);
    } catch { /* the account was removed */ }
    const result: SigninTestResult = { name: acct.name, outcome, at: now(), ...(text ? { text } : {}) };
    this.lastResult.set(acct.name, result);
    try { new EventLog(join(this.stateDir, 'events.jsonl')).append({ type: 'account_signin_test', name: acct.name, outcome, at: new Date(result.at).toISOString() }); } catch { /* logging only */ }
    return result;
  }
}
