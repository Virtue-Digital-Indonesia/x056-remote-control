// "Import source material" for a Primary Project: async, yielding, batched,
// one conversation per request from the panel, and the same sources as before.
import 'reflect-metadata';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../server/manager.js';
import { MemoryController } from '../server/memory.controller.js';
import { MemorySources } from '../server/memory-sources.js';
import { gatewayDb, putArtifact } from '../server/gateway-db.js';
import { AccountRegistry } from '../src/accounts.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); vi.restoreAllMocks(); });

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'memory-ingest-')), workspaceRoot = join(stateDir, 'workspace');
  mkdirSync(workspaceRoot);
  AccountRegistry.init(join(stateDir, 'accounts.json'), [{ name: 'a', configDir: join(stateDir, 'a') }]);
  const manager = new SessionManager({ stateDir, workspaceRoot, chatEnabled: true, projectSpacesEnabled: true,
    runSessionFn: async () => ({ status: 'completed', failovers: 0 }) });
  manager.setProjectAutomationPauser(() => {});
  cleanups.push(() => { manager.onModuleDestroy(); manager.memory().close(); rmSync(stateDir, { recursive: true, force: true }); });
  const space = manager.createProjectSpace({ requestId: 'ingest-space-0001', name: 'Rebuild' });
  const chats = ['ingest-chat-0001', 'ingest-chat-0002'].map((requestId) => {
    const chat = manager.createChat({ requestId });
    manager.moveProjectChat(chat.id, { parentProjectId: space.id, expectedRevision: manager.projectContext().resolve(chat.id, chat.lastSessionId).membershipRevision, operationId: 'move-' + requestId });
    return { projectId: chat.id, sessionId: chat.lastSessionId! };
  });
  const outside = manager.createChat({ requestId: 'ingest-chat-0003' });
  // Every conversation gets `n` user/assistant rows named after its session.
  const history = (n: number) => vi.spyOn(manager, 'historyContext').mockImplementation((_p, sid) => ({
    adapter: { id: 'claude', readHistoryPage: () => ({ rows: Array.from({ length: n }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', text: `${sid} message ${i}`, ts: new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString() })), done: true, cursor: 0 }) } as never,
    providerSessionId: sid, configDirs: [] }));
  return { stateDir, manager, space, chats, outside: { projectId: outside.id, sessionId: outside.lastSessionId! }, history,
    controller: new MemoryController(manager, stateDir) };
}

describe('memory ingest', () => {
  it('writes a batch in one transaction where a bad row fails alone', () => {
    const { manager, chats } = fixture(), store = manager.memory(), pid = chats[0].projectId;
    store.ingest({ key: 'owned', kind: 'document', projectId: pid, title: 'Owned', content: 'one', at: 1 });
    const out = store.ingestMany([
      { key: 'a', kind: 'document', projectId: pid, title: 'A', content: 'first', at: 1 },
      { key: 'bad', kind: 'nonsense' as never, projectId: pid, title: 'Bad', content: 'x', at: 1 },
      { key: 'owned', kind: 'document', projectId: chats[1].projectId, title: 'Owned', content: 'moved', at: 1 },
      { key: 'b', kind: 'document', projectId: pid, title: 'B', content: 'second', at: 1 },
      { key: 'a', kind: 'document', projectId: pid, title: 'A', content: 'first', at: 1 },
    ]);
    expect(out.map((r) => ('error' in r ? r.error.message : r.created ? 'created' : r.changed ? 'changed' : 'same'))).toEqual(
      ['created', 'Invalid source type', 'Source ownership cannot change', 'created', 'same']);
    const keys = store.sources({ projectId: pid }).items.map((s) => s.key).sort();
    expect(keys).toEqual(['a', 'b', 'owned']);
    expect(store.sources({ projectId: pid }).items.find((s) => s.key === 'owned')!.content).toBe('one');
  });

  it('imports a Primary Project one conversation per request, members only', async () => {
    const { controller, space, chats, outside, history, manager } = fixture();
    history(6);
    const one = await controller.ingest({ spaceId: space.id, ...chats[1], conversations: true, legacy: true, artifacts: true });
    expect(one).toEqual([expect.objectContaining({ ...chats[1], created: 6, scanned: 6, errors: [] })]);
    expect(manager.memory().sources({ projectId: chats[0].projectId }).items).toHaveLength(0);
    await expect(controller.ingest({ spaceId: space.id, ...outside })).rejects.toThrow('Conversation is not in this Project');
    // The whole Project in one request still works and gives the same rows.
    const all = await controller.ingest({ spaceId: space.id });
    expect(all.map((r) => ['sessionId' in r ? r.sessionId : '', r.created, r.unchanged])).toEqual(
      expect.arrayContaining([[chats[0].sessionId, 6, 0], [chats[1].sessionId, 0, 6]]));
  });

  it('gives the event loop back while importing', async () => {
    const { manager, chats, history, stateDir } = fixture();
    history(1200);
    let ticks = 0, stop = false;
    const tick = () => { if (stop) return; ticks++; setImmediate(tick); };
    setImmediate(tick);
    const r = await new MemorySources(manager, manager.memory(), stateDir).ingestProject(chats[0].projectId, { ...chats[0], legacy: false, artifacts: false });
    stop = true;
    expect(r).toMatchObject({ created: 1200, scanned: 1200, errors: [] });
    expect(ticks).toBeGreaterThan(2);
    const again = await new MemorySources(manager, manager.memory(), stateDir).ingestProject(chats[0].projectId, { ...chats[0], legacy: false, artifacts: false });
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 1200 });
  });

  it('imports only the conversation’s own artifacts', async () => {
    const { manager, chats, stateDir } = fixture(), db = gatewayDb(stateDir);
    const art = (id: string, projectId: string, sessionId: string | undefined, removed = false) => putArtifact(db, {
      id, projectId, sessionId, kind: 'test', title: 'Result ' + id, summary: 'Tests passed', at: '2026-11-01T00:00:00Z', removed });
    art('mine', chats[0].projectId, chats[0].sessionId);
    art('gone', chats[0].projectId, chats[0].sessionId, true);
    art('sibling', chats[1].projectId, chats[1].sessionId);
    art('project-level', chats[0].projectId, undefined);
    const service = new MemorySources(manager, manager.memory(), stateDir), opts = { conversations: false, legacy: false };
    expect(await service.ingestProject(chats[0].projectId, { ...opts, sessionId: chats[0].sessionId })).toMatchObject({ created: 1 });
    expect(manager.memory().sources({ projectId: chats[0].projectId }).items.map((s) => s.key)).toEqual(['artifact:mine']);
    // Without a conversation the project's artifacts all count, project-level included, as before.
    expect(await service.ingestProject(chats[0].projectId, opts)).toMatchObject({ created: 1, unchanged: 1 });
  });
});
