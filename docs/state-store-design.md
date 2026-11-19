# Shared state store for x056: design

Status: draft for Efran, 2026-11-18. Nothing is built yet.

## 1. The problem

Agents in x056 remember things as **text notes** (the memory store). Notes are good for lessons and explanations. They are bad for facts that change. A note never notices when the world moves, and two notes can say opposite things with equal confidence. Examples from the last week:

- A release note said "swap pending" for hours after the release went live, until someone edited it.
- The GrayTern notes need warnings such as "superseded, never activate this image", because otherwise another chat redoes a release that was already shipped.
- Two chats can each record a different "what is deployed" and nothing notices.

The parts of x056 that model things as **records with an id** never contradict themselves: question cards, delegates, scheduled jobs, worktrees, accounts. There is one record per thing, so there is nothing to reconcile.

**Goal:** give current-state facts the same treatment. That means one record per real thing, updated in place, with how each value is known, who wrote it and when, plus a rule that refuses a weaker claim from silently replacing a stronger one.

**Not the goal:** turning all memory into objects, or modelling every conversation. Notes stay for lessons, reasons and how-tos.

## 2. What a record looks like

An **entity** has a stable id (`<type>:<slug>`), a type, a title, a scope, a revision number and a set of fields.

```json
{
  "id": "release:x056-prod",
  "type": "release",
  "title": "x056 gateway, production",
  "scope": "space:space_fc82fdb4-…",
  "revision": 14,
  "fields": {
    "backend":  {"value": "cb8e45b", "basis": "observed", "evidence": [{"kind": "file", "ref": ".deploy/status.json", "at": "2026-11-13T10:01:52Z"}], "by": "system:deployer", "at": "2026-11-13T10:01:52Z"},
    "panel":    {"value": "e957fcb", "basis": "observed", "evidence": [{"kind": "api", "ref": "/api/version ui.revision"}], "by": "system:frontend-deployer", "at": "2026-11-18T05:05:10Z"},
    "pending":  {"value": null, "basis": "observed", "by": "system:deployer", "at": "…"}
  },
  "updatedAt": "2026-11-18T05:05:10Z"
}
```

Every field carries a **basis**, which records how the value is known:

| Basis | Meaning | Who may write it |
|---|---|---|
| `observed` | Seen directly, with evidence (command output, file, API reply, event id) | system producers; agents with evidence |
| `declared` | A human decision or statement ("no AWS", "chat X owns GrayTern backend") | the owner (panel, iOS, external client); agents only by quoting the owner's message as evidence |
| `inferred` | Reasoned, not seen ("probably still running", "likely the old builder") | anyone |

Observed fields may set `staleAfter` (for example 2 h for "health"). After that time, readers get `stale: true` with the value, never the value alone.

### Types to start with

| Type | Example id | Fields |
|---|---|---|
| `release` | `release:x056-prod`, `release:graytern-frontend` | backend, panel, pending, liveSince, verifiedAt, verifiedBy, rollback |
| `service` | `service:graytern-backend` | host, image, health, url |
| `ownership` | `ownership:graytern-backend` | ownerConversation, since, handoffNote |
| `decision` | `decision:valbox-no-aws` | statement, decidedBy, decidedAt, supersedes |
| `account` (later) | `account:claude-j` | signedIn, loginExpiresAt, state |

Each type has a field schema in code: field names, value type, which bases are allowed, and which fields are **system-owned**, meaning only a producer may set them, never an agent (for example `release.backend`).

## 3. Rules on write

1. **Revision check.** Every write sends the revision it read (`expectedRevision`; 0 creates the entity). A mismatch returns 409 `state_stale` with the current record. This is the same rule the memory store and question cards already use, and it stops two chats overwriting each other blind.
2. **A weaker basis cannot replace a stronger one.** An `inferred` write to a field that is `observed` (not stale) or `declared` is refused (409 `weaker_basis`), and the reply includes the current value and its evidence. That turns "the advisor says X is impossible while the tester has proof" into a refused write plus a pointer to the proof.
3. **`observed` needs evidence.** At least one evidence ref: file path + hash, URL, API route, command and its exit code, event id, or a tool call on another MCP server (section 6).
4. **`declared` needs a human source.** Either the writer is the owner (panel, iOS, an external client acting for the operator), or the evidence is the owner's own message (conversation id + message id) and the server checks that message's sender is human.
5. **System-owned fields are set only inside the gateway**, by producers (section 4). No REST route or MCP tool can set them, so a confused agent cannot claim "x056 prod = abc123".
6. **Changing an observed value with a new observed value is allowed** (the world changed), and history keeps both, with their evidence. If two different writers disagree within 10 minutes, the gateway emits a `state_conflict` notice (tier normal) to the entity's owner conversation and to the panel.

Every revision is kept (`state_history`), with the actor string in the same format as memory: `agent · set · claude · <pid>/<sid> · <reason>`, `system:deployer`, or `mcp (operator) · set · oauth:<client> · <reason>`.

## 4. Producers: facts written without an agent

The most reliable facts come from the gateway and the host, not from a model. Phase 1 adds producers for x056 itself:

- **Deploy actuator**: the gateway reads `.deploy/status.json` and `.deploy/frontend-status.json` (both under the workspace mount; no code reads them today) on boot and every 30 s, and writes `release:x056-prod` (backend, panel, pending, liveSince). The release-check scheduled jobs then just read the record instead of grepping logs.
- **`/api/version`** at boot: backend revision, builtAt, startedAt, ui revision.
- **Accounts** (phase 3): signed in, login expiry, limited until, written from the same data `GET /api/accounts` builds.

Other systems (GrayTern, Obscura, AHU) get producers only when their chats or deploy scripts write through the API. That's section 6.

## 5. How agents use it

### MCP tools (both providers, one definition in `scripts/x056-mcp-tools.mjs`)

| Tool | What it does |
|---|---|
| `state_get {id}` | The record, every field with basis, evidence, age, `stale` |
| `state_list {type?, scope?, query?}` | Short rows: id, title, key fields, age, any stale or conflicting field |
| `state_set {id, expectedRevision, fields, reason}` | Create or update; the rules in section 3 apply |
| `state_history {id, limit?}` | Revisions, with actor, basis and evidence per change |

Read tools are marked read-only (annotations come from the `get_`/`list_` prefix rule). `state_set` is not destructive: a retire is a status, not a delete.

### In the turn's context

Context injection is a second step. The tools come first.

- A conversation's project or space can **pin** up to 5 entities, such as its releases and its ownership. A pinned entity is added to the existing `[Shared memory reference]` block as one line per field, value plus basis plus age, about 30 tokens per entity. A stale field says so.
- A memory note can reference an entity: `[[state:release:x056-prod]]`. When the note is injected, the gateway expands the reference to the current value. The note stops being the place where "what is live" is written down, so it can no longer go stale.
- The system note (5) gains one rule: "before claiming what is deployed, owned or decided, call `state_get`, or use the pinned state above; after a deploy, a swap or an ownership change, call `state_set` with evidence."

## 6. External tools (MCP)

There are three directions, each with its own rules.

### 6a. External clients calling x056 (`/mcp` over HTTP)

These are Efran's external assistant (an OAuth client) and anything else holding the gateway token or a passkey session.

- **Reads:** allowed. `state_get`, `state_list` and `state_history` work exactly as for agents. A client with a token can already read memory and conversations, so this exposes nothing new.
- **Writes:** on by default (owner decision, section 10), behind a setting `allowExternalStateWrites` modelled on `allowExternalApprovals` that can turn them off.
  - The route recognises an external caller only through the existing trusted via pair (`x-x056-mcp-via` + the per-boot secret, `server/mcp-via.ts`). A plain REST call cannot claim to be one.
  - When on, an external client may write `declared` (it acts for the operator) and `inferred`. It may write `observed` only with evidence, and system-owned fields never.
  - The actor is `mcp (operator) · set · oauth:<client name> · <reason>`, and every write appends `state_external_write` to `events.jsonl`.
  - A required `reason`, 1 to 200 characters, as for memory approvals.
- **Agent markers are refused on this path:** a request carrying `from`, `self`, `delegate` or `X-X056-Caller` is 403 `agent_caller`, so an agent cannot use `/mcp` to get operator rights.

### 6b. Agents using OTHER MCP servers as evidence

Agents read facts through other servers all the time: Obscura documents, ClickUp tasks, GrayTern's API, codegraph. Such a fact may be recorded as `observed` with an evidence ref:

```json
{"kind": "mcp", "server": "Obscura", "tool": "get_document", "args": {"id": "01a186d2-…"}, "resultHash": "sha256:…", "at": "…"}
```

- The gateway cannot replay the call, so this evidence is shown as **"external, not verified by x056"** in the panel and in `state_get`.
- It still outranks `inferred` (rule 2), because it names a checkable source.
- The bridge can fill `server` and `tool` from the conversation's own recent tool calls in its transcript. That stops an agent from inventing a call it never made: if no such call exists in the transcript in the last 30 minutes, the write is refused (phase 3; phase 1 trusts the agent's ref and marks it unverified).

### 6c. Other systems writing state through x056

GrayTern's deploy script, the AHU drift watch and the licence-portal backup check could keep their own records in x056 (`release:graytern-backend`, `service:ahu-ocr`).

- They use the REST route with a **scoped producer key** per system. The key may write only its own entity ids (prefix list), only `observed`, and only with evidence. It is created in Settings, shown once, and stored hashed. It cannot read conversations or memory.
- This is the only path where a non-gateway writer can set `observed` without being an agent or the operator. The scope keeps a leaked key from touching anything else.

### 6d. Codex, delegates, the Bot

- **Codex conversations** get the same tools, because the x056 server is one module for both providers.
- **Delegates** may read, and may write only `inferred`, and only on entities their orchestrator owns. Their reports are where they should put facts for the orchestrator to record.
- **The Bot** may read everything and write `declared` only when quoting the owner's message (rule 4). Its morning brief can read "what changed in state since yesterday" from history instead of rereading chats.

### Identity: the honest gap

Today a conversation's identity on these routes is **claimed, not proven**. Every bridge uses the same gateway token, and routes only check that the named conversation exists. For memory that has been acceptable, because the worst case is a misattributed note. For a state store whose point is to be trusted, it is weaker than it should be. So phase 2 adds **signed caller identity**:

- When the gateway writes a conversation's MCP config (`state/mcp/<sid>.json`), it adds `X056_CALLER_SIG = HMAC(per-boot key, projectId:sessionId)`.
- The bridge sends it with every write.
- `state_set` (and later memory writes) checks it. A missing or wrong signature means the write is recorded as unattributed `inferred` at best.

This costs one env var and one check per route. It also fixes the existing `X-X056-Caller` header, which routes check but no bridge ever sends.

## 7. Panel

- A **State** tab on the Memory page, beside Memory, Inbox and Sources. Entities are grouped by type. Each row shows the title, its key field values, basis badges (observed / declared / inferred), age, and marks for stale fields and conflicts.
- Opening a row shows every field, its evidence (each evidence ref opens what it points to), history, and an **Edit as owner** form that writes `declared`.
- Live updates through a `state_changed` event (`emitTransient`: subscribers only, never pushed as a notice). `state_conflict` is the only one that shows up as a notice.
- iOS: read-only list later. Not part of this design.

## 8. Storage

- New tables in **`gateway.sqlite`**, as migration 8 (the append-only list in `server/gateway-db.ts`). The file is already in the backup and recovery set, so no change is needed there.
  - `state_entities(id PK, type, scope, revision, status, title, fields JSON, owner, updated_at)`
  - `state_revisions(id, revision, actor, via, reason, changes JSON, at)` (PK id + revision)
  - `state_fts` (fts5 over id, title and string field values) for `state_list {query}`
  - `state_producer_keys(id, name, prefixes JSON, key_hash, created_at, revoked_at)`
- Why not `memory.sqlite`: that file has its own `IF NOT EXISTS` setup with no append-only migrations. State records also must not enter the memory proposal and injection pipeline wholesale. Links between the two are by id (`[[state:…]]`), not by sharing tables.
- Scope uses memory's words (`global`, `space:<id>`, `project:<id>`), and visibility follows the same rules. Grants come later, if needed.

## 9. Phases

| Phase | What | Size |
|---|---|---|
| 1 | Tables, the four tools and REST routes, the write rules in section 3, x056 deploy producers, history, tests. External writes (6a, on by default). Seed by hand after deploy: x056 decisions only (`release:x056-prod` comes from the producer) | about 1 day |
| 2 | Panel State tab, pinned-entity context lines, `[[state:…]]` in notes, signed caller identity | about 1 day |
| 3 | MCP evidence check against transcripts (6b), producer keys for other systems (6c), account producer | about 1 day |

Each phase is shippable alone. Phase 1 already removes the stale-release-note problem for x056 itself.

## 10. Decisions (Efran, 2026-11-18)

1. **External writes (6a): ON by default.** `allowExternalStateWrites` defaults to true and ships in phase 1, with the same limits (trusted via pair only, no system-owned fields, observed needs evidence, reason required, every write logged).
2. **Pinned state in every turn: yes, with a bigger budget.** Most conversations run on 1M-context models, so phase 2 pins up to 12 entities per project or space, capped at about 1,500 tokens, instead of 5 and 150.
3. **Who writes decisions: as recommended.** The owner directly (panel or external client), plus agents only when quoting the owner's own message, checked server-side.
4. **Producer keys (6c): later, and not for GrayTern.** This store takes the idea from GrayTern; it does not touch GrayTern. No GrayTern entities are seeded and no GrayTern script gets a key. Producer keys stay in phase 3 for x056's own systems.

## 12. As built (2026-11-18)

All three phases are built: 5e8d8f7 (migration 9), 3468a26 (phase 1), 139f7f6 (phases 2 and 3). Differences from the plan above:

- **Owner quotes.** Agents cannot see message ids, so `message` evidence also takes `quote` (8+ characters of the owner's exact words). The gateway finds the newest human-sent journal row containing it. The journal keeps 200 rows, so only recent messages verify.
- **Pins.** 12 per project or space and a 6,000-character block (decision 2), placed inside the existing shared memory block so every existing strip path removes it. No pins on a turn where the owner turned memory off.
- **Signing key** is persistent (`state/secrets/caller-sig.key`), not per boot, so a restart does not break running bridges. Unsigned agent claims may still write `inferred`, with owner null and "(unsigned)" in the actor. Owner-quoted `declared` writes need a signature; pinning does not (owner, 2026-11-19). An unsigned delegate is treated as an unsigned agent (owner, 2026-11-19). The owner accepted that any session can read another's signature from `state/mcp/<sid>.json`.
- **Producer keys** cannot take `decision:` or `account:` prefixes, nor cover `release:x056-prod`. Their evidence is stored unverified. Keys are minted only from the panel or plain REST; agent markers and the `/mcp` path are refused. Any gateway-token holder can still mint one over plain REST (the same trust level as `/api/memory/bulk`); the owner accepted this on 2026-11-19.
- **Account producer** writes `account:<name>` with signedIn, state, loginExpiresAt and plan. "Limited until" is not written yet.
- **Release producer.** `backend` and `panel` are what the process actually runs. `.deploy/status.json` gives `liveSince` and `pending`. The deployer never records "building" versus "waiting for idle", so `pending` says "requested (building or waiting for idle)".
- **Not built:** the Bot's "what changed since yesterday" brief line, and an iOS view.

## 11. Risks

- **Agents ignoring the tools.** The system note and pinned lines help, but nothing forces an agent to read before claiming. The producers and the conflict notice are the safety net.
- **Over-modelling.** Keep the type list short; anything that isn't current state stays a note.
- **Evidence theatre.** An agent can cite a real file that doesn't say what it claims. The panel shows the evidence, and the 6b transcript check covers the MCP case. File and URL refs stay unverified unless a producer wrote them.
