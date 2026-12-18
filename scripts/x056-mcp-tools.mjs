import { compactMemoryResult } from './x056-mcp-memory-results.mjs';
import { Ajv } from 'ajv';
import { WORKSPACE_TOOLS, callWorkspaceTool } from './x056-mcp-workspace.mjs';
import { CHAT_TOOLS, CHAT_OUTPUT, callChatTool } from './x056-mcp-chat.mjs';
import { PROJECT_FILE_TOOLS, callProjectFileTool } from './x056-mcp-project-files.mjs';
import { BOT_TOOLS, BOT_TOOL_NAMES, callBotTool } from './x056-mcp-bot.mjs';
import { checkNewConversationChoice } from './x056-new-conversation.mjs';
// Tool definitions + implementations for the x056 MCP bridge, shared by BOTH
// transports: the stdio server the gateway spawns per turn (scripts/x056-mcp.mjs)
// and the Streamable HTTP endpoint the gateway serves at /mcp for external
// clients (Claude Desktop, another Claude Code, any MCP client). Keeping them
// here means a tool can never exist on one transport and not the other.
//
// `api` is injected so each transport supplies its own authenticated fetch.

import { OUTPUT_SCHEMAS } from './x056-mcp-output.mjs';

export const SERVER_INFO = { name: 'x056', version: '2.3.0' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const TOOLS = [
  {
    name: 'list_projects',
    description:
      'List the projects on this x056 gateway (id, name, working directory, provider — which AI runs it — and which is currently selected in the panel). Use the ids with the other tools.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_conversations',
    description:
      'List a project\'s conversations (sessionId, title, provider, created time). A conversation is one resumable chat thread with the AI running that project.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string', description: 'id from list_projects' } },
      required: ['projectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_conversation',
    description:
      'Read a conversation\'s message history (user + assistant turns, oldest first). Works across projects and providers. Also returns its helpers (advisor, agent team, model/effort picker) and its delegates with their status.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        sessionId: { type: 'string', description: 'conversation id from list_conversations' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'max messages, from the end (default 30, max 500)' },
      },
      required: ['projectId', 'sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description:
      'Send a message to a conversation (it resumes with full context and runs a turn), or omit sessionId to start a NEW conversation in the project. ' +
      'A NEW conversation (no sessionId) REQUIRES all five of: title (its name, 1-120 characters on one line; kept as given, never auto-retitled), provider (claude or codex), model (a concrete model for that provider, not empty or "auto"), effort (a concrete level that model supports, not empty or "auto") and helpers.team (true or false: whether the agent team is on). The call is refused without them, with the valid choices listed, so choose deliberately. A send to an existing conversation needs none of them, and a title sent with one is ignored (never a rename). ' +
      'In a Chat project (kind chat) a send without sessionId continues that Chat\'s one conversation; to start a new conversation there, use create_chat. ' +
      'The operator chooses the delivery mode in the panel: in APPROVAL mode (the default) this call pauses until they approve or deny it — it is not sent until approved, and may be denied; in AUTOMATIC mode it is delivered immediately. You cannot choose the mode. '
      + 'If that conversation is mid-turn the message is QUEUED and delivered when its current turn ends, ahead of any autopilot continuation. ' +
      'Set waitSeconds > 0 to additionally wait for and return the reply once sent; otherwise returns as soon as it is sent. Use read_reply with the returned messageId for the exact reply later, including queued messages. Reply text may still be streaming; it does not prove task completion. The receiving AI may take minutes on hard tasks — prefer a short wait plus polling over a long block. '
      + 'RELAY CHECKPOINTS: in an AI-to-AI exchange with no human message in between, the first 6 hops are free; at hop 7 and every 6 hops after (7, 13, 19, ...) the gateway holds the send and asks you to confirm it; the result then starts "Not sent yet (relay checkpoint):". That is a question, not a block: if the exchange is converging, call again with confirm_relay: true; if the other side is repeating itself or you are going back and forth, stop and report to the person instead. A human message starts the count over. Use stop_conversation to end a runaway exchange early.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        sessionId: { type: 'string', description: 'omit to start a new conversation' },
        message: { type: 'string' },
        title: { type: 'string', description: 'REQUIRED for a new conversation (no sessionId): its title, 1-120 characters on one line, kept as a manual title (automatic titling never replaces it). Ignored for an existing conversation (never a rename).' },
        provider: { type: 'string', enum: ['claude', 'codex'], description: 'REQUIRED for a new conversation (no sessionId): the provider it runs on for life. Ignored for an existing conversation.' },
        model: { type: 'string', description: 'Model id for the conversation\'s provider. REQUIRED for a new conversation: a concrete model (Claude: fable (Fable 5.2), opus, sonnet, haiku; Codex: an id from the live catalog), never empty or "auto". For an existing conversation, omit to reuse its last selected model; empty string selects the provider default there. The choice is retained through approval and queueing.' },
        effort: { type: 'string', description: 'Reasoning effort. REQUIRED for a new conversation: a concrete level (Claude: low, medium, high, xhigh, max, ultracode; Codex: what the model supports; "persistent" on models that list it = long-running work, up to 24 h), never empty or "auto". For an existing conversation, omit to reuse its last selection; empty string selects the provider default there.' },
        speed: { type: 'string', enum: ['off', 'fast', 'ultrafast'], description: 'ChatGPT conversations only: Fast (priority service tier, 1.5-2x speed, uses more credits) or Ultrafast (highest plans, on the models whose catalog lists it). Omit to keep the conversation\'s saved speed; off = standard. An account or model without the tier runs one step slower. Rejected for a Claude conversation. Retained through approval and queue.' },
        waitSeconds: { type: 'number', description: 'wait up to this long for the reply (default 0 = don\'t wait)' },
        worktree: { type: 'boolean', description: 'OPTIONAL, new conversation only (no sessionId), default false: run it in its OWN git worktree (a new branch rc/<title>-<id> under <project>/.claude/worktrees/, based on the project\'s current HEAD) so it cannot collide with other conversations editing the same repository (dirty tree, stashes, wrong-branch commits). The project folder must be a git repository root, else the call is refused. The branch is kept when the worktree is removed. Not one of the required choices. Ignored for an existing conversation.' },
        steer: { type: 'boolean', description: 'STEER: if that conversation is mid-turn, put this message INTO its running turn (it reads it now, not after the turn) instead of queueing it. If it is not running a turn this is an ordinary send. Same approval mode and relay checkpoints. Default false. See the steer tool for when to use it.' },
        confirm_relay: { type: 'boolean', description: 'Confirm a relay checkpoint: set it only when a previous call answered "Not sent yet (relay checkpoint)" and you have decided the exchange is converging. Ignored when no checkpoint is due.' },
        helpers: { type: 'object', properties: { advisor: { type: 'boolean' }, team: { type: 'boolean', description: 'the agent team on or off; REQUIRED (true or false) for a new conversation' }, router: { type: 'string', enum: ['jev', 'decisions', 'none'], description: 'per-turn model/effort picker; none = the conversation\'s own model/effort (saved, so the Jev default no longer applies)' }, lean: { type: 'string', enum: ['low', 'medium', 'high'], description: 'which way the picker errs: low = cheaper models and less effort, high = stronger ones' } }, additionalProperties: false, description: 'Turn helpers on or off for the target before this message runs (only those named change): advisor, the agent team, the Jev/OpenAI Decisions picker. Applied only if the send is delivered.' },
      },
      required: ['projectId', 'message'],
      additionalProperties: false,
    },
  },
];

/**
 * Code-graph + memory tools, served through the gateway (POST /api/codegraph/call)
 * rather than by talking to the knowledge service directly: the service lives on
 * the dind sidecar and is unreachable from outside the container, and the gateway
 * holds its token. That is what lets an external client — Claude Desktop, claude.ai —
 * use these over the same OAuth-gated endpoint as everything else.
 *
 * ids are optional everywhere: the gateway fills in this repo's graph and the
 * memory wiki, because there is no tool to discover those ids.
 */
const CODEGRAPH_TOOLS = [
  ['code_search', 'Find a symbol by name in the indexed codebase. Returns locations and signatures, not source — follow with code_node or code_explore for the code itself.',
    { query: { type: 'string', description: 'symbol name or partial name' }, limit: { type: 'number' } }, ['query']],
  ['code_callers', 'List the functions that CALL a symbol, by name and location. Use this for "what breaks if I change this" — it resolves each call site to its enclosing function, which a text search cannot.',
    { symbol: { type: 'string' }, limit: { type: 'number' } }, ['symbol']],
  ['code_callees', 'List the functions a symbol calls.', { symbol: { type: 'string' }, limit: { type: 'number' } }, ['symbol']],
  ['code_impact', 'Walk the dependency chain out from a symbol to the given depth — the transitive blast radius of changing it.',
    { symbol: { type: 'string' }, depth: { type: 'number', description: '1-10, default 2' } }, ['symbol']],
  ['code_explore', 'Find files matching a query and return their source.', { query: { type: 'string' }, maxFiles: { type: 'number' } }, ['query']],
  ['code_node', 'Details of one symbol; set includeCode for its source.',
    { symbol: { type: 'string' }, includeCode: { type: 'boolean' }, file: { type: 'string' }, line: { type: 'number' } }, ['symbol']],
  ['wiki_search', 'Search saved memories across ALL projects on this gateway (deployment gotchas, auth decisions, e2e recipes, user preferences). Lexical search, so prefer two or three concrete words over a sentence. Returns page paths — read one with wiki_read.',
    { query: { type: 'string' }, limit: { type: 'number' } }, ['query']],
  ['wiki_read', 'Read one memory page in full, by the path wiki_search returned.', { ref: { type: 'string', description: 'page path from wiki_search' } }, ['ref']],
];

for (const [name, description, props, required] of CODEGRAPH_TOOLS) {
  TOOLS.push({
    name,
    description,
    inputSchema: { type: 'object', properties: props, required, additionalProperties: false },
  });
}

const CODEGRAPH_TOOL_NAMES = new Set(CODEGRAPH_TOOLS.map(([n]) => n));

const CRON_TOOLS = [
  {
    name: 'schedule_task',
    description:
      'Schedule a prompt to be sent to a conversation — a daily standup, an hourly health check, or a ONE-OFF (set once: true) like "check the deploy at 3am". '
      + 'Works for ChatGPT/Codex and Claude. Gateway jobs persist after the CLI exits and appear in Automations; use this tool for work in this panel rather than a provider-local or desktop scheduler. Verify creation with list_scheduled. '
      + 'The prompt runs as a real turn in that conversation, so write it as an instruction to whoever picks it up, with the context they will need; they will not remember why it was scheduled. '
      + 'Omit sessionId to target your own conversation. Schedule is 5-field cron (minute hour day-of-month month day-of-week). '
      + 'Times are interpreted in the operator\'s timezone unless you pass tz, NOT in UTC — "0 9 * * *" means 9am where they are. '
      + 'For anything meant to happen only once, PASS once: true — a bare "0 3 * * *" is a job that fires every night forever, and the surprise lands a day after everyone stopped thinking about it. '
      + 'A job with projectId and NO sessionId starts a NEW conversation on its first run (later runs go to that conversation), so it REQUIRES title, provider, model, effort and team, all explicit (no empty or "auto"); it is refused without them, with the valid choices listed. A job into an existing conversation, or your own, needs none of them (a title is ignored there).',
    inputSchema: {
      type: 'object',
      properties: {
        schedule: { type: 'string', description: '5-field cron, e.g. "0 9 * * 1-5" for 9am on weekdays' },
        prompt: { type: 'string', description: 'the message to send each time' },
        projectId: { type: 'string', description: 'omit to use your own project' },
        sessionId: { type: 'string', description: 'target conversation; omit for your own' },
        tz: { type: 'string', description: 'IANA timezone, e.g. Asia/Jakarta. Defaults to the operator\'s.' },
        label: { type: 'string', description: 'short note on what this job is for' },
        once: { type: 'boolean', description: 'run at the next matching time, then delete the job' },
        title: { type: 'string', description: 'REQUIRED when the job starts a new conversation (projectId, no sessionId): its title, 1-120 characters on one line, kept as a manual title. Ignored for an existing conversation.' },
        provider: { type: 'string', enum: ['claude', 'codex'], description: 'REQUIRED when the job starts a new conversation (projectId, no sessionId)' },
        model: { type: 'string', description: 'REQUIRED for a new-conversation job: a concrete model for that provider (not "auto")' },
        effort: { type: 'string', description: 'REQUIRED for a new-conversation job: a concrete effort level (not "auto")' },
        team: { type: 'boolean', description: 'REQUIRED for a new-conversation job: whether the agent team is on (true or false)' },
      },
      required: ['schedule', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_scheduled',
    description: 'List the scheduled jobs on this gateway: id, schedule, timezone, target conversation, when each last ran and what happened.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cancel_scheduled',
    description: 'Delete a scheduled job by the id from list_scheduled. To pause without losing it, use pause_scheduled instead.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'pause_scheduled',
    description: 'Pause or resume a scheduled job without deleting it.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, paused: { type: 'boolean', description: 'true to pause, false to resume' } },
      required: ['id', 'paused'],
      additionalProperties: false,
    },
  },
];
for (const t of CRON_TOOLS) TOOLS.push(t);
const CRON_TOOL_NAMES = new Set(CRON_TOOLS.map((t) => t.name));

function fmtJobs(data) {
  const jobs = data?.jobs ?? [];
  if (!jobs.length) return '(nothing scheduled)';
  return jobs.map((j) => {
    const when = j.lastRunAt ? new Date(j.lastRunAt).toISOString() : 'never';
    return `${j.enabled ? '●' : '○'} id=${j.id}  ${j.schedule}  (${j.tz})${j.once ? '  [once]' : ''}`
      + `${j.label ? '  — ' + j.label : ''}\n   project=${j.projectId} conversation=${j.sessionId ?? '(new each run)'}`
      + `${j.provider ? ' provider=' + j.provider : ''}`
      + `\n   last run: ${when}${j.lastResult ? ' · ' + j.lastResult : ''} · ${j.runCount} run(s)`
      + `\n   prompt: ${String(j.prompt ?? '').replace(/\s+/g, ' ').slice(0, 160)}`;
  }).join('\n\n');
}


/** The conversation this bridge is running inside, injected per turn by the
 *  manager. Absent for an external client (Claude Desktop has no "self"). */
const SELF = {
  projectId: process.env.X056_SELF_PROJECT_ID || '',
  sessionId: process.env.X056_SELF_SESSION_ID || '',
};

/** This bridge runs inside a turn of the Bot (the manager sets X056_BOT=1 in
 *  the Bot's per-turn MCP config). Never true on the HTTP bridge, which runs in
 *  the gateway process and serves external clients. */
const IS_BOT = process.env.X056_BOT === '1' && !!SELF.sessionId;

/** A delegate's bridge has no SELF, so a memory call from it would look like an
 *  external operator's; the marker lets the gateway refuse operator review. */
function delegateMarker() {
  const of = process.env.X056_DELEGATE_OF || '', id = process.env.X056_DELEGATE_ID || '';
  return !SELF.sessionId && (of || id) ? { delegate: { of, id } } : {};
}

/** Signed caller identity (state store phase 2). The manager wires
 *  X056_CALLER_SIG into each conversation's / delegate's bridge env; the stdio
 *  bridge sends it on EVERY request with the identity it signs:
 *    X-X056-Caller: <pid>/<sid>   or   delegate:<delegateId>@<pid>/<sid>
 *    X-X056-Caller-Sig: <hex HMAC>
 *  Only the stdio bridge (x056-mcp.mjs) calls this. The HTTP /mcp endpoint runs
 *  in the gateway process with its own api() and must send neither header:
 *  there X-X056-Caller means "an agent borrowing operator rights" (403). */
export function callerHeaders(env = process.env) {
  const sig = env.X056_CALLER_SIG || '';
  if (!/^[0-9a-f]{64}$/i.test(sig)) return {};
  const pid = env.X056_SELF_PROJECT_ID || '', sid = env.X056_SELF_SESSION_ID || '';
  if (pid && sid) return { 'X-X056-Caller': `${pid}/${sid}`, 'X-X056-Caller-Sig': sig };
  const id = env.X056_DELEGATE_ID || '', of = env.X056_DELEGATE_OF || '';
  if (id && of.indexOf('/') > 0) return { 'X-X056-Caller': `delegate:${id}@${of}`, 'X-X056-Caller-Sig': sig };
  return {};
}

/** The tools this bridge advertises: everyone's, plus the Bot's own for the Bot. */
export function listTools() { return IS_BOT ? [...TOOLS, ...BOT_TOOLS] : TOOLS; }

const QUEUE_TOOLS = [
  {
    name: 'list_queued',
    description:
      'List messages waiting to be delivered to a conversation. A message sent to a conversation that is mid-turn is queued rather than dropped, so this is how you see what will arrive next, and in what order. Omit projectId to list every project\'s queue.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'omit for all projects' },
        sessionId: { type: 'string', description: 'omit to include every conversation of that project' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_queued',
    description:
      'Cancel a queued message before it is delivered, by the id from list_queued. Use when a queued follow-up has been overtaken by events — the answer arrived another way, or the request is no longer wanted. Cannot recall a message already delivered.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, id: { type: 'string', description: 'id from list_queued' } },
      required: ['projectId', 'id'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit_queued',
    description:
      'Rewrite a queued message before it is delivered. Use to add what you have since learned rather than cancelling and re-sending, which would lose its place in the queue.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        id: { type: 'string', description: 'id from list_queued' },
        message: { type: 'string', description: 'replacement text' },
      },
      required: ['projectId', 'id', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'message_self',
    description:
      'Queue a message to YOUR OWN conversation, delivered as a new turn the moment this one ends. '
      + 'Use it to hand yourself work you cannot finish now — a long build to check, a follow-up after a deploy lands — so it survives the end of this turn, without depending on a background shell surviving a process restart. '
      + 'It is a note to your future self, so write the context that self will need; it will not remember this turn\'s reasoning beyond the transcript. '
      + 'Only available to a session running on this gateway. Bounded: a few consecutive self-messages with no human message in between are refused, so this cannot become a silent infinite loop.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' }, steer: { type: 'boolean', description: 'deliver INTO this turn now (same as the steer tool with no target) instead of after it; default false' } },
      required: ['message'],
      additionalProperties: false,
    },
  },
];

// The agent team's fork layer: Jev (or OpenAI Decisions) answers small forks.
QUEUE_TOOLS.push({
  name: 'quick_decision',
  description:
    'Fork layer for AGENT TEAM conversations: hand a small routine choice (which file to open first, which tool or subagent to use, retry a failed step or stop) to a fast decision model and get an answer in well under a second. '
    + 'Give the question, 2 to 6 short distinct options, and one line of context. The answer is SHARP (confident: follow it) or SPLIT (a close call: decide yourself). '
    + 'Not for design decisions or anything the user must decide. Only works in a conversation whose agent team is on.',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The fork, as one question.' },
      options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 6, description: 'The choices, each short and distinct.' },
      context: { type: 'string', description: 'One or two lines the decision depends on.' },
    },
    required: ['question', 'options'],
    additionalProperties: false,
  },
});

// Helpers of any conversation: read with read_conversation, change here.
QUEUE_TOOLS.push({
  name: 'set_helpers',
  description: 'Turn a conversation\'s helpers on or off -- the advisor, the agent team (explorer/worker/researcher subagents plus the Jev fork layer), and the per-turn model/effort picker (Jev or OpenAI Decisions) with its lean (low = cost, high = performance). With no router saved, Jev picks by default while it has credits; router none keeps the conversation\'s own model/effort. Only the helpers you name change. Defaults to this conversation; give projectId and sessionId for another one. Takes effect from its next turn.',
  inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sessionId: { type: 'string' }, advisor: { type: 'boolean' }, team: { type: 'boolean' }, router: { type: 'string', enum: ['jev', 'decisions', 'none'] }, lean: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Low = the picker errs toward cheaper models and less effort (cost), High = toward stronger ones (performance), Medium = balanced.' } }, additionalProperties: false },
});

// Delegates: an orchestrator's hidden workers. They never appear in the panel
// as conversations; their reports come back to the orchestrator on their own.
const DELEGATE_NOTE = ' Delegates are hidden workers owned by THIS conversation: no sidebar rows, no approvals, no polling -- when one finishes a turn its report is handed to you automatically (reports that need nothing from you are held until the rest of the team is quiet, then handed over together). Limits: 8 active delegates, and 40 dispatches between two messages from the user.';
QUEUE_TOOLS.push({
  name: 'delegate',
  description: 'Start a worker (a delegate) for a piece of work you are orchestrating: a full agent session that keeps its own context across rounds, on any provider and model, in this project or another.' + DELEGATE_NOTE
    + ' Write a self-contained brief: it does not see this conversation. Do NOT wait, sleep or poll for the result.',
  inputSchema: {
    type: 'object',
    properties: {
      role: { type: 'string', description: 'Short name, unique among your delegates: "backend", "reviewer", "dwh".' },
      brief: { type: 'string', description: 'Goal, context, files or paths, constraints, and what to report.' },
      provider: { type: 'string', enum: ['claude', 'codex'], description: 'Defaults to this conversation\'s provider.' },
      model: { type: 'string', description: 'e.g. opus, sonnet, fable (Fable 5.2), gpt-6.1-sol, gpt-6-astra. Defaults to the provider default.' },
      effort: { type: 'string', description: 'low, medium, high, xhigh, max (ultra on some GPT models; persistent on models that list it: long-running work, up to 24 h).' },
      projectId: { type: 'string', description: 'Run in another project\'s working directory (id from list_projects). Defaults to this one.' },
      advisor: { type: 'boolean', description: 'Give it an advisor too.' },
    },
    required: ['role', 'brief'],
    additionalProperties: false,
  },
});
QUEUE_TOOLS.push({
  name: 'delegate_followup',
  description: 'Send a delegate its next instruction. It continues with its full context; if it is still working, the instruction waits for its current turn to end. Its report comes back to you automatically.',
  inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'delegate id from delegate or list_delegates' }, message: { type: 'string' } }, required: ['id', 'message'], additionalProperties: false },
});
QUEUE_TOOLS.push({
  name: 'list_delegates',
  description: 'Delegates of this conversation (or of another one: give projectId and sessionId): role, provider and model, status, and the start of each last report. Pass id for one delegate with its full last report. Dismissed delegates (put away once their DONE report reached you, or by hand) are left out unless include_dismissed is true.',
  inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sessionId: { type: 'string' }, id: { type: 'string' }, include_dismissed: { type: 'boolean', description: 'Also list dismissed delegates (default false). delegate_followup revives one.' } }, additionalProperties: false },
});
QUEUE_TOOLS.push({
  name: 'stop_delegate',
  description: 'Stop a delegate (or all of them, without id) of this conversation or of another one (projectId + sessionId): its turn ends and its waiting instructions are dropped. With dismiss: true it is also put away (out of the Delegates bar and the 8-active limit; its reports stay). A later delegate_followup from its orchestrator revives it with its context.',
  inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, sessionId: { type: 'string' }, id: { type: 'string' }, dismiss: { type: 'boolean', description: 'Also dismiss it (default false).' } }, additionalProperties: false },
});

QUEUE_TOOLS.push({
  name: 'stop_conversation',
  description:
    'STOP another conversation: abort the turn it is running and drop every message queued for it. '
    + 'This is the brake on an exchange that is going nowhere — two conversations trading "can you check this?" and "here is the report" with no end, '
    + 'or one you asked for something that is now moot and is burning a usage window on it. '
    + 'Stopping the turn alone would not be enough, since the queue would simply drain into a new one, so both go together (set dropQueued false to keep the queue). '
    + 'The stopped turn ends where it is: work already written to disk survives, work still in its head does not, and it will not be resumed automatically. '
    + 'It does NOT give either side more hops — the relay bound is unaffected. Prefer it over sending "please stop", which costs a hop and may not be obeyed.',
  inputSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string' },
      sessionId: { type: 'string', description: 'the conversation to stop' },
      dropQueued: { type: 'boolean', description: 'also discard its queued messages (default true)' },
    },
    required: ['projectId', 'sessionId'],
    additionalProperties: false,
  },
});

QUEUE_TOOLS.push({
  name: 'steer',
  description:
    'STEER a running turn: your text reaches that conversation\'s model INSIDE the turn it is running now (a mid-turn correction, a finding it needs before it goes further, "stop, the bug is in X"), instead of waiting for the turn to end. '
    + 'Pick the right tool: steer = the target is working right now and should change course on THIS turn; send_message = a new request or hand-off (it queues behind a running turn, or starts one); message_self = a note for your own NEXT turn. '
    + 'No target = your own conversation (also what a subagent reaches: it shares your conversation) -- bounded like message_self, a few in a row without a human message are refused. '
    + 'From a delegate, no target = your orchestrator (no approval; counts on its relay chain). '
    + 'A target that is another conversation follows send_message\'s rules: the operator\'s approval mode applies and the AI-to-AI hops count toward a relay checkpoint (the first 6 hops are free; hop 7 and every 6 after ask for confirmation), where the result starts "Not sent yet (relay checkpoint):" and you either stop and report, or call again with confirm_relay: true. '
    + 'If nothing is running there it is NOT lost: your own conversation gets it as a queued message, another conversation as an ordinary send. The result says which: steered, queued, started or pending_approval.',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'what the running turn should read now; say why it matters, it interrupts work in progress' },
      project_id: { type: 'string', description: 'target project; omit to steer your own conversation (or, from a delegate, your orchestrator)' },
      session_id: { type: 'string', description: 'target conversation; omit as project_id' },
      confirm_relay: { type: 'boolean', description: 'Confirm a relay checkpoint after a "Not sent yet (relay checkpoint)" answer, once you have decided the exchange is converging. Ignored when no checkpoint is due.' },
    },
    required: ['text'],
    additionalProperties: false,
  },
});

for (const t of QUEUE_TOOLS) TOOLS.push(t);
const QUEUE_TOOL_NAMES = new Set(QUEUE_TOOLS.map((t) => t.name));

// Question cards (docs/question-tools-contract.md): the card on the web and
// mobile is opened, edited and closed through these tools, not read out of the
// reply text. Items are addressed by the batch's `at` + each item's `id`.
const QUESTION_TARGET = {
  project_id: { type: 'string', description: 'the conversation\'s project; omit for your own conversation' },
  session_id: { type: 'string', description: 'the conversation whose card it is; omit for your own' },
};
const QUESTION_TOOLS = [
  {
    name: 'ask_user',
    description:
      'Ask the user (the owner) a question as a card on the web panel and phone. '
      + 'Use it ONLY when you genuinely need a decision only the user can make: a choice between real alternatives, a permission, a missing fact you cannot find yourself. Not for status updates, not for "shall I continue?" when the next step is obvious. '
      + 'When there are choices, give them as options (short, distinct). Several questions can go in one card. '
      + 'After calling it, END YOUR TURN. The user\'s answer arrives as your next message. Do not keep working on a guess of what they will say. '
      + 'By default a new question joins the card already open; replace: true swaps the open card for this one. '
      + 'With autopilot on, nothing opens: the question is recorded and asked in the autopilot recap.',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array', minItems: 1, maxItems: 8,
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', minLength: 1, maxLength: 500 },
              options: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 200 }, description: 'the choices, when there are any' },
            },
            required: ['question'],
            additionalProperties: false,
          },
        },
        replace: { type: 'boolean', description: 'replace the open card instead of adding to it (default false)' },
      },
      required: ['questions'],
      additionalProperties: false,
    },
  },
  {
    name: 'flag_needs_me',
    description:
      'Flag YOUR OWN conversation as needing the user (the owner) to ACT: it shows as "Needs you" on the web panel and phone (pushed, counted, listed) until they deal with it. '
      + 'Use it only when the owner must personally do something before the work can progress or a result is valid: sign in somewhere, approve something outside this gateway, review a result, unblock access, make a call only they can make. '
      + 'Not for FYI or status updates, and not for questions: when you need an answer, use ask_user. '
      + 'After flagging, keep doing what you can without it, or end your turn. Nothing comes back as an answer: the flag clears when the owner sends this conversation a message, or when you dismiss it with dismiss_question (its `at` and id are in the result and in list_questions) once it no longer applies. '
      + 'It flags even with autopilot on.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', minLength: 1, maxLength: 500, description: 'what the owner has to do and why, in one or two plain sentences' },
        action: { type: 'string', enum: ['sign_in', 'approve', 'review', 'unblock', 'decide'], description: 'the kind of action, when one fits' },
        link: { type: 'string', maxLength: 500, pattern: '^https?://', description: 'an http(s) URL where the owner acts (a sign-in page, the PR to review), when there is one' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_questions',
    description:
      'List open question cards: each card\'s `at` and every question\'s `id`, text and options. Your own conversation by default; project_id + session_id for another one; all: true for every open card on the gateway. '
      + 'edit_question, dismiss_question and answer_question take the `at` and ids from here.',
    inputSchema: {
      type: 'object',
      properties: { ...QUESTION_TARGET, all: { type: 'boolean', description: 'every open card on the gateway (default false)' } },
      additionalProperties: false,
    },
  },
  {
    name: 'edit_question',
    description:
      'Rewrite one question of YOUR OWN open card (its text, its options, or both), keeping its place and id. Only the conversation that asked can edit its card: '
      + 'for another conversation\'s card use dismiss_question or answer_question instead. '
      + 'The user sees a line "Question edited by <you>: <reason>". Take `at` and `id` from list_questions.',
    inputSchema: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'the card\'s `at` from list_questions' },
        id: { type: 'string', description: 'the question\'s id from list_questions' },
        question: { type: 'string', minLength: 1, maxLength: 500, description: 'new text' },
        options: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 200 }, description: 'new options (replaces them all; [] removes them)' },
        reason: { type: 'string', minLength: 1, maxLength: 300, description: 'why, shown to the user' },
        ...QUESTION_TARGET,
      },
      required: ['at', 'id', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'dismiss_question',
    description:
      'Close questions on an open card that no longer need the user: the question was settled another way, or it is moot. '
      + 'Omit ids to close the whole card. A reason is required; the user sees "Question dismissed by <you>: <reason>". Take `at` and ids from list_questions. '
      + 'On YOUR OWN card it closes at once. On ANOTHER conversation\'s card that conversation is sent one short message ("Your open question was dismissed by <you>: <reason>"), following send_message\'s rules (the operator\'s approval mode; AI-to-AI hops count toward a relay checkpoint, where the result starts "Not sent yet (relay checkpoint):" and you either stop and report, or call again with confirm_relay: true); the card closes when the message is delivered.',
    inputSchema: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'the card\'s `at` from list_questions' },
        ids: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'question ids; omit for the whole card' },
        reason: { type: 'string', minLength: 1, maxLength: 300, description: 'why it no longer needs the user, shown to them' },
        ...QUESTION_TARGET,
        confirm_relay: { type: 'boolean', description: 'Confirm a relay checkpoint after a "Not sent yet (relay checkpoint)" answer. Ignored when no checkpoint is due.' },
      },
      required: ['at', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'answer_question',
    description:
      'Answer questions on an open card. On YOUR OWN card it closes them with the answer recorded, and you carry on in this turn. '
      + 'On ANOTHER conversation\'s card the answer is delivered to that conversation as a message, following send_message\'s rules (the operator\'s approval mode; AI-to-AI hops count toward a relay checkpoint, where the result starts "Not sent yet (relay checkpoint):" and you either stop and report, or call again with confirm_relay: true); the card closes when the message is delivered. '
      + 'Omit ids to answer the whole card. The user sees "Question answered by <you>: <answer>". Take `at` and ids from list_questions.',
    inputSchema: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'the card\'s `at` from list_questions' },
        ids: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'question ids; omit for the whole card' },
        answer: { type: 'string', minLength: 1, maxLength: 2000 },
        ...QUESTION_TARGET,
        confirm_relay: { type: 'boolean', description: 'Confirm a relay checkpoint after a "Not sent yet (relay checkpoint)" answer. Ignored when no checkpoint is due.' },
      },
      required: ['at', 'answer'],
      additionalProperties: false,
    },
  },
];
for (const t of QUESTION_TOOLS) TOOLS.push(t);
const QUESTION_TOOL_NAMES = new Set(QUESTION_TOOLS.map((t) => t.name));

/** An open card in the shape the tools return (GET /api/questions rows carry
 *  the single-question fields too; older gateways have no `questions[]` or ids). */
function questionCard(q) {
  const items = Array.isArray(q?.questions) && q.questions.length ? q.questions : [{ question: q?.question, options: q?.options, ...(q?.id ? { id: q.id } : {}), ...(q?.kind ? { kind: q.kind, action: q.action, link: q.link } : {}) }];
  return {
    projectId: String(q?.projectId ?? ''), sessionId: String(q?.sessionId ?? ''), at: String(q?.at ?? ''),
    questions: items.map((it) => ({ ...(it?.id ? { id: String(it.id) } : {}), question: String(it?.question ?? ''), options: Array.isArray(it?.options) ? it.options.map(String) : [],
      ...(it?.kind === 'attention' ? { kind: 'attention', ...(it.action ? { action: String(it.action) } : {}), ...(it.link ? { link: String(it.link) } : {}) } : {}) })),
    ...(q?.stale ? { stale: true } : {}),
  };
}
function fmtCard(c) {
  const head = `card at=${c.at}  project=${c.projectId} conversation=${c.sessionId}${c.stale ? '  (stale: older than 3 days)' : ''}`;
  return head + '\n' + c.questions.map((it, i) => it.kind === 'attention'
    ? `  ${i + 1}. [id ${it.id ?? '?'}] NEEDS-ME FLAG${it.action ? ` (${it.action})` : ''}: ${it.question}${it.link ? `\n     link: ${it.link}` : ''}`
    : `  ${i + 1}. [id ${it.id ?? '?'}] ${it.question}${it.options.length ? `\n     options: ${it.options.join(' | ')}` : ''}`).join('\n');
}
/** HTTP 409 question_stale -> the card as it is now (or null), else undefined. */
function staleOf(err) {
  const b = err?.body;
  if (b && b.error === 'question_stale') return b.open ? questionCard(b.open) : null;
  return undefined;
}
function staleResult(stale) {
  const text = stale
    ? 'That card has changed (a stale `at` or an unknown id): nothing was done. The open card is now:\n' + fmtCard(stale) + '\nCall list_questions again if you need to, and retry with these ids.'
    : 'That card is no longer open (answered, dismissed or replaced): nothing was done. Call list_questions to see what is open.';
  return result(text, { status: 'stale', open: stale });
}

function fmtQueue(map, filter) {
  const rows = [];
  for (const [pid, items] of Object.entries(map ?? {})) {
    if (filter.projectId && pid !== filter.projectId) continue;
    for (const it of items ?? []) {
      if (filter.sessionId && it.sessionId !== filter.sessionId) continue;
      rows.push({ pid, ...it });
    }
  }
  if (!rows.length) return '(nothing queued)';
  rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return rows
    .map((r, i) => {
      const when = r.at ? new Date(r.at).toISOString() : '?';
      const head = `${i + 1}. id=${r.id}  project=${r.pid}  conversation=${r.sessionId ?? '?'}  queued=${when}`;
      const text = String(r.text ?? '').replace(/\s+/g, ' ').slice(0, 300);
      return `${head}\n   ${text}`;
    })
    .join('\n');
}

// MCP gives a server no way to READ a client's conversation — roots, sampling
// and elicitation are the only client primitives and none expose the transcript.
// So the only possible direction is the client pushing to us: this is how an
// external client (Claude Desktop, claude.ai) hands over what it worked out.
TOOLS.push({
  name: 'save_memory',
  description:
    'Save a durable note into one of this gateway\'s projects, so its future sessions know it. '
    + 'Use for a conclusion worth keeping — a decision, a gotcha, a convention — not for chat transcripts or anything already in the repo. '
    + 'The note is saved in canonical shared memory as a review proposal. Confirm it in the Memory workspace before automatic inclusion in future turns. Search confirmed knowledge with memory_search.',
  inputSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', description: 'id from list_projects' },
      name: { type: 'string', description: 'short kebab-case slug, e.g. "postgres-pool-limit"' },
      description: { type: 'string', description: 'one line explaining what this is, used when deciding relevance later' },
      content: { type: 'string', description: 'the note itself, markdown; state the fact and why it matters' },
    },
    required: ['projectId', 'name', 'description', 'content'],
    additionalProperties: false,
  },
});

/** Render whatever shape a code-graph/wiki route returns as readable text. */
function fmtCodegraph(tool, data) {
  if (data == null) return '(no result)';
  if (typeof data === 'string') return data;
  // Code query routes answer {text, isError}; wiki search answers {results:[…]}.
  if (typeof data.text === 'string') return data.text || '(no result)';
  if (Array.isArray(data.results)) {
    if (!data.results.length) return '(no matches)';
    return data.results.map((r) => `${r.path ?? r.ref ?? r.title ?? '?'}${r.score != null ? `  (score ${Number(r.score).toFixed(2)})` : ''}`).join('\n');
  }
  if (Array.isArray(data.items)) {
    if (!data.items.length) return '(none)';
    // page/read answers [{ref, content}] — the CONTENT is the point of the call,
    // so render it under its ref rather than listing bare paths.
    if (data.items.some((i) => i && typeof i.content === 'string')) {
      return data.items.map((i) => `# ${i.ref ?? '?'}\n\n${i.content ?? '(empty)'}`).join('\n\n---\n\n');
    }
    return data.items.map((i) => (typeof i === 'string' ? i : i.path ?? i.ref ?? i.title ?? JSON.stringify(i))).join('\n');
  }
  return JSON.stringify(data, null, 2);
}

function fmtHistory(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '(no messages)';
  return rows
    .filter((r) => r.role === 'user' || r.role === 'assistant')
    .map((r) => `[${r.role}${r.ts ? ' ' + r.ts : ''}]${r.sender ? '\nFrom: ' + (r.sender.conversationTitle || r.sender.kind) + (r.sender.projectName ? ' · ' + r.sender.projectName : '') : ''}\n${r.text}`)
    .join('\n\n');
}

/** Poll only the exact request; counts and timestamps cannot correlate replies. */
async function waitForReply(api, projectId, sid, messageId, waitSeconds) {
  const waitMs = Math.min(Math.max((waitSeconds || 0) * 1000, 0), 10 * 60 * 1000);
  const deadline = Date.now() + waitMs;
  if (!messageId) throw new Error('Gateway did not return a messageId; do not resend. Read conversation history or upgrade the gateway.');
  while (Date.now() < deadline) {
    await sleep(Math.min(3000, Math.max(0, deadline - Date.now())));
    const data = await api('/api/conversations/reply?' + new URLSearchParams({ projectId, sessionId: sid, messageId })).catch(() => null);
    if (data?.found && data.messages?.length) return { text: `reply from ${sid} (may still be streaming):\n\n${data.messages.map(r => r.text).join('\n\n')}`, status: 'reply', messages: messages(data.messages), truncated: !!data.truncated };
  }
  return { text: `No correlated reply observed within ${Math.round(waitMs / 1000)}s. The message may still be queued or running. Use read_reply with messageId ${messageId}; do not resend merely because this wait ended.`, status: 'reply_timeout', waitSeconds: Math.round(waitMs / 1000) };
}

const MEMORY_TOOLS = [
  [
    'memory_search',
    'Search reviewed gateway memory across conversations, projects and providers. Omit projectId for the current project; crossProject=true searches all shared knowledge. Results include bounded content excerpts, source links and revisions. Use nextOffset to continue and memory_read for the full note.',
    {
      query: { type: 'string' },
      projectId: { type: 'string' },
      sessionId: { type: 'string' },
      crossProject: { type: 'boolean' },
      offset: { type: 'integer', minimum: 0 },
      kind: { type: 'string' },
      limit: { type: 'number' },
    },
    ['query'],
  ],
  ['memory_source_search','Search eligible document passages with exact file versions and locators. Responses are bounded; pass nextOffset as offset to continue. Results respect memory settings, ownership, sharing grants, and this turn’s selected references.',{query:{type:'string'},limit:{type:'number'},offset:{type:'number'}},['query']],
  ['memory_source_read','Read up to five cited passages within a bounded response. Pass nextOffset as offset to continue. A source grant allows reading, never file editing.',{id:{type:'string'},versionId:{type:'string'},passageId:{type:'string'},offset:{type:'number'},limit:{type:'number'}},['id']],
  [
    'memory_read',
    'Read a shared memory body in bounded character pages. Pass nextOffset as offset to continue. Revisions, relationships and sources are metadata only; use memory_source_read for cited source passages. metadataTruncated reports omitted metadata.',
    { id: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 8000 } },
    ['id'],
  ],
  [
    'memory_propose',
    'Save durable facts, decisions or procedures automatically as memory proposals, with source references. No approval is needed to save. Keep conversation and Work knowledge local; use scope space and spaceId for knowledge intended for the owning Project bank. memory_context returns the current scope. Search existing memory first. Identical notes are reused; same-title corrections must use memory_update. The memory automation setting controls review: limited mode confirms new local conversation facts/decisions; full automatic mode also confirms eligible owned memories and corrections, including global and shared audiences. Sharing grants only allow reading, never editing.',
    {
      title: { type: 'string' },
      content: { type: 'string' },
      kind: { type: 'string', enum: ['fact', 'decision', 'preference'], description: 'fact (default): something true about the project; decision: a choice and why; preference: how the user wants things done' },
      scope: { type: 'string', enum: ['conversation', 'project', 'space', 'shared', 'global'] },
      projectId: { type: 'string' },
      sessionId: { type: 'string' },
      spaceId:{type:'string'},
      sources:{type:'array',maxItems:20,items:{type:'object',properties:{id:{type:'string'},label:{type:'string'},versionId:{type:'string'}},required:['id','label'],additionalProperties:false}},
      sharedProjectIds: { type: 'array', items: { type: 'string' } },
      tags: { type: 'array', items: { type: 'string' } },
    },
    ['title', 'content'],
  ],
  [
    'memory_update',
    'Correct an existing memory using its current revision. Full automatic memory management confirms eligible owned corrections immediately; other modes keep corrections for review. Shared read access does not permit editing. approve: true (with a reason) publishes the correction at once, ONLY for an operator client on the HTTP /mcp endpoint (no conversation identity) and only while the owner has turned on external memory approvals; a conversation running on this gateway is refused and keeps the automatic memory management rules.',
    {
      id: { type: 'string' },
      revision: { type: 'number' },
      title: { type: 'string' },
      content: { type: 'string' },
      sources:{type:'array',maxItems:20,items:{type:'object',properties:{id:{type:'string'},label:{type:'string'},versionId:{type:'string'}},required:['id','label'],additionalProperties:false}},
      approve: { type: 'boolean' },
      reason: { type: 'string', minLength: 1, maxLength: 200 },
    },
    ['id', 'revision', 'content'],
  ],
  [
    'memory_approve',
    'Confirm an existing proposed memory owned by this conversation or its Project using the current revision. Includes owned global and shared proposals in full automatic memory management. Read the note and its sources first; shared read access does not permit approval. An operator client on the HTTP /mcp endpoint (no conversation identity) may approve or reject any PROPOSED memory at its exact revision, with a reason, while the owner has turned on external memory approvals; reject restores the memory as it was before the proposal, or moves a never-confirmed proposal to recoverable trash. action reject is for that operator only.',
    { id: { type: 'string' }, revision: { type: 'integer', minimum: 1 }, action: { type: 'string', enum: ['approve', 'reject'] }, reason: { type: 'string', minLength: 1, maxLength: 200 } },
    ['id', 'revision'],
  ],
  [
    'memory_delete',
    'Move an owned memory to recoverable trash using its current revision and a concise reason. Requires full automatic memory management. Sources and version history remain available; shared read access does not permit deletion.',
    { id: { type: 'string' }, revision: { type: 'integer', minimum: 1 }, reason: { type: 'string', minLength: 1, maxLength: 160 } },
    ['id', 'revision', 'reason'],
  ],
  [
    'memory_context',
    'Preview the reviewed memories that this conversation would receive for a prompt.',
    { query: { type: 'string' }, projectId: { type: 'string' }, sessionId: { type: 'string' } },
    ['query'],
  ],
  [
    'memory_link',
    'Link two memories as related, supporting, contradicting or dependent knowledge.',
    {
      from: { type: 'string' },
      to: { type: 'string' },
      kind: { type: 'string', enum: ['related', 'supports', 'contradicts', 'depends_on'] },
    },
    ['from', 'to', 'kind'],
  ],
];
for (const [name, description, properties, required] of MEMORY_TOOLS)
  TOOLS.push({
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  });

// ---- Shared state store (docs/state-store-design.md). Records of what is
// deployed, owned or decided, each field with a basis and evidence.
const STATE_BASIS_HELP = 'Every field has a basis: observed (you or a producer saw it; needs at least one evidence item, and goes stale), declared (the owner said it: only when the evidence is the owner\'s own message, kind "message" with the projectId and sessionId of the conversation and either the messageId or a "quote" of the owner\'s exact words (8+ characters); x056 finds that message and checks a human sent it), or inferred (your reasoning; the weakest, and it cannot replace an observed or declared value).';
const stateScalar = { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] };
const stateEvidence = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['file', 'url', 'api', 'command', 'event', 'mcp', 'message'] },
    ref: { type: 'string' }, hash: { type: 'string' }, exitCode: { type: 'integer' },
    server: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' }, resultHash: { type: 'string' },
    projectId: { type: 'string' }, sessionId: { type: 'string' }, messageId: { type: 'string' }, quote: { type: 'string' }, at: { type: 'string' },
  },
  required: ['kind'],
  additionalProperties: false,
};
const STATE_TOOLS = [
  [
    'state_get',
    'Read one shared state record by id (for example release:x056-prod, ownership:graytern-backend, decision:valbox-no-aws): every field with its value, basis, evidence, age and a stale flag. Call this BEFORE claiming what is deployed, owned or decided. The revision it returns is the expected_revision for state_set.',
    { id: { type: 'string', description: 'type:slug, e.g. release:x056-prod' } },
    ['id'],
  ],
  [
    'state_list',
    'List shared state records as short rows (id, title, key fields with basis, stale fields). Filter by type (release, service, ownership, decision, account), scope (global, space:<id>, project:<id>), a text query and status (active by default, retired, or all).',
    { type: { type: 'string', enum: ['release', 'service', 'ownership', 'decision', 'account'] }, scope: { type: 'string' }, query: { type: 'string' }, status: { type: 'string', enum: ['active', 'retired', 'all'] }, limit: { type: 'integer', minimum: 1, maximum: 200 } },
    [],
  ],
  [
    'state_set',
    'Create or update a shared state record. Record a deploy, swap, ownership change or decision right after it happens, with evidence. expected_revision is the revision you read with state_get (0 to create; a create also needs title). fields maps a field name to {value, basis, evidence?, staleAfterMs?}. ' + STATE_BASIS_HELP + ' A weaker basis never replaces a stronger one (409 weaker_basis with the current value and its proof); a stale expected_revision is 409 state_stale with the current record. Fields the gateway measures itself (release backend, panel, pending, liveSince) are system-owned: only the gateway writes them, never you. reason is required, 1-200 characters. status "retired" retires a record (nothing is deleted).',
    {
      id: { type: 'string' },
      expected_revision: { type: 'integer', minimum: 0 },
      title: { type: 'string' },
      scope: { type: 'string' },
      status: { type: 'string', enum: ['active', 'retired'] },
      fields: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          properties: {
            value: stateScalar,
            basis: { type: 'string', enum: ['observed', 'declared', 'inferred'] },
            evidence: { type: 'array', items: stateEvidence, maxItems: 10 },
            staleAfterMs: { type: 'integer', minimum: 1000 },
          },
          required: ['value', 'basis'],
          additionalProperties: false,
        },
      },
      reason: { type: 'string', minLength: 1, maxLength: 200 },
    },
    ['id', 'expected_revision', 'fields', 'reason'],
  ],
  [
    'state_history',
    'The revisions of a shared state record, newest first: who wrote each change (actor), why, and each field\'s before and after with basis and evidence. Use it to see where a disputed value came from.',
    { id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } },
    ['id'],
  ],
  [
    'state_pin',
    'Pin (or unpin) a shared state record so its live fields appear in a "[Pinned state]" block at the top of every turn of a project or space, up to 12 records per scope. scope defaults to your own project (project:<id>); you may also use your project\'s space (space:<id>, see memory_context). Pin the records a project keeps relying on, such as its release and ownership.',
    { entity_id: { type: 'string', description: 'type:slug, e.g. release:x056-prod' }, pinned: { type: 'boolean' }, scope: { type: 'string', description: 'project:<id> or space:<id>; default your own project' } },
    ['entity_id', 'pinned'],
  ],
];
for (const [name, description, properties, required] of STATE_TOOLS)
  TOOLS.push({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });

// ---- per-conversation task list (docs/task-list-contract.md) ----
const TASK_HELP = 'Keep the list current: add a task for each piece of work the owner asks for that takes more than one step, mark it in_progress when you start it, mark it done when it is done (evidence is optional: a short note on what shows it, e.g. tests pass: 48 passed), and when only the owner can unblock it set it blocked with needs_owner and a blocked_reason.';
const TASK_STATUS = ['open', 'in_progress', 'blocked', 'done', 'dropped'];
const TASK_TOOLS = [
  [
    'task_list',
    'List a conversation\'s task list (yours by default; a delegate reads its orchestrator\'s): each task with id, title, status, assignee, blocked reason, evidence and revision, plus counts. Other conversations\' lists are readable; you may add to them (task_add) but not change or remove. ' + TASK_HELP,
    { project_id: { type: 'string' }, session_id: { type: 'string' } },
    [],
  ],
  [
    'task_add',
    'Add a task to YOUR conversation\'s task list (the owner sees it above the message box), or to another conversation\'s list with project_id and session_id (you may add there but not change or remove). ' + TASK_HELP + ' At most 50 tasks that are not done or dropped.',
    { project_id: { type: 'string' }, session_id: { type: 'string' }, title: { type: 'string', minLength: 1, maxLength: 200 }, details: { type: 'string', maxLength: 2000 }, status: { type: 'string', enum: ['open', 'in_progress'] }, assignee: { type: 'string', maxLength: 80, description: 'who does it, e.g. "worker · Sonnet" or "delegate worker-2"' } },
    ['title'],
  ],
  [
    'task_update',
    'Change a task on YOUR conversation\'s list by id (from task_list): status (open, in_progress, blocked, done, dropped), title, details, assignee, blocked_reason, needs_owner, evidence. evidence is optional: what shows it is done (e.g. tests pass: 48 passed). needs_owner (only with status blocked and a blocked_reason) flags this conversation as "Needs you" for the owner. When the owner answers or unblocks a task, move it out of blocked in that same turn. revision is optional: a stale one is 409 task_stale with the current task. ' + TASK_HELP,
    {
      id: { type: 'string' }, status: { type: 'string', enum: TASK_STATUS }, title: { type: 'string', minLength: 1, maxLength: 200 }, details: { type: 'string', maxLength: 2000 },
      assignee: { type: 'string', maxLength: 80 }, blocked_reason: { type: 'string', maxLength: 300 }, needs_owner: { type: 'boolean' }, evidence: { type: 'string', maxLength: 500, description: 'optional: what shows it is done' }, revision: { type: 'integer', minimum: 1 },
    },
    ['id'],
  ],
  [
    'task_remove',
    'Remove a task from YOUR conversation\'s list by id (a task added by mistake or no longer wanted). Prefer status dropped when the history should stay.',
    { id: { type: 'string' }, reason: { type: 'string', maxLength: 300 } },
    ['id'],
  ],
];
for (const [name, description, properties, required] of TASK_TOOLS)
  TOOLS.push({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
TOOLS.push(...WORKSPACE_TOOLS);
TOOLS.push(...CHAT_TOOLS);
TOOLS.push(...PROJECT_FILE_TOOLS);
for (const tool of PROJECT_FILE_TOOLS) OUTPUT_SCHEMAS[tool.name] = CHAT_OUTPUT;
for (const tool of CHAT_TOOLS) OUTPUT_SCHEMAS[tool.name] = CHAT_OUTPUT;
for (const tool of TOOLS) {
  if (!OUTPUT_SCHEMAS[tool.name]) throw new Error(`missing output schema: ${tool.name}`);
  tool.outputSchema = OUTPUT_SCHEMAS[tool.name];
  const readOnly = /^(list_|read_|search_|get_|code_|wiki_)/.test(tool.name) || ['chat_status', 'memory_search', 'memory_read', 'memory_context','memory_source_search','memory_source_read','state_get','state_list','state_history','task_list'].includes(tool.name);
  tool.annotations = { readOnlyHint: readOnly, destructiveHint: ['stop_chat', 'update_chat', 'stop_conversation', 'cancel_queued', 'cancel_scheduled', 'edit_queued', 'pause_scheduled', 'memory_update', 'memory_approve', 'memory_delete', 'dismiss_question', 'task_remove'].includes(tool.name), idempotentHint: readOnly, openWorldHint: ['send_chat_message', 'send_message', 'message_self', 'schedule_task', 'answer_question'].includes(tool.name) };

}

const inputValidator = new Ajv({ strict: true, allErrors: true });
const inputs = new Map(TOOLS.map(tool => [tool.name, inputValidator.compile(tool.inputSchema)]));
const botInputs = new Map(BOT_TOOLS.map(tool => [tool.name, inputValidator.compile(tool.inputSchema)]));

// A conversation's helpers as stored (older rows keep one `decisionMaker`).
const helpersOfRow = (c) => c.helpers || (c.decisionMaker === 'advisor' ? { advisor: true } : c.decisionMaker ? { router: c.decisionMaker } : {});
// `eff` is the picker that actually runs (the gateway's effectiveRouter):
// the saved one, else Jev by default while it has credits. undefined = an
// older gateway that does not report it, so the saved value is all we know.
const helperText = (h = {}, eff) => {
  const saved = h.router === 'none' ? undefined : h.router;
  const r = eff === undefined ? saved : eff || undefined;
  const picker = r && `${r === 'jev' ? 'Jev' : 'OpenAI Decisions'} picks model/effort${!h.router ? ' (default)' : ''}${h.lean ? ` (leaning ${h.lean})` : ''}`;
  return [h.advisor && 'advisor', h.team && 'agent team', picker || (h.router === 'none' ? 'own model/effort (chosen)' : '')].filter(Boolean).join(', ') || 'none';
};
const result = (text, structuredContent) => ({ content: [{ type: 'text', text: text + (structuredContent.delivery?.messageId ? `\nmessageId: ${structuredContent.delivery.messageId}` : '') }], structuredContent });
/** A relay checkpoint (HTTP 409 `relay_confirm_required`) from the gateway, or
 *  null for any other error. The api helpers attach the parsed body as
 *  `err.body`; the message test covers a helper that does not. */
const relayCheckpointOf = (err) => {
  const b = err?.body;
  if (b && b.error === 'relay_confirm_required') return { hops: b.hops, checkpointEvery: b.checkpointEvery, message: b.message || err.message };
  if (/call again with confirm_relay: true/.test(err?.message || '')) return { message: err.message };
  return null;
};
export const RELAY_CHECKPOINT_PREFIX = 'Not sent yet (relay checkpoint):';

/**
 * The new-conversation guard, run here before the HTTP call so the AI gets the
 * gateway's own message without a round trip (scripts/x056-new-conversation.mjs;
 * the gateway enforces the same rule). The bridge checks presence and shape;
 * whether a Codex model is in the live catalog is the gateway's call, since a
 * legacy id maps forward there. A Chat's send continues its one conversation,
 * so it is not a new one.
 */
export async function guardNewConversation(api, input, { projectId, teamField = 'team', titleField = 'title' } = {}) {
  if (checkNewConversationChoice(input, { teamField, titleField }).ok) return;
  if (projectId) {
    const reg = await api('/api/projects').catch(() => null);
    const list = Array.isArray(reg?.projects) ? reg.projects : Array.isArray(reg) ? reg : [];
    if (list.find((p) => p?.id === projectId)?.kind === 'chat') return;
  }
  const models = await api('/api/models').catch(() => null);
  const codexList = Array.isArray(models?.codex) ? models.codex.filter((m) => m && typeof m.slug === 'string').map((m) => ({ slug: m.slug, efforts: m.efforts })) : undefined;
  throw new Error(checkNewConversationChoice(input, { teamField, titleField, codexList }).message);
}
const relayFields = (r) => ({ ...(typeof r.hopsUntilCheck === 'number' ? { hopsUntilCheck: r.hopsUntilCheck } : {}),
  ...(typeof (r.hopsUntilCheck ?? r.hopsLeft) === 'number' ? { hopsLeft: r.hopsUntilCheck ?? r.hopsLeft } : {}), ...(r.confirmedCheckpoint ? { confirmedCheckpoint: true } : {}) });
const relayTail = (r) => {
  const n = r.hopsUntilCheck ?? r.hopsLeft;
  return [r.confirmedCheckpoint ? 'Relay checkpoint confirmed.' : '',
    typeof n === 'number' ? `${n} hop(s) until the next relay checkpoint (it asks you to confirm; it does not block).` : ''].filter(Boolean).join(' ');
};
const messages = (rows) => (Array.isArray(rows) ? rows : [])
  .filter((r) => r.role === 'user' || r.role === 'assistant')
  .map(({ role, text, ts, sender }) => ({ role, text, ...(ts !== undefined ? { ts } : {}), ...(sender ? { sender } : {}) }));


// ---- state tool rendering and calls ----
const stateAge = (ms) => ms < 90e3 ? `${Math.round(ms / 1000)}s` : ms < 90 * 60e3 ? `${Math.round(ms / 60e3)}m` : ms < 36 * 3600e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / 86400e3)}d`;
const stateFieldLine = (n, f) => {
  const tags = [f.basis, f.ageMs !== undefined ? stateAge(f.ageMs) + ' ago' : '', f.stale ? 'STALE' : '', f.unverified ? 'unverified' : ''].filter(Boolean);
  return `  ${n} = ${JSON.stringify(f.value)} [${tags.join(', ')}] by ${f.by || '?'}`
    + (Array.isArray(f.evidence) && f.evidence.length ? '\n' + f.evidence.map((e) => `      evidence: ${e.kind}${e.ref ? ' ' + e.ref : ''}${e.exitCode !== undefined ? ' exit ' + e.exitCode : ''}${e.server ? ` ${e.server}.${e.tool || ''}` : ''}${e.messageId ? ` message ${e.messageId}` : ''}${e.hash ? ' ' + e.hash : ''}${e.verified ? ' (verified)' : ''}`).join('\n') : '');
};
const stateEntityText = (e) => e
  ? [`${e.id} · ${e.title} · ${e.status} · ${e.scope} · revision ${e.revision}`, ...Object.entries(e.fields || {}).map(([n, f]) => stateFieldLine(n, f))].join('\n')
  : 'not found';
const stateErrorText = (err) => {
  const b = err?.body;
  if (!b || typeof b.error !== 'string') return null;
  return [`${b.error}: ${b.message || err.message}${b.field ? ` (field ${b.field})` : ''}`, ...(b.current ? ['Current record:', stateEntityText(b.current)] : [])].join('\n');
};
async function callStateTool(api, name, args) {
  const q = new URLSearchParams();
  const caller = SELF.projectId && SELF.sessionId ? { callerProjectId: SELF.projectId, callerSessionId: SELF.sessionId } : {};
  if (name === 'state_get') {
    q.set('id', args.id);
    try {
      const r = await api('/api/state/get?' + q);
      return result(stateEntityText(r.entity), { entity: r.entity });
    } catch (err) { throw Object.assign(new Error(stateErrorText(err) || err.message), err); }
  }
  if (name === 'state_list') {
    for (const k of ['type', 'scope', 'query', 'status', 'limit']) if (args[k] !== undefined) q.set(k, String(args[k]));
    const r = await api('/api/state/list?' + q);
    const rows = Array.isArray(r.rows) ? r.rows : [];
    const text = rows.length ? rows.map((x) => `${x.id} · ${x.title} · ${x.status} · rev ${x.revision}`
      + Object.entries(x.key || {}).map(([n, f]) => `\n  ${n} = ${JSON.stringify(f.value)} [${f.basis}${f.stale ? ', STALE' : ''}]`).join('')).join('\n') : 'no state records';
    return result(text, { rows });
  }
  if (name === 'state_history') {
    q.set('id', args.id);
    if (args.limit !== undefined) q.set('limit', String(args.limit));
    const r = await api('/api/state/history?' + q);
    const revisions = Array.isArray(r.revisions) ? r.revisions : [];
    return result(revisions.length ? revisions.map((v) => `rev ${v.revision} · ${v.at} · ${v.actor}\n  ${v.reason}\n` + Object.entries(v.changes || {}).map(([n, c]) => `  ${n}: ${JSON.stringify(c.before?.value ?? c.before ?? null)} -> ${JSON.stringify(c.after?.value ?? c.after ?? null)}${c.after?.basis ? ' [' + c.after.basis + ']' : ''}`).join('\n')).join('\n') : 'no revisions', { revisions });
  }
  if (name === 'state_pin') {
    const dg = !SELF.sessionId && process.env.X056_DELEGATE_ID ? { delegate: { of: process.env.X056_DELEGATE_OF || '', id: process.env.X056_DELEGATE_ID }, from: process.env.X056_RELAY_FROM || undefined } : {};
    const ownPid = SELF.projectId || (dg.delegate ? String(dg.delegate.of).split('/')[0] : '');
    const scope = args.scope || (ownPid ? `project:${ownPid}` : '');
    if (!scope) throw new Error('scope is required (project:<id> or space:<id>)');
    try {
      const r = await api('/api/state/pins', { method: 'POST', body: JSON.stringify({ scope, entityId: args.entity_id, pinned: args.pinned, ...caller, ...dg }) });
      const pins = Array.isArray(r.pins) ? r.pins : [];
      const text = `${args.pinned ? 'pinned' : 'unpinned'} ${args.entity_id} in ${r.scopeKey} (${pins.length} of ${r.limit})` + (pins.length ? '\n' + pins.map((p) => `  ${p.entityId}${p.entity ? ' · ' + p.entity.title : ' · (missing)'}`).join('\n') : '');
      return result(text, { scopeKey: r.scopeKey, pins, limit: r.limit });
    } catch (err) { throw Object.assign(new Error(stateErrorText(err) || err.message), err); }
  }
  // state_set
  const delegate = !SELF.sessionId && process.env.X056_DELEGATE_ID ? { delegate: { of: process.env.X056_DELEGATE_OF || '', id: process.env.X056_DELEGATE_ID }, from: process.env.X056_RELAY_FROM || undefined } : {};
  const body = { id: args.id, expectedRevision: args.expected_revision, ...(args.title !== undefined ? { title: args.title } : {}), ...(args.scope !== undefined ? { scope: args.scope } : {}), ...(args.status !== undefined ? { status: args.status } : {}), fields: args.fields, reason: args.reason, ...caller, ...delegate };
  try {
    const r = await api('/api/state/set', { method: 'POST', body: JSON.stringify(body) });
    const conflicts = Array.isArray(r.conflicts) ? r.conflicts : [];
    return result(`saved ${stateEntityText(r.entity)}` + (conflicts.length ? '\nConflict: ' + conflicts.map((c) => `${c.field} was ${JSON.stringify(c.previous?.value)} (${c.previous?.by}), now ${JSON.stringify(c.next?.value)}`).join('; ') : ''), { entity: r.entity, conflicts });
  } catch (err) { throw Object.assign(new Error(stateErrorText(err) || err.message), err); }
}


// ---- task tool rendering and calls ----
const taskLine = (t) => `[${String(t.status).replace('_', ' ')}${t.needsOwner ? ': needs you' : ''}] ${t.title}`
  + (t.assignee ? ` · ${t.assignee}` : '') + (t.blockedReason ? ` · blocked: ${t.blockedReason}` : '') + (t.evidence ? ` · evidence: ${t.evidence}` : '') + ` · id ${t.id} rev ${t.revision}`;
const taskCountsText = (c) => c ? `${c.open ?? 0} open, ${c.in_progress ?? 0} in progress, ${c.blocked ?? 0} blocked, ${c.done ?? 0} done, ${c.dropped ?? 0} dropped` : '';
const taskErrorText = (err) => {
  const b = err?.body;
  if (!b || typeof b.error !== 'string') return null;
  return `${b.error}: ${b.message || err.message}` + (b.task ? '\nCurrent task: ' + taskLine(b.task) : '');
};
async function callTaskTool(api, name, args) {
  const delegate = !SELF.sessionId && process.env.X056_DELEGATE_ID && String(process.env.X056_DELEGATE_OF || '').indexOf('/') > 0
    ? { delegate: { of: process.env.X056_DELEGATE_OF, id: process.env.X056_DELEGATE_ID }, from: process.env.X056_RELAY_FROM || undefined } : null;
  const own = SELF.projectId && SELF.sessionId
    ? { projectId: SELF.projectId, sessionId: SELF.sessionId }
    : delegate ? { projectId: String(delegate.delegate.of).split('/')[0], sessionId: String(delegate.delegate.of).slice(String(delegate.delegate.of).indexOf('/') + 1) } : null;
  const caller = SELF.projectId && SELF.sessionId ? { callerProjectId: SELF.projectId, callerSessionId: SELF.sessionId } : delegate ?? {};
  if (name === 'task_list') {
    if ((args.project_id || args.session_id) && !(args.project_id && args.session_id)) throw new Error('give project_id and session_id together');
    const target = args.project_id ? { projectId: args.project_id, sessionId: args.session_id } : own;
    if (!target) throw new Error('give project_id and session_id (this client has no conversation of its own)');
    const r = await api('/api/tasks?' + new URLSearchParams(target));
    const tasks = Array.isArray(r.tasks) ? r.tasks : [];
    return result((tasks.length ? tasks.map(taskLine).join('\n') : 'no tasks') + (r.counts ? `\n(${taskCountsText(r.counts)})` : ''), { tasks, counts: r.counts ?? {}, ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}) });
  }
  if (!own) throw new Error(`${name} needs a conversation identity (this client has none); it can only task_list`);
  const post = async (path, body) => {
    try { return await api(path, { method: 'POST', body: JSON.stringify({ ...own, ...body, ...caller }) }); }
    catch (err) { throw Object.assign(new Error(taskErrorText(err) || err.message), err); }
  };
  if (name === 'task_add') {
    if ((args.project_id || args.session_id) && !(args.project_id && args.session_id)) throw new Error('give project_id and session_id together');
    const r = await post('/api/tasks/add', { ...(args.project_id ? { projectId: args.project_id, sessionId: args.session_id } : {}), title: args.title, ...(args.details !== undefined ? { details: args.details } : {}), ...(args.status ? { status: args.status } : {}), ...(args.assignee !== undefined ? { assignee: args.assignee } : {}) });
    return result(`Added: ${taskLine(r.task)}`, { task: r.task });
  }
  if (name === 'task_update') {
    const body = { id: args.id };
    for (const [k, v] of [['status', args.status], ['title', args.title], ['details', args.details], ['assignee', args.assignee], ['blockedReason', args.blocked_reason], ['needsOwner', args.needs_owner], ['evidence', args.evidence], ['revision', args.revision]])
      if (v !== undefined) body[k] = v;
    const r = await post('/api/tasks/update', body);
    return result(`Updated: ${taskLine(r.task)}${r.task.needsOwner ? '\nThe owner sees "Needs you" on this conversation.' : ''}`, { task: r.task });
  }
  const r = await post('/api/tasks/remove', { id: args.id, ...(args.reason !== undefined ? { reason: args.reason } : {}) });
  return result(`Removed task ${args.id}.`, { ok: r.ok === true });
}

/** Compatibility entry point for callers that only need the legacy text. */
export async function callTool(api, name, args) {
  return (await callToolResult(api, name, args)).content[0].text;
}

/** One execution produces both representations; neither transport replays calls. */
export async function callToolResult(api, name, args) {
  if (BOT_TOOL_NAMES.has(name)) {
    if (!IS_BOT) throw new Error(`${name} is only available to the Bot`);
    const check = botInputs.get(name);
    if (!check(args)) throw new Error('Invalid tool arguments: ' + inputValidator.errorsText(check.errors));
    return callBotTool(api, name, args, SELF);
  }
  const validate = inputs.get(name);
  if (!validate) throw new Error(`unknown tool: ${name}`);
  // Before the schema check, so a missing choice gets the guard's message
  // (with the valid choices) rather than Ajv's "must have required property".
  if (name === 'create_chat') await guardNewConversation(api, { provider: args?.provider, model: args?.model, effort: args?.effort, team: args?.team, title: args?.name }, { titleField: 'name' });
  if (!validate(args)) throw new Error('Invalid tool arguments: ' + inputValidator.errorsText(validate.errors));
  if (WORKSPACE_TOOLS.some(tool => tool.name === name)) return callWorkspaceTool(api, name, args);
  if (CHAT_TOOLS.some(tool => tool.name === name)) return callChatTool(api, name, args, SELF, callToolResult);
  if (PROJECT_FILE_TOOLS.some(tool => tool.name === name)) return callProjectFileTool(api, name, args, SELF);

  if (STATE_TOOLS.some((t) => t[0] === name)) return callStateTool(api, name, args);
  if (TASK_TOOLS.some((t) => t[0] === name)) return callTaskTool(api, name, args);
  if(MEMORY_TOOLS.some(t=>t[0]===name)){
    const pid=args.projectId||SELF.projectId,sid=args.sessionId||(pid===SELF.projectId?SELF.sessionId:'');
    let path,body;
    if(name==='memory_search'){const query=new URLSearchParams({query:args.query||'',status:'confirmed',...(SELF.projectId&&SELF.sessionId?{callerProjectId:SELF.projectId,callerSessionId:SELF.sessionId}:{}),limit:String(Math.min(100,args.limit||20)),offset:String(args.offset||0),...(args.kind?{kind:args.kind}:{}),...(!args.crossProject&&pid?{projectId:pid,sessionId:sid||'',access:'context'}:{})});path='/api/memory/search?'+query;}
    else if(name==='memory_source_search'||name==='memory_source_read')path='/api/memory/source/'+(name==='memory_source_search'?'search':'read')+'?'+new URLSearchParams({...args,...(SELF.projectId&&SELF.sessionId?{callerProjectId:SELF.projectId,callerSessionId:SELF.sessionId}:{projectId:pid||'',sessionId:sid||'',access:'context'})});
    else if(name==='memory_read')path='/api/memory/entry?'+new URLSearchParams({id:args.id,...(SELF.projectId&&SELF.sessionId?{callerProjectId:SELF.projectId,callerSessionId:SELF.sessionId}:{})});
    else if(name==='memory_context')path='/api/memory/context?'+new URLSearchParams({projectId:pid,sessionId:sid||'',query:args.query||'',...(SELF.projectId&&SELF.sessionId?{callerProjectId:SELF.projectId,callerSessionId:SELF.sessionId}:{})});
    else if(name==='memory_link'){path='/api/memory/link';body={from:args.from,to:args.to,kind:args.kind,...(SELF.projectId&&SELF.sessionId?{callerProjectId:SELF.projectId,callerSessionId:SELF.sessionId}:{})};}
    else if(name==='memory_approve'||name==='memory_delete'){
      if(name==='memory_approve'&&args.action==='reject'&&SELF.projectId&&SELF.sessionId)throw new Error('A conversation cannot reject a proposal; use memory_delete with a reason');
      path='/api/memory/'+(name==='memory_approve'?'approve':'delete');body={...args,...delegateMarker()};}
    else {
      path='/api/memory/propose';const {id,revision,approve,reason,...entry}=args;
      // approve is the /mcp operator's; a conversation keeps the autoManage rules.
      if(approve&&SELF.projectId&&SELF.sessionId)throw new Error('approve is only for an operator client on the HTTP /mcp endpoint; a conversation’s corrections follow the automatic memory management rules');
      body={id,revision,entry:name==='memory_update'?entry:{...entry,projectId:entry.spaceId?undefined:pid,sessionId:entry.spaceId?undefined:sid,sources:entry.sources||[{label:'Agent proposal',projectId:pid,sessionId:sid}]},...(approve!==undefined?{approve}:{}),...(reason!==undefined?{reason}:{}),...(approve?delegateMarker():{})};}
    if(body&&['memory_propose','memory_update','memory_approve','memory_delete'].includes(name)&&SELF.projectId&&SELF.sessionId)Object.assign(body,{callerProjectId:SELF.projectId,callerSessionId:SELF.sessionId});
    if (name === 'memory_propose') {
      const query = new URLSearchParams({ query: args.title, limit: '20', ...(SELF.projectId && SELF.sessionId ? { callerProjectId: SELF.projectId, callerSessionId: SELF.sessionId } : { projectId: pid || '', sessionId: sid || '' }) });
      const known = await api('/api/memory/search?' + query);
      const normalize = text => String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const conflict = (known.entries || known.items || []).find(e => normalize(e.title) === normalize(args.title) && e.scope === (args.scope || 'project') && (args.spaceId ? e.spaceId === args.spaceId : e.projectId === pid) && normalize(e.content) !== normalize(args.content));
      if (conflict) throw new Error('Related memory already exists: ' + conflict.id + ' (revision ' + conflict.revision + '). Read it with memory_read and use memory_update for a correction. Use a distinct title if this is a separate fact.');
    }
    const rawData = await api(path,body?{method:'POST',body:JSON.stringify(body)}:undefined);
    const data = compactMemoryResult(name, rawData, args);
    const structured = name === 'memory_link' ? { relationships: data }
      : ['memory_propose','memory_update','memory_approve','memory_delete'].includes(name) ? { entry: data } : data;
    return result(JSON.stringify(data), structured);
  }

  if (CRON_TOOL_NAMES.has(name)) {
    if (name === 'list_scheduled') {
      const data = await api('/api/cron');
      return result(fmtJobs(data), data);
    }
    if (name === 'cancel_scheduled') {
      const res = await api('/api/cron/remove', { method: 'POST', body: JSON.stringify({ id: args.id }) });
      return result(res?.ok ? `cancelled scheduled job ${args.id}.` : `no scheduled job with id ${args.id}.`, { id: args.id, ok: res.ok });
    }
    if (name === 'pause_scheduled') {
      const job = await api('/api/cron/enabled', { method: 'POST', body: JSON.stringify({ id: args.id, enabled: !args.paused }) });
      return result(`job ${job.id} is now ${job.enabled ? 'active' : 'paused'} (${job.schedule}, ${job.tz}).`, { job });
    }
    if (name === 'schedule_task') {
      const projectId = args.projectId ?? SELF.projectId;
      if (!projectId) throw new Error('projectId is required (this client has no project of its own)');
      const sessionId = args.sessionId ?? (args.projectId ? undefined : SELF.sessionId || undefined);
      const choice = { provider: args.provider, model: args.model, effort: args.effort, team: args.team, title: args.title };
      if (!sessionId) await guardNewConversation(api, choice, { projectId });
      const job = await api('/api/cron', {
        method: 'POST',
        body: JSON.stringify({ schedule: args.schedule, prompt: args.prompt, projectId, sessionId, tz: args.tz, label: args.label, once: args.once, createdBy: SELF.sessionId || 'mcp',
          ...(!sessionId ? Object.fromEntries(Object.entries(choice).filter(([, v]) => v !== undefined)) : {}) }),
      });
      return result(`scheduled job ${job.id}: "${job.schedule}" in ${job.tz}${job.once ? ' — ONCE, then deleted' : ' (repeats)'}`
        + `${job.sessionId ? ` → conversation ${job.sessionId}` : ' → a new conversation each run'}.`
        + `\nUse list_scheduled to see it, cancel_scheduled to remove it.`, { job });
    }
  }
  if (QUEUE_TOOL_NAMES.has(name)) {
    if (name === 'list_queued') {
      const map = await api('/api/queue');
      const rows = Object.entries(map ?? {}).flatMap(([projectId, items]) =>
        (!args.projectId || projectId === args.projectId) ? (items ?? [])
          .filter((item) => !args.sessionId || item.sessionId === args.sessionId)
          .map((item) => ({ projectId, ...item })) : []);
      rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      return result(fmtQueue(map, { projectId: args.projectId, sessionId: args.sessionId }), { messages: rows });
    }
    if (name === 'cancel_queued') {
      const res = await api('/api/queue/remove', { method: 'POST', body: JSON.stringify({ projectId: args.projectId, id: args.id }) });
      return result(`cancelled queued message ${args.id} — it will not be delivered.`, { projectId: args.projectId, id: args.id, ok: res.ok });
    }
    if (name === 'edit_queued') {
      const res = await api('/api/queue/edit', { method: 'POST', body: JSON.stringify({ projectId: args.projectId, id: args.id, prompt: args.message }) });
      return result(`rewrote queued message ${args.id}; it keeps its place in the queue.`, { projectId: args.projectId, id: args.id, ok: res.ok });
    }
    if (name === 'stop_conversation') {
      const res = await api('/api/conversations/halt', {
        method: 'POST',
        body: JSON.stringify({ projectId: args.projectId, sessionId: args.sessionId, dropQueued: args.dropQueued }),
      });
      const parts = [];
      parts.push(res?.stopped ? 'stopped its running turn' : 'it had no turn running');
      parts.push(res?.dropped ? `dropped ${res.dropped} queued message(s)` : 'nothing was queued for it');
      return result(`${args.sessionId}: ${parts.join('; ')}.`, { projectId: args.projectId, sessionId: args.sessionId, stopped: res.stopped, dropped: res.dropped });
    }
    if (['delegate', 'delegate_followup', 'list_delegates', 'stop_delegate'].includes(name)) {
      // Reading and stopping reach any conversation; starting and instructing
      // delegates only your own.
      const other = args.projectId && args.sessionId && ['list_delegates', 'stop_delegate'].includes(name);
      if (!other && (!SELF.projectId || !SELF.sessionId)) throw new Error(name + ' is only available to a conversation running on this gateway (a delegate cannot delegate)');
      const self = other ? { projectId: args.projectId, sessionId: args.sessionId } : { projectId: SELF.projectId, sessionId: SELF.sessionId };
      const clip = (d) => ({ id: d.id, role: d.role, provider: d.provider, ...(d.model ? { model: d.model } : {}), ...(d.effort ? { effort: d.effort } : {}), status: d.working ? 'working' : d.status, turns: d.turns, queued: (d.pending || []).length, ...(d.dismissedAt ? { dismissed: true } : {}),
        ...(d.lastReport ? { lastReport: { at: d.lastReport.at, gate: d.lastReport.gate, status: d.lastReport.status, text: d.lastReport.text } } : {}) });
      if (name === 'delegate') {
        const d = await api('/api/delegates', { method: 'POST', body: JSON.stringify({ ...self, role: args.role, brief: args.brief, provider: args.provider, model: args.model, effort: args.effort, targetProjectId: args.projectId, advisor: args.advisor }) });
        return result(`Delegate ${d.role} (${d.id}) started on ${d.provider}${d.model ? ' · ' + d.model : ''}. Its report will come back to you when it finishes: do not wait or poll.`, { id: d.id, role: d.role, provider: d.provider, status: 'working' });
      }
      if (name === 'delegate_followup') {
        const r = await api('/api/delegates/followup', { method: 'POST', body: JSON.stringify({ ...self, id: args.id, message: args.message }) });
        return result(r.status === 'queued' ? `${args.id} is still working; the instruction runs when its current turn ends.` : `${args.id} is working on it. Its report will come back to you.`, { id: r.id, status: r.status });
      }
      if (name === 'list_delegates') {
        const q = new URLSearchParams({ ...self, ...(args.id ? { id: args.id } : {}) });
        const r = await api('/api/delegates?' + q);
        const list = (r.delegates || []).filter((d) => args.id || args.include_dismissed === true || !d.dismissedAt).map(clip);
        const hidden = (r.delegates || []).length - list.length;
        const text = (list.length ? list.map((d) => `${d.id} ${d.role} · ${d.provider}${d.model ? ' ' + d.model : ''} · ${d.status}${d.dismissed ? ' · dismissed' : ''}${d.queued ? ` (+${d.queued} queued)` : ''}${d.lastReport ? `\n  last report (${d.lastReport.gate}): ${args.id ? d.lastReport.text : d.lastReport.text.split('\n')[0]}` : ''}`).join('\n') : hidden ? 'No active delegates.' : 'No delegates yet.') + (hidden ? `\n(${hidden} dismissed: include_dismissed to list them)` : '');
        return result(text, { delegates: list });
      }
      const r = await api('/api/delegates/stop', { method: 'POST', body: JSON.stringify({ ...self, ...(args.id ? { id: args.id } : {}) }) });
      if (args.dismiss !== true) return result(`Stopped ${r.stopped} delegate(s).`, { stopped: r.stopped });
      const x = await api('/api/delegates/dismiss', { method: 'POST', body: JSON.stringify({ ...self, ...(args.id ? { id: args.id } : { all: 'all' }) }) });
      return result(`Stopped ${r.stopped} and dismissed ${x.dismissed} delegate(s).`, { stopped: r.stopped, dismissed: x.dismissed });
    }
    if (name === 'set_helpers') {
      const target = args.projectId && args.sessionId ? { projectId: args.projectId, sessionId: args.sessionId } : { projectId: SELF.projectId, sessionId: SELF.sessionId };
      if (!target.projectId || !target.sessionId) throw new Error('give projectId and sessionId (this client has no conversation of its own)');
      const patch = Object.fromEntries(['advisor', 'team', 'router', 'lean'].filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
      if (!Object.keys(patch).length) throw new Error('name at least one helper: advisor, team, router or lean');
      const r = await api('/api/conversations/helpers/patch', { method: 'POST', body: JSON.stringify({ ...target, ...patch }) });
      return result('Helpers now: ' + helperText(r.helpers, r.effectiveRouter) + '. Takes effect from its next turn.', { projectId: target.projectId, sessionId: target.sessionId, helpers: r.helpers, ...(r.effectiveRouter !== undefined ? { effectiveRouter: r.effectiveRouter } : {}) });
    }
    if (name === 'quick_decision') {
      if (!SELF.projectId || !SELF.sessionId) throw new Error('quick_decision is only available to a conversation running on this gateway');
      const d = await api('/api/jev/fork', { method: 'POST', body: JSON.stringify({ projectId: SELF.projectId, sessionId: SELF.sessionId, question: args.question, options: args.options, context: args.context }) });
      const sure = d.confidence != null ? ` (${Math.round(d.confidence * 100)}% sure)` : '';
      const text = d.verdict === 'sharp'
        ? `SHARP: ${d.choice}${sure}. Follow it.`
        : `SPLIT${d.choice ? `: leaning ${d.choice}${sure}, too close to call` : ''}${d.error ? ` (${d.error})` : ''}. Decide this one yourself.`;
      return result(text, { verdict: d.verdict, backend: d.backend, latencyMs: d.latencyMs, ...(d.choice ? { choice: d.choice } : {}), ...(d.confidence != null ? { confidence: d.confidence } : {}), ...(d.error ? { error: d.error } : {}) });
    }
    if (name === 'steer' || (name === 'message_self' && args.steer)) {
      const text = name === 'steer' ? args.text : args.message;
      const target = name === 'steer' && (args.project_id || args.session_id) ? { projectId: args.project_id, sessionId: args.session_id } : {};
      const delegateOf = process.env.X056_DELEGATE_OF || '', delegateId = process.env.X056_DELEGATE_ID || '';
      if (!target.sessionId && !(SELF.projectId && SELF.sessionId) && !(delegateOf && delegateId)) {
        throw new Error(`${name} with no target is only available to a conversation (or delegate) running on this gateway; give project_id and session_id`);
      }
      if (target.sessionId && !target.projectId) throw new Error('give project_id with session_id');
      let r;
      try {
        r = await api('/api/conversations/steer', {
          method: 'POST',
          body: JSON.stringify({ ...target, prompt: text, from: SELF.sessionId || process.env.X056_RELAY_FROM || undefined,
            ...(SELF.projectId && SELF.sessionId ? { self: SELF } : {}), ...(delegateOf && delegateId ? { delegate: { of: delegateOf, id: delegateId } } : {}),
            ...(name === 'steer' && args.confirm_relay ? { confirmRelay: true } : {}) }),
        });
      } catch (err) {
        const cp = relayCheckpointOf(err);
        if (!cp) throw err;
        return result(`${RELAY_CHECKPOINT_PREFIX} ${cp.message}`, { delivered: 'relay_checkpoint', ...(target.projectId ? { projectId: target.projectId } : {}), ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          ...(typeof cp.hops === 'number' ? { hops: cp.hops } : {}), ...(typeof cp.checkpointEvery === 'number' ? { checkpointEvery: cp.checkpointEvery } : {}), note: cp.message });
      }
      let out = { delivered: r.delivered, ...(r.projectId ? { projectId: r.projectId } : {}), ...(r.sessionId ? { sessionId: r.sessionId } : {}), ...(r.messageId ? { messageId: r.messageId } : {}),
        ...relayFields(r), ...(typeof r.remaining === 'number' ? { remaining: r.remaining } : {}), ...(r.id ? { id: r.id } : {}), ...(r.approvalId ? { approvalId: r.approvalId } : {}) };
      if (r.delivered === 'pending_approval') {
        const a = await waitForApproval(api, r.approvalId);
        const status = a.status === 'approved' ? (a.error ? 'failed' : a.delivered || (a.queued ? 'queued' : 'started')) : a.status === 'pending' ? 'pending_approval' : a.status;
        out = { ...out, delivered: status, ...(a.resultSessionId ? { sessionId: a.resultSessionId } : {}), ...(a.note ? { note: a.note } : {}), ...(a.error ? { error: a.error } : {}) };
      }
      const said = {
        steered: 'steered into the running turn: it reads this now, inside that turn.',
        queued: 'not steered (no turn was running there to take it): queued, delivered when its current turn ends or right away if idle.',
        started: 'not steered (that conversation was not running a turn): delivered as a new message, which started a turn.',
        pending_approval: 'still awaiting the operator\'s approval: not delivered.',
        denied: 'the operator DENIED it: not delivered.',
        expired: 'the approval request expired: not delivered.',
        failed: 'approved, but delivery failed: ' + (out.error || 'unknown error'),
      }[out.delivered] || String(out.delivered);
      const tail = [out.note, relayTail(out), typeof out.remaining === 'number' ? `${out.remaining} self-message(s) left before a human message is required.` : ''].filter(Boolean).join('\n');
      return result(said + (tail ? '\n' + tail : ''), out);
    }
    if (name === 'message_self') {
      if (!SELF.projectId || !SELF.sessionId) {
        throw new Error('message_self is only available to a conversation running on this gateway (no self identity in this client)');
      }
      const res = await api('/api/queue/self', {
        method: 'POST',
        body: JSON.stringify({ projectId: SELF.projectId, sessionId: SELF.sessionId, prompt: args.message }),
      });
      return result(`queued for yourself (id ${res?.id ?? '?'}). It starts a new turn as soon as this one ends.\n`
        + `${res?.remaining != null ? `${res.remaining} consecutive self-message(s) left before a human message is required.` : ''}`, { id: res.id, remaining: res.remaining });
    }
  }
  if (QUESTION_TOOL_NAMES.has(name)) return callQuestionTool(api, name, args);
  if (CODEGRAPH_TOOL_NAMES.has(name)) {
    const res = await api('/api/codegraph/call', {
      method: 'POST',
      body: JSON.stringify({ tool: name, args }),
    });
    const data = res?.data ?? res;
    // Query routes return text/isError; wiki routes return typed results/items.
    return result(fmtCodegraph(name, data), data);
  }
  if (name === 'save_memory') {
    const res = await api('/api/memories/save', {
      method: 'POST',
      body: JSON.stringify({
        projectId: args.projectId,
        name: args.name,
        description: args.description,
        content: args.content,
        source: 'claude-desktop',
      }),
    });
    if(res?.shared)return result(`Saved shared memory ${res.id} (${res.status}). Review it in Memory before automatic context inclusion. Search confirmed notes with memory_search.`, res);
    const where = res?.accounts?.length ? ` on ${res.accounts.length} account(s)` : '';
    return result(`Saved memory ${res?.file}${where}.`, res);
  }
  if (name === 'list_projects') {
    const reg = await api('/api/projects');
    const list = (reg.projects || reg || []).map((p) => ({ id: p.id, name: p.name, cwd: p.cwd ?? null, kind: p.kind || 'project', provider: p.provider || 'claude', current: p.id === reg.current,
      ...(p.parentProjectId ? { parentProjectId: p.parentProjectId, membershipRevision: p.membershipRevision ?? 0 } : {}) }));
    return result(JSON.stringify(list, null, 2), { projects: list });
  }
  if (name === 'list_conversations') {
    const reg = await api('/api/projects');
    const p = (reg.projects || reg || []).find((x) => x.id === args.projectId);
    if (!p) throw new Error('unknown projectId — use list_projects');
    const convs = (p.conversations || []).map((c) => ({ sessionId: c.sessionId, title: c.title, provider: c.provider || 'claude', model: c.model, effort: c.effort, ...(c.provider === 'codex' ? { speed: c.speed || 'off' } : {}), createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : undefined, current: c.sessionId === p.lastSessionId, helpers: helpersOfRow(c), ...(c.effectiveRouter !== undefined ? { effectiveRouter: c.effectiveRouter } : {}) }));
    return result(JSON.stringify(convs, null, 2), { conversations: convs });
  }
  if (name === 'read_conversation') {
    const limit = args.limit && args.limit > 0 ? Math.floor(args.limit) : 30;
    const rows = await api(`/api/conversations/history?projectId=${encodeURIComponent(args.projectId)}&sessionId=${encodeURIComponent(args.sessionId)}&limit=${limit}&strict=true&messages=1`);
    // Its helpers and delegates, so a reader can see and then steer them.
    const state = await api(`/api/conversations/helpers?projectId=${encodeURIComponent(args.projectId)}&sessionId=${encodeURIComponent(args.sessionId)}`).catch(() => null);
    const team = (state?.delegates || []).filter((d) => !d.dismissedAt).map((d) => ({ id: d.id, role: d.role, provider: d.provider, status: d.working ? 'working' : d.status }));
    const head = state ? `[helpers: ${helperText(state.helpers, state.effectiveRouter)}${state.speed && state.speed !== 'off' ? ` · speed: ${state.speed}` : ''}${team.length ? ` · delegates: ${team.map((d) => d.role + ' ' + d.status).join(', ')}` : ''}]\n\n` : '';
    return result(head + fmtHistory(rows), { messages: messages(rows), ...(state ? { helpers: state.helpers, ...(state.speed ? { speed: state.speed } : {}), ...(state.effectiveRouter !== undefined ? { effectiveRouter: state.effectiveRouter } : {}), delegates: team } : {}) });
  }
  if (name === 'send_message') {
    if (!args.sessionId) await guardNewConversation(api, { provider: args.provider, model: args.model, effort: args.effort, team: args.helpers?.team, title: args.title }, { projectId: args.projectId, teamField: 'helpers.team' });
    let requested;
    try { requested = await api('/api/conversations/send', {
      method: 'POST',
      // `from` is OUR identity from the per-turn config, not something the
      // model chose: it is what lets the gateway count this exchange's hops.
      // A delegate has no identity of its own; its sends count against its
      // orchestrator's chain (X056_RELAY_FROM) rather than starting a new one.
      body: JSON.stringify({ projectId: args.projectId, sessionId: args.sessionId, prompt: args.message, ...(args.provider !== undefined && !args.sessionId ? { provider: args.provider } : {}), ...(args.title !== undefined && !args.sessionId ? { title: args.title } : {}), model: args.model, effort: args.effort, ...(args.speed !== undefined ? { speed: args.speed } : {}), from: SELF.sessionId || process.env.X056_RELAY_FROM || undefined, ...(args.helpers ? { helpers: args.helpers } : {}), ...(args.steer ? { steer: true } : {}), ...(args.worktree === true && !args.sessionId ? { worktree: true } : {}), ...(args.confirm_relay ? { confirmRelay: true } : {}) }),
    }); } catch (err) {
      // A relay checkpoint is a question for the model, not a failure: plain
      // text it answers by stopping or by calling again with confirm_relay.
      const cp = relayCheckpointOf(err);
      if (!cp) throw err;
      return result(`${RELAY_CHECKPOINT_PREFIX} ${cp.message}`, { delivery: { mode: 'auto', projectId: args.projectId, ...(args.sessionId ? { sessionId: args.sessionId } : {}), status: 'relay_checkpoint',
        ...(typeof cp.hops === 'number' ? { hops: cp.hops } : {}), ...(typeof cp.checkpointEvery === 'number' ? { checkpointEvery: cp.checkpointEvery } : {}), note: cp.message } });
    }
    // Two modes, chosen by the OPERATOR in the panel (not by us): 'auto' delivers
    // straight away, 'approval' waits for them to approve it. Either way, if that
    // conversation is mid-turn the message goes on its queue rather than failing.
    if (requested.mode === 'auto') {
      const sid = requested.sessionId;
      const delivery = { mode: 'auto', projectId: args.projectId, sessionId: sid, messageId: requested.messageId, ...relayFields(requested) };
      const where = requested.steered
        ? `steered into its running turn — it reads this now, inside that turn.`
        : requested.queued
        ? `queued — that conversation is mid-turn, so it will be delivered the moment its current turn ends.`
        : `delivered — its turn is running now.`;
      // Say how far the next relay checkpoint is, so a caller can close the
      // loop deliberately rather than only when it is asked to confirm.
      const tail = relayTail(requested);
      const left = tail ? `\n${tail}` : '';
      if (!args.waitSeconds || requested.queued || requested.steered) {
        return result(`sent (automatic mode). ${where}\nsessionId: ${sid}\nUse read_reply with this messageId to fetch the exact reply later.${left}`, { delivery: { ...delivery, status: requested.steered ? 'steered' : requested.queued ? 'queued' : 'sent' } });
      }
      const { text, ...reply } = await waitForReply(api, args.projectId, sid, requested.messageId, args.waitSeconds);
      return result(text + left, { delivery: { ...delivery, ...reply } });
    }
    // Approval mode: the send does NOT happen yet — wait for the human operator's
    // decision in the panel (or the request to expire) before anything is sent.
    const delivery = { mode: 'approval', projectId: args.projectId, approvalId: requested.approvalId, messageId: requested.messageId };
    const approval = await waitForApproval(api, requested.approvalId);
    if (approval.status === 'pending') return result('still awaiting the operator\'s approval — not sent. It will expire soon; try again later if this is still needed.', { delivery: { ...delivery, status: 'pending' } });
    if (approval.status === 'expired') return result('the approval request expired before the operator responded — not sent.', { delivery: { ...delivery, status: 'expired' } });
    if (approval.status === 'denied') return result('the operator DENIED this message — it was not sent.', { delivery: { ...delivery, status: 'denied' } });
    if (approval.error) return result(`approved, but the send itself failed: ${approval.error}`, { delivery: { ...delivery, status: 'failed', error: approval.error } });
    const sid = approval.resultSessionId;
    delivery.sessionId = sid;
    delivery.messageId = requested.messageId || approval.sender?.messageId;
    if (approval.note) delivery.note = approval.note;
    if (approval.delivered === 'steered') {
      return result(`approved and steered into its running turn — it reads this now.\nsessionId: ${sid}`, { delivery: { ...delivery, status: 'steered' } });
    }
    if (approval.queued) {
      return result(`approved and queued — that conversation is mid-turn, so it will be delivered when its current turn ends.\nsessionId: ${sid}\nUse read_reply with this messageId to fetch the exact reply later.`, { delivery: { ...delivery, status: 'queued' } });
    }
    const waitMs = Math.min(Math.max((args.waitSeconds || 0) * 1000, 0), 10 * 60 * 1000);
    if (waitMs <= 0) {
      return result(`sent — the turn is running.\nsessionId: ${sid}\nUse read_reply (projectId=${args.projectId}, sessionId=${sid}, messageId=${delivery.messageId}) to fetch its reply.`, { delivery: { ...delivery, status: 'sent' } });
    }
    const { text, ...reply } = await waitForReply(api, args.projectId, sid, delivery.messageId, args.waitSeconds);
    return result(text, { delivery: { ...delivery, ...reply } });
  }
  throw new Error(`unknown tool: ${name}`);
}

/** ask_user, list_questions, edit_question, dismiss_question, answer_question
 *  (docs/question-tools-contract.md). One request each, except an answer to
 *  another conversation's card in approval mode, which waits like send_message. */
async function callQuestionTool(api, name, args) {
  // OUR identity from the per-turn config; a delegate has none of its own and
  // acts as its orchestrator's relay chain (X056_RELAY_FROM), as send_message does.
  const from = SELF.sessionId || process.env.X056_RELAY_FROM || '';
  // ...and it says it is a delegate, so the gateway refuses its card
  // mutations instead of taking them as the orchestrator's own.
  const asDelegate = process.env.X056_DELEGATE_ID ? { delegateId: process.env.X056_DELEGATE_ID } : {};
  const named = !!(args.project_id || args.session_id);
  if (named && !(args.project_id && args.session_id)) throw new Error('give project_id and session_id together');
  const target = named ? { projectId: args.project_id, sessionId: args.session_id } : { projectId: SELF.projectId, sessionId: SELF.sessionId };
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });

  if (name === 'list_questions') {
    if (!args.all && (!target.projectId || !target.sessionId)) throw new Error('give project_id and session_id, or all: true (this client has no conversation of its own)');
    const raw = await api('/api/questions' + (args.all ? '' : '?' + new URLSearchParams(target)));
    const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.questions) ? raw.questions : [];
    // Filtered here too, so an older gateway that ignores the query still answers right.
    const cards = rows.filter((r) => args.all || (r?.projectId === target.projectId && r?.sessionId === target.sessionId)).map(questionCard);
    const none = args.all ? 'No open question cards.' : 'No open question card on that conversation.';
    return result(cards.length ? cards.map(fmtCard).join('\n\n') : none, { cards });
  }

  if (name === 'ask_user') {
    if (!SELF.projectId || !SELF.sessionId) throw new Error('ask_user needs a conversation identity; delegates report NEEDS HUMAN instead');
    const r = await post('/api/questions/ask', {
      from: SELF.sessionId, ...asDelegate, projectId: SELF.projectId, sessionId: SELF.sessionId,
      questions: args.questions.map((q) => ({ question: q.question, options: q.options ?? [] })),
      ...(args.replace ? { replace: true } : {}),
    });
    if (r?.status === 'recorded_autopilot') {
      return result('No card opened: autopilot is on, so the question was recorded for the autopilot recap, which asks the user when the run ends.',
        { status: 'recorded_autopilot', projectId: SELF.projectId, sessionId: SELF.sessionId });
    }
    const card = questionCard({ projectId: SELF.projectId, sessionId: SELF.sessionId, ...r });
    const ids = card.questions.map((q) => q.id).filter(Boolean);
    return result(`Card open (at=${card.at}, ids ${ids.join(', ') || '?'}). End your turn now: the user's answer arrives as your next message.`,
      { status: 'open', projectId: card.projectId, sessionId: card.sessionId, at: card.at, questions: card.questions });
  }

  if (name === 'flag_needs_me') {
    if (!SELF.projectId || !SELF.sessionId) throw new Error('flag_needs_me needs a conversation identity; delegates report NEEDS HUMAN instead');
    const r = await post('/api/questions/flag', {
      from: SELF.sessionId, ...asDelegate, projectId: SELF.projectId, sessionId: SELF.sessionId,
      reason: args.reason, ...(args.action ? { action: args.action } : {}), ...(args.link ? { link: args.link } : {}),
    });
    const card = questionCard({ projectId: SELF.projectId, sessionId: SELF.sessionId, ...r });
    const id = typeof r?.id === 'string' ? r.id : '';
    return result(`Flagged: the owner sees "Needs you" on this conversation (at=${card.at}, id ${id || '?'}). It clears when they message this conversation; dismiss it yourself with dismiss_question (at=${card.at}, ids [${id || '?'}]) once it no longer applies. Keep doing what you can without it, or end your turn.`,
      { status: 'flagged', projectId: card.projectId, sessionId: card.sessionId, at: card.at, ...(id ? { id } : {}), questions: card.questions });
  }

  if (!from) throw new Error(`${name} needs a conversation identity (this client has none); it can only list_questions`);
  if (!target.projectId || !target.sessionId) throw new Error('give project_id and session_id');
  const where = { projectId: target.projectId, sessionId: target.sessionId };

  if (name === 'edit_question') {
    if (args.question === undefined && args.options === undefined) throw new Error('give question or options (or both) to change');
    let r;
    try {
      r = await post('/api/questions/edit', { from, ...asDelegate, ...where, at: args.at, id: args.id, reason: args.reason,
        ...(args.question !== undefined ? { question: args.question } : {}), ...(args.options !== undefined ? { options: args.options } : {}) });
    } catch (err) { const s = staleOf(err); if (s === undefined) throw err; return staleResult(s); }
    const card = Array.isArray(r?.questions) ? questionCard({ ...where, at: args.at, ...r }) : undefined;
    return result(`Edited question ${args.id} on the card at=${args.at}. The user sees "Question edited by <this conversation>: ${args.reason}".${card ? '\n' + fmtCard(card) : ''}`,
      { status: 'edited', ...where, at: args.at, id: args.id, ...(card ? { card } : {}) });
  }

  const own = target.projectId === SELF.projectId && target.sessionId === SELF.sessionId;
  const base = { ...where, at: args.at, ...(args.ids ? { ids: args.ids } : {}) };
  const action = name === 'dismiss_question' ? 'dismiss' : 'answer';
  let r;
  try {
    r = await post('/api/questions/close', { from, ...asDelegate, ...where, at: args.at, ...(args.ids ? { ids: args.ids } : {}), action,
      ...(action === 'dismiss' ? { reason: args.reason } : { answer: args.answer }), ...(args.confirm_relay ? { confirmRelay: true } : {}) });
  } catch (err) {
    const s = staleOf(err);
    if (s !== undefined) return staleResult(s);
    const cp = relayCheckpointOf(err);
    if (!cp) throw err;
    return result(`${RELAY_CHECKPOINT_PREFIX} ${cp.message}`, { status: 'relay_checkpoint', ...where, at: args.at, cardClosed: false,
      ...(typeof cp.hops === 'number' ? { hops: cp.hops } : {}), ...(typeof cp.checkpointEvery === 'number' ? { checkpointEvery: cp.checkpointEvery } : {}), note: cp.message });
  }
  r = r || {};
  const what = args.ids ? `question(s) ${args.ids.join(', ')}` : 'the whole card';
  if (action === 'dismiss' && (r.status === 'dismissed' || (own && !r.mode))) {
    return result(`Dismissed ${what} (at=${args.at}). The user sees "Question dismissed by <this conversation>: ${args.reason}".`,
      { status: 'dismissed', ...base, cardClosed: true });
  }
  if (action === 'answer' && (own || r.status === 'answered')) {
    const closed = r.cardClosed !== false;
    return result(`Answered ${what} on your own card (at=${args.at})${closed ? '; it is closed' : ''}. Carry on in this turn.${r.note ? '\n' + r.note : ''}`,
      { status: 'answered', ...base, cardClosed: closed, ...(r.note ? { note: String(r.note) } : {}) });
  }
  // Another conversation's card: a delivery receipt. The card closes at delivery.
  let status = r.delivered || (r.status && r.status !== 'open' ? r.status : '') || (r.mode === 'approval' ? 'pending_approval' : r.steered ? 'steered' : r.queued ? 'queued' : 'sent');
  let out = { ...base, ...(r.sessionId ? { sessionId: r.sessionId } : {}), ...(r.messageId ? { messageId: r.messageId } : {}), ...(r.approvalId ? { approvalId: r.approvalId } : {}), ...relayFields(r),
    ...(typeof r.cardClosed === 'boolean' ? { cardClosed: r.cardClosed } : {}), ...(r.note ? { note: String(r.note) } : {}), ...(r.error ? { error: String(r.error) } : {}) };
  if (status === 'pending' && r.approvalId) status = 'pending_approval';
  if (status === 'pending_approval' && r.approvalId) {
    const a = await waitForApproval(api, r.approvalId);
    status = a.status === 'approved' ? (a.error ? 'failed' : a.delivered || (a.queued ? 'queued' : 'sent')) : a.status === 'pending' ? 'pending_approval' : a.status;
    out = { ...out, ...(a.resultSessionId ? { sessionId: a.resultSessionId } : {}), ...(typeof a.cardClosed === 'boolean' ? { cardClosed: a.cardClosed } : {}),
      ...(a.note ? { note: String(a.note) } : {}), ...(a.error ? { error: String(a.error) } : {}) };
  }
  const delivered = ['sent', 'queued', 'steered', 'started'].includes(status);
  if (status === 'started') status = 'sent';
  // A note on a delivered message is the gateway saying why the card did NOT
  // close ('card already closed'); without either, delivery closed it.
  if (typeof out.cardClosed !== 'boolean') out.cardClosed = delivered && !out.note;
  const said = {
    sent: 'delivered to that conversation as a message (its turn is running now).',
    queued: 'queued for that conversation (it is mid-turn); it reads it when its current turn ends.',
    steered: 'steered into that conversation\'s running turn.',
    pending_approval: 'still awaiting the operator\'s approval: not delivered, and the card stays open.',
    denied: 'the operator DENIED it: not delivered, and the card stays open.',
    expired: 'the approval request expired: not delivered, and the card stays open.',
    failed: 'approved, but delivery failed: ' + (out.error || 'unknown error'),
  }[status] || String(status);
  const closedLine = delivered ? (out.cardClosed ? 'The card is closed.' : 'The card was NOT closed.') : '';
  const tail = [closedLine, out.note, relayTail(out)].filter(Boolean).join('\n');
  return result(`${action === 'dismiss' ? 'Dismissal' : 'Answer'} ${said}${tail ? '\n' + tail : ''}`, { status, ...out });
}

/** Wait for the operator's decision on an approval -- and, for an approved
 *  steer, for its delivery (`delivering`) -- or the request's expiry. */
async function waitForApproval(api, approvalId) {
  const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000 + 15000; // give the server's own 10min timeout time to land first
  const approvalDeadline = Date.now() + APPROVAL_TIMEOUT_MS;
  const statusUrl = `/api/conversations/send-status?id=${encodeURIComponent(approvalId)}`;
  let approval = await api(statusUrl);
  while ((approval.status === 'pending' || approval.delivering) && Date.now() < approvalDeadline) {
    await sleep(approval.delivering ? 250 : 2000);
    approval = await api(statusUrl).catch(() => approval);
  }
  return approval;
}
