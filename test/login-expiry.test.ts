import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cachedLoginExpiry, epochMs, loginDaysLeft, loginExpiry } from '../src/login-expiry.js';
import { LoginExpiryMonitor } from '../server/login-expiry.js';
import { noticeFor } from '../server/notices.js';
import type { Account } from '../src/accounts.js';

const dirs: string[] = [];
const mk = (creds?: string) => { const d = mkdtempSync(join(tmpdir(), 'lx-')); dirs.push(d); if (creds !== undefined) writeFileSync(join(d, '.credentials.json'), creds); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 13, 0, 0, 0);

describe('loginExpiry', () => {
  it('reads refreshTokenExpiresAt', () => {
    const d = mk(JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', refreshTokenExpiresAt: NOW + 5 * DAY } }));
    expect(loginExpiry(d)).toEqual({ expiresAt: NOW + 5 * DAY, source: 'refresh-token', hasTokens: true });
  });
  it('tolerates missing, empty and garbled files', () => {
    for (const d of [mk(), mk(''), mk('{not json'), mk('null'), mk('{}'), mk('{"claudeAiOauth":5}'), join(tmpdir(), 'no-such-dir-lx')])
      expect(loginExpiry(d)).toEqual({ expiresAt: null, source: 'none', hasTokens: false });
  });
  it('treats seconds as seconds and rejects junk', () => {
    expect(epochMs(1_800_000_000)).toBe(1_800_000_000_000);
    expect(epochMs(1_800_000_000_000)).toBe(1_800_000_000_000);
    for (const bad of [0, -5, NaN, '1800000000000', null, undefined]) expect(epochMs(bad)).toBeNull();
  });
  it('caches per minute', () => {
    const d = mk(JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshTokenExpiresAt: NOW + DAY } }));
    expect(cachedLoginExpiry(d, NOW).expiresAt).toBe(NOW + DAY);
    writeFileSync(join(d, '.credentials.json'), '');
    expect(cachedLoginExpiry(d, NOW + 30_000).expiresAt).toBe(NOW + DAY);
    expect(cachedLoginExpiry(d, NOW + 61_000).expiresAt).toBeNull();
  });
  it('days left', () => { expect(loginDaysLeft(NOW + 3.5 * DAY, NOW)).toBe(3); expect(loginDaysLeft(null, NOW)).toBeNull(); });
});

describe('LoginExpiryMonitor', () => {
  const acct = (name: string, configDir: string, over: Partial<Account> = {}) => ({ name, configDir, provider: 'claude', state: { kind: 'ok' }, ...over }) as Account;
  const setup = (expiry: { v: number | null }, accts?: Account[]) => {
    const state = mkdtempSync(join(tmpdir(), 'lxs-')); dirs.push(state);
    const clock = { t: NOW };
    const events: Array<Record<string, unknown>> = [];
    const list = accts ?? [acct('j', '/x')];
    const mon = () => new LoginExpiryMonitor({ stateDir: state, accounts: () => list, emit: (_k, d) => events.push(d), now: () => clock.t,
      read: () => ({ expiresAt: expiry.v, source: 'refresh-token', hasTokens: true }) });
    return { state, clock, events, mon };
  };

  it('sends each threshold once, across restarts', () => {
    const e = { v: NOW + 12 * DAY };
    const { clock, events, mon } = setup(e);
    mon().tick(); expect(events).toHaveLength(0);
    clock.t = NOW + 2.5 * DAY; mon().tick(); expect(events.map(x => x.threshold)).toEqual([10]);
    mon().tick(); expect(events).toHaveLength(1);
    clock.t = NOW + 9.5 * DAY; mon().tick(); expect(events.map(x => x.threshold)).toEqual([10, 3]);
    clock.t = NOW + 11.5 * DAY; mon().tick(); expect(events.map(x => x.threshold)).toEqual([10, 3, 1]);
    clock.t = NOW + 12.5 * DAY; mon().tick(); expect(events.map(x => x.threshold)).toEqual([10, 3, 1, 0]);
    mon().tick(); expect(events).toHaveLength(4);
  });
  it('sends only the nearest when several are skipped', () => {
    const { events, mon } = setup({ v: NOW + 2 * DAY });
    mon().tick(); expect(events.map(x => x.threshold)).toEqual([3]);
  });
  it('resets after a re-login moves the expiry forward', () => {
    const e = { v: NOW + 2 * DAY };
    const { clock, events, mon } = setup(e);
    mon().tick(); expect(events).toHaveLength(1);
    e.v = NOW + 60 * DAY; mon().tick(); expect(events).toHaveLength(1);
    clock.t = NOW + 55 * DAY; mon().tick(); expect(events).toHaveLength(2);
  });
  it('skips paused, unauthenticated, codex and no-data accounts', () => {
    const { events, mon } = setup({ v: NOW + DAY }, [acct('p', '/x', { paused: true }), acct('u', '/x', { state: { kind: 'unauthenticated' } as never }), acct('c', '/x', { provider: 'codex' })]);
    mon().tick(); expect(events).toHaveLength(0);
    const none = setup({ v: null }); none.mon().tick(); expect(none.events).toHaveLength(0);
  });
  it('writes no state file when nothing is tracked', () => {
    const { state, mon } = setup({ v: null }); mon().tick(); expect(existsSync(join(state, 'login-expiry.json'))).toBe(false);
  });
});

describe('noticeFor login_expiry', () => {
  const ev = (threshold: number, daysLeft: number) => ({ account: 'n', label: 'ahu.tiga', expiresAt: Date.UTC(2026, 10, 20, 5), daysLeft, threshold });
  it('is normal at 10 days and urgent at 3, 1 and expired', () => {
    expect(noticeFor('login_expiry', ev(10, 9))).toMatchObject({ tier: 'normal', category: 'needs_you', title: 'Account ahu.tiga signs out in 9 days', body: 'Sign in again from Accounts before Nov 20, 2026.', link: '/?accounts=1' });
    expect(noticeFor('login_expiry', ev(3, 3))?.tier).toBe('urgent');
    expect(noticeFor('login_expiry', ev(1, 1))?.title).toBe('Account ahu.tiga signs out in 1 day');
    expect(noticeFor('login_expiry', ev(0, 0))).toMatchObject({ tier: 'urgent', title: 'Account ahu.tiga login has expired' });
  });
});
