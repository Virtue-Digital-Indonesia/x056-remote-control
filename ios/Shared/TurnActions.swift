import AppIntents

/// What the Lock Screen's buttons do. The widget extension only draws them:
/// iOS runs a `LiveActivityIntent` in the app's own process, starting it in the
/// background if it has to, so the app fills these in at launch.
@MainActor
enum TurnActions {
    static var answer: (@MainActor (AnswerTurnIntent) async -> Void)?
    static var stop: (@MainActor (StopTurnIntent) async -> Void)?
}

/// One of a question's options, tapped. Needs the phone unlocked: it speaks
/// for the owner.
struct AnswerTurnIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Answer a question"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Project") var projectId: String
    @Parameter(title: "Conversation") var sessionId: String
    @Parameter(title: "Question") var questionAt: String
    @Parameter(title: "Answer") var answer: String

    init() {}
    init(_ turn: TurnActivityAttributes, questionAt: String, answer: String) {
        projectId = turn.projectId
        sessionId = turn.sessionId
        self.questionAt = questionAt
        self.answer = answer
    }

    func perform() async throws -> some IntentResult {
        await TurnActions.answer?(self)
        return .result()
    }
}

struct StopTurnIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Stop the turn"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Project") var projectId: String
    @Parameter(title: "Conversation") var sessionId: String

    init() {}
    init(_ turn: TurnActivityAttributes) {
        projectId = turn.projectId
        sessionId = turn.sessionId
    }

    func perform() async throws -> some IntentResult {
        await TurnActions.stop?(self)
        return .result()
    }
}
