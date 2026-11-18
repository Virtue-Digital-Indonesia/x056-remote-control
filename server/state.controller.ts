import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, Optional, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { join } from 'node:path';
import { SessionManager } from './manager.js';
import { STATE_DIR } from './api.controller.js';
import { StateError, stateStore } from './state-store.js';
import { StatePinError, listPins, pinsForEntity, setPin } from './state-pins.js';
import { STATE_PIN_LIMIT, type StateEntityView, type StateListRow } from './state-types.js';
import { ConversationJournal } from './conversation-journal.js';
import { trustedMcpVia, type X056Auth } from './mcp-via.js';
import { OAUTH_STORE } from './oauth.controller.js';
import type { OAuthStore } from './oauth.js';
import { EventLog } from '../src/eventlog.js';
import { convSubject, delegateSubject, verifyCallerSig } from './caller-sig.js';
import { transcriptMcpChecker, type McpEvidenceChecker } from './state-evidence.js';
import type { StateEvidence, StateFieldInput, StateScope, StateSettings, StateStatus, StateType, StateWriter } from './state-types.js';

/** State dirs whose store this process already forwards events from: a second
 *  controller (tests, hot reload) must not double every event. */
const SUBSCRIBED = new Set<string>();

type SetBody = {
  id?: unknown; expectedRevision?: unknown; title?: unknown; scope?: unknown; status?: unknown; fields?: unknown; reason?: unknown;
  callerProjectId?: unknown; callerSessionId?: unknown; delegate?: unknown; from?: unknown; self?: unknown;
};

@Controller('api/state')
export class StateController {
  constructor(
    @Inject(SessionManager) private manager: SessionManager,
    @Inject(STATE_DIR) private state: string,
    @Optional() @Inject(OAUTH_STORE) private oauth?: Pick<OAuthStore, 'getClient'>,
  ) {
    this.subscribe();
  }
  private store() {
    return stateStore(this.state);
  }
  /** Phase 3: does the conversation's own transcript hold this MCP call (last
   *  30 min)? Replaceable in tests. */
  mcpEvidence: McpEvidenceChecker = (pid, sid, server, tool) => transcriptMcpChecker(this.manager)(pid, sid, server, tool);
  private subscribe(): void {
    if (SUBSCRIBED.has(this.state)) return;
    SUBSCRIBED.add(this.state);
    this.store().onChange(({ entity, revision, conflicts }) => {
      try {
        // Live-only: subscribers, never the journal or a push.
        this.manager.broadcastTransient('state_changed', { id: entity.id, revision: revision.revision, type: entity.type, actor: revision.actor });
      } catch { /* events are best effort */ }
      for (const c of conflicts) {
        try {
          this.manager.broadcast('state_conflict', { id: entity.id, field: c.field, previous: { value: c.previous.value, by: c.previous.by }, next: { value: c.next.value, by: c.next.by }, revision: revision.revision, at: revision.at });
        } catch { /* a notice must never fail a write */ }
      }
    });
  }
  private fail(e: unknown): never {
    if (e instanceof HttpException) throw e;
    if (e instanceof StateError) {
      throw new HttpException({ error: e.code, message: e.message, ...(e.field ? { field: e.field } : {}), ...(e.current !== undefined ? { current: e.current } : {}) }, e.status);
    }
    throw new BadRequestException((e as Error).message);
  }
  private call<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      return this.fail(e);
    }
  }

  @Get('get') get(@Query('id') id?: string) {
    return this.call(() => {
      if (!id) throw new BadRequestException({ error: 'invalid', message: 'id is required' });
      const entity = this.store().get(id);
      if (!entity) throw new HttpException({ error: 'not_found', message: `No state record ${id}` }, 404);
      return { entity };
    });
  }
  @Get('list') list(@Query() q: { type?: string; scope?: string; query?: string; status?: string; limit?: string }) {
    return this.call(() => {
      const limit = q.limit === undefined || q.limit === '' ? undefined : Number(q.limit);
      return { rows: this.store().list({ type: q.type as StateType | undefined, scope: q.scope as StateScope | undefined, query: q.query, status: q.status as StateStatus | 'all' | undefined, limit: Number.isFinite(limit) ? limit : undefined }) };
    });
  }
  @Get('history') history(@Query('id') id?: string, @Query('limit') limit?: string) {
    return this.call(() => {
      if (!id) throw new BadRequestException({ error: 'invalid', message: 'id is required' });
      const n = limit === undefined || limit === '' ? undefined : Number(limit);
      return { revisions: this.store().history(id, Number.isFinite(n) ? n : undefined) };
    });
  }
  @Get('settings') settings() {
    return this.call(() => this.store().settings());
  }
  @Post('settings') @HttpCode(200) updateSettings(@Body() body: Partial<StateSettings>) {
    return this.call(() => {
      if (typeof body?.allowExternalStateWrites !== 'boolean') throw new BadRequestException({ error: 'invalid', message: 'allowExternalStateWrites must be true or false' });
      return this.store().updateSettings({ allowExternalStateWrites: body.allowExternalStateWrites });
    });
  }

  // ---- pins (phase 2): the "[Pinned state]" block of a project or space ----
  @Get('pins') pins(@Query('scope') scope?: string, @Query('entityId') entityId?: string) {
    return this.pinCall(() => {
      if (entityId && !scope) return { pins: pinsForEntity(this.state, entityId) };
      if (!scope) throw new BadRequestException({ error: 'invalid', message: 'scope or entityId is required' });
      return this.pinView(scope);
    });
  }
  @Post('pins') @HttpCode(200) pin(@Body() body: { scope?: unknown; entityId?: unknown; pinned?: unknown; callerProjectId?: unknown; callerSessionId?: unknown; delegate?: unknown; from?: unknown }, @Req() req?: Request) {
    return this.pinCall(() => {
      if (!body || typeof body !== 'object') throw new BadRequestException({ error: 'invalid', message: 'A JSON body is required' });
      if (typeof body.scope !== 'string' || typeof body.entityId !== 'string' || typeof body.pinned !== 'boolean')
        throw new BadRequestException({ error: 'invalid', message: 'scope, entityId and pinned (true or false) are required' });
      const allowed = this.agentPinScopes(body, req);
      if (allowed && !allowed.includes(body.scope))
        throw new ForbiddenException({ error: 'scope_not_allowed', message: `An agent may pin only into its own project or space: ${allowed.join(' or ')}` });
      setPin(this.state, body.scope, body.entityId, body.pinned);
      return this.pinView(body.scope);
    });
  }
  /** null = operator (any scope). An agent or delegate: its project, plus its space when it has one. */
  private agentPinScopes(body: { callerProjectId?: unknown; callerSessionId?: unknown; delegate?: unknown; from?: unknown }, req?: Request): string[] | null {
    let pid = '', sid = '';
    if (body.delegate != null) {
      const of = typeof (body.delegate as { of?: unknown })?.of === 'string' ? String((body.delegate as { of: string }).of) : '';
      const slash = of.indexOf('/');
      pid = slash > 0 ? of.slice(0, slash) : '';
      sid = slash > 0 ? of.slice(slash + 1) : typeof body.from === 'string' ? body.from : '';
    } else if (body.callerProjectId !== undefined || body.callerSessionId !== undefined) {
      pid = typeof body.callerProjectId === 'string' ? body.callerProjectId : '';
      sid = typeof body.callerSessionId === 'string' ? body.callerSessionId : '';
    } else return null;
    if (!pid || !sid) throw new BadRequestException({ error: 'invalid', message: 'Both caller project and conversation are required' });
    this.validateConversation(pid, sid);
    // A pin changes every later turn's context, so a conversation must prove who it is (delegates pin
    // for their orchestrator and are checked by its scope alone).
    if (body.delegate == null && !this.signed(req, `${pid}/${sid}`, convSubject(pid, sid)))
      throw new ForbiddenException({ error: 'unsigned_caller', message: 'Pinning needs the conversation\'s signed identity (X-X056-Caller-Sig)' });
    const scopes = [`project:${pid}`];
    try {
      const spaceId = (this.manager as Partial<SessionManager>).projectContext?.().resolve(pid, sid).spaceId;
      if (spaceId) scopes.push(`space:${spaceId}`);
    } catch { /* no space: project only */ }
    return scopes;
  }
  private pinView(scopeKey: string) {
    const store = this.store();
    return { scopeKey, pins: listPins(this.state, scopeKey).map((p) => ({ ...p, entity: pinRow(store.get(p.entityId)) })), limit: STATE_PIN_LIMIT };
  }
  private pinCall<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof StatePinError) throw new HttpException({ error: e.code, message: e.message }, e.status);
      return this.fail(e);
    }
  }

  @Post('set') @HttpCode(200) set(@Body() body: SetBody, @Req() req?: Request) {
    return this.call(() => {
      if (!body || typeof body !== 'object') throw new BadRequestException({ error: 'invalid', message: 'A JSON body is required' });
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason || reason.length > 200) throw new BadRequestException({ error: 'invalid', message: 'Provide a reason of 1-200 characters' });
      if (typeof body.id !== 'string' || !body.id) throw new BadRequestException({ error: 'invalid', message: 'id is required' });
      if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 0) throw new BadRequestException({ error: 'invalid', message: 'expectedRevision must be a non-negative integer' });
      if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) throw new BadRequestException({ error: 'invalid', message: 'fields must be an object' });
      const writer = this.writerFor(req, body, reason);
      // Message and transcript checks only for an identity the gateway signed.
      const signedAgent = writer.kind === 'agent' && !writer.unsigned;
      const fields = this.sanitizeFields(body.fields as Record<string, StateFieldInput>, signedAgent ? writer : null);
      const result = this.store().set({
        id: body.id, expectedRevision: body.expectedRevision as number,
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
        ...(typeof body.status === 'string' ? { status: body.status as StateStatus } : {}),
        fields, reason,
      }, writer);
      if (writer.kind === 'external') this.logExternal(result.entity.id, result.entity.revision, writer.actor, Object.keys(fields));
      return result;
    });
  }

  // ---- who is writing ----
  private writerFor(req: Request | undefined, body: SetBody, reason: string): StateWriter {
    const via = req ? trustedMcpVia(req) : undefined;
    if (via) {
      // The HTTP /mcp endpoint: the operator's external client. An agent marker
      // here would be an agent borrowing operator rights.
      if (['from', 'self', 'delegate'].some((k) => (body as Record<string, unknown>)[k] != null) || req!.headers['x-x056-caller'] != null)
        throw new ForbiddenException({ error: 'agent_caller', message: 'An agent cannot write state as the operator; a conversation uses its own state_set identity' });
      if (!this.store().settings().allowExternalStateWrites)
        throw new ForbiddenException({ error: 'external_state_writes_off', message: 'External state writes are off. The owner can turn on allowExternalStateWrites in the state settings.' });
      return { kind: 'external', actor: this.externalActor(via, reason), via: via.kind === 'oauth' ? `oauth:${via.clientId}` : via.kind === 'token' ? 'token' : 'mcp' };
    }
    if (body.delegate != null) {
      const d = body.delegate as { of?: unknown; id?: unknown };
      const of = typeof d?.of === 'string' ? d.of : '';
      const slash = of.indexOf('/');
      const pid = slash > 0 ? of.slice(0, slash) : '';
      const sid = slash > 0 ? of.slice(slash + 1) : typeof body.from === 'string' ? body.from : '';
      const id = typeof d?.id === 'string' ? d.id : '';
      if (!pid || !sid || !id) throw new BadRequestException({ error: 'invalid', message: 'A delegate caller needs its orchestrator (of: <projectId>/<sessionId>) and its id' });
      this.validateConversation(pid, sid);
      // An unsigned delegate keeps the delegate rules (inferred only, its
      // orchestrator's entities only) and is marked in the actor.
      const signed = this.signed(req, `delegate:${id}@${pid}/${sid}`, delegateSubject(id, pid, sid));
      return { kind: 'delegate', actor: `delegate${signed ? '' : ' (unsigned)'} · set · ${id} of ${pid}/${sid} · ${reason}`.slice(0, 300), via: 'bridge', projectId: pid, sessionId: sid, ...(signed ? {} : { unsigned: true }) };
    }
    if (body.callerProjectId !== undefined || body.callerSessionId !== undefined) {
      const pid = body.callerProjectId, sid = body.callerSessionId;
      if (typeof pid !== 'string' || !pid || typeof sid !== 'string' || !sid) throw new BadRequestException({ error: 'invalid', message: 'Both caller project and conversation are required' });
      this.validateConversation(pid, sid);
      let provider = '';
      try { provider = this.manager.historyContext(pid, sid).adapter.id; } catch { /* actor without it */ }
      const at = provider ? ` · ${provider}` : '';
      if (!this.signed(req, `${pid}/${sid}`, convSubject(pid, sid)))
        return { kind: 'agent', actor: `agent (unsigned) · set${at} · ${pid}/${sid} · ${reason}`.slice(0, 300), via: 'bridge', projectId: pid, sessionId: sid, unsigned: true };
      return { kind: 'agent', actor: `agent · set${at} · ${pid}/${sid} · ${reason}`.slice(0, 300), via: 'bridge', projectId: pid, sessionId: sid };
    }
    return { kind: 'operator', actor: `operator · set · panel · ${reason}`.slice(0, 300), via: 'panel' };
  }
  /** Signed caller identity (phase 2): X-X056-Caller must name exactly the
   *  identity the body claims, and X-X056-Caller-Sig must be the gateway's
   *  HMAC of its subject (server/caller-sig.ts). */
  private signed(req: Request | undefined, caller: string, subject: string): boolean {
    const h = req?.headers ?? {};
    const one = (v: unknown) => (Array.isArray(v) ? (v.length === 1 ? v[0] : undefined) : v);
    if (one(h['x-x056-caller']) !== caller) return false;
    return verifyCallerSig(this.state, subject, one(h['x-x056-caller-sig']));
  }
  private validateConversation(pid: string, sid: string): void {
    if (!this.manager.listProjects().projects.some((p) => p.id === pid)) throw new BadRequestException({ error: 'invalid', message: 'Project not found' });
    if (!this.manager.listConversations(pid).some((c) => c.sessionId === sid)) throw new BadRequestException({ error: 'invalid', message: 'Conversation not found' });
  }
  private externalActor(via: X056Auth, reason: string): string {
    let who: string = via.kind;
    if (via.kind === 'oauth') {
      const name = this.oauth?.getClient(via.clientId)?.client_name;
      who = (typeof name === 'string' ? name : '').replace(/[\u0000-\u001f\u007f·]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || via.clientId;
    }
    return `mcp (operator) · set · ${who} · ${reason}`.slice(0, 300);
  }
  private logExternal(id: string, revision: number, actor: string, fields: string[]): void {
    try {
      new EventLog(join(this.state, 'events.jsonl')).append({ type: 'state_external_write', id, revision, actor, fields, at: new Date().toISOString() });
    } catch { /* logging only */ }
  }

  // ---- evidence ----
  /** `verified` and `transcriptChecked` are the gateway's word: strip every
   *  client-supplied value. For a SIGNED agent (`agent` set): `verified` on a
   *  message the journal shows a human sent, and every `mcp` item on an
   *  observed field must match a call in its own transcript (last 30 min) or
   *  the write is refused (evidence_not_found); a match is `transcriptChecked`. */
  private sanitizeFields(fields: Record<string, StateFieldInput>, agent: StateWriter | null): Record<string, StateFieldInput> {
    const checkMessages = !!agent;
    const out: Record<string, StateFieldInput> = {};
    for (const [name, f] of Object.entries(fields)) {
      if (!f || typeof f !== 'object') { out[name] = f; continue; }
      if (!Array.isArray(f.evidence)) { out[name] = f; continue; }
      out[name] = {
        ...f,
        evidence: f.evidence.map((raw) => {
          if (!raw || typeof raw !== 'object') return raw;
          const ev: StateEvidence = { ...raw };
          delete ev.verified;
          delete ev.transcriptChecked;
          if (agent && ev.kind === 'mcp' && f.basis === 'observed') {
            const server = typeof ev.server === 'string' ? ev.server.trim() : '', tool = typeof ev.tool === 'string' ? ev.tool.trim() : '';
            if (!server || !tool || !this.mcpEvidence(agent.projectId!, agent.sessionId!, server, tool))
              throw new StateError('evidence_not_found', `no ${server || '?'}/${tool || '?'} MCP call in this conversation's transcript in the last 30 minutes; make the call, then record what it returned`, name);
            ev.transcriptChecked = true;
          }
          if (checkMessages && ev.kind === 'message') {
            const id = this.humanMessage(ev.projectId, ev.sessionId, ev.messageId, ev.quote);
            if (id) { ev.messageId = id; ev.verified = true; }
          }
          return ev;
        }),
      };
    }
    return out;
  }
  /** The id of the owner's message this evidence points at, or null. A
   *  journal `user` row with no sender marker is the owner's own message;
   *  every agent send (conversation, mcp, delegate, automation, advisor,
   *  recap, bot_*, ...) is journalled with its `sender`, so a marker
   *  disqualifies it. Found by messageId, else by a quote (>= 8 chars,
   *  whitespace- and case-insensitive) in the newest such row. */
  private humanMessage(pid?: string, sid?: string, messageId?: string, quote?: string): string | null {
    if (!pid || !sid || (!messageId && !quote)) return null;
    try {
      if (!this.manager.listConversations(pid).some((c) => c.sessionId === sid)) return null;
      const rows = new ConversationJournal(this.state).turnSource(pid, sid).rows;
      const human = (r: (typeof rows)[number]) => {
        if (r.role !== 'user') return false;
        const kind = (r.sender as { kind?: string } | undefined)?.kind;
        return !r.sender || kind === undefined || kind === '' || kind === 'human' || kind === 'none';
      };
      if (messageId) {
        const row = rows.find((r) => r.role === 'user' && (r.messageId === messageId || r.sender?.messageId === messageId));
        if (!row || !human(row)) return null;
        if (quote && !norm(row.text).includes(norm(quote))) return null;
        return messageId;
      }
      const q = norm(quote!);
      if (q.length < 8) return null;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (human(r) && r.messageId && norm(r.text).includes(q)) return r.messageId;
      }
      return null;
    } catch {
      return null;
    }
  }
}

const norm = (t: string) => String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** A pinned entity as a list row (the shape `state_list` returns). */
function pinRow(e: StateEntityView | null): StateListRow | null {
  if (!e) return null;
  const key: StateListRow['key'] = {};
  for (const [name, f] of Object.entries(e.fields)) {
    if (Object.keys(key).length >= 6) break;
    key[name] = f.stale ? { value: f.value, basis: f.basis, stale: true } : { value: f.value, basis: f.basis };
  }
  return { id: e.id, type: e.type, title: e.title, scope: e.scope, status: e.status, revision: e.revision, updatedAt: e.updatedAt, key, staleFields: e.staleFields };
}
