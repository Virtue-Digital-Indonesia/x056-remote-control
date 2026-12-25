import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { AccountRegistry } from '../src/accounts.js';
import type { SessionManager } from './manager.js';
import { projectDirName } from './memories.js';
import type { MemoryOwner } from './memory-access.js';
import { MemorySources, type IngestResult } from './memory-sources.js';
import type { MemoryEntry, MemoryStore } from './memory-store.js';

// ---- does a memory file hold a credential? ---------------------------------
// Used to decide whether an imported file may be confirmed (and so shared)
// without a person looking. It wants a real VALUE next to a credential word, or
// a login / password pair; a mere mention ("the token rotates") is not one.
// When unsure it says yes: the price is one file in the Inbox.

const KEYWORD =
  '(?:pass(?:word|wd|phrase|code)|pwd|kata[ _-]?sandi|sandi|secret(?:[ _-]?key)?|(?:access|auth|refresh|bearer|api|bot|personal)?[ _-]?token|(?:api|access|private|auth|encryption|signing|server|client|license)[ _-]?key|client[ _-]?secret|credentials?|kredensial|[a-z0-9]+_pass)';
/** `password`, `DB_PASSWORD`, `apiKey`; not `tokens`, `password_hash`, `tokenId`. */
const WORD = new RegExp('(?<![a-z0-9])(?:[a-z0-9]+[_-])*' + KEYWORD + '(?![a-z0-9_])(?!-[a-z])', 'gi');
const PASSWORD_WORD = /pass|pwd|sandi|credential|kredensial/i;
const EXAMPLE =
  /^(?:x{3,}|\*{2,}.*|\.{2,}|…|your[-_ ]?.*|my[-_ ]?(?:password|token|secret|key)|example.*|placeholder|redacted|removed|hidden|changeme|null|none|nil|true|false|undefined|unset|empty|string|number|boolean|required|optional|pass(?:word|wd)?|pwd|pw|secret|token|key)$/i;
const NAMES =
  /^(?:sha-?\d+|md5|h[ms]\d+|rs\d+|es\d+|ed25519|aes[-_\d a-z]*|base64(?:url)?|oauth[-_]?2?(?:\.\d)?|oauth2.*|utf-?\d+|argon2\w*|bcrypt|pbkdf2|x?-?\w*v\d+(?:\.\d+)*|http\/?\d.*|p\d{2,3}|s3|k8s)$/i;
const DURATION = /^[~<>]?\d+(?:[.,]\d+)?[-_ ]?(?:[a-z]{1,3}|chars?|characters?|bytes?|bits?|sec(?:ond)?s?|min(?:ute)?s?|hours?|days?|weeks?|months?|years?|digits?|tokens?)$/i;

function clean(raw: string): string {
  return raw.replace(/^["'`*_(\[<|]+(?=.)/, '').replace(/["'`*)\]>|,;:.]+$/, '');
}
/** Something that stands for a value, or is no secret: a variable, a path, code. */
function notAValue(raw: string, value: string): boolean {
  return (
    /^[<{$%]|^\[|^(?:process|import)\.|^os\.environ/.test(raw.replace(/^["'`*_(]+/, '')) ||
    EXAMPLE.test(value) || NAMES.test(value) || DURATION.test(value) ||
    /^(?:https?:)?\/\/|^(?:~|\.{1,2})?\/|^[\w@.-]+(?:\/[\w@.*{}-]+)+\/?$/.test(value) || // URL, path
    /^[\w.-]+\.(?:json|ya?ml|env|key|pem|crt|md|[cm]?[jt]sx?|txt|sh|py|go|sql|sqlite|toml|conf|html?|php|java)(?::\d+(?:-\d+)?)?$/i.test(value) || // file
    /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value) || // ENV_NAME
    /[({]\)?|=>|::|\$\{/.test(value) || // code
    /^\d{4}-\d\d(?:-\d\d.*)?$/.test(value) || // date
    /^[\w-]+@[\w-]+(?:\.[\w-]+)+$/.test(value) // an e-mail address
  );
}
/** Letters with digits or symbols, the way generated and chosen secrets look. */
function strong(raw: string, min = 6): boolean {
  const v = clean(raw);
  if (/^eyJ[\w-]{8,}\.[\w-]+/.test(v)) return true;
  if (v.length < min || v.length > 4096 || notAValue(raw, v)) return false;
  return /[a-z]/i.test(v) && /[\d!@#$%^&*+=?~]/.test(v);
}
/** As strong(), for a value some words away from its keyword, where a commit
 *  hash, an id or a kebab-case name is as likely. */
function strongAlone(raw: string): boolean {
  const v = clean(raw);
  if (!strong(raw)) return false;
  if (/[!@#$%^&*+?~]/.test(v.slice(0)) && /\d/.test(v)) return true;
  if (/^[0-9a-f]{7,12}$|^[0-9a-f]{40}$|^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(v)) return false; // commit, uuid
  if (/^[a-z0-9]+(?:[-_.:][a-z0-9]+)+$/.test(v) || /^[a-z]+[A-Z]?[a-z]*\d{1,2}$/.test(v) || /=/.test(v.slice(0, -2))) return false; // name-2, x=y
  return true;
}
/** Two or more character classes besides plain lowercase words: P@ssw0rd123. */
const looksChosen = (raw: string) => {
  const v = clean(raw);
  return strong(raw) && /\d/.test(v) && (/[!@#$%^&*+?~]/.test(v) || /[A-Z]/.test(v) && /[a-z]/.test(v));
};

function lineHasCredential(line: string): boolean {
  WORD.lastIndex = 0;
  for (let m = WORD.exec(line); m; m = WORD.exec(line)) {
    const isPassword = PASSWORD_WORD.test(m[0]);
    const rest = line.slice(m.index + m[0].length, m.index + m[0].length + 240);
    // password: value | "password": "value" | PASSWORD=value | **Password:** `value` | password is value
    const near = /^["'`*_\]]*(?:\s*\([^)]{0,40}\))?\s*(:=|=>|->|→|[:=|]|\bis\b|\badalah\b)[\s*_|]*(\S+)/i.exec(rest);
    if (near) {
      const [, sep, raw] = near, v = clean(raw), quoted = /^["'`]/.test(raw);
      const sure = sep.trim() !== 'is' && sep.trim() !== 'adalah';
      if (strong(raw, isPassword && sure ? 4 : 6)) return true;
      if (isPassword && sure && /^\d{4,}$/.test(v)) return true;
      // Letters only: a word unless it is written as a value.
      if (sure && v.length >= 6 && /^[a-z._-]+$/i.test(v) && !notAValue(raw, v) &&
        ((sep === '=' && /^\S*=\S/.test(rest.trimStart()) && !/[a-z][A-Z]|\./.test(v)) || (quoted && (isPassword || /^["']/.test(raw) && !/[a-z][A-Z]|\./.test(v))))) return true;
    }
    // … the password for the demo user is still `value`: some words further on.
    for (const q of rest.slice(0, 160).matchAll(/`([^`\n]{4,200})`|"([^"\n]{4,200})"|'([^'\n]{4,200})'/g)) {
      const inner = (q[1] ?? q[2] ?? q[3]).trim();
      if (/\s/.test(inner) ? inner.split(/[\s/]+/).length <= 3 && inner.split(/[\s/]+/).some(looksChosen) : strongAlone(inner)) return true;
    }
    // … value (keyword): the value first.
    const before = /(?:`([^`\s]{6,200})`|"([^"\s]{6,200})")\s*(?:\(|as (?:the )?|is (?:the )?|=\s*)?[\w -]{0,20}$/i.exec(line.slice(Math.max(0, m.index - 230), m.index));
    if (before && looksChosen(before[1] ?? before[2])) return true;
  }
  // `user` / `P@ssw0rd123`, admin@site.test / Rahasia2026!, admin:P@ss1
  for (const p of line.matchAll(/(?:^|[\s(|:,*])["'`]?([\w.@+-]{2,80})["'`]?\s*(?:\s\/\s|["'`]\s*[/:|]\s*["'`]|\s\|\s)\s*["'`]?([^\s"'`|]{6,80})["'`]?/g))
    if (/[a-z]/i.test(p[1]) && looksChosen(p[2]) && (/[!@#$%^&*+?~]/.test(clean(p[2])) || /login|user|account|akun|masuk|sign.?in|admin/i.test(line))) return true;
  return false;
}

/** A Markdown table whose column or row is named after a credential. */
function tableHasCredential(lines: string[]): boolean {
  let columns: number[] = [], inTable = false;
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('|')) { inTable = false; columns = []; continue; }
    const row = cells(lines[i]);
    if (!inTable) {
      inTable = true;
      columns = row.flatMap((c, k) => { WORD.lastIndex = 0; return c.length < 60 && WORD.test(c) ? [k] : []; });
      if (/^[\s|:-]+$/.test(lines[i + 1] || '')) continue;
    }
    if (columns.some((k) => { const c = row[k] || ''; return c.split(/\s+/).length <= 3 && (strong(c.split(/\s+/)[0], 4) || /^[`"'].{4,}[`"']$/.test(c) && !notAValue(c, clean(c)) && /^[\w!@#$%^&*+=?~.-]+$/.test(clean(c))); })) return true;
  }
  return false;
}

export function looksLikeCredential(text: string): boolean {
  if (/-----BEGIN [^-\n]*PRIVATE KEY-----|\[private key removed\]/.test(text)) return true;
  // Well-known shapes need no keyword beside them.
  if (/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,})/.test(text)) return true;
  // scheme://user:value@host
  for (const m of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`<>]*:([^\s@/"'`]+)@[^\s/]/gi))
    if (!/^[<{$%[*.]|^x{3,}$|^(?:your.*|pass|password|pw|pwd|secret|token|changeme|…)$/i.test(m[1])) return true;
  const lines = text.split('\n');
  return lines.some(lineHasCredential) || tableHasCredential(lines);
}

// ---- the import job ---------------------------------------------------------

export interface ImportRequest {
  to?: unknown;
  from?: unknown;
  memoryFiles?: unknown;
  conversations?: unknown;
  artifacts?: unknown;
}
export interface ImportJob {
  id: string;
  to: string;
  from: string[];
  /** `share`: bring other Projects' memories in. `own`: index this one's history. */
  mode: 'share' | 'own';
  status: 'running' | 'done' | 'cancelled' | 'failed';
  /** What it is doing now, in words for people. */
  step: string;
  done: number;
  total: number;
  totals: {
    shared: number;
    alreadyThere: number;
    /** Left out: the owner stopped sharing them with this Project before. */
    stoppedEarlier: number;
    /** Not shared: the memory looks like it holds a credential. */
    heldBack: number;
    filesImported: number;
    filesForReview: number;
    /** The part of filesForReview that looks like it holds a credential. */
    filesWithCredentials: number;
    sourcesNew: number;
    sourcesUpdated: number;
    unchanged: number;
  };
  /** Only the latest messages of some conversations were read. */
  truncated: boolean;
  errors: string[];
  startedAt: number;
  endedAt?: number;
}
export class ImportRunning extends Error {
  constructor(readonly job: ImportJob) {
    super('An import is already running. Wait for it to finish, or cancel it.');
  }
}
class Cancelled extends Error {}

/** What a Project (or one execution project) covers. */
interface Scope {
  owner: MemoryOwner;
  name: string;
  cwds: { projectId: string; cwd: string }[];
  members: { projectId: string; sessionId: string; title: string }[];
  owns(entry: MemoryEntry): boolean;
}
const ACTOR = 'memory import';
const KEEP_JOBS = 20;
const MAX_ERRORS = 20;
const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** One import at a time, gateway-wide, in memory: a restart drops the job, and
 *  running it again skips what is already done. */
export class MemoryImports {
  private jobs: ImportJob[] = [];
  private cancelling = new Set<string>();
  constructor(
    private manager: SessionManager,
    private store: () => MemoryStore,
    private stateDir: string,
  ) {}

  list() {
    return { running: this.running() ?? null, jobs: this.jobs };
  }
  get(id: string): ImportJob | undefined {
    return this.jobs.find((j) => j.id === id);
  }
  running(): ImportJob | undefined {
    return this.jobs.find((j) => j.status === 'running');
  }
  cancel(id: string): ImportJob | undefined {
    const job = this.get(id);
    if (job?.status === 'running') {
      this.cancelling.add(id);
      job.step = 'Stopping…';
    }
    return job;
  }
  stop(): void {
    const job = this.running();
    if (job) this.cancel(job.id);
  }

  start(input: ImportRequest): ImportJob {
    const running = this.running();
    if (running) throw new ImportRunning(running);
    if (typeof input?.to !== 'string' || !input.to) throw new Error('Choose the Project to import into');
    if (!Array.isArray(input.from) || !input.from.length || input.from.length > 100 || input.from.some((x) => typeof x !== 'string' || !x))
      throw new Error('Choose at least one Project to import from');
    for (const key of ['memoryFiles', 'conversations', 'artifacts'] as const)
      if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error('Invalid import options');
    const to = this.scope(input.to),
      from = [...new Map((input.from as string[]).map((id) => this.scope(id)).map((s) => [s.owner.id, s])).values()],
      own = from.some((s) => s.owner.id === to.owner.id);
    if (own && from.length > 1) throw new Error('Import from other Projects, or this Project’s own history, not both at once');
    if (own && !input.memoryFiles && !input.conversations && !input.artifacts) throw new Error('Choose what to import');
    const job: ImportJob = {
      id: randomUUID(), to: to.owner.id, from: from.map((s) => s.owner.id), mode: own ? 'own' : 'share', status: 'running',
      step: 'Starting…', done: 0, total: 0,
      totals: { shared: 0, alreadyThere: 0, stoppedEarlier: 0, heldBack: 0, filesImported: 0, filesForReview: 0, filesWithCredentials: 0, sourcesNew: 0, sourcesUpdated: 0, unchanged: 0 },
      truncated: false, errors: [], startedAt: Date.now(),
    };
    this.jobs = [job, ...this.jobs].slice(0, KEEP_JOBS);
    // Started on a later tick, so the request that asked for it answers first.
    setImmediate(() => {
      void (own ? this.importOwn(job, to, input) : this.share(job, to, from, input))
        .then(() => { this.check(job); job.status = 'done'; })
        .catch((e) => {
          if (e instanceof Cancelled) { job.status = 'cancelled'; return; }
          job.status = 'failed';
          this.fail(job, (e as Error).message);
        })
        .finally(() => {
          job.step = '';
          job.endedAt = Date.now();
          this.cancelling.delete(job.id);
        });
    });
    return job;
  }

  /** The Project behind an id the panel uses; refuses unknown and archived. */
  private scope(id: string): Scope {
    const projects = this.manager.listProjects().projects;
    if (!id.startsWith('space_')) {
      const project = projects.find((p) => p.id === id);
      if (!project) throw new Error('Project not found');
      if (project.archivedAt) throw new Error('“' + project.name + '” is archived. Restore it first.');
      this.store().validateOwner({ kind: 'execution', id });
      const ids = new Set(this.manager.projectContext().sourceProjects(id)),
        mine = projects.filter((p) => ids.has(p.id));
      return {
        owner: { kind: 'execution', id }, name: project.name,
        cwds: mine.flatMap((p) => (p.cwd ? [{ projectId: p.id, cwd: p.cwd }] : [])),
        members: mine.flatMap((p) => (p.conversations || []).map((c) => ({ projectId: p.id, sessionId: c.sessionId, title: c.title }))),
        owns: (e) => !e.spaceId && !!e.projectId && ids.has(e.projectId),
      };
    }
    if (!this.manager.projectContext().spacesEnabled()) throw new Error('Project not found');
    const view = this.manager.spaces().readView(),
      spaceId = Object.hasOwn(view.state.aliases, id) ? view.state.aliases[id] : id,
      space = view.state.spaces.find((s) => s.id === spaceId);
    if (!space) throw new Error('Project not found');
    if (space.archivedAt) throw new Error('“' + space.name + '” is archived. Restore it first.');
    this.store().validateOwner({ kind: 'space', id: spaceId });
    const members: Scope['members'] = [], elsewhere = new Set<string>(), executions = new Set<string>(), whole = new Set<string>();
    for (const p of projects) {
      if (p.kind !== 'chat' && view.defaultForWork(p.id) === spaceId) { executions.add(p.id); whole.add(p.id); }
      for (const c of p.conversations || []) {
        if (view.resolve(p.id, c.sessionId).spaceId === spaceId) {
          executions.add(p.id);
          members.push({ projectId: p.id, sessionId: c.sessionId, title: c.title });
        } else elsewhere.add(p.id + '\0' + c.sessionId);
      }
    }
    // Work this Project owns first: a folder two of them use is imported once, there.
    const mine = projects.filter((p) => executions.has(p.id)).sort((a, b) => Number(whole.has(b.id)) - Number(whole.has(a.id)));
    return {
      owner: { kind: 'space', id: spaceId }, name: space.name, members,
      cwds: mine.flatMap((p) => (p.cwd ? [{ projectId: p.id, cwd: p.cwd }] : [])),
      // A conversation of the same Work that belongs to another Project keeps its own notes.
      owns: (e) => e.spaceId ? e.spaceId === spaceId
        : !!e.projectId && executions.has(e.projectId) && !(e.scope === 'conversation' && elsewhere.has(e.projectId + '\0' + e.sessionId)),
    };
  }

  private check(job: ImportJob): void {
    if (this.cancelling.has(job.id)) throw new Cancelled();
  }
  private fail(job: ImportJob, message: string): void {
    if (job.errors.length < MAX_ERRORS && !job.errors.includes(message)) job.errors.push(message);
  }
  private count(job: ImportJob, result: IngestResult): void {
    job.totals.sourcesNew += result.created;
    job.totals.sourcesUpdated += result.updated;
    job.totals.unchanged += result.unchanged;
    job.truncated ||= result.truncated;
    for (const e of result.errors) this.fail(job, e);
  }

  /** The Claude memory files of a Project, each real folder once. A new file is
   *  confirmed when memory manages itself, unless it may hold a credential. */
  private async importFiles(job: ImportJob, scope: Scope, folders: { projectId: string }[]): Promise<void> {
    const sources = new MemorySources(this.manager, this.store(), this.stateDir);
    for (const { projectId } of folders) {
      this.check(job);
      job.step = 'Reading the Claude memory files of ' + scope.name;
      this.count(job, await sources.ingestProject(projectId, { conversations: false, legacy: true, artifacts: false }, {
        cancelled: () => this.cancelling.has(job.id),
        proposed: async (entry, content) => {
          await nextTick();
          const credential = looksLikeCredential(entry.title + '\n' + content);
          if (this.store().settings().autoManage && !credential) {
            this.store().update(entry.id, entry.revision, { status: 'confirmed' }, ACTOR);
            job.totals.filesImported++;
          } else {
            job.totals.filesForReview++;
            if (credential) job.totals.filesWithCredentials++;
          }
        },
      }));
      job.done++;
      await nextTick();
    }
  }
  /** Execution projects with a memory folder not covered by an earlier one. */
  private folders(scopes: Scope[]): Map<Scope, { projectId: string }[]> {
    const accounts = AccountRegistry.load(join(this.stateDir, 'accounts.json')).list(), seen = new Set<string>();
    return new Map(scopes.map((scope) => [scope, scope.cwds.filter(({ cwd }) => {
      const roots = accounts.flatMap((a) => {
        try { return [realpathSync(join(a.configDir, 'projects', projectDirName(cwd), 'memory'))]; } catch { return []; }
      });
      const fresh = roots.some((r) => !seen.has(r));
      for (const r of roots) seen.add(r);
      return fresh;
    })]));
  }

  private async share(job: ImportJob, to: Scope, from: Scope[], options: ImportRequest): Promise<void> {
    const store = this.store(), recipient = to.owner;
    const folders = options.memoryFiles ? this.folders(from) : new Map<Scope, { projectId: string }[]>();
    job.total = [...folders.values()].reduce((n, f) => n + f.length, 0);
    for (const scope of from) await this.importFiles(job, scope, folders.get(scope) || []);

    job.step = 'Looking through the memories';
    const own = new Set<string>(), queue: { id: string; scope: Scope }[] = [], ids = store.confirmedIds();
    for (let i = 0; i < ids.length; i++) {
      if (i % 50 === 0) { await nextTick(); this.check(job); }
      const e = store.get(ids[i]);
      if (!e || e.scope === 'global') continue;
      const owner = store.ownerOf(e);
      if (owner.kind === recipient.kind && owner.id === recipient.id) { own.add(e.content.trim()); continue; }
      const scope = from.find((s) => s.owns(e));
      if (scope) queue.push({ id: e.id, scope });
    }
    job.total += queue.length;
    for (const { id, scope } of queue) {
      await nextTick();
      this.check(job);
      job.step = 'Sharing the memories of ' + scope.name;
      const e = store.get(id);
      try {
        if (e?.status === 'confirmed' && scope.owns(e)) {
          const owner = store.ownerOf(e), subject = { kind: 'entry' as const, id },
            before = store.access.grants(subject).find((g) => g.recipient.kind === recipient.kind && g.recipient.id === recipient.id);
          if (before && !before.active) job.totals.stoppedEarlier++;
          // A grant names the owner it was made under; one from before a move no longer counts.
          else if ((before && before.owner.kind === owner.kind && before.owner.id === owner.id) || own.has(e.content.trim())) job.totals.alreadyThere++;
          else if (looksLikeCredential(e.title + '\n' + e.content)) job.totals.heldBack++;
          else {
            store.access.setGrant({ operationId: 'import:' + job.id + ':' + id, subject, expectedVersion: String(e.revision), recipient, expectedRevision: before?.revision || 0, active: true });
            job.totals.shared++;
          }
        }
      } catch (err) {
        this.fail(job, (e?.title || 'A memory') + ': ' + (err as Error).message);
      }
      job.done++;
    }
  }

  private async importOwn(job: ImportJob, scope: Scope, options: ImportRequest): Promise<void> {
    const sources = new MemorySources(this.manager, this.store(), this.stateDir), hooks = { cancelled: () => this.cancelling.has(job.id) },
      conversations = options.conversations === true, artifacts = options.artifacts === true,
      members = conversations || artifacts ? scope.members : [],
      folders = options.memoryFiles ? this.folders([scope]).get(scope)! : [],
      // An execution project also has results that belong to no conversation.
      whole = artifacts && scope.owner.kind === 'execution' ? [...new Set([scope.owner.id, ...scope.members.map((m) => m.projectId)])] : [];
    job.total = folders.length + members.length + whole.length;
    await this.importFiles(job, scope, folders);
    for (const m of members) {
      await nextTick();
      this.check(job);
      job.step = 'Reading “' + m.title + '”';
      try {
        this.count(job, await sources.ingestProject(m.projectId, { sessionId: m.sessionId, conversations, artifacts: artifacts && !whole.length, legacy: false }, hooks));
      } catch (e) {
        this.fail(job, m.title + ': ' + (e as Error).message);
      }
      job.done++;
    }
    for (const projectId of whole) {
      await nextTick();
      this.check(job);
      job.step = 'Reading saved results';
      this.count(job, await sources.ingestProject(projectId, { conversations: false, artifacts: true, legacy: false }, hooks));
      job.done++;
    }
  }
}
