import {
  copyFileSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { imagePaths } from '../src/artifact-references.js';
import { basename, extname, join, resolve, sep, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gatewayDb, putArtifact, putReceipt, transaction } from './gateway-db.js';

export interface Artifact {
  id: string;
  projectId: string;
  sessionId: string;
  title: string;
  kind: 'image' | 'file' | 'preview' | 'test';
  at: string;
  source: 'response' | 'manual';
  url?: string;
  file?: string;
  original?: string;
  mime?: string;
  size?: number;
  status?: string;
  summary?: string;
  removed?: boolean;
  /** Source mtime when copied (absent on rows from before 2026-11-04). With
   *  `original` and `size` it lets add() reuse the row without re-hashing. */
  mtimeMs?: number;
}
export const ARTIFACT_PAGE_DEFAULT = 48;
export const ARTIFACT_PAGE_MAX = 100;
/** `sessionId` value that selects project-level artifacts (no conversation). */
export const ARTIFACT_NO_SESSION = '_none';
export interface ArtifactAgent {
  projectId: string;
  sessionId: string;
  count: number;
  latestSeq: number;
  latestAt: string;
  latestKind: string;
  latestTitle: string;
}
export interface ArtifactPage {
  items: Artifact[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number | null;
}
/** add() refused the file for good (location, hidden or credential-like name,
 *  type, size): retrying it cannot succeed. ENOENT stays the fs error. */
export class ArtifactRejectedError extends Error {
  readonly code = 'rejected' as const;
}
const TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export function artifactFailureReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return 'The original file is no longer available.';
  if (code === 'EACCES' || code === 'EPERM') return 'The gateway cannot read this file.';
  return error instanceof Error ? error.message : 'The file could not be added.';
}
export function readState<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
export function writeState(file: string, value: unknown): void {
  mkdirSync(resolve(file, '..'), { recursive: true });
  const tmp = file + '.tmp-' + randomUUID(), fd = openSync(tmp, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
  const dir = openSync(resolve(file, '..'), 'r'); try { fsyncSync(dir); } finally { closeSync(dir); }
}
/** The artifact library, in gateway.sqlite (`artifacts`), newest first.
 *  `removed` is a soft flag: a manual re-add revives the same row. */
export class ArtifactStore {
  private worktrees = new Map<string, { at: number; paths: string[] }>();
  constructor(
    private state: string,
    private roots: () => string[],
  ) {}
  private select(where: string, ...params: (string | null)[]): Artifact[] {
    return gatewayDb(this.state)
      .prepare(`SELECT data FROM artifacts${where ? ' WHERE ' + where : ''} ORDER BY seq DESC`)
      .all(...params)
      .map((r) => JSON.parse(String(r.data)) as Artifact);
  }
  /** One conversation's artifacts, removed ones included (they can be revived). */
  private scoped(projectId: string, sessionId: string): Artifact[] {
    // IS, not =: a project-level artifact has no sessionId (NULL), and the old
    // in-memory `x.sessionId === sessionId` matched undefined to undefined.
    return this.select('project_id IS ? AND session_id IS ?', projectId ?? null, sessionId ?? null);
  }
  private save(item: Artifact): void {
    putArtifact(gatewayDb(this.state), item as unknown as Record<string, unknown>);
  }
  list(filter: { projectId?: string; sessionId?: string } = {}): Artifact[] {
    const { where, params } = this.scope(filter);
    return this.select(where, ...(params as string[]));
  }
  /** One live (not removed) artifact by id: a primary-key lookup, not a scan. */
  get(id: string): Artifact | undefined {
    return this.select('id=? AND removed=0', id)[0];
  }
  /** One row per conversation that has artifacts, newest activity first. Reads
   *  the covering index for counts and only parses the JSON of each group's
   *  latest row, so 25k artifacts cost a few ms rather than a full parse. */
  agents(filter: { projectId?: string } = {}): ArtifactAgent[] {
    const db = gatewayDb(this.state);
    const where = filter.projectId ? 'removed=0 AND project_id=?' : 'removed=0';
    const params = filter.projectId ? [filter.projectId] : [];
    const groups = db
      .prepare(
        `SELECT project_id, session_id, count(*) AS n, max(seq) AS latest FROM artifacts WHERE ${where} GROUP BY project_id, session_id ORDER BY latest DESC`,
      )
      .all(...params);
    const latest = db.prepare(
      `SELECT json_extract(data,'$.title') AS title, kind, created_at FROM artifacts WHERE seq=?`,
    );
    return groups.map((g) => {
      const row = latest.get(Number(g.latest)) ?? {};
      return {
        projectId: (g.project_id as string | null) ?? '',
        sessionId: (g.session_id as string | null) ?? '',
        count: Number(g.n),
        latestSeq: Number(g.latest),
        latestAt: (row.created_at as string | null) ?? '',
        latestKind: (row.kind as string | null) ?? '',
        latestTitle: (row.title as string | null) ?? '',
      };
    });
  }
  /** Live artifact counts by kind, for the filter pills. Index-only. */
  kindCounts(filter: { projectId?: string; sessionId?: string } = {}): Record<string, number> {
    const { where, params } = this.scope(filter);
    const out: Record<string, number> = {};
    for (const r of gatewayDb(this.state)
      .prepare(`SELECT kind, count(*) AS n FROM artifacts WHERE ${where} GROUP BY kind`)
      .all(...params))
      out[String(r.kind)] = Number(r.n);
    return out;
  }
  private scope(f: { projectId?: string; sessionId?: string; kind?: string }) {
    const where = ['removed=0'];
    const params: (string | number)[] = [];
    if (f.projectId) { where.push('project_id=?'); params.push(f.projectId); }
    if (f.sessionId === ARTIFACT_NO_SESSION) where.push('session_id IS NULL');
    else if (f.sessionId) { where.push('session_id=?'); params.push(f.sessionId); }
    const kinds = f.kind ? f.kind.split(',').filter(Boolean) : [];
    if (kinds.length === 1) { where.push('kind=?'); params.push(kinds[0]); }
    else if (kinds.length > 1) { where.push(`kind IN (${kinds.map(() => '?').join(',')})`); params.push(...kinds); }
    return { where: where.join(' AND '), params };
  }
  /** Newest-first keyset page. `cursor` is the `seq` of the last row already
   *  shown; rows are read one past the limit to learn whether more exist. */
  page(f: { projectId?: string; sessionId?: string; kind?: string; q?: string; cursor?: number; limit?: number } = {}): ArtifactPage {
    const limit = Math.max(1, Math.min(ARTIFACT_PAGE_MAX, Math.floor(f.limit ?? ARTIFACT_PAGE_DEFAULT) || ARTIFACT_PAGE_DEFAULT));
    const { where, params } = this.scope(f);
    const q = (f.q ?? '').trim().slice(0, 200).toLowerCase();
    const search = q ? ' AND instr(search, ?) > 0' : '';
    const searchParams = q ? [q] : [];
    const cursor = Number.isFinite(f.cursor) && (f.cursor as number) > 0 ? ' AND seq < ?' : '';
    const cursorParams = cursor ? [f.cursor as number] : [];
    const db = gatewayDb(this.state);
    const rows = db
      .prepare(`SELECT seq, data FROM artifacts WHERE ${where}${search}${cursor} ORDER BY seq DESC LIMIT ?`)
      .all(...params, ...searchParams, ...cursorParams, limit + 1);
    const hasMore = rows.length > limit;
    const shown = rows.slice(0, limit);
    // total only where it is an index count; a text search would scan twice.
    const total = q || cursor ? null : Number(db.prepare(`SELECT count(*) AS n FROM artifacts WHERE ${where}`).get(...params)?.n ?? 0);
    return {
      items: shown.map((r) => JSON.parse(String(r.data)) as Artifact),
      nextCursor: hasMore ? String(shown[shown.length - 1].seq) : null,
      hasMore,
      total,
    };
  }
  /** Internal file-catalog bridge. The catalog has already validated and synced
   * the blob; public add() continues to require an allowed source path. */
  registerRetained(input: Pick<Artifact, 'projectId' | 'sessionId' | 'title' | 'mime' | 'size'> & { file: string }): Artifact {
    if (!/^[a-f0-9]{64}\.[a-z0-9]{1,12}$/.test(input.file)) throw new Error('Invalid retained blob');
    const path = join(this.state, 'artifacts', input.file);
    if (realpathSync(path) !== join(realpathSync(this.state), 'artifacts', input.file) || !statSync(path).isFile() || statSync(path).size !== input.size) throw new Error('Retained blob is missing or damaged');
    const previous = this.scoped(input.projectId, input.sessionId).find(a => a.file === input.file && a.title === input.title);
    if (previous) return this.reuse(previous, 'manual');
    const item: Artifact = { ...input, id: randomUUID(), at: new Date().toISOString(), source: 'manual', kind: input.mime?.startsWith('image/') ? 'image' : 'file' };
    this.save(item); return item;
  }
  private reuse(item: Artifact, source: Artifact['source']): Artifact {
    if (item.removed && source === 'manual') {
      delete item.removed;
      item.at = new Date().toISOString();
      this.save(item);
    }
    return item;
  }
  add(input: Omit<Artifact, 'id' | 'at'> & { path?: string }): Artifact {
    const item: Artifact = {
      ...input,
      id: randomUUID(),
      at: new Date().toISOString(),
    };
    delete (item as Artifact & { path?: string }).path;
    if (input.path) {
      let path: string;
      try {
        path = realpathSync(input.path);
      } catch (error) {
        // A temporary source may be gone after we preserved its bytes. Reuse
        // the retained artifact instead of claiming that its screenshot is lost.
        const retained = this.scoped(input.projectId, input.sessionId).find(
          (x) =>
            x.projectId === input.projectId &&
            x.sessionId === input.sessionId &&
            x.original === resolve(input.path!) &&
            x.file,
        );
        if (retained) {
          try {
            if (statSync(join(this.state, 'artifacts', basename(retained.file!))).isFile())
              return this.reuse(retained, input.source);
          } catch {}
        }
        throw error;
      }
      // roots() re-reads the project registries: once per call, not twice.
      const projectRoots = this.roots();
      const roots = [...projectRoots, join(this.state, 'uploads'), '/tmp'];
      const visiblePart = (part: string) =>
        !part.startsWith('.') || /^\.review(?:[-_].+)?$/i.test(part);
      const matches = (root: string) => {
        try {
          return path.startsWith(realpathSync(root) + sep);
        } catch {
          return false;
        }
      };
      const visible = (root: string) =>
        matches(root) &&
        !relative(realpathSync(root), path)
          .split(sep)
          .some((p) => !visiblePart(p));
      let allowedRoot = roots.find(visible);
      if (!allowedRoot)
        for (const root of projectRoots) {
          let cached = this.worktrees.get(root);
          // One `git worktree list` per project root (121 in prod, 1-1.6 s of
          // synchronous spawns in total), so refresh at most every 2 minutes.
          if (!cached || Date.now() - cached.at > 120_000) {
            let paths: string[] = [];
            try {
              paths = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain', '-z'], {
                encoding: 'utf8',
                timeout: 2000,
                maxBuffer: 1024 * 1024,
                stdio: ['ignore', 'pipe', 'ignore'],
              })
                .split('\0')
                .filter((x) => x.startsWith('worktree '))
                .map((x) => x.slice(9));
            } catch {}
            cached = { at: Date.now(), paths };
            this.worktrees.set(root, cached);
          }
          allowedRoot = cached.paths.filter(visible).sort((a, b) => b.length - a.length)[0];
          if (allowedRoot) break;
        }
      if (
        !allowedRoot ||
        relative(realpathSync(allowedRoot), path)
          .split(sep)
          .some((p) => !visiblePart(p)) ||
        /(?:credential|secret|token|password|auth\.json)/i.test(basename(path))
      )
        throw new ArtifactRejectedError('This file cannot be added to the library.');
      const mime = TYPES[extname(path).toLowerCase()],
        info = statSync(path);
      if (!mime || !info.isFile() || info.size > 50 * 1024 * 1024)
        throw new ArtifactRejectedError('Use a supported document or image under 50 MB.');
      const all = this.scoped(input.projectId, input.sessionId);
      // Unchanged since it was copied (same path, size and mtime): reuse the
      // row without reading and hashing the file again. Rows without mtimeMs
      // fall through to the hash.
      const same = all.find(
        (x) =>
          x.projectId === input.projectId &&
          x.sessionId === input.sessionId &&
          x.file &&
          x.original === path &&
          x.size === info.size &&
          x.mtimeMs === info.mtimeMs,
      );
      if (same) return this.reuse(same, input.source);
      const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
      const previous = all.find(
        (x) =>
          x.projectId === input.projectId &&
          x.sessionId === input.sessionId &&
          x.file?.startsWith(digest),
      );
      if (previous) {
        // Backfill an older row of this same file, so the next mention takes
        // the fast path above. Never for a different file with equal bytes.
        if (previous.original === path && previous.size === info.size && previous.mtimeMs === undefined) {
          previous.mtimeMs = info.mtimeMs;
          this.save(previous);
        }
        return this.reuse(previous, input.source);
      }
      item.file = digest + extname(path).toLowerCase();
      item.original = path;
      item.mime = mime;
      item.size = info.size;
      item.mtimeMs = info.mtimeMs;
      item.kind = mime.startsWith('image/') ? 'image' : 'file';
      mkdirSync(join(this.state, 'artifacts'), { recursive: true });
      copyFileSync(path, join(this.state, 'artifacts', item.file));
    } else if (input.kind === 'preview') {
      const url = new URL(input.url || '');
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error('Use an HTTP or HTTPS preview URL.');
      item.url = url.href;
      const previous = this.scoped(input.projectId, input.sessionId).find(
        (x) => x.projectId === input.projectId && x.sessionId === input.sessionId && x.url === item.url,
      );
      if (previous) return this.reuse(previous, input.source);
    } else if (input.kind === 'test') {
      const previous = this.scoped(input.projectId, input.sessionId).find(
        (x) =>
          x.projectId === input.projectId &&
          x.sessionId === input.sessionId &&
          x.kind === 'test' &&
          x.summary === input.summary,
      );
      if (previous) return this.reuse(previous, input.source);
    } else throw new Error('A file path, preview URL, or test result is required.');
    this.save(item);
    return item;
  }
  remove(id: string): void {
    const item = this.select('id=?', id)[0];
    if (item && !item.removed) {
      item.removed = true;
      this.save(item);
    }
  }
  fileFor(id: string): { item: Artifact; path: string } | undefined {
    const item = this.select('id=? AND removed=0', id)[0];
    if (!item?.file) return;
    return { item, path: join(this.state, 'artifacts', basename(item.file)) };
  }
  collect(
    projectId: string,
    sessionId: string,
    text: string,
    cwd?: string,
  ): { skipped: { target: string; reason: string }[] } {
    const skipped: { target: string; reason: string }[] = [];
    for (const m of text.matchAll(/\[([^\]\n]+)\]\((<?[^)\n]+>?)\)/g)) {
      let target = m[2].replace(/^<|>$/g, '').replace(/^sandbox:/, '');
      if (cwd && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(target) && TYPES[extname(target).toLowerCase()])
        target = resolve(cwd, target);
      if (target.startsWith('/'))
        try {
          target = decodeURIComponent(target);
        } catch {}
      if (
        !target.startsWith('/') &&
        !/preview|demo|draft|localhost|127\.0\.0\.1|\.think\.|\.rc\.|\.val\.id/i.test(
          m[1] + ' ' + target,
        )
      )
        continue;
      try {
        this.add({
          projectId,
          sessionId,
          title: m[1].slice(0, 180),
          kind: target.startsWith('/') ? 'file' : 'preview',
          ...(target.startsWith('/') ? { path: target.replace(/:\d+(?::\d+)?$/, '') } : { url: target }),
          source: 'response',
        });
      } catch (error) {
        if (/\.(png|jpe?g|webp|gif)$/i.test(target))
          skipped.push({ target, reason: artifactFailureReason(error) });
      }
    }
    for (const path of imagePaths(text)) {
      try {
        this.add({
          projectId,
          sessionId,
          title: basename(path),
          kind: 'image',
          path,
          source: 'response',
        });
      } catch (error) {
        if (!skipped.some((x) => x.target === path))
          skipped.push({ target: path, reason: artifactFailureReason(error) });
      }
    }
    const testLine = text
      .split('\n')
      .find(
        (line) =>
          /\b(?:tests?\s+(?:passed|failed)|\d+\s+(?:tests?\s+)?passed|test\s+results?:)/i.test(line) &&
          line.length < 500,
      );
    if (
      testLine &&
      !this.scoped(projectId, sessionId).some((x) => !x.removed && x.summary === testLine)
    )
      this.add({
        projectId,
        sessionId,
        title: 'Reported test result',
        kind: 'test',
        summary: testLine,
        source: 'response',
        status: /\bfailed\b/i.test(testLine.replace(/\b0\s+(?:tests?\s+)?failed\b/gi, ''))
          ? 'failed'
          : /\bpassed\b/i.test(testLine)
            ? 'passed'
            : 'reported',
      });
    return { skipped };
  }
}
export interface DeliveryReceipt {
  requestId: string;
  hash: string;
  status: 'processing' | 'accepted' | 'queued' | 'failed' | 'uncertain' | 'cancelled';
  at: number;
  sessionId?: string;
  id?: string;
  queued?: boolean;
  steered?: boolean;
  error?: string;
}
/** Receipts are kept for at least RECEIPT_KEEP_MS, and the newest
 *  RECEIPT_KEEP_ROWS are kept whatever their age. */
export const RECEIPT_KEEP_ROWS = 5000;
export const RECEIPT_KEEP_MS = 30 * 24 * 3600 * 1000;
/** Panel send receipts, in gateway.sqlite (`message_receipts`). Each write is
 *  its own commit: the `processing` marker is durable BEFORE the action runs. */
export class DeliveryStore {
  constructor(private state: string) {
    const db = gatewayDb(state);
    transaction(db, () => {
      // A restart mid-dispatch: whether the message went out is unknown.
      db.prepare(`UPDATE message_receipts SET status='uncertain', data=json_set(data,'$.status','uncertain') WHERE status='processing'`).run();
      db.prepare(`DELETE FROM message_receipts WHERE updated_at < ? AND request_id NOT IN
        (SELECT request_id FROM message_receipts ORDER BY updated_at DESC LIMIT ${RECEIPT_KEEP_ROWS})`).run(Date.now() - RECEIPT_KEEP_MS);
    });
  }
  all(): Record<string, DeliveryReceipt> {
    const rows: Record<string, DeliveryReceipt> = {};
    for (const r of gatewayDb(this.state).prepare('SELECT request_id, data FROM message_receipts ORDER BY updated_at').all())
      rows[String(r.request_id)] = JSON.parse(String(r.data));
    return rows;
  }
  get(id: string): DeliveryReceipt | undefined {
    const r = gatewayDb(this.state).prepare('SELECT data FROM message_receipts WHERE request_id=?').get(id);
    return r ? JSON.parse(String(r.data)) : undefined;
  }
  private put(row: DeliveryReceipt): void {
    putReceipt(gatewayDb(this.state), row as unknown as Record<string, unknown>);
  }
  accept(id: string, sessionId: string, status: 'accepted' | 'queued' | 'cancelled' | 'uncertain' = 'accepted') {
    const row = this.get(id);
    if (row) {
      row.status = status;
      row.sessionId = sessionId;
      this.put(row);
    }
  }
  run<T extends { requestId?: string }>(
    body: T,
    action: () => {
      sessionId?: string;
      id?: string;
      queued?: boolean;
      steered?: boolean;
    },
  ): DeliveryReceipt {
    const begun = this.begin(body);
    if ('done' in begun) return begun.done;
    let result: { sessionId?: string; id?: string; queued?: boolean; steered?: boolean };
    try { result = action(); } catch (e) { this.fail(begun.row, e); throw e; }
    return this.finish(begun.row, result);
  }
  /** `run` for an action that has to wait (a steer waits for the provider's
   *  ack). The `processing` marker is durable before the action starts, as
   *  in `run`; a retry that arrives meanwhile gets that marker back. */
  async runAsync<T extends { requestId?: string }>(
    body: T,
    action: () => Promise<{ sessionId?: string; id?: string; queued?: boolean; steered?: boolean }>,
  ): Promise<DeliveryReceipt> {
    const begun = this.begin(body);
    if ('done' in begun) return begun.done;
    let result: { sessionId?: string; id?: string; queued?: boolean; steered?: boolean };
    try { result = await action(); } catch (e) { this.fail(begun.row, e); throw e; }
    return this.finish(begun.row, result);
  }
  private begin<T extends { requestId?: string }>(body: T): { done: DeliveryReceipt } | { row: DeliveryReceipt } {
    const id = body.requestId || '';
    if (!/^[a-zA-Z0-9-]{16,80}$/.test(id)) throw new Error('Invalid request ID');
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex'),
      previous = this.get(id);
    if (previous && previous.hash !== hash)
      throw new Error('Request ID was already used for another message');
    if (previous && previous.status !== 'failed') return { done: previous };
    const row: DeliveryReceipt = { requestId: id, hash, status: 'processing', at: Date.now() };
    this.put(row);
    return { row };
  }
  private fail(row: DeliveryReceipt, e: unknown): void {
    this.put({ ...row, status: 'failed', error: (e as Error).message });
  }
  private finish(row: DeliveryReceipt, result: { sessionId?: string; id?: string; queued?: boolean; steered?: boolean }): DeliveryReceipt {
    const done: DeliveryReceipt = {
      ...row,
      ...result,
      status: result.queued ? 'queued' : 'accepted',
    };
    // A persistence error after dispatch leaves the durable processing marker;
    // it must never turn an already-started request into a retryable failure.
    this.put(done);
    return done;
  }
}
