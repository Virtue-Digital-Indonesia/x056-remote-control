import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountRegistry } from '../src/accounts.js';
import { stateStore } from '../server/state-store.js';
import { accountEntityId, accountStateRows, startAccountProducer, type AccountProducer } from '../server/state-account-producer.js';

let dir: string;
const producers: AccountProducer[] = [];
const DAY = 86_400_000;

function claudeDir(name: string, creds: Record<string, unknown> | null, identity?: Record<string, unknown>) {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  if (creds) writeFileSync(join(d, '.credentials.json'), JSON.stringify({ claudeAiOauth: creds }));
  if (identity) writeFileSync(join(d, '.claude.json'), JSON.stringify({ oauthAccount: identity }));
  return d;
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'state-acct-')); });
afterEach(() => { for (const p of producers.splice(0)) p.stop(); rmSync(dir, { recursive: true, force: true }); });

const mk = () => { const p = startAccountProducer({ stateDir: dir, firstDelayMs: 3_600_000, intervalMs: 3_600_000, log: () => {} }); producers.push(p); return p; };

describe('account producer', () => {
  it('slugs names', () => {
    expect(accountEntityId('a')).toBe('account:a');
    expect(accountEntityId('Work Box!')).toBe('account:work-box-');
    expect(accountEntityId('_x')).toBe('account:a_x');
  });

  it('rows -> entities, observed with /api/accounts evidence, no email anywhere', async () => {
    const expires = Date.now() + 20 * DAY;
    const a = claudeDir('a', { accessToken: 'tok-secret-a', refreshToken: 'ref-secret-a', refreshTokenExpiresAt: expires, subscriptionType: 'max' }, { displayName: 'Efran', emailAddress: 'owner@example.com' });
    const b = claudeDir('b', { accessToken: '', refreshToken: '' }, { displayName: 'someone@example.com', emailAddress: 'someone@example.com' });
    const g = join(dir, 'g'); mkdirSync(g);
    writeFileSync(join(g, 'auth.json'), JSON.stringify({ email: 'chat@example.com', tokens: { access_token: 'x', refresh_token: 'y' } }));
    const reg = AccountRegistry.init(join(dir, 'accounts.json'), [
      { name: 'a', configDir: a }, { name: 'b', configDir: b }, { name: 'G', configDir: g, provider: 'codex' },
    ]);
    reg.setLabel('G', 'team@example.com');
    writeFileSync(join(dir, 'quota-cache.json'), JSON.stringify({ G: { at: Date.now(), quota: { planType: 'pro' } } }));

    const rows = accountStateRows(dir);
    expect(rows.map((r) => r.id)).toEqual(['account:a', 'account:b', 'account:g']);
    expect(JSON.stringify(rows)).not.toMatch(/@|secret/);

    await mk().tick();
    const store = stateStore(dir);
    const ea = store.get('account:a')!;
    expect(ea.title).toBe('Claude account a (Efran)');
    expect(ea.fields.signedIn).toMatchObject({ value: true, basis: 'observed', by: 'system:accounts' });
    expect(ea.fields.loginExpiresAt.value).toBe(new Date(expires).toISOString());
    expect(ea.fields.plan.value).toBe('max');
    expect(ea.fields.state.value).toBe('unknown');
    expect(ea.fields.signedIn.evidence).toEqual([{ kind: 'api', ref: '/api/accounts', verified: true }]);
    expect(ea.fields.signedIn.unverified).toBeUndefined();
    const eb = store.get('account:b')!;
    expect(eb.title).toBe('Claude account b');
    expect(eb.fields).toMatchObject({ signedIn: { value: false }, state: { value: 'unauthenticated' }, loginExpiresAt: { value: null }, plan: { value: null } });
    const eg = store.get('account:g')!;
    expect(eg.title).toBe('ChatGPT account G');
    expect(eg.fields.plan.value).toBe('pro');
    expect(eg.fields.signedIn.value).toBe(true);
    expect(JSON.stringify(store.list({ type: 'account', limit: 50 }))).not.toContain('@');
    for (const id of ['account:a', 'account:b', 'account:g']) expect(JSON.stringify(store.get(id))).not.toContain('@');
  });

  it('unchanged -> no new revision; a change -> one revision', async () => {
    const a = claudeDir('a', { accessToken: 't', refreshToken: 'r' });
    AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'a', configDir: a }]);
    const p = mk();
    await p.tick();
    expect(stateStore(dir).get('account:a')!.revision).toBe(1);
    await p.tick();
    // A fresh producer (as after a restart) writes the same values: still no revision.
    await mk().tick();
    expect(stateStore(dir).get('account:a')!.revision).toBe(1);
    const reg = AccountRegistry.load(join(dir, 'accounts.json'));
    reg.markUnauthenticated('a');
    await p.tick();
    const e = stateStore(dir).get('account:a')!;
    expect(e.revision).toBe(2);
    expect(e.fields.state.value).toBe('unauthenticated');
    expect(e.fields.signedIn.value).toBe(false);
  });

  it('logs a failure once and keeps going', async () => {
    const logs: string[] = [];
    const p = startAccountProducer({ stateDir: dir, firstDelayMs: 3_600_000, log: (m) => logs.push(m) });
    producers.push(p);
    await p.tick(); await p.tick(); // no accounts.json
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^state account producer:/);
  });
});
