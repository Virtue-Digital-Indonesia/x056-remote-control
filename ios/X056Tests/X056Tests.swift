import Foundation
import SwiftUI
import Testing
import UIKit
@testable import X056

private func feed(_ parser: inout SSEParser, _ text: String) -> [ServerEvent] {
    text.utf8.compactMap { parser.feed($0) }
}

private func event(_ kind: String, _ data: String, seq: Int = 1, minute: Int = 0) -> GatewayEvent {
    let ts = String(format: "2026-10-01T%02d:%02d:00.000Z", minute / 60, minute % 60)
    let json = #"{"seq":\#(seq),"ts":"\#(ts)","kind":"\#(kind)","data":\#(data)}"#
    return try! JSONDecoder().decode(GatewayEvent.self, from: Data(json.utf8))
}

@Suite struct SSEParserTests {
    @Test func dispatchesOnBlankLineOnly() {
        var p = SSEParser()
        #expect(feed(&p, "id: 7\nevent: queue\ndata: {\"a\":1}\n").isEmpty)
        let out = feed(&p, "\n")
        #expect(out.count == 1)
        #expect(out[0].id == "7")
        #expect(out[0].event == "queue")
        #expect(out[0].data == "{\"a\":1}")
    }

    @Test func ignoresKeepAlivesAndHandlesCRLF() {
        var p = SSEParser()
        #expect(feed(&p, ": ping\n\n").isEmpty)
        let out = feed(&p, "data: one\r\ndata: two\r\n\r\n")
        #expect(out.map(\.data) == ["one\ntwo"])
    }

    @Test func keepsMultibyteTextIntact() {
        var p = SSEParser()
        let out = feed(&p, "data: {\"text\":\"résumé · 日本\"}\n\n")
        #expect(out.first?.data == "{\"text\":\"résumé · 日本\"}")
    }
}

@Suite struct MarkdownTests {
    @Test func splitsCodeHeadingsAndProse() {
        let blocks = MarkdownText.blocks("# Title\nSome **bold** text\n\n```swift\nlet x = 1\n```\nAfter")
        guard blocks.count == 4 else { Issue.record("got \(blocks)"); return }
        if case .heading(let level, let text) = blocks[0] { #expect(level == 1 && text == "Title") } else { Issue.record("heading") }
        if case .prose(let text) = blocks[1] { #expect(text == "Some **bold** text") } else { Issue.record("prose") }
        if case .code(let lang, let code) = blocks[2] { #expect(lang == "swift" && code == "let x = 1") } else { Issue.record("code") }
        if case .prose(let text) = blocks[3] { #expect(text == "After") } else { Issue.record("after") }
    }

    @Test func readsATable() {
        let blocks = MarkdownText.blocks("Before\n\n| Item | Blocker |\n|---|:---:|\n| **Lookup** | Pending \\| waiting |\n| Scan |\nAfter")
        guard blocks.count == 3, case .table(let header, let rows) = blocks[1] else {
            Issue.record("expected prose, table, prose: \(blocks)")
            return
        }
        #expect(header == ["Item", "Blocker"])
        #expect(rows == [["**Lookup**", "Pending | waiting"], ["Scan"]])
    }

    @Test func showsAnUnterminatedFenceWhileStreaming() {
        let blocks = MarkdownText.blocks("```\npartial")
        if case .code(_, let code) = blocks.last { #expect(code == "partial") } else { Issue.record("expected code") }
    }
}

@MainActor @Suite struct ConversationModelTests {
    @Test func confirmsTheOptimisticRowInsteadOfDuplicatingIt() {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        m.rows = [ChatRow(role: .user, text: "hello", pending: true, requestId: "r1")]
        m.apply(event("session_started", #"{"projectId":"p","sessionId":"s","requestId":"r1","displayPrompt":"hello"}"#))
        #expect(m.rows.count == 1)
        #expect(m.rows[0].pending == false)
    }

    @Test func dropsAReplayedAssistantMessage() {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        m.rows = [ChatRow(role: .assistant, text: "Done.")]
        m.apply(event("assistant_text", #"{"projectId":"p","sessionId":"s","text":"Done."}"#))
        m.apply(event("assistant_text", #"{"projectId":"p","sessionId":"s","text":"Next."}"#))
        #expect(m.rows.map(\.text) == ["Done.", "Next."])
    }

    @Test func tracksAToolCallFromStartToDoneAndFoldsTheRun() {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        m.apply(event("activity", #"{"sessionId":"s","toolUseId":"t1","parentToolUseId":null,"tool":"Read","label":"Read a.ts","status":"start","isSubagent":false}"#))
        #expect(m.activity == "Read a.ts")
        m.apply(event("activity", #"{"sessionId":"s","toolUseId":"t1","parentToolUseId":null,"tool":"Read","label":"Read a.ts","status":"done","isSubagent":false}"#))
        m.apply(event("activity", #"{"sessionId":"s","toolUseId":"t2","parentToolUseId":null,"tool":"Edit","label":"Edit b.ts","status":"start","isSubagent":false}"#))
        // A subagent's inner calls stay out of the main thread.
        m.apply(event("activity", #"{"sessionId":"s","toolUseId":"t3","parentToolUseId":"t2","tool":"Read","label":"inner","status":"start","isSubagent":true}"#))
        #expect(m.rows.count == 2)
        #expect(m.rows[0].inFlight == false)
        #expect(m.rows[1].inFlight == true)
        #expect(m.items.count == 1)
        m.apply(event("conversation_settled", #"{"sessionId":"s","status":"completed"}"#))
        #expect(m.rows.allSatisfy { !$0.inFlight })
        #expect(m.activity == nil)
    }

    @Test func aReloadKeepsTheRowsItRepeats() {
        let old = [ChatRow(role: .user, text: "Fix it"), ChatRow(role: .action, text: "Reading a.ts"), ChatRow(role: .assistant, text: "Done.")]
        let fresh = [ChatRow(role: .user, text: "Fix it"), ChatRow(role: .action, text: "Reading a.ts"), ChatRow(role: .assistant, text: "Done."), ChatRow(role: .user, text: "Fix it")]
        let kept = ConversationModel.keepingIDs(fresh, from: old)
        #expect(kept.prefix(3).map(\.id) == old.map(\.id))
        #expect(kept[3].id == fresh[3].id, "a repeat beyond the old rows is a new row")
    }

    @Test func mapsHistoryRoles() {
        let decode = { (json: String) in try! JSONDecoder().decode(HistoryEntry.self, from: Data(json.utf8)) }
        #expect(ConversationModel.row(decode(#"{"role":"model","text":"opus"}"#))?.text == "Model: Opus")
        #expect(ConversationModel.row(decode(#"{"role":"assistant","text":""}"#)) == nil)
        let user = ConversationModel.row(decode(#"{"role":"user","text":"hi","sender":{"kind":"automation"},"attachments":[{"name":"a.png","type":"image/png","url":"/api/x"}]}"#))
        #expect(user?.sender == "Scheduled task")
        #expect(user?.attachments.first?.isImage == true)
    }

    /// An agent's edit or close of a question card is one line: live (even
    /// inside a hidden agent turn) and again on reload, never twice.
    @Test func showsAQuestionActionOnceLiveAndAfterReload() {
        let decode = { (json: String) in try! JSONDecoder().decode(HistoryEntry.self, from: Data(json.utf8)) }
        let history = ConversationModel.rows([
            decode(#"{"role":"user","text":"check the logs","ownerView":"hide","ownerTurn":"agent","sender":{"kind":"conversation","messageId":"m1","sessionId":"other"}}"#),
            decode(#"{"role":"notice","text":"Question dismissed by Ops: done","messageId":"question-action:aa11","ownerView":"hide","botView":"hide"}"#),
        ])
        #expect(history[0].ownerHidden)
        #expect(!history[1].ownerHidden, "an agent's action on a card always shows")
        #expect(history[1].botView == "show")

        let m = ConversationModel(projectId: "p", sessionId: "s")
        m.rows = history
        m.apply(event("question_agent_action", #"{"projectId":"p","sessionId":"s","action":"dismissed","actionId":"aa11","text":"Question dismissed by Ops: done"}"#))
        #expect(m.rows.count == 2, "the reload already holds it")
        // A hidden agent turn is running; the line still shows.
        m.apply(event("session_started", #"{"projectId":"p","sessionId":"s","displayPrompt":"next","sender":{"kind":"conversation","messageId":"m2","sessionId":"other"}}"#))
        m.apply(event("question_agent_action", #"{"projectId":"p","sessionId":"s","action":"edited","actionId":"bb22","text":"Question edited by Ops: clearer"}"#))
        let line = m.rows.last
        #expect(line?.role == .notice && line?.text == "Question edited by Ops: clearer")
        #expect(line?.messageId == "question-action:bb22")
        #expect(line?.ownerHidden == false)
        #expect(!m.hiddenIDs.contains(line!.id))
        m.apply(event("question_agent_action", #"{"projectId":"p","sessionId":"s","action":"edited","actionId":"bb22","text":"Question edited by Ops: clearer"}"#, seq: 2))
        #expect(m.rows.filter { $0.messageId == "question-action:bb22" }.count == 1)
    }

    @Test func showsAFreshSessionLineLive() {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        let e = event("session_reset", #"{"projectId":"p","sessionId":"s","newSessionId":"n1","text":"The saved history was gone, so this went on in a fresh session."}"#)
        m.apply(e)
        m.apply(e)
        #expect(m.rows.map(\.messageId) == ["session-reset:n1"])
        #expect(m.rows.first?.role == .notice)
    }

    /// A card's answer names the card, so the server closes it even when the
    /// text matches none of its options.
    @Test func aCardAnswerCarriesItsCard() throws {
        let encode = { (b: SendBody) in try JSONSerialization.jsonObject(with: JSONEncoder().encode(b)) as? [String: Any] }
        var body = SendBody(prompt: "Ship it on Friday", projectId: "p", sessionId: "s")
        #expect(try encode(body)?["answersQuestionAt"] == nil, "an ordinary message names no card")
        body.answersQuestionAt = "2026-10-31T01:00:00.000Z"
        #expect(try encode(body)?["answersQuestionAt"] as? String == "2026-10-31T01:00:00.000Z")
    }

    /// Answers follow the item ids: an agent's edit keeps them, a partly
    /// answered batch drops the closed ones, a new batch starts empty.
    @Test func cardAnswersFollowTheItemIds() throws {
        let decode = { (s: String) in try JSONDecoder().decode(PendingQuestion.self, from: Data(s.utf8)) }
        let batch = try decode(#"{"projectId":"p","sessionId":"s","question":"Which day?","options":["Fri","Mon"],"id":"aaaa0001","at":"t1","questions":[{"id":"aaaa0001","question":"Which day?","options":["Fri","Mon"]},{"id":"aaaa0002","question":"Who reviews?","options":[]}]}"#)
        #expect(batch.parts.map(\.key) == ["aaaa0001", "aaaa0002"])
        let written = ["aaaa0001": "", "aaaa0002": "Dina"]
        let picked = ["aaaa0001": "Mon"]

        // Question 1 answered from the message box: question 2 is all that is left.
        let rest = try decode(#"{"projectId":"p","sessionId":"s","question":"Who reviews?","options":[],"id":"aaaa0002","at":"t1"}"#)
        #expect(rest.parts.map(\.key) == ["aaaa0002"])
        var (w, p) = QuestionCard.carried(written, picked, from: batch, to: rest)
        #expect(w == ["aaaa0002": "Dina"])
        #expect(p.isEmpty)

        // An edit drops "Mon" from the options: that pick goes, the typed answer stays.
        let edited = try decode(#"{"projectId":"p","sessionId":"s","question":"Which day?","options":["Fri","Tue"],"id":"aaaa0001","at":"t1","questions":[{"id":"aaaa0001","question":"Which day?","options":["Fri","Tue"]},{"id":"aaaa0002","question":"Who reviews this?","options":[]}]}"#)
        (w, p) = QuestionCard.carried(written, picked, from: batch, to: edited)
        #expect(w["aaaa0002"] == "Dina")
        #expect(p.isEmpty)
        (w, p) = QuestionCard.carried(written, ["aaaa0001": "Fri"], from: batch, to: edited)
        #expect(p == ["aaaa0001": "Fri"])

        let next = try decode(#"{"projectId":"p","sessionId":"s","question":"Deploy now?","options":["Yes","No"],"id":"bbbb0001","at":"t2"}"#)
        (w, p) = QuestionCard.carried(written, picked, from: batch, to: next)
        #expect(w.isEmpty && p.isEmpty)

        // An older gateway sends no ids: the question text is the key.
        let legacy = try decode(#"{"projectId":"p","sessionId":"s","question":"Ship?","options":["Yes"],"at":"t3"}"#)
        #expect(legacy.parts.first?.key == "Ship?")
    }
}

@Suite struct TranscriptLineTests {
    private func entry(_ json: String, at: Int = 0) -> RawPage.Entry {
        RawPage.Entry(at: at, line: try! JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)), truncated: nil)
    }

    @Test func readsAClaudeToolCallAndItsFailedResult() {
        let call = Transcript.lines(entry(#"{"type":"assistant","message":{"model":"claude-opus-5-5","usage":{"input_tokens":1200,"output_tokens":40},"content":[{"type":"text","text":"Running the tests."},{"type":"tool_use","name":"Bash","input":{"command":"npm test","description":"Run the suite"}}]}}"#, at: 10), provider: "claude")
        #expect(call.map(\.kind) == [.text, .tool])
        #expect(call[1].text == "Bash(npm test)")
        #expect(call[1].tag == "opus-5-5 · in 1.2k · out 40")
        let result = Transcript.lines(entry(#"{"type":"user","message":{"content":[{"type":"tool_result","is_error":true,"content":[{"type":"text","text":"2 failed"}]}]}}"#), provider: "claude")
        #expect(result.first?.kind == .err)
        #expect(result.first?.text == "2 failed")
    }

    @Test func readsACodexCallItsOutputAndAnError() {
        let call = Transcript.lines(entry(#"{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"go test ./...\"}"}}"#), provider: "codex")
        #expect(call.first?.kind == .tool)
        #expect(call.first?.text == "exec_command(go test ./...)")
        let output = Transcript.lines(entry(#"{"type":"response_item","payload":{"type":"function_call_output","output":"{\"output\":\"ok  pkg 0.3s\"}"}}"#), provider: "codex")
        #expect(output.first?.text == "ok  pkg 0.3s")
        let error = Transcript.lines(entry(#"{"type":"event_msg","payload":{"type":"error","message":"usage limit reached"}}"#), provider: "codex")
        #expect(error.first?.kind == .err)
        #expect(error.first?.quiet == false)
    }
}

@Suite struct PasskeyPlumbingTests {
    @Test func base64URLRoundTripsWithoutPadding() {
        let bytes = Data([0xfb, 0xff, 0x00, 0x10, 0x3e])
        #expect(bytes.base64URL == "-_8AED4")
        #expect(Data(base64URL: "-_8AED4") == bytes)
        #expect(Data(base64URL: "eDA1Ni11c2Vy").map { String(decoding: $0, as: UTF8.self) } == "x056-user")
    }

    @Test func readsTheSessionCookieTheGatewaySets() {
        let url = URL(string: "https://x056.rc.val.id/api/auth/passkey/auth/verify")!
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [
            "Set-Cookie": "x056_session=abc123def; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax",
        ])!
        #expect(Passkeys.sessionCookie(from: response) == "abc123def")
    }

    @Test func sendsTheRightCredentialAndOrigin() {
        let base = URL(string: "https://x056.rc.val.id")!
        let token = APIClient(baseURL: base, credential: .token("t0k")).request("GET", "/api/projects")
        #expect(token.value(forHTTPHeaderField: "Authorization") == "Bearer t0k")
        #expect(token.value(forHTTPHeaderField: "Cookie") == nil)
        let session = APIClient(baseURL: base, credential: .session("s1d")).request("GET", "/api/projects")
        #expect(session.value(forHTTPHeaderField: "Cookie") == "x056_session=s1d")
        #expect(session.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(session.httpShouldHandleCookies == false)
        #expect(APIClient(baseURL: URL(string: "http://127.0.0.1:8768")!, credential: nil).origin == "http://127.0.0.1:8768")
        #expect(APIClient(baseURL: base, credential: nil).origin == "https://x056.rc.val.id")
    }
}

@MainActor @Suite struct PanelParityTests {
    @Test func namesModelsTheWayThePanelDoes() {
        #expect(ModelCatalog.displayName("claude-opus-5-5-20260901") == "Opus 5.5")
        #expect(ModelCatalog.displayName("claude-opus-5-6") == "Opus 5.6")
        #expect(ModelCatalog.displayName("claude-sonnet-5-6") == "Sonnet 5.6")
        #expect(ModelCatalog.displayName("sonnet") == "Sonnet")
        #expect(ModelCatalog.displayName("claude-sonnet-5") == "Sonnet 5")
        #expect(ModelCatalog.displayName("gpt-6-astra") == "GPT-6 Astra")
        #expect(ModelCatalog.displayName("gpt-6.1-sol") == "GPT-6.1 Sol")
    }

    @Test func helpersPillMatchesThePanel() {
        #expect(Helpers().summary(router: nil) == "")
        #expect(Helpers(advisor: true, team: true, router: "jev", lean: "high").summary(router: "jev") == "Advisor · Team · Jev · High")
        #expect(Helpers(router: "decisions").summary(router: "decisions") == "Decisions")
        // Jev by default: nothing saved, but the pill names what runs.
        #expect(Helpers(team: true).summary(router: "jev") == "Team · Jev")
        let legacy = try! JSONDecoder().decode(Conversation.self, from: Data(#"{"sessionId":"s","title":"t","decisionMaker":"advisor"}"#.utf8))
        #expect(legacy.effectiveHelpers.advisor == true)
    }

    /// server/projects.ts effectiveRouter: what was saved; 'none' is none;
    /// nothing saved is Jev while available (fresh status first, else the
    /// conversation's snapshot).
    @Test func picksTheRouterThatRunsLikeTheGateway() {
        let app = AppModel.shared
        let saved = app.jevStatus
        defer { app.jevStatus = saved }
        let snapshot = try! JSONDecoder().decode(Conversation.self, from: Data(#"{"sessionId":"s","title":"t","effectiveRouter":"jev"}"#.utf8))
        app.jevStatus = JevStatus(configured: true, estimatedLeft: 1, available: true)
        #expect(app.effectiveRouter(Helpers(), nil) == "jev")
        #expect(app.effectiveRouter(Helpers(router: "none"), snapshot) == nil)
        #expect(app.effectiveRouter(Helpers(router: "decisions"), nil) == "decisions")
        app.jevStatus = JevStatus(configured: true, estimatedLeft: 0, available: false)
        #expect(app.effectiveRouter(Helpers(), snapshot) == nil)
        #expect(app.effectiveRouter(Helpers(router: "jev"), nil) == "jev")
        app.jevStatus = nil
        #expect(app.effectiveRouter(Helpers(), snapshot) == "jev")
        #expect(app.effectiveRouter(Helpers(), nil) == nil)
    }

    @Test func readsJevAndDelegateCardsFromHistory() {
        let decode = { (json: String) in try! JSONDecoder().decode(HistoryEntry.self, from: Data(json.utf8)) }
        let jev = ConversationModel.row(decode(#"{"role":"advisor","text":"model -> opus","advisor":{"helper":"jev","decision":{"model":"opus","effort":"high","notes":["model -> opus"],"latencyMs":300}}}"#))
        guard case .decision(let d) = jev?.card else { Issue.record("expected a decision card"); return }
        #expect(d.ranModel == "opus")
        #expect(d.verdict == "Changed this turn")
        #expect(d.noteLine == "model → opus")
        let kept = try! JSONDecoder().decode(JevDecision.self, from: Data(#"{"baseModel":"sonnet","notes":[]}"#.utf8))
        #expect(kept.verdict == "Kept your choice")
        let report = ConversationModel.row(decode(#"{"role":"advisor","text":"DONE","advisor":{"delegate":{"role":"worker","gate":"needs_human","text":"NEEDS HUMAN: pick a port"}}}"#))
        guard case .delegate(let role, let gate, _) = report?.card else { Issue.record("expected a delegate card"); return }
        #expect(role == "worker" && gate == "needs_human")
    }
}

@MainActor @Suite(.serialized) struct NotificationTapTests {
    /// A push about the Bot's chat opens the Bot over the tabs; any other
    /// opens its conversation in Home. The push's own `bot` flag counts
    /// before the project list has loaded.
    @Test func botPushesOpenTheBot() throws {
        let app = AppModel.shared
        let saved = (app.projects, app.projectsLoaded, app.tab, app.homePath, app.botOpen)
        defer { (app.projects, app.projectsLoaded, app.tab, app.homePath, app.botOpen) = saved }
        let decode = { (json: String) in try JSONDecoder().decode(Project.self, from: Data(json.utf8)) }
        app.projects = [try decode(#"{"id":"botp","name":"Bot","kind":"chat","bot":true,"lastSessionId":"bs"}"#),
                        try decode(#"{"id":"work","name":"ocr"}"#)]
        app.projectsLoaded = true
        app.botOpen = false
        app.open(projectId: "botp", sessionId: "bs")
        #expect(app.botOpen)
        app.open(projectId: "work", sessionId: "s1")
        #expect(!app.botOpen)
        #expect(app.tab == .home)
        #expect(app.homePath == [.conversation(projectId: "work", sessionId: "s1")])
        app.projects = []
        app.projectsLoaded = false
        app.open(projectId: "unknown", sessionId: "x", bot: true)
        #expect(app.botOpen)
    }

    /// Every tap closes what is open over the app, and one about no
    /// conversation still goes where it can be acted on.
    @Test func everyTapGoesSomewhere() {
        let app = AppModel.shared
        let saved = (app.tab, app.homePath, app.botOpen)
        defer { (app.tab, app.homePath, app.botOpen) = saved }
        func tap(_ projectId: String, _ sessionId: String?, kind: String, link: String? = nil) -> Int {
            app.tab = .projects
            app.homePath = [.conversation(projectId: "p", sessionId: "open")]
            app.botOpen = true
            let before = app.jumps
            app.openNotice(projectId: projectId, sessionId: sessionId, bot: false, kind: kind, link: link)
            return app.jumps - before
        }
        #expect(tap("p", "s", kind: "conversation_settled") == 1)
        #expect(app.homePath == [.conversation(projectId: "p", sessionId: "s")] && app.tab == .home && !app.botOpen)
        #expect(tap("p", nil, kind: "cron_failed") == 1)
        #expect(app.homePath == [.project("p")])
        #expect(tap("p", "s", kind: "mcp_approval") == 1, "decided on Home, not in the chat it names")
        #expect(app.homePath.isEmpty && app.tab == .home && !app.botOpen)
        #expect(tap("", nil, kind: "restart_interrupted", link: "/") == 1, "several chats: Home lists them")
        #expect(app.homePath.isEmpty && app.tab == .home && !app.botOpen)
        #expect(tap("", nil, kind: "login_expiry", link: "/?accounts=1") == 1)
        #expect(app.tab == .accounts && !app.botOpen)
    }
}

@MainActor @Suite struct SelectTextTests {
    /// Select Text shows a reply as it reads: no Markdown marks, styles
    /// kept as fonts, a table's cells a tab apart.
    @Test func rendersMarkdownWithoutItsMarks() {
        let text = SelectableText.rendered("# Plan\nShip **today** and run `npm test`, see [docs](https://x.example).\n\n```sh\nnpm ci\n```\n| Item | State |\n|---|---|\n| **Lookup** | done |")
        #expect(text.string == "Plan\n\nShip today and run npm test, see docs.\n\nnpm ci\n\nItem\tState\nLookup\tdone")
        let ns = text.string as NSString
        let font = { (word: String) in text.attribute(.font, at: ns.range(of: word).location, effectiveRange: nil) as? UIFont }
        #expect(font("Plan")?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)
        #expect(font("today")?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)
        #expect(font("Ship")?.fontDescriptor.symbolicTraits.contains(.traitBold) == false)
        #expect(font("npm test")?.fontDescriptor.symbolicTraits.contains(.traitMonoSpace) == true)
        #expect(text.attribute(.link, at: ns.range(of: "docs").location, effectiveRange: nil) as? URL == URL(string: "https://x.example"))
        #expect(font("Lookup")?.fontDescriptor.symbolicTraits.contains(.traitBold) == true, "a table cell's own Markdown")
        #expect(SelectableText.plain("**as typed**").string == "**as typed**")
    }
}

@MainActor @Suite(.serialized) struct SharedReadStateTests {
    @Test func unreadMirrorsTheGatewayAndSkipsTheScreen() {
        let app = AppModel.shared
        let saved = app.serverRead
        defer { app.serverRead = saved; app.setVisible(projectId: nil, sessionId: nil) }
        app.serverRead = [
            "p::a": ReadItem(unread: true, kind: "question"),
            "p::b": ReadItem(unread: false, kind: nil),
            "p::c": ReadItem(unread: true, kind: "unread"),
        ]
        #expect(app.unread == ["p::a": .question, "p::c": .unread])
        // A web read arrives for c.
        app.applyReadState("p", "c", ReadItem(readAt: 5, unread: false))
        #expect(app.unread["p::c"] == nil)
        // Raising locally is off while the gateway owns read state.
        app.raiseUnread("p", "d", .failed, at: nil)
        #expect(app.unread["p::d"] == nil)
    }
}

@Suite struct MarkdownEditingTests {
    private func press(_ text: String, at cursor: Int? = nil) -> String? {
        let at = cursor ?? text.utf16.count
        guard let e = MarkdownEditing.returnKey(in: text, selection: NSRange(location: at, length: 0)) else { return nil }
        return (text as NSString).replacingCharacters(in: e.range, with: e.text)
    }

    @Test func continuesBulletsNumbersTasksAndQuotes() {
        #expect(press("- milk") == "- milk\n- ")
        #expect(press("  * nested") == "  * nested\n  * ")
        #expect(press("9. nine") == "9. nine\n10. ")
        #expect(press("1) one") == "1) one\n2) ")
        #expect(press("- [x] done") == "- [x] done\n- [ ] ")
        #expect(press("> quoted") == "> quoted\n> ")
    }

    @Test func anEmptyItemEndsTheList() {
        #expect(press("- milk\n- ") == "- milk\n")
        #expect(press("1. one\n2. ") == "1. one\n")
        let e = MarkdownEditing.returnKey(in: "- a\n- ", selection: NSRange(location: 6, length: 0))
        #expect(e?.selection == NSRange(location: 4, length: 0))
    }

    @Test func leavesOrdinaryLinesAlone() {
        #expect(press("plain words") == nil)
        #expect(press("-dash") == nil)
        #expect(press("**bold**") == nil)
        #expect(press("1.5 litres") == nil)
        #expect(press("---") == nil)
        #expect(press("- milk", at: 1) == nil, "the cursor inside the marker is a plain newline")
    }

    @Test func splitsAnItemAndPutsTheCursorAfterTheNewMarker() {
        let e = MarkdownEditing.returnKey(in: "- milk eggs", selection: NSRange(location: 6, length: 0))
        #expect(e.map { ("- milk eggs" as NSString).replacingCharacters(in: $0.range, with: $0.text) } == "- milk\n-  eggs")
        #expect(e?.selection == NSRange(location: 9, length: 0))
    }

    @Test func renumbersTheItemsBelow() {
        #expect(press("1. a\n2. b\n   - sub\n3. c\nafter", at: 4) == "1. a\n2. \n3. b\n   - sub\n4. c\nafter")
    }

    @Test func togglesFormats() {
        func apply(_ mark: String, _ text: String, _ sel: NSRange) -> (String, NSRange) {
            let e = MarkdownEditing.toggle(mark, in: text, selection: sel)
            return ((text as NSString).replacingCharacters(in: e.range, with: e.text), e.selection)
        }
        #expect(apply("**", "make it bold", NSRange(location: 8, length: 4)) == ("make it **bold**", NSRange(location: 10, length: 4)))
        #expect(apply("**", "make it **bold**", NSRange(location: 10, length: 4)) == ("make it bold", NSRange(location: 8, length: 4)))
        #expect(apply("**", "**bold**", NSRange(location: 0, length: 8)) == ("bold", NSRange(location: 0, length: 4)))
        #expect(apply("*", "**bold**", NSRange(location: 2, length: 4)).0 == "***bold***", "italic on bold adds, never strips the bold")
        #expect(apply("*", "***both***", NSRange(location: 3, length: 4)).0 == "**both**")
        #expect(apply("`", "word ", NSRange(location: 0, length: 5)).0 == "`word` ")
        #expect(apply("**", "ab", NSRange(location: 1, length: 0)) == ("a****b", NSRange(location: 3, length: 0)))
    }

    @Test func stylesWhatItShouldAndNothingElse() {
        func styles(_ text: String) -> [(String, MarkdownEditing.Style)] {
            MarkdownEditing.spans(text).map { ((text as NSString).substring(with: $0.range), $0.style) }
        }
        let s = styles("# Plan\n- **bold** and *it* and `x*y*`\nsnake_case_name\n```\n**not bold**\n```")
        #expect(s.contains { $0 == ("Plan", .heading) })
        #expect(s.contains { $0 == ("# ", .marker) })
        #expect(s.contains { $0 == ("- ", .listMarker) })
        #expect(s.contains { $0 == ("**bold**", .bold) })
        #expect(s.contains { $0 == ("*it*", .italic) })
        #expect(s.contains { $0 == ("`x*y*`", .code) })
        #expect(!s.contains { $0 == ("*y*", .italic) }, "nothing is styled inside code")
        #expect(!s.contains { $0.0.contains("case") && $0.1 == .italic }, "snake_case is not italic")
        #expect(s.contains { $0 == ("**not bold**", .codeBlock) })
        #expect(!s.contains { $0 == ("**not bold**", .bold) }, "nothing is styled inside a fence")
    }
}

@Suite struct BotHistoryTests {
    private func row(_ role: ChatRow.Role, _ text: String, from kind: String? = nil) -> ChatRow {
        ChatRow(role: role, text: text, senderKind: kind)
    }

    /// The panel's rule (rc-chat.js botRowVisibility), turn by turn.
    @Test func showsWhatThePanelShows() {
        let rows = [
            row(.user, "Gateway digest", from: "bot_event"),
            row(.assistant, "Quiet digest reply"),
            row(.action, "Used get_activity"),
            row(.user, "Morning brief for 2026-10-22", from: "bot_brief"),
            row(.assistant, "Checking what ran overnight."),
            row(.action, "Used status_overview"),
            row(.assistant, "Good morning: two things need you."),
            row(.user, "Advisor follow-up", from: "advisor"),
            row(.assistant, "Reply to the advisor stays."),
            row(.user, "Save my preference."),
            row(.action, "Used memory_propose"),
            row(.assistant, "Not sent yet (relay checkpoint): confirm to send"),
            row(.assistant, "Saved."),
            row(.notice, "Bot status: Watching\nAll quiet"),
            row(.notice, "Bot needs you: Decide\nShip it?"),
            row(.notice, "Turn stopped."),
            row(.error, "Something failed"),
        ]
        let states = BotHistory.states(rows)
        #expect(rows.filter { states[$0.id] != .hide }.map(\.text) == [
            "Good morning: two things need you.", "Reply to the advisor stays.", "Save my preference.",
            "Used memory_propose", "Saved.", "Bot needs you: Decide\nShip it?", "Turn stopped.", "Something failed",
        ])
        #expect(rows.filter { states[$0.id] == .brief }.map(\.text) == ["Good morning: two things need you."])
    }

    @Test func aBriefStillWritingShowsItsNewestReply() {
        let trigger = row(.user, "Morning brief", from: "bot_brief"), first = row(.assistant, "Checking.")
        #expect(BotHistory.states([trigger, first])[first.id] == .brief)
        let second = row(.assistant, "Here is today.")
        let states = BotHistory.states([trigger, first, second])
        #expect(states[first.id] == .hide && states[second.id] == .brief)
    }

    @Test func knowsACheckpointOnlyAtTheStart() {
        #expect(BotHistory.isCheckpoint("Not sent yet (relay checkpoint): is this converging?"))
        #expect(BotHistory.isCheckpoint("Relay checkpoint: confirm"))
        #expect(BotHistory.isCheckpoint("not sent yet. Waiting"))
        #expect(!BotHistory.isCheckpoint("It was not sent yet: the gateway held it."))
    }
}

@MainActor @Suite struct ComposerStylingTests {
    private func font(_ view: UITextView, at i: Int) -> UIFont? {
        view.textStorage.attribute(.font, at: i, effectiveRange: nil) as? UIFont
    }

    private func type(_ s: String, at i: Int, into view: UITextView) {
        view.textStorage.replaceCharacters(in: NSRange(location: i, length: 0), with: s)
        MarkdownStyler.style(view, edited: NSRange(location: i, length: (s as NSString).length))
    }

    /// A long text restyles only the lines an edit touched, and knows when
    /// those lines sit inside a code fence further up.
    @Test func restylesOnlyTheEditedLinesOfALongText() {
        let view = PasteAwareTextView()
        let head = String(repeating: "A plain line of text in a long message.\n", count: 500)
        view.text = head + "```\ncode\n```\nafter"
        MarkdownStyler.style(view)
        let ns = { view.textStorage.string as NSString }

        let inCode = ns().range(of: "code").location + 4
        type(" **x**", at: inCode, into: view)
        let x = ns().range(of: "**x**").location + 2
        #expect(font(view, at: x)?.fontDescriptor.symbolicTraits.contains(.traitMonoSpace) == true, "inside a fence stays code")
        #expect(font(view, at: x)?.fontDescriptor.symbolicTraits.contains(.traitBold) == false)

        type(" **y**", at: ns().length, into: view)
        #expect(font(view, at: ns().length - 3)?.fontDescriptor.symbolicTraits.contains(.traitBold) == true, "after the fence, bold")

        let clock = ContinuousClock()
        let full = clock.measure { for _ in 0..<20 { MarkdownStyler.style(view) } }
        let part = clock.measure { for _ in 0..<20 { type("z", at: ns().length, into: view) } }
        print("STYLE-TIMING full=\(full / 20) partial=\(part / 20) length=\(ns().length)")
        #expect(part < full, "an edit costs less than the whole text")
    }
}

@Suite struct TaskListDecodingTests {
    @Test func decodesATaskWithNulls() throws {
        let json = #"""
        {"id":"ab12cd34","title":"Rebuild the address form","details":null,"status":"in_progress",
         "assignee":"worker · Sonnet","blockedReason":null,"needsOwner":false,"evidence":null,
         "addedBy":{"kind":"agent","label":"the agent"},"position":3,
         "createdAt":"2026-12-15T07:00:00.000Z","updatedAt":"2026-12-15T07:05:00.000Z",
         "startedAt":"2026-12-15T07:01:00.000Z","doneAt":null,"revision":2}
        """#
        let t = try JSONDecoder().decode(ConvTask.self, from: Data(json.utf8))
        #expect(t.id == "ab12cd34")
        #expect(t.isInProgress)
        #expect(t.addedBy?.label == "the agent")
        #expect(t.revision == 2)
        #expect(t.doneAt == nil)
        #expect(t.metaLine.contains("worker · Sonnet"))
    }

    @Test func decodesTheListReplyAndToleratesMissingFields() throws {
        let json = #"""
        {"tasks":[{"id":"a1"},{"id":"b2","status":"blocked","needsOwner":true,"blockedReason":"key"}],
         "counts":{"open":1,"in_progress":0,"blocked":1,"done":4,"dropped":0},"updatedAt":"2026-12-15T07:05:00Z"}
        """#
        let r = try JSONDecoder().decode(TaskListReply.self, from: Data(json.utf8))
        #expect(r.tasks?.count == 2)
        #expect(r.tasks?[0].state == "open")
        #expect(r.tasks?[1].isBlocked == true)
        #expect(r.counts?.inProgress == 0)
        #expect(r.counts?.done == 4)
    }
}

/// The shared visibility tables the server and the panel are held to
/// (test/fixtures/*.json), run over the rows this app builds.
@MainActor @Suite struct VisibilityTableTests {
    private struct Table: Decodable { let cases: [Case] }
    private struct Case: Decodable {
        struct Initial: Decodable { let kind: String }
        let name: String
        let rows: [JSONValue]
        let expected: [String]
        let initialTurn: Initial?
    }

    private func table(_ name: String) throws -> [Case] {
        let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try JSONDecoder().decode(Table.self, from: Data(contentsOf: root.appending(path: "test/fixtures/\(name).json"))).cases
    }

    private func json(_ value: JSONValue) throws -> [String: Any] {
        let text = String(decoding: try JSONEncoder().encode(value), as: UTF8.self).replacingOccurrences(of: "$SELF", with: "s")
        return try JSONSerialization.jsonObject(with: Data(text.utf8)) as! [String: Any]
    }

    private func entry(_ o: [String: Any]) throws -> HistoryEntry {
        try JSONDecoder().decode(HistoryEntry.self, from: JSONSerialization.data(withJSONObject: o))
    }

    @Test func theBotRuleMatchesTheTable() throws {
        let cases = try table("bot-view-table")
        #expect(cases.count >= 23)
        for c in cases {
            let rows = try c.rows.map { try #require(ConversationModel.row(entry(json($0)))) }
            // No `botView` here: this is the app's own rule, as for live rows.
            let states = BotHistory.states(rows)
            #expect(rows.map { states[$0.id] == .hide ? "hide" : "show" } == c.expected, "\(c.name)")
        }
    }

    /// The same rows arriving over the event stream hide and show alike.
    @Test func theOwnerRuleMatchesTheTableLive() throws {
        for c in try table("owner-view-table") where c.initialTurn == nil {
            let m = ConversationModel(projectId: "p", sessionId: "s")
            var marked: String?
            func endTurn() {
                if let id = marked { m.apply(event("session_done", #"{"sessionId":"s","status":"completed","forOwner":true,"triggerMessageId":"\#(id)"}"#)) }
                marked = nil
            }
            for (i, r) in c.rows.enumerated() {
                let o = try json(r)
                var d: [String: Any] = ["projectId": "p", "sessionId": "s", "messageId": o["messageId"] ?? "row-\(i)", "text": o["text"] ?? ""]
                let kind: String
                switch o["role"] as? String {
                case "user" where o["steered"] as? Bool != true:
                    endTurn()
                    kind = "session_started"
                    d["displayPrompt"] = o["text"]
                    d["sender"] = o["sender"]
                    if o["forOwner"] as? Bool == true { marked = (o["sender"] as? [String: Any])?["messageId"] as? String }
                case "user":
                    kind = "steered"
                    d["sender"] = o["sender"]
                case "assistant": kind = "assistant_text"
                case "action":
                    kind = "activity"
                    d["toolUseId"] = "tool-\(i)"
                    d["label"] = o["text"]
                    d["status"] = "done"
                case "error":
                    kind = "session_error"
                    d["message"] = o["text"]
                default:
                    let id = o["messageId"] as? String ?? ""
                    if id.hasPrefix("task:") {
                        kind = "task_notice"
                    } else if id.hasPrefix("question-action:") {
                        kind = "question_agent_action"
                        d["actionId"] = String(id.dropFirst("question-action:".count))
                    } else {
                        kind = "" // reaches the app with the history only
                    }
                }
                if kind.isEmpty {
                    m.rows.append(ChatRow(role: .notice, text: o["text"] as? String ?? ""))
                } else {
                    m.apply(event(kind, String(decoding: try JSONSerialization.data(withJSONObject: d), as: UTF8.self), minute: i))
                }
            }
            endTurn()
            // A plain notice has no live event, so its verdict is not the app's.
            let plain = try c.rows.map { r in
                let o = try json(r)
                return o["role"] as? String == "notice" && !ConversationModel.alwaysShows(o["messageId"] as? String)
            }
            #expect(m.rows.count == c.expected.count, "\(c.name)")
            for (i, row) in m.rows.enumerated() where i < c.expected.count && !plain[i] {
                #expect((row.ownerHidden ? "hide" : "show") == c.expected[i], "\(c.name), row \(i)")
            }
        }
    }

    @Test func theServersVerdictHidesHistory() throws {
        for c in try table("owner-view-table") {
            let entries = try zip(c.rows, c.expected).map { r, verdict in
                var o = try json(r)
                o["ownerView"] = verdict
                return try entry(o)
            }
            #expect(ConversationModel.rows(entries).map { $0.ownerHidden ? "hide" : "show" } == c.expected, "\(c.name)")
        }
    }
}

/// What the gateway sends the Lock Screen (test/live-activity.test.ts makes
/// the same contents out of its events).
@MainActor @Suite struct LiveActivityTests {
    struct Table: Decodable { let cases: [Case] }
    struct Case: Decodable {
        let name: String
        let content: TurnActivityAttributes.ContentState
        let facts: String
        let short: String
    }

    static let attributes = TurnActivityAttributes(projectId: "p", sessionId: "s", title: "Port the task list and the question card to the phone",
                                                   project: "X056 Remote Control", provider: "claude")

    static func cases() throws -> [Case] {
        let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try JSONDecoder().decode(Table.self, from: Data(contentsOf: root.appending(path: "test/fixtures/live-activity-table.json"))).cases
    }

    @Test func everyStateReads() throws {
        let cases = try Self.cases()
        #expect(cases.count >= 9)
        for c in cases {
            #expect(Turn.facts(c.content) == c.facts, "\(c.name)")
            #expect(c.content.isOver == ["done", "failed", "stopped"].contains(c.content.status), "\(c.name)")
            if c.content.questionAt != nil { #expect(c.content.asked?.timeIntervalSince1970 == 1_000_000_000, "\(c.name)") }
        }
    }

    /// iOS cuts a Lock Screen activity off at 160 points, buttons first.
    @Test func everyStateFitsTheLockScreen() throws {
        for c in try Self.cases() {
            for width in [CGFloat(343), 408] { // an iPhone mini's, a Pro Max's
                for size in [DynamicTypeSize.large, .accessibility5] {
                    let view = LockScreenTurn(attributes: Self.attributes, state: c.content)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .frame(width: width)
                        .environment(\.dynamicTypeSize, size)
                    let height = UIHostingController(rootView: view).sizeThatFits(in: CGSize(width: width, height: .greatestFiniteMagnitude)).height
                    #expect(height > 60 && height <= 160, "\(c.name): \(height) points at \(width), \(size)")
                }
            }
        }
    }

    /// A gateway from before the task list and the buttons.
    @Test func readsAnOlderGatewaysContent() throws {
        let s = try JSONDecoder().decode(TurnActivityAttributes.ContentState.self, from: Data(#"{"status":"waiting","steps":2,"startedAt":1000,"endedAt":1060,"detail":"Ship it?"}"#.utf8))
        #expect(s.tasks == nil && s.options == nil && !s.isOver)
        #expect(s.asked == Date(timeIntervalSince1970: 1060))
    }

    /// Off is off: nothing starts by itself, whatever the second switch says.
    @Test func theSwitchTurnsEverythingOff() {
        let d = UserDefaults.standard
        let was = (d.object(forKey: LiveTurns.enabledKey), d.object(forKey: LiveTurns.automaticKey))
        defer { d.set(was.0, forKey: LiveTurns.enabledKey); d.set(was.1, forKey: LiveTurns.automaticKey) }
        d.removeObject(forKey: LiveTurns.enabledKey)
        d.removeObject(forKey: LiveTurns.automaticKey)
        #expect(LiveTurns.enabled && LiveTurns.automatic)
        d.set(false, forKey: LiveTurns.automaticKey)
        #expect(LiveTurns.enabled && !LiveTurns.automatic)
        d.set(true, forKey: LiveTurns.automaticKey)
        d.set(false, forKey: LiveTurns.enabledKey)
        #expect(!LiveTurns.enabled && !LiveTurns.automatic && !LiveTurns.shared.available)
    }
}

@MainActor @Suite struct HiddenRunTests {
    private func agent(_ i: Int, from name: String = "Nightly runner") -> [ChatRow] {
        var ask = ChatRow(role: .user, text: "ping \(i)", senderKind: "conversation", senderName: name)
        ask.ownerHidden = true
        var step = ChatRow(role: .action, text: "Ran a check")
        step.ownerHidden = true
        var reply = ChatRow(role: .assistant, text: "pong \(i)")
        reply.ownerHidden = true
        reply.replyTo = name
        return [ask, step, reply]
    }

    private func labels(_ items: [DisplayItem]) -> [String] {
        items.map {
            switch $0 {
            case .row(let r): r.text
            case .steps(let rs): "\(rs.count) steps"
            case .hidden(let h): h.label
            }
        }
    }

    /// The bug: a page of nothing but agent turns drew nothing at all.
    @Test func aPageOfHiddenRowsStillSaysSo() {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        m.rows = (0..<40).flatMap { agent($0) }
        #expect(labels(m.items) == ["80 hidden messages from Nightly runner"])
    }

    @Test func namesTheSenderOnlyWhenThereIsOne() {
        #expect(HiddenRun(agent(1) + agent(2, from: "Ops")).label == "4 hidden messages")
        #expect(HiddenRun([agent(1)[2]]).label == "1 hidden message from Nightly runner", "a run that starts mid-turn")
        #expect(HiddenRun([agent(1)[1]]).label == "Hidden activity")
    }

    @Test func opensARunInPlaceNewestFirst() {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        let mine = ChatRow(role: .user, text: "Watch the checks"), end = ChatRow(role: .assistant, text: "All green.")
        m.rows = [mine] + (0..<40).flatMap { agent($0) } + [end]
        guard case .hidden(let run) = m.items[1] else { Issue.record("no hidden run"); return }
        m.reveal(run)
        #expect(m.showsHidden)
        // 60 of the 120 rows, and the line still stands for the other 60.
        #expect(labels(m.items).prefix(3) == ["Watch the checks", "40 hidden messages from Nightly runner", "ping 20"])
        #expect(labels(m.items).last == "All green.")
        m.setShowsHidden(false)
        #expect(labels(m.items) == ["Watch the checks", "80 hidden messages from Nightly runner", "All green."])
        m.setShowsHidden(true)
        #expect(labels(m.items)[1] == "40 hidden messages from Nightly runner", "the More menu opens each run the same way")
    }

    /// "Done." can answer two turns; a replayed event is still one message.
    @Test func theSameWordsLaterAreAnotherMessage() throws {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        let done = #"{"sessionId":"s","text":"Done."}"#
        for minute in [1, 1, 3] {
            m.apply(event("session_started", #"{"sessionId":"s","displayPrompt":"continue"}"#, minute: minute))
            m.apply(event("assistant_text", done, minute: minute))
        }
        #expect(m.rows.map(\.text) == ["continue", "Done.", "continue", "Done."])

        // The history already holds the reply: the transcript's time is a moment earlier.
        let held = try JSONDecoder().decode(HistoryEntry.self, from: Data(#"{"role":"assistant","text":"Done.","ts":"2026-10-01T00:04:59.200Z"}"#.utf8))
        m.rows = [try #require(ConversationModel.row(held))]
        m.apply(event("assistant_text", done, minute: 5))
        #expect(m.rows.count == 1)
        m.apply(event("assistant_text", done, minute: 6))
        #expect(m.rows.count == 2)
    }

    /// A task that waits and starts again says so each time.
    @Test func taskLinesAreKeptByTheirId() {
        let m = ConversationModel(projectId: "p", sessionId: "s")
        for id in ["task:ab:started:1", "task:ab:started:1", "task:ab:started:9"] {
            m.apply(event("task_notice", #"{"projectId":"p","sessionId":"s","messageId":"\#(id)","text":"Task started: Build"}"#))
        }
        #expect(m.rows.map(\.messageId) == ["task:ab:started:1", "task:ab:started:9"])
    }
}

@MainActor @Suite struct NeedsYouTests {
    private func question(_ json: String) throws -> PendingQuestion { try JSONDecoder().decode(PendingQuestion.self, from: Data(json.utf8)) }

    @Test func aFlagIsNotAQuestion() throws {
        let alone = try question(#"{"projectId":"p","sessionId":"s","question":"Sign in to the store","options":[],"at":"t","id":"aaaa0001","kind":"attention","action":"sign_in","link":"https://example.com/keys"}"#)
        #expect(alone.asks.isEmpty)
        #expect(alone.flags.first?.actionLabel == "Sign in")
        #expect(alone.flags.first?.url?.host() == "example.com")
        #expect(alone.without(alone.parts[0]) == nil)

        let both = try question(#"{"projectId":"p","sessionId":"s","question":"Sign in","options":[],"at":"t","id":"aaaa0001","kind":"attention","questions":[{"id":"aaaa0001","question":"Sign in","options":[],"kind":"attention","link":"javascript:alert(1)"},{"id":"aaaa0002","question":"Tonight?","options":["Yes","No"]}]}"#)
        #expect(both.flags.map(\.key) == ["aaaa0001"] && both.asks.map(\.key) == ["aaaa0002"])
        #expect(both.flags[0].url == nil, "only a web address is a link")
        let rest = try #require(both.without(both.flags[0]))
        #expect(rest.at == "t" && rest.flags.isEmpty && rest.parts.map(\.key) == ["aaaa0002"])
        #expect(rest.asks.first?.options == ["Yes", "No"])
    }

    @Test func doneNamesItsItem() throws {
        let encode = { (b: DismissQuestionBody) in try JSONSerialization.jsonObject(with: JSONEncoder().encode(b)) as? [String: Any] }
        #expect(try encode(DismissQuestionBody(projectId: "p", sessionId: "s", at: "t"))?["ids"] == nil, "the whole card")
        #expect(try encode(DismissQuestionBody(projectId: "p", sessionId: "s", at: "t", ids: ["aaaa0001"]))?["ids"] as? [String] == ["aaaa0001"])
    }

    /// The card leaves room for the conversation and the message box.
    @Test func theCardKeepsToItsShare() {
        #expect(QuestionCard.maxBody(room: 730) <= 240, "the middle of the screen stays the conversation's")
        #expect(QuestionCard.maxBody(room: 730, beside: 2) <= 296)
        #expect(QuestionCard.maxBody(room: 300) == 96, "never less than a few lines")
    }

    @Test func aTaskSaysSinceWhenItWaits() throws {
        let today = Date.now.addingTimeInterval(-60).ISO8601Format()
        let t = try JSONDecoder().decode(ConvTask.self, from: Data(#"{"id":"a","title":"Key","status":"blocked","needsOwner":true,"blockedReason":"no key","blockedSince":"\#(today)","updatedAt":"\#(today)"}"#.utf8))
        #expect(t.waitsOnOwner)
        #expect(t.metaLine.hasPrefix("waiting on you since "))
        let old = try #require(AppModel.isoDate("2026-01-05T07:00:00Z"))
        #expect(ConvTask.clock(old).contains("5"), "the day, when it is not today")
    }
}
