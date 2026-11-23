import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { getAdapter } from '../src/adapters/registry.js';
import { codexUsageFromRateLimits } from '../src/codex-live-usage.js';
import { CODEX_INDEXING_REASON, markCodexHomePreparing } from '../src/codex-home.js';
import { loginExpiry } from '../src/login-expiry.js';
import { DeliveryStore } from '../server/workspace-store.js';
import { ApiController } from '../server/api.controller.js';
import { hotCache } from '../server/hot-cache.js';

// GET /api/accounts: signingIn / signingInSince, notReadyReason and plan are
// optional and absent unless they apply.

function controller(stateDir: string, signing?: Map<string, number>): ApiController {
  return new ApiController(
    { deliveries: () => new DeliveryStore(stateDir), accountLoads: () => ({}), subscribe: () => () => {}, ...(signing ? { signingInConfigDirs: () => signing } : {}) } as never,
    stateDir,
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
  );
}

function claudeDir(dir: string, name: string, creds: Record<string, unknown> = {}): string {
  const cfg = join(dir, name); mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', refreshToken: 'y', ...creds } }));
  writeFileSync(join(cfg, '.claude.json'), JSON.stringify({ oauthAccount: { displayName: name, emailAddress: `${name}@example.test` } }));
  return cfg;
}

type Row = { name: string; signingIn?: true; signingInSince?: number; notReadyReason?: string; plan?: string };

describe('GET /api/accounts ledger fields', () => {
  beforeEach(() => {
    hotCache.invalidate('accounts');
    vi.spyOn(getAdapter('claude'), 'fetchUsage' as never).mockImplementation((() => new Promise(() => {})) as never);
    vi.spyOn(getAdapter('codex'), 'fetchUsage' as never).mockImplementation((() => new Promise(() => {})) as never);
  });
  afterEach(() => { vi.restoreAllMocks(); hotCache.invalidate('accounts'); });

  it('signingIn and signingInSince appear only for the account being signed in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-ledger-'));
    const a = claudeDir(dir, 'a'), b = claudeDir(dir, 'b');
    AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: a }, { name: 'b', configDir: b }]);
    const rows = await controller(dir, new Map([[a, 1234]])).accounts() as Row[];
    expect(rows.find((r) => r.name === 'a')).toMatchObject({ signingIn: true, signingInSince: 1234 });
    const other = rows.find((r) => r.name === 'b')!;
    expect('signingIn' in other).toBe(false);
    expect('signingInSince' in other).toBe(false);
  });

  it('a manager without a login in flight adds nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-ledger-'));
    AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: claudeDir(dir, 'a') }]);
    const row = (await controller(dir).accounts() as Row[])[0];
    expect('signingIn' in row).toBe(false);
  });

  it('notReadyReason is the router reason for a Codex home that is indexing, absent otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-ledger-'));
    const mk = (n: string) => { const c = join(dir, n); mkdirSync(c, { recursive: true }); writeFileSync(join(c, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'y' } })); return c; };
    const a = mk('a'), b = mk('b');
    AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', provider: 'codex', configDir: a }, { name: 'b', provider: 'codex', configDir: b }] as never);
    markCodexHomePreparing(a, true);
    try {
      const rows = await controller(dir).accounts() as Row[];
      expect(rows.find((r) => r.name === 'a')?.notReadyReason).toBe(CODEX_INDEXING_REASON);
      expect('notReadyReason' in rows.find((r) => r.name === 'b')!).toBe(false);
      // the router's own skip reasons ride along, only where there are some
      expect((rows.find((r) => r.name === 'a') as { skipReasons?: string[] }).skipReasons).toContain(CODEX_INDEXING_REASON);
      expect('skipReasons' in rows.find((r) => r.name === 'b')!).toBe(false);
    } finally { markCodexHomePreparing(a, false); }
  });

  it('plan comes from the credentials file for Claude and is absent without one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-ledger-'));
    AccountRegistry.init(join(dir, 'accounts.json'), [
      { name: 'a', configDir: claudeDir(dir, 'a', { subscriptionType: 'max' }) },
      { name: 'b', configDir: claudeDir(dir, 'b') },
    ]);
    const rows = await controller(dir).accounts() as Row[];
    expect(rows.find((r) => r.name === 'a')?.plan).toBe('max');
    expect('plan' in rows.find((r) => r.name === 'b')!).toBe(false);
    expect(JSON.stringify(rows)).not.toContain('"x"');
  });

  it('plan for Codex is the planType of the usage reading', () => {
    expect(codexUsageFromRateLimits({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 10080 }, planType: 'team' } })?.planType).toBe('team');
    expect('planType' in (codexUsageFromRateLimits({ rateLimits: { primary: { usedPercent: 10 } } }) ?? {})).toBe(false);
  });

  it('loginExpiry reads subscriptionType without changing the old shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-ledger-'));
    expect(loginExpiry(claudeDir(dir, 'a', { subscriptionType: 'pro' })).plan).toBe('pro');
    expect('plan' in loginExpiry(claudeDir(dir, 'b'))).toBe(false);
  });
});
