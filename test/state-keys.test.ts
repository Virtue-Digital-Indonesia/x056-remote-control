import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { createApp } from '../server/main.js';
import { AccountRegistry } from '../src/accounts.js';
import { gatewayDb } from '../server/gateway-db.js';
import { stateStore } from '../server/state-store.js';
import { mcpViaHeaders } from '../server/mcp-via.js';
import { KeyRateLimiter } from '../server/state-keys.controller.js';
import { createKey, keyForSecret, listKeys, revokeKey, touchKey, validatePrefixes } from '../server/state-keys.js';

let dir: string, app: INestApplication, base: string;
const token = 'state-keys-test-token-0123456789';

const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = auth) {
  const r = await fetch(base + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let data: any = null; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const produce = (secret: string | undefined, body: unknown) =>
  req('POST', '/api/state/produce', body, { 'Content-Type': 'application/json', ...(secret ? { 'X-X056-State-Key': secret } : {}) });
const ev = (ref = 'https://status.example/ahu') => [{ kind: 'url', ref, verified: true, transcriptChecked: true }];
const events = () => existsSync(join(dir, 'events.jsonl'))
  ? readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'state_producer_write')
  : [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'state-keys-'));
  AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'claude', configDir: join(dir, 'claude') }]);
  app = await createApp({ token, stateDir: dir, workspaceRoot: dir });
  await app.listen(0, '127.0.0.1'); base = await app.getUrl();
});
afterAll(async () => { await app?.close(); rmSync(dir, { recursive: true, force: true }); });

describe('key store', () => {
  it('creates a key, stores only the sha256 of the secret, lists, touches and revokes', () => {
    const { key, secret } = createKey(dir, { name: 'AHU drift watch', prefixes: ['service:ahu-', 'service:ahu-'] });
    expect(key.id).toMatch(/^spk_[0-9a-f]{8}$/);
    expect(secret).toMatch(/^x056sk_[A-Za-z0-9_-]{43}$/);
    expect(key.prefixes).toEqual(['service:ahu-']);
    const row = gatewayDb(dir).prepare('SELECT * FROM state_producer_keys WHERE id=?').get(key.id) as Record<string, unknown>;
    expect(row.key_hash).toBe(createHash('sha256').update(secret).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(secret.slice(7));
    expect(listKeys(dir).find((k) => k.id === key.id)).toMatchObject({ name: 'AHU drift watch', revokedAt: null, lastUsedAt: null });
    expect(keyForSecret(dir, secret)?.id).toBe(key.id);
    expect(keyForSecret(dir, secret + 'x')).toBeNull();
    expect(keyForSecret(dir, 'nope')).toBeNull();
    touchKey(dir, key.id);
    expect(listKeys(dir).find((k) => k.id === key.id)?.lastUsedAt).toMatch(/^\d{4}-/);
    expect(revokeKey(dir, key.id).revokedAt).toMatch(/^\d{4}-/);
    expect(keyForSecret(dir, secret)).toBeNull();
    expect(() => revokeKey(dir, 'spk_00000000')).toThrow(/no key/);
  });

  it('validates names and prefixes', () => {
    expect(() => createKey(dir, { name: '', prefixes: ['service:abc'] })).toThrow(/name/);
    expect(() => createKey(dir, { name: 'a\nb', prefixes: ['service:abc'] })).toThrow(/name/);
    expect(() => createKey(dir, { name: 'x'.repeat(61), prefixes: ['service:abc'] })).toThrow(/name/);
    expect(() => validatePrefixes([])).toThrow(/1-10/);
    expect(() => validatePrefixes(Array.from({ length: 11 }, (_, i) => `service:abc${i}`))).toThrow(/1-10/);
    expect(() => validatePrefixes(['service:'])).toThrow(/too broad/);
    expect(() => validatePrefixes(['service:ab'])).toThrow(/too broad/);
    expect(() => validatePrefixes(['Service:abc'])).toThrow(/look like/);
    expect(() => validatePrefixes(['memory:abc'])).toThrow(/look like/);
    expect(() => validatePrefixes(['service:ABC'])).toThrow(/look like/);
    // The gateway's own release, and every account, are never a key's.
    expect(() => validatePrefixes(['release:x05'], {})).toThrow(/release:x056-prod/);
    expect(() => validatePrefixes(['release:x056-prod'], {})).toThrow(/release:x056-prod/);
    expect(() => validatePrefixes(['release:my-prod'], { X056_STATE_RELEASE_ID: 'release:my-prod' })).toThrow(/release:my-prod/);
    expect(validatePrefixes(['release:x056-prod-staging'], {})).toEqual(['release:x056-prod-staging']);
    expect(() => validatePrefixes(['account:abc'])).toThrow(/account/);
    expect(() => validatePrefixes(['decision:abc'])).toThrow(/declared by the owner/);
    expect(validatePrefixes(['release:licence-portal', 'service:ahu-'])).toHaveLength(2);
  });

  it('refuses a second live key with the same name, allows it after revoke', () => {
    const a = createKey(dir, { name: 'dup name', prefixes: ['service:dup'] });
    expect(() => createKey(dir, { name: 'dup name', prefixes: ['service:dup'] })).toThrow(/already exists/);
    revokeKey(dir, a.key.id);
    expect(createKey(dir, { name: 'dup name', prefixes: ['service:dup'] }).key.id).not.toBe(a.key.id);
  });

  it('rate limiter: 60 per sliding minute', () => {
    let t = 0;
    const l = new KeyRateLimiter(60, 60_000, () => t);
    for (let i = 0; i < 60; i++) expect(l.take('k')).toBe(true);
    expect(l.take('k')).toBe(false);
    expect(l.take('other')).toBe(true);
    t = 60_001;
    expect(l.take('k')).toBe(true);
  });
});

describe('operator routes', () => {
  it('create (secret once), list (no secret), revoke', async () => {
    const c = await req('POST', '/api/state/keys', { name: 'licence backup', prefixes: ['release:licence-portal'] });
    expect(c.status).toBe(200);
    expect(c.data.secret).toMatch(/^x056sk_/);
    const l = await req('GET', '/api/state/keys');
    expect(l.status).toBe(200);
    expect(JSON.stringify(l.data)).not.toContain(c.data.secret);
    expect(JSON.stringify(l.data)).not.toContain('key_hash');
    expect(l.data.keys.some((k: any) => k.id === c.data.key.id)).toBe(true);
    const r = await req('POST', '/api/state/keys/revoke', { id: c.data.key.id });
    expect(r.status).toBe(200);
    expect(r.data.key.revokedAt).toBeTruthy();
    expect((await req('POST', '/api/state/keys/revoke', { id: 'spk_ffffffff' })).status).toBe(404);
    const bad = await req('POST', '/api/state/keys', { name: 'x', prefixes: ['account:abc'] });
    expect(bad.status).toBe(400);
    expect((await req('POST', '/api/state/keys', { name: 'x', prefixes: ['release:x056'] })).status).toBe(400);
  });

  it('needs the gateway auth', async () => {
    expect((await req('GET', '/api/state/keys', undefined, {})).status).toBe(401);
    expect((await req('POST', '/api/state/keys', { name: 'n', prefixes: ['service:abc'] }, { 'Content-Type': 'application/json' })).status).toBe(401);
  });

  it('an agent caller or the /mcp loopback cannot mint, list or revoke', async () => {
    const before = listKeys(dir).length;
    for (const extra of [{ callerProjectId: 'p', callerSessionId: 's' }, { from: { projectId: 'p' } }, { self: true }, { delegate: 'd1' }]) {
      const r = await req('POST', '/api/state/keys', { name: 'agent key', prefixes: ['service:abc'], ...extra });
      expect(r.status).toBe(403);
      expect(r.data.error).toBe('agent_caller');
    }
    expect((await req('POST', '/api/state/keys', { name: 'agent key', prefixes: ['service:abc'] }, { ...auth, 'X-X056-Caller': 'p/s' })).status).toBe(403);
    expect((await req('POST', '/api/state/keys', { name: 'agent key', prefixes: ['service:abc'] }, { ...auth, ...mcpViaHeaders({ kind: 'token' }) })).status).toBe(403);
    expect((await req('GET', '/api/state/keys', undefined, { ...auth, ...mcpViaHeaders({ kind: 'oauth', clientId: 'c1' }) })).status).toBe(403);
    expect((await req('GET', '/api/state/keys?callerProjectId=p', undefined)).status).toBe(403);
    expect((await req('POST', '/api/state/keys/revoke', { id: 'spk_00000000', self: true })).status).toBe(403);
    expect(listKeys(dir).length).toBe(before);
  });
});

describe('POST /api/state/produce', () => {
  it('writes observed, unverified evidence under the key actor, logs the write, touches the key', async () => {
    const { key, secret } = createKey(dir, { name: 'ahu watch', prefixes: ['service:ahu-'] });
    const before = events().length;
    const r = await produce(secret, { id: 'service:ahu-ocr', title: 'AHU OCR', fields: { health: { value: 'ok', evidence: ev() }, host: { value: 'ocr-1', evidence: ev(), staleAfterMs: 60_000 } } });
    expect(r.status).toBe(200);
    expect(r.data.changed).toBe(true);
    const e = stateStore(dir).get('service:ahu-ocr')!;
    expect(e.fields.health).toMatchObject({ value: 'ok', basis: 'observed', by: 'key:ahu watch', unverified: true });
    expect(e.fields.health.evidence![0].verified).toBeUndefined();
    expect((e.fields.health.evidence![0] as any).transcriptChecked).toBeUndefined();
    expect(e.fields.host.staleAfter).toBeTruthy();
    expect(stateStore(dir).history('service:ahu-ocr')[0]).toMatchObject({ actor: 'key:ahu watch', via: 'producer' });
    const log = events().slice(before);
    expect(log).toEqual([expect.objectContaining({ type: 'state_producer_write', key: key.id, name: 'ahu watch', entity: 'service:ahu-ocr', revision: 1 })]);
    expect(listKeys(dir).find((k) => k.id === key.id)?.lastUsedAt).toBeTruthy();
    // Same values again: no revision, still logged with revision null.
    const again = await produce(secret, { id: 'service:ahu-ocr', title: 'AHU OCR', fields: { health: { value: 'ok', evidence: ev() } } });
    expect(again.status).toBe(200);
    expect(again.data.changed).toBe(false);
    expect(again.data.entity.revision).toBe(1);
    expect(events().at(-1)).toMatchObject({ entity: 'service:ahu-ocr', revision: null });
  });

  it('a message evidence claiming verified is still not verified', async () => {
    const { secret } = createKey(dir, { name: 'msg claim', prefixes: ['service:msg'] });
    const r = await produce(secret, { id: 'service:msg-a', title: 'm', fields: { health: { value: 'ok', evidence: [{ kind: 'message', quote: 'owner said', verified: true }] } } });
    expect(r.status).toBe(200);
    expect(stateStore(dir).get('service:msg-a')!.fields.health.evidence![0].verified).toBeUndefined();
  });

  it('401 without a key, with a wrong one, a revoked one, or only the gateway token', async () => {
    const body = { id: 'service:ahu-x', title: 't', fields: { health: { value: 'ok', evidence: ev() } } };
    expect((await produce(undefined, body)).status).toBe(401);
    expect((await produce('x056sk_wrong', body)).status).toBe(401);
    expect((await req('POST', '/api/state/produce', body)).status).toBe(401);
    const { key, secret } = createKey(dir, { name: 'to revoke', prefixes: ['service:ahu-'] });
    revokeKey(dir, key.id);
    const r = await produce(secret, body);
    expect(r.status).toBe(401);
    expect(r.data.error).toBe('invalid_key');
    expect(stateStore(dir).get('service:ahu-x')).toBeNull();
  });

  it('403 outside the prefixes, and never the gateway release or an account', async () => {
    const { secret } = createKey(dir, { name: 'scoped', prefixes: ['service:scoped-'] });
    const r = await produce(secret, { id: 'service:other', title: 't', fields: { health: { value: 'ok', evidence: ev() } } });
    expect(r.status).toBe(403);
    expect(r.data.error).toBe('outside_prefix');
    expect((await produce(secret, { id: 'release:x056-prod', title: 't', fields: { backend: { value: 'abc', evidence: ev() } } })).status).toBe(403);
    expect((await produce(secret, { id: 'account:a', title: 't', fields: { signedIn: { value: true, evidence: ev() } } })).status).toBe(403);
  });

  it('400 without evidence and on a bad body; 409 over a declared value', async () => {
    const { secret } = createKey(dir, { name: 'rules', prefixes: ['service:rules-'] });
    const no = await produce(secret, { id: 'service:rules-a', title: 't', fields: { health: { value: 'ok', evidence: [] } } });
    expect(no.status).toBe(400);
    expect(no.data.error).toBe('evidence_required');
    expect((await produce(secret, { id: 'service:rules-a', title: 't', fields: { health: { value: 'ok' } } })).data.error).toBe('evidence_required');
    // decision: prefixes are refused at creation, so no key reaches a declared-only field.
    expect((await produce(secret, { id: 'decision:rules-a', title: 't', fields: { statement: { value: 'x', evidence: ev() } } })).status).toBe(403);
    expect((await produce(secret, { id: 'service:rules-a', fields: { health: { value: 'ok', evidence: ev() } } })).status).toBe(400);
    expect((await produce(secret, { id: 'service:rules-a', title: 't', fields: {} })).status).toBe(400);
    expect((await produce(secret, { id: 'service:rules-a', title: 't', fields: { health: { value: { x: 1 }, evidence: ev() } } })).status).toBe(400);
    // The owner declared a value: a key's observation does not replace it.
    stateStore(dir).set({ id: 'service:rules-b', expectedRevision: 0, title: 'b', fields: { host: { value: 'h1', basis: 'declared' } }, reason: 'owner' }, { kind: 'operator', actor: 'operator · set · panel · owner', via: 'panel' });
    const over = await produce(secret, { id: 'service:rules-b', title: 'b', fields: { host: { value: 'h2', evidence: ev() } } });
    expect(over.status).toBe(409);
    expect(over.data.error).toBe('weaker_basis');
    expect(stateStore(dir).get('service:rules-b')!.fields.host.value).toBe('h1');
  });

  it('413 over 64 KB', async () => {
    const { secret } = createKey(dir, { name: 'big', prefixes: ['service:big'] });
    const r = await produce(secret, { id: 'service:big-a', title: 't', fields: { health: { value: 'ok', evidence: ev('x'.repeat(70_000)) } } });
    expect(r.status).toBe(413);
  });

  it('429 after 60 writes in a minute', async () => {
    const { secret } = createKey(dir, { name: 'rate', prefixes: ['service:rate'] });
    const body = (i: number) => ({ id: 'service:rate-a', title: 't', fields: { health: { value: 'v' + i, evidence: ev() } } });
    for (let i = 0; i < 60; i++) expect((await produce(secret, body(i))).status).toBe(200);
    const r = await produce(secret, body(60));
    expect(r.status).toBe(429);
    expect(r.data.error).toBe('rate_limited');
  });
});
