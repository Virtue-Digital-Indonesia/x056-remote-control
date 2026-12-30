import SwiftUI

@main
struct X056App: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var app = AppModel.shared

    init() {
        // Before anything else: a Lock Screen button can start the app in the
        // background only to run its action.
        TurnActions.answer = { await LiveTurns.shared.answer($0) }
        TurnActions.stop = { await LiveTurns.shared.stop($0) }
    }

    /// Debug builds take `-X056Appearance dark|light`: the iOS 27 simulator
    /// stores `simctl ui appearance` but does not apply it.
    private static var forcedScheme: ColorScheme? {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-X056Appearance"), i + 1 < args.count {
            return args[i + 1] == "dark" ? .dark : .light
        }
        #endif
        return nil
    }

    #if DEBUG
    /// `-X056Open <projectId> <sessionId>`: straight to a conversation, for
    /// the UI tests and screenshots (`simctl openurl` stops at an alert).
    private func openFromArguments() {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-X056Open"), i + 2 < args.count else { return }
        app.open(projectId: args[i + 1], sessionId: args[i + 2])
    }
    #endif

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .tint(Palette.clay)
                .preferredColorScheme(Self.forcedScheme)
                .onOpenURL { app.open($0) }
                .task { LiveTurns.shared.resume() }
                #if DEBUG
                .task { openFromArguments() }
                #endif
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: app.enterForeground()
            case .background: app.enterBackground()
            default: break
            }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        if app.isSignedIn {
            MainView()
        } else {
            LoginView()
        }
    }
}

/// Native tabs. On iPhone Duo the system draws them, with each screen's
/// toolbar items, in the vertical bar beside the content; on other iPhones
/// they are the tab bar, and on iPad a sidebar.
///
/// The Bot tab is a door, not a tab: it opens the Bot over everything, with
/// no tabs and no search, and Back returns to the tab you came from.
struct MainView: View {
    @Environment(AppModel.self) private var app

    /// Questions waiting on the owner as a count; else, if only something to
    /// read, a one-character dot; else none.
    private var botBadge: Text? {
        let a = app.botAttention
        if let n = a?.needsMe, n > 0 { return Text("\(n)") }
        if a?.fyi == true { return Text("•") }
        return nil
    }

    var body: some View {
        @Bindable var app = app
        let selection = Binding(get: { app.tab }, set: { tab in
            if tab == .bot { app.botOpen = true } else { app.tab = tab }
        })
        TabView(selection: selection) {
            Tab("Home", systemImage: "house", value: AppTab.home) {
                NavigationStack(path: $app.homePath) {
                    HomeView().routes()
                }
            }
            .badge(app.needsYouCount)
            Tab(app.botName, systemImage: "sparkles", value: AppTab.bot) {
                Color.clear
            }
            .badge(botBadge)
            Tab("Projects", systemImage: "folder", value: AppTab.projects) {
                NavigationStack(path: $app.path) {
                    ProjectsView().routes()
                }
            }
            Tab("Accounts", systemImage: "gauge.with.dots.needle.67percent", value: AppTab.accounts) {
                NavigationStack {
                    AccountsView()
                }
            }
            Tab(value: AppTab.search, role: .search) {
                NavigationStack {
                    SearchView().routes()
                }
            }
        }
        .tabViewStyle(.sidebarAdaptable)
        .tabBarMinimizeBehavior(.onScrollDown)
        .fullScreenCover(isPresented: $app.botOpen) {
            NavigationStack(path: $app.botPath) {
                BotView().routes()
            }
            .environment(app)
        }
    }
}

extension View {
    /// Every tab pushes the same screens.
    func routes() -> some View {
        navigationDestination(for: Route.self) { route in
            Group {
                switch route {
                case .project(let id):
                    ConversationsView(projectId: id)
                case .space(let id):
                    SpaceView(spaceId: id)
                case .conversation(let pid, let sid):
                    ConversationView(projectId: pid, sessionId: sid)
                case .draft(let pid, let id):
                    ConversationView(projectId: pid, sessionId: nil, draftID: id)
                }
            }
            // A notification swaps the route in place. Without its own identity
            // the new screen kept the old one's state: the chat you were in.
            .id(route)
        }
    }

    /// On a sheet's content: it closes when a notification opens something.
    func closesOnJump() -> some View { modifier(ClosesOnJump()) }
}

private struct ClosesOnJump: ViewModifier {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content.onChange(of: app.jumps) { dismiss() }
    }
}
