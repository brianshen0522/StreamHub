import SwiftUI

/// The app's one structural decision: signed out is a screen, signed in is tabs.
///
/// Admin versus viewer is not a case here at all — the server refuses an admin
/// account at the sign-in screen because this client identifies itself, so
/// there is no signed-in-but-forbidden state to design for.
struct RootView: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        if model.session == nil {
            SignInView()
        } else {
            SignedInTabs()
        }
    }
}

private struct SignedInTabs: View {
    @EnvironmentObject private var model: AppModel
    @StateObject private var cast = CastController()
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var tab = SignedInTabs.firstTab

    private static var firstTab: AppTab {
        #if DEBUG
        // The companion of `STREAMHUB_DEBUG_LOGIN`: which tab a debug build
        // opens on.
        if let name = ProcessInfo.processInfo.environment["STREAMHUB_DEBUG_TAB"],
           let tab = AppTab(rawValue: name) {
            return tab
        }
        #endif
        return .home
    }

    private var wide: Bool { sizeClass == .regular }

    var body: some View {
        // One `TabView` at every width. On a wide screen — an iPad, a Mac
        // window, an iPhone Duo opened out — its bar is hidden and a rail
        // down the side drives the same selection, so folding the phone or
        // resizing the window keeps each tab's place instead of rebuilding
        // the screen. Width decides, never the model of device.
        HStack(spacing: 0) {
            if wide {
                SideRail(selection: $tab)
            }
            TabView(selection: $tab) {
                // `tabItem`, not the `Tab` builder: that one is iOS 18, and
                // this app runs back to iOS 16.
                ForEach(AppTab.allCases) { tab in
                    // Hidden from inside the stack as well as outside it: on
                    // iPadOS 18 the bar floats at the top, and set outside
                    // alone it stayed up over a tab's first screen.
                    NavigationStack {
                        tab.root.toolbar(wide ? .hidden : .automatic, for: .tabBar)
                    }
                        .toolbar(wide ? .hidden : .automatic, for: .tabBar)
                        .tabItem { Label(tab.title, systemImage: tab.systemImage) }
                        .tag(tab)
                }
            }
        }
        .environmentObject(cast)
        .task { await cast.start(model: model) }
        // The strip that keeps a remote session reachable. Above the tab bar,
        // because leaving the remote screen is not the same as stopping it.
        .safeAreaInset(edge: .bottom) {
            if cast.target != nil {
                CastBar()
                    .environmentObject(cast)
            }
        }
        .task {
            // The server marks a session live from this; without it a device
            // that is watching still reads as idle in the account's device list.
            while !Task.isCancelled {
                await model.api.heartbeat()
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }
}

/// The app's top-level places, in the order they are shown.
enum AppTab: String, CaseIterable, Identifiable {
    case home, library, settings, search

    var id: String { rawValue }

    var title: String {
        switch self {
        case .home: "Watch Now"
        case .library: "Library"
        case .settings: "Settings"
        case .search: "Search"
        }
    }

    var systemImage: String {
        switch self {
        case .home: "play.tv.fill"
        case .library: "rectangle.stack.fill"
        case .settings: "gearshape.fill"
        case .search: "magnifyingglass"
        }
    }

    @MainActor @ViewBuilder var root: some View {
        switch self {
        case .home: HomeView()
        case .library: LibraryView()
        case .settings: SettingsView()
        case .search: SearchView()
        }
    }
}

/// The tabs, standing down the leading edge of a wide screen.
private struct SideRail: View {
    @Binding var selection: AppTab

    var body: some View {
        // From the top, not centred: centred, the tabs slid up and down
        // whenever the keyboard changed the height they were centred in.
        VStack(spacing: 6) {
            ForEach(AppTab.allCases) { tab in
                let selected = tab == selection
                Button { selection = tab } label: {
                    VStack(spacing: 5) {
                        Image(systemName: tab.systemImage)
                            .font(.system(size: 20, weight: .semibold))
                            .frame(width: 56, height: 32)
                            .background(
                                selected ? Color.streamHubSurfaceRaised : .clear,
                                in: Capsule()
                            )
                        Text(tab.title)
                            .font(.caption2.weight(selected ? .semibold : .regular))
                    }
                    .foregroundStyle(selected ? Color.white : Color.secondary)
                    .frame(width: 84, height: 62)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("rail-\(tab.rawValue)")
            }
            Spacer()
        }
        .padding(.top, 28)
        .frame(width: 88)
        .frame(maxHeight: .infinity)
        .background(Color.streamHubSurface.ignoresSafeArea())
        .ignoresSafeArea(.keyboard)
    }
}
