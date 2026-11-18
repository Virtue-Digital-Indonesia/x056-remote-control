import { realpathSync, mkdirSync } from 'node:fs';
import { gatewayDb, transaction } from './gateway-db.js';
import type { Db } from './sqlite.js';
import {
  STATE_TYPES,
  type StateBasis,
  type StateConflictNote,
  type StateEntity,
  type StateEntityView,
  type StateErrorCode,
  type StateEvidence,
  type StateEvidenceKind,
  type StateField,
  type StateFieldInput,
  type StateFieldSchema,
  type StateFieldView,
  type StateListRow,
  type StateOwner,
  type StateRevision,
  type StateScope,
  type StateSetInput,
  type StateSetResult,
  type StateSettings,
  type StateStatus,
  type StateStoreApi,
  type StateType,
  type StateTypeSchema,
  type StateWriter,
} from './state-types.js';

const STATUS_BY_CODE: Record<StateErrorCode, number> = {
  state_stale: 409,
  weaker_basis: 409,
  system_owned: 403,
  evidence_required: 400,
  human_source_required: 403,
  basis_not_allowed: 400,
  not_owner: 403,
  not_found: 404,
  unsigned_caller: 403,
  evidence_not_found: 400,
  invalid: 400,
};

export class StateError extends Error {
  readonly status: number;
  constructor(
    public readonly code: StateErrorCode,
    message: string,
    public readonly field?: string,
    public readonly current?: StateEntityView | null,
  ) {
    super(message);
    this.name = 'StateError';
    this.status = STATUS_BY_CODE[code];
  }
}

const ALL: StateBasis[] = ['observed', 'declared', 'inferred'];
const TWO_HOURS = 2 * 60 * 60 * 1000;

export const STATE_SCHEMAS: Record<StateType, StateTypeSchema> = {
  release: {
    fields: {
      backend: { type: 'string', bases: ['observed'], systemOwned: true },
      panel: { type: 'string', bases: ['observed'], systemOwned: true },
      pending: { type: 'string|null', bases: ['observed'], systemOwned: true },
      liveSince: { type: 'string', bases: ['observed'], systemOwned: true },
      verifiedAt: { type: 'string', bases: ALL },
      verifiedBy: { type: 'string', bases: ALL },
      rollback: { type: 'string', bases: ALL },
    },
  },
  service: {
    fields: {
      host: { type: 'string', bases: ALL },
      image: { type: 'string', bases: ALL },
      url: { type: 'string', bases: ALL },
      health: { type: 'string', bases: ['observed', 'inferred'], staleAfterMs: TWO_HOURS },
    },
  },
  ownership: {
    fields: {
      ownerConversation: { type: 'string', bases: ALL },
      since: { type: 'string', bases: ALL },
      handoffNote: { type: 'string', bases: ALL },
    },
  },
  decision: {
    fields: {
      statement: { type: 'string', bases: ['declared'] },
      decidedBy: { type: 'string', bases: ['declared'] },
      decidedAt: { type: 'string', bases: ['declared'] },
      supersedes: { type: 'string', bases: ['declared'] },
    },
    strict: true,
  },
  account: {
    fields: {
      signedIn: { type: 'boolean', bases: ['observed'], systemOwned: true },
      loginExpiresAt: { type: 'string|null', bases: ['observed'], systemOwned: true },
      state: { type: 'string', bases: ['observed'], systemOwned: true },
      plan: { type: 'string|null', bases: ['observed'], systemOwned: true },
    },
  },
};

const ID_RE = /^(release|service|ownership|decision|account):[a-z0-9][a-z0-9._-]{0,79}$/;
const FIELD_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const SCOPE_RE = /^(global|(space|project):[A-Za-z0-9_-]{1,80})$/;
const MAX_FIELDS_ENTITY = 30;
const MAX_FIELDS_WRITE = 20;
const MAX_STRING = 2000;
const MAX_EVIDENCE = 8;
const CONFLICT_MS = 10 * 60 * 1000;
const EVIDENCE_KINDS: StateEvidenceKind[] = ['file', 'url', 'api', 'command', 'event', 'mcp', 'message'];

const bad = (message: string, field?: string): StateError => new StateError('invalid', message, field);

function validateId(id: unknown): StateType {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw bad('id must look like <type>:<slug> (release|service|ownership|decision|account; slug [a-z0-9._-], max 80)');
  return id.split(':')[0] as StateType;
}
function validateTitle(t: unknown): string {
  if (typeof t !== 'string' || t.length < 1 || t.length > 120 || /[\r\n]/.test(t) || !t.trim()) throw bad('title must be 1-120 characters on one line');
  return t;
}
function validateScope(s: unknown): StateScope {
  if (typeof s !== 'string' || !SCOPE_RE.test(s)) throw bad("scope must be 'global', 'space:<id>' or 'project:<id>'");
  return s;
}
function validateReason(r: unknown): string {
  if (typeof r !== 'string' || r.length < 1 || r.length > 200 || !r.trim()) throw bad('reason must be 1-200 characters');
  return r;
}

type Scalar = StateField['value'];
function validateValue(name: string, v: unknown, schema: StateFieldSchema | undefined, basis: StateBasis): Scalar {
  if (v === null) {
    // null = unknown/none: allowed for inferred/declared, and for observed only when the schema says so.
    if (basis === 'observed' && schema && schema.type !== 'string|null') throw bad(`field ${name} cannot be observed as null`, name);
    return null;
  }
  const t = typeof v;
  if (t === 'string') {
    if ((v as string).length > MAX_STRING) throw bad(`field ${name} is longer than ${MAX_STRING} characters`, name);
    if (schema && schema.type !== 'string' && schema.type !== 'string|null') throw bad(`field ${name} must be a ${schema.type}`, name);
    return v as string;
  }
  if (t === 'number') {
    if (!Number.isFinite(v as number)) throw bad(`field ${name} must be a finite number`, name);
    if (schema && schema.type !== 'number') throw bad(`field ${name} must be a ${schema.type}`, name);
    return v as number;
  }
  if (t === 'boolean') {
    if (schema && schema.type !== 'boolean') throw bad(`field ${name} must be a ${schema.type}`, name);
    return v as boolean;
  }
  throw bad(`field ${name} must be a string, number, boolean or null`, name);
}

function cap(name: string, v: unknown, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw bad(`evidence.${name} must be a string`);
  if (v.length > max) throw bad(`evidence.${name} is longer than ${max} characters`);
  return v;
}

/** Normalise evidence. `trustVerified` is the store's rule: `verified` is
 *  honoured only on `message` evidence in set(); produce() marks all of it,
 *  except a producer-KEY write ('produce-unverified'), which marks none. */
function cleanEvidence(list: unknown, mode: 'set' | 'produce' | 'produce-unverified'): StateEvidence[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw bad('evidence must be a list');
  if (list.length > MAX_EVIDENCE) throw bad(`at most ${MAX_EVIDENCE} evidence entries per field`);
  return list.map((raw) => {
    if (!raw || typeof raw !== 'object') throw bad('evidence entries must be objects');
    const e = raw as Record<string, unknown>;
    const kind = e.kind as StateEvidenceKind;
    if (!EVIDENCE_KINDS.includes(kind)) throw bad(`evidence.kind must be one of ${EVIDENCE_KINDS.join(', ')}`);
    const out: StateEvidence = { kind };
    const put = <K extends keyof StateEvidence>(k: K, v: StateEvidence[K] | undefined) => { if (v !== undefined) out[k] = v; };
    put('ref', cap('ref', e.ref, 500));
    put('hash', cap('hash', e.hash, 200));
    put('server', cap('server', e.server, 200));
    put('tool', cap('tool', e.tool, 200));
    put('resultHash', cap('resultHash', e.resultHash, 200));
    put('projectId', cap('projectId', e.projectId, 200));
    put('sessionId', cap('sessionId', e.sessionId, 200));
    put('messageId', cap('messageId', e.messageId, 200));
    put('quote', cap('quote', e.quote, 500));
    put('at', cap('at', e.at, 40));
    if (e.exitCode !== undefined && e.exitCode !== null) {
      if (typeof e.exitCode !== 'number' || !Number.isFinite(e.exitCode)) throw bad('evidence.exitCode must be a number');
      out.exitCode = e.exitCode;
    }
    if (kind === 'command' && out.exitCode === undefined) throw bad('command evidence needs an exitCode');
    if (e.args !== undefined) {
      let json: string;
      try { json = JSON.stringify(e.args) ?? ''; } catch { throw bad('evidence.args must be JSON'); }
      if (json.length > 2048) throw bad('evidence.args is larger than 2 KB');
      out.args = e.args;
    }
    if (mode === 'produce') out.verified = true;
    else if (mode === 'produce-unverified') { /* a key's client: never verified, not even a message it claims */ }
    else if (kind === 'message' && e.verified === true) out.verified = true;
    // The controller strips any client value and sets it only after its transcript check.
    if (mode === 'set' && kind === 'mcp' && e.transcriptChecked === true) out.transcriptChecked = true;
    return out;
  });
}

function writerKey(w: StateWriter): string {
  if (w.kind === 'agent' || w.kind === 'delegate') return `${w.kind}:${w.projectId ?? ''}/${w.sessionId ?? ''}`;
  return `${w.kind}:${w.via}`;
}

const eqValue = (a: unknown, b: unknown) => a === b;

interface Row { [k: string]: unknown }

export class StateStore implements StateStoreApi {
  private readonly now: () => number;
  private readonly listeners = new Set<(e: { entity: StateEntityView; revision: StateRevision; conflicts: StateConflictNote[] }) => void>();

  constructor(private readonly stateDir: string, opts?: { now?: () => number }) {
    this.now = opts?.now ?? Date.now;
  }

  private db(): Db { return gatewayDb(this.stateDir); }
  private iso(): string { return new Date(this.now()).toISOString(); }

  // ---- reading ----------------------------------------------------------

  private load(db: Db, id: string): StateEntity | null {
    const r = db.prepare('SELECT * FROM state_entities WHERE id=?').get(id) as Row | undefined;
    return r ? this.toEntity(r) : null;
  }
  private toEntity(r: Row): StateEntity {
    return {
      id: String(r.id),
      type: String(r.type) as StateType,
      title: String(r.title),
      scope: String(r.scope),
      status: String(r.status) as StateStatus,
      revision: Number(r.revision),
      owner: r.owner ? (JSON.parse(String(r.owner)) as StateOwner) : null,
      fields: JSON.parse(String(r.fields)) as Record<string, StateField>,
      updatedAt: String(r.updated_at),
    };
  }
  private view(e: StateEntity): StateEntityView {
    const now = this.now();
    const fields: Record<string, StateFieldView> = {};
    const staleFields: string[] = [];
    for (const [name, f] of Object.entries(e.fields)) {
      const v: StateFieldView = { ...f, ageMs: Math.max(0, now - Date.parse(f.at)) };
      if (f.staleAfter && Date.parse(f.staleAfter) < now) { v.stale = true; staleFields.push(name); }
      if (f.evidence?.some((x) => x.verified !== true)) v.unverified = true;
      fields[name] = v;
    }
    return { ...e, fields, staleFields };
  }

  get(id: string): StateEntityView | null {
    const e = this.load(this.db(), id);
    return e ? this.view(e) : null;
  }

  list(q: { type?: StateType; scope?: StateScope; query?: string; status?: StateStatus | 'all'; limit?: number } = {}): StateListRow[] {
    const db = this.db();
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.type) { where.push('e.type=?'); args.push(q.type); }
    if (q.scope) { where.push('e.scope=?'); args.push(q.scope); }
    const status = q.status ?? 'active';
    if (status !== 'all') { where.push('e.status=?'); args.push(status); }
    const match = ftsQuery(q.query);
    if (match) { where.push('e.id IN (SELECT id FROM state_fts WHERE state_fts MATCH ?)'); args.push(match); }
    const limit = Math.max(1, Math.min(200, Math.floor(Number(q.limit ?? 50)) || 50));
    const rows = db
      .prepare(`SELECT e.* FROM state_entities e ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.updated_at DESC, e.id ASC LIMIT ${limit}`)
      .all(...args) as Row[];
    const now = this.now();
    return rows.map((r) => {
      const e = this.toEntity(r);
      const key: StateListRow['key'] = {};
      const staleFields: string[] = [];
      for (const [name, f] of Object.entries(e.fields)) {
        const stale = !!f.staleAfter && Date.parse(f.staleAfter) < now;
        if (stale) staleFields.push(name);
        if (Object.keys(key).length < 6) key[name] = stale ? { value: f.value, basis: f.basis, stale: true } : { value: f.value, basis: f.basis };
      }
      return { id: e.id, type: e.type, title: e.title, scope: e.scope, status: e.status, revision: e.revision, updatedAt: e.updatedAt, key, staleFields };
    });
  }

  history(id: string, limit = 20): StateRevision[] {
    const n = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 20));
    const rows = this.db().prepare('SELECT * FROM state_revisions WHERE id=? ORDER BY revision DESC LIMIT ?').all(id, n) as Row[];
    return rows.map((r) => ({
      id: String(r.id), revision: Number(r.revision), actor: String(r.actor), via: String(r.via), reason: String(r.reason),
      changes: JSON.parse(String(r.changes)), at: String(r.at),
    }));
  }

  settings(): StateSettings {
    const r = this.db().prepare("SELECT value FROM state_settings WHERE key='allowExternalStateWrites'").get() as Row | undefined;
    let allow = true;
    if (r) { try { allow = JSON.parse(String(r.value)) !== false; } catch { allow = true; } }
    return { allowExternalStateWrites: allow };
  }
  updateSettings(patch: Partial<StateSettings>): StateSettings {
    if (patch.allowExternalStateWrites !== undefined) {
      if (typeof patch.allowExternalStateWrites !== 'boolean') throw bad('allowExternalStateWrites must be a boolean');
      this.db().prepare("INSERT INTO state_settings(key,value) VALUES('allowExternalStateWrites',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(JSON.stringify(patch.allowExternalStateWrites));
    }
    return this.settings();
  }

  onChange(listener: (e: { entity: StateEntityView; revision: StateRevision; conflicts: StateConflictNote[] }) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private emit(entity: StateEntityView, revision: StateRevision, conflicts: StateConflictNote[]): void {
    for (const l of [...this.listeners]) {
      try { l({ entity, revision, conflicts }); } catch { /* a listener must not break a write */ }
    }
  }

  // ---- writing ----------------------------------------------------------

  set(input: StateSetInput, writer: StateWriter): StateSetResult {
    const type = validateId(input?.id);
    const reason = validateReason(input.reason);
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) throw bad('expectedRevision must be a non-negative integer');
    if (!input.fields || typeof input.fields !== 'object' || Array.isArray(input.fields)) throw bad('fields must be an object');
    const names = Object.keys(input.fields);
    if (names.length > MAX_FIELDS_WRITE) throw bad(`at most ${MAX_FIELDS_WRITE} fields per write`);
    const title = input.title === undefined ? undefined : validateTitle(input.title);
    const scope = input.scope === undefined ? undefined : validateScope(input.scope);
    if (input.status !== undefined && input.status !== 'active' && input.status !== 'retired') throw bad("status must be 'active' or 'retired'");

    const db = this.db();
    const result = transaction(db, () => {
      const cur = this.load(db, input.id);
      const at = this.iso();
      if (input.expectedRevision === 0) {
        if (cur) throw new StateError('state_stale', `${input.id} already exists (revision ${cur.revision})`, undefined, this.view(cur));
        if (writer.kind === 'delegate') throw new StateError('not_owner', 'A delegate cannot create state; report to the orchestrator');
        if (title === undefined) throw bad('title is required when creating');
      } else {
        if (!cur) throw new StateError('not_found', `${input.id} does not exist`);
        if (cur.revision !== input.expectedRevision)
          throw new StateError('state_stale', `${input.id} is at revision ${cur.revision}, you wrote against ${input.expectedRevision}`, undefined, this.view(cur));
      }
      if (writer.kind === 'delegate') {
        if (!cur?.owner || cur.owner.projectId !== writer.projectId || cur.owner.sessionId !== writer.sessionId)
          throw new StateError('not_owner', 'A delegate may only write entities its orchestrator created', undefined, cur ? this.view(cur) : null);
      }

      const schema = STATE_SCHEMAS[type];
      const key = writerKey(writer);
      const before: Record<string, StateField> = cur?.fields ?? {};
      const after: Record<string, StateField> = { ...before };
      const changes: StateRevision['changes'] = {};
      const conflicts: StateConflictNote[] = [];
      const nowMs = this.now();

      if (Object.keys(before).length + names.filter((n) => !(n in before)).length > MAX_FIELDS_ENTITY)
        throw bad(`an entity holds at most ${MAX_FIELDS_ENTITY} fields`);

      for (const name of names) {
        if (!FIELD_RE.test(name)) throw bad(`invalid field name ${name}`, name);
        const inp = input.fields[name] as StateFieldInput;
        if (!inp || typeof inp !== 'object') throw bad(`field ${name} must be an object {value, basis}`, name);
        const fs = schema.fields[name];
        if (!fs && schema.strict) throw bad(`${type} has no field ${name}`, name);
        if (fs?.systemOwned) throw new StateError('system_owned', `${name} on a ${type} is set only by the gateway's own producers`, name, cur ? this.view(cur) : null);
        if (!ALL.includes(inp.basis)) throw bad(`field ${name}: basis must be observed, declared or inferred`, name);
        if (fs && !fs.bases.includes(inp.basis)) throw new StateError('basis_not_allowed', `${type}.${name} accepts only ${fs.bases.join('/')}, not ${inp.basis}`, name);
        const value = validateValue(name, inp.value, fs, inp.basis);
        const evidence = cleanEvidence(inp.evidence, 'set');

        if (writer.kind === 'agent' && writer.unsigned && inp.basis !== 'inferred')
          throw new StateError('unsigned_caller', `this conversation's identity is not signed (no valid X-X056-Caller-Sig), so it may write only inferred values, not ${inp.basis} ${name}`, name);
        if (writer.kind === 'delegate' && inp.basis !== 'inferred')
          throw new StateError('not_owner', 'A delegate may write only inferred values', name);
        if (inp.basis === 'declared') {
          if (writer.kind === 'agent') {
            if (!evidence.some((e) => e.kind === 'message' && e.verified === true))
              throw new StateError('human_source_required', `declared ${name} needs evidence quoting the owner's own message`, name);
          } else if (writer.kind !== 'operator' && writer.kind !== 'external')
            throw new StateError('human_source_required', `a ${writer.kind} writer cannot declare ${name}`, name);
        }
        if (inp.basis === 'observed' && evidence.length === 0)
          throw new StateError('evidence_required', `observed ${name} needs at least one evidence entry`, name);

        const prev = before[name];
        if (prev) {
          const prevFresh = !(prev.staleAfter && Date.parse(prev.staleAfter) < nowMs);
          if (inp.basis === 'inferred' && (prev.basis === 'declared' || (prev.basis === 'observed' && prevFresh)))
            throw new StateError('weaker_basis', `${name} is already ${prev.basis}; an inferred value cannot replace it`, name, this.view(cur!));
          if (inp.basis === 'observed' && prev.basis === 'declared' && writer.kind !== 'operator' && writer.kind !== 'external')
            throw new StateError('weaker_basis', `${name} was declared by the owner; an observation cannot replace it`, name, this.view(cur!));
          if (eqValue(prev.value, value) && prev.basis === inp.basis) continue; // unchanged
        }

        let staleAfter: string | undefined;
        if (inp.basis === 'observed') {
          const ms = inp.staleAfterMs ?? fs?.staleAfterMs;
          if (ms !== undefined) {
            if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) throw bad('staleAfterMs must be a positive number', name);
            staleAfter = new Date(nowMs + ms).toISOString();
          }
        }
        const next: StateField = { value, basis: inp.basis, ...(evidence.length ? { evidence } : {}), by: writer.actor, at, ...(staleAfter ? { staleAfter } : {}), writer: key };
        if (prev && prev.basis === 'observed' && inp.basis === 'observed' && (prev.writer ?? prev.by) !== key
          && nowMs - Date.parse(prev.at) < CONFLICT_MS && !eqValue(prev.value, value))
          conflicts.push({ field: name, previous: prev, next });
        after[name] = next;
        changes[name] = { before: prev ?? null, after: next };
      }

      const meta: Record<string, { before: unknown; after: unknown }> = {};
      if (cur) {
        if (title !== undefined && title !== cur.title) meta.title = { before: cur.title, after: title };
        if (scope !== undefined && scope !== cur.scope) meta.scope = { before: cur.scope, after: scope };
        if (input.status !== undefined && input.status !== cur.status) meta.status = { before: cur.status, after: input.status };
      }
      if (cur && Object.keys(changes).length === 0 && Object.keys(meta).length === 0) return { unchanged: this.view(cur), entity: undefined, rev: undefined, conflicts: undefined };
      if (Object.keys(meta).length) (changes as Record<string, unknown>)._meta = meta;

      const revision = (cur?.revision ?? 0) + 1;
      const entity: StateEntity = {
        id: input.id, type,
        title: title ?? cur!.title,
        scope: scope ?? cur?.scope ?? 'global',
        status: input.status ?? cur?.status ?? 'active',
        revision,
        owner: cur ? cur.owner : writer.kind === 'agent' && !writer.unsigned && writer.projectId && writer.sessionId ? { projectId: writer.projectId, sessionId: writer.sessionId } : null,
        fields: after,
        updatedAt: at,
      };
      const rev: StateRevision = { id: input.id, revision, actor: writer.actor, via: writer.via, reason, changes, at };
      this.save(db, entity, rev, !cur);
      return { unchanged: undefined, entity: this.view(entity), rev, conflicts };
    });
    if (result.unchanged) return { entity: result.unchanged, conflicts: [] };
    this.emit(result.entity!, result.rev!, result.conflicts!);
    return { entity: result.entity!, conflicts: result.conflicts! };
  }

  produce(
    id: string,
    init: { type: StateType; title: string; scope?: StateScope },
    fields: Record<string, { value: StateField['value']; evidence: StateEvidence[]; staleAfterMs?: number }>,
    producer: string,
    opts?: { verified?: boolean },
  ): StateEntityView | null {
    const evidenceMode = opts?.verified === false ? 'produce-unverified' : 'produce';
    const type = validateId(id);
    if (!STATE_TYPES.includes(init.type) || init.type !== type) throw bad('init.type must match the id prefix');
    const title = validateTitle(init.title);
    const scope = init.scope === undefined ? 'global' : validateScope(init.scope);
    if (typeof producer !== 'string' || !producer.trim() || producer.length > 200) throw bad('producer must be a non-empty string');
    const names = Object.keys(fields ?? {});
    if (names.length > MAX_FIELDS_WRITE) throw bad(`at most ${MAX_FIELDS_WRITE} fields per write`);
    const schema = STATE_SCHEMAS[type];
    const key = `system:${producer}`;

    const db = this.db();
    const out = transaction(db, () => {
      const cur = this.load(db, id);
      const at = this.iso(), nowMs = this.now();
      if (cur && cur.type !== type) throw bad(`${id} exists as a ${cur.type}`);
      const before = cur?.fields ?? {};
      const after = { ...before };
      const changes: StateRevision['changes'] = {};
      const conflicts: StateConflictNote[] = [];
      if (Object.keys(before).length + names.filter((n) => !(n in before)).length > MAX_FIELDS_ENTITY) throw bad(`an entity holds at most ${MAX_FIELDS_ENTITY} fields`);
      for (const name of names) {
        if (!FIELD_RE.test(name)) throw bad(`invalid field name ${name}`, name);
        const inp = fields[name];
        const fs = schema.fields[name];
        if (!fs && schema.strict) throw bad(`${type} has no field ${name}`, name);
        const value = validateValue(name, inp?.value, fs, 'observed');
        const evidence = cleanEvidence(inp.evidence, evidenceMode);
        if (evidence.length === 0) throw new StateError('evidence_required', `produced ${name} needs evidence`, name);
        const prev = before[name];
        if (prev && eqValue(prev.value, value) && prev.basis === 'observed') continue;
        const ms = inp.staleAfterMs ?? fs?.staleAfterMs;
        if (ms !== undefined && (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0)) throw bad('staleAfterMs must be a positive number', name);
        const next: StateField = { value, basis: 'observed', evidence, by: producer, at, ...(ms !== undefined ? { staleAfter: new Date(nowMs + ms).toISOString() } : {}), writer: key };
        if (prev && prev.basis === 'observed' && (prev.writer ?? prev.by) !== key && nowMs - Date.parse(prev.at) < CONFLICT_MS && !eqValue(prev.value, value))
          conflicts.push({ field: name, previous: prev, next });
        after[name] = next;
        changes[name] = { before: prev ?? null, after: next };
      }
      if (cur && Object.keys(changes).length === 0) return null;
      const revision = (cur?.revision ?? 0) + 1;
      const entity: StateEntity = { id, type, title: cur?.title ?? title, scope: cur?.scope ?? scope, status: cur?.status ?? 'active', revision, owner: cur ? cur.owner : null, fields: after, updatedAt: at };
      const rev: StateRevision = { id, revision, actor: producer, via: 'producer', reason: cur ? 'produced' : 'produced (created)', changes, at };
      this.save(db, entity, rev, !cur);
      return { entity: this.view(entity), rev, conflicts };
    });
    if (!out) return null;
    this.emit(out.entity, out.rev, out.conflicts);
    return out.entity;
  }

  private save(db: Db, e: StateEntity, rev: StateRevision, created: boolean): void {
    const fieldsJson = JSON.stringify(e.fields), owner = e.owner ? JSON.stringify(e.owner) : null;
    if (created)
      db.prepare('INSERT INTO state_entities(id,type,scope,revision,status,title,fields,owner,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(e.id, e.type, e.scope, e.revision, e.status, e.title, fieldsJson, owner, e.updatedAt);
    else
      db.prepare('UPDATE state_entities SET scope=?,revision=?,status=?,title=?,fields=?,updated_at=? WHERE id=?')
        .run(e.scope, e.revision, e.status, e.title, fieldsJson, e.updatedAt, e.id);
    db.prepare('INSERT INTO state_revisions(id,revision,actor,via,reason,changes,at) VALUES(?,?,?,?,?,?,?)')
      .run(rev.id, rev.revision, rev.actor, rev.via, rev.reason, JSON.stringify(rev.changes), rev.at);
    const body = [e.id, ...Object.values(e.fields).map((f) => f.value).filter((v): v is string => typeof v === 'string')].join(' ');
    db.prepare('DELETE FROM state_fts WHERE id=?').run(e.id);
    db.prepare('INSERT INTO state_fts(id,title,body) VALUES(?,?,?)').run(e.id, e.title, body);
  }
}

/** Turn free text into a safe FTS5 prefix query: every token quoted, ANDed. */
function ftsQuery(q: string | undefined): string | null {
  if (!q) return null;
  const tokens = String(q).match(/[\p{L}\p{N}]+/gu)?.slice(0, 12);
  if (!tokens?.length) return null;
  return tokens.map((t) => `"${t}"*`).join(' ');
}

const stores = new Map<string, StateStore>();
export function stateStore(stateDir: string): StateStore {
  mkdirSync(stateDir, { recursive: true });
  const key = realpathSync(stateDir);
  let s = stores.get(key);
  if (!s) { s = new StateStore(key); stores.set(key, s); }
  return s;
}
