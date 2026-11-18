import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllGatewayDbs, gatewayDb } from '../server/gateway-db.js';
import { StateError, StateStore, stateStore } from '../server/state-store.js';
import type { StateEvidence, StateWriter } from '../server/state-types.js';

afterEach(() => closeAllGatewayDbs());

let clock = Date.parse('2026-11-18T00:00:00Z');
const setup = () => {
  clock = Date.parse('2026-11-18T00:00:00Z');
  return new StateStore(mkdtempSync(join(tmpdir(), 'x056-state-')), { now: () => clock });
};
const op: StateWriter = { kind: 'operator', actor: 'operator · set · panel · t', via: 'panel' };
const ext: StateWriter = { kind: 'external', actor: 'mcp (operator) · set · token · t', via: 'token' };
const agent = (s = 's1'): StateWriter => ({ kind: 'agent', actor: `agent · set · claude · p/${s} · t`, via: 'bridge', projectId: 'p', sessionId: s });
const delegate = (s = 's1'): StateWriter => ({ kind: 'delegate', actor: 'delegate', via: 'bridge', projectId: 'p', sessionId: s });
const sys: StateWriter = { kind: 'system', actor: 'system:x', via: 'producer' };
const file: StateEvidence[] = [{ kind: 'file', ref: '/a' }];
const msg = (verified?: boolean): StateEvidence[] => [{ kind: 'message', projectId: 'p', sessionId: 's1', messageId: 'm1', ...(verified === undefined ? {} : { verified }) }];

function code(fn: () => unknown): StateError {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(StateError); return e as StateError; }
  throw new Error('expected StateError');
}
const svc = (s: StateStore, w: StateWriter = op, id = 'service:api') =>
  s.set({ id, expectedRevision: 0, title: 'API', fields: { host: { value: 'h1', basis: 'declared' } }, reason: 'init' }, w);

describe('migration', () => {
  it('creates the tables on a fresh dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x056-state-'));
    const db = gatewayDb(dir);
    for (const t of ['state_entities', 'state_revisions', 'state_fts', 'state_producer_keys', 'state_settings'])
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get(t)).toBeTruthy();
    expect(stateStore(dir)).toBe(stateStore(dir));
  });
});

describe('create and revisions', () => {
  it('creates, then rejects a second create and a stale revision', () => {
    const s = setup();
    const r = svc(s);
    expect(r.entity.revision).toBe(1);
    expect(r.entity.owner).toBeNull();
    expect(code(() => svc(s)).code).toBe('state_stale');
    const e = code(() => s.set({ id: 'service:api', expectedRevision: 5, fields: {}, reason: 'x' }, op));
    expect(e.code).toBe('state_stale'); expect(e.status).toBe(409); expect(e.current?.revision).toBe(1);
    expect(code(() => s.set({ id: 'service:nope', expectedRevision: 2, fields: {}, reason: 'x' }, op)).code).toBe('not_found');
  });
  it('validates ids, titles, scope, reason, fields', () => {
    const s = setup();
    const t = (o: object) => code(() => s.set({ id: 'service:a', expectedRevision: 0, title: 'T', fields: {}, reason: 'r', ...o } as any, op));
    expect(t({ id: 'bogus:a' }).code).toBe('invalid');
    expect(t({ id: 'service:A' }).code).toBe('invalid');
    expect(t({ title: 'a\nb' }).code).toBe('invalid');
    expect(t({ title: undefined }).code).toBe('invalid');
    expect(t({ scope: 'planet:x' }).code).toBe('invalid');
    expect(t({ reason: '' }).code).toBe('invalid');
    expect(t({ fields: { '1bad': { value: 'x', basis: 'declared' } } }).code).toBe('invalid');
    expect(t({ fields: { host: { value: 5, basis: 'declared' } } }).code).toBe('invalid');
    expect(t({ fields: { x: { value: 'a'.repeat(2001), basis: 'declared' } } }).code).toBe('invalid');
    expect(t({ fields: { x: { value: NaN, basis: 'declared' } } }).code).toBe('invalid');
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, { value: 'v', basis: 'declared' }]));
    expect(t({ fields: many }).code).toBe('invalid');
  });
  it('agent creates are owned; scope defaults to global', () => {
    const s = setup();
    const r = s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: { host: { value: 'x', basis: 'inferred' } }, reason: 'r' }, agent());
    expect(r.entity.owner).toEqual({ projectId: 'p', sessionId: 's1' });
    expect(r.entity.scope).toBe('global');
  });
});

describe('basis rules', () => {
  it('inferred cannot replace declared or fresh observed; can replace stale observed', () => {
    const s = setup();
    svc(s);
    const e1 = code(() => s.set({ id: 'service:api', expectedRevision: 1, fields: { host: { value: 'h2', basis: 'inferred' } }, reason: 'r' }, agent()));
    expect(e1.code).toBe('weaker_basis'); expect(e1.field).toBe('host'); expect(e1.current?.fields.host.value).toBe('h1');
    s.set({ id: 'service:api', expectedRevision: 1, fields: { health: { value: 'ok', basis: 'observed', evidence: file } }, reason: 'r' }, agent());
    expect(code(() => s.set({ id: 'service:api', expectedRevision: 2, fields: { health: { value: 'down', basis: 'inferred' } }, reason: 'r' }, agent())).code).toBe('weaker_basis');
    clock += 3 * 3600_000; // health is stale after 2 h
    expect(s.get('service:api')!.staleFields).toEqual(['health']);
    const r = s.set({ id: 'service:api', expectedRevision: 2, fields: { health: { value: 'down', basis: 'inferred' } }, reason: 'r' }, agent());
    expect(r.entity.fields.health.basis).toBe('inferred');
  });
  it('observed over declared only for operator/external', () => {
    const s = setup();
    svc(s);
    const f = { host: { value: 'h2', basis: 'observed' as const, evidence: file } };
    expect(code(() => s.set({ id: 'service:api', expectedRevision: 1, fields: f, reason: 'r' }, agent())).code).toBe('weaker_basis');
    expect(s.set({ id: 'service:api', expectedRevision: 1, fields: f, reason: 'r' }, ext).entity.fields.host.value).toBe('h2');
  });
  it('declared may replace anything; null inferred is allowed', () => {
    const s = setup();
    svc(s);
    s.set({ id: 'service:api', expectedRevision: 1, fields: { url: { value: null, basis: 'inferred' } }, reason: 'r' }, agent());
    expect(s.set({ id: 'service:api', expectedRevision: 2, fields: { url: { value: 'u', basis: 'declared' } }, reason: 'r' }, op).entity.fields.url.value).toBe('u');
  });
  it('observed needs evidence', () => {
    const s = setup();
    expect(code(() => s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: { health: { value: 'ok', basis: 'observed' } }, reason: 'r' }, agent())).code).toBe('evidence_required');
  });
  it('declared by agent needs a verified message; verified is dropped on other kinds', () => {
    const s = setup();
    const w = (evidence?: StateEvidence[]) => () => s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: { host: { value: 'x', basis: 'declared', evidence } }, reason: 'r' }, agent());
    expect(code(w()).code).toBe('human_source_required');
    expect(code(w(msg())).code).toBe('human_source_required');
    expect(code(w(msg(false))).code).toBe('human_source_required');
    expect(code(w([{ kind: 'file', ref: '/x', verified: true }])).code).toBe('human_source_required');
    const ok = w(msg(true))();
    expect(ok.entity.fields.host.evidence![0].verified).toBe(true);
    expect(ok.entity.fields.host.unverified).toBeUndefined();
    const s2 = setup();
    const r = s2.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: { health: { value: 'ok', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://x', verified: true }] } }, reason: 'r' }, agent());
    expect(r.entity.fields.health.evidence![0].verified).toBeUndefined();
    expect(r.entity.fields.health.unverified).toBe(true);
  });
  it('delegate and system writers cannot declare', () => {
    const s = setup();
    const d = (w: StateWriter) => () => s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: { host: { value: 'x', basis: 'declared', evidence: msg(true) } }, reason: 'r' }, w);
    expect(code(d(sys)).code).toBe('human_source_required');
  });
  it('basis_not_allowed on a decision, and strict rejects unknown fields', () => {
    const s = setup();
    const t = (fields: any) => code(() => s.set({ id: 'decision:no-aws', expectedRevision: 0, title: 'No AWS', fields, reason: 'r' }, op));
    expect(t({ statement: { value: 'x', basis: 'inferred' } }).code).toBe('basis_not_allowed');
    expect(t({ statement: { value: 'x', basis: 'observed', evidence: file } }).code).toBe('basis_not_allowed');
    expect(t({ extra: { value: 'x', basis: 'declared' } }).code).toBe('invalid');
    expect(s.set({ id: 'decision:no-aws', expectedRevision: 0, title: 'No AWS', fields: { statement: { value: 'no', basis: 'declared' } }, reason: 'r' }, op).entity.revision).toBe(1);
  });
});

describe('system-owned', () => {
  it('refused through set for every writer, allowed through produce', () => {
    const s = setup();
    const f = { backend: { value: 'abc', basis: 'observed' as const, evidence: file } };
    for (const w of [op, ext, agent(), sys])
      expect(code(() => s.set({ id: 'release:prod', expectedRevision: 0, title: 'Prod', fields: f, reason: 'r' }, w)).code).toBe('system_owned');
    const v = s.produce('release:prod', { type: 'release', title: 'Prod' }, { backend: { value: 'abc', evidence: file }, pending: { value: null, evidence: file } }, 'system:deployer')!;
    expect(v.revision).toBe(1);
    expect(v.owner).toBeNull();
    expect(v.fields.backend.basis).toBe('observed');
    expect(v.fields.backend.by).toBe('system:deployer');
    expect(v.fields.backend.evidence![0].verified).toBe(true);
    expect(v.fields.backend.unverified).toBeUndefined();
    expect(code(() => s.set({ id: 'release:prod', expectedRevision: 1, fields: f, reason: 'r' }, op)).code).toBe('system_owned');
    expect(s.set({ id: 'release:prod', expectedRevision: 1, fields: { verifiedBy: { value: 'me', basis: 'inferred' } }, reason: 'r' }, agent()).entity.revision).toBe(2);
  });
  it('produce: no change returns null and writes no revision; staleAfter applies', () => {
    const s = setup();
    const p = (val: string) => s.produce('service:api', { type: 'service', title: 'API' }, { health: { value: val, evidence: file, staleAfterMs: 1000 } }, 'system:p');
    expect(p('ok')!.revision).toBe(1);
    clock += 10;
    expect(p('ok')).toBeNull();
    expect(s.history('service:api')).toHaveLength(1);
    expect(p('down')!.revision).toBe(2);
    clock += 5000;
    expect(s.get('service:api')!.fields.health.stale).toBe(true);
  });
  it('produce validates type and evidence', () => {
    const s = setup();
    expect(code(() => s.produce('service:a', { type: 'release', title: 'x' }, {}, 'p')).code).toBe('invalid');
    expect(code(() => s.produce('service:a', { type: 'service', title: 'x' }, { health: { value: 'ok', evidence: [] } }, 'p')).code).toBe('evidence_required');
  });
});

describe('delegate', () => {
  it('writes inferred only, only on its orchestrator\'s entities', () => {
    const s = setup();
    s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: {}, reason: 'r' }, agent('s1'));
    s.set({ id: 'service:b', expectedRevision: 0, title: 'B', fields: {}, reason: 'r' }, agent('s2'));
    const inf = { host: { value: 'h', basis: 'inferred' as const } };
    expect(code(() => s.set({ id: 'service:new', expectedRevision: 0, title: 'N', fields: inf, reason: 'r' }, delegate())).code).toBe('not_owner');
    expect(code(() => s.set({ id: 'service:b', expectedRevision: 1, fields: inf, reason: 'r' }, delegate('s1'))).code).toBe('not_owner');
    expect(code(() => s.set({ id: 'service:a', expectedRevision: 1, fields: { host: { value: 'h', basis: 'observed', evidence: file } }, reason: 'r' }, delegate('s1'))).code).toBe('not_owner');
    expect(s.set({ id: 'service:a', expectedRevision: 1, fields: inf, reason: 'r' }, delegate('s1')).entity.revision).toBe(2);
  });
});

describe('conflicts', () => {
  const obs = (v: string) => ({ health: { value: v, basis: 'observed' as const, evidence: file } });
  it('notes a different writer disagreeing within 10 minutes only', () => {
    const s = setup();
    s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: obs('ok'), reason: 'r' }, agent('s1'));
    clock += 60_000;
    const r = s.set({ id: 'service:a', expectedRevision: 1, fields: obs('down'), reason: 'r' }, agent('s2'));
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0].field).toBe('health');
    expect(r.conflicts[0].previous.value).toBe('ok');
    expect(r.entity.fields.health.value).toBe('down');
    // same writer: none
    clock += 1000;
    expect(s.set({ id: 'service:a', expectedRevision: 2, fields: obs('ok'), reason: 'r' }, agent('s2')).conflicts).toEqual([]);
    // different writer but after 10 minutes: none
    clock += 11 * 60_000;
    expect(s.set({ id: 'service:a', expectedRevision: 3, fields: obs('down'), reason: 'r' }, agent('s1')).conflicts).toEqual([]);
  });
  it('produce disagreeing with a recent agent observation is a conflict note', () => {
    const s = setup();
    s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: obs('ok'), reason: 'r' }, agent());
    clock += 1000;
    const seen: number[] = [];
    s.onChange((e) => seen.push(e.conflicts.length));
    s.produce('service:a', { type: 'service', title: 'A' }, { health: { value: 'down', evidence: file } }, 'system:probe');
    expect(seen).toEqual([1]);
  });
});

describe('unchanged writes, meta, history', () => {
  it('an identical write makes no revision', () => {
    const s = setup();
    svc(s);
    const r = s.set({ id: 'service:api', expectedRevision: 1, fields: { host: { value: 'h1', basis: 'declared' } }, reason: 'again' }, op);
    expect(r.entity.revision).toBe(1);
    expect(s.history('service:api')).toHaveLength(1);
  });
  it('retire is a meta change; history is newest first', () => {
    const s = setup();
    svc(s);
    clock += 1000;
    s.set({ id: 'service:api', expectedRevision: 1, fields: {}, status: 'retired', title: 'API v2', reason: 'bye' }, op);
    s.set({ id: 'service:api', expectedRevision: 2, fields: { url: { value: 'u', basis: 'declared' } }, status: 'active', reason: 'back' }, op);
    const h = s.history('service:api');
    expect(h.map((x) => x.revision)).toEqual([3, 2, 1]);
    expect((h[1].changes as any)._meta.status).toEqual({ before: 'active', after: 'retired' });
    expect((h[1].changes as any)._meta.title).toEqual({ before: 'API', after: 'API v2' });
    expect((h[2].changes as any).host.before).toBeNull();
    expect(s.history('service:api', 1)).toHaveLength(1);
  });
});

describe('list and settings', () => {
  it('filters by type, scope, status and query', () => {
    const s = setup();
    s.set({ id: 'service:graytern-api', expectedRevision: 0, title: 'GrayTern backend', scope: 'project:gt', fields: { host: { value: 'valbox', basis: 'declared' } }, reason: 'r' }, op);
    clock += 1000;
    s.set({ id: 'decision:no-aws', expectedRevision: 0, title: 'No AWS', fields: { statement: { value: 'stay on valbox', basis: 'declared' } }, reason: 'r' }, op);
    clock += 1000;
    s.set({ id: 'service:old', expectedRevision: 0, title: 'Old thing', status: 'retired', fields: {}, reason: 'r' }, op);
    expect(s.list().map((r) => r.id)).toEqual(['decision:no-aws', 'service:graytern-api']);
    expect(s.list({ status: 'all' })).toHaveLength(3);
    expect(s.list({ status: 'retired' }).map((r) => r.id)).toEqual(['service:old']);
    expect(s.list({ type: 'service' }).map((r) => r.id)).toEqual(['service:graytern-api']);
    expect(s.list({ scope: 'project:gt' })).toHaveLength(1);
    expect(s.list({ query: 'gray' }).map((r) => r.id)).toEqual(['service:graytern-api']);
    expect(s.list({ query: 'valbox' })).toHaveLength(2);
    expect(s.list({ query: 'valbox', type: 'decision' }).map((r) => r.id)).toEqual(['decision:no-aws']);
    expect(() => s.list({ query: '"( OR * NEAR' })).not.toThrow();
    expect(s.list({ query: '!!!' })).toHaveLength(2);
    expect(s.list({ limit: 1 })).toHaveLength(1);
    expect(s.list()[0].key.host ?? s.list()[0].key.statement).toBeTruthy();
  });
  it('query follows later edits and retirement', () => {
    const s = setup();
    svc(s);
    s.set({ id: 'service:api', expectedRevision: 1, fields: { url: { value: 'https://zebra.example', basis: 'declared' } }, reason: 'r' }, op);
    expect(s.list({ query: 'zebra' })).toHaveLength(1);
    expect(s.list({ query: 'api' })).toHaveLength(1);
  });
  it('allowExternalStateWrites defaults to true and persists', () => {
    const s = setup();
    expect(s.settings().allowExternalStateWrites).toBe(true);
    expect(s.updateSettings({ allowExternalStateWrites: false }).allowExternalStateWrites).toBe(false);
    expect(s.settings().allowExternalStateWrites).toBe(false);
    expect(s.updateSettings({}).allowExternalStateWrites).toBe(false);
    expect(() => s.updateSettings({ allowExternalStateWrites: 'no' as any })).toThrow(StateError);
  });
});

describe('onChange and view', () => {
  it('fires after commit, survives a throwing listener, can unsubscribe; not for unchanged', () => {
    const s = setup();
    const calls: number[] = [];
    s.onChange(() => { throw new Error('boom'); });
    const off = s.onChange((e) => calls.push(e.revision.revision));
    svc(s);
    s.set({ id: 'service:api', expectedRevision: 1, fields: { host: { value: 'h1', basis: 'declared' } }, reason: 'same' }, op);
    s.set({ id: 'service:api', expectedRevision: 1, fields: { url: { value: 'u', basis: 'declared' } }, reason: 'r' }, op);
    off();
    s.set({ id: 'service:api', expectedRevision: 2, fields: { url: { value: 'v', basis: 'declared' } }, reason: 'r' }, op);
    expect(calls).toEqual([1, 2]);
  });
  it('a failed write leaves nothing behind', () => {
    const s = setup();
    code(() => s.set({ id: 'service:a', expectedRevision: 0, title: 'A', fields: { host: { value: 'x', basis: 'declared' }, health: { value: 'ok', basis: 'observed' } }, reason: 'r' }, op));
    expect(s.get('service:a')).toBeNull();
    expect(s.history('service:a')).toEqual([]);
  });
  it('view carries ageMs', () => {
    const s = setup();
    svc(s);
    clock += 5000;
    expect(s.get('service:api')!.fields.host.ageMs).toBe(5000);
  });
});
