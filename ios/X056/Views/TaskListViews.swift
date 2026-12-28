import SwiftUI

private let taskViolet = Color.purple

/// Open ring, violet ring, amber "!", green check.
struct TaskMark: View {
    let status: String

    var body: some View {
        Group {
            switch status {
            case "done":
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Palette.ok)
            case "blocked":
                Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Palette.warn)
            case "in_progress":
                ZStack {
                    Circle().strokeBorder(taskViolet, lineWidth: 2)
                    Circle().fill(taskViolet).frame(width: 6, height: 6)
                }
                .frame(width: 17, height: 17)
            default:
                Circle().strokeBorder(Color.secondary, lineWidth: 1.5)
                    .frame(width: 17, height: 17)
            }
        }
        .font(.system(size: 18))
        .frame(width: 20, height: 20)
        .accessibilityHidden(true)
    }
}

/// Thin segmented bar: done green, in progress violet, blocked amber, open grey.
struct TaskProgressBar: View {
    let store: TaskListStore

    var body: some View {
        let total = max(store.total, 1)
        GeometryReader { geo in
            HStack(spacing: 0) {
                segment(store.nDone, Palette.ok, total, geo.size.width)
                segment(store.nInProgress, taskViolet, total, geo.size.width)
                segment(store.nBlocked, Palette.warn, total, geo.size.width)
                segment(store.nOpen, Palette.line, total, geo.size.width)
            }
            .clipShape(Capsule())
        }
        .frame(height: 3)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func segment(_ n: Int, _ color: Color, _ total: Int, _ width: CGFloat) -> some View {
        if n > 0 {
            Rectangle().fill(color).frame(width: width * CGFloat(n) / CGFloat(total))
        }
    }
}

/// The one-line strip above the composer. Tapping it opens the sheet.
struct TaskStrip: View {
    let store: TaskListStore
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            VStack(spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "checklist").foregroundStyle(Palette.clay)
                    Text("Tasks").fontWeight(.semibold)
                    Text("\(store.nOpen + store.nInProgress) open").foregroundStyle(.secondary)
                    Text("·").foregroundStyle(.secondary)
                    Text("\(store.nDone) done").foregroundStyle(.secondary)
                    if store.nBlocked > 0 {
                        Text("·").foregroundStyle(.secondary)
                        Text("\(store.nBlocked) blocked").foregroundStyle(Palette.warn)
                    }
                    Spacer(minLength: 4)
                    if let now = store.nowTitle {
                        Text(now)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: 120, alignment: .trailing)
                    }
                    Image(systemName: "chevron.up").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                }
                .font(.footnote)
                .lineLimit(1)
                TaskProgressBar(store: store)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular, in: .rect(cornerRadius: 16, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.summary(store))
        .accessibilityHint("Opens the task list")
        .accessibilityAddTraits(.isButton)
    }

    static func summary(_ s: TaskListStore) -> String {
        var t = "Tasks: \(s.nOpen + s.nInProgress) open, \(s.nDone) done"
        if s.nBlocked > 0 { t += ", \(s.nBlocked) blocked" }
        if let now = s.nowTitle { t += ". Now: \(now)" }
        return t
    }
}

/// The list over the chat: in progress, blocked, open, then "N done" folded.
struct TaskListSheet: View {
    let store: TaskListStore
    let sessionId: String
    /// Opened to add one: the cursor starts in the field.
    var adding = false
    @Environment(\.dismiss) private var dismiss

    @State private var newTitle = ""
    @State private var showDone = false
    @State private var editing: ConvTask?
    @State private var editText = ""
    @FocusState private var addFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Tasks").font(.headline)
                Spacer()
                Button("Done") { dismiss() }
                    .buttonStyle(.glass)
            }
            .padding(.horizontal)
            .padding(.top, 14)
            .padding(.bottom, 6)
            List {
                if !store.visible.isEmpty { Section {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text("\(store.nOpen + store.nInProgress) open")
                            Text("·")
                            Text("\(store.nDone) done")
                            if store.nBlocked > 0 {
                                Text("·")
                                Text("\(store.nBlocked) blocked").foregroundStyle(Palette.warn)
                            }
                        }
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        TaskProgressBar(store: store)
                    }
                    .listRowSeparator(.hidden)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(TaskStrip.summary(store))
                } }
                ForEach(store.inProgress + store.blocked + store.open) { t in row(t) }
                if store.loaded, store.visible.isEmpty {
                    ContentUnavailableView("No tasks yet", systemImage: "checklist", description: Text("The agent keeps its steps here. You can add some too."))
                        .listRowSeparator(.hidden)
                }
                if !store.done.isEmpty {
                    Section {
                        if showDone { ForEach(store.done) { t in row(t) } }
                    } header: {
                        Button {
                            withAnimation(.snappy) { showDone.toggle() }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: showDone ? "chevron.down" : "chevron.right").font(.caption2.weight(.semibold))
                                Text("\(store.nDone) done")
                            }
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(store.nDone) done")
                        .accessibilityHint(showDone ? "Hides finished tasks" : "Shows finished tasks")
                    }
                }
                if let error = store.error {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .listRowSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await store.refresh(sessionId: sessionId) }
            addBar
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task { await store.refresh(sessionId: sessionId) }
        .onAppear { if adding { addFocused = true } }
        .onDisappear { store.error = nil }
        .alert("Edit task", isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            TextField("Title", text: $editText)
            Button("Save") {
                if let t = editing {
                    let title = editText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !title.isEmpty, title != t.title {
                        Task { await store.update(sessionId: sessionId, t, title: title) }
                    }
                }
                editing = nil
            }
            Button("Cancel", role: .cancel) { editing = nil }
        }
    }

    private var addBar: some View {
        HStack(spacing: 8) {
            TextField("Add a task", text: $newTitle)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Color(.tertiarySystemFill), in: .capsule)
                .submitLabel(.done)
                .focused($addFocused)
                .onSubmit(add)
            Button("Add", action: add)
                .buttonStyle(.glass)
                .disabled(newTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal)
        .padding(.vertical, 10)
    }

    private func add() {
        let title = newTitle
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        newTitle = ""
        Task {
            if await !store.add(sessionId: sessionId, title: title) { newTitle = title }
        }
    }

    @ViewBuilder
    private func row(_ t: ConvTask) -> some View {
        TaskRowView(task: t)
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                Button(role: .destructive) {
                    Task { await store.remove(sessionId: sessionId, t) }
                } label: { Label("Remove", systemImage: "trash") }
                if !t.isDone {
                    Button {
                        Task { await store.markDone(sessionId: sessionId, t) }
                    } label: { Label("Done", systemImage: "checkmark") }
                    .tint(Palette.ok)
                }
            }
            .contextMenu {
                Button("Edit", systemImage: "pencil") {
                    editText = t.title ?? ""
                    editing = t
                }
                if t.isDone {
                    Button("Reopen", systemImage: "arrow.uturn.backward") {
                        Task { await store.reopen(sessionId: sessionId, t) }
                    }
                } else {
                    if t.isBlocked {
                        Button("Unblock", systemImage: "lock.open") {
                            Task { await store.reopen(sessionId: sessionId, t) }
                        }
                    }
                    Button("Mark done", systemImage: "checkmark.circle") {
                        Task { await store.markDone(sessionId: sessionId, t) }
                    }
                    Button("Move to top", systemImage: "arrow.up.to.line") {
                        Task { await store.moveToTop(sessionId: sessionId, t) }
                    }
                }
                Button("Remove", systemImage: "trash", role: .destructive) {
                    Task { await store.remove(sessionId: sessionId, t) }
                }
            }
    }
}

struct TaskRowView: View {
    let task: ConvTask

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            TaskMark(status: task.state).padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(task.displayTitle)
                    .font(.subheadline)
                    .strikethrough(task.isDone)
                    .foregroundStyle(task.isDone ? .secondary : .primary)
                let meta = task.metaLine
                if !meta.isEmpty {
                    Text(meta).font(.caption).foregroundStyle(.secondary)
                }
                if task.waitsOnOwner {
                    let reason = task.blockedReason ?? ""
                    // Whole, however long: it says what to do.
                    Text("\(Text("Needs you").bold())\(reason.isEmpty ? "" : " · " + reason)")
                        .font(.caption)
                        .foregroundStyle(Palette.warn)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Palette.warn.opacity(0.14), in: .rect(cornerRadius: 8, style: .continuous))
                } else if task.isBlocked, let r = task.blockedReason, !r.isEmpty {
                    Text(r).font(.caption).foregroundStyle(Palette.warn)
                }
                if task.isDone, let e = task.evidence, !e.isEmpty {
                    Text(e).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                }
            }
            Spacer(minLength: 0)
        }
        .contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
    }

    private var label: String {
        var t = task.displayTitle + ", " + Self.words(task.state)
        if task.waitsOnOwner { t += ", needs you" }
        if let r = task.blockedReason, task.isBlocked, !r.isEmpty { t += ": " + r }
        let meta = task.metaLine
        if !meta.isEmpty { t += ". " + meta }
        return t
    }

    static func words(_ s: String) -> String {
        switch s {
        case "in_progress": return "in progress"
        case "blocked": return "blocked"
        case "done": return "done"
        case "dropped": return "dropped"
        default: return "open"
        }
    }
}
