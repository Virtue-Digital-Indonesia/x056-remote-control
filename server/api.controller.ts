import { gitRootProblem } from './worktree.js';
import { messageImages, uploadImage } from './message-images.js';
import { ConversationJournal } from './conversation-journal.js';
import { lookupMessageReply } from './message-reply.js';
import { hotCache } from './hot-cache.js';
import type { FileReference } from './file-store.js';
import { RoutingState, type ConversationRoute } from './routing-state.js';
import { SessionTimerReader } from './session-timers.js';
import { helpersOf, type HelperPatch, type Project } from './projects.js';
import { transcriptIndex } from '../src/adapters/subagents.js';
import { SseWriter, sseFrame } from './sse.js';
import { ArtifactStore } from './workspace-store.js';
import { accountHealth } from './routing-health.js';
import { displayState } from '../src/account-availability.js';
import { DeliveryStore, type DeliveryReceipt } from './workspace-store.js';
import { ConversationActivity } from './conversation-activity.js';
import { rolloutHeads } from '../src/adapters/codex.js';
import { usageAllReport } from './project-costs.js';
import { AccountAnalytics } from '../src/account-analytics.js';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Optional,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { AccountRegistry, ROUTING_STRATEGIES, type Account, type RoutingStrategy } from '../src/accounts.js';
import { TokenExpiredError, UsageRateLimitedError, UsageShapeError } from '../src/quota.js';
import { codexProcessLive, liveCodexUsage } from '../src/codex-live-usage.js';
import { CODEGRAPH, CodegraphClient } from './codegraph.js';
import { cleanMemorySource } from './memory-sources.js';
import { MEMORY_WRITER, MemoryWriter } from './memories.js';
import { PROVISIONER, AccountProvisioner } from './provision.js';
import { CRON, CronScheduler, type CronChoice } from './cron.js';
import { DESIGN_LOGIN, DesignLoginManager } from './design-login.js';
import { DESIGN_CONSENT, DesignConsentGranter } from './design-consent.js';
import { TEMPLATES, TemplateStore } from './templates.js';
import { TRANSCRIPT_STATS, TranscriptStatsReader, estimateCost } from './transcript-stats.js';
import { claudeSubagentStatus } from './agent-tree.js';
import type { ProviderAdapter, ProviderId } from '../src/provider.js';
import { getAdapter } from '../src/adapters/registry.js';
import { cachedBrief, listSubagents, parentTranscript, readSubagentPage, subagentFiles } from '../src/adapters/subagents.js';
import { listWorkflowAgents, listWorkflowRuns, liveWorkflowRuns, readWorkflowAgentPage } from '../src/adapters/workflows.js';
import { join } from 'node:path';
import { ATTENTION_ACTIONS, BusyError, QuestionAskRefused, QuestionStaleError, RelayCheckpointError, SessionManager, type AttentionAction, type QuestionAgent, type RelayReceipt, type TurnRunOptions } from './manager.js';
import { PluginManager } from './plugins.js';
import { readRawEntry, readRawPage } from './raw-transcript.js';
import { MCP_OAUTH } from './mcp-oauth.controller.js';
import type { McpOAuth } from './mcp-oauth.js';
import { McpServerManager, REDACTED_RE, redactSpec, restoreRedacted, type McpServerSpec } from './mcp-servers.js';
import type { HistoryEntry } from './history.js';
import { botHistory, botInitialTurn } from './bot-view.js';
import { OwnerViewStore, ownerInitialTurn, ownerRowView } from './owner-view.js';
import { withAskInstructions } from '../src/question.js';
import type { PushService, DeviceSettings } from './push.js';
import { Presence, type PresenceReport } from './presence.js';
import { ReadState } from './read-state.js';
import type { LiveActivities, TurnContent } from './live-activity.js';
import type { ApnsConfig, ApnsEnv, ApnsService } from './apns.js';
import type { WebAuthnService, SessionStore } from './webauthn.js';
import { Public, readCookie } from './auth.guard.js';
import type { RegistrationResponseJSON, AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { PushSubscription } from 'web-push';
import { cachedLoginExpiry, loginDaysLeft } from '../src/login-expiry.js';

const IMG_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
};

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50MB — Claude reads from disk, so be generous

/** Sanitize a user-supplied filename to a safe basename (no path separators,
 *  no traversal), preserving a reasonable extension. */
function safeBaseName(name: string | undefined, fallbackExt: string): string {
  const raw = (name ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  if (cleaned && cleaned !== '_') return cleaned;
  return `attachment.${fallbackExt}`;
}


/** Persist a data-URL attachment of ANY type under state/uploads, keeping its
 *  original filename (sanitized) so Claude — which can Read any file — sees a
 *  sensible name. Returns the absolute path, display name, and whether it's an
 *  image. Filenames are namespaced by a uuid dir so two "notes.txt" don't clash. */
function saveAttachment(stateDir: string, dataUrl: string, name?: string): { path: string; name: string; isImage: boolean } {
  const m = /^data:([^;]*);base64,(.+)$/s.exec(dataUrl);
  if (!m) throw new Error('attachment must be a base64 data URL');
  const mime = m[1] || 'application/octet-stream';
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_UPLOAD_BYTES) throw new Error('attachment exceeds 50MB');
  const isImage = mime.startsWith('image/');
  const fileName = safeBaseName(name, IMG_EXT[mime] ?? (isImage ? 'png' : 'bin'));
  const dir = join(stateDir, 'uploads', randomUUID());
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName);
  writeFileSync(path, buf);
  return { path, name: fileName, isImage };
}

interface Attachment { name?: string; data: string } // data = base64 data URL

interface SendBody {
  fileRefs?: FileReference[];
  account?: string;
  useReserve?: boolean;
  requestId?: string;
  notBefore?: number;
  afterSessionId?: string;
  paused?: boolean;
  prompt?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  speed?: string;
  image?: string; // legacy single-image field (kept for back-compat)
  images?: string[]; // legacy image-only attachments (data URLs)
  attachments?: Attachment[]; // any file type, with original name
  projectId?: string;
  sessionId?: string; // the conversation a queued follow-up is for
  interactive?: boolean;
  /** A NEW conversation in a git project asks for its own worktree (opt-in). */
  worktree?: boolean;
  /** The `at` of the question card this message answers (sent by the panel's card). */
  answersQuestionAt?: string;
}

/** The card a message answers, when the body names one (a string, else nothing). */
function answersQuestionAt(body: SendBody): { answersQuestionAt?: string } {
  return typeof body?.answersQuestionAt === 'string' && body.answersQuestionAt ? { answersQuestionAt: body.answersQuestionAt } : {};
}

/** True if the body carries at least one attachment (new or legacy). */
function hasAttachments(body: SendBody): boolean {
  return !!(body?.fileRefs?.length || body?.attachments?.length || body?.images?.length || body?.image);
}

// NB: this project runs under tsx (esbuild), which does not implement
// `emitDecoratorMetadata` — Nest's controller instantiation (driven by
// `controllers: [...]` in the module, a DI path separate from any
// `providers` override for the same token) can't infer constructor
// param types via reflection. Explicit @Inject tokens sidestep that:
// they rely only on `experimentalDecorators`, which esbuild does support.
export const STATE_DIR = Symbol('x056-state-dir');
export const PUSH_SERVICE = Symbol('x056-push-service');
export const PRESENCE = Symbol('x056-presence');
export const READ_STATE = Symbol('x056-read-state');
export const LIVE_ACTIVITIES = Symbol('x056-live-activities');
export const WEBAUTHN_SERVICE = Symbol('x056-webauthn-service');

/** The WebAuthn relying party for a request: its origin's host, if allowed. */
export function relyingParty(req: Request): { rpID: string; origin: string } {
  const hdrOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  const proto = (req.headers['x-forwarded-proto'] as string | undefined) ?? (req.secure ? 'https' : 'http');
  const host = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host ?? '';
  const origin = hdrOrigin || `${proto}://${host}`;
  let rpID: string;
  try { rpID = new URL(origin).hostname; } catch { throw new BadRequestException('bad origin'); }
  const allowed = (process.env.X056_RP_ID || 'x056.rc.val.id').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(rpID) && rpID !== 'localhost' && rpID !== '127.0.0.1') {
    throw new BadRequestException('origin not allowed');
  }
  return { rpID, origin };
}
export const SESSION_STORE = Symbol('x056-session-store');
export const PLUGIN_MANAGER = Symbol('x056-plugin-manager');
export const MCP_SERVER_MANAGER = Symbol('x056-mcp-server-manager');

/** A relay checkpoint as HTTP: 409 (nothing was sent, so old clients that read
 *  409 as "not sent" stay right) with `error: 'relay_confirm_required'`. */
function relayCheckpointConflict(err: RelayCheckpointError): ConflictException {
  return new ConflictException(err.body());
}

/** The relay fields of a receipt, copied (never the whole manager object). */
function relayReceipt(r: RelayReceipt): RelayReceipt {
  return { hopsUntilCheck: r.hopsUntilCheck, hopsLeft: r.hopsLeft, ...(r.confirmedCheckpoint ? { confirmedCheckpoint: true as const } : {}) };
}

/** `conversations/history?messages=1` reads back at most this far for its messages. */
const HISTORY_MESSAGES_MAX_PAGES = 20;
const HISTORY_MESSAGES_MAX_ROWS = 5000;
const isMessageRow = (r: HistoryEntry): boolean => r.role === 'user' || r.role === 'assistant';
const QUOTA_TTL_MS = 90_000;
/** A Codex reading is a spawned app-server (a fork on the main thread), so it
 *  is refreshed at most this often -- and not at all while a live process of
 *  the account pushes its limits. */
const CODEX_QUOTA_TTL_MS = 5 * 60_000;
/** A live Codex process that has pushed no limits for this long is probed anyway. */
const CODEX_LIVE_SILENT_MS = 30 * 60_000;
/** An expired or revoked token does not fix itself within a minute; retrying
 *  every poll only burns an HTTPS call or a spawn per account per minute. */
export const QUOTA_AUTH_BACKOFF_MS = 20 * 60_000;
const quotaTtl = (provider: string): number => (provider === 'codex' ? CODEX_QUOTA_TTL_MS : QUOTA_TTL_MS);
const USAGE_AUTH_RE = /\b401\b|unauthor|unauthenticated|token (has )?expired|not logged in|please (run )?.*login|sign in|no OAuth token|credentials unreadable|invalid api key|refresh token/i;
/** A usage failure that only a re-login cures (backed off 20 minutes). A
 *  timeout or a crashed probe is not one, whatever its stderr said. */
export function isUsageAuthError(err: unknown): boolean {
  if (err instanceof TokenExpiredError) return true;
  const message = (err as Error)?.message ?? '';
  if (/^codex app-server (timed out|exited before answering)/.test(message)) return false;
  return USAGE_AUTH_RE.test(message);
}
/** Changes when an account signs in again (its credentials file is rewritten). */
function credentialsStamp(configDir: string): string {
  return ['.credentials.json', 'auth.json'].map((f) => {
    try { const st = statSync(join(configDir, f)); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; }
  }).join('|');
}

/** How quiet a subagent's transcript may go and still count as running. */
const LIVE_SUBAGENT_MS = 10 * 60_000;

/** A Codex child's Brief tab: the task the parent named, and how many it was
 *  given. Its spawn message is encrypted on disk, so this is what is legible. */
export function codexBrief(s: { task?: string; nickname?: string; agentPath?: string }, st: { tasks?: number } | null): string {
  if (!s.task) return '';
  const lines = ['Task: ' + s.task + (s.nickname ? ' (agent ' + s.nickname + ')' : '')];
  if (st?.tasks && st.tasks > 1) lines.push('Given ' + st.tasks + ' tasks by its parent.');
  if (s.agentPath) lines.push('Filed as `' + s.agentPath + '`. Codex keeps the spawn message itself encrypted, so the task name is all that can be shown.');
  return lines.join('\n\n');
}

@Controller('api')
export class ApiController {
  // The oauth usage endpoint rate-limits aggressively; cache per account and
  // serve last-known-good on upstream failures so browser polling never
  // multiplies into upstream 429s.
  private readonly quotaCache = new Map<string, { at: number; quota: unknown }>();
  // While this holds a future timestamp for an account, upstream is not called
  // at all — repeated polling during a rate-limit window would only extend it.
  private readonly quotaBackoffUntil = new Map<string, number>();
  // One background usage refresh per account at a time, shared by every caller.
  private readonly quotaRefreshing = new Map<string, Promise<void>>();
  // Why the last refresh failed; `credStamp` lets a re-login end an auth backoff.
  private readonly quotaFailure = new Map<string, { message: string; auth: boolean; credStamp?: string }>();

  private deliveries: DeliveryStore;
  private readonly sessionTimerReader = new SessionTimerReader();
  private sessionTimerSnapshot?: { at: number; value: unknown };
  private sessionTimerPending?: Promise<unknown>;
  constructor(
    @Inject(SessionManager) private readonly manager: SessionManager,
    @Inject(STATE_DIR) private readonly stateDir: string,
    @Inject(PUSH_SERVICE) private readonly push: PushService,
    @Inject(WEBAUTHN_SERVICE) private readonly webauthn: WebAuthnService,
    @Inject(SESSION_STORE) private readonly sessionStore: SessionStore,
    @Inject(PLUGIN_MANAGER) private readonly plugins: PluginManager,
    @Inject(MCP_SERVER_MANAGER) private readonly mcpServers: McpServerManager,
    @Inject(CODEGRAPH) private readonly codegraph: CodegraphClient,
    @Inject(MEMORY_WRITER) private readonly memories: MemoryWriter,
    @Inject(PROVISIONER) private readonly provisioner: AccountProvisioner,
    @Inject(CRON) private readonly cron: CronScheduler,
    @Inject(DESIGN_LOGIN) private readonly designLogin: DesignLoginManager,
    @Inject(DESIGN_CONSENT) private readonly designConsent: DesignConsentGranter,
    @Inject(TEMPLATES) private readonly templates: TemplateStore,
    @Inject(TRANSCRIPT_STATS) private readonly stats: TranscriptStatsReader,
    // Optional so a controller built by hand (tests) still works.
    @Optional() @Inject(PRESENCE) private readonly presence: Presence = new Presence(),
    @Optional() @Inject(READ_STATE) private readonly readState?: ReadState,
    @Optional() @Inject(LIVE_ACTIVITIES) private readonly liveActivities?: LiveActivities,
    @Optional() @Inject(MCP_OAUTH) private readonly mcpOAuth?: McpOAuth,
  ) {
    this.loadQuotaCache();
    this.deliveries=manager.deliveries();
  }

  private deliveryOnce(body: SendBody, action: () => { sessionId?: string; id?: string; queued?: boolean; steered?: boolean }) {
    try { return this.deliveries.run(body, action); }
    catch (error) {
      try {
        if (body.projectId && body.sessionId) this.manager.reportDeliveryError(body.projectId, body.sessionId, (error as Error).message, body.requestId);
      } catch (logError) { console.warn('Could not record rejected delivery', logError); }
      if (error instanceof BadRequestException || error instanceof ConflictException) throw error;
      throw new BadRequestException((error as Error).message);
    }
  }
  private async deliveryOnceAsync(body: SendBody, action: () => Promise<{ sessionId?: string; id?: string; queued?: boolean; steered?: boolean }>) {
    try { return await this.deliveries.runAsync(body, action); }
    catch (error) {
      try {
        if (body.projectId && body.sessionId) this.manager.reportDeliveryError(body.projectId, body.sessionId, (error as Error).message, body.requestId);
      } catch (logError) { console.warn('Could not record rejected delivery', logError); }
      if (error instanceof BadRequestException || error instanceof ConflictException) throw error;
      throw new BadRequestException((error as Error).message);
    }
  }
  private quotaCacheFile(): string {
    return join(this.stateDir, 'quota-cache.json');
  }

  /** The oauth usage endpoint rate-limits aggressively and can stay down for a
   *  while — without this, every deploy's container restart wipes the in-memory
   *  cache and blanks out every account's usage bars for as long as upstream
   *  happens to be unavailable, even though nothing about the account changed. */
  private loadQuotaCache(): void {
    try {
      const raw = JSON.parse(readFileSync(this.quotaCacheFile(), 'utf8')) as Record<string, { at: number; quota: unknown }>;
      for (const [name, entry] of Object.entries(raw)) this.quotaCache.set(name, entry);
    } catch {
      // no cache on disk yet (fresh install) — nothing to load
    }
  }

  private saveQuotaCache(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const file = this.quotaCacheFile();
      writeFileSync(file + '.tmp', JSON.stringify(Object.fromEntries(this.quotaCache)));
      renameSync(file + '.tmp', file);
    } catch {
      // best-effort — losing the persisted cache only means a future restart
      // falls back to the old in-memory-only behavior, not a correctness issue
    }
  }

  /** Derive the RP id + origin the browser used, validated against an allowlist
   *  (the production host, plus localhost for dev/e2e) so WebAuthn can't be
   *  driven for some other origin. */
  private rp(req: Request): { rpID: string; origin: string } { return relyingParty(req); }

  private setSessionCookie(req: Request, res: Response): void {
    const secure = (req.headers['x-forwarded-proto'] as string | undefined) === 'https' || req.secure;
    res.cookie('x056_session', this.sessionStore.create(), {
      httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: 30 * 24 * 60 * 60 * 1000,
    });
  }

  /** Fold any attached files into the prompt as readable on-disk paths. Claude
   *  can Read any file (text, code, PDFs, images, …), so every attachment — not
   *  just images — is saved and handed over by path. */
  private composePrompt(body: SendBody): { prompt: string; opts: TurnRunOptions } {
    if (body.projectId && this.manager.listProjects().projects.find(p => p.id === body.projectId)?.kind === 'chat' && (body.attachments?.length || body.images?.length || body.image)) throw new BadRequestException('Upload Chat files first, then send their saved version references');
    if (body.fileRefs !== undefined && (!Array.isArray(body.fileRefs) || !body.projectId || !body.sessionId)) throw new BadRequestException('File references require a Chat conversation');
    if (body.fileRefs?.length) this.manager.files().references(body.projectId!, body.sessionId!, body.fileRefs, body.requestId);
    if(body.account!==undefined&&typeof body.account!=='string')throw new BadRequestException('Invalid account');
    if(body.useReserve!==undefined&&typeof body.useReserve!=='boolean')throw new BadRequestException('Invalid reserve preference');
    let prompt = body.prompt ?? '';
    // New unified `attachments` (name + data), plus legacy image-only fields.
    const specs: Attachment[] = [
      ...(Array.isArray(body.attachments) ? body.attachments : []),
      ...(Array.isArray(body.images) ? body.images.map((data) => ({ data })) : []),
      ...(body.image ? [{ data: body.image }] : []),
    ].filter((a) => a && typeof a.data === 'string');
    const saved = specs.map((a) => saveAttachment(this.stateDir, a.data, a.name));
    if (saved.length === 1) {
      const f = saved[0];
      const kind = f.isImage ? 'image' : 'file';
      prompt += `\n\n[The user attached a ${kind} (${f.name}). Read it with the Read tool at: ${f.path}]`;
    } else if (saved.length > 1) {
      prompt += `\n\n[The user attached ${saved.length} files. Read them with the Read tool at:\n${saved.map((f) => `- ${f.path}`).join('\n')}]`;
    }
    // Teach the model the ASK convention so it can pose questions the panel can
    // surface with quick-reply buttons (opt out with interactive:false). But a
    // prompt that IS a slash command (e.g. `/claude-security scan`, from a
    // plugin) must reach the CLI verbatim — appending the ASK block would fold
    // it into the command's arguments and break the invocation.
    const isSlashCommand = (body.prompt ?? '').trimStart().startsWith('/');
    if (body.interactive !== false && !isSlashCommand) prompt = withAskInstructions(prompt);
    return { prompt, opts: { fileRefs: body.fileRefs, requestId: body.requestId, model: body.model, effort: body.effort, speed: body.speed, account:body.account, useReserve:body.useReserve, ...(body.worktree === true ? { worktree: true as const } : {}), ...answersQuestionAt(body) } };
  }

  @Post('sessions')
  startSession(@Body() body: SendBody): {sessionId:string}|DeliveryReceipt {
    if(body.requestId)return this.deliveryOnce(body,()=>this.startSessionInternal(body));
    return this.startSessionInternal(body);
  }
  private startSessionInternal(body: SendBody): {sessionId:string} {
    if (!body?.prompt && !hasAttachments(body)) throw new BadRequestException('prompt or attachment required');
    try {
      const { prompt, opts } = this.composePrompt(body);
      return { sessionId: this.manager.start(prompt, body.cwd, opts, body.projectId) };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('busy');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('sessions/current/messages')
  continueSession(@Body() body: SendBody): {sessionId:string}|DeliveryReceipt {
    if(body.requestId)return this.deliveryOnce(body,()=>{try{return this.continueSessionInternal(body);}catch(e){if(e instanceof ConflictException)return {...this.enqueueInternal(body),sessionId:body.sessionId};throw e;}});
    return this.continueSessionInternal(body);
  }
  private continueSessionInternal(body: SendBody): {sessionId:string} {
    if (!body?.prompt && !hasAttachments(body)) throw new BadRequestException('prompt or attachment required');
    try {
      const { prompt, opts } = this.composePrompt(body);
      // A human spoke: both brakes reset — the self-message streak and the
      // AI-to-AI relay chain. This is the ONLY thing that clears the relay one.
      if (body.sessionId) {
        this.manager.clearSelfQueueStreak(body.sessionId);
        this.manager.clearRelayChain(body.sessionId);
      }
      if (body.sessionId && body.projectId && !this.manager.listConversations(body.projectId).some(c => c.sessionId === body.sessionId)) throw new BadRequestException('unknown conversation for that project');
      if (body.sessionId && body.projectId) return { sessionId: this.manager.continueSession(body.projectId, body.sessionId, prompt, opts) };
      return { sessionId: this.manager.continueLast(prompt, opts, body.projectId) };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('busy');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('sessions/current')
  @HttpCode(200)
  setCurrent(@Body() body: { sessionId?: string; cwd?: string }): { ok: boolean } {
    if (!body?.sessionId || !body?.cwd) throw new BadRequestException('sessionId and cwd required');
    try {
      this.manager.setCurrent(body.sessionId, body.cwd);
      return { ok: true };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('busy');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Get('sessions/current/stream')
  stream(@Res() res: Response, @Query('since') since?: string): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // Tell a reverse proxy (nginx et al.) NOT to buffer this stream. Without it,
    // nginx's default proxy_buffering holds each small SSE event until its buffer
    // fills or another write arrives — so a lone 'autopilot'/'queue'/'turn_state'
    // event appears "only after refresh" (the refresh re-fetches over plain HTTP),
    // while a busy turn's burst of events flushes the buffer and looks fine live.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    // Each event is serialized once for every panel (sseFrame), and a client
    // that stops reading is held, then dropped, instead of growing its socket
    // buffer without bound (SseWriter). A dropped panel reconnects with since=.
    let unsub: (() => void) | undefined, done = false;
    const cleanup = () => { if (done) return; done = true; clearInterval(ping); writer.close(); unsub?.(); };
    const writer = new SseWriter(res, { onDrop: cleanup });
    const ping = setInterval(() => writer.ping(), 15000);
    const sinceSeq = Number.isFinite(Number(since)) ? Number(since) : 0;
    writer.replaying = true;
    try {
      unsub = this.manager.subscribe((e) => writer.send(sseFrame(e)), sinceSeq);
    } finally { writer.replaying = false; }
    if (done) unsub();
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  @Get('sessions')
  sessions(): unknown {
    return this.manager.snapshot();
  }

  private readonly conversationActivity = new ConversationActivity();

  @Get('projects')
  projects(): unknown {
    // Shared for 1 s between tabs and phones polling at once. The registry
    // files are re-read on every list, so their identity is in the key: any
    // write (rename, create, delete, a new conversation, a Space change) is a
    // miss on the very next GET. Live state (running, background) is at most
    // 1 s stale.
    const ident = (name: string) => { try { const st = statSync(join(this.stateDir, name)); return `${st.ino}:${st.mtimeMs}:${st.size}`; } catch { return '-'; } };
    const key = `projects\0${this.stateDir}\0${ident('projects.json')}\0${ident('project-spaces.json')}\0${ident('accounts.json')}`;
    return hotCache.shared(key, 1000, () => this.projectsUncached());
  }

  private projectsUncached(): unknown {
    const data = this.manager.listProjects();
    let accounts;
    try { accounts = AccountRegistry.load(join(this.stateDir, 'accounts.json')).list(); } catch { return data; }
    const projects = this.conversationActivity.enrich(data.projects, accounts);
    return { ...data, projects, activityPending: this.conversationActivity.pending };
  }

  @Get('workspace')
  workspace(): unknown {
    return this.manager.listWorkspaceDirs();
  }

  @Get('available-sessions')
  availableSessions(@Query('projectId') projectId?: string): unknown {
    return this.manager.listAvailableSessions(projectId);
  }

  @Post('resume-session')
  @HttpCode(200)
  resumeSession(@Body() body: { projectId?: string; sessionId?: string }): { ok: boolean } {
    if (!body?.projectId || !body?.sessionId) throw new BadRequestException('projectId and sessionId required');
    try {
      this.manager.resumeExisting(body.projectId, body.sessionId);
      return { ok: true };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('busy');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('projects')
  createProject(@Body() body: { name?: string; cwd?: string; provider?: string }): unknown {
    if (!body?.name) throw new BadRequestException('name required');
    // A project is pinned to one provider at creation (default Claude); only the
    // known providers are accepted.
    const provider = body.provider === 'codex' ? 'codex' : 'claude';
    try {
      return this.manager.createProject(body.name, body.cwd, provider);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('projects/current')
  @HttpCode(200)
  selectProject(@Body() body: { id?: string }): { ok: boolean } {
    if (!body?.id) throw new BadRequestException('id required');
    try {
      this.manager.selectProject(body.id);
      return { ok: true };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('busy');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('projects/remove')
  @HttpCode(200)
  removeProject(@Body() body: { id?: string }): { ok: boolean } {
    if (!body?.id) throw new BadRequestException('id required');
    try {
      this.manager.removeProject(body.id);
      return { ok: true };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('a turn is running there — stop it first');
      throw new BadRequestException((err as Error).message);
    }
  }

  /** Change which provider a project's NEW conversations start on. Existing
   *  conversations keep the provider they were created with. */
  @Post('projects/provider')
  @HttpCode(200)
  setProjectProvider(@Body() body: { id?: string; provider?: string }): { ok: boolean } {
    if (!body?.id) throw new BadRequestException('id required');
    if (body.provider !== 'claude' && body.provider !== 'codex') throw new BadRequestException('unknown provider');
    try {
      this.manager.setProjectProvider(body.id, body.provider);
      return { ok: true };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('projects/rename')
  @HttpCode(200)
  renameProject(@Body() body: { id?: string; name?: string }): { ok: boolean } {
    if (!body?.id || !body?.name) throw new BadRequestException('id and name required');
    try {
      this.manager.renameProject(body.id, body.name);
      return { ok: true };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('projects/reorder')
  @HttpCode(200)
  reorderProjects(@Body() body: { ids?: string[] }): { ok: boolean } {
    if (!Array.isArray(body?.ids)) throw new BadRequestException('ids array required');
    try {
      this.manager.reorderProjects(body.ids.filter((x) => typeof x === 'string'));
      return { ok: true };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  // ---- conversations (multiple sessions grouped under a project) ----
  @Post('conversations/select')
  @HttpCode(200)
  selectConversation(@Body() body: { projectId?: string; sessionId?: string }): { ok: boolean } {
    if (!body?.projectId || !body?.sessionId) throw new BadRequestException('projectId and sessionId required');
    try {
      this.manager.selectConversation(body.projectId, body.sessionId);
      return { ok: true };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('conversations/rename')
  @HttpCode(200)
  renameConversation(@Body() body: { projectId?: string; sessionId?: string; title?: string }): { ok: boolean } {
    if (!body?.projectId || !body?.sessionId || typeof body.title !== 'string' || !body.title.trim() || body.title.length > 300) throw new BadRequestException('projectId, sessionId and a title of 1–300 characters required');
    this.manager.renameConversation(body.projectId, body.sessionId, body.title);
    return { ok: true };
  }

  /** State of a conversation's own git worktree: dirty files, commits no other branch holds. */
  @Get('conversations/worktree')
  async conversationWorktree(@Query('projectId') projectId?: string, @Query('sessionId') sessionId?: string): Promise<unknown> {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return await this.manager.worktreeStatus(projectId, sessionId); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Removes the worktree checkout (the branch stays). Never forced unless `discard: true`. */
  @Post('conversations/worktree/remove')
  @HttpCode(200)
  async removeConversationWorktree(@Body() body: { projectId?: string; sessionId?: string; discard?: boolean; confirmUnmerged?: boolean }): Promise<unknown> {
    if (!body?.projectId || !body?.sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return await this.manager.removeConversationWorktree(body.projectId, body.sessionId, { discard: body.discard === true, confirmUnmerged: body.confirmUnmerged === true }); }
    catch (err) {
      if (err instanceof BusyError) throw new ConflictException('busy');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('conversations/outcome/dismiss')
  @HttpCode(200)
  dismissOutcome(@Body() body: { projectId?: string; sessionId?: string }): { ok: boolean; cleared: boolean } {
    if (!body?.projectId || !body?.sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return { ok: true, cleared: this.manager.dismissOutcome(body.projectId, body.sessionId) }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  @Post('conversations/remove')
  @HttpCode(200)
  removeConversation(@Body() body: { projectId?: string; sessionId?: string }): { ok: boolean } {
    if (!body?.projectId || !body?.sessionId) throw new BadRequestException('projectId and sessionId required');
    try {
      this.manager.removeConversation(body.projectId, body.sessionId);
      return { ok: true };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('that conversation has a turn running — stop it first');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('conversations/preferences')
  @HttpCode(200)
  conversationPreferences(@Body() body: { projectId?: string; sessionId?: string; model?: string; effort?: string; speed?: string }): { ok: boolean } {
    if (!body?.projectId || !body.sessionId || (body.model === undefined && body.effort === undefined && body.speed === undefined)) throw new BadRequestException('projectId, sessionId and model, effort or speed required');
    try {
      this.manager.setConversationRunPrefs(body.projectId, body.sessionId, { model: body.model, effort: body.effort, speed: body.speed });
      return { ok: true };
    } catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** none | advisor | jev | decisions -- one field, so they are exclusive by construction. */
  @Post('conversations/decision-maker')
  @HttpCode(200)
  conversationDecisionMaker(@Body() body: { projectId?: string; sessionId?: string; decisionMaker?: string }): { ok: boolean } {
    if (!body?.projectId || !body.sessionId || !body.decisionMaker) throw new BadRequestException('projectId, sessionId and decisionMaker required');
    try { this.manager.setDecisionMaker(body.projectId, body.sessionId, body.decisionMaker as 'none' | 'advisor' | 'jev' | 'decisions'); return { ok: true }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Helpers, combinable: { advisor?, router?: 'jev'|'decisions'|'none', team?, lean?: 'low'|'medium'|'high' }.
   *  router null/absent = not overridden (Jev by default while available);
   *  'none' = the user's own model and effort, explicitly. */
  @Post('conversations/helpers')
  @HttpCode(200)
  conversationHelpers(@Body() body: { projectId?: string; sessionId?: string; advisor?: boolean; router?: string | null; team?: boolean; lean?: string | null }) {
    if (!body?.projectId || !body.sessionId) throw new BadRequestException('projectId and sessionId required');
    try {
      const helpers = this.manager.setHelpers(body.projectId, body.sessionId, {
        advisor: body.advisor === true, team: body.team === true,
        ...(body.router ? { router: body.router as 'jev' | 'decisions' | 'none' } : {}),
        // The whole set is saved at once, so an absent lean means medium.
        ...(body.lean && body.lean !== 'medium' ? { lean: body.lean as 'low' | 'high' } : {}),
      });
      return { ok: true, helpers, effectiveRouter: this.manager.routerFor(helpers) ?? null };
    } catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** The agent tree view: main session, advisor, fork layer, delegates and
   *  the gate, from cheap reads (server/agent-tree.ts). Subagents are read
   *  from conversations/subagents by the view itself. */
  @Get('conversations/agent-tree')
  conversationAgentTree(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string) {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return this.manager.agentTree(projectId, sessionId); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** A conversation's helpers and delegates, for another conversation (MCP). */
  @Get('conversations/helpers')
  conversationHelperState(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string) {
    const conv = projectId && sessionId ? this.manager.listConversations(projectId).find((c) => c.sessionId === sessionId) : undefined;
    if (!conv) throw new BadRequestException('unknown conversation for that project');
    const helpers = helpersOf(conv);
    return { helpers, ...(conv.provider === 'codex' ? { speed: conv.speed ?? 'off' } : {}), effectiveRouter: this.manager.routerFor(helpers) ?? null, delegates: this.manager.listDelegates(projectId, sessionId) };
  }

  /** Change only the helpers named; router "none" saves "Your choice". */
  @Post('conversations/helpers/patch')
  @HttpCode(200)
  conversationHelperPatch(@Body() b: { projectId?: string; sessionId?: string; advisor?: boolean; team?: boolean; router?: 'jev' | 'decisions' | 'none'; lean?: 'low' | 'medium' | 'high' }) {
    if (!b?.projectId || !b.sessionId) throw new BadRequestException('projectId and sessionId required');
    const patch: HelperPatch = {};
    if (b.advisor !== undefined) patch.advisor = b.advisor;
    if (b.team !== undefined) patch.team = b.team;
    if (b.router !== undefined) patch.router = b.router;
    if (b.lean !== undefined) patch.lean = b.lean;
    try { const helpers = this.manager.patchHelpers(b.projectId, b.sessionId, patch); return { helpers, effectiveRouter: this.manager.routerFor(helpers) ?? null }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** The fork layer, for `quick_decision`: one small choice, SHARP or SPLIT. */
  @Post('jev/fork')
  @HttpCode(200)
  async jevFork(@Body() body: { projectId?: string; sessionId?: string; question?: string; options?: string[]; context?: string }) {
    if (!body?.projectId || !body.sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return await this.manager.forkDecision(body.projectId, body.sessionId, { question: body.question ?? '', options: body.options ?? [], context: body.context }); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Every fork this conversation's team handed off, oldest first. */
  @Get('conversations/jev-forks')
  conversationJevForks(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string) {
    if (!projectId || !sessionId || !this.manager.listConversations(projectId).some((c) => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    return this.manager.jev().forks(sessionId);
  }

  // ---- delegates (server/delegates.ts): an orchestrator's hidden workers ----
  @Post('delegates')
  @HttpCode(200)
  delegateStart(@Body() b: { projectId?: string; sessionId?: string; role?: string; brief?: string; provider?: string; model?: string; effort?: string; targetProjectId?: string; advisor?: boolean }) {
    if (!b?.projectId || !b.sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return this.manager.startDelegate(b.projectId, b.sessionId, { role: b.role ?? '', brief: b.brief ?? '', provider: b.provider, model: b.model, effort: b.effort, projectId: b.targetProjectId, advisor: b.advisor === true }); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** The orchestrator's next instruction, or (fromHuman) the user stepping in. */
  @Post('delegates/followup')
  @HttpCode(200)
  delegateFollowup(@Body() b: { projectId?: string; sessionId?: string; id?: string; message?: string; fromHuman?: boolean }) {
    if (!b?.projectId || !b.sessionId || !b.id) throw new BadRequestException('projectId, sessionId and id required');
    try { return this.manager.delegateFollowup(b.projectId, b.sessionId, b.id, b.message ?? '', b.fromHuman === true); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  @Get('delegates')
  delegateList(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string, @Query('id') id?: string) {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return { delegates: this.manager.listDelegates(projectId, sessionId, id || undefined) }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  @Post('delegates/stop')
  @HttpCode(200)
  delegateStop(@Body() b: { projectId?: string; sessionId?: string; id?: string }) {
    if (!b?.projectId || !b.sessionId) throw new BadRequestException('projectId and sessionId required');
    try { return { stopped: this.manager.stopDelegates(b.projectId, b.sessionId, b.id || undefined) }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Put delegates away: `id` (a working one is stopped first), or `all`:
   *  "finished" (every one not working) or "all". */
  @Post('delegates/dismiss')
  @HttpCode(200)
  delegateDismiss(@Body() b: { projectId?: string; sessionId?: string; id?: string; all?: string }) {
    if (!b?.projectId || !b.sessionId) throw new BadRequestException('projectId and sessionId required');
    const all = b.all === 'finished' || b.all === 'all' ? b.all : undefined;
    try { return { dismissed: this.manager.dismissDelegates(b.projectId, b.sessionId, { id: b.id || undefined, all }) }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Every report this orchestrator's delegates wrote, oldest first. */
  @Get('delegates/reports')
  delegateReports(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string) {
    if (!projectId || !sessionId || !this.manager.listConversations(projectId).some((c) => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    return this.manager.delegateStore().reports(sessionId);
  }

  /** The raw transcript, paged by byte offset, for the terminal view. */
  @Get('conversations/raw-page')
  conversationRawPage(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string,
    @Query('before') before?: string, @Query('after') after?: string, @Query('limit') limit?: string, @Query('delegateId') delegateId?: string) {
    if (!projectId || !sessionId || !this.manager.listConversations(projectId).some((c) => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    const num = (v?: string) => (v === undefined || v === '' ? undefined : Number(v));
    // A delegate's transcript is paged the same way; its id is checked
    // against the roster before any path is built.
    const delegate = delegateId ? this.manager.listDelegates(projectId, sessionId).find((d) => d.id === delegateId) : undefined;
    if (delegateId && !delegate) throw new BadRequestException('unknown delegate for that conversation');
    const file = delegate ? this.manager.delegateTranscriptFile(projectId, sessionId, delegate.id) : this.manager.transcriptFile(projectId, sessionId);
    const provider = delegate ? delegate.provider : this.manager.historyContext(projectId, sessionId).adapter.id;
    if (!file) return { provider, size: 0, start: 0, end: 0, entries: [], done: true };
    return { provider, ...readRawPage(file, { before: num(before), after: num(after), limit: num(limit) }) };
  }

  /** One transcript entry in full (the page cuts long strings). */
  @Get('conversations/raw-entry')
  conversationRawEntry(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string, @Query('offset') offset: string, @Query('delegateId') delegateId?: string) {
    if (!projectId || !sessionId || !this.manager.listConversations(projectId).some((c) => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    const delegate = delegateId ? this.manager.listDelegates(projectId, sessionId).find((d) => d.id === delegateId) : undefined;
    if (delegateId && !delegate) throw new BadRequestException('unknown delegate for that conversation');
    const file = delegate ? this.manager.delegateTranscriptFile(projectId, sessionId, delegate.id) : this.manager.transcriptFile(projectId, sessionId);
    if (!file) throw new BadRequestException('No transcript for this conversation yet');
    try { return readRawEntry(file, Number(offset)); } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  /** Every model/effort decision this conversation's turns got (Jev and
   *  OpenAI Decisions share the store), oldest first. */
  @Get('conversations/jev-decisions')
  conversationJevDecisions(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string) {
    if (!projectId || !sessionId || !this.manager.listConversations(projectId).some((c) => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    return this.manager.jev().decisions(sessionId);
  }

  /** Each Claude turn's final result: duration, total and per-model cost. */
  @Get('conversations/turn-results')
  conversationTurnResults(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string) {
    if (!projectId || !sessionId || !this.manager.listConversations(projectId).some((c) => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    return this.manager.turnResults().list(sessionId);
  }

  /** Every consultation the gateway-built ChatGPT advisor made, oldest first. */
  @Get('conversations/advisor-consultations')
  conversationAdvisorConsultations(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string) {
    if (!projectId || !sessionId || !this.manager.listConversations(projectId).some((c) => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    return this.manager.codexAdvisor().consultations(sessionId);
  }

  /** Jev credit status: metered spend against the balance last synced from the console. */
  @Get('jev/status')
  jevStatus() { return this.manager.jev().status(); }

  @Post('jev/balance')
  @HttpCode(200)
  jevBalance(@Body() body: { amount?: number }) {
    try { return this.manager.jev().syncBalance(Number(body?.amount)); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** OpenAI Decisions: configured or not, calls and tokens (no price is published). */
  @Get('decisions/status')
  decisionsStatus() { return this.manager.openaiDecisions().status(); }

  /** One real call with the raw reply, to check the provisional request shape. */
  @Post('decisions/probe')
  @HttpCode(200)
  async decisionsProbe() {
    try { return await this.manager.openaiDecisions().probe(); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Exact-request reply lookup. Never substitutes another turn's answer. */
  @Get('conversations/reply')
  conversationReply(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string, @Query('messageId') messageId: string) {
    if (!projectId || !sessionId || !messageId || messageId.length > 128)
      throw new BadRequestException('projectId, sessionId and messageId required');
    if (!this.manager.listConversations(projectId).some(c => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    const { adapter, providerSessionId, configDirs } = this.manager.historyContext(projectId, sessionId);
    if (!adapter.readHistoryPage) throw new BadRequestException('Provider does not support reply lookup');
    // Incremental per transcript + messageId (message-reply.ts): a repeat poll
    // reads one window from the end. Not in the hot cache: a read failure must
    // surface even right after a success (test/mcp-output.test.ts).
    try { return lookupMessageReply(adapter, configDirs, providerSessionId, messageId); }
    catch { throw new BadRequestException('Conversation reply history unavailable'); }
  }

  /** Read ANY conversation's history by address — the MCP bridge's read tool
   *  (the /sessions/current/history endpoint below only reads the currently
   *  selected one, which a cross-conversation reader must not depend on). */
  @Get('conversations/history')
  conversationHistory(
    @Query('projectId') projectId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('limit') limit?: string,
    @Query('strict') strict?: string,
    @Query('messages') messages?: string,
  ): HistoryEntry[] {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    if (strict === 'true' && !this.manager.listConversations(projectId).some(c => c.sessionId === sessionId))
      throw new BadRequestException('unknown conversation for that project');
    // `messages=1` (the MCP read tools): `limit` counts user/assistant messages,
    // not rows, so tool calls and journal rows at the end cannot crowd them out.
    const onlyMessages = messages === '1' || messages === 'true';
    const asked = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 100;
    const n = onlyMessages ? Math.min(asked, 500) : asked;
    try {
      const { adapter, providerSessionId, configDirs } = this.manager.historyContext(projectId, sessionId);
      const transcript = onlyMessages ? this.messageTranscript(adapter, configDirs, providerSessionId, n)
        : adapter.readHistory ? adapter.readHistory(configDirs, providerSessionId, n) : [];
      const rows = this.historyImages(new ConversationJournal(this.stateDir).merge(projectId, sessionId, transcript, true));
      // The Bot's chat comes back with the owner's view: owner messages and a verdict per row.
      // Any other conversation: agent-started turns are hidden unless marked for the owner.
      // Rows are only tagged, never dropped, so an agent reader still sees every message.
      const view = this.manager.bot().isBotProject(projectId) ? botHistory(rows) : ownerRowView(rows, { sessionId, shown: new OwnerViewStore(this.stateDir).shown(sessionId) });
      return (onlyMessages ? view.filter(isMessageRow) : view).slice(-n);
    } catch {
      if (strict === 'true') throw new BadRequestException('Conversation history unavailable');
      return [];
    }
  }

  /** Request sending a message to ANY conversation by address (or starting a
   *  new conversation in a project when no sessionId is given) — the MCP
   *  bridge's send tool. This does NOT dispatch: it records a pending approval
   *  that the human operator must explicitly approve in the panel (see
   *  mcpApprovalDecide below) before anything is actually sent to another
   *  conversation. Unlike /sessions/current/messages this never depends on, or
   *  moves, the panel's "current" selection. */
  @Post('conversations/send')
  @HttpCode(200)
  async conversationSend(@Body() body: { projectId?: string; sessionId?: string; prompt?: string; provider?: string; title?: string; model?: string; effort?: string; speed?: string; interactive?: boolean; from?: string; helpers?: HelperPatch; steer?: boolean; confirmRelay?: boolean; worktree?: boolean }):
    Promise<({ mode: 'auto'; sessionId: string; queued: boolean; steered?: boolean; messageId: string } & RelayReceipt) | { mode: 'approval'; approvalId: string; messageId?: string; steer?: boolean }> {
    if (!body?.projectId) throw new BadRequestException('projectId required');
    if (!body?.prompt) throw new BadRequestException('prompt required');
    if (body.sessionId) {
      // Only an EXISTING conversation can be a target — a made-up id would
      // spawn a resume against a transcript that doesn't exist.
      const known = this.manager.listConversations(body.projectId).some((c) => c.sessionId === body.sessionId);
      if (!known) throw new BadRequestException('unknown conversation for that project');
    }
    // A NEW conversation must be chosen, not defaulted (owner, 2026-10-28):
    // provider, model, effort and helpers.team, all explicit. This route is
    // MCP-only, so it always applies; a send to an existing conversation is
    // unchanged. The provider rides through approval and start() so the new
    // conversation really runs on it (it used to take the project default and
    // silently drop a model that did not fit).
    // Its title too (Efran, 2026-11-04), saved as a manual title; a title
    // sent with an existing conversation is ignored, never a rename.
    let provider: ProviderId | undefined;
    let title: string | undefined;
    if (this.manager.createsConversation(body.projectId, body.sessionId)) {
      if (!this.manager.listProjects().projects.some((p) => p.id === body.projectId)) throw new BadRequestException('unknown project');
      ({ provider, title } = this.manager.requireNewConversationChoice({ provider: body.provider, model: body.model, effort: body.effort, team: body.helpers && typeof body.helpers === 'object' ? body.helpers.team : undefined, title: body.title }, 'helpers.team'));
    }
    // `from` is the CALLING conversation, supplied by the per-turn MCP config
    // rather than the model, so a caller cannot disown its own chain by leaving
    // it out — an external client (Claude Desktop) genuinely has none.
    const opts = { model: body.model, effort: body.effort, speed: body.speed, interactive: body.interactive, from: body.from, ...(provider ? { provider } : {}), ...(title ? { title } : {}), ...(body.helpers ? { helpers: body.helpers } : {}), ...(body.worktree === true && !body.sessionId ? { worktree: true as const } : {}) };
    // Not part of the mandatory "must choose" guard: refuse early only when the project is no git repository.
    if (opts.worktree) {
      const proj = this.manager.listProjects().projects.find((p) => p.id === body.projectId);
      const problem = proj?.cwd ? gitRootProblem(proj.cwd) : 'this project has no working directory';
      if (problem) throw new BadRequestException(`worktree: ${problem}`);
    }
    // A Chat continues its one conversation here; a provider or model meant for
    // a new conversation gets told to use create_chat, not "not compatible".
    const chatProblem = this.manager.chatContinueProblem(body.projectId, body.sessionId, { provider: body.provider as ProviderId | undefined, model: body.model, effort: body.effort, speed: body.speed as TurnRunOptions['speed'] });
    if (chatProblem) throw new BadRequestException(chatProblem);
    // Confirms a relay checkpoint (every RELAY_HOP_LIMIT hops); ignored when none is due.
    const relay = { ...opts, confirmRelay: body.confirmRelay === true };
    try { this.manager.validateConversationRunPrefs(body.projectId, body.sessionId, opts); if (body.helpers) this.manager.checkHelperPatch(body.helpers); }
    catch (err) { throw new BadRequestException((err as Error).message); }
    // The MODE is the operator's setting, never the caller's choice — an AI that
    // could ask for 'auto' would make the approval gate worthless. The one
    // exception is also decided here, from the caller's identity (its per-turn
    // MCP config), never from a flag: the owner chose to let their Bot send
    // without approval. Relay checkpoints still apply to it.
    const botSend = !!body.from && this.manager.bot().active() && this.manager.bot().isBotSession(body.from);
    if (botSend || this.manager.mcpSendMode() === 'auto') {
      try {
        if (body.steer && body.sessionId) {
          const out = await this.manager.deliverMcpSteer(body.projectId, body.sessionId, body.prompt, relay);
          return { mode: 'auto' as const, sessionId: out.sessionId, queued: out.queued, steered: out.steered, ...relayReceipt(out), messageId: out.messageId };
        }
        const out = this.manager.deliverMcpMessage(body.projectId, body.sessionId, body.prompt, relay);
        return { mode: 'auto' as const, sessionId: out.sessionId, queued: out.queued, ...relayReceipt(out), messageId: out.messageId };
      } catch (err) {
        // 409 (not sent), with a body the MCP tools read as a question to
        // answer rather than a failure: see relayCheckpointConflict.
        if (err instanceof RelayCheckpointError) throw relayCheckpointConflict(err);
        if (err instanceof BusyError) throw new ConflictException('that conversation has a turn running; try again when it ends');
        throw err;
      }
    }
    const approval = this.manager.requestMcpSend(body.projectId, body.sessionId, body.prompt, { ...opts, steer: !!body.steer });
    return { mode: 'approval' as const, approvalId: approval.id, messageId: approval.sender?.messageId, ...(approval.steer ? { steer: true } : {}) };
  }

  /**
   * The MCP `steer` tool: text INTO a running turn rather than after it.
   * Who may skip the approval gate is decided here from the caller's
   * identity (its per-turn MCP config), never from a flag it chooses:
   *  - no target, or its own conversation as target (`self`): a self-steer,
   *    bounded by the self-message streak;
   *  - no target from a delegate: its orchestrator, no approval (the owner's
   *    choice for delegates), on the orchestrator's relay chain;
   *  - any other target: exactly send_message {steer: true}.
   */
  @Post('conversations/steer')
  @HttpCode(200)
  async conversationSteer(@Body() body: { projectId?: string; sessionId?: string; prompt?: string; from?: string; self?: { projectId?: string; sessionId?: string }; delegate?: { of?: string; id?: string }; confirmRelay?: boolean }) {
    if (!body?.prompt?.trim()) throw new BadRequestException('prompt required');
    const self = body.self?.projectId && body.self?.sessionId ? { projectId: body.self.projectId, sessionId: body.self.sessionId } : undefined;
    const toSelf = self && (!body.sessionId || (body.sessionId === self.sessionId && (!body.projectId || body.projectId === self.projectId)));
    try {
      if (toSelf) {
        if (body.from !== self.sessionId) throw new BadRequestException('a self-steer must come from that conversation');
        const r = await this.manager.steerSelf(self.projectId, self.sessionId, body.prompt);
        return { delivered: r.delivered, projectId: self.projectId, sessionId: self.sessionId, remaining: r.remaining, ...(r.messageId ? { messageId: r.messageId } : {}), ...(r.id ? { id: r.id } : {}) };
      }
      if (!body.sessionId && body.delegate?.of && body.delegate.id) {
        const [pid, sid] = body.delegate.of.split('/');
        if (!pid || !sid) throw new BadRequestException('bad delegate identity');
        const out = await this.manager.steerFromDelegate(pid, sid, body.delegate.id, body.prompt, body.confirmRelay === true);
        return { delivered: out.steered ? 'steered' : out.queued ? 'queued' : 'started', projectId: pid, sessionId: out.sessionId, ...relayReceipt(out), messageId: out.messageId };
      }
    } catch (err) {
      if (err instanceof RelayCheckpointError) throw relayCheckpointConflict(err);
      if (err instanceof BadRequestException) throw err;
      throw new ConflictException((err as Error).message);
    }
    if (!body.projectId || !body.sessionId) throw new BadRequestException('projectId and sessionId required (this client has no conversation of its own)');
    const r = await this.conversationSend({ projectId: body.projectId, sessionId: body.sessionId, prompt: body.prompt, from: body.from, interactive: false, steer: true, confirmRelay: body.confirmRelay });
    if (r.mode === 'approval') return { delivered: 'pending_approval', mode: 'approval', projectId: body.projectId, approvalId: r.approvalId, messageId: r.messageId };
    return { delivered: r.steered ? 'steered' : r.queued ? 'queued' : 'started', mode: 'auto', projectId: body.projectId, sessionId: r.sessionId, ...relayReceipt(r), messageId: r.messageId };
  }

  /**
   * Halt a conversation from another one: abort its running turn and drop what
   * is queued for it. The MCP bridge's stop tool.
   *
   * Not gated behind the operator's approval, unlike a send. This is the brake
   * on a runaway exchange, and a brake that waits for a human is not a brake —
   * the failure it exists to stop is precisely the one where nobody is watching.
   * It also cannot inject anything: the worst it does is end a turn early, which
   * the panel's own Stop button already does.
   *
   * Stopping does NOT clear the relay chain. An exhausted pair could otherwise
   * halt each other to win back hops.
   */
  @Post('conversations/halt')
  @HttpCode(200)
  conversationHalt(@Body() body: { projectId?: string; sessionId?: string; dropQueued?: boolean }): { stopped: boolean; dropped: number } {
    if (!body?.projectId || !body?.sessionId) throw new BadRequestException('projectId and sessionId required');
    const known = this.manager.listConversations(body.projectId).some((c) => c.sessionId === body.sessionId);
    if (!known) throw new BadRequestException('unknown conversation for that project');
    return this.manager.haltConversation(body.projectId, body.sessionId, body.dropQueued !== false);
  }

  @Get('conversations/upload-image')
  conversationUploadImage(@Query('upload') upload: string, @Query('name') name: string, @Res() res: Response) {
    try {
      const image = uploadImage(this.stateDir, upload, name);
      res.setHeader('Content-Type', image.type);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.sendFile(image.path);
    } catch { throw new BadRequestException('Image is unavailable'); }
  }
  /**
   * Raw transcript rows reaching back far enough to hold `n` user/assistant
   * messages: newest page first, then older pages by cursor until there are
   * enough, the history is exhausted, or the scan cap is hit. The journal is
   * merged ONCE by the caller over the whole span, so no page boundary can
   * drop or duplicate one of its rows. The raw count is a lower bound: the
   * merge and the Bot's owner-message rows only add messages.
   */
  private messageTranscript(adapter: ProviderAdapter, configDirs: string[], providerSessionId: string, n: number): HistoryEntry[] {
    if (!adapter.readHistoryPage) return adapter.readHistory ? adapter.readHistory(configDirs, providerSessionId, Math.min(n * 10 + 50, HISTORY_MESSAGES_MAX_ROWS)) : [];
    const pageSize = Math.min(500, Math.max(50, n * 4));
    let page = adapter.readHistoryPage(configDirs, providerSessionId, pageSize);
    let rows = page.rows;
    for (let pages = 1; !page.done && pages < HISTORY_MESSAGES_MAX_PAGES && rows.length < HISTORY_MESSAGES_MAX_ROWS
      && rows.filter(isMessageRow).length < n; pages++) {
      const before = page.cursor;
      page = adapter.readHistoryPage(configDirs, providerSessionId, pageSize, before);
      if (!page.rows.length || page.cursor >= before) break;
      rows = [...page.rows, ...rows];
    }
    return rows;
  }
  private historyImages(rows: HistoryEntry[]): HistoryEntry[] {
    return rows.map(row => row.role !== 'user' ? row : { ...row, attachments: messageImages(row.text, owner => {
      let chat = false;
      try { chat = this.manager.fileOwner(owner).kind === 'chat'; } catch {}
      return '/api/' + (chat ? 'chats/' : 'project-spaces/') + encodeURIComponent(owner);
    }) });
  }
  /** A page of older history for scroll-back. Paging is by opaque cursor (a byte
   *  offset into the transcript), so scrolling far back never requires reading
   *  the whole file — these grow past 350MB and would otherwise blow up. */
  @Get('conversations/history-page')
  conversationHistoryPage(
    @Query('projectId') projectId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ): { rows: HistoryEntry[]; cursor: number; done: boolean } {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 60;
    const cur = Number.isFinite(Number(before)) && Number(before) >= 0 ? Number(before) : undefined;
    try {
      const { adapter, providerSessionId, configDirs } = this.manager.historyContext(projectId, sessionId);
      const bot = this.manager.bot().isBotProject(projectId);
      if (adapter.readHistoryPage) {
        const page = adapter.readHistoryPage(configDirs, providerSessionId, n, cur);
        const rows = this.historyImages(new ConversationJournal(this.stateDir).merge(projectId, sessionId, page.rows, cur === undefined));
        // A page that starts mid-turn: the turn's kind is on a trigger in an older page.
        const readOlder = (before: number) => { const older = adapter.readHistoryPage!(configDirs, providerSessionId, 60, before); return { rows: new ConversationJournal(this.stateDir).merge(projectId, sessionId, older.rows, false), cursor: older.cursor, done: older.done }; };
        if (!bot) {
          const shown = new OwnerViewStore(this.stateDir).shown(sessionId);
          const initialTurn = ownerInitialTurn(rows, page.cursor, page.done, sessionId, readOlder);
          return { ...page, rows: ownerRowView(rows, { sessionId, shown, initialTurn }) };
        }
        return { ...page, rows: botHistory(rows, botInitialTurn(rows, page.cursor, page.done, readOlder)) };
      }
      // Provider without pagination: serve the newest page and report no more.
      const rows = this.historyImages(new ConversationJournal(this.stateDir).merge(projectId, sessionId, adapter.readHistory ? adapter.readHistory(configDirs, providerSessionId, n) : [], true));
      return { rows: bot ? botHistory(rows) : ownerRowView(rows, { sessionId, shown: new OwnerViewStore(this.stateDir).shown(sessionId) }), cursor: 0, done: true };
    } catch {
      return { rows: [], cursor: 0, done: true };
    }
  }

  // ---- subagents: each Task call keeps its own transcript beside the session --

  /**
   * The subagents a conversation has spawned.
   *
   * Claude Code writes each one a complete transcript of its own, so this is a
   * directory listing rather than anything reconstructed from the event stream —
   * and it works identically for a finished turn and one still running.
   */
  @Get('conversations/subagents')
  conversationSubagents(@Query('projectId') projectId?: string, @Query('sessionId') sessionId?: string) {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    // Polled every 5 s per open panel. Shared for 2 s; an empty answer (which
    // is also what a read error returns) is not kept.
    return hotCache.shared(`subagents\0${this.stateDir}\0${projectId}\0${sessionId}`, (v) => (v.subagents.length || v.self ? 2000 : 0), () => this.subagentsUncached(projectId, sessionId));
  }

  private subagentsUncached(projectId: string, sessionId: string) {
    const empty = { subagents: [], self: null };
    if (!projectId || !sessionId) return empty;
    try {
      const { adapter, providerSessionId, configDirs } = this.manager.historyContext(projectId, sessionId);
      // A provider that records its own sub-agents (Codex: child threads with a
      // parent_thread_id) answers through its adapter; Claude's on-disk layout
      // is the reference implementation below.
      if (adapter.id !== 'claude') {
        if (!adapter.listSubagents) return empty;
        const running = this.manager.isSessionRunning(sessionId);
        const files = adapter.id === 'codex' ? new Map(rolloutHeads(configDirs).map(h => [h.id,h.file])) : new Map<string,string>();
        const parentFile = files.get(providerSessionId);
        const parentStats = parentFile ? this.stats.statsFor(parentFile, 512 * 1024) : null;
        const rows = adapter.listSubagents(configDirs, providerSessionId).map((s) => {
          const st = adapter.subagentStatus?.(configDirs, providerSessionId, s.agentId) ?? null;
          const file = files.get(s.agentId);
          const usageStats = file ? this.stats.statsFor(file, 256 * 1024) : null;
          const fresh = s.updatedAt != null && Date.now() - s.updatedAt < LIVE_SUBAGENT_MS;
          const live = this.manager.subagentRunning(sessionId, s.agentId);
          const status = live === true ? 'running' : st?.status === 'failed' || st?.status === 'ended' || st?.status === 'stopped' ? st.status : st?.done ? 'done' : live === undefined && running && fresh && st?.status === 'running' ? 'running' : 'unknown';
          return {
            ...s, status,
            // The FIRST task's start: a child sent several tasks spans them
            // all, so it shows in every turn it worked in (inTurn) and its
            // duration is the whole span, not the latest task.
            startedAt: st?.firstStartedAt ?? st?.startedAt ?? s.startedAt,
            endedAt: status === 'running' ? undefined : st?.endedAt,
            // The spawn message is encrypted in the rollout; the task name the
            // parent filed it under is what is readable. Never the result.
            brief: codexBrief(s, st),
            result: st?.result,
            ...(st?.model ? { model: st.model } : {}),
            ...(st?.effort ? { effort: st.effort } : {}),
            ...(st?.tasks ? { tasks: st.tasks } : {}),
            ...(st?.activeMs ? { activeMs: st.activeMs } : {}),
            ...(st?.current ? { current: st.current } : {}),
            usage: usageStats?.usage ?? (st?.usage ? { input: Math.max(0, st.usage.input - (st.usage.cached ?? 0)), output: st.usage.output, cacheRead: st.usage.cached ?? 0, cacheWrite: 0 } : null),
            cost: usageStats ? estimateCost(usageStats.usage) : null,
            partial: usageStats?.partial ?? false,
          };
        });
        return { subagents: rows, self: parentStats ? { ...parentStats, cost: estimateCost(parentStats.usage), running } : null };
      }

      // The parent's own transcript answers two questions at once: what the
      // conversation itself has spent, and — through each Task's tool_result —
      // which subagents have actually come back.
      const parent = parentTranscript(configDirs, providerSessionId);
      const parentStats = parent ? this.stats.statsFor(parent) : null;
      const running = this.manager.isSessionRunning(sessionId);

      // Scan every transcript ONCE — the parent and each subagent — and merge the
      // Task records. A nested subagent's tool_result lives in the transcript of
      // the SUBAGENT that spawned it, not the parent's, and nesting is the common
      // case rather than an edge one: in a real security scan here, 80 of 90
      // subagents were depth 2 or 3. Looking only at the parent reported every
      // one of them as "stopped" when they had all finished. The per-subagent
      // usage below needs the same scan, so this costs no extra reads.
      const list = listSubagents(configDirs, providerSessionId);
      // One directory listing for the whole request — see subagentFiles.
      const files = subagentFiles(configDirs, providerSessionId, list);
      const own = new Map<string, ReturnType<typeof this.stats.statsFor>>();
      const tasks: Record<string, { task: NonNullable<typeof parentStats>['tasks'][string]; by: string }> = {};
      for (const [id, t] of Object.entries(parentStats?.tasks ?? {})) tasks[id] = { task: t, by: '' };
      for (const s of list) {
        const file = files.get(s.agentId);
        if (!file) continue;
        const st = this.stats.statsFor(file);
        own.set(s.agentId, st);
        for (const [id, t] of Object.entries(st.tasks)) tasks[id] = { task: t, by: s.agentId };
      }

      const subagents = list.map((s) => {
        const found = s.toolUseId ? tasks[s.toolUseId] : undefined;
        const task = found?.task;
        const own_ = own.get(s.agentId) ?? null;
        // A tool_result means it came back. Without one it either is still
        // working or never returned — and "a turn is running" alone cannot tell
        // those apart, because a subagent abandoned by an EARLIER turn also has
        // no result and would be reported as running forever. So require the
        // transcript to have been written to recently as well.
        //
        // The window is generous on purpose: a subagent can sit quiet inside one
        // long tool call, and calling that one "stopped" is the worse mistake.
        // An abandoned one is hours stale, not minutes.
        const fresh = s.updatedAt != null && Date.now() - s.updatedAt < LIVE_SUBAGENT_MS;
        const live = this.manager.subagentRunning(sessionId, s.agentId);
        const status = claudeSubagentStatus(task, live, running, fresh);
        return {
          ...s,
          status,
          // Which agent spawned this one, for anything below the top level.
          spawnedBy: found?.by ? (list.find((x) => x.agentId === found.by)?.agentType ?? found.by) : undefined,
          // The Task call's own timestamps beat file mtimes: they bracket the
          // work rather than the last write to disk.
          startedAt: task?.startedAt ? Date.parse(task.startedAt) : s.startedAt,
          endedAt: task?.endedAt ? Date.parse(task.endedAt) : undefined,
          brief: (() => { const f = files.get(s.agentId); return f ? cachedBrief(f).slice(0, 600) : ''; })(),
          result: task?.result,
          usage: own_?.usage ?? null,
          cost: own_ ? estimateCost(own_.usage) : null,
        };
      });

      return {
        subagents,
        // The conversation's own spend, so a fan-out can be compared against it.
        self: parentStats
          ? { usage: parentStats.usage, cost: estimateCost(parentStats.usage), partial: parentStats.partial, scanned: parentStats.scanned, size: parentStats.size, running }
          : null,
      };
    } catch {
      return empty;
    }
  }

  /**
   * Token spend across EVERY conversation, not just the one on screen.
   *
   * The cold cost of this is the whole problem: 52 transcripts here total 587MB
   * even with the per-file cap, roughly ten seconds of synchronous scanning. So
   * it is BUDGETED and resumable rather than done in one stall —
   *
   *  - a conversation with a live turn is always brought up to date (few, and
   *    they are the ones being asked about);
   *  - one already in the cache is free;
   *  - the rest are scanned smallest-first until the time budget runs out, and
   *    whatever is left is reported as `pending` so the caller can poll and
   *    watch the total converge instead of waiting on it.
   */
  @Get('usage/all')
  usageAll(@Query('budgetMs') budgetMs?: string) {
    const budget = Math.min(Math.max(Number(budgetMs) || 400, 0), 5000);
    // Shared for 90 s once complete: the panel polls every 60 s per tab, so a
    // 20 s TTL never hit. While still partial only 2 s, because the panel
    // re-polls every 3 s to watch it converge and each call scans further.
    return hotCache.shared(`usage-all\0${this.stateDir}\0${budget}`, (v) => (v.pendingBytes ? 2000 : 90_000), () => this.usageAllUncached(budget));
  }

  private usageAllUncached(budget: number) {
    const running = new Set(this.manager.runningSessions().map(r => `${r.projectId}/${r.sessionId}`));
    // Background work grows transcripts with no turn behind it: never served
    // from the per-conversation cache (kept apart from `running`, which the
    // result reports).
    const active = new Set([...running, ...this.manager.backgroundSessions().map(r => `${r.projectId}/${r.sessionId}`)]);
    const reg = this.manager.listProjects();
    return usageAllReport({ projects: reg.projects ?? [], context: this.manager.historyContexts(), running, active, stats: this.stats, budget, spaces: this.manager.projectSpacesEnabled() ? this.manager.spaces() : undefined });
  }

  /** One subagent's own history — the same rows the main chat renders. */
  /**
   * Workflow runs for a conversation, with their declared phases and live
   * agent counts. Cheap: a directory listing plus one journal scan per run.
   */
  @Get('conversations/workflows')
  conversationWorkflows(
    @Query('projectId') projectId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('runId') runId?: string,
  ) {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    try {
      const { adapter, providerSessionId, configDirs } = this.manager.historyContext(projectId, sessionId);
      if (adapter.id !== 'claude') return { runs: [] };
      const runs = listWorkflowRuns(configDirs, providerSessionId);
      // Agents are only listed for the run being looked at: a security scan
      // produced 892 of them, and briefing every agent of every run would read
      // hundreds of transcript heads to draw a list of runs.
      if (!runId) return { runs: runs.map(({ dir, ...r }) => r) };
      const one = runs.find((r) => r.runId === runId);
      if (!one) return { runs: [], agents: [] };
      const { dir, ...rest } = one;
      return { runs: [rest], agents: listWorkflowAgents(dir, one.live) };
    } catch {
      return { runs: [] };
    }
  }

  /**
   * Workflow runs still moving, across EVERY conversation.
   *
   * The deploy actuator polls this before swapping the container. A killed turn
   * resumes on the new one; a killed workflow's agents are simply gone, and
   * someone has to resume it by run id -- so a fan-out is worth waiting for in
   * a way an ordinary turn is not.
   */
  @Get('workflows/live')
  liveWorkflows(): { live: number; runs: unknown[] } {
    try {
      // Shared for 2 s. A read error throws below and is never kept.
      return hotCache.shared(`workflows-live\0${this.stateDir}`, 2000, () => {
        const runs = liveWorkflowRuns(this.manager.claudeConfigDirs());
        return { live: runs.length, runs };
      });
    } catch {
      // Never let a filesystem hiccup here read as "nothing is running" -- that
      // would green-light a swap. The caller treats an error as "cannot tell".
      throw new BadRequestException('could not read workflow state');
    }
  }

  /** One workflow agent's transcript, same pager as a session or a subagent. */
  @Get('conversations/workflow-history')
  conversationWorkflowHistory(
    @Query('projectId') projectId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('runId') runId?: string,
    @Query('agentId') agentId?: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    if (!projectId || !sessionId || !runId || !agentId) {
      throw new BadRequestException('projectId, sessionId, runId and agentId required');
    }
    const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 200;
    const cur = Number.isFinite(Number(before)) && Number(before) >= 0 ? Number(before) : undefined;
    try {
      const { adapter, providerSessionId, configDirs } = this.manager.historyContext(projectId, sessionId);
      if (adapter.id !== 'claude') return { rows: [], cursor: 0, done: true };
      return readWorkflowAgentPage(configDirs, providerSessionId, runId, agentId, n, cur);
    } catch {
      return { rows: [], cursor: 0, done: true };
    }
  }

  @Get('conversations/subagent-history')
  conversationSubagentHistory(
    @Query('projectId') projectId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('agentId') agentId?: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    if (!projectId || !sessionId || !agentId) throw new BadRequestException('projectId, sessionId and agentId required');
    const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 200;
    const cur = Number.isFinite(Number(before)) && Number(before) >= 0 ? Number(before) : undefined;
    try {
      const { adapter, providerSessionId, configDirs } = this.manager.historyContext(projectId, sessionId);
      if (adapter.id !== 'claude') {
        return adapter.readSubagentPage?.(configDirs, providerSessionId, agentId, n, cur) ?? { rows: [], cursor: 0, done: true };
      }
      return readSubagentPage(configDirs, providerSessionId, agentId, n, cur);
    } catch {
      return { rows: [], cursor: 0, done: true };
    }
  }

  /** Poll the outcome of a requested send — the MCP bridge waits on this until
   *  the human decides (or it expires) before it can report success/failure. */
  @Get('conversations/send-status')
  conversationSendStatus(@Query('id') id?: string) {
    if (!id) throw new BadRequestException('id required');
    const a = this.manager.mcpApprovalStatus(id);
    if (!a) throw new BadRequestException('unknown approval id');
    return a;
  }

  // ---- the Bot (server/bot.ts): panel routes, plus the two its own MCP
  //      tools call. NOT exposed as MCP tools to anyone else. ----

  @Get('bot')
  botStatus() {
    return this.manager.botStatus();
  }

  /** {enabled?, briefAt?: 'HH:MM' before 12:00, tz?: IANA}. enabled: true
   *  creates the Chat (or reuses it); false stops the brief and the digest. */
  @Post('bot')
  @HttpCode(200)
  botUpdate(@Body() body: { enabled?: boolean; briefAt?: string; tz?: string; name?: string }) {
    try { this.manager.bot().update(body ?? {}); return this.manager.botStatus(); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Today's brief, now (manual trigger). */
  @Post('bot/brief')
  @HttpCode(200)
  botBrief() {
    try { return { ok: true, ...this.manager.bot().sendBrief() }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** The Bot's notify_user. Only a conversation of the Bot may call it. */
  @Post('bot/notify')
  @HttpCode(200)
  botNotify(@Body() body: { from?: string; title?: string; body?: string; tier?: string; link?: string }) {
    if (!this.manager.bot().isBotSession(body?.from)) throw new ForbiddenException('only the Bot can notify the owner');
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 200) throw new BadRequestException('title required (1-200 characters)');
    if (typeof body.body !== 'string' || body.body.length > 4000) throw new BadRequestException('body required (up to 4000 characters)');
    if (body.tier !== undefined && body.tier !== 'urgent' && body.tier !== 'normal') throw new BadRequestException('tier must be urgent or normal');
    // A link must stay inside the panel: a relative path, else it is dropped.
    const link = typeof body.link === 'string' && body.link.startsWith('/') && !body.link.startsWith('//') && body.link.length <= 500 ? body.link : undefined;
    const out = this.manager.botNotify(body.from as string, { title: body.title.trim(), body: body.body, tier: body.tier as 'urgent' | 'normal' | undefined, link });
    return { ok: true, id: out.id, tier: body.tier === 'urgent' ? 'urgent' : 'normal', ...(link ? { link } : {}) };
  }

  /** The Bot's message_owner: FYI, or (needsYou) a question card. Only a
   *  conversation of the Bot may call it. */
  @Post('bot/message')
  @HttpCode(200)
  botMessage(@Body() body: { from?: string; text?: string; needsYou?: boolean; options?: string[]; source?: { projectId?: string; sessionId?: string }; silent?: boolean }) {
    if (!this.manager.bot().isBotSession(body?.from)) throw new ForbiddenException('only the Bot can message the owner');
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 8000) throw new BadRequestException('text required (1-8000 characters)');
    if (body.needsYou !== undefined && typeof body.needsYou !== 'boolean') throw new BadRequestException('needsYou must be true or false');
    if (body.options !== undefined && (!Array.isArray(body.options) || body.options.some((o) => typeof o !== 'string' || o.length > 200))) throw new BadRequestException('options must be a list of short strings');
    const out = this.manager.botMessage(body.from as string, { text: body.text, needsYou: body.needsYou === true, options: body.options, source: body.source, silent: body.silent === true });
    return { ok: true, id: out.id, needsYou: out.needsYou, pushDeduped: out.pushDeduped };
  }

  /** What the Bot reads first: cheap reads only (no transcript scans, no
   *  usage probes). Only a conversation of the Bot may read it. */
  @Get('bot/overview')
  botOverview(@Query('from') from?: string) {
    const bot = this.manager.bot();
    if (!bot.isBotSession(from)) throw new ForbiddenException('only the Bot can read its overview');
    const state = bot.snapshot();
    const nowMs = Date.now(), nowSec = Math.floor(nowMs / 1000);
    const scheduled = this.cron.list().filter((j) => j.contextReview || (j.lastResult && j.lastResult !== 'queued' && j.lastResult !== 'delivered'))
      .map((j) => ({ id: j.id, label: j.label ?? null, schedule: j.schedule, tz: j.tz, once: !!j.once, enabled: j.enabled, projectId: j.projectId, sessionId: j.sessionId ?? null,
        lastRunAt: j.lastRunAt ? new Date(j.lastRunAt).toISOString() : null, lastResult: j.contextReview?.reason ?? j.lastResult ?? null }));
    let accounts: { name: string; label: string | null; provider: string; state: string; until: string | null; estimated: boolean; paused: boolean; usable: boolean }[] = [];
    try {
      // The registry's own record and its quota-aware verdict: no upstream
      // usage call (a Codex usage probe spawns an app-server).
      const registry = AccountRegistry.load(join(this.stateDir, 'accounts.json'));
      accounts = registry.list().map((a) => {
        const st = registry.effectiveState(a.name, nowSec);
        const until = st.kind === 'limited' ? st.until : undefined;
        return { name: a.name, label: a.label ?? null, provider: a.provider, state: st.kind, until: until ? new Date(until * 1000).toISOString() : null,
          estimated: st.kind === 'limited' && !!st.estimated, paused: !!a.paused, usable: !a.paused && st.kind !== 'unauthenticated' && st.kind !== 'limited' };
      });
    } catch { /* no accounts file: nothing to report */ }
    return { now: new Date(nowMs).toISOString(), tz: state.tz, briefAt: state.briefAt, lastBriefDate: state.lastBriefDate ?? null,
      ...this.manager.botOverview(), recent: bot.recentEvents(), scheduled, accounts };
  }

  /** Pending cross-conversation sends awaiting the operator's decision — what
   *  the panel renders as approve/deny cards, hydrated on load/reconnect. */
  @Get('mcp/approvals')
  mcpApprovalsList() {
    return this.manager.listMcpApprovals();
  }

  /** The operator's approve/deny decision from the panel. Approving dispatches
   *  the send immediately; denying (or letting it expire) means it is never sent. */
  @Post('mcp/approvals/decide')
  @HttpCode(200)
  async mcpApprovalDecide(@Body() body: { id?: string; approve?: boolean; reviewedOperationId?: string }) {
    if (!body?.id) throw new BadRequestException('id required');
    const a = this.manager.decideMcpApproval(body.id, !!body.approve, body.reviewedOperationId);
    if (!a) throw new BadRequestException('unknown or already-decided approval id');
    // An approved steer is delivered asynchronously; answer with its outcome.
    await this.manager.approvalSettled(a.id);
    return a;
  }

  /** Unanswered questions across all conversations. A question ends its turn and
   *  waits for a human, so the panel hydrates from this on load/reconnect —
   *  otherwise a refresh (or a container swap) drops the card while the
   *  conversation is still genuinely waiting. */
  @Get('questions')
  pendingQuestions(@Query('projectId') projectId?: string, @Query('sessionId') sessionId?: string) {
    return this.manager.listPendingQuestions().filter((q) => (!projectId || q.projectId === projectId) && (!sessionId || q.sessionId === sessionId));
  }

  // ---- question cards over MCP (docs/question-tools-contract.md). `from` is
  //      the calling conversation from the bridge's per-turn config
  //      (X056_SELF_SESSION_ID, else X056_RELAY_FROM: a delegate acts as its
  //      orchestrator, so its answer to the orchestrator's card is "own"). ----

  /** The caller and the target conversation; 403 without a known caller. */
  private questionCaller(body: { from?: string; projectId?: string; sessionId?: string; delegateId?: unknown }): { by: QuestionAgent; pid: string; sid: string } {
    // A delegate's bridge has no identity of its own and sends its
    // orchestrator's session as `from`, so without this its mutations would
    // pass as the orchestrator's own. Delegates report instead.
    if (body?.delegateId !== undefined && body.delegateId !== null && body.delegateId !== '') throw new ForbiddenException({ error: 'delegate_no_questions', message: 'Delegates do not manage question cards; put what you need in your report (NEEDS HUMAN / NEEDS ORCHESTRATOR).' });
    const by = this.manager.questionAgent(typeof body?.from === 'string' ? body.from : undefined);
    if (!by) throw new ForbiddenException({ error: 'identity_required', message: 'Question tools need the calling conversation (from); an external MCP client can only list questions.' });
    const sid = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : by.sessionId;
    const pid = typeof body.projectId === 'string' && body.projectId ? body.projectId : sid === by.sessionId ? by.projectId! : '';
    if (!pid || !this.manager.listConversations(pid).some((c) => c.sessionId === sid)) throw new BadRequestException({ error: 'unknown_conversation', message: 'Unknown conversation for that project.' });
    return { by, pid, sid };
  }

  private static staleConflict(err: QuestionStaleError): ConflictException {
    return new ConflictException({ error: 'question_stale', message: err.open ? 'That question card changed (another at) or has no such item id. Read the open card again.' : 'There is no open question card there any more.', open: err.open });
  }

  private static questionText(value: unknown, max: number, what: string, required = true): string | undefined {
    if (value === undefined && !required) return undefined;
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new BadRequestException({ error: 'invalid_request', message: `${what} required (1-${max} characters)` });
    return value.trim();
  }

  private static questionOptions(value: unknown): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 12 || value.some((o) => typeof o !== 'string' || !o.trim() || o.length > 200)) throw new BadRequestException({ error: 'invalid_request', message: 'options must be 0-12 strings of 1-200 characters' });
    return value.map((o: string) => o.trim());
  }

  private static questionIds(value: unknown): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.length || value.length > 8 || value.some((x) => typeof x !== 'string' || !/^[0-9a-f]{8}$/.test(x))) throw new BadRequestException({ error: 'invalid_request', message: 'ids must be 1-8 question item ids (8 hex characters); omit it for the whole card' });
    return [...new Set(value as string[])];
  }

  /** ask_user: open (or join) the caller's OWN card. */
  @Post('questions/ask')
  @HttpCode(200)
  questionsAsk(@Body() body: { from?: string; delegateId?: string; projectId?: string; sessionId?: string; questions?: { question?: unknown; options?: unknown }[]; replace?: boolean }) {
    const { by, pid, sid } = this.questionCaller(body);
    if (sid !== by.sessionId || pid !== by.projectId) throw new ForbiddenException({ error: 'own_conversation_only', message: 'ask_user asks only on your own conversation\'s card.' });
    if (!Array.isArray(body.questions) || body.questions.length < 1 || body.questions.length > 8) throw new BadRequestException({ error: 'invalid_request', message: 'questions must hold 1-8 questions' });
    const questions = body.questions.map((q) => ({ question: ApiController.questionText(q?.question, 500, 'question')!, options: ApiController.questionOptions(q?.options) ?? [] }));
    if (body.replace !== undefined && typeof body.replace !== 'boolean') throw new BadRequestException({ error: 'invalid_request', message: 'replace must be true or false' });
    try { return this.manager.askQuestions(pid, sid, questions, body.replace === true); }
    catch (err) {
      if (err instanceof QuestionAskRefused) throw new ForbiddenException({ error: err.code, message: err.message });
      throw err;
    }
  }

  /** flag_needs_me: the caller's OWN conversation needs the owner to act (a
   *  `kind: 'attention'` item in its batch; no question, no answer). */
  @Post('questions/flag')
  @HttpCode(200)
  questionsFlag(@Body() body: { from?: string; delegateId?: string; projectId?: string; sessionId?: string; reason?: unknown; action?: unknown; link?: unknown }) {
    const { by, pid, sid } = this.questionCaller(body);
    if (sid !== by.sessionId || pid !== by.projectId) throw new ForbiddenException({ error: 'own_conversation_only', message: 'flag_needs_me flags only your own conversation.' });
    const reason = ApiController.questionText(body.reason, 500, 'reason')!;
    if (body.action !== undefined && (typeof body.action !== 'string' || !(ATTENTION_ACTIONS as readonly string[]).includes(body.action))) {
      throw new BadRequestException({ error: 'invalid_request', message: `action must be one of ${ATTENTION_ACTIONS.join(', ')}` });
    }
    let link: string | undefined;
    if (body.link !== undefined) {
      const raw = typeof body.link === 'string' ? body.link.trim() : '';
      let ok = false;
      try { const u = new URL(raw); ok = (u.protocol === 'https:' || u.protocol === 'http:') && raw.length <= 500; } catch { /* not a URL */ }
      if (!ok) throw new BadRequestException({ error: 'invalid_request', message: 'link must be an http(s) URL of at most 500 characters' });
      link = raw;
    }
    try { return this.manager.flagNeedsMe(pid, sid, { reason, ...(body.action ? { action: body.action as AttentionAction } : {}), ...(link ? { link } : {}) }); }
    catch (err) {
      if (err instanceof QuestionAskRefused) throw new ForbiddenException({ error: err.code, message: err.message });
      throw err;
    }
  }

  /** edit_question: only the conversation that asked, on its own card. */
  @Post('questions/edit')
  @HttpCode(200)
  questionsEdit(@Body() body: { from?: string; delegateId?: string; projectId?: string; sessionId?: string; at?: string; id?: string; question?: unknown; options?: unknown; reason?: unknown }) {
    const { by, pid, sid } = this.questionCaller(body);
    if (sid !== by.sessionId || pid !== by.projectId) throw new ForbiddenException({ error: 'edit_own_only', message: 'Only the conversation that asked can edit its card; dismiss it or answer it instead.' });
    if (typeof body.at !== 'string' || !body.at || typeof body.id !== 'string' || !/^[0-9a-f]{8}$/.test(body.id)) throw new BadRequestException({ error: 'invalid_request', message: 'at and id (8 hex characters) required' });
    const question = ApiController.questionText(body.question, 500, 'question', false);
    const options = ApiController.questionOptions(body.options);
    if (question === undefined && options === undefined) throw new BadRequestException({ error: 'invalid_request', message: 'question or options required' });
    const reason = ApiController.questionText(body.reason, 300, 'reason')!;
    try {
      const out = this.manager.editQuestion(by, pid, sid, body.at, body.id, { question, options }, reason);
      return { ok: true, at: out.at, questions: out.questions ?? [{ id: out.id, question: out.question, options: out.options }] };
    } catch (err) {
      if (err instanceof QuestionStaleError) throw ApiController.staleConflict(err);
      if (err instanceof QuestionAskRefused) throw new BadRequestException({ error: err.code, message: err.message });
      throw err;
    }
  }

  /** dismiss_question / answer_question. On the caller's own card: a direct
   *  close. On another conversation's: a message through the ordinary send,
   *  and the card closes at delivery. */
  @Post('questions/close')
  @HttpCode(200)
  questionsClose(@Body() body: { from?: string; delegateId?: string; projectId?: string; sessionId?: string; at?: string; ids?: unknown; action?: string; answer?: unknown; reason?: unknown; confirmRelay?: boolean }) {
    const { by, pid, sid } = this.questionCaller(body);
    if (typeof body.at !== 'string' || !body.at) throw new BadRequestException({ error: 'invalid_request', message: 'at required' });
    const ids = ApiController.questionIds(body.ids);
    const own = sid === by.sessionId && pid === by.projectId;
    try {
      let out: ReturnType<SessionManager['answerQuestionFor']>;
      if (body.action === 'dismiss') {
        const reason = ApiController.questionText(body.reason, 300, 'reason')!;
        if (own) {
          const mine = this.manager.dismissQuestions(by, pid, sid, body.at, ids, reason);
          return { status: 'dismissed', at: body.at, closed: mine.closed, open: mine.open };
        }
        out = this.manager.dismissQuestionFor(by, pid, sid, body.at, ids, reason, body.confirmRelay === true);
      } else {
        if (body.action !== 'answer') throw new BadRequestException({ error: 'invalid_request', message: "action must be 'dismiss' or 'answer'" });
        const answer = ApiController.questionText(body.answer, 2000, 'answer')!;
        if (own) {
          const mine = this.manager.answerOwnQuestions(by, pid, sid, body.at, ids, answer);
          return { status: 'answered', cardClosed: true, at: body.at, closed: mine.closed, open: mine.open };
        }
        out = this.manager.answerQuestionFor(by, pid, sid, body.at, ids, answer, body.confirmRelay === true);
      }
      if (out.mode === 'approval') return out;
      return { mode: 'auto', status: out.status, sessionId: out.sessionId, queued: out.queued, messageId: out.messageId, ...relayReceipt(out), cardClosed: out.cardClosed, ...(out.note ? { note: out.note } : {}) };
    } catch (err) {
      if (err instanceof QuestionStaleError) throw ApiController.staleConflict(err);
      if (err instanceof RelayCheckpointError) throw relayCheckpointConflict(err);
      if (err instanceof QuestionAskRefused) throw new BadRequestException({ error: err.code, message: err.message });
      throw err;
    }
  }

  @Post('questions/dismiss')
  @HttpCode(200)
  dismissQuestion(@Body() body: { projectId?: string; sessionId?: string; at?: string; ids?: unknown }) {
    if (!body?.projectId || !body.sessionId || !body.at) throw new BadRequestException('projectId, sessionId and question timestamp required');
    // `ids`: only those items (the panel's "Done" on a needs-me flag); absent = the whole card.
    const ids = ApiController.questionIds(body.ids);
    try { return { dismissed: ids ? this.manager.dismissPendingItems(body.projectId, body.sessionId, body.at, ids) : this.manager.dismissPendingQuestion(body.projectId, body.sessionId, body.at) }; }
    catch (err) { throw new ConflictException((err as Error).message); }
  }

  // ---- MCP servers. Replicated across every account of the chosen provider:
  //      a turn can run on any of them, so a server configured on only one
  //      silently vanishes on failover. ----
  @Get('mcp/servers')
  async listMcpServers() {
    const listed = await this.mcpServers.list();
    // OAuth status per http server: never a token, never a network wait.
    const oauth = (s: McpServerSpec) => {
      if (!this.mcpOAuth || s.transport !== 'http' || !s.url) return {};
      try { return { oauth: this.mcpOAuth.status(s.name, s.url) }; } catch { return {}; }
    };
    return { ...listed, servers: listed.servers.map((s) => ({ ...redactSpec(s), ...oauth(s) })) };
  }

  /** The Edit form round-trips masked secrets; resolve them against what the
   *  accounts actually hold for this provider and name before writing. */
  private async unmaskMcp(provider: 'claude' | 'codex', server: McpServerSpec): Promise<McpServerSpec> {
    const masked = [...Object.values(server.headers ?? {}), ...Object.values(server.env ?? {})].some((v) => REDACTED_RE.test(String(v)));
    if (!masked) return server;
    const stored = (await this.mcpServers.list()).servers.find((s) => s.provider === provider && s.name === server.name);
    try { return restoreRedacted(server, stored); } catch (e) { throw new BadRequestException((e as Error).message); }
  }

  @Post('mcp/servers/add')
  @HttpCode(200)
  async addMcpServer(@Body() body: { provider?: string; server?: McpServerSpec }) {
    const { provider, server } = this.validateMcpBody(body);
    const real = await this.unmaskMcp(provider, server);
    return this.mcpServers.add(provider, real).finally(() => this.manager.refreshChatCapabilities());
  }

  /** Neither CLI has an edit; the manager does remove-then-add. */
  @Post('mcp/servers/update')
  @HttpCode(200)
  async updateMcpServer(@Body() body: { provider?: string; server?: McpServerSpec }) {
    const { provider, server } = this.validateMcpBody(body);
    const real = await this.unmaskMcp(provider, server);
    return this.mcpServers.update(provider, real).finally(() => this.manager.refreshChatCapabilities());
  }

  @Post('mcp/servers/remove')
  @HttpCode(200)
  removeMcpServer(@Body() body: { provider?: string; name?: string }) {
    const provider = body?.provider === 'codex' ? 'codex' : 'claude';
    const name = (body?.name ?? '').trim();
    if (!name) throw new BadRequestException('name required');
    return this.mcpServers.remove(provider, name).finally(() => this.manager.refreshChatCapabilities());
  }

  /** Reject a half-specified server here rather than letting the CLI write a
   *  broken entry to every account. */
  private validateMcpBody(body: { provider?: string; server?: McpServerSpec }): { provider: 'claude' | 'codex'; server: McpServerSpec } {
    const provider = body?.provider === 'codex' ? 'codex' : 'claude';
    const s = body?.server;
    const name = (s?.name ?? '').trim();
    if (!name) throw new BadRequestException('server name required');
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new BadRequestException('name may only contain letters, numbers, dot, dash, underscore');
    const transport = s?.transport === 'http' ? 'http' : 'stdio';
    if (transport === 'http') {
      const url = (s?.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) throw new BadRequestException('http server needs an http(s) url');
      return { provider, server: { name, transport, url, headers: s?.headers ?? {} } };
    }
    const command = (s?.command ?? '').trim();
    if (!command) throw new BadRequestException('stdio server needs a command');
    return {
      provider,
      server: {
        name, transport,
        command,
        args: Array.isArray(s?.args) ? s!.args!.map(String).filter((x) => x !== '') : [],
        env: s?.env ?? {},
      },
    };
  }

  // ---- Claude Code plugins. Every mutation is replicated across all Claude
  //      failover accounts (see PluginManager) so a plugin stays usable after a
  //      failover, and reads aggregate the pool so drift is visible. ----
  @Get('plugins')
  listPlugins(@Query('provider') provider?: string) {
    return this.plugins.list(provider === 'codex' ? 'codex' : 'claude');
  }

  @Post('plugins/install')
  @HttpCode(200)
  async installPlugin(@Body() body: { plugin?: string; provider?: string }) {
    if (!body?.plugin) throw new BadRequestException('plugin required (name@marketplace)');
    return this.plugins.install(body.plugin.trim(), body.provider === 'codex' ? 'codex' : 'claude').finally(() => this.manager.refreshChatCapabilities());
  }

  @Post('plugins/uninstall')
  @HttpCode(200)
  async uninstallPlugin(@Body() body: { plugin?: string; provider?: string }) {
    if (!body?.plugin) throw new BadRequestException('plugin required');
    return this.plugins.uninstall(body.plugin.trim(), body.provider === 'codex' ? 'codex' : 'claude').finally(() => this.manager.refreshChatCapabilities());
  }

  @Post('plugins/enabled')
  @HttpCode(200)
  async setPluginEnabled(@Body() body: { plugin?: string; enabled?: boolean; provider?: string }) {
    if (!body?.plugin) throw new BadRequestException('plugin required');
    return this.plugins.setEnabled(body.plugin.trim(), !!body.enabled, body.provider === 'codex' ? 'codex' : 'claude').finally(() => this.manager.refreshChatCapabilities());
  }

  @Post('plugins/marketplace/add')
  @HttpCode(200)
  async addMarketplace(@Body() body: { source?: string; provider?: string }) {
    if (!body?.source) throw new BadRequestException('source required (URL, path, or owner/repo)');
    return this.plugins.addMarketplace(body.source.trim(), body.provider === 'codex' ? 'codex' : 'claude').finally(() => this.manager.refreshChatCapabilities());
  }

  @Post('plugins/marketplace/remove')
  @HttpCode(200)
  async removeMarketplace(@Body() body: { name?: string; provider?: string }) {
    if (!body?.name) throw new BadRequestException('name required');
    return this.plugins.removeMarketplace(body.name.trim(), body.provider === 'codex' ? 'codex' : 'claude').finally(() => this.manager.refreshChatCapabilities());
  }

  @Get('sessions/current/history')
  history(@Query('limit') limit?: string): HistoryEntry[] {
    const snap = this.manager.snapshot();
    const pid = snap.currentProjectId;
    const sessionId = snap.lastSessionId;
    if (!pid || !sessionId) return [];
    const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 100;
    try {
      // Read through the CONVERSATION's own provider — a Codex conversation's
      // transcript lives under sessions/rollout-*.jsonl (its own thread id), not
      // Claude's projects/*.jsonl, so this can't be a single hardcoded reader.
      const { adapter, providerSessionId, configDirs } = this.manager.historyContext(pid, sessionId);
      return adapter.readHistory ? adapter.readHistory(configDirs, providerSessionId, n) : [];
    } catch {
      return [];
    }
  }

  @Get('accounts')
  async accounts(): Promise<unknown[]> {
    // Synchronous and shared: identical calls within 2 s (every panel tab
    // answering one SSE `accounts` event) get one computation. accounts.json's
    // stamp is in the key, so a pause, label, add or remove is seen at once;
    // emitAccounts() and a finished usage refresh invalidate the prefix.
    let stamp = '';
    try { const st = statSync(join(this.stateDir, 'accounts.json')); stamp = `${st.mtimeMs}\0${st.size}`; } catch { /* no registry yet */ }
    return hotCache.shared(`accounts\0${this.stateDir}\0${stamp}`, 2000, () => this.accountsUncached());
  }

  /** Usage is OFF the request path: rows carry the cached reading (`quotaAt`,
   *  `quotaStale` once older than its TTL) and a due account gets ONE shared
   *  background refresh (`refreshQuota`), never awaited here. */
  private accountsUncached(): unknown[] {
    let registry: AccountRegistry;
    try {
      registry = AccountRegistry.load(join(this.stateDir, 'accounts.json'));
    } catch {
      return [];
    }
    // "Next up" and "active" are PER PROVIDER now — a Claude session and a Codex
    // session each have their own next account — so compute them per provider
    // and match each account against its own provider's pointer.
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const accounts = registry.list();
    this.foldLiveCodexUsage(accounts);
    const signingIn = this.manager.signingInConfigDirs?.() ?? new Map<string, number>();
    const providers = [...new Set(accounts.map((a) => a.provider))];
    const activeByProvider = new Map(providers.map((p) => [p, registry.activeName(p)]));
    const rows = accounts.map((acct) => {
      const adapter = getAdapter(acct.provider);
      const id = adapter.readIdentity(acct.configDir);
      // registry.list() returns the raw persisted verdict, which only gets
      // re-evaluated the next time a turn actually tries this account — so a
      // 'limited' mark can sit stale (badge says "limited" long after the
      // cooldown passed). pickActive() already treats an expired `until` as
      // usable; make the badge agree with that instead of the raw record.
      // A signed-out account is otherwise only noticed when a turn tries it,
      // so one left alone for days keeps a long-expired 'limited' badge and
      // never offers the re-login it actually needs. Disk knows better.
      const signedOut = adapter.hasCredentials?.(acct.configDir) === false;
      const state = signedOut
        ? ({ kind: 'unauthenticated' } as const)
        : acct.state.kind === 'limited' && acct.state.until <= nowSec
          ? ({ kind: 'ok' } as const)
          : acct.state;
      const lx = acct.provider === 'claude' && !signedOut ? cachedLoginExpiry(acct.configDir, nowMs) : null;
      const loginFields = lx?.expiresAt ? { loginExpiresAt: lx.expiresAt, loginDaysLeft: loginDaysLeft(lx.expiresAt, nowMs) } : {};
      const signingSince = signingIn.get(acct.configDir);
      const notReady = signedOut ? undefined : adapter.notReadyReason?.(acct.configDir);
      const plan = acct.provider === 'claude' ? lx?.plan : undefined;
      const extra = { ...(signingSince !== undefined ? { signingIn: true as const, signingInSince: signingSince } : {}), ...(notReady ? { notReadyReason: notReady } : {}), ...(plan ? { plan } : {}) };
      const base = { ...acct, ...loginFields, ...extra, providerLabel: adapter.label, state, displayName: acct.label || id.displayName || id.email || (acct.provider === 'codex' ? 'ChatGPT account' : 'Claude account'), email: id.email, active: acct.name === activeByProvider.get(acct.provider) };
      // A provider with no pollable usage endpoint (e.g. Codex on a ChatGPT
      // plan) simply shows no usage bars — never an error.
      if (!adapter.fetchUsage) return { ...base, quota: null };
      // A signed-out account has no token to ask with: never call upstream.
      if (!signedOut) this.refreshQuota(acct, nowMs);
      const cached = this.quotaCache.get(acct.name);
      const backoffUntil = this.quotaBackoffUntil.get(acct.name) ?? 0;
      const retry = nowMs < backoffUntil ? { quotaRetryAt: backoffUntil } : {};
      // Cached data never goes dark just because upstream is failing: keep the
      // last real reading with its age, marked stale, so the panel can say how
      // old it is.
      if (cached) {
        const stale = nowMs - cached.at >= quotaTtl(acct.provider) || nowMs < backoffUntil;
        // The last failure rides along, so a reading stuck days old says why.
        const failure = this.quotaFailure.get(acct.name);
        return { ...base, quota: cached.quota, quotaAt: cached.at, ...(stale ? { quotaStale: true } : {}), ...(stale && failure ? { quotaError: failure.message } : {}), ...retry };
      }
      const failure = this.quotaFailure.get(acct.name);
      if (failure) return { ...base, quota: null, quotaError: failure.message, ...retry };
      return { ...base, quota: null };
    });
    // Badges and the next account from the same quota-aware routing decision,
    // over the in-memory readings (what quota-cache.json holds): no file read.
    const quotaReadings = Object.fromEntries(this.quotaCache);
    const next = new Map(providers.map(p => [p, registry.peekActive(nowSec, p, this.manager.accountLoads(), { quotaReadings })?.name]));
    return rows.map(row => ({ ...row,
      ...(!('plan' in row) && typeof (row.quota as { planType?: unknown } | null)?.planType === 'string' ? { plan: (row.quota as { planType: string }).planType } : {}),
      state: row.state.kind === 'unauthenticated' ? row.state : displayState(row.provider, registry.effectiveState(row.name, nowSec, quotaReadings), quotaReadings[row.name]),
      nextUp: row.state.kind !== 'unauthenticated' && row.name === next.get(row.provider),
    }));
  }

  /** Start ONE background usage refresh for this account when it is due.
   *  Concurrent callers share it through `quotaRefreshing`; nobody awaits it. */
  private refreshQuota(acct: Account, nowMs: number): void {
    const adapter = getAdapter(acct.provider);
    if (!adapter.fetchUsage || this.quotaRefreshing.has(acct.name)) return;
    if (nowMs < (this.quotaBackoffUntil.get(acct.name) ?? 0)) {
      // An auth backoff ends early when the credentials file changes: a
      // re-login must not show "usage unavailable" for 20 minutes.
      const failure = this.quotaFailure.get(acct.name);
      if (!failure?.auth || failure.credStamp === credentialsStamp(acct.configDir)) return;
      this.quotaBackoffUntil.delete(acct.name);
    }
    const cached = this.quotaCache.get(acct.name);
    if (cached && nowMs - cached.at < quotaTtl(acct.provider)) return;
    // A live app-server of this account pushes its limits (foldLiveCodexUsage);
    // probing beside it only costs a fork. Safety net: one that has gone
    // silent on limits for 30 minutes is probed anyway.
    if (acct.provider === 'codex' && cached && codexProcessLive(acct.configDir, nowMs) && nowMs - cached.at < CODEX_LIVE_SILENT_MS) return;
    const name = acct.name;
    const run = new Promise<void>((resolve) => setImmediate(resolve)) // after this response is written
      .then(() => adapter.fetchUsage!(acct.configDir))
      .then((quota) => {
        this.quotaCache.set(name, { at: Date.now(), quota });
        this.saveQuotaCache();
        this.quotaBackoffUntil.delete(name);
        this.quotaFailure.delete(name);
      }, (err: unknown) => {
        const auth = isUsageAuthError(err);
        // A body of an unknown shape will not change in a minute: back off as long as for auth.
        const backoffMs = err instanceof UsageRateLimitedError ? err.retryAfterMs : auth || err instanceof UsageShapeError ? QUOTA_AUTH_BACKOFF_MS : 60_000;
        const retryAt = Date.now() + backoffMs;
        this.quotaBackoffUntil.set(name, retryAt);
        const message = err instanceof UsageRateLimitedError
          ? `rate-limited upstream; retrying after ${new Date(retryAt).toISOString()}`
          : (err as Error)?.message || String(err);
        this.quotaFailure.set(name, { message, auth, ...(auth ? { credStamp: credentialsStamp(acct.configDir) } : {}) });
      })
      .catch(() => { /* a fire-and-forget refresh must never reject unhandled */ })
      .finally(() => {
        this.quotaRefreshing.delete(name);
        hotCache.invalidate(`accounts\0${this.stateDir}`);
      });
    this.quotaRefreshing.set(name, run);
  }

  /** Readings pushed by live Codex app-servers (`account/rateLimits/updated`)
   *  replace older cached ones, so an account in use is never probed. */
  private foldLiveCodexUsage(accounts: Account[]): void {
    let changed = false;
    for (const acct of accounts) {
      if (acct.provider !== 'codex') continue;
      const live = liveCodexUsage(acct.configDir);
      const cached = this.quotaCache.get(acct.name);
      if (!live || (cached && cached.at >= live.at)) continue;
      const prevCredits = (cached?.quota as { credits?: unknown } | undefined)?.credits;
      const quota = !live.usage.credits && prevCredits ? { ...live.usage, credits: prevCredits } : live.usage;
      this.quotaCache.set(acct.name, { at: live.at, quota });
      this.quotaBackoffUntil.delete(acct.name);
      this.quotaFailure.delete(acct.name);
      changed = true;
    }
    if (changed) this.saveQuotaCache();
  }

  @Get('accounts/analytics')
  accountAnalytics(@Query('days') days?: string, @Query('provider') provider?: string) {
    if (days && !['7', '30'].includes(days)) throw new BadRequestException('days must be 7 or 30');
    if (provider && !['claude', 'codex'].includes(provider)) throw new BadRequestException('unknown provider');
    return new AccountAnalytics(this.stateDir).summary(Number(days || 7), provider as ProviderId | undefined);
  }

  @Get('routing/preview')
  routingPreview(
    @Query('projectId') pid: string,
    @Query('sessionId') sid?: string,
    @Query('model') model?: string,
  ) {
    try {
      return this.manager.routingPreview(pid, sid, model);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  @Get('routing/history')
  routingHistory(@Query('projectId') pid: string, @Query('sessionId') sid: string) {
    this.routingPreview(pid, sid);
    const state = new RoutingState(this.stateDir);
    return {
      events: state.history(pid, sid).slice(0, 200),
      handoffs: state
        .links()
        .filter((x) => x.projectId === pid && (x.sourceSessionId === sid || x.targetSessionId === sid)),
    };
  }
  @Post('routing/conversation')
  @HttpCode(200)
  conversationRoute(
    @Body()
    body: {
      projectId: string;
      sessionId: string;
      lockedAccount?: string | null;
      nextAccount?: string | null;
      useReserve?: boolean;
    },
  ) {
    if (!body?.projectId || !body.sessionId) throw new BadRequestException('Choose a conversation');
    const patch: ConversationRoute = {};
    for (const key of ['lockedAccount', 'nextAccount'] as const)
      if (key in body) {
        if (body[key] !== null && typeof body[key] !== 'string')
          throw new BadRequestException('Invalid account');
        patch[key] = body[key] || undefined;
      }
    if ('useReserve' in body) {
      if (typeof body.useReserve !== 'boolean') throw new BadRequestException('Invalid reserve preference');
      patch.useReserve = body.useReserve;
    }
    try {
      return this.manager.configureConversationRoute(body.projectId, body.sessionId, patch);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  @Post('accounts/capacity')
  @HttpCode(200)
  accountCapacity(@Body() body: { name: string; maxConcurrent: number; reservePercent: number }) {
    try {
      this.manager.setAccountCapacity(body.name, body.maxConcurrent, body.reservePercent);
      return { ok: true };
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  @Get('accounts/health')
  async accountHealth(@Query('model') model?: string) {
    const rows = await this.accounts();
    return accountHealth(rows as Parameters<typeof accountHealth>[0], this.manager.accountLoads(), model);
  }
  @Get('routing/handoff')
  handoffPreview(@Query('projectId') pid: string, @Query('sessionId') sid: string) {
    const route = this.routingPreview(pid, sid);
    const rows = this.conversationHistory(pid, sid, '60')
      .filter((x) => x.role === 'user' || x.role === 'assistant')
      .slice(-12);
    const store = new ArtifactStore(this.stateDir, () => []),
      artifacts = store.list().filter((x) => x.projectId === pid && x.sessionId === sid);
    const context = [
      'Recent source messages (excerpts, not a summary):',
      ...rows.map((x) => x.role.toUpperCase() + ': ' + x.text.slice(0, 2200)),
      artifacts.length
        ? 'Result references:\n' +
          artifacts
            .slice(0, 12)
            .map(
              (x) =>
                x.title +
                (x.url ? ' — ' + x.url : store.fileFor(x.id) ? ' — ' + store.fileFor(x.id)!.path : '') +
                (x.summary ? ' — ' + x.summary : ''),
            )
            .join('\n')
        : '',
    ].join('\n\n');
    const memories = Object.fromEntries(
      (['claude', 'codex'] as const).map((provider) => {
        const selected = this.manager.memory().context(
          pid,
          '',
          provider,
          rows
            .map((x) => x.text)
            .join(' ')
            .slice(-12000),
        );
        return [
          provider,
          selected.items.map((item) => ({ ...item, content: this.manager.memory().get(item.id)!.content })),
        ];
      }),
    );
    return {
      memories,
      sourceProvider: route.provider,
      context,
      providers: [
        ...new Set(
          AccountRegistry.load(join(this.stateDir, 'accounts.json'))
            .list()
            .map((x) => x.provider),
        ),
      ].filter((p) => p !== route.provider),
    };
  }
  @Post('routing/handoff')
  @HttpCode(200)
  handoff(
    @Body()
    body: {
      projectId: string;
      sessionId: string;
      provider: ProviderId;
      context: string;
      instruction: string;
      requestId: string;
    },
  ) {
    if (
      !body ||
      !['claude', 'codex'].includes(body.provider) ||
      typeof body.context !== 'string' ||
      !body.context.trim() ||
      body.context.length > 50000 ||
      typeof body.instruction !== 'string' ||
      !body.instruction.trim() ||
      body.instruction.length > 10000
    )
      throw new BadRequestException('Choose a provider, context, and next instruction');
    try {
      return this.deliveries.run(body, () => ({
        sessionId: this.manager.startProviderHandoff(
          body.projectId,
          body.sessionId,
          body.provider,
          body.context,
          body.instruction,
        ),
      }));
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  @Get('accounts/routing')
  accountRouting() { return this.manager.accountRouting(); }

  @Post('accounts/routing')
  @HttpCode(200)
  setAccountRouting(@Body() body: { provider?: string; enabled?: boolean; strategy?: RoutingStrategy; order?: string[]; allowCredits?: boolean }) {
    if (!body || !['claude', 'codex'].includes(body.provider || '')) throw new BadRequestException('Unknown provider');
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new BadRequestException('enabled must be boolean');
    if (body.allowCredits !== undefined && typeof body.allowCredits !== 'boolean') throw new BadRequestException('allowCredits must be boolean');
    if (body.strategy !== undefined && !ROUTING_STRATEGIES.includes(body.strategy)) throw new BadRequestException('Unknown routing strategy');
    if (body.order !== undefined && (!Array.isArray(body.order) || body.order.some(n => typeof n !== 'string'))) throw new BadRequestException('order must be an account list');
    if (body.enabled === undefined && body.strategy === undefined && body.order === undefined && body.allowCredits === undefined) throw new BadRequestException('Routing preference required');
    if (body.enabled !== undefined && (body.strategy !== undefined || body.order !== undefined)) throw new BadRequestException('Send a policy or an automatic-switch setting, not both');
    try { this.manager.setAccountRouting(body.provider as ProviderId, body.enabled, body.strategy, body.order, body.allowCredits); }
    catch (err) { throw new BadRequestException((err as Error).message); }
    return this.manager.accountRouting();
  }

  @Post('accounts/paused')
  @HttpCode(200)
  setAccountPaused(@Body() body: { name?: string; paused?: boolean }) {
    if (!body?.name || typeof body.paused !== 'boolean') throw new BadRequestException('name and paused required');
    try { this.manager.setAccountPaused(body.name, body.paused); return { ok: true }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  @Post('accounts/label')
  @HttpCode(200)
  setAccountLabel(@Body() body: { name?: string; label?: string }) {
    if (typeof body?.name !== 'string' || !body.name || typeof body.label !== 'string') throw new BadRequestException('name and label required');
    try { this.manager.setAccountLabel(body.name, body.label); return { ok: true }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** Models each provider offers for the accounts actually configured here —
   *  read from the provider's own catalog (Codex caches one per account), so
   *  the composer's picker shows real, current ids rather than a hardcoded set.
   *  ALL of a provider's accounts feed the list: a turn may fail over to any of
   *  them, and taking the first account's cache alone hid gpt-6-astra behind an
   *  account whose token was revoked before the model shipped.
   *  Shape: { codex: [{slug,label,…}] }. Providers with no catalog are omitted. */
  @Get('models')
  models(): Record<string, unknown[]> {
    let registry: AccountRegistry;
    try {
      registry = AccountRegistry.load(join(this.stateDir, 'accounts.json'));
    } catch {
      return {};
    }
    const dirsByProvider = new Map<ProviderId, string[]>();
    for (const acct of registry.list()) {
      const dirs = dirsByProvider.get(acct.provider) ?? [];
      dirs.push(acct.configDir);
      dirsByProvider.set(acct.provider, dirs);
    }
    const out: Record<string, unknown[]> = {};
    for (const [provider, dirs] of dirsByProvider) {
      const adapter = getAdapter(provider);
      if (!adapter.listModels) continue;
      // Config dirs are paths: the panel gets account names instead.
      const names = new Map(registry.list().map((a) => [a.configDir, a.name]));
      const models = adapter.listModels(dirs).map((m) => m.tiers ? { ...m, tiers: m.tiers.map(({ configDirs, ...t }) => ({ ...t, accounts: configDirs.map((d) => names.get(d) ?? d) })) } : m);
      if (models.length) out[provider] = models;
    }
    return out;
  }

  @Post('switch')
  @HttpCode(200)
  switch(@Body() body: { projectId?: string; sessionId?: string; account?: string; force?: boolean }): { switched: boolean } {
    try {
    if (!this.manager.forceSwitch(body?.projectId, body?.sessionId, body?.account, body?.force === true)) {
      throw new ConflictException(body?.account ? 'no running turn to switch, or it is already on that account' : 'no session running');
    }
    return { switched: true };
    }catch(e){if(e instanceof ConflictException)throw e;throw new BadRequestException((e as Error).message);}
  }

  /** Choose which account the next message uses (when idle). `force: true`
   *  clears a still-'limited' account's mark first — for when the user has
   *  confirmed the limit already reset in reality (see SessionManager.setActiveAccount). */
  @Post('accounts/active')
  @HttpCode(200)
  setActiveAccount(@Body() body: { name?: string; force?: boolean }): { ok: boolean } {
    if (!body?.name) throw new BadRequestException('name required');
    try {
      this.manager.setActiveAccount(body.name, body.force === true);
      return { ok: true };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  // ---- account onboarding / removal ----
  // With a `name`, this re-authenticates that EXISTING account in place (the CLI
  // reported "Not logged in" for it); without one, it onboards a brand-new account.
  @Post('accounts/login/start')
  @HttpCode(200)
  async accountLoginStart(@Body() body: { name?: string }): Promise<{ loginId: string; url: string }> {
    try {
      return body?.name ? await this.manager.startAccountRelogin(body.name) : await this.manager.startAccountLogin();
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('accounts/login/submit')
  @HttpCode(200)
  async accountLoginSubmit(@Body() body: { loginId?: string; code?: string }): Promise<{ name: string; email?: string; displayName?: string }> {
    if (!body?.loginId || !body?.code) throw new BadRequestException('loginId and code required');
    try {
      return await this.manager.submitAccountLoginCode(body.loginId, body.code);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('accounts/login/cancel')
  @HttpCode(200)
  accountLoginCancel(@Body() body: { loginId?: string }): { ok: boolean } {
    if (body?.loginId) this.manager.cancelAccountLogin(body.loginId);
    return { ok: true };
  }

  /** Start an in-panel ChatGPT (Codex) device-auth login → { loginId, url, code }.
   *  The user opens `url`, enters `code`, and the panel polls .../login/status. */
  @Post('accounts/codex/login/start')
  @HttpCode(200)
  async codexLoginStart(): Promise<unknown> {
    try {
      return await this.manager.startCodexLogin();
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  /** Poll a Codex device-auth login; { done, account? } once auth.json lands. */
  @Post('accounts/codex/login/status')
  @HttpCode(200)
  codexLoginStatus(@Body() body: { loginId?: string }): unknown {
    if (!body?.loginId) throw new BadRequestException('loginId required');
    try {
      return this.manager.codexLoginStatus(body.loginId);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('accounts/codex/login/cancel')
  @HttpCode(200)
  codexLoginCancel(@Body() body: { loginId?: string }): { ok: boolean } {
    if (body?.loginId) this.manager.cancelCodexLogin(body.loginId);
    return { ok: true };
  }

  /** Register an already-authenticated Codex account by its CODEX_HOME path
   *  (advanced: for a login done on the host rather than in-panel). */
  @Post('accounts/codex/register')
  @HttpCode(200)
  registerCodexAccount(@Body() body: { codexHome?: string }): unknown {
    if (!body?.codexHome) throw new BadRequestException('codexHome required');
    try {
      return this.manager.registerCodexAccount(body.codexHome);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('accounts/remove')
  @HttpCode(200)
  accountRemove(@Body() body: { name?: string }): { removed: boolean } {
    if (!body?.name) throw new BadRequestException('name required');
    try {
      this.manager.removeAccount(body.name);
      return { removed: true };
    } catch (err) {
      if (err instanceof BusyError) throw new ConflictException('stop the running turn before removing an account');
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('sessions/current/stop')
  @HttpCode(200)
  stop(@Body() body: { projectId?: string; sessionId?: string }): { stopped: boolean } {
    // Stop targets the named conversation; a sibling conversation running in the
    // same project keeps going.
    if (body?.sessionId && !this.manager.isSessionRunning(body.sessionId)) {
      throw new ConflictException('no turn running in this conversation');
    }
    if (!this.manager.stopTurn(body?.projectId, body?.sessionId)) throw new ConflictException('no turn running there');
    return { stopped: true };
  }

  @Get('autopilot')
  autopilot(): unknown {
    return this.manager.autopilotStatus();
  }

  @Post('autopilot')
  @HttpCode(200)
  setAutopilot(@Body() body: { projectId?: string; sessionId?: string; count?: number; prompt?: string; stopPhrase?: string; instruction?: string }): { ok: boolean } {
    if (!body?.projectId || !body?.sessionId || !body?.count) throw new BadRequestException('projectId, sessionId and count required');
    if (body.instruction !== undefined && typeof body.instruction !== 'string') throw new BadRequestException('instruction must be a string');
    try {
      this.manager.setAutopilot(body.projectId, body.sessionId, { count: body.count, prompt: body.prompt, stopPhrase: body.stopPhrase, instruction: body.instruction });
      return { ok: true };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('autopilot/instruction')
  @HttpCode(200)
  setAutopilotInstruction(@Body() body: { projectId?: string; sessionId?: string; instruction?: string }): { ok: boolean } {
    if (!body?.projectId || !body?.sessionId || typeof body.instruction !== 'string') throw new BadRequestException('projectId, sessionId and instruction required');
    if (!this.manager.setAutopilotInstruction(body.projectId, body.sessionId, body.instruction)) throw new ConflictException('no autopilot armed in this conversation');
    return { ok: true };
  }

  @Get('autopilot/last')
  autopilotLast(@Query('projectId') projectId: string, @Query('sessionId') sessionId: string): unknown {
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    return this.manager.autopilotLast(projectId, sessionId);
  }

  @Post('autopilot/stop')
  @HttpCode(200)
  stopAutopilot(@Body() body: { sessionId?: string }): { ok: boolean } {
    if (!body?.sessionId) throw new BadRequestException('sessionId required');
    this.manager.stopAutopilot(body.sessionId);
    return { ok: true };
  }

  // ---- auth / passkeys ----
  @Get('auth/status')
  authStatus(): { authed: boolean } {
    return { authed: true }; // reaching this (past the guard) means authenticated
  }

  @Post('auth/logout')
  @HttpCode(200)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): { ok: boolean } {
    const sid = readCookie(req.headers.cookie, 'x056_session');
    if (sid) this.sessionStore.destroy(sid);
    res.clearCookie('x056_session', { path: '/' });
    return { ok: true };
  }

  @Public()
  @Get('auth/passkey/available')
  passkeyAvailable(): { available: boolean } {
    return { available: this.webauthn.hasAny() };
  }

  @Post('auth/passkey/register/options')
  @HttpCode(200)
  async registerOptions(@Req() req: Request): Promise<unknown> {
    const { rpID, origin } = this.rp(req);
    return this.webauthn.registrationOptions(rpID, origin);
  }

  @Post('auth/passkey/register/verify')
  @HttpCode(200)
  async registerVerify(@Body() body: { flowId?: string; response?: RegistrationResponseJSON; label?: string }): Promise<{ ok: boolean }> {
    if (!body?.flowId || !body?.response) throw new BadRequestException('flowId and response required');
    const ok = await this.webauthn.verifyRegistration(body.flowId, body.response, body.label ?? '');
    if (!ok) throw new BadRequestException('passkey registration failed');
    return { ok: true };
  }

  @Public()
  @Post('auth/passkey/auth/options')
  @HttpCode(200)
  async authOptions(@Req() req: Request): Promise<unknown> {
    const { rpID, origin } = this.rp(req);
    return this.webauthn.authenticationOptions(rpID, origin);
  }

  @Public()
  @Post('auth/passkey/auth/verify')
  @HttpCode(200)
  async authVerify(
    @Body() body: { flowId?: string; response?: AuthenticationResponseJSON },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: boolean }> {
    if (!body?.flowId || !body?.response) throw new BadRequestException('flowId and response required');
    const ok = await this.webauthn.verifyAuthentication(body.flowId, body.response);
    if (!ok) throw new BadRequestException('passkey login failed');
    this.setSessionCookie(req, res); // logged in — issue a session
    return { ok: true };
  }

  @Get('auth/passkey/list')
  passkeyList(): unknown {
    return this.webauthn.list();
  }

  @Post('auth/passkey/remove')
  @HttpCode(200)
  passkeyRemove(@Body() body: { id?: string }): { ok: boolean } {
    if (!body?.id) throw new BadRequestException('id required');
    this.webauthn.remove(body.id);
    return { ok: true };
  }

  @Get('messages/status')
  messageStatus(@Query('requestId') id:string){return this.deliveries.get(id)||{status:'not_received'};}
  @Post('queue/reorder')
  reorderQueue(@Body() body:{projectId:string;ids:string[]}){try{if(!Array.isArray(body.ids))throw new Error('Queue order required');this.manager.reorderQueue(body.projectId,body.ids);return {ok:true};}catch(e){throw new BadRequestException((e as Error).message);}}
  /** Conversations and delegates waiting to continue after a usage limit (read-only). */
  @Get('limit-resume')
  limitResume(): unknown {
    return { records: this.manager.limitResumeList() };
  }

  @Get('queue')
  queue(): unknown {
    const projects = this.manager.listProjects().projects;
    return Object.fromEntries(Object.entries(this.manager.queues()).map(([projectId, items]) =>
      [projectId, items.map(item => ({ ...item, ...this.automationTarget(projects, projectId, item.sessionId), source: 'gateway' }))]));
  }

  @Post('queue')
  @HttpCode(200)
  enqueue(@Body() body: SendBody): {queued:boolean;id:string;sessionId?:string}|DeliveryReceipt {
    if(body.requestId)return this.deliveryOnce(body,()=>this.enqueueInternal(body));
    return this.enqueueInternal(body);
  }
  private enqueueInternal(body:SendBody):{queued:boolean;id:string;sessionId?:string} {
    if (!body?.projectId) throw new BadRequestException('projectId required');
    if (!body?.prompt && !hasAttachments(body)) throw new BadRequestException('prompt or attachment required');
    try {
      if (body.sessionId) {
        this.manager.clearSelfQueueStreak(body.sessionId);
        this.manager.clearRelayChain(body.sessionId);
      }
      if(body.sessionId&&!this.manager.listConversations(body.projectId).some(c=>c.sessionId===body.sessionId))throw new BadRequestException('Conversation not found');
      const attachmentPrompt = hasAttachments(body) ? this.composePrompt({ ...body, prompt: '', interactive: false }).prompt : undefined;
      const prompt = body.prompt ?? '';
      const item = this.manager.enqueue(body.projectId, { text: prompt, attachmentPrompt, fileRefs: body.fileRefs, model: body.model, effort: body.effort, speed: body.speed, account:body.account, useReserve:body.useReserve, sessionId: body.sessionId, notBefore: body.notBefore, afterSessionId: body.afterSessionId, paused: body.paused, requestId: body.requestId, ...answersQuestionAt(body) });
      return { queued: true, id: item.id, sessionId:item.sessionId };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  /**
   * Steer a prompt into a conversation's live turn or background work. Falls
   * back to the queue when there is no live process, so a message the operator
   * typed is never lost -- the response says which happened.
   */
  @Post('steer')
  @HttpCode(200)
  async steer(@Body() body: SendBody): Promise<{steered:boolean;queued:boolean;id?:string}|DeliveryReceipt> {
    // Steering cannot carry attachment references. Keep the entire message together.
    if (hasAttachments(body)) {
      const queue = () => ({ ...this.enqueueInternal(body), steered: false });
      return body.requestId ? this.deliveryOnce(body, queue) : queue();
    }
    // No gateway turn to steer into (the conversation is working in the
    // background, or has just gone idle): the message becomes a tracked turn
    // on the same process. Injected bare, it ran as a turn nothing tracked:
    // no Stop, no reply attributed, and the "done" state stayed up.
    const startTurn = () => ({ ...this.continueSessionInternal(body), started: true, steered: false, queued: false });
    const idle = () => !!body.projectId && !!body.sessionId && !this.manager.isSessionRunning(body.sessionId);
    if(body.requestId)return this.deliveryOnceAsync(body,async()=>{if(idle())return startTurn();if(body.projectId&&body.sessionId&&body.prompt&&await this.manager.steerSession(body.projectId,body.sessionId,body.prompt,answersQuestionAt(body)))return {steered:true,queued:false,sessionId:body.sessionId};return {...this.enqueueInternal(body),steered:false};});
    if (!body?.projectId) throw new BadRequestException('projectId required');
    if (!body?.sessionId) throw new BadRequestException('sessionId required');
    if (!body?.prompt) throw new BadRequestException('prompt required');
    if (idle()) {
      try { return startTurn(); } catch (err) { if (!(err instanceof ConflictException)) throw err; /* a turn began meanwhile: steer into it */ }
    }
    if (await this.manager.steerSession(body.projectId, body.sessionId, body.prompt, answersQuestionAt(body))) {
      return { steered: true, queued: false };
    }
    try {
      // The fallback is the SAME human message, so it must reset the same
      // brakes the success path does -- otherwise a steer that happened to miss
      // a live process gets refused by a relay bound meant for AI senders.
      this.manager.clearSelfQueueStreak(body.sessionId);
      this.manager.clearRelayChain(body.sessionId);
      const item = this.manager.enqueue(body.projectId, {
        text: body.prompt, model: body.model, effort: body.effort, speed: body.speed, account:body.account, useReserve:body.useReserve, sessionId: body.sessionId, ...answersQuestionAt(body),
      });
      return { steered: false, queued: true, id: item.id };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('queue/edit')
  @HttpCode(200)
  editQueue(@Body() body: { projectId?: string; id?: string; prompt?: string; model?: string; effort?: string; speed?: string; notBefore?:number; afterSessionId?:string; paused?:boolean }): { ok: boolean } {
    if (!body?.projectId || !body?.id) throw new BadRequestException('projectId and id required');
    try{this.manager.editQueueItem(body.projectId, body.id, { text: body.prompt, model: body.model, effort: body.effort, speed: body.speed, notBefore:body.notBefore, afterSessionId:body.afterSessionId, paused:body.paused });}catch(e){throw new BadRequestException((e as Error).message);}
    return { ok: true };
  }

  @Post('queue/remove')
  @HttpCode(200)
  removeQueue(@Body() body: { projectId?: string; id?: string }): { ok: boolean } {
    if (!body?.projectId || !body?.id) throw new BadRequestException('projectId and id required');
    this.manager.removeQueueItem(body.projectId, body.id);
    return { ok: true };
  }

  @Get('settings')
  settings(): unknown {
    return this.manager.getSettings();
  }

  @Post('settings/mcp-send-mode')
  @HttpCode(200)
  setMcpSendMode(@Body() body: { mode?: string }): { ok: boolean; mode: 'approval' | 'auto' } {
    const mode = body?.mode === 'auto' ? 'auto' : body?.mode === 'approval' ? 'approval' : null;
    if (!mode) throw new BadRequestException("mode must be 'approval' or 'auto'");
    this.manager.setMcpSendMode(mode);
    return { ok: true, mode };
  }

  @Post('settings/model-effort')
  @HttpCode(200)
  setModelEffort(@Body() body: { modelEffort?: Record<string, string> }): { ok: boolean } {
    if (!body || typeof body.modelEffort !== 'object' || body.modelEffort === null) {
      throw new BadRequestException('modelEffort required');
    }
    this.manager.setModelEffortDefaults(body.modelEffort);
    return { ok: true };
  }

  @Get('push/config')
  pushConfig(): { enabled: boolean; publicKey: string } {
    return { enabled: true, publicKey: this.push.publicKey };
  }

  @Post('push/subscribe')
  @HttpCode(200)
  pushSubscribe(@Body() body: { subscription?: PushSubscription }): { ok: boolean } {
    if (!body?.subscription?.endpoint) throw new BadRequestException('subscription required');
    try {
      this.push.add(body.subscription);
      return { ok: true };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('push/unsubscribe')
  @HttpCode(200)
  pushUnsubscribe(@Body() body: { endpoint?: string }): { ok: boolean } {
    if (body?.endpoint) this.push.remove(body.endpoint);
    return { ok: true };
  }

  /** This device's notification settings, keyed by its push endpoint. */
  @Get('push/settings')
  pushSettings(@Query('endpoint') endpoint?: string): DeviceSettings & { subscribed: boolean } {
    if (!endpoint) throw new BadRequestException('endpoint required');
    return { ...this.push.settings(endpoint), subscribed: this.push.subscribed(endpoint) };
  }

  @Post('push/settings')
  @HttpCode(200)
  savePushSettings(@Body() body: { endpoint?: string; settings?: Partial<DeviceSettings> }): DeviceSettings {
    if (!body?.endpoint || typeof body.endpoint !== 'string') throw new BadRequestException('endpoint required');
    try { return this.push.saveSettings(body.endpoint, body.settings ?? {}); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** A test push to THIS device only. */
  @Post('push/test')
  @HttpCode(200)
  async pushTest(@Body() body: { endpoint?: string }): Promise<{ sent: boolean }> {
    if (!body?.endpoint) throw new BadRequestException('endpoint required');
    const sent = await this.push.test(body.endpoint);
    if (!sent) throw new BadRequestException('This device is not subscribed to notifications');
    return { sent };
  }

  /** Read and unread for every conversation, shared by web and phone. */
  @Get('conversations/read-state')
  readStateList(): { items: ReturnType<ReadState['list']> } {
    return { items: this.reads().list() };
  }

  @Post('conversations/read')
  @HttpCode(200)
  markRead(@Body() body: { projectId?: string; sessionId?: string }): { ok: boolean; item: ReturnType<ReadState['view']> } {
    const { projectId, sessionId } = this.conversationRef(body);
    return { ok: true, item: this.reads().read(projectId, sessionId) };
  }

  @Post('conversations/unread')
  @HttpCode(200)
  markUnread(@Body() body: { projectId?: string; sessionId?: string }): { ok: boolean; item: ReturnType<ReadState['view']> } {
    const { projectId, sessionId } = this.conversationRef(body);
    return { ok: true, item: this.reads().unread(projectId, sessionId) };
  }

  /** Everything unread, or one project's conversations, or the keys named. */
  @Post('conversations/read-all')
  @HttpCode(200)
  markAllRead(@Body() body: { projectId?: string; keys?: string[] }): { ok: boolean; count: number } {
    let keys: string[] | undefined;
    if (Array.isArray(body?.keys)) keys = body.keys.filter((k): k is string => typeof k === 'string' && k.includes('::')).slice(0, 5000);
    else if (typeof body?.projectId === 'string' && body.projectId) keys = this.manager.listConversations(body.projectId).map((c) => ReadState.key(body.projectId!, c.sessionId));
    return { ok: true, count: this.reads().readAll(keys) };
  }

  private reads(): ReadState {
    if (!this.readState) throw new BadRequestException('Read state is not available');
    return this.readState;
  }

  private conversationRef(body: { projectId?: string; sessionId?: string }): { projectId: string; sessionId: string } {
    const projectId = typeof body?.projectId === 'string' ? body.projectId : '';
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
    if (!projectId || !sessionId) throw new BadRequestException('projectId and sessionId required');
    return { projectId, sessionId };
  }

  /** An open panel says what it has on screen (every 15 s while visible),
   *  so pushes skip the conversation you are reading and, for anything not
   *  urgent, the devices you are not at. */
  @Post('presence')
  @HttpCode(200)
  reportPresence(@Body() body: PresenceReport): { ok: boolean } {
    try { this.presence.update(body); return { ok: true }; }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  /** The native iOS app: register its APNs device token. `env` is the APNs host
   *  the build talks to (Xcode Debug = sandbox, TestFlight = production). */
  @Get('push/apns')
  apnsStatus(): ReturnType<ApnsService['status']> | { configured: false; devices: [] } {
    return this.push.apns?.status() ?? { configured: false, devices: [] };
  }

  @Post('push/apns/register')
  @HttpCode(200)
  apnsRegister(@Body() body: { token?: string; env?: ApnsEnv; name?: string }): { ok: boolean; configured: boolean } {
    if (!this.push.apns) throw new BadRequestException('APNs is not available');
    try {
      this.push.apns.register(String(body?.token ?? ''), body?.env ?? 'production', typeof body?.name === 'string' ? body.name : undefined);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
    return { ok: true, configured: this.push.apns.configured };
  }

  @Post('push/apns/unregister')
  @HttpCode(200)
  apnsUnregister(@Body() body: { token?: string }): { ok: boolean } {
    if (body?.token) this.push.apns?.unregister(body.token);
    return { ok: true };
  }

  /** Install the APNs auth key (.p8) once. Written 0600 to state/secrets and never
   *  returned by any route. */
  @Post('push/apns/config')
  @HttpCode(200)
  apnsConfig(@Body() body: ApnsConfig): { ok: boolean; configured: boolean } {
    if (!this.push.apns) throw new BadRequestException('APNs is not available');
    try {
      this.push.apns.setConfig(body);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
    return { ok: true, configured: true };
  }

  /** Send one test banner and report what APNs said: to the iPhone whose
   *  `token` is given, else to every registered one. */
  @Post('push/apns/test')
  @HttpCode(200)
  async apnsTest(@Body() body?: { token?: string }): Promise<{ configured: boolean; results: Awaited<ReturnType<ApnsService['send']>> }> {
    if (!this.push.apns?.configured) return { configured: false, results: [] };
    const only = typeof body?.token === 'string' && body.token ? [body.token] : undefined;
    const results = await this.push.apns.send({ title: 'x056 test notification', body: 'Notifications reach this iPhone.', kind: 'test', tag: 'x056-test' }, only);
    return { configured: true, results };
  }

  /** A Live Activity the iOS app started: its push token, so the gateway can
   *  keep the Lock Screen current while the phone is locked. */
  @Post('push/apns/activity')
  @HttpCode(200)
  apnsActivity(@Body() body: { token?: string; env?: ApnsEnv; projectId?: string; sessionId?: string; content?: Partial<TurnContent> }): { ok: boolean } {
    if (!this.liveActivities) throw new BadRequestException('Live Activities are not available');
    const { projectId, sessionId } = this.conversationRef(body ?? {});
    try {
      this.liveActivities.register({ ...body, projectId, sessionId });
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
    return { ok: true };
  }

  @Post('push/apns/activity/end')
  @HttpCode(200)
  apnsActivityEnd(@Body() body: { token?: string }): { ok: boolean } {
    if (body?.token) this.liveActivities?.unregister(body.token);
    return { ok: true };
  }

  /**
   * Proxy one code-graph / memory-wiki query to the knowledge service.
   *
   * Exists so the MCP tools work over BOTH transports without either of them
   * knowing the service URL or holding its token: the gateway keeps the
   * credential and the dind-only address server-side. An external client
   * (Claude Desktop) reaches this through the gateway's normal auth.
   */
  @Post('codegraph/call')
  @HttpCode(200)
  async codegraphCall(@Body() body: { tool?: string; args?: Record<string, unknown> }) {
    const tool = typeof body?.tool === 'string' ? body.tool : '';
    if (!tool) throw new BadRequestException('tool is required');
    if (!this.codegraph.enabled) throw new ConflictException('code graph is not configured on this gateway');
    try {
      return { data: await this.codegraph.call(tool, body?.args ?? {}) };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  /**
   * Save a memory into a project, from an external MCP client.
   *
   * The caller names a project by ID, never a path — the cwd is resolved here
   * from the registry, so an unknown project is a 400 rather than a new
   * directory somewhere on disk.
   */
  @Post('memories/save')
  @HttpCode(200)
  saveMemory(@Body() body: { projectId?: string; name?: string; description?: string; content?: string; source?: string }) {
    const projectId = typeof body?.projectId === 'string' ? body.projectId : '';
    const proj = this.manager.listProjects().projects.find((p) => p.id === projectId);
    if (!proj) throw new BadRequestException('unknown projectId — use list_projects');
    try {
      const name = body?.name || 'Saved memory',
        content = cleanMemorySource(body?.content || '');
      const source = this.manager
        .memory()
        .ingest({
          key: 'external:' + projectId + ':' + name,
          kind: 'document',
          projectId,
          title: name,
          content,
          at: Date.now(),
          ref: body.source || 'external MCP client',
        }).source;
      const saved = this.manager
        .memory()
        .proposeSource(source.id, { summary: body.description || '' }, body.source || 'external MCP client');
      return {
        id: saved.entry.id,
        file: saved.entry.id,
        accounts: [],
        existed: saved.existed,
        status: saved.entry.status,
        shared: true,
      };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  /** What the fleet collectively has, and which accounts lag behind it. */
  @Get('accounts/baseline')
  accountBaseline(): unknown {
    return { plan: this.provisioner.plan(), adhd: this.provisioner.flagState('.i-have-adhd-always') };
  }

  /** Re-apply the fleet baseline to one account (or every account). */
  @Post('accounts/provision')
  @HttpCode(200)
  async provisionAccount(@Body() body: { account?: string }) {
    const accounts = AccountRegistry.load(join(this.stateDir, 'accounts.json'))
      .list()
      .filter((a) => !body?.account || a.name === body.account);
    if (!accounts.length) throw new BadRequestException('no matching account');
    const results = [];
    for (const a of accounts) results.push(await this.provisioner.provision({ name: a.name, configDir: a.configDir, provider: a.provider }));
    return { results };
  }

  /**
   * Toggle an opt-in flag file across EVERY Claude account.
   *
   * The i-have-adhd hook resolves its flag through $CLAUDE_CONFIG_DIR, which is
   * per-account — so setting it on one account makes always-on fire only when
   * failover happens to land there, which reads as "randomly broken".
   */
  @Post('accounts/flag')
  @HttpCode(200)
  setAccountFlag(@Body() body: { flag?: string; on?: boolean }) {
    if (typeof body?.flag !== 'string') throw new BadRequestException('flag is required');
    try {
      const res = this.provisioner.setFlag(body.flag, !!body.on);
      return { ...res, state: this.provisioner.flagState(body.flag) };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  /**
   * Queue a message from a conversation to ITSELF, delivered when its current
   * turn ends. Identity comes from the per-turn MCP config, not the request, so
   * a caller cannot claim to be a conversation it is not.
   */
  @Post('queue/self')
  @HttpCode(200)
  queueSelf(@Body() body: { projectId?: string; sessionId?: string; prompt?: string }) {
    if (!body?.projectId || !body?.sessionId) throw new BadRequestException('projectId and sessionId required');
    if (!body?.prompt?.trim()) throw new BadRequestException('prompt required');
    try {
      return this.manager.queueSelfMessage(body.projectId, body.sessionId, body.prompt);
    } catch (err) {
      throw new ConflictException((err as Error).message);
    }
  }

  // ---- prompt templates: saved snippets the composer inserts at the caret ----

  @Get('templates')
  listTemplates(): unknown {
    return { templates: this.templates.list() };
  }

  @Post('templates')
  @HttpCode(200)
  addTemplate(@Body() body: { name?: string; body?: string }) {
    try { return this.templates.add({ name: body?.name, body: body?.body }); }
    catch (err) { throw new BadRequestException((err as Error).message); }
  }

  @Post('templates/update')
  @HttpCode(200)
  updateTemplate(@Body() body: { id?: string; name?: string; body?: string }) {
    if (!body?.id) throw new BadRequestException('id required');
    try {
      const t = this.templates.update(body.id, { name: body.name, body: body.body });
      if (!t) throw new BadRequestException('unknown template');
      return t;
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('templates/remove')
  @HttpCode(200)
  removeTemplate(@Body() body: { id?: string }): { ok: boolean } {
    if (!body?.id) throw new BadRequestException('id required');
    return { ok: this.templates.remove(body.id) };
  }

  /** Record that a template was inserted, so the picker can rank by use. */
  @Post('templates/used')
  @HttpCode(200)
  usedTemplate(@Body() body: { id?: string }): { ok: boolean } {
    if (!body?.id) throw new BadRequestException('id required');
    return { ok: !!this.templates.used(body.id) };
  }

  @Get('automations/session-timers')
  sessionTimers(): Promise<unknown> {
    if (this.sessionTimerPending) return this.sessionTimerPending;
    if (this.sessionTimerSnapshot && Date.now() - this.sessionTimerSnapshot.at < 10_000) return Promise.resolve(this.sessionTimerSnapshot.value);
    this.sessionTimerPending = (async () => {
      const projects = this.manager.listProjects().projects;
      const accounts = AccountRegistry.load(join(this.stateDir, 'accounts.json')).list();
      const files = transcriptIndex(accounts.filter(a => a.provider === 'claude').map(a => a.configDir));
      const jobs = [], warnings = [];
      for (const project of projects) for (const conversation of project.conversations || []) {
        // Include old Claude transcripts even if the project's default provider changed.
        const file = files.get(conversation.providerSessionId || conversation.sessionId);
        if (!file) continue;
        try {
          const found = await this.sessionTimerReader.read(file);
          jobs.push(...found.jobs.map(job => ({ ...job, projectId: project.id, sessionId: conversation.sessionId })));
          if (found.incomplete) warnings.push({ projectId: project.id, sessionId: conversation.sessionId, message: 'Some oversized transcript records could not be checked.' });
        } catch {
          warnings.push({ projectId: project.id, sessionId: conversation.sessionId, message: 'Conversation timer history could not be read.' });
        }
      }
      const value = { jobs, warnings };
      this.sessionTimerSnapshot = { at: Date.now(), value };
      return value;
    })().finally(() => { this.sessionTimerPending = undefined; });
    return this.sessionTimerPending;
  }

  @Get('cron')
  listCron(): unknown {
    const projects = this.manager.listProjects().projects;
    return { jobs: this.cron.list().map(job => { const target = this.automationTarget(projects, job.projectId, job.sessionId); return { ...job, ...target, ...(job.choice && !job.sessionId && target.provider ? { provider: job.choice.provider } : {}), source: 'gateway' }; }), defaultTz: this.cron.defaultTimezone };
  }

  private automationTarget(projects: Project[], projectId: string, sessionId?: string) {
    const project = projects.find(p => p.id === projectId);
    const conversation = project?.conversations?.find(c => c.sessionId === sessionId);
    // A project's default only applies to NEW conversations. Legacy conversations are Claude.
    const provider = !project || (sessionId && !conversation) ? null :
      conversation ? conversation.provider ?? 'claude' : project.provider ?? 'claude';
    return { provider, projectName: project?.name ?? 'Project unavailable', conversationTitle: conversation?.title ?? (sessionId ? 'Conversation unavailable' : 'New conversation each run') };
  }

  @Post('cron')
  @HttpCode(200)
  addCron(@Body() body: { schedule?: string; projectId?: string; sessionId?: string; prompt?: string; tz?: string; label?: string; createdBy?: string; once?: boolean; provider?: string; model?: string; effort?: string; team?: boolean; title?: string }) {
    // A job with no target conversation starts a NEW one on its first run, so
    // it must name what that conversation runs with (owner, 2026-10-28), the
    // same as send_message, title included (2026-11-04). This route is MCP-only (the panel only lists).
    let choice: CronChoice | undefined;
    if (body?.projectId && this.manager.createsConversation(body.projectId, body.sessionId)) {
      if (!this.manager.listProjects().projects.some((p) => p.id === body.projectId)) throw new BadRequestException('unknown project');
      choice = this.manager.requireNewConversationChoice({ provider: body.provider, model: body.model, effort: body.effort, team: body.team, title: body.title });
    }
    try {
      return this.cron.add({
        schedule: body?.schedule ?? '',
        projectId: body?.projectId ?? '',
        sessionId: body?.sessionId,
        prompt: body?.prompt ?? '',
        tz: body?.tz,
        label: body?.label,
        once: body?.once,
        createdBy: body?.createdBy,
        ...(choice ? { choice } : {}),
      });
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('cron/remove')
  @HttpCode(200)
  removeCron(@Body() body: { id?: string }): { ok: boolean } {
    if (!body?.id) throw new BadRequestException('id required');
    return { ok: this.cron.remove(body.id) };
  }

  @Post('cron/enabled')
  @HttpCode(200)
  setCronEnabled(@Body() body: { id?: string; enabled?: boolean; reviewedOperationId?: string }) {
    if (!body?.id) throw new BadRequestException('id required');
    const job = this.cron.setEnabled(body.id, !!body.enabled, body.reviewedOperationId);
    if (!job) throw new BadRequestException('unknown job id');
    return job;
  }

  /**
   * Claude Design login for ONE account. `/design-login` exists only in an
   * interactive session, so the gateway drives one on a PTY and hands back the
   * URL; the session stays alive until the code is submitted.
   */
  @Post('accounts/design-login/start')
  @HttpCode(200)
  async designLoginStart(@Body() body: { account?: string }) {
    const name = body?.account;
    if (!name) throw new BadRequestException('account required');
    const acct = AccountRegistry.load(join(this.stateDir, 'accounts.json')).list()
      .find((a) => a.name === name && a.provider === 'claude');
    if (!acct) throw new BadRequestException(`unknown claude account: ${name}`);
    try {
      return await this.designLogin.start(acct.name, acct.configDir);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('accounts/design-login/submit')
  @HttpCode(200)
  async designLoginSubmit(@Body() body: { loginId?: string; code?: string }) {
    if (!body?.loginId || !body?.code) throw new BadRequestException('loginId and code required');
    return this.designLogin.submit(body.loginId, body.code);
  }

  @Post('accounts/design-login/cancel')
  @HttpCode(200)
  designLoginCancel(@Body() body: { loginId?: string }): { ok: boolean } {
    if (body?.loginId) this.designLogin.cancel(body.loginId);
    return { ok: true };
  }

  /**
   * Grant Claude Design AGENT access — the grant the mcp__claude-design__* tools
   * check, which is not the same as the design login above. Turns run with
   * --dangerously-skip-permissions, where the consent prompt can never fire, so
   * without this every design tool call fails with "the user hasn't granted
   * this". Idempotent, and per claude.ai identity, so it runs on every account.
   */
  @Post('accounts/design-consent')
  @HttpCode(200)
  async grantDesignConsent(@Body() body: { account?: string }) {
    const accounts = AccountRegistry.load(join(this.stateDir, 'accounts.json'))
      .list()
      .filter((a) => a.provider === 'claude')
      .filter((a) => !body?.account || a.name === body.account);
    if (!accounts.length) throw new BadRequestException('no matching claude account');
    const results = await this.designConsent.grantAll(
      accounts.map((a) => ({ name: a.name, configDir: a.configDir })),
    );
    return { results };
  }
}
