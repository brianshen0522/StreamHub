import SwiftUI

// MARK: - Shape and spacing

/// The shapes the web client and the television agreed on, named once so a
/// card cannot drift between screens. The colours are in `AppModel.swift`.
enum StreamHubStyle {
    /// Artwork: `--r` on the web, `TvShapes.RCard` on the television.
    static let cardRadius: CGFloat = 10
    /// Sheets, prompts, and anything else that sits above the page.
    static let panelRadius: CGFloat = 24
    /// Between cards on a rail, and between columns in a grid.
    static let gap: CGFloat = 14
    /// Between rows, and between content and the edge of the screen.
    static let gutter: CGFloat = 20
    /// How wide a card is on a rail. A telephone shows about two and a half;
    /// the same rail on an iPad or the Mac shows more, and larger.
    static let cardWidth: CGFloat = 132
    static let wideCardWidth: CGFloat = 172
}

extension View {
    /// The material panel that prompts and sheets sit on: the system's blur,
    /// tinted towards the page so it reads as one surface rather than as a
    /// grey card dropped on top of it.
    func streamHubPanel() -> some View {
        let shape = RoundedRectangle(cornerRadius: StreamHubStyle.panelRadius, style: .continuous)
        return self
            .background(.regularMaterial, in: shape)
            .background(Color.streamHubSurface.opacity(0.72), in: shape)
    }

    /// The page colour the web and the television sit on, in place of the
    /// system's pure black — on a scroll view, and behind a list's rows.
    func streamHubPage() -> some View {
        self
            .scrollContentBackground(.hidden)
            .background(Color.streamHubBackground.ignoresSafeArea())
    }

    /// Keeps a column of text or rows from running the width of an iPad, a
    /// Mac window or an opened-out fold, and centres what is left.
    func readableColumn(_ width: CGFloat = 720) -> some View {
        self
            .frame(maxWidth: width, alignment: .leading)
            .frame(maxWidth: .infinity)
    }

    /// The translucent capsule every secondary action wears. Accent red is
    /// for progress and selection, so it appears here only on what is selected.
    func secondaryCapsule(tint: Color = .primary) -> some View {
        modifier(SecondaryCapsule(tint: tint))
    }
}

private struct SecondaryCapsule: ViewModifier {
    var tint: Color

    func body(content: Content) -> some View {
        content
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .tint(tint)
    }
}

// MARK: - Artwork loading

/// A small in-memory cache, so scrolling a shelf back and forth does not refetch.
@MainActor
final class ArtworkCache {
    static let shared = ArtworkCache()
    private var images: [URL: UIImage] = [:]
    private let limit = 200

    func image(for url: URL) -> UIImage? { images[url] }

    func store(_ image: UIImage, for url: URL) {
        if images.count >= limit { images.removeAll() }
        images[url] = image
    }
}

/// Artwork behind authentication.
///
/// Not `AsyncImage`: posters sit behind auth and AsyncImage cannot set headers,
/// so it would need the token in the query string. The server does accept one
/// there — `<img>` in a browser has no other option — but a native client does,
/// and keeping credentials out of URLs keeps them out of caches and proxy logs.
///
/// The picture is an overlay on a colour, clipped to that colour's bounds.
/// Built that way round because an image asked to fill reports a size larger
/// than the space it was given, and anything laid out by that size — a hero, a
/// row — would be pushed open by its own artwork.
struct RemoteImage: View {
    let url: URL?
    /// Where the picture sits once it has been cropped to fit. Artwork keeps
    /// its subject near the top, so a backdrop does too.
    var alignment: Alignment = .center
    @EnvironmentObject private var model: AppModel
    @State private var image: UIImage?

    var body: some View {
        Color.streamHubSurface
            .overlay(alignment: alignment) {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                }
            }
            .clipped()
            .task(id: url) { await load() }
    }

    private func load() async {
        guard let url else { return }
        if let cached = ArtworkCache.shared.image(for: url) {
            image = cached
            return
        }
        let request = model.api.authorizedRequest(url)
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let decoded = UIImage(data: data) else { return }
        ArtworkCache.shared.store(decoded, for: url)
        image = decoded
    }
}

// MARK: - Shelves

/// A horizontal shelf, the unit the whole app is built from.
///
/// Shelves rather than a grid because that is how a catalogue of unequal
/// importance reads: what matters is at the top, and each row stays one idea
/// wide. It is also what makes the same screen work on an iPad without a second
/// layout — the row simply shows more.
struct Shelf<Content: View>: View {
    let title: String
    var subtitle: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.title3.weight(.bold))
                if let subtitle {
                    Text(subtitle)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, StreamHubStyle.gutter)

            ScrollView(.horizontal) {
                LazyHStack(alignment: .top, spacing: StreamHubStyle.gap) {
                    content
                }
                .padding(.horizontal, StreamHubStyle.gutter)
                // Cards lift on press; without room they clip against the
                // scroll view's own bounds at the first and last item.
                .padding(.vertical, 4)
            }
            .scrollIndicators(.hidden)
        }
    }
}

/// Poster artwork with its title underneath.
struct ArtworkCard: View {
    let title: String
    var subtitle: String?
    let posterURL: URL?
    var progress: Double?
    /// Nil takes the rail width for the space there is: a telephone shows
    /// about two and a half cards, a wide screen larger ones.
    var fixedWidth: CGFloat?
    @Environment(\.horizontalSizeClass) private var sizeClass

    private var width: CGFloat {
        fixedWidth ?? (sizeClass == .regular ? StreamHubStyle.wideCardWidth : StreamHubStyle.cardWidth)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            RemoteImage(url: posterURL)
                .frame(width: width, height: width * 3 / 2)
                // A progress bar runs along the bottom edge of the artwork, as
                // it does on the web: inside the clip, so the rounded corners
                // cut it too.
                .overlay(alignment: .bottom) {
                    if let progress, progress > 0 {
                        ProgressBar(progress: progress)
                    }
                }
                .clipShape(.rect(cornerRadius: StreamHubStyle.cardRadius, style: .continuous))
                .overlay {
                    // A hairline, the way the TV app separates artwork from a
                    // dark background when the poster itself is dark.
                    RoundedRectangle(cornerRadius: StreamHubStyle.cardRadius, style: .continuous)
                        .strokeBorder(.white.opacity(0.10), lineWidth: 0.5)
                }
                // A pointer hovering a card lights it, as it does on the web.
                // Nothing happens without one — a telephone ignores this.
                .contentShape(.hoverEffect, RoundedRectangle(cornerRadius: StreamHubStyle.cardRadius, style: .continuous))
                .hoverEffect(.highlight)

            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.footnote.weight(.medium))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                if let subtitle {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .frame(width: width, alignment: .leading)
        }
        .contentShape(.rect)
    }
}

/// How far through a title somebody got.
///
/// A plain bar rather than `ProgressView`: this one has to sit on artwork and
/// keep its 3-point height there, and red is the only thing on a card that is
/// allowed to mean progress. The track is black rather than white for the same
/// reason — it has to read over a bright poster.
struct ProgressBar: View {
    /// 0 to 1.
    let progress: Double
    var height: CGFloat = 3

    var body: some View {
        GeometryReader { bounds in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.black.opacity(0.55))
                Capsule()
                    .fill(Color.streamHubHighlight)
                    .frame(width: max(height, bounds.size.width * min(max(progress, 0), 1)))
            }
        }
        .frame(height: height)
    }
}

// MARK: - Buttons

/// The prominent capsule the TV app puts on every title.
///
/// Stock `.borderedProminent` at `.large`, not a hand-drawn control: the system
/// one already has the press behaviour, the Dynamic Type scaling and the
/// contrast handling that a custom capsule would have to reimplement badly.
///
/// White, with black text. Red is for progress and for selection — a red
/// button is a warning, and the thing that starts a film is not one.
struct PlayButton: View {
    var title: String = "Play"
    var systemImage: String = "play.fill"
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            PlayLabel(title: title, systemImage: systemImage)
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .buttonBorderShape(.capsule)
        .tint(.white)
    }
}

/// A view of its own so it can ask whether the button is enabled: black on
/// the white capsule, and grey once the system dims that capsule to nothing
/// — black on it then was a label nobody could read.
private struct PlayLabel: View {
    let title: String
    let systemImage: String
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Label(title, systemImage: systemImage)
            .font(.headline.weight(.semibold))
            .lineLimit(1)
            .minimumScaleFactor(0.7)
            // On the label itself, not on the button: a prominent button
            // colours its text from its tint, and this tint is white.
            .foregroundStyle(enabled ? Color.black : Color.white.opacity(0.6))
            .padding(.horizontal, 6)
            .frame(maxWidth: .infinity)
    }
}

/// The circular icon button that sits beside Play — add to library, cast, share.
struct CircleIconButton: View {
    let systemImage: String
    var accessibilityLabel: String
    var isOn: Bool = false
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(.white)
                // The height of the Play capsule beside it. Drawn rather than
                // `.bordered`: that style pads its label, and the circle came
                // out as a wide lozenge that pushed the row off the screen.
                .frame(width: 50, height: 50)
                .background(isOn ? Color.streamHubAccent : Color.streamHubSurfaceRaised, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel(accessibilityLabel)
    }
}

// MARK: - States

/// Nothing to show, said without an empty screen.
///
/// The sign-in artwork behind the words, so a shelf with nothing on it still
/// looks like the app rather than like a fault.
struct EmptyStateView: View {
    let title: String
    let message: String
    var systemImage: String = "play.slash"

    var body: some View {
        VStack(spacing: 16) {
            ZStack {
                Image("Mountains")
                    .resizable()
                    .scaledToFill()
                // The same scrim the sign-in screen uses, fading the picture
                // into the page rather than ending on a hard edge.
                LinearGradient(
                    colors: [.clear, .black.opacity(0.45)],
                    startPoint: .top,
                    endPoint: .bottom
                )
                Image(systemName: systemImage)
                    .font(.system(size: 30, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.9))
            }
            .frame(height: 170)
            .frame(maxWidth: .infinity)
            .clipShape(.rect(cornerRadius: StreamHubStyle.cardRadius, style: .continuous))

            Text(title)
                .font(.title3.weight(.semibold))
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding(.horizontal, StreamHubStyle.gutter)
        .frame(maxWidth: 440)
    }
}

/// A failure with a way out, where the content would have been.
///
/// Red at a tenth, as the web's banner is: enough to find, not enough to read
/// as an alarm over a line that already says what went wrong.
struct InlineErrorView: View {
    let message: String
    var retry: (() -> Void)?

    var body: some View {
        VStack(spacing: 14) {
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(.subheadline)
                .foregroundStyle(Color.streamHubDanger)
                .multilineTextAlignment(.center)
            if let retry {
                Button("Try Again", action: retry)
                    .secondaryCapsule()
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 20)
        .padding(.horizontal, 18)
        .background(Color.streamHubAccent.opacity(0.10), in: .rect(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.streamHubAccent.opacity(0.28), lineWidth: 1)
        }
    }
}

// MARK: - Formatting

extension Int {
    /// "24 min" — the only duration form any of these screens needs.
    var minutesLabel: String? {
        guard self > 0 else { return nil }
        return "\(self / 60) min"
    }
}

func timeLabel(_ seconds: Double) -> String {
    guard seconds.isFinite, seconds > 0 else { return "0:00" }
    let total = Int(seconds)
    let hours = total / 3600
    let minutes = (total % 3600) / 60
    let secs = total % 60
    return hours > 0
        ? String(format: "%d:%02d:%02d", hours, minutes, secs)
        : String(format: "%d:%02d", minutes, secs)
}

/// What a screen shows when it has nothing to show. `ContentUnavailableView`
/// does this from iOS 17; this app runs back to iOS 16.
struct EmptyNotice: View {
    let title: String
    let systemImage: String
    var message: String?

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: systemImage)
                .font(.system(size: 44, weight: .regular))
                .foregroundStyle(.secondary)
            Text(title)
                .font(.title2.weight(.bold))
            if let message {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
