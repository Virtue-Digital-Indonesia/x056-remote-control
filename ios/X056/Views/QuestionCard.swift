import SwiftUI

/// What a conversation is waiting on the owner for: questions to answer and
/// things to do (`flag_needs_me`). However long they are, the card keeps to
/// `maxBody` and scrolls inside, with its header and its send button in place,
/// so the conversation and the message box stay on screen.
struct QuestionCard: View {
    @Environment(AppModel.self) private var app
    let question: PendingQuestion
    let model: ConversationModel
    /// Folded while a message is being typed below it.
    var folded = false
    /// The most its questions may take before they scroll.
    var maxBody: CGFloat = 240
    /// Answers by item id, so an agent's edit or a partly answered batch
    /// keeps each one on its own question.
    @State private var picked: [String: String] = [:]
    /// A written answer wins over a picked option, as on the panel.
    @State private var written: [String: String] = [:]
    /// From a tap on send until the gateway took the answer.
    @State private var sending = false
    /// Flags being marked done.
    @State private var finishing: Set<String> = []
    @State private var error: String?
    /// Folded to its header, to read the conversation behind it.
    @State private var collapsed = false
    /// There is more of the card under the fold.
    @State private var more = false
    @State private var position = ScrollPosition()

    /// What is left for the questions once the conversation, the message box,
    /// the card's own header and answer box, and `beside` other bars have
    /// theirs. `room` leaves the keyboard out, so it shrinks while answering.
    /// Under a third of it: a taller card covered the middle of the screen,
    /// where a swipe to read back then moved the card and not the chat.
    static func maxBody(room: CGFloat, beside: Int = 0) -> CGFloat {
        guard room > 0 else { return 240 }
        return max(96, min(room * 0.3, room - 330 - CGFloat(beside) * 52))
    }

    private var flags: [QuestionPart] { question.flags }
    private var asks: [QuestionPart] { question.asks }

    var body: some View {
        let collapsed = collapsed || folded
        VStack(alignment: .leading, spacing: 10) {
            header(collapsed: collapsed)
            if !collapsed {
                CappedHeight(cap: maxBody) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 14) {
                            ForEach(flags, id: \.key) { flag($0) }
                            if asks.count == 1 {
                                single(asks[0])
                            } else {
                                ForEach(Array(asks.enumerated()), id: \.element.key) { i, p in part(i, p) }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .scrollPosition($position)
                    .scrollBounceBehavior(.basedOnSize)
                    .scrollIndicatorsFlash(onAppear: true)
                    .onScrollGeometryChange(for: Bool.self) {
                        $0.contentSize.height - $0.contentOffset.y - $0.containerSize.height > 12
                    } action: { more = $1 }
                }
                // Cut between two options it looked like the last one.
                .mask {
                    VStack(spacing: 0) {
                        Rectangle()
                        LinearGradient(colors: [.black, .black.opacity(more ? 0 : 1)], startPoint: .top, endPoint: .bottom)
                            .frame(height: 44)
                    }
                }
                .overlay(alignment: .bottom) {
                    if more {
                        Button { withAnimation(.snappy) { position.scrollTo(edge: .bottom) } } label: {
                            Label("More", systemImage: "chevron.down")
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(Palette.paper, in: .capsule)
                                .overlay { Capsule().strokeBorder(Palette.line) }
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Palette.clay)
                        .transition(.opacity)
                        .accessibilityLabel("Show the rest of the card")
                    }
                }
                .animation(.easeOut(duration: 0.15), value: more)
                .disabled(sending)
                if let error {
                    Label(error, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(.red)
                }
                if asks.count == 1 {
                    singleAnswer(asks[0]).disabled(sending)
                } else if asks.count > 1 {
                    let ready = !asks.contains { answer($0) == nil }
                    Button {
                        reply(asks.enumerated().map { i, p in "\(i + 1). \(p.question)\nAnswer: \(answer(p) ?? "")" }.joined(separator: "\n\n"))
                    } label: {
                        Text("Send answers")
                            .font(.subheadline.weight(.semibold))
                            .padding(.vertical, 10)
                            .frame(maxWidth: .infinity)
                            .foregroundStyle(ready ? Palette.onClay : Color.secondary)
                            .background(ready ? AnyShapeStyle(Palette.clay) : AnyShapeStyle(Color(.tertiarySystemFill)), in: .capsule)
                            .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || !ready)
                }
            }
        }
        .padding(14)
        .glassEffect(.regular.tint(.orange.opacity(0.12)), in: .rect(cornerRadius: 22, style: .continuous))
        .animation(.snappy, value: folded)
        .onChange(of: question) { old, new in keepAnswers(from: old, to: new) }
        .accessibilityElement(children: .contain)
    }

    // MARK: header

    private var title: String {
        let n = asks.count
        if n == 0 { return "Needs you" }
        let who = model.isBot ? app.botName : (model.provider == "codex" ? "ChatGPT" : "Claude")
        let what = n == 1 ? "\(who) is asking" : "\(n) questions"
        return flags.isEmpty ? what : "Needs you · \(n == 1 ? "1 question" : what)"
    }

    private func header(collapsed: Bool) -> some View {
        HStack(spacing: 10) {
            Image(systemName: asks.isEmpty ? "bell.badge.fill" : "questionmark.bubble.fill")
                .foregroundStyle(.orange)
            // Folded, one line of what it is about stands in for the card.
            Text(collapsed && question.parts.count == 1 ? question.parts[0].question : title)
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
            Spacer(minLength: 4)
            icon(collapsed ? "Show questions" : "Hide questions", collapsed ? "chevron.up" : "chevron.down") {
                // Folded for typing: put the keyboard away to answer here.
                if folded { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
                withAnimation(.snappy) { self.collapsed = folded ? false : !self.collapsed }
            }
            // A flag has its own Done.
            if !asks.isEmpty {
                icon("Dismiss", "xmark") { Task { await model.dismissQuestion() } }
            }
        }
    }

    /// A header button with a finger-sized target that adds no height.
    private func icon(_ label: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .frame(width: 36, height: 36)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .foregroundStyle(.secondary)
        .padding(-8)
        .accessibilityLabel(label)
    }

    // MARK: things to do

    private func flag(_ f: QuestionPart) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let action = f.actionLabel {
                Text(action)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Palette.warn)
            }
            text(f.question)
            HStack(spacing: 12) {
                if let url = f.url {
                    Link(destination: url) {
                        Label(url.host() ?? url.absoluteString, systemImage: "arrow.up.right")
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .foregroundStyle(Palette.clay)
                }
                Spacer(minLength: 0)
                Button("Done") { finish(f) }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                    .disabled(finishing.contains(f.key))
                    .accessibilityLabel("Done: \(f.question)")
            }
            .font(.footnote.weight(.medium))
        }
        .padding(12)
        .background(Palette.warn.opacity(0.12), in: .rect(cornerRadius: 14, style: .continuous))
    }

    private func finish(_ f: QuestionPart) {
        finishing.insert(f.key)
        error = nil
        Task {
            let ok = await app.finishFlag(question, f)
            finishing.remove(f.key)
            if !ok { error = "That could not be marked done. Try again." }
        }
    }

    // MARK: questions

    /// One question: a tap on an option answers it.
    private func single(_ p: QuestionPart) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            text(p.question)
            if let opts = p.options, !opts.isEmpty {
                OptionList(options: opts, selected: nil) { reply($0) }
            }
        }
    }

    /// Its own answer box: the server closes a card on an answer tagged with
    /// it, not on an ordinary message it cannot match.
    private func singleAnswer(_ p: QuestionPart) -> some View {
        HStack(alignment: .bottom, spacing: 8) {
            answerField(p)
            Button { if let a = answer(p) { reply(a) } } label: {
                Image(systemName: "arrow.up")
                    .font(.subheadline.weight(.semibold))
                    .frame(width: 36, height: 36)
                    .foregroundStyle(hasWritten(p) ? Palette.onClay : Color.secondary)
                    .background(hasWritten(p) ? AnyShapeStyle(Palette.clay) : AnyShapeStyle(Color(.tertiarySystemFill)), in: .circle)
            }
            .buttonStyle(.plain)
            .disabled(!hasWritten(p))
            .accessibilityLabel("Send answer")
        }
    }

    private func part(_ i: Int, _ q: QuestionPart) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            text("\(i + 1). \(q.question)")
            if let opts = q.options, !opts.isEmpty {
                OptionList(options: opts, selected: hasWritten(q) ? "" : picked[q.key] ?? "") { choice in
                    picked[q.key] = choice
                    written[q.key] = ""
                }
            }
            answerField(q)
        }
    }

    private func text(_ s: String) -> some View {
        Text(MarkdownText.inline(s))
            .font(.subheadline)
            // A paragraph of semibold is hard to read, and one card has one weight.
            .fontWeight(question.parts.contains { $0.question.count > 140 } ? .regular : .semibold)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func answerField(_ q: QuestionPart) -> some View {
        TextField(q.options?.isEmpty == false ? "Or write your own answer" : "Your answer", text: Binding(
            get: { written[q.key] ?? "" },
            set: { written[q.key] = $0 }
        ), axis: .vertical)
        .lineLimit(1...4)
        .font(.footnote)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Color(.tertiarySystemFill), in: .rect(cornerRadius: 12, style: .continuous))
        .accessibilityLabel("Your answer: \(q.question)")
    }

    // MARK: answering

    /// The card's answer, tagged with its `at` so the server closes it. What
    /// was typed stays if the send fails.
    private func reply(_ text: String) {
        sending = true
        Task {
            await model.send(text, files: [], answering: question.at)
            sending = false
            if model.sendError == nil {
                written = [:]
                picked = [:]
            }
        }
    }

    /// The batch changed under the card: an agent edited it, or part of it
    /// was answered. Answers stay with the questions still open; a new
    /// batch starts empty, and a pick the edit removed is dropped.
    private func keepAnswers(from old: PendingQuestion, to new: PendingQuestion) {
        error = nil
        (written, picked) = Self.carried(written, picked, from: old, to: new)
    }

    static func carried(_ written: [String: String], _ picked: [String: String],
                        from old: PendingQuestion, to new: PendingQuestion) -> ([String: String], [String: String]) {
        guard old.at == new.at else { return ([:], [:]) }
        let open = Dictionary(new.parts.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
        return (written.filter { open[$0.key] != nil },
                picked.filter { k, v in open[k]?.options?.contains(v) == true })
    }

    private func hasWritten(_ q: QuestionPart) -> Bool {
        !(written[q.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func answer(_ q: QuestionPart) -> String? {
        hasWritten(q) ? written[q.key]!.trimmingCharacters(in: .whitespacesAndNewlines) : picked[q.key]
    }
}

/// The answers to choose from. Short ones sit side by side; as soon as one is
/// long they are full-width rows, where a paragraph still reads as a choice.
/// Plain fills, not glass: they lie on a glass card.
struct OptionList: View {
    let options: [String]
    /// The picked one, "" for none yet; nil when a tap sends the answer.
    let selected: String?
    let pick: (String) -> Void

    static func fitsChips(_ options: [String]) -> Bool { options.allSatisfy { $0.count <= 26 && !$0.contains("\n") } }

    var body: some View {
        if Self.fitsChips(options) {
            FlowRow(spacing: 8) { ForEach(Array(options.enumerated()), id: \.offset) { button($1, wide: false) } }
        } else {
            VStack(spacing: 8) { ForEach(Array(options.enumerated()), id: \.offset) { button($1, wide: true) } }
        }
    }

    private func button(_ o: String, wide: Bool) -> some View {
        let on = selected == o
        return Button { pick(o) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                if wide, selected != nil {
                    Image(systemName: on ? "checkmark.circle.fill" : "circle").imageScale(.medium)
                }
                Text(o)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                if wide { Spacer(minLength: 0) }
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(on ? Palette.onClay : Palette.clay)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(on ? Palette.clay : Palette.clay.opacity(0.12), in: .rect(cornerRadius: 14, style: .continuous))
            .contentShape(.rect(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// As tall as its content, up to `cap`. A scroll view measured into a fixed
/// frame is one frame late: the card opened flat and jumped to its height.
struct CappedHeight: Layout {
    let cap: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let v = subviews.first else { return .zero }
        let ideal = v.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? ideal.width, height: min(ideal.height, cap))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}
