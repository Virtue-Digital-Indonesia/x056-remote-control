import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AccountRegistry, type Account } from '../src/accounts.js';
import { quotaLimit } from '../src/account-availability.js';
import { getAdapter } from '../src/adapters/registry.js';
import { TokenExpiredError, UsageRateLimitedError, UsageShapeError } from '../src/quota.js';
import { codexProcessLive, liveCodexUsage } from '../src/codex-live-usage.js';
import { hotCache } from './hot-cache.js';
import { accessTokenState } from '../src/login-expiry.js';

// Usage readings: ONE service shared by GET /api/accounts and the background
// availability loop (server/availability-loop.ts), so both obey the same TTL,
// backoff and in-flight dedupe.

export const QUOTA_TTL_MS = 90_000;
/** A Codex reading is a spawned app-server (a fork on the main thread), so it
 *  is refreshed at most this often -- and not at all while a live process of
 *  the account pushes its limits. */
export const CODEX_QUOTA_TTL_MS = 5 * 60_000;
/** A live Codex process that has pushed no limits for this long is probed anyway. */
export const CODEX_LIVE_SILENT_MS = 30 * 60_000;
/** An expired or revoked token does not fix itself within a minute; retrying
 *  every poll only burns an HTTPS call or a spawn per account per minute. */
export const QUOTA_AUTH_BACKOFF_MS = 20 * 60_000;
export const quotaTtl = (provider: string): number => (provider === 'codex' ? CODEX_QUOTA_TTL_MS : QUOTA_TTL_MS);

const USAGE_AUTH_RE = /\b401\b|unauthor|unauthenticated|token (has )?expired|not logged in|please (run )?.*login|sign in|no OAuth token|credentials unreadable|invalid api key|refresh token/i;
/** A usage failure that only a re-login cures (backed off 20 minutes). A
 *  timeout or a crashed probe is not one, whatever its stderr said. */
export function isUsageAuthError(err: unknown): boolean {
  if (err instanceof TokenExpiredError) return true;
  const message = (err as Error)?.message ?? '';
  if (/^codex app-server (timed out|exited before answering)/.test(message)) return false;
  return USAGE_AUTH_RE.test(message);
}
/** Changes when an account signs in again (its credentials file is rewritten). */
export function credentialsStamp(configDir: string): string {
  return ['.credentials.json', 'auth.json'].map((f) => {
    try { const st = statSync(join(configDir, f)); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; }
  }).join('|');
}

export interface UsageProbeOptions {
  /** Test seam: replaces the "usage proves the account is signed in" registry write. */
  onProbeOk?: (acct: Account) => void;
}

export class UsageProbes {
  // The oauth usage endpoint rate-limits aggressively; cache per account and
  // serve last-known-good on upstream failures so browser polling never
  // multiplies into upstream 429s.
  readonly cache = new Map<string, { at: number; quota: unknown }>();
  // While this holds a future timestamp for an account, upstream is not called
  // at all — repeated polling during a rate-limit window would only extend it.
  readonly backoffUntil = new Map<string, number>();
  // One background usage refresh per account at a time, shared by every caller.
  private readonly refreshing = new Map<string, Promise<void>>();
  // Why the last refresh failed; `credStamp` lets a re-login end an auth backoff.
  readonly failure = new Map<string, { message: string; auth: boolean; credStamp?: string }>();

  constructor(private readonly stateDir: string, private readonly o: UsageProbeOptions = {}) { this.load(); }

  private file(): string { return join(this.stateDir, 'quota-cache.json'); }

  /** Without persisting, every deploy's container restart would blank out every
   *  account's usage bars for as long as upstream happens to be unavailable. */
  private load(): void {
    try {
      const raw = JSON.parse(readFileSync(this.file(), 'utf8')) as Record<string, { at: number; quota: unknown }>;
      for (const [name, entry] of Object.entries(raw)) this.cache.set(name, entry);
    } catch { /* no cache on disk yet */ }
  }

  save(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const file = this.file();
      writeFileSync(file + '.tmp', JSON.stringify(Object.fromEntries(this.cache)));
      renameSync(file + '.tmp', file);
    } catch { /* best-effort */ }
  }

  isRefreshing(name: string): boolean { return this.refreshing.has(name); }

  /** A Claude account whose access token has expired on its own is resting:
   *  only a running CLI renews it, so the usage endpoint would answer 401 for
   *  as long as the account is unused. It is "idle", not signed out: no call,
   *  no auth failure, no backoff. The credentials file is read each time, so
   *  the moment a turn renews the token (new mtime and expiresAt) the account
   *  is probed normally again. A stored auth failure is dropped here: it came
   *  from the same expired token. */
  idle(acct: Account, nowMs: number): boolean {
    if (acct.provider !== 'claude') return false;
    if (!accessTokenState(acct.configDir, nowMs).idle) return false;
    if (this.failure.get(acct.name)?.auth) {
      this.failure.delete(acct.name);
      this.backoffUntil.delete(acct.name);
    }
    return true;
  }

  /** Whether a probe of this account may start now (every guard except `force`
   *  of the TTL). `recovery` bypasses the TTL only: backoff, a live Codex
   *  process and an in-flight probe still hold. Side effect: an auth backoff
   *  ends when the credentials file changed. */
  due(acct: Account, nowMs: number, recovery = false): boolean {
    const adapter = getAdapter(acct.provider);
    if (!adapter.fetchUsage || this.refreshing.has(acct.name)) return false;
    if (acct.provider === 'claude' && accessTokenState(acct.configDir, nowMs).refreshExpired) return false; // login ended: signed out
    if (this.idle(acct, nowMs)) return false;
    if (nowMs < (this.backoffUntil.get(acct.name) ?? 0)) {
      // An auth backoff ends early when the credentials file changes: a
      // re-login must not show "usage unavailable" for 20 minutes.
      const failure = this.failure.get(acct.name);
      if (!failure?.auth || failure.credStamp === credentialsStamp(acct.configDir)) return false;
      this.backoffUntil.delete(acct.name);
    }
    const cached = this.cache.get(acct.name);
    if (!recovery && cached && nowMs - cached.at < quotaTtl(acct.provider)) return false;
    // A live app-server of this account pushes its limits (foldLive);
    // probing beside it only costs a fork. Safety net: one that has gone
    // silent on limits for 30 minutes is probed anyway.
    if (acct.provider === 'codex' && cached && codexProcessLive(acct.configDir, nowMs) && nowMs - cached.at < CODEX_LIVE_SILENT_MS) return false;
    return true;
  }

  /** Whether a limit (stored or read) ended after the last reading was taken,
   *  so the reading is known to be out of date regardless of its TTL. */
  recoveryDue(acct: Account, nowMs: number): boolean {
    const cached = this.cache.get(acct.name);
    const at = cached?.at ?? 0;
    if (acct.state.kind === 'limited' && acct.state.until * 1000 <= nowMs && acct.state.until * 1000 > at) return true;
    if (!cached) return false;
    const read = quotaLimit(acct.provider, cached, cached.at / 1000);
    return !!read && read.until * 1000 <= nowMs && read.until * 1000 > at;
  }

  /** Start ONE background usage refresh for this account when it is due.
   *  Concurrent callers share it; the returned promise (undefined when nothing
   *  started) is only awaited by the availability loop. */
  refresh(acct: Account, nowMs: number, recovery = false): Promise<void> | undefined {
    if (!this.due(acct, nowMs, recovery)) return undefined;
    const adapter = getAdapter(acct.provider);
    const name = acct.name;
    const run = new Promise<void>((resolve) => setImmediate(resolve)) // after this response is written
      .then(() => adapter.fetchUsage!(acct.configDir))
      .then((quota) => {
        this.cache.set(name, { at: Date.now(), quota });
        this.save();
        this.backoffUntil.delete(name);
        this.failure.delete(name);
        this.proven(acct);
      }, (err: unknown) => {
        const auth = isUsageAuthError(err);
        // A body of an unknown shape will not change in a minute: back off as long as for auth.
        const backoffMs = err instanceof UsageRateLimitedError ? err.retryAfterMs : auth || err instanceof UsageShapeError ? QUOTA_AUTH_BACKOFF_MS : 60_000;
        const retryAt = Date.now() + backoffMs;
        this.backoffUntil.set(name, retryAt);
        const message = err instanceof UsageRateLimitedError
          ? `rate-limited upstream; retrying after ${new Date(retryAt).toISOString()}`
          : (err as Error)?.message || String(err);
        this.failure.set(name, { message, auth, ...(auth ? { credStamp: credentialsStamp(acct.configDir) } : {}) });
      })
      .catch(() => { /* a fire-and-forget refresh must never reject unhandled */ })
      .finally(() => {
        this.refreshing.delete(name);
        hotCache.invalidate(`accounts\0${this.stateDir}`);
      });
    this.refreshing.set(name, run);
    return run;
  }

  /** A usage call that answered with a real reading proves the sign-in works:
   *  an account marked `unauthenticated` (a turn once failed with something
   *  that read like an auth error) is restored. A real sign-out never gets
   *  here: its credentials are gone or the call fails. */
  private proven(acct: Account): void {
    try {
      if (this.o.onProbeOk) { this.o.onProbeOk(acct); return; }
      if (getAdapter(acct.provider).hasCredentials?.(acct.configDir) === false) return;
      const reg = AccountRegistry.load(join(this.stateDir, 'accounts.json'));
      if (reg.list().find((a) => a.name === acct.name)?.state.kind === 'unauthenticated') reg.markOk(acct.name);
    } catch { /* the account was removed, or the registry is unreadable */ }
  }

  /** Readings pushed by live Codex app-servers (`account/rateLimits/updated`)
   *  replace older cached ones, so an account in use is never probed. */
  foldLiveCodex(accounts: Account[]): void {
    let changed = false;
    for (const acct of accounts) {
      if (acct.provider !== 'codex') continue;
      const live = liveCodexUsage(acct.configDir);
      const cached = this.cache.get(acct.name);
      if (!live || (cached && cached.at >= live.at)) continue;
      const prevCredits = (cached?.quota as { credits?: unknown } | undefined)?.credits;
      const quota = !live.usage.credits && prevCredits ? { ...live.usage, credits: prevCredits } : live.usage;
      this.cache.set(acct.name, { at: live.at, quota });
      this.backoffUntil.delete(acct.name);
      this.failure.delete(acct.name);
      changed = true;
    }
    if (changed) this.save();
  }
}
