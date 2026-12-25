import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

/** What the visibility rules need of a source, without its text. */
export interface SourceLight {
  id: string;
  projectId: string;
  sessionId?: string;
  spaceId?: string;
  versionId?: string;
  hash: string;
  excluded: boolean;
  /** Only whether the source is a document; the rules never look inside. */
  document?: unknown;
}
export interface SourceRow extends SourceLight {
  at: number;
  /** memory_sources.rowid: the order of sources with the same date. */
  seq: number;
}
/** Sources that no rule can tell apart: same conversation, owner and kind. */
export interface SourceGroup {
  projectId: string;
  sessionId: string;
  spaceId: string;
  excluded: number;
  document: number;
  n: number;
}
export const sourceGroupKey = (g: { projectId: string; sessionId?: string; spaceId?: string; document?: unknown }) =>
  [g.projectId, g.sessionId || '', g.spaceId || '', g.document ? 1 : 0].join('\0');

const COLUMNS = 'id,project_id,session_id,space_id,version_id,hash,at,seq,excluded,has_document';
const values = (row: string) => `${row}.id,
  COALESCE(json_extract(${row}.data,'$.projectId'),''),COALESCE(json_extract(${row}.data,'$.sessionId'),''),COALESCE(json_extract(${row}.data,'$.spaceId'),''),
  json_extract(${row}.data,'$.versionId'),COALESCE(json_extract(${row}.data,'$.hash'),''),COALESCE(json_extract(${row}.data,'$.at'),0),
  ${row}.rowid,${row}.excluded,COALESCE(json_type(${row}.data,'$.document'),'null')<>'null'`;

const contextValues = (row: string) => `${row}.id,COALESCE(json_extract(${row}.data,'$.scope.spaceId'),'')`;
const text = 'source_fts_content'; // source_fts's own table: id = its rowid, c0 = the source id.
const JOBS = [
  {
    name: 'contexts',
    next: 'SELECT rowid AS seq FROM memory_contexts WHERE rowid>? ORDER BY rowid LIMIT 1',
    read: `SELECT ${contextValues('c')} FROM memory_contexts c WHERE c.rowid=?`,
    copy: `INSERT OR IGNORE INTO memory_context_spaces SELECT ${contextValues('c')} FROM memory_contexts c WHERE c.rowid=?`,
  },
  {
    name: 'meta',
    next: 'SELECT rowid AS seq FROM memory_sources WHERE rowid>? ORDER BY rowid LIMIT 1',
    read: `SELECT ${values('s')} FROM memory_sources s WHERE s.rowid=?`,
    copy: `INSERT OR IGNORE INTO memory_source_meta(${COLUMNS}) SELECT ${values('s')} FROM memory_sources s WHERE s.rowid=?`,
  },
  {
    name: 'fts',
    next: `SELECT id AS seq FROM ${text} WHERE id>? ORDER BY id LIMIT 1`,
    read: `SELECT c0 FROM ${text} WHERE id=?`,
    copy: `INSERT OR IGNORE INTO source_fts_rows SELECT c0,id FROM ${text} WHERE id=?`,
  },
];
/** Plain JavaScript: it runs in a worker without the TypeScript loader. Each
 *  slice reads its rows (slow: cold disk) before it takes the write lock, then
 *  copies them from cache and records how far it got, in one transaction. */
const FILL = `
const { DatabaseSync } = require('node:sqlite'), { workerData: w, parentPort } = require('node:worker_threads');
(async () => {
  const db = new DatabaseSync(w.path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL');
  let failed;
  for (const job of w.jobs) try {
    const next = db.prepare(job.next), read = db.prepare(job.read), copy = db.prepare(job.copy),
      save = db.prepare('UPDATE memory_source_fill SET cursor=max(cursor,?),done=? WHERE name=?');
    let cursor = db.prepare('SELECT cursor FROM memory_source_fill WHERE name=?').get(job.name).cursor;
    for (let done = false; !done; ) {
      const rows = [], started = performance.now();
      do {
        const row = next.get(cursor);
        if (!row) { done = true; break; }
        cursor = row.seq;
        // One unreadable row must not hold back all the others.
        try { read.get(cursor); rows.push(cursor); } catch (e) { if (!/malformed JSON/i.test(e.message)) throw e; }
      } while (rows.length < w.rows && performance.now() - started < w.sliceMs);
      db.exec('BEGIN IMMEDIATE');
      try { for (const seq of rows) copy.run(seq); save.run(cursor, done ? 1 : 0, job.name); db.exec('COMMIT'); }
      catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
      if (!done) await new Promise((r) => setTimeout(r, w.gapMs));
    }
    parentPort.postMessage(job.name);
  } catch (e) { failed ??= e; } // The other jobs do not depend on this one.
  db.close();
  if (failed) throw failed;
})();`;

/**
 * A light copy of memory_sources (no text), so listing and counting never read
 * the 100k+ JSON rows.
 *
 * Triggers keep it current, not the write paths: they live in the database file,
 * so an older gateway (a rollback) keeps it current too. Rows from before the
 * triggers are copied after boot, in a worker thread (the reads and the WAL
 * checkpoints they cause took up to 300 ms each on the event loop), in short
 * transactions; until then `indexing` is true.
 *
 * source_fts has no index on `id`, so source_fts_rows remembers where each
 * source sits in it. An older gateway does not keep that map; the triggers drop
 * a source's entry on every write and the new code puts it back, so an entry
 * that exists is right and a missing one means "search for it".
 *
 * memory_context_spaces is the same idea for the log of injected contexts: which
 * Project each row belongs to, so counting one does not read 45 MB of JSON.
 */
export class MemorySourceMeta {
  static readonly START_MS = 250;
  /** Doubles with each failure in a row, up to 64 times this (about 5 minutes). */
  static readonly RETRY_MS = 5000;
  static readonly LIMITS = { sliceMs: 25, gapMs: 5, rows: 200 };
  private unfilled: Set<string>;
  private timer?: NodeJS.Timeout;
  private worker?: Worker;
  private closed = false;
  private failures = 0;

  constructor(private db: DatabaseSync, private path: string) {
    // One transaction: "nothing to copy" may only be recorded together with the triggers.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS memory_source_meta(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,session_id TEXT NOT NULL,space_id TEXT NOT NULL,version_id TEXT,hash TEXT NOT NULL,at NOT NULL,seq INTEGER NOT NULL,excluded INTEGER NOT NULL,has_document INTEGER NOT NULL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS memory_source_meta_group ON memory_source_meta(project_id,session_id,space_id,excluded,has_document,at,seq);
        CREATE TABLE IF NOT EXISTS memory_source_groups(project_id TEXT NOT NULL,session_id TEXT NOT NULL,space_id TEXT NOT NULL,excluded INTEGER NOT NULL,has_document INTEGER NOT NULL,n INTEGER NOT NULL,PRIMARY KEY(project_id,session_id,space_id,excluded,has_document)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS source_fts_rows(id TEXT PRIMARY KEY,fts_rowid INTEGER NOT NULL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS source_fts_rows_at ON source_fts_rows(fts_rowid);
        CREATE TABLE IF NOT EXISTS memory_context_spaces(id TEXT PRIMARY KEY,space_id TEXT NOT NULL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS memory_context_spaces_space ON memory_context_spaces(space_id);
        CREATE TABLE IF NOT EXISTS memory_source_fill(name TEXT PRIMARY KEY,cursor INTEGER NOT NULL,done INTEGER NOT NULL);
        INSERT OR IGNORE INTO memory_source_fill SELECT 'meta',0,NOT EXISTS(SELECT 1 FROM memory_sources);
        INSERT OR IGNORE INTO memory_source_fill SELECT 'contexts',0,NOT EXISTS(SELECT 1 FROM memory_contexts);
        INSERT OR IGNORE INTO memory_source_fill VALUES('fts',0,0);
        CREATE TRIGGER IF NOT EXISTS memory_context_spaces_insert AFTER INSERT ON memory_contexts BEGIN
          DELETE FROM memory_context_spaces WHERE id=NEW.id;
          INSERT INTO memory_context_spaces VALUES(${contextValues('NEW')});
        END;
        CREATE TRIGGER IF NOT EXISTS memory_context_spaces_delete AFTER DELETE ON memory_contexts BEGIN
          DELETE FROM memory_context_spaces WHERE id=OLD.id;
        END;
        CREATE TRIGGER IF NOT EXISTS memory_source_groups_add AFTER INSERT ON memory_source_meta BEGIN
          INSERT INTO memory_source_groups VALUES(NEW.project_id,NEW.session_id,NEW.space_id,NEW.excluded,NEW.has_document,1)
            ON CONFLICT(project_id,session_id,space_id,excluded,has_document) DO UPDATE SET n=n+1;
        END;
        CREATE TRIGGER IF NOT EXISTS memory_source_groups_drop AFTER DELETE ON memory_source_meta BEGIN
          UPDATE memory_source_groups SET n=n-1 WHERE project_id=OLD.project_id AND session_id=OLD.session_id AND space_id=OLD.space_id AND excluded=OLD.excluded AND has_document=OLD.has_document;
        END;
        CREATE TRIGGER IF NOT EXISTS memory_source_meta_insert AFTER INSERT ON memory_sources BEGIN
          DELETE FROM memory_source_meta WHERE id=NEW.id;
          INSERT INTO memory_source_meta(${COLUMNS}) VALUES(${values('NEW')});
          DELETE FROM source_fts_rows WHERE id=NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS memory_source_meta_update AFTER UPDATE ON memory_sources BEGIN
          DELETE FROM memory_source_meta WHERE id IN (OLD.id,NEW.id);
          INSERT INTO memory_source_meta(${COLUMNS}) VALUES(${values('NEW')});
          DELETE FROM source_fts_rows WHERE id IN (OLD.id,NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS memory_source_meta_delete AFTER DELETE ON memory_sources BEGIN
          DELETE FROM memory_source_meta WHERE id=OLD.id;
          DELETE FROM source_fts_rows WHERE id=OLD.id;
        END;`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    this.unfilled = new Set(db.prepare("SELECT name FROM memory_source_fill WHERE name<>'fts' AND done=0").all().map((row) => String(row.name)));
    if (this.pending().length) this.schedule(MemorySourceMeta.START_MS);
  }

  /** Rows from before the triggers are still being copied. */
  get indexing(): boolean {
    return this.unfilled.size > 0;
  }
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    void this.worker?.terminate(); // An open transaction rolls back; the next start goes on from the cursor.
  }

  /** The text map has no "done": an older gateway may have added rows since. */
  private pending() {
    return JOBS.filter((job) => job.name !== 'fts' ? this.unfilled.has(job.name)
      : this.db.prepare(`SELECT 1 FROM ${text} WHERE id>(SELECT cursor FROM memory_source_fill WHERE name='fts') LIMIT 1`).get());
  }
  private schedule(ms: number): void {
    this.timer = setTimeout(() => this.fill(), ms);
    this.timer.unref();
  }
  private fill(): void {
    this.timer = undefined;
    // execArgv: the gateway's own carries the TypeScript loader.
    const worker = new Worker(FILL, { eval: true, execArgv: [], workerData: { ...MemorySourceMeta.LIMITS, path: this.path, jobs: this.pending() } });
    this.worker = worker;
    worker.unref();
    worker.on('exit', () => { this.worker = undefined; });
    worker.on('message', (name) => { this.unfilled.delete(name); this.failures = 0; });
    worker.on('error', (e) => {
      if (this.closed) return;
      console.error('memory source index: ' + e.message);
      this.schedule(MemorySourceMeta.RETRY_MS * 2 ** Math.min(6, this.failures++));
    });
  }

  private light(row: Record<string, unknown>): SourceRow {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      sessionId: row.session_id ? String(row.session_id) : undefined,
      spaceId: row.space_id ? String(row.space_id) : undefined,
      versionId: row.version_id === null ? undefined : String(row.version_id),
      hash: String(row.hash),
      at: Number(row.at),
      seq: Number(row.seq),
      excluded: !!row.excluded,
      document: row.has_document ? true : undefined,
    };
  }
  get(id: string): SourceRow | undefined {
    const row = this.db.prepare('SELECT * FROM memory_source_meta WHERE id=?').get(id);
    return row && this.light(row);
  }
  many(ids: string[]): SourceRow[] {
    if (!ids.length) return [];
    return this.db.prepare('SELECT m.* FROM json_each(?) i CROSS JOIN memory_source_meta m ON m.id=i.value').all(JSON.stringify(ids)).map((row) => this.light(row));
  }
  groups(excluded: boolean): SourceGroup[] {
    return this.db.prepare('SELECT project_id projectId,session_id sessionId,space_id spaceId,excluded,has_document document,n FROM memory_source_groups WHERE excluded=? AND n>0').all(excluded ? 1 : 0) as unknown as SourceGroup[];
  }
  /** Newest `limit` sources of these groups, leaving out `except`. */
  newest(groups: SourceGroup[], except: string[], limit: number): { id: string; at: number; seq: number }[] {
    return this.db.prepare(`SELECT m.id,m.at,m.seq FROM json_each(?) g CROSS JOIN memory_source_meta m INDEXED BY memory_source_meta_group
        ON m.project_id=json_extract(g.value,'$[0]') AND m.session_id=json_extract(g.value,'$[1]') AND m.space_id=json_extract(g.value,'$[2]') AND m.excluded=json_extract(g.value,'$[3]') AND m.has_document=json_extract(g.value,'$[4]')
        WHERE m.id NOT IN (SELECT value FROM json_each(?)) ORDER BY m.at DESC,m.seq LIMIT ?`)
      .all(JSON.stringify(groups.map((g) => [g.projectId, g.sessionId, g.spaceId, g.excluded, g.document])), JSON.stringify(except), limit) as unknown as { id: string; at: number; seq: number }[];
  }
  /** Every source whose text matches, in the text index's own order. */
  matching(term: string, excluded: boolean): SourceRow[] {
    // source_fts.id would read every match's stored text row from disk.
    return this.db.prepare(`SELECT m.* FROM source_fts LEFT JOIN source_fts_rows r ON r.fts_rowid=source_fts.rowid
        CROSS JOIN memory_source_meta m ON m.id=COALESCE(r.id,(SELECT c0 FROM ${text} WHERE id=source_fts.rowid)) WHERE source_fts MATCH ? AND m.excluded=? ORDER BY source_fts.rowid`)
      .all(term, excluded ? 1 : 0).map((row) => this.light(row));
  }

  /** Where the source sits in source_fts: 0 = not in it, undefined = unknown.
   *  Read it BEFORE writing memory_sources; the triggers drop the entry. */
  textRow(id: string): number | undefined {
    const row = this.db.prepare('SELECT fts_rowid FROM source_fts_rows WHERE id=?').get(id);
    return row && Number(row.fts_rowid);
  }
  /** Replaces the indexed text, inside the transaction that wrote the source.
   *  `before` is textRow() from before that write. No text = take it out. */
  setText(id: string, before: number | undefined, text?: { title: string; content: string }): void {
    if (before === undefined || (before && this.db.prepare('SELECT id FROM source_fts WHERE rowid=?').get(before)?.id !== id))
      this.db.prepare('DELETE FROM source_fts WHERE id=?').run(id); // Reads the whole index.
    else if (before) this.db.prepare('DELETE FROM source_fts WHERE rowid=?').run(before);
    const at = text ? Number(this.db.prepare('INSERT INTO source_fts VALUES(?,?,?)').run(id, text.title, text.content).lastInsertRowid) : 0;
    this.db.prepare('INSERT INTO source_fts_rows VALUES(?,?) ON CONFLICT(id) DO UPDATE SET fts_rowid=excluded.fts_rowid').run(id, at);
  }
}
