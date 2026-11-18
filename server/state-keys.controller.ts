// Producer keys (docs/state-store-design.md, 6c): operator routes to mint, list
// and revoke keys, and the one route a key authenticates, POST /api/state/produce.
import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, NotFoundException, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { join } from 'node:path';
import { STATE_DIR } from './api.controller.js';
import { Public } from './auth.guard.js';
import { trustedMcpVia } from './mcp-via.js';
import { STATE_SCHEMAS, StateError, stateStore } from './state-store.js';
import { StateKeyError, createKey, keyCovers, keyForSecret, listKeys, revokeKey, touchKey } from './state-keys.js';
import { STATE_TYPES, type StateEvidence, type StateField, type StateType } from './state-types.js';
import { EventLog } from '../src/eventlog.js';

export const STATE_KEY_HEADER = 'x-x056-state-key';
export const PRODUCE_MAX_BYTES = 64 * 1024;
export const PRODUCE_RATE_PER_MIN = 60;

/** Sliding one-minute window per key, in memory (a restart forgets it). */
export class KeyRateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly limit = PRODUCE_RATE_PER_MIN, private readonly windowMs = 60_000, private readonly now: () => number = Date.now) {}
  /** Records one attempt; false when the key is over its limit. */
  take(keyId: string): boolean {
    const t = this.now();
    const list = (this.hits.get(keyId) ?? []).filter((x) => t - x < this.windowMs);
    if (list.length >= this.limit) { this.hits.set(keyId, list); return false; }
    list.push(t);
    this.hits.set(keyId, list);
    return true;
  }
}
const limiter = new KeyRateLimiter();

type ProduceBody = { id?: unknown; title?: unknown; fields?: unknown };

@Controller('api/state')
export class StateKeysController {
  constructor(@Inject(STATE_DIR) private state: string) {}

  /** Only the operator (panel, or a REST client holding the gateway token)
   *  mints keys: an agent identity, or the /mcp loopback, is refused. */
  private operatorOnly(req: Request | undefined, body?: unknown): void {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const q = (req?.query ?? {}) as Record<string, unknown>;
    const agentKeys = ['callerProjectId', 'callerSessionId', 'from', 'self', 'delegate'];
    if (agentKeys.some((k) => b[k] != null || q[k] != null) || req?.headers['x-x056-caller'] != null)
      throw new ForbiddenException({ error: 'agent_caller', message: 'An agent cannot manage producer keys; the owner creates them in Settings' });
    if (req && trustedMcpVia(req))
      throw new ForbiddenException({ error: 'agent_caller', message: 'Producer keys cannot be managed over /mcp; the owner creates them in Settings' });
  }
  private keyFail(e: unknown): never {
    if (e instanceof HttpException) throw e;
    if (e instanceof StateKeyError) {
      if (e.code === 'not_found') throw new NotFoundException({ error: 'not_found', message: e.message });
      throw new BadRequestException({ error: e.code, message: e.message });
    }
    throw e;
  }

  @Get('keys') keys(@Req() req?: Request) {
    this.operatorOnly(req);
    return { keys: listKeys(this.state) };
  }

  @Post('keys') @HttpCode(200) create(@Body() body: { name?: unknown; prefixes?: unknown }, @Req() req?: Request) {
    this.operatorOnly(req, body);
    try {
      // The secret is in this response only; the store keeps its sha256.
      return createKey(this.state, { name: body?.name, prefixes: body?.prefixes });
    } catch (e) { return this.keyFail(e); }
  }

  @Post('keys/revoke') @HttpCode(200) revoke(@Body() body: { id?: unknown }, @Req() req?: Request) {
    this.operatorOnly(req, body);
    try {
      return { key: revokeKey(this.state, body?.id) };
    } catch (e) { return this.keyFail(e); }
  }

  /** Authenticated ONLY by X-X056-State-Key: @Public() skips the gateway's
   *  AuthGuard, so the gateway token, a passkey or OAuth do nothing here. */
  @Public()
  @Post('produce') @HttpCode(200) produce(@Body() body: ProduceBody, @Req() req: Request) {
    const presented = req.headers[STATE_KEY_HEADER];
    const key = typeof presented === 'string' ? keyForSecret(this.state, presented) : null;
    if (!key) throw new HttpException({ error: 'invalid_key', message: 'A valid X-X056-State-Key header is required' }, 401);
    const declared = Number(req.headers['content-length']);
    if ((Number.isFinite(declared) && declared > PRODUCE_MAX_BYTES) || JSON.stringify(body ?? {}).length > PRODUCE_MAX_BYTES)
      throw new HttpException({ error: 'too_large', message: `body is larger than ${PRODUCE_MAX_BYTES / 1024} KB` }, 413);
    if (!limiter.take(key.id))
      throw new HttpException({ error: 'rate_limited', message: `at most ${PRODUCE_RATE_PER_MIN} writes per minute per key` }, 429);

    const id = body?.id;
    if (typeof id !== 'string' || !id) throw new BadRequestException({ error: 'invalid', message: 'id is required' });
    const type = id.split(':')[0] as StateType;
    if (!STATE_TYPES.includes(type)) throw new BadRequestException({ error: 'invalid', message: 'id must look like <type>:<slug>' });
    if (!keyCovers(key, id)) throw new ForbiddenException({ error: 'outside_prefix', message: `key ${key.name} may write only ids starting with ${key.prefixes.join(', ')}` });
    if (typeof body.title !== 'string') throw new BadRequestException({ error: 'invalid', message: 'title is required' });
    const raw = body.fields;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length)
      throw new BadRequestException({ error: 'invalid', message: 'fields must be an object of {value, evidence[], staleAfterMs?}' });

    const store = stateStore(this.state);
    const current = store.get(id);
    const schema = STATE_SCHEMAS[type];
    const fields: Record<string, { value: StateField['value']; evidence: StateEvidence[]; staleAfterMs?: number }> = {};
    for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BadRequestException({ error: 'invalid', message: `field ${name} must be an object {value, evidence[]}`, field: name });
      const f = v as { value?: unknown; evidence?: unknown; staleAfterMs?: unknown };
      if (!Array.isArray(f.evidence) || f.evidence.length < 1)
        throw new HttpException({ error: 'evidence_required', message: `field ${name} needs at least one evidence entry`, field: name }, 400);
      const fs = schema.fields[name];
      // A key writes observed only: a field its type allows only as declared
      // (every decision field) is not the key's to set.
      if (fs && !fs.bases.includes('observed'))
        throw new BadRequestException({ error: 'basis_not_allowed', message: `${type}.${name} accepts only ${fs.bases.join('/')}, a producer key writes observed`, field: name });
      // The owner's word stands: an observation does not replace it (store rule 3).
      if (current?.fields[name]?.basis === 'declared')
        throw new HttpException({ error: 'weaker_basis', message: `${name} was declared by the owner; a producer key cannot replace it`, field: name, current }, 409);
      // Client flags about trust are the gateway's to set, never the caller's.
      const evidence = (f.evidence as unknown[]).map((e) => {
        if (!e || typeof e !== 'object' || Array.isArray(e)) return e;
        const { verified: _v, transcriptChecked: _t, ...rest } = e as Record<string, unknown>;
        return rest;
      }) as StateEvidence[];
      fields[name] = { value: f.value as StateField['value'], evidence, ...(f.staleAfterMs !== undefined ? { staleAfterMs: f.staleAfterMs as number } : {}) };
    }

    let entity;
    try {
      entity = store.produce(id, { type, title: body.title }, fields, `key:${key.name}`, { verified: false });
    } catch (e) {
      if (e instanceof StateError)
        throw new HttpException({ error: e.code, message: e.message, ...(e.field ? { field: e.field } : {}) }, e.status);
      throw new BadRequestException({ error: 'invalid', message: (e as Error).message });
    }
    try { touchKey(this.state, key.id); } catch { /* bookkeeping only */ }
    try {
      new EventLog(join(this.state, 'events.jsonl')).append({ type: 'state_producer_write', key: key.id, name: key.name, entity: id, revision: entity ? entity.revision : null });
    } catch { /* logging only */ }
    return { entity: entity ?? store.get(id), changed: !!entity };
  }
}
