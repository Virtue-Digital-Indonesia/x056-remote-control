import 'reflect-metadata';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeAllGatewayDbs } from '../server/gateway-db.js';
import { stateStore } from '../server/state-store.js';
import { PINNED_STATE_HEADER, StatePinError, expandStateRefs, humanAge, listPins, pinnedContext, pinsForEntity, setPin } from '../server/state-pins.js';
import { STATE_CONTEXT_CHAR_CAP, STATE_PIN_LIMIT, type StateWriter } from '../server/state-types.js';
import { stripMemoryContext, withMemoryContext } from '../src/memory-context.js';
import { cleanMemorySource } from '../server/memory-sources.js';
import { StateController } from '../server/state.controller.js';
import { SessionManager } from '../server/manager.js';
import { callerSig, convSubject } from '../server/caller-sig.js';

const op: StateWriter = { kind: 'operator', actor: 'operator · set · panel · t', via: 'panel' };
let dir: string;
const H = 60 * 60 * 1000;

function rec(id: string, fields: Record<string, { value: string | number | boolean | null; basis?: 'observed' | 'declared' | 'inferred' }>, title = id) {
  const prod = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, { value: f.value, evidence: [{ kind: 'api' as const, ref: '/api/version' }], staleAfterMs: 4 * H }]));
  return stateStore(dir).produce(id, { type: id.split(':')[0] as 'release', title }, prod, 'system:test');
}
const err = (fn: () => unknown): any => { try { fn(); } catch (e) { return e; } throw new Error('did not throw'); };

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'state-pins-')); });
afterEach(() => { closeAllGatewayDbs(); rmSync(dir, { recursive: true, force: true }); });

describe('pins', () => {
  it('appends in order, is idempotent, unpins, and lists by entity', () => {
    rec('release:a', { backend: { value: 'x' } });
    rec('release:b', { backend: { value: 'y' } });
    setPin(dir, 'project:p', 'release:b', true);
    setPin(dir, 'project:p', 'release:a', true);
    setPin(dir, 'project:p', 'release:b', true);
    expect(listPins(dir, 'project:p').map((p) => p.entityId)).toEqual(['release:b', 'release:a']);
    setPin(dir, 'space:s1', 'release:a', true);
    expect(pinsForEntity(dir, 'release:a').map((p) => p.scopeKey).sort()).toEqual(['project:p', 'space:s1']);
    setPin(dir, 'project:p', 'release:b', false);
    setPin(dir, 'project:p', 'release:b', true);
    expect(listPins(dir, 'project:p').map((p) => p.entityId)).toEqual(['release:a', 'release:b']);
  });
  it('refuses a 13th pin, an unknown entity and a bad scope', () => {
    for (let i = 0; i < STATE_PIN_LIMIT + 1; i++) rec(`release:r${i}`, { v: { value: i } });
    for (let i = 0; i < STATE_PIN_LIMIT; i++) setPin(dir, 'project:p', `release:r${i}`, true);
    const e = err(() => setPin(dir, 'project:p', `release:r${STATE_PIN_LIMIT}`, true));
    expect(e).toBeInstanceOf(StatePinError);
    expect([e.code, e.status]).toEqual(['pin_limit', 400]);
    expect(err(() => setPin(dir, 'project:q', 'release:nope', true)).code).toBe('not_found');
    expect(err(() => setPin(dir, 'global', 'release:r0', true)).code).toBe('invalid');
    expect(err(() => setPin(dir, 'project:a/b', 'release:r0', true)).code).toBe('invalid');
  });
});

describe('pinnedContext', () => {
  it('is empty with nothing pinned', () => {
    expect(pinnedContext(dir, ['project:p'])).toBe('');
  });
  it('space pins first, then project pins, deduped; null shows none; ages humanised', () => {
    rec('release:x056-prod', { backend: { value: 'cb8e45b' }, pending: { value: null } }, 'x056 gateway, production');
    rec('service:api', { health: { value: 'ok' } }, 'API');
    setPin(dir, 'project:p', 'service:api', true);
    setPin(dir, 'project:p', 'release:x056-prod', true);
    setPin(dir, 'space:s1', 'release:x056-prod', true);
    const t = pinnedContext(dir, ['project:p', 'space:s1'], Date.now() + 2 * H);
    expect(t.split('\n')).toEqual([
      PINNED_STATE_HEADER,
      'release:x056-prod · x056 gateway, production · rev 1',
      '  backend = cb8e45b (observed, 2 h ago)',
      '  pending = none (observed, 2 h ago)',
      'service:api · API · rev 1',
      '  health = ok (observed, 2 h ago)',
    ]);
  });
  it('marks stale fields, cuts long values and skips retired records', () => {
    rec('service:long', { note: { value: 'z'.repeat(400) } });
    rec('service:gone', { health: { value: 'ok' } });
    stateStore(dir).set({ id: 'service:gone', expectedRevision: 1, status: 'retired', fields: {}, reason: 'retire' }, op);
    setPin(dir, 'project:p', 'service:gone', true);
    setPin(dir, 'project:p', 'service:long', true);
    const t = pinnedContext(dir, ['project:p'], Date.now() + 5 * H);
    expect(t).not.toContain('service:gone');
    const line = t.split('\n').find((l) => l.startsWith('  note = '))!;
    expect(line).toContain('(observed, 5 h ago, STALE)');
    expect(line.slice('  note = '.length, line.indexOf(' (observed')).length).toBe(160);
  });
  it('caps at 12 entities and at the char cap, with a "more pinned" line', () => {
    for (let i = 0; i < 12; i++) rec(`release:s${i}`, { v: { value: i } });
    for (let i = 0; i < 12; i++) rec(`release:p${i}`, { v: { value: i } });
    for (let i = 0; i < 12; i++) { setPin(dir, 'space:s', `release:s${i}`, true); setPin(dir, 'project:p', `release:p${i}`, true); }
    const t = pinnedContext(dir, ['project:p', 'space:s']);
    expect(t).toContain('release:s11');
    expect(t).not.toContain('release:p0 ');
    expect(t.trim().endsWith('(12 more pinned: state_list)')).toBe(true);

    // char cap: big entities
    const big = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}`, { value: 'q'.repeat(200) }]));
    for (let i = 0; i < 6; i++) rec(`service:big${i}`, big);
    for (let i = 0; i < 6; i++) setPin(dir, 'project:big', `service:big${i}`, true);
    const b = pinnedContext(dir, ['project:big']);
    expect(b.length).toBeLessThanOrEqual(STATE_CONTEXT_CHAR_CAP);
    const shown = b.split('\n').filter((l) => l.startsWith('service:big')).length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(6);
    expect(b.endsWith(`(${6 - shown} more pinned: state_list)`)).toBe(true);
  });
  it('humanAge', () => {
    expect([humanAge(30_000), humanAge(5 * 60_000), humanAge(3 * H), humanAge(72 * H)]).toEqual(['30 s', '5 min', '3 h', '3 d']);
  });
});

describe('[[state:]] expansion', () => {
  it('expands to up to 4 fields, or not found; never touches other text', () => {
    rec('release:x056-prod', { backend: { value: 'cb8e45b' }, panel: { value: 'e957fcb' }, a: { value: 1 }, b: { value: 2 }, c: { value: 3 } });
    const t = expandStateRefs(dir, 'Live: [[state:release:x056-prod]] and [[state:release:nope]].', Date.now() + 2 * H);
    expect(t).toBe('Live: [state release:x056-prod: backend=cb8e45b (observed, 2 h ago); panel=e957fcb (observed, 2 h ago); a=1 (observed, 2 h ago); b=2 (observed, 2 h ago)] and [state release:nope: not found].');
    expect(expandStateRefs(dir, 'plain')).toBe('plain');
  });
  it('the stored note keeps the reference; only the injected text is expanded', () => {
    rec('release:r', { backend: { value: 'abc' } });
    setPin(dir, 'project:p', 'release:r', true);
    const fake = { opts: { stateDir: dir }, projectContext: () => ({ resolve: () => ({ spaceId: undefined }) }) };
    const note = 'Shared project memory\n[m1 rev 1] Release\nsee [[state:release:r]]';
    const out = SessionManager.prototype.withPinnedState.call(fake as any, 'p', 's', note);
    expect(out.startsWith(PINNED_STATE_HEADER)).toBe(true);
    expect(out).toContain('see [state release:r: backend=abc');
    expect(note).toContain('[[state:release:r]]');
  });
});

describe('injection and readback', () => {
  it('injects pins alone when memory is empty, space first, and the prompt reads back clean', () => {
    rec('release:sp', { backend: { value: 'one' } });
    rec('release:pp', { backend: { value: 'two' } });
    setPin(dir, 'space:S', 'release:sp', true);
    setPin(dir, 'project:p', 'release:pp', true);
    const fake = { opts: { stateDir: dir }, projectContext: () => ({ resolve: () => ({ spaceId: 'S' }) }) };
    const block = SessionManager.prototype.withPinnedState.call(fake as any, 'p', 's', '');
    expect(block.indexOf('release:sp')).toBeLessThan(block.indexOf('release:pp'));
    const prompt = 'deploy it please';
    const injected = withMemoryContext(prompt, block);
    expect(injected).toContain('[Pinned state]');
    expect(stripMemoryContext(injected)).toBe(prompt);
    expect(cleanMemorySource(injected)).toBe(prompt);
    // with memory text as well
    const both = withMemoryContext(prompt, SessionManager.prototype.withPinnedState.call(fake as any, 'p', 's', 'Shared project memory\nnote'));
    expect(stripMemoryContext(both)).toBe(prompt);
    // slash commands never get it
    expect(withMemoryContext('/compact', block)).toBe('/compact');
  });
  it('a state failure yields the memory text unchanged', () => {
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, 'x');
    const fake = { opts: { stateDir: file }, projectContext: () => { throw new Error('x'); } };
    expect(SessionManager.prototype.withPinnedState.call(fake as any, 'p', 's', 'mem')).toBe('mem');
  });
});

describe('routes', () => {
  const manager = {
    listProjects: () => ({ projects: [{ id: 'p' }, { id: 'q' }] }),
    listConversations: (pid: string) => (pid === 'p' ? [{ sessionId: 's' }] : []),
    historyContext: () => ({ adapter: { id: 'claude' } }),
    projectContext: () => ({ resolve: () => ({ spaceId: 'S1' }) }),
    broadcast: () => {},
    broadcastTransient: () => {},
  };
  const ctl = () => new StateController(manager as any, dir);
  it('operator pins anywhere; GET by scope and by entity', () => {
    rec('release:r', { backend: { value: 'abc' } });
    const r = ctl().pin({ scope: 'project:q', entityId: 'release:r', pinned: true });
    expect(r.scopeKey).toBe('project:q');
    expect(r.limit).toBe(12);
    expect(r.pins[0]).toMatchObject({ entityId: 'release:r', position: 0, entity: { id: 'release:r', key: { backend: { value: 'abc' } } } });
    expect(ctl().pins('project:q').pins).toHaveLength(1);
    expect(ctl().pins(undefined, 'release:r').pins.map((p: any) => p.scopeKey)).toEqual(['project:q']);
  });
  it('an agent pins only into its own project or space, signed or not', () => {
    rec('release:r', { backend: { value: 'abc' } });
    const c = ctl();
    const req = { headers: { 'x-x056-caller': 'p/s', 'x-x056-caller-sig': callerSig(dir, convSubject('p', 's')) } } as any;
    expect(c.pin({ scope: 'project:p', entityId: 'release:r', pinned: true, callerProjectId: 'p', callerSessionId: 's' }, req).pins).toHaveLength(1);
    expect(c.pin({ scope: 'space:S1', entityId: 'release:r', pinned: true, callerProjectId: 'p', callerSessionId: 's' }, req).pins).toHaveLength(1);
    const e = err(() => c.pin({ scope: 'project:q', entityId: 'release:r', pinned: true, callerProjectId: 'p', callerSessionId: 's' }, req));
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse().error).toBe('scope_not_allowed');
    // Unsigned (owner, 2026-11-19): allowed, same scope limit.
    expect(c.pin({ scope: 'project:p', entityId: 'release:r', pinned: false, callerProjectId: 'p', callerSessionId: 's' }).pins.filter((x: any) => x.scopeKey === 'project:p')).toHaveLength(0);
    expect(err(() => c.pin({ scope: 'project:q', entityId: 'release:r', pinned: true, callerProjectId: 'p', callerSessionId: 's' })).getStatus()).toBe(403);
    const d = err(() => c.pin({ scope: 'space:other', entityId: 'release:r', pinned: true, delegate: { of: 'p/s', id: 'd1' } }));
    expect(d.getStatus()).toBe(403);
  });
  it('errors are JSON with the right status', () => {
    const c = ctl();
    const nf = err(() => c.pin({ scope: 'project:p', entityId: 'release:nope', pinned: true }));
    expect([nf.getStatus(), nf.getResponse().error]).toEqual([404, 'not_found']);
    const bad = err(() => c.pins('global'));
    expect([bad.getStatus(), bad.getResponse().error]).toEqual([400, 'invalid']);
    const miss = err(() => c.pin({ scope: 'project:p', entityId: 'release:r' } as any));
    expect(miss.getStatus()).toBe(400);
  });
});

describe('state_pin MCP tool', () => {
  it('defaults scope to the caller\'s own project, sends its identity, validates against the output schema', async () => {
    const { vi } = await import('vitest');
    const { Ajv } = await import('ajv');
    vi.stubEnv('X056_SELF_PROJECT_ID', 'own-p'); vi.stubEnv('X056_SELF_SESSION_ID', 'own-s'); vi.resetModules();
    try {
      const { TOOLS, callToolResult } = await import('../scripts/x056-mcp-tools.mjs');
      const api = vi.fn(async () => ({ scopeKey: 'project:own-p', pins: [{ scopeKey: 'project:own-p', entityId: 'release:r', position: 0, createdAt: 'x', entity: { id: 'release:r', title: 'R' } }], limit: 12 }));
      const out = await callToolResult(api as any, 'state_pin', { entity_id: 'release:r', pinned: true });
      const [path, opts] = api.mock.calls[0] as any;
      expect(path).toBe('/api/state/pins');
      expect(JSON.parse(opts.body)).toEqual({ scope: 'project:own-p', entityId: 'release:r', pinned: true, callerProjectId: 'own-p', callerSessionId: 'own-s' });
      expect(out.content[0].text).toContain('pinned release:r in project:own-p (1 of 12)');
      const spec = TOOLS.find((t: any) => t.name === 'state_pin')!;
      expect(spec.annotations.readOnlyHint).toBe(false);
      expect(new Ajv({ strict: true }).compile(spec.outputSchema)(out.structuredContent)).toBe(true);
      await expect(callToolResult(api as any, 'state_pin', { entity_id: 'release:r' })).rejects.toThrow('Invalid tool arguments');
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });
});
