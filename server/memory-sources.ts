import { readMessageSender, stripTeamLine } from '../src/message-sender.js';
import { createHash } from 'node:crypto';
import { stripMemoryContext } from '../src/memory-context.js';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { AccountRegistry } from '../src/accounts.js';
import { stripAsk, stripAskInstructions } from '../src/question.js';
import { projectDirName } from './memories.js';
import { ArtifactStore } from './workspace-store.js';
import type { SessionManager } from './manager.js';
import type { MemoryEntry, MemoryStore } from './memory-store.js';

export function cleanMemorySource(raw: string) {
  return stripAskInstructions(stripAsk(stripMemoryContext(stripTeamLine(readMessageSender(raw).text))))
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
      '[private key removed]',
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/g,
      '[credential removed]',
    )
    .trim();
}
/** Hand the event loop back. A whole import used to run as one synchronous
 *  call: 151 s for a 20-conversation Primary Project, the gateway frozen. */
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Rows are written in batches that stop at this much work, then the loop is
 *  given back before the next batch. */
const SLICE_MS = 40;
type SourceInput = Parameters<MemoryStore['ingest']>[0];
export interface IngestResult {
  created: number;
  unchanged: number;
  updated: number;
  proposed: number;
  scanned: number;
  errors: string[];
  truncated: boolean;
}
/** For the import job (memory-import.ts); never taken from a request body. */
export interface IngestHooks {
  /** Asked between slices; true stops after the rows already written. */
  cancelled?: () => boolean;
  /** A memory file became a new proposal. */
  proposed?: (entry: MemoryEntry, content: string) => Promise<void>;
}
export class MemorySources {
  constructor(
    private manager: SessionManager,
    private store: MemoryStore,
    private stateDir: string,
  ) {}
  async ingestProject(
    pid: string,
    options: { conversations?: boolean; legacy?: boolean; artifacts?: boolean; sessionId?: string } = {},
    hooks: IngestHooks = {},
  ): Promise<IngestResult> {
    const project = this.manager.listProjects().projects.find((p) => p.id === pid);
    if (!project) throw new Error('Project not found');
    const result: IngestResult = {
      created: 0,
      unchanged: 0,
      updated: 0,
      proposed: 0,
      scanned: 0,
      errors: [],
      truncated: false,
    };
    // Same counting and per-row error handling as one ingest() per row, but
    // written in time-boxed batches (one transaction each) with a yield between.
    let sliceStart = performance.now();
    /** Yield once the current slice has run SLICE_MS. */
    const breathe = async () => {
      if (performance.now() - sliceStart < SLICE_MS) return;
      await yieldLoop();
      sliceStart = performance.now();
    };
    const ingestAll = async (inputs: SourceInput[], propose = false) => {
      for (let i = 0; i < inputs.length && !hooks.cancelled?.(); ) {
        // One transaction per batch; the store stops the batch at SLICE_MS.
        const written = this.store.ingestMany(inputs.slice(i, i + 500), SLICE_MS);
        i += written.length;
        for (const r of written) {
          if (hooks.cancelled?.()) break;
          if ('error' in r) {
            result.errors.push(r.error.message);
            continue;
          }
          result.scanned++;
          if (r.created) result.created++;
          else if (r.changed) result.updated++;
          else result.unchanged++;
          if (propose && !r.source.excluded) {
            try {
              const p = this.store.proposeSource(r.source.id, {}, 'legacy import');
              if (!p.existed) {
                result.proposed++;
                await hooks.proposed?.(p.entry, r.source.content);
              }
            } catch (e) {
              result.errors.push((e as Error).message);
            }
            // Each proposal looks through every memory for its source: 200 files
            // in one go held the gateway for seconds.
            await yieldLoop();
            sliceStart = performance.now();
          }
        }
        await yieldLoop();
        sliceStart = performance.now();
      }
    };
    if (options.conversations !== false) {
      const conversations = (project.conversations || []).filter(
        (c) => !options.sessionId || c.sessionId === options.sessionId,
      );
      if (conversations.length > 100) result.truncated = true;
      for (const c of conversations.slice(0, 100)) {
        const inputs: SourceInput[] = [];
        await yieldLoop();
        sliceStart = performance.now();
        try {
          const ctx = this.manager.historyContext(pid, c.sessionId),
            page = ctx.adapter.readHistoryPage?.(ctx.configDirs, ctx.providerSessionId, 150),
            rows = page?.rows || ctx.adapter.readHistory?.(ctx.configDirs, ctx.providerSessionId, 150) || [];
          if (page && !page.done) result.truncated = true;
          // The read is one synchronous step (up to ~200 ms on a big
          // transcript); cleaning 150 rows gets slices of its own.
          await yieldLoop();
          sliceStart = performance.now();
          for (const row of rows) {
            await breathe();
            if (!['user', 'assistant'].includes(row.role)) continue;
            const content = cleanMemorySource(row.text).slice(0, 100000);
            if (!content) continue;
            const at = Date.parse(row.ts || '') || Date.now();
            inputs.push({
              key:
                'conversation:' +
                pid +
                ':' +
                c.sessionId +
                ':' +
                row.role +
                ':' +
                (row.ts || createHash('sha256').update(content).digest('hex')),
              kind: 'conversation',
              projectId: pid,
              sessionId: c.sessionId,
              provider: ctx.adapter.id,
              title: (c.title + ' · ' + row.role).slice(0, 300),
              content,
              at,
              ref: 'conversation:' + c.sessionId,
            });
          }
        } catch (e) {
          result.errors.push(c.title + ': ' + (e as Error).message);
        }
        // Rows read before a failure are still written, as before.
        await ingestAll(inputs);
      }
    }
    if (options.legacy !== false && project.cwd) {
      const seen = new Set<string>(),
        legacyInputs: SourceInput[] = [];
      for (const a of AccountRegistry.load(join(this.stateDir, 'accounts.json')).list()) {
        const dir = join(a.configDir, 'projects', projectDirName(project.cwd), 'memory');
        let root: string;
        try {
          root = realpathSync(dir);
        } catch {
          continue;
        }
        let names: string[];
        try {
          names = readdirSync(root).filter((x) => x.endsWith('.md') && x !== 'MEMORY.md');
        } catch {
          continue;
        }
        if (names.length > 500) result.truncated = true;
        for (const name of names.slice(0, 500)) {
          if (hooks.cancelled?.()) break;
          try {
            const path = realpathSync(join(root, name));
            if (!path.startsWith(root + sep) || seen.has(path)) continue;
            seen.add(path);
            const stat = statSync(path);
            if (!stat.isFile() || stat.size > 200000) continue;
            const content = cleanMemorySource(readFileSync(path, 'utf8'));
            if (!content) continue;
            legacyInputs.push(
              {
                key: 'legacy:' + pid + ':' + path,
                kind: 'legacy',
                projectId: pid,
                provider: a.provider,
                title: name.replace(/\.md$/, '').slice(0, 300),
                content,
                at: stat.mtimeMs,
                ref: path,
              },
            );
          } catch (e) {
            result.errors.push(name + ': ' + (e as Error).message);
          }
          await breathe();
        }
      }
      await ingestAll(legacyInputs, true);
    }
    if (options.artifacts !== false) {
      const library = new ArtifactStore(this.stateDir, () => project.cwd ? [project.cwd] : []);
      const artifactInputs: SourceInput[] = [];
      // Filtered in SQL (indexed), not by parsing the whole library: 27k rows,
      // ~12 MB of JSON, once per conversation of a Primary Project.
      for (const a of library.list({ projectId: pid, sessionId: options.sessionId }).slice(0, 500)) {
        let content = [a.title, a.summary, a.url].filter(Boolean).join('\n');
        const file = library.fileFor(a.id);
        if (file && /\.(md|txt|csv|json)$/i.test(file.path)) {
          try {
            if (statSync(file.path).size <= 100000) content += '\n' + readFileSync(file.path, 'utf8');
          } catch {}
        }
        artifactInputs.push({
          key: 'artifact:' + a.id,
          kind: 'artifact',
          projectId: pid,
          sessionId: a.sessionId,
          title: a.title,
          content: cleanMemorySource(content).slice(0, 100000),
          at: Date.parse(a.at),
          ref: a.url || file?.path || 'artifact:' + a.id,
        });
        await breathe();
      }
      await ingestAll(artifactInputs);
    }
    return result;
  }
}
