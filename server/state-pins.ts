// Shared state store, phase 2: pins and the turn's "[Pinned state]" block.
// Design: docs/state-store-design.md section 5 ("In the turn's context") and
// section 10 decision 2 (12 entities, ~1,500 tokens). Table `state_pins` is
// gateway.sqlite migration 9.
import { gatewayDb } from './gateway-db.js';
import { stateStore } from './state-store.js';
import { STATE_CONTEXT_CHAR_CAP, STATE_PIN_LIMIT, type StateEntityView, type StatePin } from './state-types.js';

export type StatePinErrorCode = 'pin_limit' | 'not_found' | 'invalid';
const STATUS: Record<StatePinErrorCode, number> = { pin_limit: 400, not_found: 404, invalid: 400 };

export class StatePinError extends Error {
  readonly status: number;
  constructor(public readonly code: StatePinErrorCode, message: string) {
    super(message);
    this.name = 'StatePinError';
    this.status = STATUS[code];
  }
}

const SCOPE_KEY_RE = /^(project|space):[A-Za-z0-9_-]{1,80}$/;

export function isPinScopeKey(s: unknown): s is string {
  return typeof s === 'string' && SCOPE_KEY_RE.test(s);
}
function checkScopeKey(s: unknown): string {
  if (!isPinScopeKey(s)) throw new StatePinError('invalid', "scope must be 'project:<id>' or 'space:<id>' (id: letters, digits, _ or -, max 80)");
  return s;
}

type Row = Record<string, unknown>;
const toPin = (r: Row): StatePin => ({ scopeKey: String(r.scope_key), entityId: String(r.entity_id), position: Number(r.position), createdAt: String(r.created_at) });

/** The pins of one scope, in pin order. */
export function listPins(stateDir: string, scopeKey: string): StatePin[] {
  checkScopeKey(scopeKey);
  return (gatewayDb(stateDir).prepare('SELECT * FROM state_pins WHERE scope_key=? ORDER BY position ASC, created_at ASC').all(scopeKey) as Row[]).map(toPin);
}

/** Every scope an entity is pinned in. */
export function pinsForEntity(stateDir: string, entityId: string): StatePin[] {
  if (typeof entityId !== 'string' || !entityId) throw new StatePinError('invalid', 'entityId is required');
  return (gatewayDb(stateDir).prepare('SELECT * FROM state_pins WHERE entity_id=? ORDER BY scope_key ASC').all(entityId) as Row[]).map(toPin);
}

/** Pin (append at the end) or unpin. Idempotent both ways. Returns the
 *  scope's pins after the change. */
export function setPin(stateDir: string, scopeKey: string, entityId: string, pinned: boolean, now: () => number = Date.now): StatePin[] {
  checkScopeKey(scopeKey);
  if (typeof entityId !== 'string' || !entityId) throw new StatePinError('invalid', 'entityId is required');
  if (typeof pinned !== 'boolean') throw new StatePinError('invalid', 'pinned must be true or false');
  const db = gatewayDb(stateDir);
  if (!pinned) {
    db.prepare('DELETE FROM state_pins WHERE scope_key=? AND entity_id=?').run(scopeKey, entityId);
    return listPins(stateDir, scopeKey);
  }
  if (!stateStore(stateDir).get(entityId)) throw new StatePinError('not_found', `No state record ${entityId}`);
  if (db.prepare('SELECT 1 FROM state_pins WHERE scope_key=? AND entity_id=?').get(scopeKey, entityId)) return listPins(stateDir, scopeKey);
  const stats = db.prepare('SELECT COUNT(*) AS n, MAX(position) AS maxPos FROM state_pins WHERE scope_key=?').get(scopeKey) as Row;
  if (Number(stats.n) >= STATE_PIN_LIMIT)
    throw new StatePinError('pin_limit', `${scopeKey} already pins ${STATE_PIN_LIMIT} records, the limit. Unpin one first.`);
  const position = stats.maxPos == null ? 0 : Number(stats.maxPos) + 1;
  db.prepare('INSERT INTO state_pins(scope_key, entity_id, position, created_at) VALUES(?,?,?,?)').run(scopeKey, entityId, position, new Date(now()).toISOString());
  return listPins(stateDir, scopeKey);
}

// ---- the block --------------------------------------------------------------

export const PINNED_STATE_HEADER = '[Pinned state] Live records from the x056 state store. Use state_get for evidence and history; record changes with state_set.';

/** "2 h", "5 min", "30 s", "3 d". */
export function humanAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

function valueText(v: unknown, max: number): string {
  const t = v === null || v === undefined ? 'none' : String(v).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

type FieldLike = { value: unknown; basis: string; at: string; staleAfter?: string };
function fieldTags(f: FieldLike, now: number): string {
  const age = humanAge(now - Date.parse(f.at));
  const stale = !!f.staleAfter && Date.parse(f.staleAfter) < now;
  return `${f.basis}, ${age} ago${stale ? ', STALE' : ''}`;
}

function entityBlock(e: StateEntityView, now: number): string {
  const lines = [`${e.id} · ${e.title} · rev ${e.revision}`];
  for (const [name, f] of Object.entries(e.fields)) lines.push(`  ${name} = ${valueText(f.value, 160)} (${fieldTags(f, now)})`);
  return lines.join('\n');
}

/** The "[Pinned state]" block for a turn: space pins first, then project
 *  pins, deduped, at most STATE_PIN_LIMIT entities, the whole block at most
 *  STATE_CONTEXT_CHAR_CAP characters (whole entities dropped from the end,
 *  counted on a last "(N more pinned: state_list)" line). Retired or missing
 *  records are skipped. Empty string when nothing is pinned. */
export function pinnedContext(stateDir: string, scopeKeys: string[], now: number = Date.now()): string {
  const keys = [...scopeKeys.filter((k) => k.startsWith('space:')), ...scopeKeys.filter((k) => !k.startsWith('space:'))].filter(isPinScopeKey);
  const ids: string[] = [];
  for (const k of [...new Set(keys)]) for (const p of listPins(stateDir, k)) if (!ids.includes(p.entityId)) ids.push(p.entityId);
  if (!ids.length) return '';
  const store = stateStore(stateDir);
  const entities: StateEntityView[] = [];
  for (const id of ids) {
    const e = store.get(id);
    if (e && e.status !== 'retired') entities.push(e);
  }
  if (!entities.length) return '';
  const blocks = entities.map((e) => entityBlock(e, now));
  let shown = Math.min(blocks.length, STATE_PIN_LIMIT);
  const render = (n: number) => {
    const more = blocks.length - n;
    return [PINNED_STATE_HEADER, ...blocks.slice(0, n), ...(more > 0 ? [`(${more} more pinned: state_list)`] : [])].join('\n');
  };
  let text = render(shown);
  while (shown > 0 && text.length > STATE_CONTEXT_CHAR_CAP) text = render(--shown);
  if (text.length > STATE_CONTEXT_CHAR_CAP) return '';
  return text;
}

// ---- [[state:<id>]] in memory notes ------------------------------------------

const REF_RE = /\[\[state:([a-z]+:[a-z0-9][a-z0-9._-]{0,79})\]\]/g;

/** Expand every `[[state:<type>:<slug>]]` to the record's current value, up to
 *  4 fields and ~300 characters. Used on INJECTED text only. */
export function expandStateRefs(stateDir: string, text: string, now: number = Date.now()): string {
  if (!text || !text.includes('[[state:')) return text;
  const store = stateStore(stateDir);
  const cache = new Map<string, string>();
  return text.replace(REF_RE, (_m, id: string) => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    let out: string;
    try {
      const e = store.get(id);
      if (!e) out = `[state ${id}: not found]`;
      else {
        const parts = Object.entries(e.fields).slice(0, 4).map(([n, f]) => `${n}=${valueText(f.value, 80)} (${fieldTags(f, now)})`);
        let body = parts.join('; ') || 'no fields';
        if (e.status === 'retired') body = 'retired; ' + body;
        const head = `[state ${id}: `;
        if (head.length + body.length + 1 > 300) body = body.slice(0, 300 - head.length - 2) + '…';
        out = head + body + ']';
      }
    } catch {
      out = `[state ${id}: unavailable]`;
    }
    cache.set(id, out);
    return out;
  });
}
