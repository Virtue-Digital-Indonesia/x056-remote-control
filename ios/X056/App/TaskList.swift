import Foundation

/// One entry of a conversation's task list (docs/task-list-contract.md).
/// Named ConvTask so it never shadows Swift concurrency's `Task`. Every field
/// but `id` is optional: an older or newer gateway still decodes.
struct ConvTask: Decodable, Sendable, Identifiable, Hashable {
    struct Author: Decodable, Sendable, Hashable {
        let kind: String?
        let label: String?
    }

    let id: String
    var title: String?
    var details: String?
    /// open | in_progress | blocked | done | dropped
    var status: String?
    var assignee: String?
    var blockedReason: String?
    var needsOwner: Bool?
    var evidence: String?
    var addedBy: Author?
    var position: Double?
    var createdAt: String?
    var updatedAt: String?
    var startedAt: String?
    var doneAt: String?
    var revision: Int?

    var state: String { status ?? "open" }
    var isDone: Bool { state == "done" }
    var isBlocked: Bool { state == "blocked" }
    var isInProgress: Bool { state == "in_progress" }
    var displayTitle: String { (title?.isEmpty == false ? title : nil) ?? "Untitled task" }

    /// "worker · Sonnet · started 14:05 · added by the agent · 2 min. ago"
    var metaLine: String {
        var parts: [String] = []
        if let a = assignee, !a.isEmpty { parts.append(a) }
        if let s = startedAt, let d = AppModel.isoDate(s) {
            parts.append("started " + d.formatted(date: .omitted, time: .shortened))
        }
        if let by = addedBy {
            // Another chat adds under its title, the Bot as "the Bot".
            var label = by.label ?? ""
            if label.isEmpty {
                switch by.kind {
                case "bot": label = "the Bot"
                case "conversation": label = "another chat"
                case "delegate": label = "a delegate"
                case "agent": label = "the agent"
                default: break
                }
            }
            if !label.isEmpty { parts.append("added by " + label) }
        }
        if let u = updatedAt, let d = AppModel.isoDate(u) {
            parts.append(d.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))
        }
        return parts.joined(separator: " · ")
    }
}

struct TaskCounts: Decodable, Sendable, Hashable {
    var open: Int?
    var inProgress: Int?
    var blocked: Int?
    var done: Int?
    var dropped: Int?

    enum CodingKeys: String, CodingKey {
        case open, blocked, done, dropped
        case inProgress = "in_progress"
    }

    init(open: Int? = nil, inProgress: Int? = nil, blocked: Int? = nil, done: Int? = nil, dropped: Int? = nil) {
        self.open = open
        self.inProgress = inProgress
        self.blocked = blocked
        self.done = done
        self.dropped = dropped
    }
}

/// GET /api/tasks
struct TaskListReply: Decodable, Sendable {
    let tasks: [ConvTask]?
    let counts: TaskCounts?
    let updatedAt: String?
}

struct TaskAddBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let title: String
}

struct TaskUpdateBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let id: String
    var revision: Int?
    var title: String?
    var status: String?
    var position: Double?
}

struct TaskRemoveBody: Encodable, Sendable {
    let projectId: String
    let sessionId: String
    let id: String
}

/// The open conversation's task list. Fetched on appear and again on each
/// `tasks_changed` event; never polled. A 404 means an older gateway: the
/// strip stays hidden.
@MainActor @Observable
final class TaskListStore {
    private(set) var tasks: [ConvTask] = []
    private(set) var counts = TaskCounts()
    /// The gateway has no /api/tasks (404).
    private(set) var unsupported = false
    private(set) var loaded = false
    var error: String?

    let projectId: String
    @ObservationIgnored private let app: AppModel

    init(projectId: String, app: AppModel) {
        self.projectId = projectId
        self.app = app
    }

    /// Dropped tasks are not shown.
    var visible: [ConvTask] { tasks.filter { $0.state != "dropped" } }
    var active: [ConvTask] { visible.filter { !$0.isDone } }
    var inProgress: [ConvTask] { visible.filter(\.isInProgress) }
    var blocked: [ConvTask] { visible.filter(\.isBlocked) }
    var open: [ConvTask] { visible.filter { $0.state == "open" } }
    var done: [ConvTask] { visible.filter(\.isDone) }

    var nOpen: Int { counts.open ?? open.count }
    var nInProgress: Int { counts.inProgress ?? inProgress.count }
    var nBlocked: Int { counts.blocked ?? blocked.count }
    var nDone: Int { counts.done ?? done.count }
    var total: Int { nOpen + nInProgress + nBlocked + nDone }

    /// The strip shows only when there is something to show.
    var showsStrip: Bool { !unsupported && !visible.isEmpty }

    /// Title of the first task in progress.
    var nowTitle: String? { inProgress.first?.displayTitle }

    func refresh(sessionId: String?) async {
        guard let sessionId, let client = app.client else { return }
        do {
            let r = try await client.get("/api/tasks", query: ["projectId": projectId, "sessionId": sessionId], as: TaskListReply.self)
            tasks = r.tasks ?? []
            counts = r.counts ?? TaskCounts()
            unsupported = false
            loaded = true
            error = nil
        } catch let e as APIError where e.status == 404 {
            unsupported = true
            tasks = []
        } catch {
            // Keep what is shown; a failed refresh is not worth a banner.
            if loaded { self.error = error.localizedDescription }
        }
    }

    @discardableResult
    func add(sessionId: String?, title: String) async -> Bool {
        guard let sessionId, let client = app.client else { return false }
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        return await mutate(sessionId: sessionId) {
            _ = try await client.post("/api/tasks/add", TaskAddBody(projectId: self.projectId, sessionId: sessionId, title: t))
        }
    }

    func update(sessionId: String?, _ task: ConvTask, title: String? = nil, status: String? = nil, position: Double? = nil) async {
        guard let sessionId, let client = app.client else { return }
        let body = TaskUpdateBody(projectId: projectId, sessionId: sessionId, id: task.id, revision: task.revision, title: title, status: status, position: position)
        await mutate(sessionId: sessionId) { _ = try await client.post("/api/tasks/update", body) }
    }

    func markDone(sessionId: String?, _ task: ConvTask) async {
        await update(sessionId: sessionId, task, status: "done")
    }

    func reopen(sessionId: String?, _ task: ConvTask) async {
        await update(sessionId: sessionId, task, status: "open")
    }

    /// Above the first task that is not done.
    func moveToTop(sessionId: String?, _ task: ConvTask) async {
        let lowest = active.compactMap(\.position).min() ?? 1
        await update(sessionId: sessionId, task, position: lowest - 1)
    }

    func remove(sessionId: String?, _ task: ConvTask) async {
        guard let sessionId, let client = app.client else { return }
        let body = TaskRemoveBody(projectId: projectId, sessionId: sessionId, id: task.id)
        await mutate(sessionId: sessionId) { _ = try await client.post("/api/tasks/remove", body) }
    }

    /// Runs one write, then reads the list again. A 409 `task_stale` means
    /// the task changed under us: the refetch shows the current one.
    @discardableResult
    private func mutate(sessionId: String, _ work: () async throws -> Void) async -> Bool {
        var ok = true
        do {
            try await work()
            error = nil
        } catch let e as APIError where e.status == 409 {
            ok = false
        } catch {
            ok = false
            self.error = error.localizedDescription
        }
        await refresh(sessionId: sessionId)
        return ok
    }
}
