import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry, type Account } from '../src/accounts.js';
import { getAdapter } from '../src/adapters/registry.js';
import { DeliveryStore } from '../server/workspace-store.js';
import { ApiController } from '../server/api.controller.js';
import { hotCache } from '../server/hot-cache.js';

// The /api/accounts row's `state` is the router's own answer, so the panel and
// iOS print one verdict. Each case builds one account, asks the route, then asks
// the router (explain) and requires the two to agree.

function controller(stateDir: string): ApiController {
  return new ApiController(
    { deliveries: () => new DeliveryStore(stateDir), accountLoads: () => ({}), subscribe: () => () => {} } as never,
    stateDir,
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
  );
}

const nowSec = () => Math.floor(Date.now() / 1000);
const lifted = (weekly: number, resetsAt: number) => ({ fiveHourLifted: true, sevenDay: { utilization: weekly, resetsAt } });
const H = 3600;
type Case = {
  name: string; provider?: 'claude' | 'codex'; signedOut?: boolean; paused?: boolean; credits?: boolean;
  stored?: Account['state']; override?: boolean; quota?: () => unknown; quotaAgeMs?: number;
  kind: string; until?: (n: number) => number; usable: boolean;
};
const cases: Case[] = [
  { name: 'lifted + weekly 40', quota: () => lifted(40, nowSec() + 3 * H), kind: 'ok', usable: true },
  { name: 'lifted + weekly 100, future reset', quota: () => lifted(100, nowSec() + 3 * H), kind: 'limited', until: (n) => n + 3 * H, usable: false },
  { name: 'lifted + weekly 100, reset past', quota: () => lifted(100, nowSec() - 60), kind: 'ok', usable: true },
  { name: 'lifted + credits allowed + weekly 100', credits: true, quota: () => lifted(100, nowSec() + 3 * H), kind: 'ok', usable: true },
  { name: 'lifted + stored limited, stale reading', stored: { kind: 'limited', until: nowSec() + 5 * H }, quota: () => lifted(78, nowSec() - 2 * 86400), quotaAgeMs: 4 * 86400_000, kind: 'limited', until: (n) => n + 5 * H, usable: false },
  { name: 'stored limited already expired', stored: { kind: 'limited', until: nowSec() - 5 }, quota: () => lifted(10, nowSec() + H), kind: 'ok', usable: true },
  { name: 'not lifted + 5-hour 100, future reset', quota: () => ({ fiveHour: { utilization: 100, resetsAt: nowSec() + H }, sevenDay: { utilization: 10, resetsAt: nowSec() + 86400 } }), kind: 'limited', until: (n) => n + H, usable: false },
  { name: 'unknown + reading with room', quota: () => ({ fiveHour: { utilization: 20, resetsAt: nowSec() + H }, sevenDay: { utilization: 10, resetsAt: nowSec() + 86400 } }), kind: 'ok', usable: true },
  { name: 'unknown + no reading', kind: 'unknown', usable: true },
  { name: 'weekly 100 but quotaOverrideAt newer than the reading', stored: { kind: 'ok' }, quota: () => lifted(100, nowSec() + 3 * H), override: true, kind: 'ok', usable: true },
  { name: 'paused (row state is the router verdict; paused is its own flag)', paused: true, quota: () => lifted(10, nowSec() + H), kind: 'ok', usable: false },
  { name: 'signed out', signedOut: true, quota: () => lifted(10, nowSec() + H), kind: 'unauthenticated', usable: false },
  { name: 'codex unknown + reading stays unknown', provider: 'codex', quota: () => ({ windows: [{ label: 'Weekly', utilization: 0.1, resetsAt: nowSec() + H }] }), kind: 'unknown', usable: true },
  { name: 'codex window exhausted', provider: 'codex', quota: () => ({ windows: [{ label: 'Weekly', utilization: 1, resetsAt: nowSec() + H }] }), kind: 'limited', until: (n) => n + H, usable: false },
];

describe('GET /api/accounts row state agrees with the router', () => {
  beforeEach(() => {
    hotCache.invalidate('accounts');
    vi.spyOn(getAdapter('claude'), 'fetchUsage' as never).mockImplementation((() => new Promise(() => {})) as never);
    vi.spyOn(getAdapter('codex'), 'fetchUsage' as never).mockImplementation((() => new Promise(() => {})) as never);
  });
  afterEach(() => { vi.restoreAllMocks(); hotCache.invalidate('accounts'); });

  for (const c of cases) {
    it(c.name, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'x056-rowstate-'));
      const provider = c.provider ?? 'claude';
      const cfg = join(dir, 'a'); mkdirSync(cfg, { recursive: true });
      if (provider === 'claude') {
        writeFileSync(join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: c.signedOut ? '' : 'x', refreshToken: c.signedOut ? '' : 'y' } }));
      } else writeFileSync(join(cfg, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'y' } }));
      const file = join(dir, 'accounts.json');
      AccountRegistry.init(file, [{ name: 'a', configDir: cfg, provider }]);
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (c.stored) raw.accounts[0].state = c.stored;
      if (c.paused) raw.accounts[0].paused = true;
      if (c.override) raw.accounts[0].quotaOverrideAt = Date.now() + 1000;
      if (c.credits) raw.routing = { [provider]: { strategy: 'sticky', order: ['a'], allowCredits: true } };
      writeFileSync(file, JSON.stringify(raw));
      const readings: Record<string, unknown> = c.quota ? { a: { at: Date.now() - (c.quotaAgeMs ?? 1000), quota: c.quota() } } : {};
      writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify(readings));

      const row = ((await controller(dir).accounts()) as { state: { kind: string; until?: number } }[])[0];
      const n = nowSec();
      expect(row.state.kind).toBe(c.kind);
      if (c.until) expect(Math.abs((row.state.until ?? 0) - c.until(n))).toBeLessThanOrEqual(2);

      // The router: same registry file, same readings.
      const reg = AccountRegistry.load(file);
      const cand = reg.explain(n, provider, {}, { quotaReadings: readings as never }).candidates[0];
      expect(cand.eligible, JSON.stringify(cand.reasons)).toBe(c.usable);
      expect(cand.reasons.some((r) => /limit has not reset|exhausted/.test(r))).toBe(c.kind === 'limited');
    });
  }
});
