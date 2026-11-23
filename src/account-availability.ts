import type { ProviderId } from './provider.js';

export interface QuotaReading { at: number; quota: unknown }

/** Only account-wide windows restrict the entire routing pool. Model-specific
 * Claude caps remain visible in the dashboard without blocking other models. */
/** Provider words for "the paid path is gone too". A window at 100% with one of
 *  these is exhausted whatever the credit flag says. */
const DEPLETED = new Set(['workspace_member_credits_depleted', 'workspace_owner_credits_depleted', 'credits_depleted', 'spend_control_reached']);

/** Whether the provider would keep serving this account past its plan window.
 *  ChatGPT says so explicitly (credits.available). Claude's usage endpoint does
 *  not report extra usage, so with the switch on the gateway lets the turn run
 *  and the CLI's own limit verdict decides; that verdict still fails over. */
export function creditsCover(provider: ProviderId, quota: unknown): boolean {
  const q = (quota && typeof quota === 'object' ? quota : {}) as { credits?: { available?: boolean }; limitReachedType?: string | null };
  if (q.limitReachedType && DEPLETED.has(q.limitReachedType)) return false;
  if (q.credits) return q.credits.available === true;
  return provider === 'claude';
}

/** A reading older than this no longer benches an account by itself: it is
 *  "unknown, needs a recheck" (the availability loop re-probes). Four times the
 *  provider's refresh TTL (Claude 90 s, Codex 5 min), so a loop that probes one
 *  account per provider per minute keeps every reading inside it. A stored
 *  `limited` from a real limit event is unaffected and holds until its `until`. */
export const QUOTA_MAX_AGE_MS: Record<ProviderId, number> = { claude: 4 * 90_000, codex: 4 * 5 * 60_000 };

/** `now` in seconds, `reading.at` in ms. */
export function readingTooOld(provider: ProviderId, reading: QuotaReading, now: number): boolean {
  return now * 1000 - reading.at > (QUOTA_MAX_AGE_MS[provider] ?? 4 * 90_000);
}

export function quotaLimit(provider: ProviderId, reading: QuotaReading | undefined, now: number, allowCredits = false): { kind: 'limited'; until: number; estimated?: boolean } | null {
  if (!reading || !Number.isFinite(reading.at) || !reading.quota || typeof reading.quota !== 'object') return null;
  if (readingTooOld(provider, reading, now)) return null;
  const q = reading.quota as Record<string, unknown>;
  if (allowCredits && creditsCover(provider, q)) return null;
  const windows = provider === 'codex' ? (Array.isArray(q.windows) ? q.windows : []) : [q.fiveHour, q.sevenDay];
  const limits: { until: number; estimated?: boolean }[] = [];
  for (const value of windows) {
    if (!value || typeof value !== 'object') continue;
    const w = value as Record<string, unknown>;
    if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization) || w.utilization < (provider === 'codex' ? 1 : 100)) continue;
    const reset = typeof w.resetsAt === 'number' ? w.resetsAt : typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) / 1000 : NaN;
    // Without a reset, only a fresh reading blocks routing. Never turn a cached
    // reading into an indefinite lockout, or invent a provider reset time.
    const until = Number.isFinite(reset) ? reset : reading.at / 1000 + 300;
    if (until > now) limits.push({ until, ...(!Number.isFinite(reset) ? { estimated: true } : {}) });
  }
  limits.sort((a,b) => b.until-a.until);
  return limits.length ? { kind: 'limited', ...limits[0] } : null;
}

/** What a client should print for an account whose router verdict is neither
 *  limited nor signed out. A stored `unknown` (never ran a turn) is usable to
 *  the router; with a Claude usage reading in hand and no window exhausted it
 *  reads as ok. With no reading it stays unknown ("Not checked"). */
export function displayState<S extends { kind: string }>(provider: ProviderId, state: S, reading: QuotaReading | undefined): S | { kind: 'ok' } {
  if (state.kind !== 'unknown' || provider !== 'claude' || !reading?.quota || typeof reading.quota !== 'object') return state;
  const q = reading.quota as Record<string, unknown>;
  const has = [q.fiveHour, q.sevenDay].some((w) => w && typeof w === 'object' && Number.isFinite((w as { utilization?: unknown }).utilization));
  return has ? { kind: 'ok' } : state;
}
