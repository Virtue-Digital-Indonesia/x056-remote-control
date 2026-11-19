import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateController } from '../server/state.controller.js';
import { stateStore } from '../server/state-store.js';
import { ConversationJournal } from '../server/conversation-journal.js';
import { MCP_VIA_HEADER, MCP_VIA_SECRET_HEADER, mcpViaHeaders } from '../server/mcp-via.js';
import { callerSig, convSubject, delegateSubject } from '../server/caller-sig.js';

let dir: string;
let events: Array<[string, Record<string, unknown>]>;
let transient: Array<[string, Record<string, unknown>]>;
let ctl: StateController;

function fakeManager() {
  return {
    listProjects: () => ({ projects: [{ id: 'p' }] }),
    listConversations: (pid: string) => (pid === 'p' ? [{ sessionId: 's' }, { sessionId: 'orch' }] : []),
    historyContext: () => ({ adapter: { id: 'claude' } }),
    broadcast: (k: string, d: Record<string, unknown>) => events.push([k, d]),
    broadcastTransient: (k: string, d: Record<string, unknown>) => transient.push([k, d]),
  };
}
const viaReq = (extra: Record<string, string> = {}, auth: any = { kind: 'token' }) => ({ headers: { ...mcpViaHeaders(auth), ...extra } }) as any;
const svc = (extra: Record<string, unknown> = {}) => ({ id: 'service:ahu-ocr', expectedRevision: 0, title: 'AHU OCR', reason: 'seen', fields: { health: { value: 'ok', basis: 'inferred' } }, ...extra });
/** A request from a conversation's stdio bridge, signed as the manager wires it. */
const signed = (pid = 'p', sid = 's') => ({ headers: { 'x-x056-caller': `${pid}/${sid}`, 'x-x056-caller-sig': callerSig(dir, convSubject(pid, sid)) } }) as any;
const delegateReq = (id: string, pid = 'p', sid = 'orch') => ({ headers: { 'x-x056-caller': `delegate:${id}@${pid}/${sid}`, 'x-x056-caller-sig': callerSig(dir, delegateSubject(id, pid, sid)) } }) as any;
const err = (fn: () => unknown) => { try { fn(); } catch (e: any) { return e; } throw new Error('did not throw'); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'state-ctl-'));
  events = []; transient = [];
  ctl = new StateController(fakeManager() as any, dir, { getClient: (id: string) => ({ client_name: id === 'c1' ? 'My  Assistant·x' : undefined }) } as any);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('writer resolution', () => {
  it('operator when nothing identifies the caller', () => {
    const r = ctl.set(svc() as any, { headers: {} } as any);
    expect(r.entity.fields.health.by).toBe('operator · set · panel · seen');
  });
  it('agent from the caller conversation, provider from the conversation', () => {
    const r = ctl.set(svc({ callerProjectId: 'p', callerSessionId: 's' }) as any, signed());
    expect(r.entity.fields.health.by).toBe('agent · set · claude · p/s · seen');
    expect(r.entity.owner).toEqual({ projectId: 'p', sessionId: 's' });
  });
  it('rejects an agent naming a conversation that does not exist', () => {
    expect(err(() => ctl.set(svc({ callerProjectId: 'p', callerSessionId: 'nope' }) as any)).getStatus()).toBe(400);
  });
  it('delegate acts for its orchestrator', () => {
    ctl.set(svc({ callerProjectId: 'p', callerSessionId: 'orch' }) as any, signed('p', 'orch'));
    const r = ctl.set(svc({ expectedRevision: 1, delegate: { of: 'p/orch', id: 'd1' }, from: 'orch', fields: { health: { value: 'down', basis: 'inferred' } } }) as any, delegateReq('d1'));
    expect(r.entity.fields.health.by).toBe('delegate · set · d1 of p/orch · seen');
  });
  it('external /mcp client: needs the trusted via pair, setting on, actor with sanitised client name, event logged', () => {
    const r = ctl.set(svc() as any, viaReq({}, { kind: 'oauth', clientId: 'c1' }));
    expect(r.entity.fields.health.by).toBe('mcp (operator) · set · My Assistant x · seen');
    const row = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.type === 'state_external_write');
    expect(row).toMatchObject({ id: 'service:ahu-ocr', revision: 1, fields: ['health'] });
  });
  it('a plain caller cannot claim to be /mcp: wrong secret means operator', () => {
    const r = ctl.set(svc() as any, { headers: { [MCP_VIA_HEADER]: 'token', [MCP_VIA_SECRET_HEADER]: 'guess' } } as any);
    expect(r.entity.fields.health.by).toMatch(/^operator/);
  });
  it('agent markers on /mcp are 403 agent_caller', () => {
    for (const [body, headers] of [[{ from: 's' }, {}], [{ self: 's' }, {}], [{ delegate: { of: 'p/s', id: 'd' } }, {}], [{}, { 'x-x056-caller': 'p/s' }]] as const) {
      const e = err(() => ctl.set(svc(body) as any, viaReq(headers as any)));
      expect(e.getStatus()).toBe(403);
      expect(e.getResponse().error).toBe('agent_caller');
    }
  });
  it('external writes off is 403 external_state_writes_off', () => {
    ctl.updateSettings({ allowExternalStateWrites: false });
    const e = err(() => ctl.set(svc() as any, viaReq()));
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse().error).toBe('external_state_writes_off');
  });
});

describe('evidence', () => {
  const journal = (rows: any[]) => rows.forEach((r) => new ConversationJournal(dir).record('session_started', { projectId: 'p', sessionId: 's', displayPrompt: r.text, messageId: r.id, sender: r.sender }, '2026-11-18T00:00:00Z'));
  const decision = (messageId: string, extra: Record<string, unknown> = {}) => ({
    id: 'decision:no-aws', expectedRevision: 0, title: 'No AWS', reason: 'owner said so', callerProjectId: 'p', callerSessionId: 's',
    fields: { statement: { value: 'no AWS', basis: 'declared', evidence: [{ kind: 'message', projectId: 'p', sessionId: 's', messageId, verified: true }] } }, ...extra,
  });
  it('strips a client verified flag from every evidence item', () => {
    const r = ctl.set(svc({ fields: { health: { value: 'ok', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://x', verified: true }] } } }) as any, { headers: {} } as any);
    expect(r.entity.fields.health.evidence![0].verified).toBeUndefined();
  });
  it('a human message is verified; the declared write lands', () => {
    journal([{ id: 'm1', text: 'no aws please' }]);
    const r = ctl.set(decision('m1') as any, signed());
    expect(r.entity.fields.statement.evidence![0].verified).toBe(true);
  });
  it('an agent-sent message is not verified, so declared is refused', () => {
    journal([{ id: 'm2', text: 'pretend', sender: { kind: 'conversation', sessionId: 'x', messageId: 'm2' } }]);
    const e = err(() => ctl.set(decision('m2') as any, signed()));
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse().error).toBe('human_source_required');
  });
  const quoted = (quote: string) => ({
    id: 'decision:no-aws', expectedRevision: 0, title: 'No AWS', reason: 'owner said so', callerProjectId: 'p', callerSessionId: 's',
    fields: { statement: { value: 'no AWS', basis: 'declared', evidence: [{ kind: 'message', projectId: 'p', sessionId: 's', quote }] } },
  });
  it('a quote of the owner\'s words finds the message and fills its id', () => {
    journal([{ id: 'm3', text: 'Ok, we are   NOT moving to AWS this year.' }]);
    const r = ctl.set(quoted('not moving to aws') as any, signed());
    expect(r.entity.fields.statement.evidence![0]).toMatchObject({ messageId: 'm3', verified: true });
  });
  it('a quote found only in an agent-sent message is refused', () => {
    journal([{ id: 'm4', text: 'we are not moving to aws', sender: { kind: 'mcp', messageId: 'm4' } }]);
    expect(err(() => ctl.set(quoted('not moving to aws') as any, signed())).getResponse().error).toBe('human_source_required');
  });
  it('a quote shorter than 8 characters is refused', () => {
    journal([{ id: 'm5', text: 'no aws' }]);
    expect(err(() => ctl.set(quoted('no aws') as any, signed())).getResponse().error).toBe('human_source_required');
  });
  it('a message that does not exist is not verified', () => {
    expect(err(() => ctl.set(decision('missing') as any, signed())).getResponse().error).toBe('human_source_required');
  });
});

describe('signed caller identity (phase 2)', () => {
  const observed = (extra: Record<string, unknown> = {}) => svc({ callerProjectId: 'p', callerSessionId: 's', fields: { health: { value: 'ok', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://x' }] } }, ...extra });
  it('no signature: unsigned agent, inferred only, owner null, actor says so', () => {
    const r = ctl.set(svc({ callerProjectId: 'p', callerSessionId: 's' }) as any, { headers: {} } as any);
    expect(r.entity.fields.health.by).toBe('agent (unsigned) · set · claude · p/s · seen');
    expect(r.entity.owner).toBeNull();
    const e = err(() => ctl.set(observed({ id: 'service:other' }) as any, { headers: {} } as any));
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse()).toMatchObject({ error: 'unsigned_caller', field: 'health' });
  });
  it('a wrong signature, a signature for another conversation, or a mismatched caller header is unsigned', () => {
    const bad = [
      { 'x-x056-caller': 'p/s', 'x-x056-caller-sig': 'ab'.repeat(32) },
      { 'x-x056-caller': 'p/s', 'x-x056-caller-sig': callerSig(dir, convSubject('p', 'orch')) },
      { 'x-x056-caller': 'p/orch', 'x-x056-caller-sig': callerSig(dir, convSubject('p', 's')) },
      { 'x-x056-caller-sig': callerSig(dir, convSubject('p', 's')) },
    ];
    for (const headers of bad) expect(err(() => ctl.set(observed() as any, { headers } as any)).getResponse().error).toBe('unsigned_caller');
  });
  it('signed: observed with evidence lands and the conversation owns what it creates', () => {
    const r = ctl.set(observed() as any, signed());
    expect(r.entity.fields.health.by).toBe('agent · set · claude · p/s · seen');
    expect(r.entity.owner).toEqual({ projectId: 'p', sessionId: 's' });
  });
  it('declared needs a signed caller even with a real owner message', () => {
    new ConversationJournal(dir).record('session_started', { projectId: 'p', sessionId: 's', displayPrompt: 'no aws please', messageId: 'm1' }, '2026-11-18T00:00:00Z');
    const body = { id: 'decision:no-aws', expectedRevision: 0, title: 'No AWS', reason: 'owner said so', callerProjectId: 'p', callerSessionId: 's',
      fields: { statement: { value: 'no AWS', basis: 'declared', evidence: [{ kind: 'message', projectId: 'p', sessionId: 's', messageId: 'm1' }] } } };
    expect(err(() => ctl.set(body as any, { headers: {} } as any)).getResponse().error).toBe('unsigned_caller');
    expect(ctl.set(body as any, signed()).entity.fields.statement.evidence![0].verified).toBe(true);
  });
  it('delegate: signed for its own subject; unsigned is treated as an unsigned agent', () => {
    ctl.set(svc({ callerProjectId: 'p', callerSessionId: 'orch' }) as any, signed('p', 'orch'));
    const body = (rev: number, v: string, extra: Record<string, unknown> = {}) => svc({ expectedRevision: rev, delegate: { of: 'p/orch', id: 'd1' }, from: 'orch', fields: { health: { value: v, basis: 'inferred' } }, ...extra });
    expect(ctl.set(body(1, 'a') as any, delegateReq('d1')).entity.fields.health.by).toBe('delegate · set · d1 of p/orch · seen');
    // A signature for another delegate id does not count: unsigned agent, delegate still named.
    const other = { headers: { 'x-x056-caller': 'delegate:d1@p/orch', 'x-x056-caller-sig': callerSig(dir, delegateSubject('d2', 'p', 'orch')) } } as any;
    expect(ctl.set(body(2, 'b') as any, other).entity.fields.health.by).toBe('agent (unsigned) · set · delegate d1 of p/orch · seen');
    // A conversation signature is not a delegate signature.
    expect(ctl.set(body(3, 'c') as any, signed('p', 'orch')).entity.fields.health.by).toMatch(/^agent \(unsigned\) · set · delegate d1/);
    // As an unsigned agent it may create (owner null), which a signed delegate may not, but still only inferred.
    const created = ctl.set(body(0, 'x', { id: 'service:by-unsigned-delegate' }) as any, { headers: {} } as any).entity;
    expect([created.owner, created.fields.health.basis]).toEqual([null, 'inferred']);
    const observedTry = err(() => ctl.set(svc({ id: 'service:by-unsigned-delegate', expectedRevision: 1, delegate: { of: 'p/orch', id: 'd1' }, from: 'orch', fields: { health: { value: 'y', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://x' }] } } }) as any, { headers: {} } as any));
    expect(observedTry.getStatus()).toBe(403);
  });
  it('the operator and /mcp paths are unchanged', () => {
    expect(ctl.set(observed({ callerProjectId: undefined, callerSessionId: undefined }) as any, { headers: {} } as any).entity.fields.health.by).toMatch(/^operator/);
    expect(ctl.set(svc({ id: 'service:ext' }) as any, viaReq()).entity.fields.health.by).toMatch(/^mcp \(operator\)/);
  });
});

describe('mcp evidence transcript check (phase 3)', () => {
  const mcpObserved = (ev: Record<string, unknown>, basis = 'observed') =>
    svc({ callerProjectId: 'p', callerSessionId: 's', fields: { health: { value: 'ok', basis, evidence: [{ kind: 'mcp', server: 'Obscura', tool: 'get_document', ...ev }] } } });
  let calls: string[][];
  beforeEach(() => {
    calls = [];
    ctl.mcpEvidence = (pid, sid, server, tool) => { calls.push([pid, sid, server, tool]); return server === 'Obscura' && tool === 'get_document'; };
  });
  it('a signed agent with a matching call: transcriptChecked, never verified', () => {
    const r = ctl.set(mcpObserved({ verified: true, transcriptChecked: false }) as any, signed());
    const ev = r.entity.fields.health.evidence![0];
    expect(ev).toMatchObject({ kind: 'mcp', transcriptChecked: true });
    expect(ev.verified).toBeUndefined();
    expect(r.entity.fields.health.unverified).toBe(true);
    expect(calls).toEqual([['p', 's', 'Obscura', 'get_document']]);
  });
  it('no matching call: 400 evidence_not_found', () => {
    const e = err(() => ctl.set(mcpObserved({ tool: 'list_documents' }) as any, signed()));
    expect(e.getStatus()).toBe(400);
    expect(e.getResponse()).toMatchObject({ error: 'evidence_not_found', field: 'health' });
    expect(err(() => ctl.set(mcpObserved({ server: undefined }) as any, signed())).getResponse().error).toBe('evidence_not_found');
  });
  it('a client transcriptChecked is stripped for the operator, and inferred mcp evidence is not checked', () => {
    const r = ctl.set(svc({ fields: { health: { value: 'ok', basis: 'observed', evidence: [{ kind: 'mcp', server: 'X', tool: 'y', transcriptChecked: true }] } } }) as any, { headers: {} } as any);
    expect(r.entity.fields.health.evidence![0].transcriptChecked).toBeUndefined();
    ctl.set({ ...mcpObserved({ tool: 'nope' }, 'inferred'), id: 'service:other' } as any, signed());
    expect(calls).toEqual([]);
  });
});

describe('errors and reads', () => {
  it('maps a stale revision to 409 with the current record', () => {
    ctl.set(svc() as any, { headers: {} } as any);
    const e = err(() => ctl.set(svc({ expectedRevision: 0 }) as any, { headers: {} } as any));
    expect(e.getStatus()).toBe(409);
    expect(e.getResponse()).toMatchObject({ error: 'state_stale', current: { id: 'service:ahu-ocr', revision: 1 } });
  });
  it('maps a system-owned field to 403', () => {
    const e = err(() => ctl.set({ id: 'release:x056-prod', expectedRevision: 0, title: 'x', reason: 'r', fields: { backend: { value: 'abc', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://x' }] } } } as any, { headers: {} } as any));
    expect(e.getStatus()).toBe(403);
    expect(e.getResponse().error).toBe('system_owned');
  });
  it('validates the body', () => {
    expect(err(() => ctl.set(svc({ reason: '' }) as any)).getStatus()).toBe(400);
    expect(err(() => ctl.set(svc({ expectedRevision: -1 }) as any)).getStatus()).toBe(400);
  });
  it('get, 404, list, history, settings', () => {
    ctl.set(svc() as any, { headers: {} } as any);
    expect(ctl.get('service:ahu-ocr').entity.title).toBe('AHU OCR');
    const e = err(() => ctl.get('service:none'));
    expect(e.getStatus()).toBe(404);
    expect(e.getResponse().error).toBe('not_found');
    expect(ctl.list({ type: 'service' }).rows).toHaveLength(1);
    expect(ctl.history('service:ahu-ocr').revisions).toHaveLength(1);
    expect(ctl.updateSettings({ allowExternalStateWrites: false }).allowExternalStateWrites).toBe(false);
    expect(ctl.settings().allowExternalStateWrites).toBe(false);
  });
  it('emits state_changed once per write even with two controllers, and state_conflict on disagreement', () => {
    new StateController(fakeManager() as any, dir);
    ctl.set(svc({ fields: { health: { value: 'ok', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://x' }] } } }) as any, { headers: {} } as any);
    expect(transient.filter(([k]) => k === 'state_changed')).toHaveLength(1);
    expect(transient[0][1]).toMatchObject({ id: 'service:ahu-ocr', revision: 1, type: 'service' });
    ctl.set(svc({ expectedRevision: 1, fields: { health: { value: 'down', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://y' }] } } , callerProjectId: 'p', callerSessionId: 's' }) as any, signed());
    expect(events.filter(([k]) => k === 'state_conflict')).toHaveLength(1);
    expect(events[0][1]).toMatchObject({ id: 'service:ahu-ocr', field: 'health' });
  });
});
