import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * When does a Claude account's OAuth login run out? The refresh token has a
 * lifetime of its own; when it lapses the CLI empties the tokens in
 * `.credentials.json` and the account is signed out until someone logs in
 * again. `claudeAiOauth.refreshTokenExpiresAt` says when, so the panel can warn
 * first. A read-only JSON read: the CLI is never launched.
 */
export interface LoginExpiry {
  /** Epoch ms the login ends, or null when the file says nothing. */
  expiresAt: number | null;
  source: 'refresh-token' | 'none';
  /** The file still holds a token (an expired login the CLI has not cleared yet). */
  hasTokens: boolean;
  /** `subscriptionType` from the same file ("max", "pro", ...), when it has one. */
  plan?: string;
}

const NONE: LoginExpiry = { expiresAt: null, source: 'none', hasTokens: false };

/** Seconds and milliseconds both turn up in the wild; anything below 1e11 is seconds (1e11 ms = 1973). */
export function epochMs(n: unknown): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

export function loginExpiry(configDir: string): LoginExpiry {
  try {
    const raw = readFileSync(join(configDir, '.credentials.json'), 'utf8');
    const o = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; refreshToken?: unknown; refreshTokenExpiresAt?: unknown; subscriptionType?: unknown } } | null)?.claudeAiOauth;
    if (!o || typeof o !== 'object') return NONE;
    const expiresAt = epochMs(o.refreshTokenExpiresAt);
    const plan = typeof o.subscriptionType === 'string' && o.subscriptionType.trim() ? o.subscriptionType.trim().slice(0, 40) : undefined;
    return { expiresAt, source: expiresAt === null ? 'none' : 'refresh-token', hasTokens: Boolean(o.accessToken || o.refreshToken), ...(plan ? { plan } : {}) };
  } catch { return NONE; }
}

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: LoginExpiry }>();

/** `loginExpiry` read at most once per config dir per minute. */
export function cachedLoginExpiry(configDir: string, nowMs: number = Date.now()): LoginExpiry {
  const hit = cache.get(configDir);
  if (hit && nowMs - hit.at < TTL_MS && nowMs >= hit.at) return hit.value;
  const value = loginExpiry(configDir);
  cache.set(configDir, { at: nowMs, value });
  return value;
}

export function loginDaysLeft(expiresAt: number | null, nowMs: number = Date.now()): number | null {
  return expiresAt === null ? null : Math.floor((expiresAt - nowMs) / 86_400_000);
}

export interface AccessTokenState {
  /** An access token is on file and its own `expiresAt` is in the past: the
   *  account is only resting, and the CLI renews the token on its next start. */
  idle: boolean;
  /** A refresh token is on file (a stored sign-out may still be curable). */
  hasRefreshToken: boolean;
  accessExpiresAt: number | null;
  /** The refresh token's own lifetime is over: signed out, never idle. */
  refreshExpired: boolean;
}

/** Read-only look at the access token's own expiry. Never launches the CLI and
 *  never returns a token value. */
export function accessTokenState(configDir: string, nowMs: number = Date.now()): AccessTokenState {
  try {
    const raw = readFileSync(join(configDir, '.credentials.json'), 'utf8');
    const o = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; refreshToken?: unknown; expiresAt?: unknown; refreshTokenExpiresAt?: unknown } } | null)?.claudeAiOauth;
    if (!o || typeof o !== 'object') return { idle: false, hasRefreshToken: false, accessExpiresAt: null, refreshExpired: false };
    const accessExpiresAt = epochMs(o.expiresAt);
    const refreshEnds = epochMs(o.refreshTokenExpiresAt);
    const refreshExpired = refreshEnds !== null && refreshEnds <= nowMs;
    return {
      refreshExpired,
      idle: !refreshExpired && typeof o.accessToken === 'string' && o.accessToken.length > 0 && accessExpiresAt !== null && accessExpiresAt <= nowMs,
      hasRefreshToken: typeof o.refreshToken === 'string' && o.refreshToken.length > 0,
      accessExpiresAt,
    };
  } catch { return { idle: false, hasRefreshToken: false, accessExpiresAt: null, refreshExpired: false }; }
}

/** When this Claude login ended (epoch ms) if its refresh token's lifetime is
 *  already over, else null. Derived from the credentials file (cached 60 s),
 *  never stored: a re-login clears it by itself. */
export function loginExpiredAt(configDir: string, nowMs: number = Date.now()): number | null {
  const e = cachedLoginExpiry(configDir, nowMs).expiresAt;
  return e !== null && e <= nowMs ? e : null;
}
