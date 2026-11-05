import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllGatewayDbs, gatewayDb, putArtifact, transaction } from '../server/gateway-db.js';
import { ARTIFACT_NO_SESSION, ARTIFACT_PAGE_MAX, ArtifactStore } from '../server/workspace-store.js';
import { WorkspaceController } from '../server/workspace.controller.js';
import type { SessionManager } from '../server/manager.js';

const dirs: string[] = [];
afterEach(() => {
  closeAllGatewayDbs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const KINDS = ['image', 'file', 'preview', 'test'] as const;
/** n rows, oldest first (so the newest has the highest seq). Conversation i%3,
 *  kind i%4, project p1 for the first conversation and p2 for the others. */
function seed(n: number) {
  const dir = mkdtempSync(join(tmpdir(), 'x056-artifact-page-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  const db = gatewayDb(dir);
  transaction(db, () => {
    for (let i = 0; i < n; i++)
      putArtifact(db, {
        id: 'a' + i,
        projectId: i % 3 === 0 ? 'p1' : 'p2',
        sessionId: 's' + (i % 3),
        title: 'Item ' + i + (i % 7 === 0 ? ' Checkout' : ''),
        kind: KINDS[i % 4],
        at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
        source: 'response',
        summary: i % 4 === 3 ? 'Tests: ' + i + ' passed' : undefined,
      });
  });
  return { dir, store: new ArtifactStore(dir, () => []) };
}

describe('ArtifactStore.page', () => {
  it('pages newest first with a keyset cursor and no overlap', () => {
    const { store } = seed(100);
    const first = store.page({ limit: 40 });
    expect(first.items.map((x) => x.id).slice(0, 2)).toEqual(['a99', 'a98']);
    expect(first.items).toHaveLength(40);
    expect(first.hasMore).toBe(true);
    expect(first.total).toBe(100);
    const second = store.page({ limit: 40, cursor: Number(first.nextCursor) });
    expect(second.items[0].id).toBe('a59');
    expect(second.total).toBeNull();
    const third = store.page({ limit: 40, cursor: Number(second.nextCursor) });
    expect(third.items).toHaveLength(20);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items, ...third.items].map((x) => x.id);
    expect(new Set(ids).size).toBe(100);
  });

  it('defaults to 48 and caps the limit at 100', () => {
    const { store } = seed(250);
    expect(store.page().items).toHaveLength(48);
    expect(store.page({ limit: 5000 }).items).toHaveLength(ARTIFACT_PAGE_MAX);
    expect(store.page({ limit: -3 }).items.length).toBeGreaterThan(0);
    expect(store.page({ limit: Number.NaN }).items).toHaveLength(48);
  });

  it('filters by conversation, project, kind and text, and leaves out removed rows', () => {
    const { store } = seed(60);
    expect(store.page({ sessionId: 's1', limit: 100 }).items.every((x) => x.sessionId === 's1')).toBe(true);
    expect(store.page({ projectId: 'p1', limit: 100 }).items).toHaveLength(20);
    expect(store.page({ kind: 'test', limit: 100 }).items.every((x) => x.kind === 'test')).toBe(true);
    expect(store.page({ kind: 'test', limit: 100 }).total).toBe(15);
    // case-insensitive over title, and over the summary
    expect(store.page({ q: 'CHECKOUT', limit: 100 }).items.map((x) => x.id)).toEqual(['a56', 'a49', 'a42', 'a35', 'a28', 'a21', 'a14', 'a7', 'a0']);
    expect(store.page({ q: 'tests: 59', limit: 100 }).items.map((x) => x.id)).toEqual(['a59']);
    // a % in the query is text, not a wildcard
    expect(store.page({ q: '%', limit: 100 }).items).toHaveLength(0);
    expect(store.page({ kind: 'file', q: 'checkout', limit: 100 }).items.map((x) => x.id)).toEqual(['a49', 'a21']);
    store.remove('a59');
    expect(store.page({ limit: 100 }).items.map((x) => x.id)).not.toContain('a59');
    expect(store.page({ limit: 100 }).total).toBe(59);
    expect(store.page({ q: 'tests: 59' }).items).toHaveLength(0);
    expect(store.get('a59')).toBeUndefined();
    expect(store.get('a58')?.id).toBe('a58');
  });

  it('keeps the search text current when a row changes', () => {
    const { dir, store } = seed(3);
    const db = gatewayDb(dir);
    const row = store.get('a1')!;
    putArtifact(db, { ...row, title: 'Renamed Gamma' });
    expect(store.page({ q: 'gamma' }).items.map((x) => x.id)).toEqual(['a1']);
    expect(store.page({ q: 'item 1' }).items).toHaveLength(0);
  });

  it('backfills the search column when an older database is upgraded', () => {
    const { dir, store } = seed(5);
    const db = gatewayDb(dir);
    db.exec('DROP INDEX artifacts_search; UPDATE artifacts SET search=NULL; PRAGMA user_version=6');
    closeAllGatewayDbs();
    expect(new ArtifactStore(dir, () => []).page({ q: 'item 3' }).items.map((x) => x.id)).toEqual(['a3']);
    expect(store.page({ q: 'item' }).items).toHaveLength(5);
  });

  it('selects project-level artifacts (no conversation) with _none', () => {
    const { dir, store } = seed(3);
    putArtifact(gatewayDb(dir), { id: 'solo', projectId: 'p1', title: 'Project level', kind: 'preview', at: '2026-02-01T00:00:00.000Z', source: 'manual' });
    expect(store.page({ projectId: 'p1', sessionId: ARTIFACT_NO_SESSION }).items.map((x) => x.id)).toEqual(['solo']);
    expect(store.agents().find((a) => a.sessionId === '')?.count).toBe(1);
  });
});

describe('ArtifactStore.agents', () => {
  it('lists one row per conversation, newest activity first, with the latest item', () => {
    const { store } = seed(30);
    const agents = store.agents();
    expect(agents.map((a) => a.sessionId)).toEqual(['s2', 's1', 's0']);
    expect(agents[0]).toMatchObject({ projectId: 'p2', count: 10, latestTitle: 'Item 29', latestKind: 'file' });
    expect(agents[0].latestAt).toBe(new Date(Date.UTC(2026, 0, 1) + 29 * 60_000).toISOString());
    expect(agents.reduce((n, a) => n + a.count, 0)).toBe(30);
    expect(store.agents({ projectId: 'p1' }).map((a) => a.sessionId)).toEqual(['s0']);
  });

  it('re-orders when a conversation gets a new artifact, and drops removed ones', () => {
    const { store } = seed(30);
    store.add({ projectId: 'p1', sessionId: 's0', title: 'Fresh', kind: 'test', summary: 'ok', source: 'response' });
    expect(store.agents()[0]).toMatchObject({ sessionId: 's0', count: 11, latestTitle: 'Fresh' });
    for (let i = 0; i < 30; i++) if (i % 3 === 1) store.remove('a' + i);
    expect(store.agents().map((a) => a.sessionId)).toEqual(['s0', 's2']);
  });

  it('counts kinds with the same filters', () => {
    const { store } = seed(40);
    expect(store.kindCounts()).toEqual({ image: 10, file: 10, preview: 10, test: 10 });
    expect(store.kindCounts({ sessionId: 's0' }).image).toBe(4);
  });
});

describe('workspace artifact routes', () => {
  function controller() {
    const { dir, store } = seed(120);
    const manager = { subscribe: () => () => {}, listProjects: () => ({ projects: [] }), tickQueuePlanner() {} };
    const c = new WorkspaceController(manager as unknown as SessionManager, dir);
    return { c, dir, store };
  }
  it('keeps GET artifacts a bare array and serves the new routes', () => {
    const { c } = controller();
    try {
      expect(Array.isArray(c.list())).toBe(true);
      expect(c.list()).toHaveLength(120);
      const first = c.artifactPage(undefined, undefined, 'image');
      expect(first.items).toHaveLength(30);
      expect((first as { counts?: Record<string, number> }).counts).toMatchObject({ image: 30 });
      const more = c.artifactPage('p2', undefined, undefined, undefined, '50', '10');
      expect(more.items).toHaveLength(10);
      expect(more.items.every((x) => x.projectId === 'p2')).toBe(true);
      expect('counts' in more).toBe(false);
      expect(() => c.artifactPage(undefined, undefined, 'bogus')).toThrow('Unknown kind');
      expect(c.artifactAgents().agents).toHaveLength(3);
    } finally {
      c.onModuleDestroy();
    }
  });
  it('looks one row up by id for content, and refuses a removed one', () => {
    const { c, dir } = controller();
    try {
      writeFileSync(join(dir, 'artifacts', 'x.txt'), 'hello');
      const db = gatewayDb(dir);
      putArtifact(db, { id: 'doc', projectId: 'p1', sessionId: 's0', title: 'doc', kind: 'file', at: '2026-03-01T00:00:00.000Z', source: 'manual', file: 'x.txt', mime: 'text/plain', size: 5 });
      expect(c.content('doc')).toMatchObject({ text: 'hello', artifact: { id: 'doc' } });
      c.remove({ id: 'doc' });
      expect(() => c.content('doc')).toThrow('Artifact not found');
    } finally {
      c.onModuleDestroy();
    }
  });
});
