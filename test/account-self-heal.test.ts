import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { QUOTA_MAX_AGE_MS, quotaLimit } from '../src/account-availability.js';
import { getAdapter } from '../src/adapters/registry.js';
import { classifyCodexEvent } from '../src/adapters/codex.js';
import { EventLog } from '../src/eventlog.js';
import { runSession } from '../src/failover.js';
import type { TurnHandle, TurnOptions } from '../src/turn.js';
import type { RawEvent } from '../src/types.js';
import { UsageProbes } from '../server/usage-probes.js';

afterEach(() => vi.restoreAllMocks());

const FULL = { fiveHour: { utilization: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, sevenDay: { utilization: 10 } };

function signedIn(dir: string, name: string): string {
  const cfg = join(dir, name); mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'x', refreshToken: 'y' } }));
  return cfg;
}

describe('age-aware quota limits', () => {
  it('a fresh 100% reading benches; the same reading past its max age does not', () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const fresh = { at: Date.now() - 60_000, quota: FULL };
    expect(quotaLimit('claude', fresh, nowSec)?.kind).toBe('limited');
    const old = { at: Date.now() - QUOTA_MAX_AGE_MS.claude - 60_000, quota: FULL };
    expect(quotaLimit('claude', old, nowSec)).toBeNull();
  });

  it('a stale 100% reading no longer benches in routing, but a stored limited still does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-age-'));
    const reg = AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: join(dir, 'a') }, { name: 'b', configDir: join(dir, 'b') }]);
    writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify({ a: { at: Date.now() - QUOTA_MAX_AGE_MS.claude - 60_000, quota: FULL } }));
    const nowSec = Math.floor(Date.now() / 1000);
    expect(reg.effectiveState('a', nowSec).kind).not.toBe('limited');
    const cand = reg.explain(nowSec, 'claude').candidates.find((c) => c.name === 'a')!;
    expect(cand.reasons.join()).not.toMatch(/exhausted/);
    reg.markLimited('a', nowSec + 3600);
    expect(reg.effectiveState('a', nowSec).kind).toBe('limited');
  });
});

describe('markProven (a turn completed)', () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-proven-'));
    const reg = AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: join(dir, 'a') }]);
    return { dir, reg };
  };
  it('clears unknown, unauthenticated and an estimated limit', () => {
    const { reg } = setup();
    expect(reg.markProven('a')).toBe(true);
    expect(reg.list()[0].state.kind).toBe('ok');
    reg.markUnauthenticated('a');
    expect(reg.markProven('a')).toBe(true);
    expect(reg.list()[0].state.kind).toBe('ok');
    reg.markLimited('a', Math.floor(Date.now() / 1000) + 600, true);
    reg.markProven('a');
    expect(reg.list()[0].state.kind).toBe('ok');
    expect(reg.markProven('a')).toBe(false);
  });
  it('keeps a real future limit while the usage reading still says 100%, clears it otherwise', () => {
    const { dir, reg } = setup();
    const until = Math.floor(Date.now() / 1000) + 3600;
    reg.markLimited('a', until);
    writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify({ a: { at: Date.now() - 1000, quota: FULL } }));
    expect(reg.markProven('a')).toBe(false);
    expect(reg.list()[0].state.kind).toBe('limited');
    writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify({ a: { at: Date.now() - 1000, quota: { fiveHour: { utilization: 10 } } } }));
    expect(reg.markProven('a')).toBe(true);
  });
  it('runSession marks the account ok after a completed turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-proven-run-'));
    const registry = AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: '/cfg/a' }]);
    expect(registry.list()[0].state.kind).toBe('unknown');
    const startTurnFn = (o: TurnOptions): TurnHandle => ({
      kill: () => {}, interrupt: () => {},
      done: (async () => { o.onEvent({ type: 'result', subtype: 'success', is_error: false, api_error_status: null, result: 'done' } as RawEvent); await new Promise((r) => setTimeout(r, 1)); return { code: 0, signal: null }; })(),
    });
    const res = await runSession({ sessionId: 's', cwd: '/tmp', prompt: 'hi', forceSwitchSignal: false, registry, log: new EventLog(join(dir, 'e.jsonl')), now: () => 100, startTurnFn });
    expect(res.status).toBe('completed');
    expect(registry.list()[0].state.kind).toBe('ok');
  });
});

describe('self-healing unauthenticated', () => {
  it('a successful usage probe restores an unauthenticated account that still has credentials', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-heal-'));
    const cfg = signedIn(dir, 'a');
    const reg = AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: cfg }]);
    reg.markUnauthenticated('a');
    vi.spyOn(getAdapter('claude'), 'fetchUsage' as never).mockResolvedValue({ fiveHour: { utilization: 5 } } as never);
    const probes = new UsageProbes(dir);
    await probes.refresh(reg.list()[0], Date.now());
    expect(AccountRegistry.load(join(dir, 'accounts.json')).list()[0].state.kind).toBe('ok');
  });

  it('a failed probe leaves it unauthenticated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-heal-'));
    const cfg = signedIn(dir, 'a');
    const reg = AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: cfg }]);
    reg.markUnauthenticated('a');
    vi.spyOn(getAdapter('claude'), 'fetchUsage' as never).mockRejectedValue(new Error('401 Unauthorized') as never);
    await new UsageProbes(dir).refresh(reg.list()[0], Date.now());
    expect(AccountRegistry.load(join(dir, 'accounts.json')).list()[0].state.kind).toBe('unauthenticated');
  });

  it('a real sign-out (credentials gone) stays unauthenticated even if a probe answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-heal-'));
    const cfg = join(dir, 'a'); mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '' } }));
    const reg = AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: cfg }]);
    reg.markUnauthenticated('a');
    vi.spyOn(getAdapter('claude'), 'fetchUsage' as never).mockResolvedValue({ fiveHour: { utilization: 5 } } as never);
    await new UsageProbes(dir).refresh(reg.list()[0], Date.now());
    expect(AccountRegistry.load(join(dir, 'accounts.json')).list()[0].state.kind).toBe('unauthenticated');
  });
});

describe('Codex auth classification', () => {
  const fail = (message: string, code?: string) => classifyCodexEvent({ type: 'turn.failed', error: { message, ...(code ? { code } : {}) } }).kind;
  it('matches the real auth failure shapes', () => {
    expect(fail('401 Unauthorized: Missing bearer or basic authentication in header')).toBe('auth_required');
    expect(fail('unexpected status 401 Unauthorized: invalid token')).toBe('auth_required');
    expect(fail('Not logged in')).toBe('auth_required');
    expect(fail('Please run `codex login` to sign in')).toBe('auth_required');
    expect(fail('Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.')).toBe('auth_required');
    expect(fail('boom', 'unauthorized')).toBe('auth_required');
  });
  it('ignores incidental 401 / sign in text', () => {
    expect(fail('tool call failed: GET /items/4012 returned 500')).toBe('irrelevant');
    expect(fail('The page asks users to sign in to see the dashboard')).toBe('irrelevant');
    expect(fail('request id 401a7 timed out')).toBe('irrelevant');
    expect(fail('upstream connect error: HTTP 4010 internal code')).toBe('irrelevant');
    expect(fail('unauthorized to read /etc/shadow (EACCES)')).toBe('irrelevant');
  });
});
