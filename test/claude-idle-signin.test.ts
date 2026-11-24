import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountRegistry } from '../src/accounts.js';
import { getAdapter } from '../src/adapters/registry.js';
import { quotaLimit } from '../src/account-availability.js';
import { AvailabilityLoop } from '../server/availability-loop.js';
import { UsageProbes } from '../server/usage-probes.js';
import { SigninTester, SigninTestBusy, type SigninSpawn } from '../server/signin-test.js';
import { DeliveryStore } from '../server/workspace-store.js';
import { ApiController } from '../server/api.controller.js';
import { hotCache } from '../server/hot-cache.js';
import type { RawEvent } from '../src/types.js';

const claude = getAdapter('claude');
const DAY = 86_400_000;
const OK = { fiveHour: { utilization: 5 } };

let counter = 0;
function cfgDir(dir: string, creds: Record<string, unknown> | null): string {
  const cfg = join(dir, 'acct' + counter++); mkdirSync(cfg, { recursive: true });
  if (creds) writeFileSync(join(cfg, '.credentials.json'), JSON.stringify({ claudeAiOauth: creds }));
  return cfg;
}
const idleCreds = () => ({ accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() - 5 * DAY, refreshTokenExpiresAt: Date.now() + 30 * DAY });
const freshCreds = () => ({ accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() + 3600_000, refreshTokenExpiresAt: Date.now() + 30 * DAY });
const expiredLogin = () => ({ accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() - 5 * DAY, refreshTokenExpiresAt: Date.now() - 1.1 * DAY });

function rig(creds: Record<string, unknown>[], states: ('ok' | 'unauthenticated')[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'x056-idle-'));
  const reg = AccountRegistry.init(join(dir, 'accounts.json'), creds.map((c, i) => ({ name: 'n' + i, configDir: cfgDir(dir, c) })));
  states.forEach((s, i) => { if (s === 'unauthenticated') reg.markUnauthenticated('n' + i); });
  return { dir, reg: AccountRegistry.load(join(dir, 'accounts.json')) };
}

afterEach(() => { vi.restoreAllMocks(); hotCache.invalidate('accounts'); });

describe('idle Claude accounts (Fix A)', () => {
  it('does not call the usage endpoint, records no failure or backoff', async () => {
    const { dir, reg } = rig([idleCreds()]);
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockResolvedValue(OK as never);
    const probes = new UsageProbes(dir);
    const acct = reg.list()[0];
    expect(probes.idle(acct, Date.now())).toBe(true);
    expect(probes.refresh(acct, Date.now())).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    expect(probes.failure.size).toBe(0);
    expect(probes.backoffUntil.size).toBe(0);
  });

  it('drops an earlier auth failure and backoff once it sees the account idle', () => {
    const { dir, reg } = rig([idleCreds()]);
    const probes = new UsageProbes(dir);
    probes.failure.set('n0', { message: 'OAuth access token expired (401 from usage endpoint)', auth: true });
    probes.backoffUntil.set('n0', Date.now() + 1e6);
    expect(probes.due(reg.list()[0], Date.now())).toBe(false);
    expect(probes.failure.has('n0')).toBe(false);
    expect(probes.backoffUntil.has('n0')).toBe(false);
  });

  it('probes normally again after the credentials are renewed', async () => {
    const { dir, reg } = rig([idleCreds()]);
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockResolvedValue(OK as never);
    const probes = new UsageProbes(dir);
    const acct = reg.list()[0];
    expect(probes.due(acct, Date.now())).toBe(false);
    writeFileSync(join(acct.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: freshCreds() }));
    await probes.refresh(acct, Date.now());
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a 401 with a not-yet-expired token is still an auth failure', async () => {
    const { dir, reg } = rig([freshCreds()]);
    const { TokenExpiredError } = await import('../src/quota.js');
    vi.spyOn(claude, 'fetchUsage' as never).mockRejectedValue(new TokenExpiredError() as never);
    const probes = new UsageProbes(dir);
    await probes.refresh(reg.list()[0], Date.now());
    expect(probes.failure.get('n0')?.auth).toBe(true);
    expect(probes.backoffUntil.get('n0')).toBeGreaterThan(Date.now());
  });

  it('the loop skips idle accounts', async () => {
    const { dir, reg } = rig([idleCreds()]);
    const spy = vi.spyOn(claude, 'fetchUsage' as never).mockResolvedValue(OK as never);
    const loop = new AvailabilityLoop({ stateDir: dir, probes: new UsageProbes(dir), accounts: () => reg.list() });
    expect(await loop.tick()).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('an idle account\'s old 100% reading does not bench it', () => {
    const old = { at: Date.now() - 5 * DAY, quota: { fiveHour: { utilization: 100, resetsAt: new Date(Date.now() + 3600_000).toISOString() } } };
    expect(quotaLimit('claude', old, Date.now() / 1000)).toBeNull();
  });

  it('a refresh token that has ended is signed out, not idle', () => {
    const { dir, reg } = rig([expiredLogin()]);
    const probes = new UsageProbes(dir);
    expect(probes.idle(reg.list()[0], Date.now())).toBe(false);
    expect(probes.due(reg.list()[0], Date.now())).toBe(false);
  });

  it('rows carry idle, keep the old reading, and show no error', async () => {
    const { dir } = rig([idleCreds()]);
    writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify({ n0: { at: Date.now() - 5 * DAY, quota: OK } }));
    const rows = await controller(dir).accounts() as { idle?: boolean; quotaAt?: number; quotaError?: string; quotaStale?: boolean }[];
    expect(rows[0].idle).toBe(true);
    expect(rows[0].quotaAt).toBeLessThan(Date.now() - 4 * DAY);
    expect(rows[0].quotaStale).toBe(true);
    expect(rows[0].quotaError).toBeUndefined();
  });
});

function controller(stateDir: string): ApiController {
  return new ApiController(
    { deliveries: () => new DeliveryStore(stateDir), accountLoads: () => ({}), subscribe: () => () => {} } as never,
    stateDir,
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
  );
}

describe('expired login (Fix C)', () => {
  it('is not eligible, explains why, and is not written to accounts.json', () => {
    const { dir, reg } = rig([expiredLogin(), freshCreds()]);
    const before = readFileSync(join(dir, 'accounts.json'), 'utf8');
    const now = Math.floor(Date.now() / 1000);
    expect(reg.effectiveState('n0', now).kind).toBe('unauthenticated');
    const ex = reg.explain(now, 'claude', {}, { quotaReadings: {} });
    expect(ex.candidates.find((c) => c.name === 'n0')!.reasons).toContain('Login expired: sign in again');
    expect(ex.selected).toBe('n1');
    expect(readFileSync(join(dir, 'accounts.json'), 'utf8')).toBe(before);
  });

  it('row reads signed out with the expiry date, and offers no test sign-in', async () => {
    const { dir } = rig([expiredLogin()], ['unauthenticated']);
    const rows = await controller(dir).accounts() as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ loginExpired: true, state: { kind: 'unauthenticated' } });
    expect(typeof rows[0].loginExpiredAt).toBe('number');
    expect(rows[0].canTestSignin).toBeUndefined();
    expect(rows[0].idle).toBeUndefined();
  });

  it('a re-login clears it (derived, nothing stored)', () => {
    const { dir, reg } = rig([expiredLogin()]);
    const acct = reg.list()[0];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 120_000); // past the 60 s reader cache
    writeFileSync(join(acct.configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: freshCreds() }));
    expect(reg.effectiveState('n0', Math.floor(Date.now() / 1000)).kind).not.toBe('unauthenticated');
    vi.useRealTimers();
    void dir;
  });
});

describe('Test sign-in (Fix B)', () => {
  function tester(events: RawEvent[], opts: { timeoutMs?: number; never?: boolean; stderr?: string } = {}) {
    const calls: { args: string[]; env: NodeJS.ProcessEnv; kills: number }[] = [];
    const spawn: SigninSpawn = (_bin, args, _cwd, env, onEvent) => {
      const call = { args, env, kills: 0 }; calls.push(call);
      let finish!: (v: { code: number | null; signal: null; stderr?: string }) => void;
      const done = new Promise<{ code: number | null; signal: null; stderr?: string }>((r) => { finish = r; });
      if (!opts.never) setTimeout(() => { events.forEach(onEvent); finish({ code: 0, signal: null, ...(opts.stderr ? { stderr: opts.stderr } : {}) }); }, 5);
      return { kill: () => { call.kills++; finish({ code: null, signal: null }); }, interrupt: () => {}, done };
    };
    const { dir, reg } = rig([{ ...idleCreds() }], ['unauthenticated']);
    return { dir, reg, calls, t: new SigninTester(dir, { spawn, timeoutMs: opts.timeoutMs }), acct: reg.list()[0] };
  }
  const okResult: RawEvent = { type: 'result', subtype: 'success', is_error: false, result: 'OK' };

  it('a good turn proves the login: state ok, event logged, argv as specified', async () => {
    const { dir, t, acct, calls } = tester([okResult]);
    const r = await t.start(acct);
    expect(r.outcome).toBe('works');
    expect(AccountRegistry.load(join(dir, 'accounts.json')).list()[0].state.kind).toBe('ok');
    expect(calls[0].args).toEqual(['-p', 'Reply with the single word OK', '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '--no-session-persistence']);
    expect(calls[0].env.CLAUDE_CONFIG_DIR).toBe(acct.configDir);
    expect(calls[0].kills).toBe(0);
    expect(readFileSync(join(dir, 'events.jsonl'), 'utf8')).toMatch(/"type":"account_signin_test","name":"n0","outcome":"works"/);
    expect(t.last('n0')?.outcome).toBe('works');
  });

  it('a usage-limit answer proves the login and records the limit', async () => {
    const { dir, t, acct } = tester([{ type: 'result', is_error: true, api_error_status: 429, result: "You've hit your session limit" }]);
    const r = await t.start(acct);
    expect(r.outcome).toBe('limited');
    expect(AccountRegistry.load(join(dir, 'accounts.json')).list()[0].state.kind).toBe('limited');
  });

  it('an auth failure keeps unauthenticated and says so', async () => {
    const { dir, t, acct } = tester([{ type: 'result', is_error: true, result: 'OAuth session expired and could not be refreshed' }]);
    const r = await t.start(acct);
    expect(r.outcome).toBe('expired');
    expect(AccountRegistry.load(join(dir, 'accounts.json')).list()[0].state.kind).toBe('unauthenticated');
  });

  it('anything else changes nothing and reports the text', async () => {
    const { dir, t, acct } = tester([{ type: 'result', is_error: true, result: 'something odd' }]);
    const r = await t.start(acct);
    expect(r).toMatchObject({ outcome: 'unknown', text: 'something odd' });
    expect(AccountRegistry.load(join(dir, 'accounts.json')).list()[0].state.kind).toBe('unauthenticated');
  });

  it('kills only on timeout, and the outcome is unknown', async () => {
    const { t, acct, calls } = tester([], { never: true, timeoutMs: 30 });
    const r = await t.start(acct);
    expect(calls[0].kills).toBe(1);
    expect(r).toMatchObject({ outcome: 'unknown', text: 'the test timed out' });
  });

  it('is single flight per account', async () => {
    const { t, acct } = tester([okResult]);
    const first = t.start(acct);
    expect(t.isRunning('n0')).toBe(true);
    expect(() => t.start(acct)).toThrow(SigninTestBusy);
    await first;
    expect(t.isRunning('n0')).toBe(false);
  });

  it('the route refuses agent callers and untestable accounts, and rows expose canTestSignin', async () => {
    const { dir } = rig([idleCreds(), freshCreds()], ['unauthenticated', 'ok']);
    const c = controller(dir);
    await expect(c.testSignin({ name: 'n0', from: 'x' } as never)).rejects.toMatchObject({ response: { error: 'agent_caller' } });
    await expect(c.testSignin({ name: 'n0' }, { headers: { 'x-x056-caller': 'p:s' }, query: {} } as never)).rejects.toMatchObject({ response: { error: 'agent_caller' } });
    await expect(c.testSignin({ name: 'n1' })).rejects.toMatchObject({ response: { error: 'not_testable' } });
    const rows = await c.accounts() as { name: string; canTestSignin?: boolean }[];
    expect(rows.find((r) => r.name === 'n0')!.canTestSignin).toBe(true);
    expect(rows.find((r) => r.name === 'n1')!.canTestSignin).toBeUndefined();
  });
});
void utimesSync; void beforeEach;
