import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

const task = { id: 'ab12cd34', title: 'Fix', details: null, status: 'open', assignee: null, blockedReason: null, needsOwner: false, evidence: null, addedBy: { kind: 'agent', label: 'the agent' }, position: 1, createdAt: 'x', updatedAt: 'x', startedAt: null, doneAt: null, revision: 1 };

describe('task tools', () => {
  it('are advertised with output schemas; only task_list is read-only', async () => {
    const { TOOLS } = await import('../scripts/x056-mcp-tools.mjs');
    for (const n of ['task_list', 'task_add', 'task_update', 'task_remove']) {
      const t = TOOLS.find((x: any) => x.name === n)!;
      expect(t, n).toBeTruthy();
      expect(t.outputSchema).toBeTruthy();
      expect(t.annotations.readOnlyHint).toBe(n === 'task_list');
    }
    const desc = TOOLS.find((x: any) => x.name === 'task_update')!.description;
    expect(desc).toMatch(/evidence is optional/);
    expect(desc).not.toMatch(/needs evidence|evidence_required|only with evidence/);
    expect((TOOLS.find((x: any) => x.name === 'task_update')!.inputSchema.properties as any).evidence.description).toBe('optional: what shows it is done');
  });

  it('send the caller identity, map snake_case fields and validate input', async () => {
    vi.stubEnv('X056_SELF_PROJECT_ID', 'own-p'); vi.stubEnv('X056_SELF_SESSION_ID', 'own-s'); vi.resetModules();
    const { TOOLS, callToolResult } = await import('../scripts/x056-mcp-tools.mjs');
    const api = vi.fn(async (path: string) => path.startsWith('/api/tasks?') ? { tasks: [task], counts: { open: 1, in_progress: 0, blocked: 0, done: 0, dropped: 0 }, updatedAt: null }
      : path.endsWith('/remove') ? { ok: true } : { task });
    const ajv = new Ajv({ strict: true });
    const run = async (name: string, args: any) => {
      const out = await callToolResult(api as any, name, args);
      expect(ajv.compile(TOOLS.find((t: any) => t.name === name)!.outputSchema)(out.structuredContent), name).toBe(true);
      return out;
    };
    await run('task_list', {});
    expect((api.mock.calls[0] as any)[0]).toBe('/api/tasks?projectId=own-p&sessionId=own-s');
    await run('task_add', { title: 'Fix', assignee: 'worker · Sonnet' });
    expect(JSON.parse((api.mock.calls[1] as any)[1].body)).toMatchObject({ projectId: 'own-p', sessionId: 'own-s', title: 'Fix', assignee: 'worker · Sonnet', callerProjectId: 'own-p', callerSessionId: 'own-s' });
    await run('task_update', { id: 'ab12cd34', status: 'blocked', blocked_reason: 'key', needs_owner: true, evidence: 'e', revision: 2 });
    expect(JSON.parse((api.mock.calls[2] as any)[1].body)).toMatchObject({ id: 'ab12cd34', status: 'blocked', blockedReason: 'key', needsOwner: true, evidence: 'e', revision: 2 });
    await run('task_add', { title: 'for them', project_id: 'other-p', session_id: 'other-s' });
    expect(JSON.parse((api.mock.calls[3] as any)[1].body)).toMatchObject({ projectId: 'other-p', sessionId: 'other-s', callerProjectId: 'own-p', title: 'for them' });
    await run('task_remove', { id: 'ab12cd34', reason: 'mistake' });
    expect((api.mock.calls[4] as any)[0]).toBe('/api/tasks/remove');
    await run('task_list', { project_id: 'other-p', session_id: 'other-s' });
    expect((api.mock.calls[5] as any)[0]).toBe('/api/tasks?projectId=other-p&sessionId=other-s');

    await expect(callToolResult(api as any, 'task_add', {})).rejects.toThrow('Invalid tool arguments');
    await expect(callToolResult(api as any, 'task_add', { title: 'x'.repeat(201) })).rejects.toThrow('Invalid tool arguments');
    await expect(callToolResult(api as any, 'task_update', { id: 'a', status: 'nope' })).rejects.toThrow('Invalid tool arguments');
    await expect(callToolResult(api as any, 'task_add', { title: 'x', status: 'done' })).rejects.toThrow('Invalid tool arguments');
    await expect(callToolResult(api as any, 'task_list', { project_id: 'p' })).rejects.toThrow('together');
  });

  it('render gateway errors with their code and the current task', async () => {
    vi.stubEnv('X056_SELF_PROJECT_ID', 'own-p'); vi.stubEnv('X056_SELF_SESSION_ID', 'own-s'); vi.resetModules();
    const { callToolResult } = await import('../scripts/x056-mcp-tools.mjs');
    const ev = Object.assign(new Error('x'), { status: 400, body: { error: 'evidence_required', message: 'Say what proves it is done in evidence (e.g. tests pass: 48 passed).' } });
    await expect(callToolResult((async () => { throw ev; }) as any, 'task_update', { id: 'ab12cd34', status: 'done' })).rejects.toThrow(/evidence_required: Say what proves it is done/);
    const stale = Object.assign(new Error('x'), { status: 409, body: { error: 'task_stale', message: 'changed', task } });
    await expect(callToolResult((async () => { throw stale; }) as any, 'task_update', { id: 'ab12cd34', title: 'z' })).rejects.toThrow(/task_stale: changed[\s\S]*Current task: \[open\] Fix/);
  });

  it('a delegate bridge works on its orchestrator list; a client with no identity can only read', async () => {
    vi.stubEnv('X056_DELEGATE_OF', 'p/orch'); vi.stubEnv('X056_DELEGATE_ID', 'd1'); vi.stubEnv('X056_RELAY_FROM', 'orch'); vi.resetModules();
    let mod = await import('../scripts/x056-mcp-tools.mjs');
    const api = vi.fn(async (path: string) => path.startsWith('/api/tasks?') ? { tasks: [], counts: {} } : { task });
    await mod.callToolResult(api as any, 'task_list', {});
    expect((api.mock.calls[0] as any)[0]).toBe('/api/tasks?projectId=p&sessionId=orch');
    await mod.callToolResult(api as any, 'task_add', { title: 'x' });
    expect(JSON.parse((api.mock.calls[1] as any)[1].body)).toMatchObject({ projectId: 'p', sessionId: 'orch', delegate: { of: 'p/orch', id: 'd1' }, from: 'orch' });
    vi.unstubAllEnvs(); vi.resetModules();
    mod = await import('../scripts/x056-mcp-tools.mjs');
    await expect(mod.callToolResult(api as any, 'task_add', { title: 'x' })).rejects.toThrow('needs a conversation identity');
    await expect(mod.callToolResult(api as any, 'task_list', {})).rejects.toThrow('give project_id and session_id');
  });
});
