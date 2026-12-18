import Foundation
import SwiftUI

/// Hand-wired dependencies and the one piece of state above every screen:
/// whether anybody is signed in.
///
/// One person's app with a handful of objects does not need a DI framework.
@MainActor
final class AppModel: ObservableObject {

    let store = SessionStore()
    let api: APIClient

    /// Nil means the sign-in screen. Set on sign-in, cleared when the server
    /// stops renewing the session.
    @Published var session: Session?

    init() {
        let store = self.store
        self.api = APIClient(baseURL: ApiConfig.serverURL, store: store)
        self.session = store.load()

        Task { [api] in
            for await _ in await api.sessionEnded {
                self.session = nil
            }
        }
    }

    func signedIn(_ session: Session) {
        self.session = session
    }

    func signOut() {
        Task {
            await api.logout()
            session = nil
        }
    }

    func posterURL(_ target: String?) -> URL? {
        guard let target, !target.isEmpty else { return nil }
        return api.posterURL(target: target)
    }
}

extension Color {
    /// The web client's `--accent`, so every client looks like the same product.
    static let streamHubAccent = Color(red: 0xE5 / 255, green: 0x09 / 255, blue: 0x14 / 255)

    // The rest of the web's `--*` palette, under the names the TV app gives the
    // same values (`TvColors`), so a colour can be traced across all three
    // clients. Progress and selection are the accent; a primary button is
    // white, as it is everywhere else in this family.

    /// `--bg` / `TvColors.Bg`: the page, and the colour every scrim fades
    /// into — the background at some opacity, never a separate grey.
    static let streamHubBackground = Color(red: 0x09 / 255, green: 0x0A / 255, blue: 0x0E / 255)
    /// `--s1` / `TvColors.Surface`: cards and list rows.
    static let streamHubSurface = Color(red: 0x16 / 255, green: 0x17 / 255, blue: 0x1C / 255)
    /// `--s2` / `TvColors.Surface2`: whatever sits above a card.
    static let streamHubSurfaceRaised = Color(red: 0x24 / 255, green: 0x25 / 255, blue: 0x2B / 255)
    /// `--accent-hi` / `TvColors.Highlight`: the accent where it stands alone.
    static let streamHubHighlight = Color(red: 0xFF / 255, green: 0x46 / 255, blue: 0x51 / 255)
    /// `--green` / `TvColors.Green`: ads removed, an episode finished.
    static let streamHubGreen = Color(red: 0x46 / 255, green: 0xD3 / 255, blue: 0x69 / 255)
    /// `TvColors.Danger`. Not `.red`: the system red is a lighter, pinker tone
    /// on a dark background than the one the other two clients settled on.
    static let streamHubDanger = Color(red: 0xFF / 255, green: 0x8A / 255, blue: 0x80 / 255)
}
