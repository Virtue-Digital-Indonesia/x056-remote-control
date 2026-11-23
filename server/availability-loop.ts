import { AccountRegistry, type Account } from '../src/accounts.js';
import { getAdapter } from '../src/adapters/registry.js';
import type { ProviderId } from '../src/provider.js';
import { UsageProbes } from './usage-probes.js';

/** How often the loop looks for a due account. */
export const AVAILABILITY_EVERY_MS = 60_000;

export interface AvailabilityLoopOptions {
  stateDir: string;
  probes: UsageProbes;
  accounts?: () => Account[];
  /** Tell the panel the accounts changed (a reading landed). */
  onChange?: () => void;
  now?: () => number;
  everyMs?: number;
}

/** The loop is on unless `X056_AVAILABILITY_LOOP=off`; under vitest and the
 *  browser fixture it needs an explicit `on`, so tests never probe by surprise. */
export function availabilityLoopEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.X056_AVAILABILITY_LOOP || '').toLowerCase();
  if (v === 'off') return false;
  if (v === 'on') return true;
  return !(env.VITEST || env.X056_TEST_PORT || env.NODE_ENV === 'test');
}

/**
 * Keeps usage readings fresh without anyone looking at the panel, because
 * routing reads them (a window at 100% benches an account; a stale or missing
 * reading says nothing). Every tick it refreshes the STALEST due account of
 * each provider, one probe at a time -- at most one Claude (one HTTPS call) and
 * one Codex (a spawned app-server) per tick, never in parallel. An account whose
 * limit ended after its last reading is due at once (the recovery check).
 * Skipped: paused or signed-out accounts, Codex homes that are indexing, and
 * everything `UsageProbes.due` holds back (backoff, in-flight, a live Codex
 * process pushing its own limits). It reuses `UsageProbes`, so the panel's
 * request path and this loop share TTL, backoff and in-flight dedupe.
 */
export class AvailabilityLoop {
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private running = false;
  constructor(private readonly o: AvailabilityLoopOptions) {}

  start(): void {
    if (this.timer || !availabilityLoopEnabled()) return;
    this.timer = setInterval(() => { void this.tick(); }, this.o.everyMs ?? AVAILABILITY_EVERY_MS);
    this.timer.unref?.();
    this.first = setTimeout(() => { void this.tick(); }, 15_000);
    this.first.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); if (this.first) clearTimeout(this.first); this.timer = this.first = undefined; }

  private candidates(provider: ProviderId, accounts: Account[], nowMs: number): { acct: Account; recovery: boolean }[] {
    const adapter = getAdapter(provider);
    if (!adapter.fetchUsage) return [];
    const out: { acct: Account; recovery: boolean }[] = [];
    for (const acct of accounts) {
      if (acct.provider !== provider || acct.paused) continue;
      if (adapter.hasCredentials?.(acct.configDir) === false) continue; // signed out: nothing to ask with
      if (adapter.notReadyReason?.(acct.configDir)) continue; // e.g. Codex still indexing the shared store
      const recovery = this.o.probes.recoveryDue(acct, nowMs);
      if (!this.o.probes.due(acct, nowMs, recovery)) continue;
      out.push({ acct, recovery });
    }
    // Recovery checks first, then the oldest reading (never read = oldest).
    out.sort((a, b) => Number(b.recovery) - Number(a.recovery)
      || (this.o.probes.cache.get(a.acct.name)?.at ?? 0) - (this.o.probes.cache.get(b.acct.name)?.at ?? 0)
      || a.acct.name.localeCompare(b.acct.name));
    return out;
  }

  /** One pass. Resolves with the names probed, in order (for tests). */
  async tick(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    const probed: string[] = [];
    try {
      const nowMs = (this.o.now ?? Date.now)();
      let accounts: Account[];
      try { accounts = (this.o.accounts ?? (() => AccountRegistry.load(`${this.o.stateDir}/accounts.json`).list()))(); } catch { return probed; }
      this.o.probes.foldLiveCodex(accounts);
      for (const provider of [...new Set(accounts.map((a) => a.provider))]) {
        const next = this.candidates(provider, accounts, nowMs)[0];
        if (!next) continue;
        const run = this.o.probes.refresh(next.acct, nowMs, next.recovery);
        if (!run) continue;
        probed.push(next.acct.name);
        await run; // one at a time
        try { this.o.onChange?.(); } catch { /* a listener must not stop the loop */ }
      }
    } catch { /* never throw out of a timer */ }
    finally { this.running = false; }
    return probed;
  }
}
