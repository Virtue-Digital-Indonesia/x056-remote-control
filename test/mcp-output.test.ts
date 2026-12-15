import 'reflect-metadata';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { createApp } from '../server/main.js';
import { SessionManager } from '../server/manager.js';
import { CRON, CronScheduler } from '../server/cron.js';
import { CODEGRAPH, CodegraphClient } from '../server/codegraph.js';
import { AccountRegistry } from '../src/accounts.js';
import { ArtifactStore } from '../server/workspace-store.js';
import { TOOLS, callToolResult } from '../scripts/x056-mcp-tools.mjs';
import { ajv, validators, validateResult } from './helpers/mcp-contract.js';

const token = 'disposable-mcp-output-contract-fixture';
let dir: string, app: INestApplication, base: string, manager: SessionManager, cron: CronScheduler;
const covered = new Set<string>();
async function api(path: string, opts: RequestInit = {}) {
  const r = await fetch(base + path, { ...opts, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
  const data = await r.json();
  if (!r.ok) throw new Error(data.message);
  return data;
}
async function tool(name: string, args = {}) {
  const r = await api('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  covered.add(name);
  const data = validateResult(name, r.result);
  return { ...r.result, data };
}
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-output-'));
  mkdirSync(join(dir, 'work'));
  AccountRegistry.init(join(dir, 'accounts.json'), [{ name: 'fixture', configDir: join(dir, 'account') }]);
  writeFileSync(join(dir, 'projects.json'), JSON.stringify({ current: 'p', projects: [
    { id: 'p', name: 'Fixture', cwd: join(dir, 'work'), conversations: [
      { sessionId: 's', title: 'Legacy' },
      { sessionId: 'c', title: 'Codex', provider: 'codex', createdAt: 1, model: '', effort: '' },
    ] },
  ] }));
  app = await createApp({ token, stateDir: dir, workspaceRoot: dir, chatEnabled: true, projectSpacesEnabled: true });
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  manager = app.get(SessionManager);
  cron = app.get(CRON);
  cron.stop(); // Fixture jobs can only run when this test explicitly ticks them.
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });
afterAll(async () => { await app?.close(); manager?.memory().close(); rmSync(dir, { recursive: true, force: true }); });

describe('all advertised output contracts', () => {
  it('compiles all useful object schemas strictly and rejects empty or wrong results', () => {
    expect(TOOLS).toHaveLength(78);
    expect(validators.size).toBe(TOOLS.length);
    for (const tool of TOOLS) {
      expect(tool.outputSchema.type).toBe('object');
      expect(ajv.validateSchema(tool.outputSchema)).toBe(true);
      const check = validators.get(tool.name)!;
      expect(check({}), tool.name).toBe(false);
      expect(check([]), tool.name).toBe(false);
      expect(check({ error: 42 }), tool.name).toBe(false);
    }
  });

  it('returns actual project/conversation/history results with optional values and empty lists', async () => {
    const projects = await tool('list_projects');
    expect(projects.data.projects[0].provider).toBe('claude');
    const conversations = await tool('list_conversations', { projectId: 'p' });
    expect(conversations.data.conversations[0]).not.toHaveProperty('createdAt');
    expect(conversations.data.conversations[1]).toMatchObject({ provider: 'codex', model: '', effort: '', createdAt: '1970-01-01T00:00:00.001Z' });
    expect((await tool('read_conversation', { projectId: 'p', sessionId: 'unavailable' })).isError).toBe(true);
    const empty = await callToolResult(async () => ({ projects: [] }), 'list_projects', {});
    expect(validateResult('list_projects', empty).projects).toEqual([]);
    const history = await callToolResult(async () => [
      { role: 'user', text: 'hello', sender: { kind: 'conversation', projectName: 'Source', conversationTitle: 'Reviewer' } }, { role: 'action', text: 'internal action' },
      { role: 'assistant', text: 'reply', ts: '2026-09-08T00:00:00Z' },
    ], 'read_conversation', { projectId: 'p', sessionId: 's' });
    expect(validateResult('read_conversation', history).messages).toHaveLength(2);
    expect(validateResult('read_conversation', history).messages[0].sender.projectName).toBe('Source');
  });

  it('exercises queue edits, cancellation, self limits and stop only in the fixture', async () => {
    expect((await tool('list_queued')).data.messages).toEqual([]);
    const first = manager.enqueue('p', { text: 'first', sender: { kind: 'autopilot' }, sessionId: 's', paused: true, model: '', effort: '', notBefore: Date.now() + 86400000 });
    // A retained legacy queue can outlive its removed execution; new enqueue rejects this target.
    const second={id:'legacy-orphan-queue',text:'second',sessionId:'unavailable',paused:true,at:Date.now()};
    writeFileSync(join(dir,'queues.json'),JSON.stringify({p:[...manager.queues().p,second]}));
    const rows = (await tool('list_queued')).data.messages;
    expect(rows.find((r: any) => r.id === second.id).provider).toBeNull();
    expect((await tool('list_queued', { projectId: 'p', sessionId: 's' })).data.messages).toHaveLength(1);
    expect((await tool('edit_queued', { projectId: 'p', id: first.id, message: 'changed' })).data.ok).toBe(true);
    expect(manager.queues().p[0].text).toBe('changed');
    expect((await tool('cancel_queued', { projectId: 'p', id: first.id })).data.ok).toBe(true);
    expect((await tool('stop_conversation', { projectId: 'p', sessionId: 'unavailable' })).isError).toBe(true);
    manager.removeQueueItem('p', second.id);
    manager.enqueue('p', { text: 'stop fixture', sessionId: 's', paused: true });
    expect((await tool('stop_conversation', { projectId: 'p', sessionId: 's', dropQueued: false })).data).toMatchObject({ stopped: false, dropped: 0 });
    expect((await tool('stop_conversation', { projectId: 'p', sessionId: 's' })).data).toMatchObject({ stopped: false, dropped: 1 });
    // Force only the fixture's abort branch; no live provider process is used.
    vi.spyOn(manager, 'haltConversation').mockReturnValueOnce({ stopped: true, dropped: 2 });
    expect((await tool('stop_conversation', { projectId: 'p', sessionId: 's' })).data).toMatchObject({ stopped: true, dropped: 2 });

    vi.stubEnv('X056_SELF_PROJECT_ID', 'p'); vi.stubEnv('X056_SELF_SESSION_ID', 's');
    vi.resetModules();
    const self = await import('../scripts/x056-mcp-tools.mjs');
    vi.useFakeTimers(); // Keep the fixture queue's drain timer from dispatching.
    for (let i = 0; i < SessionManager.SELF_QUEUE_LIMIT; i++) {
      const r = await self.callToolResult(async () => manager.queueSelfMessage('p', 's', 'fixture'), 'message_self', { message: 'fixture' });
      expect(validateResult('message_self', r).remaining).toBe(SessionManager.SELF_QUEUE_LIMIT - i - 1);
    }
    await expect(self.callToolResult(async () => manager.queueSelfMessage('p', 's', 'fixture'), 'message_self', { message: 'fixture' })).rejects.toThrow(/self-message limit/);
    manager.haltConversation('p', 's');
    covered.add('message_self');

    // steer with no target = this conversation; nothing running, so it queues
    // (and counts on the same streak as message_self).
    manager.clearSelfQueueStreak('s');
    const steered = await self.callToolResult(api, 'steer', { text: 'fixture' });
    expect(validateResult('steer', steered)).toMatchObject({ delivered: 'queued', sessionId: 's', remaining: SessionManager.SELF_QUEUE_LIMIT - 1 });
    const viaSelf = await self.callToolResult(api, 'message_self', { message: 'fixture', steer: true });
    expect(validateResult('message_self', viaSelf)).toMatchObject({ delivered: 'queued', remaining: SessionManager.SELF_QUEUE_LIMIT - 2 });
    manager.haltConversation('p', 's');
    manager.clearSelfQueueStreak('s');
    covered.add('steer');

    // The agent team's fork layer: off without the team, SHARP/SPLIT with it.
    const fork = (args: Record<string, unknown>) => self.callToolResult(async (_path: string, o?: RequestInit) => manager.forkDecision('p', 's', JSON.parse(String(o?.body))), 'quick_decision', args);
    await expect(fork({ question: 'which file', options: ['a', 'b'] })).rejects.toThrow(/agent team is off/);
    manager.setHelpers('p', 's', { team: true });
    vi.spyOn(manager.jev(), 'configured').mockReturnValue(true);
    vi.spyOn(manager.jev(), 'fork').mockResolvedValue({ at: 't', sessionId: 's', backend: 'jev', question: 'which file', options: ['a', 'b'], choice: 'a', confidence: 0.9, verdict: 'sharp', latencyMs: 3 });
    const qd = await fork({ question: 'which file', options: ['a', 'b'] });
    expect(validateResult('quick_decision', qd)).toMatchObject({ verdict: 'sharp', choice: 'a', backend: 'jev' });
    expect(qd.content[0].text).toBe('SHARP: a (90% sure). Follow it.');
    manager.setHelpers('p', 's', {});
    covered.add('quick_decision');

    // Delegates, with the turn runner stubbed: no CLI process is started here.
    vi.spyOn(manager as unknown as { runDelegateTurn(): void }, 'runDelegateTurn').mockImplementation(() => {});
    const dapi = async (path: string, o?: RequestInit) => {
      const body = o?.body ? JSON.parse(String(o.body)) : {};
      if (path === '/api/delegates') return manager.startDelegate(body.projectId, body.sessionId, { role: body.role, brief: body.brief, provider: body.provider, model: body.model });
      if (path === '/api/delegates/followup') return manager.delegateFollowup(body.projectId, body.sessionId, body.id, body.message);
      if (path === '/api/delegates/stop') return { stopped: manager.stopDelegates(body.projectId, body.sessionId, body.id) };
      if (path === '/api/delegates/dismiss') return { dismissed: manager.dismissDelegates(body.projectId, body.sessionId, { id: body.id, all: body.all }) };
      const q = new URLSearchParams(path.split('?')[1]);
      return { delegates: manager.listDelegates(q.get('projectId')!, q.get('sessionId')!, q.get('id') || undefined) };
    };
    const dtool = (name: string, args: Record<string, unknown>) => self.callToolResult(dapi, name, args);
    const started = validateResult('delegate', await dtool('delegate', { role: 'backend', brief: 'Fix the flaky login test.' }));
    expect(started).toMatchObject({ role: 'backend', status: 'working' });
    expect(validateResult('delegate_followup', await dtool('delegate_followup', { id: started.id, message: 'Add a test.' }))).toMatchObject({ id: started.id, status: 'working' });
    expect(validateResult('list_delegates', await dtool('list_delegates', {})).delegates).toHaveLength(1);
    expect(validateResult('list_delegates', await dtool('list_delegates', { id: started.id })).delegates[0]).toMatchObject({ role: 'backend' });
    expect(validateResult('stop_delegate', await dtool('stop_delegate', {}))).toEqual({ stopped: 1 });
    // Dismissed: out of the list unless asked for.
    const reviewerD = validateResult('delegate', await dtool('delegate', { role: 'reviewer', brief: 'Review it.' }));
    expect(validateResult('stop_delegate', await dtool('stop_delegate', { id: reviewerD.id, dismiss: true }))).toEqual({ stopped: 1, dismissed: 1 });
    const visible = await dtool('list_delegates', {});
    expect(validateResult('list_delegates', visible).delegates.map((d: { role: string }) => d.role)).toEqual(['backend']);
    expect(visible.content[0].text).toMatch(/1 dismissed: include_dismissed to list them/);
    expect(validateResult('list_delegates', await dtool('list_delegates', { include_dismissed: true })).delegates.find((d: { id: string }) => d.id === reviewerD.id)).toMatchObject({ dismissed: true });
    expect(validateResult('list_delegates', await dtool('list_delegates', { id: reviewerD.id })).delegates[0]).toMatchObject({ dismissed: true });
    for (const n of ['delegate', 'delegate_followup', 'list_delegates', 'stop_delegate']) covered.add(n);

    // Another conversation's helpers: change only what is named, read them back.
    const hapi = async (path: string, o?: RequestInit) => {
      const body = o?.body ? JSON.parse(String(o.body)) : {};
      if (path === '/api/conversations/helpers/patch') { const { projectId, sessionId, ...patch } = body; return { helpers: manager.patchHelpers(projectId, sessionId, patch) }; }
      throw new Error('unexpected ' + path);
    };
    const on = validateResult('set_helpers', await self.callToolResult(hapi, 'set_helpers', { projectId: 'p', sessionId: 's', advisor: true, team: true }));
    expect(on).toEqual({ projectId: 'p', sessionId: 's', helpers: { advisor: true, team: true } });
    expect(validateResult('set_helpers', await self.callToolResult(hapi, 'set_helpers', { team: false })).helpers).toEqual({ advisor: true });
    expect(validateResult('set_helpers', await self.callToolResult(hapi, 'set_helpers', { lean: 'low' })).helpers).toEqual({ advisor: true, lean: 'low' });
    expect((await self.callToolResult(hapi, 'set_helpers', { lean: 'medium' })).structuredContent.helpers).toEqual({ advisor: true });
    // "Your choice" is saved as 'none' (absent = the Jev default), and the
    // effective picker the gateway reports passes the contract too.
    const own = await self.callToolResult(async (path: string, o?: RequestInit) => ({ ...(await hapi(path, o)), effectiveRouter: null }), 'set_helpers', { router: 'none' });
    expect(validateResult('set_helpers', own)).toEqual({ projectId: 'p', sessionId: 's', helpers: { advisor: true, router: 'none' }, effectiveRouter: null });
    expect(own.content[0].text).toMatch(/own model\/effort/);
    await expect(self.callToolResult(hapi, 'set_helpers', {})).rejects.toThrow(/name at least one helper/);
    vi.spyOn(manager.jev(), 'configured').mockReturnValue(false);
    await expect(self.callToolResult(hapi, 'set_helpers', { router: 'jev' })).rejects.toThrow(/No Jev API key/);
    manager.setHelpers('p', 's', {});
    covered.add('set_helpers');
  });

  it('exercises schedule creation, pause, resume, missing targets, run results and cancellation in the fixture', async () => {
    expect((await tool('list_scheduled')).data.jobs).toEqual([]);
    const scheduled = await tool('schedule_task', { projectId: 'p', sessionId: 'c', schedule: '0 9 * * *', tz: 'Asia/Jakarta', prompt: 'fixture', label: 'one off', once: true });
    const id = scheduled.data.job.id;
    expect(scheduled.data.job).toMatchObject({ once: true, tz: 'Asia/Jakarta', runCount: 0 });
    expect((await tool('pause_scheduled', { id, paused: true })).data.job.enabled).toBe(false);
    expect((await tool('pause_scheduled', { id, paused: false })).data.job.enabled).toBe(true);
    await tool('schedule_task', { projectId: 'missing', sessionId: 'missing', schedule: '0 9 * * *', tz: 'UTC', prompt: 'fixture' });
    const list = (await tool('list_scheduled')).data.jobs;
    expect(list.find((j: any) => j.id === id).provider).toBe('codex');
    expect(list.find((j: any) => j.projectId === 'missing').provider).toBeNull();
    expect((await tool('cancel_scheduled', { id })).data.ok).toBe(true);
    expect((await tool('cancel_scheduled', { id })).data.ok).toBe(false);
    for (const j of cron.list()) cron.remove(j.id);
    // A new conversation each run must name its choices (owner, 2026-10-28).
    const refused = await tool('schedule_task', { projectId: 'p', schedule: '0 9 * * *', tz: 'UTC', prompt: 'fixture' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('New conversation needs explicit choices: missing provider, model, effort, team, title.');
    const recurring = await tool('schedule_task', { projectId: 'p', schedule: '0 9 * * *', tz: 'UTC', prompt: 'fixture', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high', team: false, title: 'Fixture job' });
    expect(recurring.data.job.choice).toEqual({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'high', team: false, title: 'Fixture job' });
    const deliver = vi.spyOn(manager, 'deliverMcpMessage').mockReturnValue({ sessionId: 's', queued: true, hopsUntilCheck: 3, hopsLeft: 3, messageId: 'fixture-message' });
    cron.tick(new Date('2030-01-01T09:00:00Z'));
    expect(deliver.mock.calls[0][3]).toMatchObject({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'high', helpers: { team: false }, title: 'Fixture job' });
    expect((await tool('list_scheduled')).data.jobs[0]).toMatchObject({ runCount: 1, lastResult: 'queued', sessionId: 's' });
    await tool('cancel_scheduled', { id: recurring.data.job.id });
    expect((await tool('pause_scheduled', { id: 'missing', paused: true })).isError).toBe(true);
    expect((await tool('schedule_task', { projectId: 'p', schedule: 'invalid', prompt: 'fixture' })).isError).toBe(true);
  });

  it('validates actual memory entries, sources, revisions, links, search and context without bypassing review', async () => {
    expect((await tool('memory_search', { query: '', crossProject: true })).data.items).toEqual([]);
    const proposed = (await tool('memory_propose', { projectId: 'p', sessionId: 's', title: 'Contract fact', content: 'Fixture knowledge', tags: ['fixture'] })).data.entry;
    expect(proposed.status).toBe('proposed');
    expect((await tool('memory_search', { query: 'Contract', crossProject: true })).data.items).toEqual([]);
    const changed = (await tool('memory_update', { id: proposed.id, revision: proposed.revision, content: 'Updated fixture knowledge' })).data.entry;
    expect(changed).toMatchObject({ revision: 2, status: 'proposed' });
    expect((await tool('memory_update', { id: proposed.id, revision: 1, content: 'stale' })).isError).toBe(true);
    // Only the disposable store is reviewed, so populated search/context can be checked.
    manager.memory().update(changed.id, changed.revision, { status: 'confirmed', expiresAt: Date.now() + 86400000, pinned: true });
    const saved = await tool('save_memory', { projectId: 'p', name: 'contract-source', description: 'fixture description', content: 'Fixture source' });
    expect(saved.data).toMatchObject({ shared: true, status: 'proposed', existed: false });
    const linked = await tool('memory_link', { from: proposed.id, to: saved.data.id, kind: 'supports' });
    expect(linked.data.relationships).toHaveLength(1);
    const read = await tool('memory_read', { id: saved.data.id });
    expect(read.data.sources[0].current.hash).toBe(read.data.sources[0].hash);
    expect(read.data.sources[0].current.content).toBeUndefined();
    expect(read.data.sources[0].original.hash).toBe(read.data.sources[0].hash);
    expect(read.data.sources[0].original.content).toBeUndefined();
    expect((await tool('memory_read', { id: proposed.id })).data.revisions.length).toBeGreaterThan(1);
    expect((await tool('memory_search', { query: 'Contract', crossProject: true })).data.items).toHaveLength(1);
    const context = await tool('memory_context', { projectId: 'p', sessionId: 's', query: 'Contract' });
    expect(context.data.items).toHaveLength(1);
    manager.memory().recordContext('p', 's', 'claude', manager.memory().context('p', 's', 'claude', 'Contract'));
    expect((await tool('memory_context', { projectId: 'p', sessionId: 's', query: 'Contract' })).data.history).toHaveLength(1);
    manager.memory().setPreferences('p', 's', { enabled: false, excludedIds: [proposed.id], pinnedIds: [] });
    expect((await tool('memory_context', { projectId: 'p', sessionId: 's', query: 'Contract' })).data.enabled).toBe(false);
    expect((await tool('memory_read', { id: 'missing' })).isError).toBe(true);
    expect((await tool('memory_approve', { id: proposed.id, revision: changed.revision })).isError).toBe(true);
    expect((await tool('memory_delete', { id: proposed.id, revision: changed.revision, reason: 'Obsolete fixture' })).isError).toBe(true);
  });

  it('validates code/wiki service return shapes through the actual gateway route', async () => {
    const service = app.get<CodegraphClient>(CODEGRAPH);
    vi.spyOn(service, 'enabled', 'get').mockReturnValue(true);
    const call = vi.spyOn(service, 'call');
    // These are the service's actual response shapes, not invented symbol JSON.
    for (const name of ['code_search', 'code_callers', 'code_callees', 'code_impact', 'code_node', 'code_explore']) {
      call.mockResolvedValueOnce({ text: 'Fixture code result', isError: false });
      expect((await tool(name, ['code_search', 'code_explore'].includes(name) ? { query: 'fixture' } : { symbol: 'fixture' })).data.text).toBe('Fixture code result');
    }
    call.mockResolvedValueOnce({ text: '', isError: false });
    expect((await tool('code_search', { query: 'empty' })).content[0].text).toBe('(no result)');
    call.mockResolvedValueOnce({ results: [], links: [], count: 0 });
    expect((await tool('wiki_search', { query: 'empty' })).data.results).toEqual([]);
    call.mockResolvedValueOnce({ results: [{ path: 'wiki/fixture.md', title: 'Fixture', snippet: 'Fixture snippet', score: 1.2, type: 'concept', hop: 0, related: [] }], links: [], count: 1 });
    await tool('wiki_search', { query: 'fixture' });
    call.mockResolvedValueOnce({ items: [{ ref: 'wiki/fixture.md', content: 'Fixture text' }, { ref: 'wiki/missing.md', not_found: true }] });
    expect((await tool('wiki_read', { ref: 'wiki/fixture.md' })).data.items).toHaveLength(2);
    call.mockRejectedValueOnce(new Error('code graph unavailable'));
    expect((await tool('code_search', { query: 'fixture' })).isError).toBe(true);
  });

  it('keeps HTTP approval denial and auto queue states distinct, with the same delivery selection', async () => {
    const delivered = vi.spyOn(manager, 'deliverMcpMessage').mockReturnValue({ sessionId: 's', queued: true, hopsUntilCheck: 1, hopsLeft: 1, messageId: 'fixture-message' });
    manager.setMcpSendMode('auto');
    const automatic = await tool('send_message', { projectId: 'p', sessionId: 's', message: 'fixture', model: '', effort: '' });
    expect(automatic.data.delivery).toMatchObject({ mode: 'auto', status: 'queued', hopsUntilCheck: 1, hopsLeft: 1, messageId: 'fixture-message' });
    expect(delivered.mock.calls[0][3]).toMatchObject({ model: '', effort: '' });
    manager.setMcpSendMode('approval');
    const request = tool('send_message', { projectId: 'p', sessionId: 's', message: 'deny fixture' });
    while (!manager.listMcpApprovals().length) await new Promise(r => setTimeout(r, 5));
    manager.decideMcpApproval(manager.listMcpApprovals()[0].id, false);
    expect((await request).data.delivery.status).toBe('denied');
    expect(delivered).toHaveBeenCalledOnce();
  });

  it('runs the release verifier against a disposable gateway using only read tools', async () => {
    const service = app.get<CodegraphClient>(CODEGRAPH);
    vi.spyOn(service, 'enabled', 'get').mockReturnValue(true);
    vi.spyOn(service, 'call').mockImplementation(async name => name === 'wiki_search'
      ? { results: [], links: [], count: 0 } : { text: 'Fixture code', isError: false });
    const send = vi.spyOn(manager, 'deliverMcpMessage');
    const snapshot = () => {
      const { exportedAt, ...memory } = manager.memory().export();
      return { queue: manager.queues(), jobs: cron.list(), memory };
    };
    const before = snapshot();
    const { stdout } = await promisify(execFile)('node', ['scripts/verify-mcp-output.mjs', base], {
      env: { ...process.env, X056_TOKEN: token },
    });
    expect(JSON.parse(stdout)).toMatchObject({ actions: TOOLS.length, schemasCompiled: TOOLS.length });
    expect(send).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it('exposes activity and searchable conversations without changing selection or dispatching', async () => {
    const send = vi.spyOn(manager, 'deliverMcpMessage');
    const before = manager.snapshot().currentProjectId;
    expect((await tool('get_activity')).data).toMatchObject({ busy: false, workflows: [], questions: [] });
    const result = await tool('search_conversations', { query: 'fixture', provider: 'codex', limit: 1 });
    expect(result.data.items).toHaveLength(1);
    expect(result.data.items[0]).toMatchObject({ sessionId: 'c', provider: 'codex', running: false, lastMessageAt: null });
    expect((await tool('search_conversations', { query: 'no match' })).data.total).toBe(0);
    expect((await tool('search_conversations', { limit: 1, offset: 1 })).data.items).toHaveLength(1);
    expect((await tool('search_conversations', { status: 'running' })).data.items).toEqual([]);
    expect(manager.snapshot().currentProjectId).toBe(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('registers retained images, previews and test results and reads their content', async () => {
    const path = join(dir, 'work', 'result.png');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
    writeFileSync(path, png);
    const image = (await tool('register_artifact', { projectId: 'p', sessionId: 's', title: 'Screenshot', path })).data.artifact;
    expect(image).toMatchObject({ kind: 'image', mime: 'image/png', size: png.length });
    expect(image).not.toHaveProperty('original');
    expect(image).not.toHaveProperty('file');
    expect((await tool('register_artifact', { projectId: 'p', sessionId: 's', path })).data.artifact.id).toBe(image.id);
    rmSync(path);
    const read = await tool('read_artifact', { id: image.id });
    expect(read.data.imageIncluded).toBe(true);
    expect(read.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
    const preview = (await tool('register_artifact', { projectId: 'p', sessionId: 'c', url: 'https://example.test/preview' })).data.artifact;
    expect((await tool('read_artifact', { id: preview.id })).data.imageIncluded).toBe(false);
    const test = (await tool('register_artifact', { projectId: 'p', sessionId: 's', summary: '44 tests passed', status: 'passed' })).data.artifact;
    expect(test).toMatchObject({ kind: 'test', summary: '44 tests passed', status: 'passed' });
    expect((await tool('list_artifacts', { sessionId: 's', kind: 'image' })).data.items[0].id).toBe(image.id);
    expect((await tool('list_artifacts', { query: 'tests', limit: 1 })).data.total).toBe(1);
    expect((await tool('read_artifact', { id: 'missing' })).isError).toBe(true);
    expect((await tool('register_artifact', { projectId: 'p', sessionId: 's', url: 'javascript:alert(1)' })).isError).toBe(true);
    expect((await tool('register_artifact', { projectId: 'p', sessionId: 's', path: '/etc/passwd' })).isError).toBe(true);
    expect((await tool('register_artifact', { projectId: 'p', sessionId: 'missing', summary: 'invalid' })).isError).toBe(true);
    expect((await tool('register_artifact', { projectId: 'p', sessionId: 's', summary: 'test', url: 'https://example.test' })).isError).toBe(true);
    const large = join(dir, 'work', 'large.txt');
    writeFileSync(large, 'a'.repeat(70_000));
    const text = (await tool('register_artifact', { projectId: 'p', sessionId: 's', path: large })).data.artifact;
    const textRead = (await tool('read_artifact', { id: text.id })).data;
    expect(textRead.truncated).toBe(true);
    expect(textRead.text).toHaveLength(65536);
    writeFileSync(path, Buffer.alloc(2 * 1024 * 1024 + 1));
    const big = (await tool('register_artifact', { projectId: 'p', sessionId: 's', path })).data.artifact;
    expect((await tool('read_artifact', { id: big.id })).data).toMatchObject({ truncated: true, imageIncluded: false });
  });

  it.each(['s', 'c'])('reads correlated replies through the %s provider history adapter', async sessionId => {
    const ctx = manager.historyContext('p', sessionId);
    const page = vi.fn(() => ({ rows: [
      { role: 'user' as const, text: 'request', sender: { kind: 'mcp' as const, messageId: 'wanted' } },
      { role: 'assistant' as const, text: 'correlated answer' },
    ], cursor: 0, done: true }));
    vi.spyOn(manager, 'historyContext').mockReturnValue({ ...ctx, adapter: { ...ctx.adapter, readHistoryPage: page } });
    expect((await tool('read_reply', { projectId: 'p', sessionId, messageId: 'wanted' })).data).toMatchObject({ found: true, messages: [{ text: 'correlated answer' }] });
    expect((await tool('read_reply', { projectId: 'p', sessionId, messageId: 'other' })).data.found).toBe(false);
    page.mockImplementation(() => { throw new Error('Fixture disk failure'); });
    expect((await tool('read_reply', { projectId: 'p', sessionId, messageId: 'wanted' })).isError).toBe(true);
  });

  it('validates inputs before calling the API and advertises tool effects', async () => {
    const api = vi.fn();
    await expect(callToolResult(api, 'search_conversations', { limit: -1 })).rejects.toThrow('Invalid tool arguments');
    await expect(callToolResult(api, 'get_activity', { unexpected: true })).rejects.toThrow('Invalid tool arguments');
    await expect(callToolResult(api, 'send_message', { projectId: 'p' })).rejects.toThrow('Invalid tool arguments');
    expect(api).not.toHaveBeenCalled();
    expect(TOOLS.find(t => t.name === 'get_activity')!.annotations.readOnlyHint).toBe(true);
    expect(TOOLS.find(t => t.name === 'stop_conversation')!.annotations.destructiveHint).toBe(true);
  });

  it('checks Chat file tool contracts against saved bytes', async () => {
    const chat = manager.createChat({ requestId: 'mcp-chat-contract-001' });
    const path = join(chat.cwd, 'proposal.txt'); writeFileSync(path, 'original');
    const listed = (await tool('list_chat_files', { chatId: chat.id })).data.data;
    const file = (await tool('register_chat_file', { chatId: chat.id, path, name: 'proposal.txt', epoch: listed.epoch, operationId: 'mcp-register-001' })).data.data;
    const checkout = (await tool('checkout_chat_file', { chatId: chat.id, fileId: file.id, versionId: file.latestVersionId })).data.data;
    writeFileSync(checkout.path, 'revised');
    const saved = (await tool('commit_chat_file', { chatId: chat.id, fileId: file.id, expectedBaseVersionId: file.latestVersionId, checkoutToken: checkout.token, operationId: 'mcp-save-001' })).data.data;
    expect(saved.versions).toHaveLength(2);
    expect(saved.versions[1].downloadPath).toContain(saved.latestVersionId);
    expect((await tool('preview_chat_file', { chatId: chat.id, fileId: file.id, versionId: saved.latestVersionId })).data.data.state).toBe('unsupported');
  });

  it('checks shared Project file contracts with exact execution identities', async () => {
    const chat = manager.createChat({ requestId: 'mcp-shared-chat-001' });
    const path = join(chat.cwd, 'proposal.txt'); writeFileSync(path, 'Shared original');
    const [privateFile] = await manager.files().upload(chat.id, 'mcp-private-upload-001', [{ path, name: 'proposal.txt' }]);
    const shared = (await tool('add_file_to_project', { parentProjectId: 'p', chatId: chat.id, fileId: privateFile.id, versionId: privateFile.latestVersionId, operationId: 'mcp-shared-copy-001' })).data.data;
    const execution = { parentProjectId: 'p', projectId: 'p', sessionId: 's' };
    const list = (await tool('list_project_files', execution)).data.data;
    expect(list.files[0].id).toBe(shared.id);
    const checkout = (await tool('checkout_project_file', { ...execution, fileId: shared.id, versionId: shared.latestVersionId })).data.data;
    writeFileSync(checkout.path, 'Shared revision');
    const saved = (await tool('commit_project_file', { ...execution, fileId: shared.id, checkoutToken: checkout.token, expectedBaseVersionId: shared.latestVersionId, operationId: 'mcp-shared-save-001' })).data.data;
    expect(saved.versions).toHaveLength(2);
    expect(saved.versions[1].downloadPath).toContain('/api/project-spaces/p/files/');
    expect((await tool('preview_project_file', { parentProjectId: 'p', fileId: shared.id, versionId: saved.latestVersionId })).data.data.state).toBe('unsupported');
    const output = join(dir, 'work', 'output.txt'); writeFileSync(output, 'Work output');
    const artifact = new ArtifactStore(dir, () => [join(dir, 'work')]).add({ projectId: 'p', sessionId: 's', title: 'output.txt', path: output, source: 'manual', kind: 'file' });
    expect((await tool('import_work_file', { ...execution, artifactId: artifact.id, operationId: 'mcp-work-import-001' })).data.data.sourceArtifactId).toBe(artifact.id);
  });

  it('reads cited source passages through the advertised contracts',async()=>{
    manager.memory().setSettings({enabled:true,crossProject:true,providers:['claude','codex'],excludedProjects:[],excludedSpaces:[]});manager.memory().setPreferences('p','s',{enabled:true,excludedIds:[]});
    const chat=manager.createChat({requestId:'mcp-source-chat-001'}),path=join(chat.cwd,'source.md');writeFileSync(path,'# Citations\nSourcePassageContract remains editable.');
    const [file]=await manager.files().upload(chat.id,'mcp-source-upload-001',[{path,name:'source.md'}]);const doc=manager.memory().documents.register({operationId:'mcp-source-register-001',owner:{kind:'execution',id:chat.id},file:{ownerId:chat.id,fileId:file.id,versionId:file.latestVersionId}});
    await vi.waitFor(()=>expect(manager.memory().documents.get(doc.id)?.state).toBe('ready'));
    const search=await tool('memory_source_search',{query:'SourcePassageContract'});expect(search.data.items).toEqual([]);
    const source=manager.memory().source(doc.id)!;manager.memory().access.setGrant({operationId:'mcp-source-share-001',subject:{kind:'source',id:doc.id},expectedVersion:source.versionId!,recipient:{kind:'execution',id:'p'},expectedRevision:0,active:true});
    // SELF-free transport is read-only unless an execution is supplied by its binding.
    const read=await tool('memory_source_read',{id:doc.id});expect(read.isError).toBe(true);
    vi.stubEnv('X056_SELF_PROJECT_ID','p');vi.stubEnv('X056_SELF_SESSION_ID','s');vi.resetModules();const self=await import('../scripts/x056-mcp-tools.mjs');
    const hits=validateResult('memory_source_search',await self.callToolResult(api,'memory_source_search',{query:'SourcePassageContract'}));expect(hits.items[0].citation.file.versionId).toBe(file.latestVersionId);
    const response=validateResult('memory_source_read',await self.callToolResult(api,'memory_source_read',{id:doc.id}));expect(response.items[0].citation.file.versionId).toBe(file.latestVersionId);
    const preview=validateResult('memory_context',await self.callToolResult(api,'memory_context',{query:'SourcePassageContract'}));expect(preview.passages.some((p:any)=>p.sourceId===doc.id)).toBe(true);
  });

  it('manages Chat through both transports and retains the send approval gate', async () => {
    const choice={provider:'claude',model:'opus',effort:'high',team:false};
    // Raw call: a Chat tool's error result has no output schema of its own.
    const refused=(await api('/mcp',{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'create_chat',arguments:{requestId:'chat-mcp-lifecycle-0000',name:'MCP Chat',provider:'claude'}}})})).result;
    expect(refused.isError).toBe(true);expect(refused.content[0].text).toContain('missing model, effort, team');
    const chat=(await tool('create_chat',{requestId:'chat-mcp-lifecycle-0001',name:'MCP Chat',...choice})).data.data;
    expect((await tool('create_chat',{requestId:'chat-mcp-lifecycle-0001',name:'MCP Chat',...choice})).data.data.id).toBe(chat.id);
    expect((await tool('list_chats')).data.data.chats.some((p:any)=>p.id===chat.id)).toBe(true);
    expect((await tool('read_chat',{chatId:chat.id})).data.data.messages).toEqual([]);
    expect((await tool('update_chat',{chatId:chat.id,name:'Renamed Chat'})).data.data.name).toBe('Renamed Chat');
    expect((await tool('chat_status',{chatId:chat.id})).data.data.id).toBe(chat.id);
    expect((await tool('stop_chat',{chatId:chat.id})).data.data).toMatchObject({stopped:false});
    const send=tool('send_chat_message',{chatId:chat.id,message:'Needs approval',model:'opus',effort:'high'});
    await vi.waitFor(()=>expect(manager.listMcpApprovals().some((p:any)=>p.projectId===chat.id)).toBe(true));
    const approval=manager.listMcpApprovals().find((p:any)=>p.projectId===chat.id)!;
    manager.decideMcpApproval(approval.id,false);
    expect((await send).data.data.delivery.status).toBe('denied');
  });

  it('a refusal only the gateway can make (Codex catalog) reaches the AI over the real transport, with the choices', async () => {
    // The bridge passes it (it leaves Codex membership to the gateway); this
    // fixture has no Codex catalog cached, so the gateway's shape check refuses.
    const r = (await api('/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: { projectId: 'p', message: 'fixture', provider: 'codex', model: 'mystery-model', effort: 'high', helpers: { team: false }, title: 'Fixture' } } }) })).result;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('invalid model "mystery-model" for codex');
    expect(r.content[0].text).toContain('no catalog cached yet');
    expect(manager.listMcpApprovals().some((a: any) => a.message === 'fixture' && a.provider === 'codex')).toBe(false);
  });

  it('question card tools: list reads the real store; mutations without an identity are error results', async () => {
    (manager as any).addPendingQuestion('p', 's', { question: 'Which DB?', options: ['pg', 'sqlite'] });
    const own = (await tool('list_questions', { project_id: 'p', session_id: 's' })).data;
    expect(own.cards).toHaveLength(1);
    expect(own.cards[0]).toMatchObject({ projectId: 'p', sessionId: 's', questions: [{ question: 'Which DB?', options: ['pg', 'sqlite'] }] });
    expect((await tool('list_questions', { all: true })).data.cards.length).toBeGreaterThanOrEqual(1);
    expect((await tool('list_questions', { project_id: 'p', session_id: 'c' })).data.cards).toEqual([]);
    const at = own.cards[0].at;
    // The HTTP bridge has no conversation identity: ask and every mutation refuse.
    const refused = [
      ['ask_user', { questions: [{ question: 'x?' }] }, /needs a conversation identity; delegates report NEEDS HUMAN/],
      ['flag_needs_me', { reason: 'Sign in again' }, /needs a conversation identity; delegates report NEEDS HUMAN/],
      ['edit_question', { at, id: 'x', question: 'y', reason: 'r', project_id: 'p', session_id: 's' }, /needs a conversation identity/],
      ['dismiss_question', { at, reason: 'r', project_id: 'p', session_id: 's' }, /needs a conversation identity/],
      ['answer_question', { at, answer: 'pg', project_id: 'p', session_id: 's' }, /needs a conversation identity/],
    ] as const;
    for (const [name, args, msg] of refused) {
      const r = await tool(name, args);
      expect(r.isError, name).toBe(true);
      expect(r.content[0].text).toMatch(msg);
    }
    (manager as any).pendingQuestions.delete('s');
  });

  it('state tools are exercised in mcp-state-tools.test.ts', () => { for (const n of ['state_get', 'state_list', 'state_set', 'state_history', 'state_pin']) covered.add(n); });
  it('task tools are exercised in tasks-mcp.test.ts', () => { for (const n of ['task_list', 'task_add', 'task_update', 'task_remove']) covered.add(n); });

  it('covers every advertised action', () => { expect([...covered].sort()).toEqual(TOOLS.map(t => t.name).sort()); });
});

describe('send polling variants with disposable responses and controlled time', () => {
  it.each(['pending', 'expired', 'denied', 'failed', 'queued', 'sent', 'reply', 'reply_timeout'])('approval %s preserves text and structured outcome', async status => {
    vi.useFakeTimers();
    const api = vi.fn(async (path: string) => {
      if (path === '/api/conversations/send') return { mode: 'approval', approvalId: 'fixture-approval', messageId: 'fixture-message' };
      if (path.includes('send-status')) return { status: ['pending', 'expired', 'denied'].includes(status) ? status : 'approved',
        ...(status === 'failed' ? { error: 'fixture send failure' } : {}), resultSessionId: 's', queued: status === 'queued' };
      return { found: status === 'reply', messages: status === 'reply' ? [{ role: 'assistant', text: 'fixture reply' }] : [], truncated: false };
    });
    const pending = callToolResult(api, 'send_message', { projectId: 'p', message: 'fixture', provider: 'claude', model: 'sonnet', effort: 'medium', helpers: { team: false }, title: 'Fixture', waitSeconds: ['reply', 'reply_timeout'].includes(status) ? 3 : 0 });
    await vi.runAllTimersAsync();
    const r = await pending;
    expect(validateResult('send_message', r).delivery.status).toBe(status);
    expect(r.content[0].text.length).toBeGreaterThan(10);
    expect(api.mock.calls.filter(([path]) => path === '/api/conversations/send')).toHaveLength(1);
    expect(r).not.toHaveProperty('isError'); // Denial/expiry remain business outcomes.
  });
  it('automatic steer reports steered, and an approved steer waits out its delivery', async () => {
    vi.useFakeTimers();
    const auto = vi.fn(async () => ({ mode: 'auto', sessionId: 's', queued: false, steered: true, hopsLeft: 2, messageId: 'fixture-message' }));
    const a = await callToolResult(auto, 'send_message', { projectId: 'p', sessionId: 's', message: 'fixture', steer: true, waitSeconds: 5 });
    expect(validateResult('send_message', a).delivery).toMatchObject({ status: 'steered', hopsLeft: 2 });
    expect(JSON.parse(String((auto.mock.calls[0] as unknown[])[1] && ((auto.mock.calls[0] as unknown[])[1] as RequestInit).body)).steer).toBe(true);
    let polls = 0;
    const approval = vi.fn(async (path: string) => {
      if (path === '/api/conversations/send') return { mode: 'approval', approvalId: 'fixture-approval', messageId: 'fixture-message' };
      // pending, then approved but still delivering, then steered.
      polls++;
      return polls === 1 ? { status: 'pending' } : polls === 2 ? { status: 'approved', delivering: true } : { status: 'approved', resultSessionId: 's', queued: false, delivered: 'steered' };
    });
    const p = callToolResult(approval, 'send_message', { projectId: 'p', sessionId: 's', message: 'fixture', steer: true });
    await vi.runAllTimersAsync();
    expect(validateResult('send_message', await p).delivery.status).toBe('steered');
    expect(polls).toBe(3);
  });
  it('a steer still awaiting approval when the wait runs out reports pending_approval', async () => {
    vi.useFakeTimers();
    const api = vi.fn(async (path: string) => path === '/api/conversations/steer'
      ? { delivered: 'pending_approval', mode: 'approval', projectId: 'p', approvalId: 'fixture-approval', messageId: 'fixture-message' }
      : { status: 'pending' });
    const p = callToolResult(api, 'steer', { text: 'fixture', project_id: 'p', session_id: 's' });
    await vi.runAllTimersAsync();
    expect(validateResult('steer', await p)).toMatchObject({ delivered: 'pending_approval', approvalId: 'fixture-approval' });
  });
  it.each(['sent', 'queued', 'reply', 'reply_timeout'])('automatic %s retains hop counts and polling', async status => {
    vi.useFakeTimers();
    let reads = 0;
    const api = vi.fn(async (path: string) => {
      if (path === '/api/conversations/send') return { mode: 'auto', sessionId: 's', queued: status === 'queued', hopsLeft: 1, messageId: 'fixture-message' };
      if (++reads === 1) throw new Error('transient fixture read failure');
      return { found: status === 'reply', messages: status === 'reply' ? [{ role: 'assistant', text: 'fixture reply' }] : [], truncated: false };
    });
    const p = callToolResult(api, 'send_message', { projectId: 'p', message: 'fixture', provider: 'claude', model: 'sonnet', effort: 'medium', helpers: { team: false }, title: 'Fixture', waitSeconds: ['reply', 'reply_timeout'].includes(status) ? 6 : 0 });
    await vi.runAllTimersAsync();
    const r = await p;
    expect(validateResult('send_message', r).delivery).toMatchObject({ status, hopsLeft: 1, messageId: 'fixture-message' });
    expect(r.content[0].text).toContain('1 hop(s) until the next relay checkpoint');
  });
});
