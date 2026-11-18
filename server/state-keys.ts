// Producer keys for the shared state store (docs/state-store-design.md, 6c).
// A key lets ONE outside system write `observed` facts with evidence on the
// entity ids its prefixes cover, through POST /api/state/produce. The secret
// is shown once at creation and stored only as a sha256 hex digest. Generic on
// purpose (decision 4): no key is created for anyone here.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { gatewayDb } from './gateway-db.js';
import { DEFAULT_RELEASE_ID } from './state-producer.js';
import type { StateProducerKey } from './state-types.js';

export const KEY_SECRET_PREFIX = 'x056sk_';
export const MAX_KEY_PREFIXES = 10;
/** Shortest slug part a prefix may have: `service:ab` would cover far too much. */
export const MIN_PREFIX_SLUG = 3;
const PREFIX_RE = /^(release|service|ownership|decision|account):[a-z0-9._-]*$/;

export class StateKeyError extends Error {
  constructor(public readonly code: 'invalid' | 'not_found' | 'name_taken', message: string) {
    super(message);
    this.name = 'StateKeyError';
  }
}

type Row = Record<string, unknown>;

const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

function toKey(r: Row): StateProducerKey {
  let prefixes: string[] = [];
  try { const p = JSON.parse(String(r.prefixes)); if (Array.isArray(p)) prefixes = p.map(String); } catch { /* unreadable: no scope */ }
  return {
    id: String(r.id),
    name: String(r.name),
    prefixes,
    createdAt: String(r.created_at),
    revokedAt: r.revoked_at == null ? null : String(r.revoked_at),
    lastUsedAt: r.last_used_at == null ? null : String(r.last_used_at),
  };
}

/** The gateway's own release id; a key may never cover it. */
export function gatewayReleaseId(env: NodeJS.ProcessEnv = process.env): string {
  return env.X056_STATE_RELEASE_ID || DEFAULT_RELEASE_ID;
}

/** Ids no key may write, whatever its prefixes: the gateway's own release and
 *  every account (the account producer owns those). */
export function reservedForGateway(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return id.startsWith('account:') || id === gatewayReleaseId(env);
}

export function validatePrefixes(raw: unknown, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_KEY_PREFIXES)
    throw new StateKeyError('invalid', `prefixes must be a list of 1-${MAX_KEY_PREFIXES} entity id prefixes`);
  const release = gatewayReleaseId(env);
  const out: string[] = [];
  for (const p of raw) {
    if (typeof p !== 'string' || !PREFIX_RE.test(p))
      throw new StateKeyError('invalid', `prefix ${JSON.stringify(p)} must look like <type>:<slug start> (release|service|ownership|decision|account; [a-z0-9._-])`);
    const slug = p.slice(p.indexOf(':') + 1);
    if (slug.length < MIN_PREFIX_SLUG) throw new StateKeyError('invalid', `prefix ${p} is too broad: give at least ${MIN_PREFIX_SLUG} characters after the colon`);
    if (p.startsWith('decision:')) throw new StateKeyError('invalid', `prefix ${p} is refused: decisions are declared by the owner, and a key writes only observed values`);
    if (p.startsWith('account:')) throw new StateKeyError('invalid', `prefix ${p} is refused: account entities are written only by the gateway's account producer`);
    if (release.startsWith(p)) throw new StateKeyError('invalid', `prefix ${p} would cover the gateway's own ${release}`);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function validateName(raw: unknown): string {
  if (typeof raw !== 'string') throw new StateKeyError('invalid', 'name must be 1-60 characters on one line');
  const name = raw.trim();
  if (name.length < 1 || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name))
    throw new StateKeyError('invalid', 'name must be 1-60 characters on one line');
  return name;
}

export function createKey(stateDir: string, input: { name: unknown; prefixes: unknown }, env: NodeJS.ProcessEnv = process.env): { key: StateProducerKey; secret: string } {
  const name = validateName(input?.name);
  const prefixes = validatePrefixes(input?.prefixes, env);
  const db = gatewayDb(stateDir);
  // The name is the actor on every write (`key:<name>`): two live keys with one
  // name could not be told apart in the history.
  if (db.prepare('SELECT 1 FROM state_producer_keys WHERE name=? AND revoked_at IS NULL').get(name))
    throw new StateKeyError('name_taken', `a live key named ${name} already exists`);
  const secret = KEY_SECRET_PREFIX + randomBytes(32).toString('base64url');
  let id = '';
  for (let i = 0; i < 5; i++) {
    id = 'spk_' + randomBytes(4).toString('hex');
    if (!db.prepare('SELECT 1 FROM state_producer_keys WHERE id=?').get(id)) break;
  }
  const createdAt = new Date().toISOString();
  db.prepare('INSERT INTO state_producer_keys(id,name,prefixes,key_hash,created_at,revoked_at,last_used_at) VALUES(?,?,?,?,?,NULL,NULL)')
    .run(id, name, JSON.stringify(prefixes), sha256Hex(secret), createdAt);
  return { key: { id, name, prefixes, createdAt, revokedAt: null, lastUsedAt: null }, secret };
}

export function listKeys(stateDir: string): StateProducerKey[] {
  const rows = gatewayDb(stateDir).prepare('SELECT id,name,prefixes,created_at,revoked_at,last_used_at FROM state_producer_keys ORDER BY created_at DESC, id ASC').all() as Row[];
  return rows.map(toKey);
}

export function revokeKey(stateDir: string, id: unknown): StateProducerKey {
  if (typeof id !== 'string' || !/^spk_[0-9a-f]{8}$/.test(id)) throw new StateKeyError('invalid', 'id must look like spk_<8 hex>');
  const db = gatewayDb(stateDir);
  db.prepare('UPDATE state_producer_keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(new Date().toISOString(), id);
  const r = db.prepare('SELECT id,name,prefixes,created_at,revoked_at,last_used_at FROM state_producer_keys WHERE id=?').get(id) as Row | undefined;
  if (!r) throw new StateKeyError('not_found', `no key ${id}`);
  return toKey(r);
}

/** The live key for a presented secret, or null (unknown, malformed, revoked). */
export function keyForSecret(stateDir: string, secret: unknown): StateProducerKey | null {
  if (typeof secret !== 'string' || !secret.startsWith(KEY_SECRET_PREFIX) || secret.length > 200) return null;
  const hash = sha256Hex(secret);
  const r = gatewayDb(stateDir).prepare('SELECT * FROM state_producer_keys WHERE key_hash=?').get(hash) as Row | undefined;
  if (!r) return null;
  const stored = Buffer.from(String(r.key_hash), 'hex');
  const given = Buffer.from(hash, 'hex');
  if (stored.length !== given.length || !timingSafeEqual(stored, given)) return null;
  if (r.revoked_at != null) return null;
  return toKey(r);
}

export function touchKey(stateDir: string, id: string): void {
  gatewayDb(stateDir).prepare('UPDATE state_producer_keys SET last_used_at=? WHERE id=?').run(new Date().toISOString(), id);
}

/** May this key write this entity id? */
export function keyCovers(key: StateProducerKey, id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return !reservedForGateway(id, env) && key.prefixes.some((p) => id.startsWith(p));
}
