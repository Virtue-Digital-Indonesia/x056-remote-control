import AppIntents
import SwiftUI
import WidgetKit

/// The Lock Screen's version. iOS cuts it off at 160 points, so every state
/// keeps to a header and about three lines.
struct LockScreenTurn: View {
    let attributes: TurnActivityAttributes
    let state: TurnActivityAttributes.ContentState
    /// No news for a while: say so instead of counting on.
    var stale = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 10) {
                Turn.symbol(state)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 32)
                    .background(Turn.color(state).gradient, in: .rect(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 0) {
                    Text(attributes.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text("\(attributes.project) · \(attributes.provider == "codex" ? "ChatGPT" : "Claude")")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 0) {
                    Turn.clock(state)
                        .font(.headline.monospacedDigit())
                        .lineLimit(1)
                        .minimumScaleFactor(0.6)
                        .multilineTextAlignment(.trailing)
                    if let label = Turn.clockLabel(state) {
                        Text(label).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: 64, alignment: .trailing)
            }
            TurnDetail(attributes: attributes, state: state, stale: stale)
        }
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
    }
}

/// Everything under the title, on the Lock Screen and in the open island.
struct TurnDetail: View {
    let attributes: TurnActivityAttributes
    let state: TurnActivityAttributes.ContentState
    var stale = false

    var body: some View {
        switch state.status {
        case "waiting": waiting
        case "paused":
            VStack(alignment: .leading, spacing: 4) {
                Text("Paused by a usage limit").font(.subheadline.weight(.semibold))
                Text(state.resumes.map { "Goes on by itself at \($0.formatted(date: .omitted, time: .shortened))" } ?? "Goes on by itself")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        case "done", "failed", "stopped": over
        default: running
        }
    }

    private var running: some View {
        HStack(alignment: .bottom, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                if let task = state.task {
                    Text(task).font(.subheadline.weight(.semibold)).lineLimit(1)
                    Text(state.activity ?? "Working…").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                } else {
                    Text(state.activity ?? "Working…").font(.subheadline).lineLimit(2)
                }
                if let bar = Turn.progress(state) {
                    ProgressView(value: bar.value).tint(bar.tint).padding(.top, 1)
                }
                Text(stale ? "No news for a while" : Turn.facts(state))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button(intent: StopTurnIntent(attributes)) {
                Image(systemName: "stop.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .frame(width: 34, height: 34)
                    .background(.primary.opacity(0.12), in: .circle)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop")
        }
    }

    private var waiting: some View {
        let options = state.questionAt == nil ? [] : state.options ?? []
        return VStack(alignment: .leading, spacing: options.isEmpty ? 4 : 8) {
            Text(state.detail ?? "It asked you something")
                .font(.subheadline.weight(.medium))
                .lineLimit(options.isEmpty ? 3 : 2)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let note = state.activity {
                Text(note).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            } else if let at = state.questionAt, !options.isEmpty {
                HStack(spacing: 8) {
                    ForEach(options, id: \.self) { option in
                        Button(intent: AnswerTurnIntent(attributes, questionAt: at, answer: option)) {
                            Text(option)
                                .font(.footnote.weight(.semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                                .padding(.horizontal, 10)
                                .frame(maxWidth: .infinity, minHeight: 32)
                                .background(Turn.color(state).opacity(0.22), in: .capsule)
                        }
                        .buttonStyle(.plain)
                    }
                }
            } else {
                Text(state.flag == true ? "Tap to open the chat" : "Tap to answer").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var over: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(Turn.ending(state))
                .font(.subheadline)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            let facts = Turn.facts(state)
            if !facts.isEmpty {
                Text(facts).font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
            }
        }
    }
}

/// How a state reads, shared by every presentation.
enum Turn {
    typealias State = TurnActivityAttributes.ContentState
    static let clay = Color(red: 0xE3 / 255, green: 0x97 / 255, blue: 0x78 / 255)

    static func symbol(_ s: State) -> Image {
        switch s.status {
        case "waiting": return Image(systemName: s.flag == true ? "hand.raised.fill" : "questionmark.bubble.fill")
        case "paused": return Image(systemName: "pause.circle.fill")
        case "done": return Image(systemName: "checkmark.circle.fill")
        case "failed": return Image(systemName: "xmark.octagon.fill")
        case "stopped": return Image(systemName: "stop.circle.fill")
        default: return Image(systemName: s.autopilotLeft != nil ? "repeat.circle.fill" : "sparkles")
        }
    }

    static func color(_ s: State) -> Color {
        switch s.status {
        case "waiting": return .orange
        case "done": return .green
        case "failed": return .red
        case "paused", "stopped": return .gray
        default: return s.autopilotLeft != nil ? .indigo : clay
        }
    }

    /// Up while it runs, or while it waits for an answer; down to the end of a
    /// usage limit; the time it took once it is over.
    @ViewBuilder static func clock(_ s: State) -> some View {
        if s.status == "paused", let until = s.resumes, until > s.started {
            Text(timerInterval: s.started...until, countsDown: true)
        } else if s.isWaiting, let asked = s.asked {
            Text(asked, style: .timer)
        } else if s.isOver, let ended = s.ended {
            Text(Duration.seconds(max(0, ended.timeIntervalSince(s.started))).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .narrow, maximumUnitCount: 2)))
        } else {
            Text(s.started, style: .timer)
        }
    }

    static func clockLabel(_ s: State) -> String? {
        switch s.status {
        case "waiting": return "waiting"
        case "paused": return "left"
        default: return nil
        }
    }

    /// The task list, else autopilot's steps.
    static func progress(_ s: State) -> (value: Double, tint: Color)? {
        if let t = s.tasks { return (Double(t.done) / Double(t.total), clay) }
        if let left = s.autopilotLeft, let count = s.autopilotCount, count > 0 {
            return (min(1, max(0, Double(count - left) / Double(count))), .indigo)
        }
        return nil
    }

    /// "3 of 7 tasks · 2 agents · 14 steps"
    static func facts(_ s: State) -> String {
        var parts: [String] = []
        if let t = s.tasks { parts.append("\(t.done) of \(t.total) tasks") }
        if !s.isOver, let n = s.agents, n > 0 { parts.append(n == 1 ? "1 agent" : "\(n) agents") }
        if !s.isOver, let left = s.autopilotLeft { parts.append("Autopilot, \(left) left") }
        if s.steps > 0 { parts.append(s.steps == 1 ? "1 step" : "\(s.steps) steps") }
        return parts.joined(separator: " · ")
    }

    static func ending(_ s: State) -> String {
        switch s.status {
        case "failed": return s.detail.map { "Failed: \($0)" } ?? "Failed"
        case "stopped": return s.detail ?? "Stopped"
        default: return s.detail ?? "Done"
        }
    }

    /// The island's few characters beside the camera.
    @ViewBuilder static func short(_ s: State) -> some View {
        if s.isWaiting {
            Text(s.flag == true ? "To do" : "Answer")
        } else if s.status == "running", let t = s.tasks {
            Text("\(t.done)/\(t.total)")
        } else {
            clock(s)
        }
    }
}
