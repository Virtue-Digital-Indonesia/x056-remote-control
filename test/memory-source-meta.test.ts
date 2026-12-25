import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore, type KnowledgeSource, type MemoryContext, type MemoryQuery } from '../server/memory-store.js';
import { MemorySourceMeta } from '../server/memory-source-meta.js';
import { MemoryStore as OldStore } from './fixtures/memory-store-reference.js';
import { ProjectRegistry } from '../server/projects.js';
import { ProjectSpaceRegistry, type SpaceAssignment, type SpaceTarget } from '../server/project-space-registry.js';
import { ProjectContextResolver } from '../server/project-context.js';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

// The frozen store decodes every source row and applies the rules to each one.
// It is both the brute-force answer to compare with and the "older gateway".
const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0).reverse()) close(); vi.restoreAllMocks(); });

function fixture() {
  const state = mkdtempSync(join(tmpdir(), 'memory-meta-'));
  closers.push(() => rmSync(state, { recursive: true, force: true }));
  const file = join(state, 'projects.json'), projects = () => ProjectRegistry.load(file), reg = projects();
  const work = reg.create('Work', state), other = reg.create('Other', state);
  for (const sid of ['one', 'two', 'three']) reg.addConversation(work.id, sid, sid);
  reg.addConversation(other.id, 'research', 'Research');
  reg.createChat({ id: 'chat', kind: 'chat', name: 'Chat', cwd: state, lastSessionId: 'chat-session', conversations: [{ sessionId: 'chat-session', title: 'Chat', createdAt: 1 }] });
  const spaces = new ProjectSpaceRegistry(state, () => projects().list());
  const a = spaces.create({ requestId: 'space-create-001', name: 'A' }), b = spaces.create({ requestId: 'space-create-002', name: 'B' });
  const move = (target: SpaceTarget, assignment: SpaceAssignment) => {
    const p = spaces.preview({ target, assignment });
    spaces.complete(spaces.apply({ target, assignment, operationId: randomUUID(), expectedRevision: p.revision, expectedTopology: p.topology, expectedImpactHash: p.impactHash }).id);
  };
  move({ kind: 'work-project', projectId: work.id }, { mode: 'space', spaceId: a.id });
  move({ kind: 'work-conversation', projectId: work.id, sessionId: 'two' }, { mode: 'space', spaceId: b.id });
  move({ kind: 'chat', projectId: 'chat' }, { mode: 'space', spaceId: a.id });
  let enabled = true;
  const resolver = new ProjectContextResolver(() => projects().list(), () => enabled, spaces);
  const open = () => { const s = new MemoryStore(state, resolver); closers.push(() => { try { s.close(); } catch { /* closed by the test */ } }); return s; };
  const openOld = () => { const s = new OldStore(state, resolver) as unknown as MemoryStore; closers.push(() => { try { s.close(); } catch { /* closed by the test */ } }); return s; };
  return { state, work, other, a, b, open, openOld, setEnabled: (on: boolean) => { enabled = on; } };
}
type F = ReturnType<typeof fixture>;
const db = (s: MemoryStore) => (s as unknown as { db: import('node:sqlite').DatabaseSync }).db;
const input = (patch: Partial<KnowledgeSource>) => ({ key: randomUUID(), kind: 'conversation' as const, title: 'Source', content: 'Plain words.', projectId: '', at: 1, ...patch });

/** Sources of every owner and kind, many with the same date. */
function seed(f: F, s: MemoryStore) {
  const { work, other, a, b } = f, out: Record<string, KnowledgeSource> = {};
  const homes: [string, Partial<KnowledgeSource>][] = [
    ['one', { projectId: work.id, sessionId: 'one' }], ['two', { projectId: work.id, sessionId: 'two' }], ['gone', { projectId: work.id, sessionId: 'deleted-conversation' }],
    ['work', { projectId: work.id }], ['chat', { projectId: 'chat', sessionId: 'chat-session' }], ['research', { projectId: other.id, sessionId: 'research' }], ['other', { projectId: other.id }],
    ['spaceA', { spaceId: a.id }], ['spaceB', { spaceId: b.id }],
  ];
  for (let i = 0; i < 6; i++) for (const [name, home] of homes)
    out[name + i] = s.ingest(input({ ...home, title: `${name} ${i}`, content: i % 2 ? 'deploy the gateway ' + i : 'watchdog logs ' + i, at: 100 + (i % 3) + (i === 5 ? 0.5 : 0),
      ...(i === 4 ? { kind: 'document' as const, versionId: 'v-' + name, document: { file: { ownerId: 'x', fileId: 'f', versionId: 'v' }, extractor: 'e', cacheKey: 'c', format: 'md', coverage: 'ready', warnings: [] } } : {}) })).source;
  for (const name of ['one0', 'work1', 'spaceA2', 'research3']) s.excludeSource(out[name].id, true);
  const grant = (name: string, recipient: { kind: 'space' | 'execution'; id: string }, active = true) => {
    const source = out[name], input = { subject: { kind: 'source' as const, id: source.id }, expectedVersion: source.versionId || source.hash, recipient };
    s.access.setGrant({ ...input, operationId: randomUUID(), expectedRevision: 0, active: true });
    if (!active) s.access.setGrant({ ...input, operationId: randomUUID(), expectedRevision: 1, active: false });
  };
  grant('research0', { kind: 'space', id: a.id }); grant('other1', { kind: 'execution', id: work.id }); grant('spaceB2', { kind: 'space', id: a.id }, false);
  grant('research4', { kind: 'space', id: b.id }); grant('other2', { kind: 'execution', id: 'chat' }, false);
  // Owner mappings move a source to another owner; the last one also ends its grant.
  const map = db(s).prepare('INSERT INTO memory_owners VALUES(?,?,?,?)');
  map.run('source', out.other3.id, 'space', a.id); map.run('source', out.one1.id, 'execution', other.id); map.run('source', out.research5.id, 'execution', work.id); map.run('source', out.research4.id, 'space', a.id);
  s.access.setReferences({ operationId: randomUUID(), projectId: work.id, sessionId: 'one', requestId: 'request-0001', expectedRevision: 0, selections: [{ kind: 'source', id: out.spaceB3.id, version: out.spaceB3.hash, allowReadForTurn: true, allowCrossProjectForTurn: true }] });
  s.setPreferences(work.id, 'one', { excludedIds: [out.spaceA1.id, out.one3.id] });
  for (const [i, status] of (['proposed', 'confirmed', 'archived', 'deleted', 'superseded'] as const).entries()) for (let n = 0; n <= i; n++) {
    s.create({ title: `Entry ${i} ${n}`, content: 'Words', projectId: n % 2 ? work.id : other.id, status });
    s.create({ title: `Space entry ${i} ${n}`, content: 'Words', scope: 'space', spaceId: n % 2 ? a.id : b.id, status });
    s.create({ title: `Conversation entry ${i} ${n}`, content: 'Words', scope: 'conversation', projectId: work.id, sessionId: 'one', status });
  }
  for (const [i, spaceId] of [a.id, a.id, b.id, undefined].entries()) s.recordContext(work.id, i % 2 ? 'one' : 'two', 'claude', { scope: { spaceId } } as unknown as MemoryContext);
  return out;
}
const attempt = (work: () => unknown) => { try { return work(); } catch (e) { return { threw: (e as Error).message }; } };
function queries(f: F): MemoryQuery[] {
  const scopes: MemoryQuery[] = [{}, { access: 'context' }, { spaceId: f.a.id }, { spaceId: f.b.id }, { spaceId: 'space_none' },
    ...[f.work.id, f.other.id, 'chat', 'no-such-project'].flatMap((projectId) => [{ projectId }, { projectId, access: 'context' as const }]),
    ...([[f.work.id, 'one'], [f.work.id, 'two'], [f.other.id, 'research'], ['chat', 'chat-session'], [f.work.id, 'missing']] as const).flatMap(([projectId, sessionId]) => [
      { projectId, sessionId }, { projectId, sessionId, access: 'context' as const, eligibleOnly: true, provider: 'claude' as const }, { projectId, sessionId, access: 'context' as const, requestId: 'request-0001', eligibleOnly: true }])];
  return scopes.flatMap((q) => [q, { ...q, limit: 3, offset: 2 }, { ...q, limit: 200, offset: 7 }, { ...q, offset: 5000 }, { ...q, omitFileDocuments: 'true' }, { ...q, query: 'deploy' }, { ...q, query: 'gateway watchdog', limit: 4, offset: 1 }]);
}
function expectSame(f: F, now: MemoryStore, old: MemoryStore) {
  let found = 0;
  for (const q of queries(f)) {
    for (const excluded of [false, true]) {
      const want = attempt(() => old.sources({ ...q }, excluded)), got = attempt(() => now.sources({ ...q }, excluded));
      expect(got, JSON.stringify({ q, excluded })).toEqual(want);
      found += (want as { total?: number }).total || 0;
    }
    if (!q.query && !q.limit) expect(attempt(() => now.stats({ ...q })), 'stats ' + JSON.stringify(q)).toEqual(attempt(() => old.stats({ ...q })));
  }
  expect(found).toBeGreaterThan(500);
}
/** Waits for the background copy to finish both of its passes. */
async function finish(s: MemoryStore) {
  const meta = (s as unknown as { meta: { timer?: unknown; worker?: unknown } }).meta;
  await vi.waitFor(() => expect(!!(meta.timer || meta.worker)).toBe(false), { timeout: 20000, interval: 20 });
}
/** The side tables say exactly what the sources and the text index say. */
function expectConsistent(s: MemoryStore) {
  const d = db(s), all = d.prepare('SELECT rowid seq,excluded,data FROM memory_sources ORDER BY id').all().map((r) => ({ ...(JSON.parse(String(r.data)) as KnowledgeSource), seq: r.seq, ex: r.excluded }));
  expect(d.prepare('SELECT * FROM memory_source_meta ORDER BY id').all().map((r) => ({ ...r }))).toEqual(all.map((x) => ({ id: x.id, project_id: x.projectId || '', session_id: x.sessionId || '', space_id: x.spaceId || '', version_id: x.versionId ?? null, hash: x.hash, at: x.at, seq: x.seq, excluded: x.ex, has_document: x.document ? 1 : 0 })));
  expect(d.prepare('SELECT project_id p,session_id s,space_id o,excluded e,has_document d,n FROM memory_source_groups WHERE n<>0').all()).toEqual(d.prepare('SELECT project_id p,session_id s,space_id o,excluded e,has_document d,COUNT(*) n FROM memory_source_meta GROUP BY 1,2,3,4,5').all());
  expect(d.prepare('SELECT id,title,content FROM source_fts ORDER BY id').all().map((r) => ({ ...r }))).toEqual(all.filter((x) => !x.ex).map((x) => ({ id: x.id, title: x.title, content: x.content })));
  expect(d.prepare('SELECT * FROM memory_context_spaces ORDER BY id').all()).toEqual(d.prepare("SELECT id,COALESCE(json_extract(data,'$.scope.spaceId'),'') space_id FROM memory_contexts ORDER BY id").all());
  expect(d.prepare('SELECT r.id FROM source_fts_rows r LEFT JOIN source_fts f ON f.rowid=r.fts_rowid WHERE r.fts_rowid<>0 AND f.id IS NOT r.id').all()).toEqual([]);
}
/** Deletes on source_fts by id, each of which reads the whole index. */
function countFullDeletes(s: MemoryStore, work: () => void) {
  const spy = vi.spyOn(db(s), 'prepare');
  work();
  const n = spy.mock.calls.filter(([sql]) => /DELETE FROM source_fts WHERE id/.test(sql)).length;
  spy.mockRestore();
  return n;
}

describe('light source index', () => {
  it('lists and counts exactly what a pass over every row does', () => {
    const f = fixture(), now = f.open();
    seed(f, now);
    const old = f.openOld();
    expectConsistent(now);
    expectSame(f, now, old);
    now.setSettings({ crossProject: false, excludedProjects: [f.other.id], excludedSpaces: [f.b.id] });
    expectSame(f, now, old);
    f.setEnabled(false);
    expectSame(f, now, old);
  });

  it('works the same without a project resolver', () => {
    const f = fixture(), seeded = f.open();
    seed(f, seeded);
    const now = new MemoryStore(f.state), old = new OldStore(f.state) as unknown as MemoryStore;
    closers.push(() => now.close(), () => old.close());
    expectSame(f, now, old);
  });

  it('decodes only the page it returns', () => {
    const f = fixture(), s = f.open();
    seed(f, s);
    const parse = vi.spyOn(JSON, 'parse');
    s.sources({ limit: 2 });
    const calls = parse.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('"content"')).length;
    parse.mockRestore();
    expect(calls).toBe(2);
  });

  it('copies an existing database in the background, saying so until it is done', async () => {
    const f = fixture(), old = f.openOld();
    seed(f, old);
    const s = f.open();
    expect(s.sources({})).toEqual({ items: [], total: 0, indexing: true });
    expect(s.sources({ query: 'deploy' })).toMatchObject({ total: 0, indexing: true });
    expect(s.stats({ spaceId: f.a.id })).toMatchObject({ sources: 0, indexing: true });
    expect(s.stats({})).toMatchObject({ sources: 0, indexing: true });
    // A row not copied yet still obeys the rules, and a write to it is not lost or doubled.
    const row = old.sources({ projectId: f.other.id }).items[0];
    expect(s.sourceLight(row.id)).toMatchObject({ id: row.id, projectId: row.projectId, hash: row.hash });
    s.ingest(input({ ...row, content: 'Changed during the copy', at: 500 }));
    const added = s.ingest(input({ projectId: 'chat', sessionId: 'chat-session', at: 501 })).source;
    expect(s.sources({}).items.map((x) => x.id)).toEqual([added.id, row.id]);
    await vi.waitFor(() => expect(s.sources({}).indexing).toBeUndefined(), { timeout: 20000 });
    expect('indexing' in s.stats({ spaceId: f.a.id })).toBe(false);
    await finish(s);
    expectConsistent(s);
    expectSame(f, s, old);
  });

  it('goes on where it stopped after a restart, and lets go of the database on close', async () => {
    const f = fixture(), first = f.open();
    seed(f, first);
    // As a gateway that stopped after ten rows leaves it.
    db(first).exec("DELETE FROM memory_source_meta WHERE seq>10; DELETE FROM source_fts_rows; UPDATE memory_source_fill SET cursor=10,done=0 WHERE name='meta'; DELETE FROM memory_context_spaces; UPDATE memory_source_fill SET cursor=0,done=0 WHERE name<>'meta'");
    first.close();
    const limits = MemorySourceMeta.LIMITS, writable = MemorySourceMeta as unknown as { LIMITS: typeof limits };
    writable.LIMITS = { ...limits, rows: 1, gapMs: 50 };
    try {
      const second = f.open(), count = () => Number(db(second).prepare('SELECT COUNT(*) n FROM memory_source_meta').get()!.n);
      expect(count()).toBe(10);
      expect(second.sources({ limit: 200 })).toMatchObject({ indexing: true });
      await vi.waitFor(() => expect(count()).toBeGreaterThan(12), { timeout: 20000, interval: 10 });
      second.close();
    } finally { writable.LIMITS = limits; }
    const third = f.open();
    expect(third.sources({}).indexing).toBe(true);
    third.ingest(input({ projectId: f.work.id }));
    await finish(third);
    expect(third.sources({}).indexing).toBeUndefined();
    expectConsistent(third);
    expectSame(f, third, f.openOld());
  });

  it('copies the readable rows when one is damaged', async () => {
    const f = fixture(), old = f.openOld();
    seed(f, old);
    const row = db(old).prepare('SELECT id FROM memory_sources WHERE rowid=5').get()!;
    db(old).prepare("UPDATE memory_sources SET data='{broken' WHERE id=?").run(row.id);
    const s = f.open();
    await finish(s);
    expect(db(s).prepare('SELECT COUNT(*) n FROM memory_source_meta').get()!.n).toBe(53);
    expect(s.sources({}).total).toBe(50 - Number(!db(old).prepare('SELECT excluded e FROM memory_sources WHERE rowid=5').get()!.e));
  });

  it('copies the sources although another table cannot be copied, and tries that one again', async () => {
    const f = fixture(), old = f.openOld();
    seed(f, old);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    db(old).exec("CREATE TABLE memory_context_spaces(id TEXT PRIMARY KEY,space_id TEXT NOT NULL) WITHOUT ROWID; CREATE TRIGGER refuse BEFORE INSERT ON memory_context_spaces BEGIN SELECT RAISE(ABORT,'refused'); END;");
    const s = f.open(), done = () => (db(s).prepare('SELECT name FROM memory_source_fill WHERE done=1 ORDER BY name').all() as { name: string }[]).map((r) => r.name);
    await vi.waitFor(() => expect(done()).toEqual(['fts', 'meta']), { timeout: 20000 });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/^memory source index: /)), { timeout: 20000 });
    expect(s.sources({}).total).toBe(old.sources({}).total);
    log.mockRestore();
  });

  it('stops copying at shutdown without closing the database, and takes a fractional page', async () => {
    const f = fixture(), old = f.openOld();
    seed(f, old);
    const s = f.open();
    s.stopBackground();
    await new Promise((r) => setTimeout(r, MemorySourceMeta.START_MS + 200));
    expect(db(s).prepare('SELECT COUNT(*) n FROM memory_source_meta').get()!.n).toBe(0);
    const next = f.open();
    await finish(next);
    expect(next.sources({ limit: 2.5, offset: 1.5 }).items.map((x) => x.id)).toEqual(old.sources({ limit: 2, offset: 1 }).items.map((x) => x.id));
  });

  it('stays right when an older gateway wrote to the database in between', async () => {
    const f = fixture(), first = f.open(), out = seed(f, first);
    await finish(first);
    first.close();
    const old = f.openOld();
    old.ingest(input({ ...out.one2, content: 'Rewritten by the older gateway' }));
    old.ingest(input({ projectId: f.work.id, sessionId: 'one', content: 'Added by the older gateway', at: 900 }));
    old.recordContext(f.work.id, 'one', 'claude', { scope: { spaceId: f.a.id } } as unknown as MemoryContext);
    old.excludeSource(out.two1.id, true);
    old.excludeSource(out.one0.id, false);
    const now = f.open();
    expect(now.sources({}).indexing).toBeUndefined();
    expectSame(f, now, old);
    // The older gateway moved these in the text index; changing them again must not leave the old text.
    now.ingest(input({ ...out.one2, content: 'Rewritten once more' }));
    now.excludeSource(out.two1.id, false);
    now.excludeSource(out.one0.id, true);
    expect(now.sources({ query: 'older gateway' }).items.map((x) => x.content)).toEqual(['Added by the older gateway', ...now.sources({ query: 'gateway' }).items.filter((x) => x.content.startsWith('deploy')).map((x) => x.content)]);
    await finish(now);
    expectConsistent(now);
    expectSame(f, now, old);
  });

  it('replaces indexed text by row, never by reading the whole index', () => {
    const f = fixture(), s = f.open();
    let source!: KnowledgeSource;
    const row = input({ projectId: f.work.id, title: 'Runbook', content: 'alpha' }), hits = (query: string) => s.sources({ query }).total;
    expect(countFullDeletes(s, () => {
      s.ingest(input({ projectId: f.work.id, content: 'neighbour alpha' }));
      source = s.ingest({ ...row }).source;
      expect(hits('alpha')).toBe(2);
      s.ingest({ ...row, content: 'beta' });
      expect([hits('alpha'), hits('beta')]).toEqual([1, 1]);
      s.excludeSource(source.id, true);
      s.excludeSource(source.id, true);
      expect(hits('beta')).toBe(0);
      s.ingest({ ...row, content: 'gamma' });
      expect(hits('gamma')).toBe(0);
      s.excludeSource(source.id, false);
      s.excludeSource(source.id, false);
      expect([hits('beta'), hits('gamma')]).toEqual([0, 1]);
    })).toBe(0);
    expectConsistent(s);
    // A source whose place is not known, or is wrong, is searched for.
    db(s).prepare('DELETE FROM source_fts_rows WHERE id=?').run(source.id);
    expect(countFullDeletes(s, () => s.ingest({ ...row, content: 'delta' }))).toBe(1);
    db(s).prepare('UPDATE source_fts_rows SET fts_rowid=1 WHERE id=?').run(source.id);
    expect(countFullDeletes(s, () => s.ingest({ ...row, content: 'epsilon' }))).toBe(1);
    expect([hits('neighbour'), hits('delta'), hits('epsilon')]).toEqual([1, 0, 1]);
    expectConsistent(s);
  });

  it('rolls the light copy back with a failed import row', () => {
    const f = fixture(), s = f.open();
    const out = s.ingestMany([input({ projectId: f.work.id }), input({ projectId: 'no-such-project' }), input({ projectId: f.work.id })]);
    expect(out.map((r) => 'error' in r)).toEqual([false, true, false]);
    expectConsistent(s);
  });
});
