import ActivityKit
import Foundation
import UIKit

/// Live Activities: a conversation's work on the Lock Screen. The app starts
/// one when it sends a message (or on "Follow on Lock Screen") and registers it
/// with the gateway, which decides what it shows (server/live-activity.ts) and
/// sends it as a push. While the app is open the same content also comes over
/// the event stream, so no rule about turns lives here.
@MainActor @Observable
final class LiveTurns {
    static let shared = LiveTurns()

    /// Conversations on the Lock Screen now. Observable, so a menu or a
    /// button reads it fresh (an activity can be pending for a moment).
    private(set) var following: Set<String> = []

    /// Settings › Live Activities. Off means none at all.
    static let enabledKey = "liveActivities"
    /// Start one for each turn this iPhone sends; else only on request.
    static let automaticKey = "liveActivitiesAutomatic"
    static var enabled: Bool { UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true }
    static var automatic: Bool { enabled && UserDefaults.standard.object(forKey: automaticKey) as? Bool ?? true }

    /// iOS's own switch for this app.
    var allowed: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }
    var available: Bool { Self.enabled && allowed }

    @ObservationIgnored private var watchers: [String: Task<Void, Never>] = [:]

    private typealias State = TurnActivityAttributes.ContentState
    private var all: [Activity<TurnActivityAttributes>] { Activity<TurnActivityAttributes>.activities }

    private static func isUp(_ a: Activity<TurnActivityAttributes>) -> Bool {
        a.activityState != .ended && a.activityState != .dismissed
    }

    func activity(for sessionId: String) -> Activity<TurnActivityAttributes>? {
        all.first { $0.attributes.sessionId == sessionId && Self.isUp($0) }
    }

    func isFollowing(_ sessionId: String) -> Bool { following.contains(sessionId) }

    /// Start one for a conversation whose turn is starting or running. One per
    /// conversation: with one up already this is a no-op.
    func follow(projectId: String, sessionId: String, title: String, project: String, provider: String,
                steps: Int = 0, activity: String? = nil, autopilot: AutopilotState? = nil, tasks: TaskListStore? = nil) {
        guard available, self.activity(for: sessionId) == nil else { return }
        clearFinished(sessionId)
        let attributes = TurnActivityAttributes(projectId: projectId, sessionId: sessionId, title: title, project: project, provider: provider)
        var state = State(status: "running", steps: steps, startedAt: Date().timeIntervalSince1970, activity: activity,
                          autopilotLeft: autopilot?.remaining, autopilotCount: autopilot?.count)
        if let tasks, tasks.total > 0 {
            state.tasksDone = tasks.nDone
            state.tasksTotal = tasks.total
            state.task = tasks.nowTitle
        }
        do {
            let a = try Activity.request(attributes: attributes, content: ActivityContent(state: state, staleDate: nil), pushType: .token)
            following.insert(sessionId)
            // By its id at once: its push token can take seconds, and a short
            // turn would be over before the gateway knew of it.
            let id = a.id
            Task { await register(id, attributes, state, token: nil) }
            watch(a)
        } catch {
            // Turned off for the app, or too many running: the chat still works.
            NSLog("x056 Live Activity not started: %@", String(describing: error))
        }
    }

    /// Ends what the Lock Screen still shows as going for a conversation that
    /// is not: an end that never arrived (no push, an older gateway).
    func reconcile(working: Set<String>, questions: Set<String>, outcome: (String, String) -> Outcome?) {
        let now = Date()
        // Grace: a turn just sent may not show as running yet, and one just
        // over is still being settled by the gateway.
        let settled = now.addingTimeInterval(-60)
        for a in all where Self.isUp(a) && a.content.state.started < settled {
            let sid = a.attributes.sessionId, s = a.content.state
            if working.contains(sid) || (s.isWaiting && questions.contains(sid)) { continue }
            if s.status == "paused", let until = s.resumes, until > settled { continue }
            let last = outcome(a.attributes.projectId, sid)
            if let at = last?.at.flatMap(AppModel.isoDate), at > settled { continue }
            if isOnScreen(sid) { end(a, showing: nil); continue }
            let failed = last?.status == "failed" || last?.status == "parked"
            var over = State(status: failed ? "failed" : last?.status == "stopped" ? "stopped" : "done", steps: s.steps, startedAt: s.startedAt)
            over.endedAt = now.timeIntervalSince1970
            over.detail = failed ? last?.reason : nil
            end(a, showing: over)
        }
    }

    /// Off the Lock Screen at once, whatever it shows.
    func unfollow(_ sessionId: String) {
        for a in all where a.attributes.sessionId == sessionId { end(a, showing: nil) }
    }

    /// Live Activities turned off, or signed out.
    func endAll() {
        for a in all { end(a, showing: nil) }
    }

    /// The conversation is on screen: what it said there has been read. One
    /// still going, or waiting for an answer, stays.
    func clearFinished(_ sessionId: String) {
        for a in all where a.attributes.sessionId == sessionId && (!Self.isUp(a) || a.content.state.isOver) { end(a, showing: nil) }
    }

    private func isOnScreen(_ sessionId: String) -> Bool {
        AppModel.shared.visibleSessionId == sessionId && UIApplication.shared.applicationState == .active
    }

    /// Activities outlive the app's process: watch their tokens again on launch.
    func resume() {
        for a in all where Self.isUp(a) {
            guard Self.enabled, AppModel.shared.isSignedIn else { end(a, showing: nil); continue }
            following.insert(a.attributes.sessionId)
            if watchers[a.id] == nil { watch(a) }
        }
    }

    /// What the gateway sends the Lock Screen, while the app is open.
    func apply(_ e: GatewayEvent) {
        guard e.kind == "live_activity", let id = e.data["activityId"]?.string, let a = all.first(where: { $0.id == id }),
              let state = e.data["content"]?.decode(State.self) else { return }
        guard e.data["ended"]?.bool == true else {
            Task { await Self.deliver(id, state) }
            return
        }
        let read = isOnScreen(a.attributes.sessionId)
        forget(a)
        let dismissAt = e.data["dismissAt"]?.number.map { Date(timeIntervalSince1970: $0) } ?? Date()
        Task { await Self.deliver(id, state, ending: read ? .immediate : .after(dismissAt)) }
    }

    // MARK: the Lock Screen's buttons (Shared/TurnActions.swift)

    func answer(_ tap: AnswerTurnIntent) async {
        let a = all.first { $0.attributes.sessionId == tap.sessionId && $0.content.state.questionAt == tap.questionAt }
        let asked = a?.content.state
        // The buttons go first: a second tap would be a second message.
        if let a, var s = asked {
            s.activity = "Sending “\(tap.answer)”"
            await Self.deliver(a.id, s)
        }
        let result = await AppModel.shared.answerFromLockScreen(projectId: tap.projectId, sessionId: tap.sessionId, questionAt: tap.questionAt, text: tap.answer)
        // The gateway may have said more by now: then that is what stands.
        guard let a, var s = asked, a.content.state.questionAt == tap.questionAt else { return }
        switch result {
        case .sent:
            // The gateway's own update follows; this one does not wait for it.
            let s = State(status: "running", steps: 0, startedAt: Date().timeIntervalSince1970, activity: "Answer sent",
                          tasksDone: s.tasksDone, tasksTotal: s.tasksTotal, task: s.task)
            await Self.deliver(a.id, s)
        case .closed:
            end(a, showing: State(status: "done", steps: s.steps, startedAt: s.startedAt, endedAt: Date().timeIntervalSince1970, detail: "This was already answered."))
        case .failed:
            s.activity = "Not sent. Tap to answer in the app."
            await Self.deliver(a.id, s)
        }
    }

    func stop(_ tap: StopTurnIntent) async {
        let a = activity(for: tap.sessionId)
        if let a {
            var s = a.content.state
            s.activity = "Stopping…"
            await Self.deliver(a.id, s)
        }
        let stopped = await AppModel.shared.stop(projectId: tap.projectId, sessionId: tap.sessionId)
        guard let a, Self.isUp(a), !a.content.state.isOver else { return }
        // Its end comes from the gateway too, but a push can be late.
        var s = a.content.state
        s.activity = stopped ? nil : "Could not stop it. Tap to open the chat."
        guard stopped else { return await Self.deliver(a.id, s) }
        s.status = "stopped"
        s.agents = nil
        s.detail = "Stopped by you."
        s.endedAt = Date().timeIntervalSince1970
        end(a, showing: s, for: 60)
    }

    // MARK: ActivityKit

    /// ActivityKit's `update`/`end` run off the main actor and `Activity` is
    /// not Sendable, so only its id and the (Sendable) state cross over.
    private nonisolated static func deliver(_ id: String, _ s: TurnActivityAttributes.ContentState?, ending policy: ActivityUIDismissalPolicy? = nil) async {
        guard let a = Activity<TurnActivityAttributes>.activities.first(where: { $0.id == id }) else { return }
        let content = s.map { ActivityContent(state: $0, staleDate: nil) }
        if let policy { await a.end(content, dismissalPolicy: policy) } else if let content { await a.update(content) }
    }

    /// `showing`: its last words, for a while; nil takes it down now.
    private func end(_ a: Activity<TurnActivityAttributes>, showing state: State?, for seconds: TimeInterval = 20 * 60) {
        let id = a.id
        let wasUp = Self.isUp(a)
        let client = AppModel.shared.client // signing out clears it
        forget(a)
        Task {
            await Self.deliver(id, state, ending: state == nil ? .immediate : .after(Date().addingTimeInterval(seconds)))
            // One the gateway ended it has already forgotten.
            if wasUp { _ = try? await client?.post("/api/push/apns/activity/end", ActivityEndBody(id: id)) }
        }
    }

    private func forget(_ a: Activity<TurnActivityAttributes>) {
        watchers.removeValue(forKey: a.id)?.cancel()
        following.remove(a.attributes.sessionId)
    }

    private func watch(_ a: Activity<TurnActivityAttributes>) {
        let sid = a.attributes.sessionId
        let id = a.id, attributes = a.attributes
        let tokens = Task { [weak self] in
            for await data in a.pushTokenUpdates {
                let token = data.map { String(format: "%02x", $0) }.joined()
                await self?.register(id, attributes, a.content.state, token: token)
            }
        }
        // Ended by a push, or swiped away on the Lock Screen.
        let states = Task { [weak self] in
            for await state in a.activityStateUpdates where state == .ended || state == .dismissed {
                self?.following.remove(sid)
            }
        }
        watchers[a.id] = Task {
            await withTaskCancellationHandler {
                await tokens.value
                await states.value
            } onCancel: {
                tokens.cancel()
                states.cancel()
            }
        }
    }

    private func register(_ id: String, _ of: TurnActivityAttributes, _ s: TurnActivityAttributes.ContentState, token: String?) async {
        guard let client = AppModel.shared.client else { return }
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        let body = ActivityRegisterBody(id: id, token: token, env: env, projectId: of.projectId, sessionId: of.sessionId,
                                        content: .init(steps: s.steps, startedAt: s.startedAt, activity: s.activity))
        // An older gateway refuses the first call (no token yet) and takes the
        // second; its pushes are then the only updates.
        _ = try? await client.post("/api/push/apns/activity", body)
    }
}

struct ActivityRegisterBody: Encodable, Sendable {
    struct Seed: Encodable, Sendable {
        let steps: Int
        let startedAt: Double
        let activity: String?
    }
    let id: String
    let token: String?
    let env: String
    let projectId: String
    let sessionId: String
    let content: Seed
}

struct ActivityEndBody: Encodable, Sendable { let id: String }
