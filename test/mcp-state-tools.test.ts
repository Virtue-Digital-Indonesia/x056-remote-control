import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('state tools', () => {
  it('list with output schemas and the right annotations', async () => {
    const { TOOLS } = await import('../scripts/x056-mcp-tools.mjs');
    for (const name of ['state_get', 'state_list', 'state_set', 'state_history']) {
      const t = TOOLS.find((x: any) => x.name === name)!;
      expect(t, name).toBeTruthy();
      expect(t.outputSchema).toBeTruthy();
      expect(t.annotations.readOnlyHint).toBe(name !== 'state_set');
      expect(t.annotations.destructiveHint).toBe(false);
    }
  });
  it('state_set sends the caller identity, validates input and renders a 409 with the proof', async () => {
    vi.stubEnv('X056_SELF_PROJECT_ID', 'own-p'); vi.stubEnv('X056_SELF_SESSION_ID', 'own-s'); vi.resetModules();
    const { TOOLS, callToolResult } = await import('../scripts/x056-mcp-tools.mjs');
    const entity = { id: 'service:a', type: 'service', title: 'A', scope: 'global', status: 'active', revision: 1, owner: null, updatedAt: 'x', staleFields: [], fields: { health: { value: 'ok', basis: 'observed', by: 'system', at: 'x', ageMs: 5000, evidence: [{ kind: 'url', ref: 'https://h' }] } } };
    const api = vi.fn(async () => ({ entity, conflicts: [] }));
    const args = { id: 'service:a', expected_revision: 0, title: 'A', reason: 'r', fields: { health: { value: 'ok', basis: 'observed', evidence: [{ kind: 'url', ref: 'https://h' }] } } };
    const out = await callToolResult(api as any, 'state_set', args);
    const [path, opts] = api.mock.calls[0] as any;
    expect(path).toBe('/api/state/set');
    expect(JSON.parse(opts.body)).toMatchObject({ id: 'service:a', expectedRevision: 0, callerProjectId: 'own-p', callerSessionId: 'own-s' });
    expect(out.content[0].text).toContain('health = "ok" [observed, 5s ago]');
    const spec = TOOLS.find((t: any) => t.name === 'state_set')!;
    expect(new Ajv({ strict: true }).compile(spec.outputSchema)(out.structuredContent)).toBe(true);
    await expect(callToolResult(api as any, 'state_set', { ...args, reason: '' })).rejects.toThrow('Invalid tool arguments');
    await expect(callToolResult(api as any, 'state_set', { id: 'a' })).rejects.toThrow('Invalid tool arguments');
    const stale = Object.assign(new Error('changed'), { status: 409, body: { error: 'state_stale', message: 'changed', current: entity } });
    await expect(callToolResult((async () => { throw stale; }) as any, 'state_set', args)).rejects.toThrow(/state_stale: changed[\s\S]*evidence: url https:\/\/h/);
  });
  it('a delegate bridge sends delegate + from, /mcp sends nothing extra', async () => {
    vi.stubEnv('X056_DELEGATE_OF', 'p/orch'); vi.stubEnv('X056_DELEGATE_ID', 'd1'); vi.stubEnv('X056_RELAY_FROM', 'orch'); vi.resetModules();
    let mod = await import('../scripts/x056-mcp-tools.mjs');
    const api = vi.fn(async () => ({ entity: { id: 'x', title: 't', status: 'active', scope: 'global', revision: 1, fields: {} }, conflicts: [] }));
    const args = { id: 'service:a', expected_revision: 0, reason: 'r', fields: {} };
    await mod.callToolResult(api as any, 'state_set', args);
    expect(JSON.parse((api.mock.calls[0] as any)[1].body)).toMatchObject({ delegate: { of: 'p/orch', id: 'd1' }, from: 'orch' });
    vi.unstubAllEnvs(); vi.resetModules();
    mod = await import('../scripts/x056-mcp-tools.mjs');
    api.mockClear();
    await mod.callToolResult(api as any, 'state_set', args);
    const body = JSON.parse((api.mock.calls[0] as any)[1].body);
    expect(body.callerProjectId).toBeUndefined(); expect(body.delegate).toBeUndefined();
  });
  it('state_get / state_list / state_history call the read routes', async () => {
    const { callToolResult } = await import('../scripts/x056-mcp-tools.mjs');
    const api = vi.fn(async (p: string) => p.includes('list') ? { rows: [] } : p.includes('history') ? { revisions: [] } : { entity: { id: 'a', title: 't', status: 'active', scope: 'global', revision: 1, fields: {} } });
    await callToolResult(api as any, 'state_get', { id: 'service:a' });
    await callToolResult(api as any, 'state_list', { type: 'service', limit: 5 });
    await callToolResult(api as any, 'state_history', { id: 'service:a', limit: 3 });
    expect(api.mock.calls.map((c: any) => c[0])).toEqual(['/api/state/get?id=service%3Aa', '/api/state/list?type=service&limit=5', '/api/state/history?id=service%3Aa&limit=3']);
  });
});
