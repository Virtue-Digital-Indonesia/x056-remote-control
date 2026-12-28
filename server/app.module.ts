import { MemoryController } from './memory.controller.js';
import { StateController } from './state.controller.js';
import { TasksController } from './tasks.controller.js';
import { StateKeysController } from './state-keys.controller.js';
import { ChatsController } from './chats.controller.js';
import { ProjectSpacesController } from './project-spaces.controller.js';
import { FilesController } from './files.controller.js';
import { ChatCapabilities } from './chat-capabilities.js';
import { TitlesController } from './titles.controller.js';
import type { TitleGenerator } from './title-generator.js';
import { WorkspaceController } from './workspace.controller.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Module } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { AuthGuard } from './auth.guard.js';
import { ApiController, USAGE_PROBES, STATE_DIR, PUSH_SERVICE, PRESENCE, READ_STATE, LIVE_ACTIVITIES, WEBAUTHN_SERVICE, SESSION_STORE, PLUGIN_MANAGER, MCP_SERVER_MANAGER } from './api.controller.js';
import { SessionManager } from './manager.js';
import { AccountRegistry } from '../src/accounts.js';
import { PushService } from './push.js';
import { Presence } from './presence.js';
import { ApnsService } from './apns.js';
import { ReadState } from './read-state.js';
import { LiveActivities } from './live-activity.js';
import { taskProgress } from './tasks.js';
import { PluginManager } from './plugins.js';
import { McpServerManager } from './mcp-servers.js';
import { CODEGRAPH, CodegraphClient, codegraphConfigFromEnv, type CodegraphConfig } from './codegraph.js';
import { MEMORY_WRITER, MemoryWriter } from './memories.js';
import { PROVISIONER, AccountProvisioner } from './provision.js';
import { CRON, CronScheduler } from './cron.js';
import { DESIGN_LOGIN, DesignLoginManager } from './design-login.js';
import { DESIGN_CONSENT, DesignConsentGranter } from './design-consent.js';
import { TEMPLATES, TemplateStore } from './templates.js';
import { TRANSCRIPT_STATS, TranscriptStatsReader } from './transcript-stats.js';
import { McpHttpController, MCP_HTTP_CONFIG } from './mcp-http.controller.js';
import { OAuthController, OAUTH_STORE, OAUTH_DEPS } from './oauth.controller.js';
import { OAuthStore } from './oauth.js';
import { McpOAuth } from './mcp-oauth.js';
import { McpOAuthController, MCP_OAUTH } from './mcp-oauth.controller.js';
import { WebAuthnService, SessionStore } from './webauthn.js';
import { LoginExpiryMonitor } from './login-expiry.js';
import { UsageProbes } from './usage-probes.js';
import { AvailabilityLoop } from './availability-loop.js';
import { STORAGE_SWEEPER, StorageApprovers, StorageSweeper, type StorageSweeperOptions } from './storage-sweeper.js';
import { StorageController, STORAGE_APPROVERS } from './storage.controller.js';
import { DiagnosticsController, DIAGNOSTICS_STATE_DIR } from './loop-watchdog.js';
import { liveWorkflowRuns } from '../src/adapters/workflows.js';
import type { TurnOptions } from '../src/turn.js';

/** Wire the x056 MCP bridge (scripts/x056-mcp.mjs) into every spawned turn, so
 *  sessions get tools to read/message other conversations and projects through
 *  the gateway API. Writes the claude-style --mcp-config file into stateDir and
 *  returns the pieces codex needs to build its own -c overrides. */
function buildMcpWiring(cfg: GatewayConfig): TurnOptions['mcp'] {
  const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'x056-mcp.mjs');
  const url = process.env.X056_MCP_URL ?? `http://localhost:${process.env.PORT ?? '4056'}`;
  const env = { X056_URL: url, X056_TOKEN: cfg.token };
  const configPath = join(cfg.stateDir, 'mcp-x056.json');
  mkdirSync(cfg.stateDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ mcpServers: { x056: { command: 'node', args: [script], env } } }, null, 2));
  return { configPath, command: 'node', args: [script], env };
}

export interface GatewayConfig {
  projectSpacesEnabled?: boolean;
  chatEnabled?: boolean;
  titleGenerator?: TitleGenerator;
  token: string;
  stateDir: string;
  workspaceRoot: string;
  claudePath?: string;
  /** Panel HTML read per-request from here (bind-mounted for live UI updates). */
  panelPath?: string;
  /** Read-only mount of the user's interactive ~/.claude/projects for resume. */
  interactiveProjectsDir?: string;
  /** The gateway's public origin (X056_PUBLIC_URL), for OAuth redirect URIs. */
  publicUrl?: string;
  /** Code-graph / memory-wiki service. Defaults from env; tests inject their own. */
  codegraph?: CodegraphConfig;
  /** The storage sweeper's daily schedule (opt-in: X056_SWEEP=on, so an instance that never set it, the dev one included, never sweeps). Off by default so no test sweeps. */
  storageSweep?: boolean;
  /** Storage sweeper overrides (tests: roots, runners, caches/dind off). */
  storage?: Partial<StorageSweeperOptions>;
}

/**
 * "Is anything of this project busy?" for the storage sweeper, which must not
 * import the manager: a running turn, background work (delegates included),
 * queued messages, an enabled scheduled task, a live workflow run. Snapshotted
 * for 3 s; anything unreadable counts as busy.
 */
function storageActivity(manager: SessionManager, cron: CronScheduler): (projectId: string) => { busy: boolean; reason?: string } {
  let memo: { at: number; busy: Map<string, string>; unknown?: string } | null = null;
  const snapshot = () => {
    const busy = new Map<string, string>();
    const mark = (pid: string, why: string) => { if (!busy.has(pid)) busy.set(pid, why); };
    let unknown: string | undefined;
    try {
      const projects = manager.listProjects().projects;
      const owner = new Map<string, string>();
      for (const p of projects) {
        for (const c of p.conversations ?? []) owner.set(c.sessionId, p.id);
        if (p.runningSessionIds.length) mark(p.id, 'turn running');
        if (p.backgroundSessionIds.length) mark(p.id, 'background work');
      }
      for (const [pid, items] of Object.entries(manager.queues())) if (items.length) mark(pid, 'queued messages');
      for (const job of cron.list()) if (job.enabled) mark(job.projectId, 'scheduled task target');
      for (const r of liveWorkflowRuns(manager.claudeConfigDirs())) { const pid = owner.get(r.sessionId); if (pid) mark(pid, 'live workflow'); }
    } catch (e) { unknown = (e as Error).message; }
    return { at: Date.now(), busy, unknown };
  };
  return (projectId) => {
    if (!memo || Date.now() - memo.at > 3000) memo = snapshot();
    if (memo.unknown) return { busy: true, reason: 'activity unknown: ' + memo.unknown };
    const why = memo.busy.get(projectId);
    return why ? { busy: true, reason: why } : { busy: false };
  };
}

export function buildModule(cfg: GatewayConfig): unknown {
  // Declared before the manager so the onAccountAdded hook can reach it.
  let provisioner: AccountProvisioner;
  const manager = new SessionManager({
    projectSpacesEnabled: cfg.projectSpacesEnabled,
    chatEnabled: cfg.chatEnabled,
    titleGenerator: cfg.titleGenerator,
    stateDir: cfg.stateDir,
    workspaceRoot: cfg.workspaceRoot,
    claudePath: cfg.claudePath,
    interactiveProjectsDir: cfg.interactiveProjectsDir,
    manageProcessSignals: true,
    mcp: buildMcpWiring(cfg),
    onAccountAdded: (acct) => {
      provisioner.provision(acct)
        .then((r) => {
          console.log(`[provision] ${acct.name}: ${r.plugins.length} plugin(s), ${r.skills.length} skill(s), ${r.mcpServers?.length ?? 0} MCP server(s)`);
          for (const id of r.needsAuthorization ?? []) console.warn(`[provision] ${acct.name}: ${id} needs account authorization`);
          for (const e of r.errors) console.warn(`[provision] ${acct.name}: ${e}`);
        })
        .catch((e) => console.warn(`[provision] ${acct.name} failed:`, e));
    },
  });

  // Web Push: notify the (installed) panel when a turn needs the user, finishes,
  // or was interrupted. Subscribing here also replays any startup orphan events
  // so a swap-interrupted turn pushes a "resume" notification.
  // What is pushed, and in what words, is decided in server/notices.ts and
  // attached to each event; the service only picks the devices (presence,
  // per-device settings, quiet hours, ids already sent). Browsers get it over
  // Web Push, the iOS app over APNs, under the same rules.
  const presence = new Presence();
  const apns = new ApnsService(cfg.stateDir);
  const push = new PushService(cfg.stateDir, {
    noticeOf: (kind, data) => manager.noticeOf(kind, data),
    titlePending: (pid, sid) => manager.titlePending(pid, sid),
    presence,
    apns,
  });
  manager.subscribe((e) => { if (e.kind !== 'assistant_delta') push.notify(e.kind, e.data).catch(() => {}); });
  // Read and unread live here, not in each client, so web and phone agree.
  const readState = new ReadState(cfg.stateDir, (kind, data) => manager.broadcast(kind, data), (pid, sid) => presence.viewing(pid, sid), Date.now, (pid) => manager.bot().isBotProject(pid));
  manager.attachReadState(readState);
  manager.subscribe((e) => { if (e.kind !== 'read_state' && e.kind !== 'assistant_delta') readState.observe(e.kind, e.data); });
  // A running turn on the iPhone's Lock Screen, kept current over ActivityKit.
  const liveActivities = new LiveActivities(cfg.stateDir, (token, env, payload, priority) => apns.sendActivity(token, env, payload, priority), undefined, undefined, {
    tasks: (pid, sid) => taskProgress(cfg.stateDir, pid, sid),
    question: (sid) => manager.pendingQuestionFor(sid),
    working: (sid) => manager.conversationWorking(sid),
    publish: (event) => manager.broadcastTransient('live_activity', { ...event }),
  });
  manager.subscribe((e) => { if (e.kind !== 'assistant_delta') liveActivities.observe(e.kind, e.data); });
  setInterval(() => liveActivities.sweep(), 60_000).unref();

  // Passkey (WebAuthn) auth + the sessions it mints. The guard accepts either the
  // X056_TOKEN (fallback) or a valid passkey session cookie.
  const webauthn = new WebAuthnService(cfg.stateDir);
  const sessions = new SessionStore(cfg.stateDir);

  // OAuth 2.1 for remote MCP clients (Claude Desktop / claude.ai connectors
  // refuse a bare token and insist on discovery + dynamic registration + PKCE).
  const oauth = new OAuthStore(cfg.stateDir);

  // Claude Code plugin management, replicated across every Claude failover
  // account so an installed plugin is usable no matter which account is active.
  const plugins = new PluginManager({
    claudePath: cfg.claudePath,
    dirs: PluginManager.dirsFromRegistry(join(cfg.stateDir, 'accounts.json')),
  });

  // MCP servers, likewise replicated across every account of a provider so one
  // stays configured no matter which account a turn lands on.
  const mcpServers = new McpServerManager({
    claudePath: cfg.claudePath,
    accounts: McpServerManager.accountsFromRegistry(join(cfg.stateDir, 'accounts.json')),
  });
  // OAuth sign-in to http MCP servers, kept fresh on every account of both
  // providers. The refresher is in-process; its state is in gateway.sqlite,
  // so a deploy only pauses it.
  const mcpOAuth = new McpOAuth({
    stateDir: cfg.stateDir,
    servers: mcpServers,
    publicUrl: cfg.publicUrl ?? process.env.X056_PUBLIC_URL,
    onSigninRequired: (name) => manager.reportMcpSigninRequired(name),
    onApplied: () => manager.refreshChatCapabilities(),
  });
  mcpOAuth.start();
  manager.setChatCapabilities(new ChatCapabilities(cfg.stateDir, () => AccountRegistry.load(join(cfg.stateDir, 'accounts.json')).list(), plugins, mcpServers, cfg.claudePath));

  // Scheduled prompts. Delivery goes through the same path a cross-conversation
  // send uses, so a job firing at a conversation that is mid-turn queues behind
  // it instead of failing.
  const cron = new CronScheduler({
    stateDir: cfg.stateDir,
    // A job that starts a conversation carries its creator's explicit choice
    // (provider, model, effort, team); a legacy job has none and keeps the
    // project defaults.
    deliver: (projectId, sessionId, prompt, choice) => manager.deliverMcpMessage(projectId, sessionId, prompt, { sender: { kind: 'automation' },
      ...(choice ? { provider: choice.provider, model: choice.model, effort: choice.effort, helpers: { team: choice.team }, ...(choice.title ? { title: choice.title } : {}) } : {}) }),
    onFailure: (job, reason) => manager.reportCronFailure(job, reason),
  });
  manager.setProjectAutomationPauser((targets, reason, operationId) => {
    for (const job of cron.list()) if (job.sessionId
      ? targets.executions.some(r => r.projectId === job.projectId && r.sessionId === job.sessionId)
      : targets.futureWorkProjectIds.includes(job.projectId)) cron.pauseForContext(job.id, reason, operationId);
  }, () => cron.list());
  cron.start();
  // The Bot's clock: the morning brief and the digest flush (server/bot.ts).
  // Unref'd; stopped in manager.onModuleDestroy. Idle while the Bot is off.
  manager.bot().start();
  // Warn before a Claude login's refresh token runs out (reads .credentials.json only).
  const loginExpiry = new LoginExpiryMonitor({ stateDir: cfg.stateDir, accounts: () => AccountRegistry.load(join(cfg.stateDir, 'accounts.json')).list(), emit: (k, d) => manager.broadcast(k, d) });
  loginExpiry.start();
  // Usage readings shared by the panel's request path and a background loop that
  // keeps routing's view of every account fresh (X056_AVAILABILITY_LOOP=off stops it).
  const usageProbes = new UsageProbes(cfg.stateDir);
  const availability = new AvailabilityLoop({ stateDir: cfg.stateDir, probes: usageProbes, onChange: () => manager.broadcast('accounts', {}) });
  availability.start();

  // Claude Design's browser login, per account. Must outlive a turn: the
  // operator authorizes in a browser and pastes a code back.
  const designLogin = new DesignLoginManager({ claudePath: cfg.claudePath, cwd: cfg.workspaceRoot });

  // Design AGENT access — a different grant from the login above, and the one
  // the mcp__claude-design__* tools actually check. Non-interactive, so a plain
  // `claude -p` does it.
  const designConsent = new DesignConsentGranter({ claudePath: cfg.claudePath, cwd: cfg.workspaceRoot });

  // The storage sweeper (docs/storage-sweeper-contract.md): AUTO daily at
  // 04:00 Asia/Jakarta, then a manifest only a passkey approves.
  const storage = new StorageSweeper({
    stateDir: cfg.stateDir,
    workspaceRoot: cfg.workspaceRoot,
    schedule: cfg.storageSweep ?? false,
    sweepAt: process.env.X056_SWEEP_AT,
    containerCaches: true,
    dind: true,
    activity: storageActivity(manager, cron),
    projects: () => manager.listProjects().projects.flatMap((p) => (p.kind !== 'chat' && p.cwd ? [{ id: p.id, cwd: p.cwd }] : [])),
    conversationWorktrees: () => manager.conversationWorktrees(),
    emit: (kind, data) => manager.broadcast(kind, data),
    ...cfg.storage,
  });
  storage.start();
  const storageApprovers = new StorageApprovers(cfg.stateDir);

  provisioner = new AccountProvisioner(
    () => AccountRegistry.load(join(cfg.stateDir, 'accounts.json')).list(),
    plugins,
    designConsent,
    { plugins, mcp: mcpServers },
  );

  @Module({
    controllers: [ProjectSpacesController, FilesController, ChatsController, MemoryController, StateController, TasksController, StateKeysController, TitlesController, ApiController, WorkspaceController, McpHttpController, OAuthController, McpOAuthController, StorageController, DiagnosticsController],
    providers: [
      { provide: SessionManager, useValue: manager },
      { provide: PUSH_SERVICE, useValue: push },
      { provide: PRESENCE, useValue: presence },
      { provide: READ_STATE, useValue: readState },
      { provide: LIVE_ACTIVITIES, useValue: liveActivities },
      { provide: WEBAUTHN_SERVICE, useValue: webauthn },
      { provide: SESSION_STORE, useValue: sessions },
      { provide: PLUGIN_MANAGER, useValue: plugins },
      { provide: MCP_SERVER_MANAGER, useValue: mcpServers },
      { provide: MCP_OAUTH, useValue: mcpOAuth },
      { provide: CODEGRAPH, useValue: new CodegraphClient(cfg.codegraph ?? codegraphConfigFromEnv()) },
      // Memories live in the Claude config dirs; codex accounts have no such tree.
      { provide: PROVISIONER, useValue: provisioner },
      { provide: CRON, useValue: cron },
      { provide: STORAGE_SWEEPER, useValue: storage },
      { provide: STORAGE_APPROVERS, useValue: storageApprovers },
      { provide: DESIGN_LOGIN, useValue: designLogin },
      { provide: DESIGN_CONSENT, useValue: designConsent },
      { provide: TEMPLATES, useValue: new TemplateStore(cfg.stateDir) },
      { provide: TRANSCRIPT_STATS, useValue: new TranscriptStatsReader(cfg.stateDir) },
      { provide: MEMORY_WRITER, useValue: new MemoryWriter(() => McpServerManager.accountsFromRegistry(join(cfg.stateDir, 'accounts.json'))('claude')) },
      // The HTTP MCP endpoint calls back into this gateway with the same
      // credentials the spawned stdio bridge uses. No URL: it derives its own
      // loopback address per request, so it is right on any port.
      { provide: MCP_HTTP_CONFIG, useValue: { token: cfg.token } },
      { provide: OAUTH_STORE, useValue: oauth },
      { provide: OAUTH_DEPS, useValue: { sessions, token: cfg.token } },
      { provide: STATE_DIR, useValue: cfg.stateDir },
      { provide: USAGE_PROBES, useValue: usageProbes },
      { provide: DIAGNOSTICS_STATE_DIR, useValue: cfg.stateDir },
      { provide: APP_GUARD, useFactory: (reflector: Reflector) => new AuthGuard(cfg.token, sessions, reflector, oauth), inject: [Reflector] },
    ],
  })
  class AppModule { onModuleDestroy(): void { mcpOAuth.stop(); storage.stop(); loginExpiry.stop(); availability.stop(); manager.bot().stop(); } }
  return AppModule;
}
