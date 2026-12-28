import Foundation

// Shapes of the gateway's JSON, as the web panel reads them. Every field the
// server may omit is optional: a missing key must never fail a whole list.

/// Any JSON value. SSE event payloads differ per `kind`, so the envelope keeps
/// `data` generic and each handler reads the fields it needs.
enum JSONValue: Codable, Sendable, Hashable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    subscript(_ key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    var string: String? { if case .string(let s) = self { return s }; return nil }
    var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
    var number: Double? { if case .number(let n) = self { return n }; return nil }
    var array: [JSONValue]? { if case .array(let a) = self { return a }; return nil }

    /// Re-decode this value as a concrete type.
    func decode<T: Decodable>(_ type: T.Type) -> T? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
}

/// One SSE envelope: `data: {"seq","ts","kind","data"}`.
struct GatewayEvent: Decodable, Sendable {
    let seq: Int
    let ts: String?
    let kind: String
    let data: JSONValue
}

struct AuthStatus: Decodable, Sendable { let authed: Bool? }

struct ProjectsResponse: Decodable, Sendable {
    let current: String?
    let projects: [Project]
}

struct Project: Decodable, Sendable, Identifiable, Hashable {
    let id: String
    var name: String
    var cwd: String?
    var kind: String?
    var provider: String?
    var model: String?
    var effort: String?
    var lastSessionId: String?
    var archivedAt: Double?
    var conversations: [Conversation]?
    var running: Bool?
    var runningSessionIds: [String]?
    var runningAccounts: [String: String]?
    var backgroundSessionIds: [String]?
    /// The owner's Bot chat; absent on every other row and on older servers.
    var bot: Bool?
    /// The Bot's name (owners can rename it); only on the Bot's row.
    var botName: String?
    /// What the Bot wants from the owner; only on the Bot's row.
    var botAttention: BotAttention?

    var isChat: Bool { kind == "chat" }
    var isBot: Bool { bot == true }
    var providerName: String { provider ?? "claude" }
}

/// `needsMe` questions waiting, and whether there is something to read (`fyi`).
struct BotAttention: Decodable, Sendable, Hashable {
    let needsMe: Int?
    let fyi: Bool?
}

struct Conversation: Codable, Sendable, Identifiable, Hashable {
    var id: String { sessionId }
    let sessionId: String
    var title: String
    var createdAt: Double?
    var lastMessageAt: Double?
    var model: String?
    var effort: String?
    var provider: String?
    var lastOutcome: Outcome?
    var helpers: Helpers?
    /// Legacy single helper ('advisor' | 'jev' | 'decisions'), read through `effectiveHelpers`.
    var decisionMaker: String?

    /// The gateway's own answer for the picker that runs, as of the listing.
    var effectiveRouter: String?
    /// The Project (space) it belongs to when project spaces are on; nil is
    /// unassigned. From the gateway's per-conversation scope.
    var spaceId: String?

    /// The panel's helpersOf: `helpers` wins; the legacy field maps onto it.

    var effectiveHelpers: Helpers {
        if let helpers { return helpers }
        switch decisionMaker {
        case "advisor": return Helpers(advisor: true)
        case "jev", "decisions": return Helpers(router: decisionMaker)
        default: return Helpers()
        }
    }

    /// Epoch ms of the last activity, for sorting.
    var recency: Double { lastMessageAt ?? createdAt ?? 0 }
}

struct Outcome: Codable, Sendable, Hashable {
    let status: String
    let at: String?
    let reason: String?
}

struct HistoryPage: Decodable, Sendable {
    let rows: [HistoryEntry]
    let cursor: Int?
    let done: Bool?
}

struct HistoryEntry: Decodable, Sendable {
    let role: String
    let text: String?
    let ts: String?
    let messageId: String?
    let attachments: [AttachmentRef]?
    let sender: Sender?
    let detail: String?
    let sub: Bool?
    let args: String?
    let advisor: JSONValue?
    /// A steered user row: text put into a running turn, never a turn of its own.
    let steered: Bool?
    /// The Bot's chat only: "show" or "hide" (absent on older servers).
    let botView: String?
    /// The Bot's chat: "brief" on the last reply of a morning-brief turn.
    let botLabel: String?
    /// A message the Bot sent to the owner on purpose (`message_owner`).
    let ownerMessage: Bool?
    let needsYou: Bool?
    /// Every other conversation: "show" or "hide" (absent on older servers).
    let ownerView: String?
    /// "agent" on the rows of a turn another conversation or a schedule started.
    let ownerTurn: String?
    /// Who started that turn, as a label.
    let ownerSender: String?
    /// On a trigger row: the turn was marked for the owner.
    let forOwner: Bool?
}

struct AttachmentRef: Codable, Sendable, Hashable {
    let name: String?
    let type: String?
    let url: String

    var isImage: Bool { (type ?? "").hasPrefix("image/") }
}

struct Sender: Codable, Sendable, Hashable {
    let kind: String?
    let messageId: String?
    let sessionId: String?
    let projectName: String?
    let conversationTitle: String?
}

/// `{sessionId}` without a requestId, a DeliveryReceipt with one.
struct SendReply: Decodable, Sendable {
    let sessionId: String?
    let requestId: String?
    let status: String?
    let id: String?
    let error: String?
}

struct ActivityEvent: Decodable, Sendable {
    let toolUseId: String
    let parentToolUseId: String?
    let tool: String?
    let label: String?
    let detail: String?
    let status: String
    let isSubagent: Bool?
}

struct QueueItem: Decodable, Sendable, Identifiable, Hashable {
    let id: String
    let text: String
    let at: Double?
    let sessionId: String?
    let paused: Bool?
    let dispatching: Bool?
    let error: String?
    /// Epoch ms; not sent before this.
    let notBefore: Double?
    let model: String?
    /// Set when someone other than a person queued it (`bot_event`, `delegate`, ...).
    let sender: Sender?
}

struct QuestionPart: Decodable, Sendable, Hashable {
    let question: String
    let options: [String]?
    /// Stable per item: an agent's edit or a partial answer keeps it.
    var id: String? = nil
    /// "attention": not a question but a flag (`flag_needs_me`), something the
    /// owner has to do. It has no answer, only Done.
    var kind: String? = nil
    /// What it takes: sign_in, approve, review, unblock or decide.
    var action: String? = nil
    var link: String? = nil

    var isFlag: Bool { kind == "attention" }
    var actionLabel: String? {
        switch action {
        case "sign_in": return "Sign in"
        case "approve": return "Approve"
        case "review": return "Review"
        case "unblock": return "Unblock"
        case "decide": return "Decide"
        default: return nil
        }
    }
    /// Only a web address: the link comes from an agent.
    var url: URL? {
        guard let link, let u = URL(string: link), ["http", "https"].contains(u.scheme?.lowercased() ?? "") else { return nil }
        return u
    }

    /// What an answer typed into the card is kept under.
    var key: String { id ?? question }
}

struct PendingQuestion: Decodable, Sendable, Hashable {
    let projectId: String
    let sessionId: String
    let question: String
    let options: [String]?
    let questions: [QuestionPart]?
    let at: String
    /// The single question's item id (the first item's, for a batch).
    var id: String? = nil
    /// A single flag's fields, as on QuestionPart.
    var kind: String? = nil
    var action: String? = nil
    var link: String? = nil

    /// The parts to render: `questions` when the model asked several.
    var parts: [QuestionPart] {
        if let questions, questions.count > 1 { return questions }
        return [QuestionPart(question: question, options: options, id: id, kind: kind, action: action, link: link)]
    }
    /// What is waiting to be done, and what is waiting for an answer.
    var flags: [QuestionPart] { parts.filter(\.isFlag) }
    var asks: [QuestionPart] { parts.filter { !$0.isFlag } }

    /// The card without one item; nil when it was the last.
    func without(_ part: QuestionPart) -> PendingQuestion? {
        let rest = parts.filter { $0.key != part.key }
        guard let first = rest.first else { return nil }
        return PendingQuestion(projectId: projectId, sessionId: sessionId, question: first.question, options: first.options,
                               questions: rest.count > 1 ? rest : nil, at: at, id: first.id,
                               kind: first.kind, action: first.action, link: first.link)
    }
}

struct McpApproval: Decodable, Sendable, Identifiable, Hashable {
    struct Review: Decodable, Sendable, Hashable { let operationId: String; let reason: String? }
    let id: String
    let projectId: String
    let projectName: String?
    let targetLabel: String?
    let message: String
    let sessionId: String?
    let createdAt: String?
    let status: String
    let sender: Sender?
    let contextReview: Review?
}

struct Account: Decodable, Sendable, Identifiable, Hashable {
    var id: String { name }
    let name: String
    let label: String?
    let provider: String?
    let providerLabel: String?
    let displayName: String?
    let email: String?
    let paused: Bool?
    let active: Bool?
    let nextUp: Bool?
    let state: AccountState?
    let quota: Usage?
    let quotaError: String?
    let quotaStale: Bool?
}

struct AccountState: Decodable, Sendable, Hashable {
    let kind: String
    /// Epoch SECONDS, unlike every other timestamp here.
    let until: Double?
    let estimated: Bool?
}

struct Usage: Decodable, Sendable, Hashable {
    struct Window: Decodable, Sendable, Hashable { let utilization: Double; let resetsAt: String? }
    struct Labeled: Decodable, Sendable, Hashable { let label: String; let utilization: Double; let resetsAt: String? }
    let fiveHour: Window?
    let sevenDay: Window?
    let weeklyScoped: [Labeled]?
    let windows: [Labeled]?
}

struct CodexModel: Decodable, Sendable, Hashable {
    let slug: String
    let label: String
    let efforts: [String]?
    let defaultEffort: String?
}

struct ModelsResponse: Decodable, Sendable {
    let codex: [CodexModel]?
}

// MARK: autopilot

/// One conversation's autopilot, from `GET /api/autopilot` (keyed by session).
struct AutopilotState: Decodable, Sendable, Hashable {
    var remaining: Int
    let projectId: String
    /// The budget it started with (gateways from 2026-10-02 on).
    var count: Int?
    var paused: Bool?
    var pauseReason: String?
    /// Sent with every step, after the "keep going" prompt.
    var instruction: String?
    /// "Run until the task list is done" (newer gateways only).
    var untilTasksDone: Bool?
}

/// What autopilot last ran with in a conversation, to prefill a restart.
struct AutopilotLast: Decodable, Sendable {
    let count: Int?
    let instruction: String?
    let untilTasksDone: Bool?
}

struct AutopilotBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let count: Int
    let instruction: String?
    /// nil is left out of the JSON, so an older gateway never sees it.
    var untilTasksDone: Bool? = nil
}

struct AutopilotInstructionBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let instruction: String
}

struct SessionOnly: Encodable, Sendable { let sessionId: String }

// MARK: notification settings

/// This device's notification settings (`/api/push/settings`, keyed by its
/// push endpoint, which for an iPhone is `apns:<token>`).
struct DeviceSettings: Codable, Sendable, Equatable {
    struct QuietHours: Codable, Sendable, Equatable {
        var enabled: Bool
        var start: String
        var end: String
    }
    /// Long turns you started finished, autopilot runs ended, parked turns.
    var finished: Bool
    /// Autopilot, cron, relays, delegates.
    var automation: Bool
    var quietHours: QuietHours
    var timeZone: String?
}

struct PushSettingsBody: Encodable, Sendable {
    let endpoint: String
    let settings: DeviceSettings
}

struct ApnsTestBody: Encodable, Sendable { let token: String }

// MARK: raw transcript

/// One page of a conversation's own transcript (`conversations/raw-page`),
/// paged by byte offset. Each entry is a raw transcript line.
struct RawPage: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        let at: Int
        let line: JSONValue
        let truncated: Bool?
    }
    let provider: String?
    let size: Int
    let start: Int
    let end: Int
    let entries: [Entry]
    let done: Bool
}

struct ApnsStatus: Decodable, Sendable {
    struct Device: Decodable, Sendable, Hashable { let env: String; let name: String?; let at: Double; let token: String }
    let configured: Bool
    let bundleId: String?
    let devices: [Device]
}

struct ApnsTestReply: Decodable, Sendable {
    struct Result: Decodable, Sendable, Hashable { let token: String; let env: String; let status: Int; let reason: String? }
    let configured: Bool
    let results: [Result]
}

struct OK: Decodable, Sendable { let ok: Bool? }

// MARK: request bodies

struct UploadAttachment: Encodable, Sendable {
    let name: String
    let data: String
}

struct SendBody: Encodable, Sendable {
    let prompt: String
    let projectId: String
    var sessionId: String?
    var model: String?
    var effort: String?
    var requestId: String?
    var attachments: [UploadAttachment]?
    var fileRefs: [FileRef]?
    /// The account for a NEW conversation's first turn (a lock with project spaces).
    var account: String?
    /// The open question card's `at`: this message IS its answer, so the
    /// server closes the card even when it cannot match the text to it.
    var answersQuestionAt: String?
}

struct FileRef: Codable, Sendable, Hashable {
    let fileId: String
    let versionId: String
}

struct ConversationRef: Encodable, Sendable {
    let projectId: String
    let sessionId: String
}

struct HaltBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let dropQueued: Bool
}

struct PreferencesBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let model: String
    let effort: String
}

struct QueueRemoveBody: Encodable, Sendable {
    let projectId: String
    let id: String
}

struct DismissQuestionBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let at: String
    /// Only these items; nil closes the whole card.
    var ids: [String]? = nil
}

struct DecideBody: Encodable, Sendable {
    let id: String
    let approve: Bool
    var reviewedOperationId: String?
}

struct ApnsRegisterBody: Encodable, Sendable {
    let token: String
    let env: String
    let name: String?
}

struct ApnsUnregisterBody: Encodable, Sendable {
    let token: String
}

struct PresenceBody: Encodable, Sendable {
    let clientId: String
    let projectId: String?
    let sessionId: String?
    let visible: Bool
    let endpoint: String?
}

struct Empty: Encodable, Sendable {}

/// One conversation's shared read state (server/read-state.ts).
struct ReadItem: Codable, Sendable, Hashable {
    var readAt: Double?
    var unreadAt: Double?
    var noticeAt: Double?
    var noticeKind: String?
    var unread: Bool?
    /// 'question' | 'failed' | 'done' | 'unread'
    var kind: String?
}

struct ReadStateReply: Decodable, Sendable { let items: [String: ReadItem] }

struct ReadAllBody: Encodable, Sendable {}

struct ProjectRenameBody: Encodable, Sendable { let id: String; let name: String }

/// POST /api/bot: turn the gateway's Bot on (it creates its chat once).
struct BotEnableBody: Encodable, Sendable { let enabled: Bool }
/// GET/POST /api/bot reply; only the fields the app reads.
struct BotStatusReply: Decodable, Sendable { let enabled: Bool?; let projectId: String?; let sessionId: String? }

struct RenameBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let title: String
}

/// `GET /api/workspace/metadata`, keyed "pid::sid".
struct ConversationMeta: Decodable, Sendable, Hashable {
    let archived: Bool?
    let tags: [String]?
}

// MARK: helpers, Jev, routing

/// A conversation's helpers (server/projects.ts ConversationHelpers).
struct Helpers: Codable, Sendable, Hashable {
    var advisor: Bool?
    var team: Bool?
    /// What the user SAVED: 'jev' | 'decisions' | 'none' ("Your choice",
    /// explicitly). nil = not overridden: Jev picks while it is available.
    /// What actually runs is `AppModel.effectiveRouter`.
    var router: String?
    /// 'low' | 'high'; nil = medium.
    var lean: String?

    /// The panel's pill: "Advisor · Team · Jev · High", with the picker that
    /// actually runs.
    func summary(router: String?) -> String {
        var parts: [String] = []
        if advisor == true { parts.append("Advisor") }
        if team == true { parts.append("Team") }
        if let router {
            parts.append((router == "decisions" ? "Decisions" : "Jev") + (lean == "low" ? " · Low" : lean == "high" ? " · High" : ""))
        }
        return parts.joined(separator: " · ")
    }
}

struct HelpersBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let advisor: Bool
    let team: Bool
    /// "" clears the router.
    let router: String
    let lean: String
}

struct HelpersReply: Decodable, Sendable { let helpers: Helpers?; let effectiveRouter: String? }

/// One Jev / OpenAI Decisions pick for a turn (server/jev.ts JevDecision).
struct JevDecision: Decodable, Sendable, Hashable {
    struct Auto: Decodable, Sendable, Hashable { let model: Bool?; let effort: Bool? }
    struct TeamPick: Decodable, Sendable, Hashable { let model: String?; let effort: String? }
    let at: String?
    let backend: String?
    let model: String?
    let effort: String?
    let pickedModel: String?
    let pickedEffort: String?
    let modelConfidence: Double?
    let effortConfidence: Double?
    let notes: [String]?
    let lean: String?
    let auto: Auto?
    let baseModel: String?
    let baseEffort: String?
    let latencyMs: Double?
    let error: String?
    let team: TeamPick?

    /// What the turn actually ran on.
    var ranModel: String? { model ?? baseModel }
    var ranEffort: String? { effort ?? baseEffort }
    var backendName: String { backend == "openai" ? "OpenAI Decisions" : "Jev" }

    /// "Changed this turn", "Kept your choice", "Auto · its pick", "No pick".
    var verdict: String {
        if error != nil { return auto != nil ? "No pick · Auto fallback" : "No pick" }
        if auto?.model == true || auto?.effort == true { return "Auto · its pick" }
        if model != nil || effort != nil { return "Changed this turn" }
        return "Kept your choice"
    }

    var noteLine: String {
        if let error { return error }
        return (notes ?? []).joined(separator: ", ").replacingOccurrences(of: "->", with: "→")
    }
}

struct JevStatus: Decodable, Sendable {
    let configured: Bool
    let estimatedLeft: Double?
    /// A key and credits left: Jev then picks wherever nothing was chosen.
    var available: Bool? = nil
}
struct DecisionsStatus: Decodable, Sendable { let configured: Bool; let calls: Int? }
struct SettingsReply: Decodable, Sendable { let modelEffort: [String: String]? }
struct EnabledReply: Decodable, Sendable { let enabled: Bool? }

/// `GET /api/routing/preview`: which account the next turn would take.
struct RoutingPreview: Decodable, Sendable {
    struct Prefs: Decodable, Sendable { let lockedAccount: String?; let nextAccount: String?; let useReserve: Bool? }
    let selected: String?
    let reason: String?
    let preferences: Prefs?
    let runningAccount: String?
}

/// `nextAccount: null` means automatic routing, so it is written explicitly.
struct NextAccountBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let nextAccount: String?

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(projectId, forKey: .projectId)
        try c.encode(sessionId, forKey: .sessionId)
        try c.encode(nextAccount, forKey: .nextAccount)
    }
    enum CodingKeys: String, CodingKey { case projectId, sessionId, nextAccount }
}

struct SwitchBody: Encodable, Sendable { let projectId: String; let sessionId: String; let account: String }

// MARK: queue, steer

struct SteerBody: Encodable, Sendable { let projectId: String; let sessionId: String; let prompt: String; var model: String?; var effort: String? }
struct SteerReply: Decodable, Sendable { let steered: Bool?; let queued: Bool? }
struct QueueEditBody: Encodable, Sendable {
    let projectId: String
    let id: String
    var prompt: String?
    var paused: Bool?
    var notBefore: Double?
}
struct QueueReorderBody: Encodable, Sendable { let projectId: String; let ids: [String] }

// MARK: new chat / work, chat files

struct NewChatBody: Encodable, Sendable {
    let requestId: String
    let provider: String
    var model: String?
    var effort: String?
    var account: String?
    /// The Project (space) it belongs to; nil = no Project.
    var spaceId: String?
}

struct NewWorkBody: Encodable, Sendable {
    let requestId: String
    var name: String?
    let provider: String
    var model: String?
    var effort: String?
    var account: String?
    /// With `POST /api/project-spaces/<space>/work`: the repository to run in.
    var workProjectId: String?
}

/// A Project as the panel means it when project spaces are on: a group of
/// work (in one or more repositories) and chats. `GET /api/project-spaces`.
struct ProjectSpace: Decodable, Sendable, Identifiable, Hashable {
    struct Repo: Decodable, Sendable, Hashable {
        let id: String
        let name: String
        var cwd: String?
        var archivedAt: Double?
        /// The whole repository defaults to this Project.
        var wholeProject: Bool?
    }
    let id: String
    let name: String
    var archivedAt: Double?
    var defaultWorkProjectId: String?
    var workProjects: [Repo]?
}

struct ProjectSpacesReply: Decodable, Sendable {
    let enabled: Bool?
    var projects: [ProjectSpace]?
}

struct NewWorkReply: Decodable, Sendable { let projectId: String; let sessionId: String }

struct ChatFile: Decodable, Sendable { let id: String; let name: String?; let latestVersionId: String }
struct ChatFilesReply: Decodable, Sendable { let files: [ChatFile] }

// MARK: agent tree (server/agent-tree.ts, manager.ts agentTree)

struct AgentTree: Decodable, Sendable {
    struct Main: Decodable, Sendable {
        struct LastTurn: Decodable, Sendable { let at: String?; let durationMs: Double?; let steps: Int?; let costUsd: Double? }
        let model: String?
        let effort: String?
        let pickedBy: String?
        let lean: String?
        let running: Bool?
        let background: Bool?
        let lastTurn: LastTurn?
    }
    struct AdvisorCall: Decodable, Sendable, Hashable {
        let at: String?
        let trigger: String?
        let verdict: String?
        let delivered: String?
        let advice: String?
        let model: String?
        let status: String?
        let error: String?
    }
    struct Advisor: Decodable, Sendable {
        let on: Bool
        let kind: String?
        let model: String?
        let note: String?
        let calls: [AdvisorCall]?
    }
    struct Team: Decodable, Sendable {
        let model: String?
        let effort: String?
        let pickedBy: String?
        let confidence: Double?
        let roles: [String]?
    }
    struct Fork: Decodable, Sendable, Hashable {
        let at: String?
        let question: String?
        let options: [String]?
        let choice: String?
        let confidence: Double?
        let verdict: String?
        let error: String?
    }
    struct Forks: Decodable, Sendable { let total: Int?; let sharp: Int?; let split: Int?; let recent: [Fork]? }
    struct Report: Decodable, Sendable, Hashable { let at: String?; let text: String?; let gate: String?; let status: String? }
    struct Delegate: Decodable, Sendable, Identifiable, Hashable {
        let id: String
        let role: String
        let brief: String?
        let provider: String?
        let model: String?
        let status: String
        let turns: Int?
        let pending: [String]?
        let working: Bool?
        let lastReport: Report?
    }
    struct Turn: Decodable, Sendable, Hashable {
        let n: Int
        let startedAt: String?
        let endedAt: String?
        let prompt: String?
        let running: Bool?
    }
    let provider: String?
    let helpers: Helpers?
    let turnStartedAt: String?
    let main: Main
    let advisor: Advisor?
    let team: Team?
    let forks: Forks?
    let gates: [Fork]?
    let picks: [JevDecision]?
    let delegates: [Delegate]?
    let turns: [Turn]?
}

struct Subagent: Decodable, Sendable, Identifiable, Hashable {
    struct Cost: Decodable, Sendable, Hashable { let usd: Double? }
    var id: String { agentId }
    let agentId: String
    let agentType: String?
    let description: String?
    let spawnDepth: Int?
    let parentAgentId: String?
    let spawnedBy: String?
    let startedAt: Double?
    let endedAt: Double?
    let status: String
    let brief: String?
    let cost: Cost?
}

struct SubagentsReply: Decodable, Sendable { let subagents: [Subagent] }
