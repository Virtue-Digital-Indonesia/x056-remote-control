import ActivityKit
import Foundation

/// A conversation's work on the Lock Screen and in the Dynamic Island. Shared
/// by the app (which starts it) and the widget extension (which draws it).
struct TurnActivityAttributes: ActivityAttributes {
    /// What changes as it runs. The gateway alone decides it and sends it as
    /// JSON (server/live-activity.ts `TurnContent`): keep the keys in step, and
    /// keep times as plain Unix seconds, since ActivityKit decodes a `Date`
    /// from seconds since 2001. Everything newer than the first version is
    /// optional, for a gateway that does not send it.
    struct ContentState: Codable, Hashable, Sendable {
        /// running, waiting (for the owner), paused (a usage limit), done, failed, stopped.
        var status: String
        var steps: Int
        var startedAt: Double
        var activity: String?
        var endedAt: Double?
        var autopilotLeft: Int?
        var autopilotCount: Int?
        /// The reply once done, the question, the failure.
        var detail: String?
        /// Subagents working for it now.
        var agents: Int?
        var tasksDone: Int?
        var tasksTotal: Int?
        /// The task in progress.
        var task: String?
        /// The question card's `at`: an answer names it.
        var questionAt: String?
        /// Short answers to tap; nil when the card has to be read in the app.
        var options: [String]?
        /// Something to do, not to answer.
        var flag: Bool?
        var resumesAt: Double?

        var started: Date { Date(timeIntervalSince1970: startedAt) }
        var ended: Date? { endedAt.map { Date(timeIntervalSince1970: $0) } }
        var resumes: Date? { resumesAt.map { Date(timeIntervalSince1970: $0) } }
        var asked: Date? { questionAt.flatMap { try? Date($0, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) } ?? ended }
        var isOver: Bool { status == "done" || status == "failed" || status == "stopped" }
        var isWaiting: Bool { status == "waiting" }
        /// Finished tasks out of all that count; nil without a list.
        var tasks: (done: Int, total: Int)? {
            guard let total = tasksTotal, total > 0 else { return nil }
            return (min(tasksDone ?? 0, total), total)
        }
    }

    let projectId: String
    let sessionId: String
    let title: String
    let project: String
    /// claude or codex.
    let provider: String

    /// Opens the conversation in the app.
    var link: URL? {
        var c = URLComponents()
        c.scheme = "x056"
        c.host = "conversation"
        c.queryItems = [URLQueryItem(name: "projectId", value: projectId), URLQueryItem(name: "sessionId", value: sessionId)]
        return c.url
    }
}
