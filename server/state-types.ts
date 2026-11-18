// Shared state store: the contract between the store (server/state-store.ts),
// its REST/MCP surface (server/state.controller.ts, scripts/x056-mcp-tools.mjs)
// and the producers (server/state-producer.ts). Design:
// docs/state-store-design.md. Keep this file types-only.

export const STATE_TYPES = ['release', 'service', 'ownership', 'decision', 'account'] as const;
export type StateType = (typeof STATE_TYPES)[number];

/** How a value is known. Strength: observed and declared > inferred. */
export type StateBasis = 'observed' | 'declared' | 'inferred';

export type StateEvidenceKind =
  | 'file' // ref = path, hash? = sha256:...
  | 'url' // ref = https://...
  | 'api' // ref = route, e.g. "/api/version ui.revision"
  | 'command' // ref = the command line, exitCode required
  | 'event' // ref = event id / events.jsonl row id
  | 'mcp' // a call on ANOTHER MCP server: server, tool, args?, resultHash?
  | 'message'; // the owner's own message: projectId, sessionId, messageId

export interface StateEvidence {
  kind: StateEvidenceKind;
  ref?: string;
  hash?: string;
  exitCode?: number;
  server?: string;
  tool?: string;
  args?: unknown;
  resultHash?: string;
  projectId?: string;
  sessionId?: string;
  messageId?: string;
  /** message evidence: the owner's words, quoted. The gateway finds the
   *  human message containing it (messageId may then be omitted). */
  quote?: string;
  at?: string;
  /** Set ONLY by the gateway: true for a producer's own evidence and for a
   *  message the controller checked was sent by a human. Any client-supplied
   *  value is stripped before the store sees it. `mcp` evidence is never
   *  verified in phase 1 ("external, not verified by x056"). */
  verified?: boolean;
  /** Set ONLY by the gateway (phase 3): `mcp` evidence from a SIGNED agent
   *  that matches a real call of that server/tool in the conversation's own
   *  transcript within the last 30 minutes. The call happened; the gateway did
   *  not replay it, so `verified` stays false. Client values are stripped. */
  transcriptChecked?: boolean;
}

export interface StateField {
  value: string | number | boolean | null;
  basis: StateBasis;
  evidence?: StateEvidence[];
  /** Actor string of the writer of THIS field value. */
  by: string;
  /** ISO time the value was written. */
  at: string;
  /** ISO time after which readers get `stale: true` (observed only). */
  staleAfter?: string;
  /** Stable key of the writer (kind + conversation, or kind + via), used by
   *  the store to tell two different writers apart for conflict notes. */
  writer?: string;
}

/** A field as readers get it. */
export interface StateFieldView extends StateField {
  stale?: boolean;
  /** Some evidence is not verified by x056 (mcp refs, agent file/url refs). */
  unverified?: boolean;
  ageMs: number;
}

export type StateScope = string; // 'global' | `space:${id}` | `project:${id}`
export type StateStatus = 'active' | 'retired';

export interface StateOwner {
  projectId: string;
  sessionId: string;
}

export interface StateEntity {
  id: string; // `${type}:${slug}`
  type: StateType;
  title: string;
  scope: StateScope;
  status: StateStatus;
  revision: number;
  /** The conversation that created it (null for operator/system/external). */
  owner: StateOwner | null;
  fields: Record<string, StateField>;
  updatedAt: string;
}

export interface StateEntityView extends Omit<StateEntity, 'fields'> {
  fields: Record<string, StateFieldView>;
  /** Names of fields that are stale now. */
  staleFields: string[];
}

export interface StateListRow {
  id: string;
  type: StateType;
  title: string;
  scope: StateScope;
  status: StateStatus;
  revision: number;
  updatedAt: string;
  /** Up to 6 fields, value + basis, for one-line display. */
  key: Record<string, { value: StateField['value']; basis: StateBasis; stale?: boolean }>;
  staleFields: string[];
}

/** Who is writing. The controller builds it from the request; producers use
 *  kind 'system'. The store enforces the rules from it. */
export type StateWriterKind = 'system' | 'operator' | 'external' | 'agent' | 'delegate';
export interface StateWriter {
  kind: StateWriterKind;
  /** Full actor string, memory format, e.g.
   *  `agent · set · claude · <pid>/<sid> · <reason>`, `system:deployer`,
   *  `mcp (operator) · set · oauth:<client> · <reason>`, `operator · set · panel · <reason>`. */
  actor: string;
  /** 'panel' | 'mcp' | 'oauth:<client>' | 'token' | 'producer' | 'bridge'. */
  via: string;
  /** agent: its own conversation. delegate: its ORCHESTRATOR's. */
  projectId?: string;
  sessionId?: string;
  /** The ids were CLAIMED without a valid X-X056-Caller-Sig (phase 2).
   *  agent: may write only `inferred` and owns nothing it creates. delegate:
   *  keeps the delegate rules (already inferred-only); marked in the actor. */
  unsigned?: boolean;
}

export interface StateFieldInput {
  value: string | number | boolean | null;
  basis: StateBasis;
  evidence?: StateEvidence[];
  /** observed only: becomes staleAfter = now + ms. */
  staleAfterMs?: number;
}

export interface StateSetInput {
  id: string;
  /** Revision the writer read; 0 creates. */
  expectedRevision: number;
  /** Required on create. */
  title?: string;
  /** Default 'global' on create. */
  scope?: StateScope;
  status?: StateStatus;
  fields: Record<string, StateFieldInput>;
  reason: string;
}

export interface StateConflictNote {
  field: string;
  previous: StateField;
  next: StateField;
}

export interface StateSetResult {
  entity: StateEntityView;
  /** Observed value replaced by a different writer's different observed
   *  value within 10 minutes: the caller emits `state_conflict`. */
  conflicts: StateConflictNote[];
}

export interface StateRevision {
  id: string;
  revision: number;
  actor: string;
  via: string;
  reason: string;
  /** field -> { before, after } (after null = removed); plus `_meta` for title/scope/status changes. */
  changes: Record<string, { before: StateField | null; after: StateField | null } | { before: unknown; after: unknown }>;
  at: string;
}

export type StateErrorCode =
  | 'state_stale' // 409, current record attached
  | 'weaker_basis' // 409, current record + field attached
  | 'system_owned' // 403
  | 'evidence_required' // 400
  | 'human_source_required' // 403
  | 'basis_not_allowed' // 400 (type schema forbids that basis on that field)
  | 'not_owner' // 403 (delegate writing outside its orchestrator's entities, or a non-inferred delegate write)
  | 'not_found' // 404
  | 'unsigned_caller' // 403 (an agent whose identity is not signed writing anything but inferred)
  | 'evidence_not_found' // 400 (mcp evidence with no matching call in the conversation's transcript, last 30 min)
  | 'invalid'; // 400

export interface StateErrorBody {
  error: StateErrorCode;
  message: string;
  field?: string;
  current?: StateEntityView | null;
}

/** Per-type field schema. Fields not listed are allowed with any basis,
 *  unless the type is `strict`. */
export interface StateFieldSchema {
  type: 'string' | 'number' | 'boolean' | 'string|null';
  bases: StateBasis[];
  /** Only a producer (writer.kind 'system') may set it. */
  systemOwned?: boolean;
  /** Default staleAfterMs for observed writes. */
  staleAfterMs?: number;
}
export interface StateTypeSchema {
  fields: Record<string, StateFieldSchema>;
  strict?: boolean;
}

export interface StateStoreApi {
  get(id: string): StateEntityView | null;
  list(q?: { type?: StateType; scope?: StateScope; query?: string; status?: StateStatus | 'all'; limit?: number }): StateListRow[];
  /** Throws StateError (server/state-store.ts) on any rule violation. */
  set(input: StateSetInput, writer: StateWriter): StateSetResult;
  history(id: string, limit?: number): StateRevision[];
  /** Producer write: observed, verified evidence, bypasses the revision check
   *  and the system-owned rule. Creates the entity if missing. Returns null when
   *  nothing changed (no revision written). */
  produce(
    id: string,
    init: { type: StateType; title: string; scope?: StateScope },
    fields: Record<string, { value: StateField['value']; evidence: StateEvidence[]; staleAfterMs?: number }>,
    producer: string,
    /** verified:false = a producer KEY's write (6c): its evidence is never marked verified. */
    opts?: { verified?: boolean },
  ): StateEntityView | null;
  settings(): StateSettings;
  updateSettings(patch: Partial<StateSettings>): StateSettings;
  /** Called after every committed revision (set or produce). */
  onChange(listener: (e: { entity: StateEntityView; revision: StateRevision; conflicts: StateConflictNote[] }) => void): () => void;
}

export interface StateSettings {
  /** External /mcp clients may write (owner decision 2026-11-18: ON by default). */
  allowExternalStateWrites: boolean;
}

// ---- Phase 2: pins (context lines) ----------------------------------------

/** Where a pin applies: `project:<id>` or `space:<id>` (memory's words). */
export type StatePinScope = string;
export const STATE_PIN_LIMIT = 12; // owner decision 2026-11-18: more than 5, agents run 1M context
export const STATE_CONTEXT_CHAR_CAP = 6000; // ~1,500 tokens for the whole pinned block

export interface StatePin {
  scopeKey: StatePinScope;
  entityId: string;
  position: number;
  createdAt: string;
}

// ---- Phase 3: producer keys (6c) -------------------------------------------

export interface StateProducerKey {
  id: string; // 'spk_<8 hex>'
  name: string; // 1-60 chars
  /** Entity id prefixes this key may write, e.g. ['service:ahu-', 'release:licence-portal']. */
  prefixes: string[];
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}
