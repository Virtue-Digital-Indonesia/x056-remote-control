// Account producer for the shared state store (docs/state-store-design.md,
// section 4, phase 3): keeps one `account:<name>` entity per account in
// accounts.json current, written as observed with evidence through
// StateStore.produce.
//
// Data source: the SAME cheap reads GET /api/accounts makes per row
// (server/api.controller.ts accountsUncached), and nothing more: accounts.json
// (AccountRegistry), quota-cache.json (the usage readings the route persists),
// the adapters' hasCredentials / readIdentity (a JSON read of the config
// dir's credentials / identity file, parsed once per file version) and
// cachedLoginExpiry (.credentials.json, read-only). It never calls the route
// itself (that would trigger a background usage refresh, i.e. a probe) and
// never launches a CLI against an account dir.
//
// Never written: an email, a token, or anything else from the credentials
// files beyond "has tokens", the refresh-token expiry and the plan name.
// An account removed from accounts.json keeps its last entity: produce()
// cannot retire one, so it simply stops changing.
import { join } from 'node:path';
import { AccountRegistry } from '../src/accounts.js';
import { displayState } from '../src/account-availability.js';
import { getAdapter } from '../src/adapters/registry.js';
import { cachedLoginExpiry } from '../src/login-expiry.js';
import { stateStore } from './state-store.js';
import type { StateEvidence, StateField } from './state-types.js';

export const ACCOUNT_EVIDENCE: StateEvidence = { kind: 'api', ref: '/api/accounts' };

export interface AccountStateRow {
  id: string;
  title: string;
  fields: { signedIn: boolean; state: string; loginExpiresAt: string | null; plan: string | null };
}

/** `account:<slug>`: lowercased, anything outside [a-z0-9._-] becomes '-'. */
export function accountEntityId(name: string): string | null {
  let slug = name.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 80);
  if (!/^[a-z0-9]/.test(slug)) slug = ('a' + slug).slice(0, 80);
  return /^[a-z0-9][a-z0-9._-]{0,79}$/.test(slug) ? `account:${slug}` : null;
}

const EMAILISH = /@|%40/;
function safeName(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || EMAILISH.test(t)) return null;
  return t.slice(0, 60);
}

/** One row per account, from the cheap reads above. */
export function accountStateRows(stateDir: string, nowMs: number = Date.now()): AccountStateRow[] {
  const registry = AccountRegistry.load(join(stateDir, 'accounts.json'));
  const nowSec = Math.floor(nowMs / 1000);
  const readings = registry.readQuotaReadings();
  const rows: AccountStateRow[] = [];
  for (const acct of registry.list()) {
    const id = accountEntityId(acct.name);
    if (!id) continue;
    const adapter = getAdapter(acct.provider);
    const signedOut = adapter.hasCredentials?.(acct.configDir) === false;
    const state = signedOut
      ? 'unauthenticated'
      : displayState(acct.provider, registry.effectiveState(acct.name, nowSec, readings), readings[acct.name]).kind;
    const lx = acct.provider === 'claude' && !signedOut ? cachedLoginExpiry(acct.configDir, nowMs) : null;
    const quota = readings[acct.name]?.quota as { planType?: unknown } | null | undefined;
    const plan = acct.provider === 'claude' ? (lx?.plan ?? null) : typeof quota?.planType === 'string' ? quota.planType.slice(0, 40) : null;
    let display = safeName(acct.label);
    if (!display) { try { display = safeName(adapter.readIdentity(acct.configDir).displayName); } catch { display = null; } }
    const kind = acct.provider === 'codex' ? 'ChatGPT' : 'Claude';
    const base = `${kind} account ${acct.name}`;
    const title = display && display !== acct.name ? `${base} (${display})`.slice(0, 120) : base.slice(0, 120);
    rows.push({
      id,
      title,
      fields: {
        signedIn: state !== 'unauthenticated',
        state,
        loginExpiresAt: lx?.expiresAt ? new Date(lx.expiresAt).toISOString() : null,
        plan,
      },
    });
  }
  return rows;
}

export interface AccountProducerOptions {
  stateDir: string;
  intervalMs?: number;
  firstDelayMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
  /** Tests: replace the row source. */
  rows?: (stateDir: string, nowMs: number) => AccountStateRow[];
}

export interface AccountProducer {
  stop(): void;
  tick(): Promise<void>;
}

export function startAccountProducer(opts: AccountProducerOptions): AccountProducer {
  const now = opts.now ?? Date.now;
  const source = opts.rows ?? accountStateRows;
  const log = opts.log ?? ((m: string) => console.warn(m));
  const logged = new Set<string>();
  const written = new Map<string, string>(); // entity id -> signature last written

  async function tick(): Promise<void> {
    try {
      const rows = source(opts.stateDir, now());
      const store = stateStore(opts.stateDir);
      for (const r of rows) {
        const sig = JSON.stringify(r.fields);
        if (written.get(r.id) === sig) continue;
        const fields: Record<string, { value: StateField['value']; evidence: StateEvidence[] }> = {};
        for (const [k, v] of Object.entries(r.fields)) fields[k] = { value: v, evidence: [ACCOUNT_EVIDENCE] };
        store.produce(r.id, { type: 'account', title: r.title, scope: 'global' }, fields, 'system:accounts');
        written.set(r.id, sig);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!logged.has(msg)) {
        logged.add(msg);
        log(`state account producer: ${msg}`);
      }
    }
  }

  const interval = opts.intervalMs ?? 60_000;
  let timer: NodeJS.Timeout | undefined;
  const first = setTimeout(() => {
    void tick();
    timer = setInterval(() => void tick(), interval);
    timer.unref();
  }, opts.firstDelayMs ?? 20_000);
  first.unref();
  return {
    tick,
    stop() {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    },
  };
}
