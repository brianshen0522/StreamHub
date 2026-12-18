import SwiftUI

/// Opens the device picker. Renders nothing when there is nowhere to cast to.
///
/// A control that is always visible but usually does nothing teaches people to
/// ignore it; this one appearing is itself the signal that a television is on.
struct CastButton: View {
    @EnvironmentObject private var cast: CastController
    @State private var picking = false

    var body: some View {
        if !cast.controllable.isEmpty || cast.target != nil {
            Button { picking = true } label: {
                // The badge used to be the "connected" look, and read as a
                // warning about a connection that was fine. It is kept for the
                // one case that is a warning: the chosen device has gone.
                Image(systemName: cast.lost
                      ? "airplayvideo.badge.exclamationmark"
                      : "airplayvideo")
                    .symbolVariant(cast.target == nil ? .none : .fill)
            }
            .tint(cast.target == nil ? .primary : .streamHubAccent)
            .accessibilityLabel(cast.lost ? "Device disconnected" : cast.target == nil ? "Play on another device" : "Connected to a device")
            // The name the UI tests have always found this button by.
            .accessibilityIdentifier("airplayvideo")
            .sheet(isPresented: $picking) { CastPicker() }
        }
    }
}

/// Picks where playback happens.
///
/// A sheet with detents rather than a menu, because it has to carry a second
/// section: televisions that are signed in but not running. Those cannot be
/// cast to, and saying so is the point — without that line the honest answer to
/// "why is my television missing" is invisible and the list reads as broken.
struct CastPicker: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var cast: CastController
    @Environment(\.dismiss) private var dismiss
    @State private var offline: [DeviceSession] = []

    var body: some View {
        NavigationStack {
            List {
                Section {
                    row(
                        name: "This \(thisDeviceName)",
                        detail: "Play here",
                        selected: cast.target == nil,
                        enabled: true
                    ) {
                        cast.disconnect()
                        dismiss()
                    }

                    ForEach(cast.controllable) { receiver in
                        row(
                            name: receiver.deviceName,
                            detail: receiver.state?.title.map { "Playing \($0)" } ?? "Ready",
                            selected: receiver.sessionId == cast.target?.sessionId,
                            enabled: true
                        ) {
                            cast.connect(to: receiver)
                            dismiss()
                        }
                    }
                } header: {
                    Text("Play On")
                }

                if !offline.isEmpty {
                    Section {
                        ForEach(offline) { device in
                            row(
                                name: device.deviceName,
                                detail: "Open StreamHub on this device",
                                selected: false,
                                enabled: false,
                                action: {}
                            )
                        }
                    } header: {
                        Text("Not Connected")
                    }
                }
            }
            .navigationTitle("Devices")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .task { await loadOffline() }
    }

    @ViewBuilder
    private func row(
        name: String,
        detail: String,
        selected: Bool,
        enabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: "airplayvideo")
                    .font(.system(size: 18))
                    .foregroundStyle(selected ? Color.streamHubHighlight : (enabled ? Color.white : Color.secondary))
                    .frame(width: 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name)
                        .foregroundStyle(enabled ? Color.white : Color.secondary)
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(Color.white.opacity(0.6))
                }
                Spacer()
                if selected {
                    Image(systemName: "checkmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Color.streamHubHighlight)
                }
            }
            .contentShape(.rect)
        }
        // Plain, with the colours spelled out: a button in a list paints its
        // whole label in the tint, and the tint is the brand red — dark red
        // names on a dark row.
        .buttonStyle(.plain)
        .disabled(!enabled)
        .listRowBackground(Color.streamHubSurfaceRaised)
    }

    private func loadOffline() async {
        let connected = Set(cast.receivers.map(\.sessionId))
        let sessions = (try? await model.api.sessions()) ?? []
        // One row per device, not one per sign-in: a television signed in a few
        // times has several live sessions, and rows sharing a name are
        // indistinguishable to whoever is reading them.
        var seen = Set<String>()
        offline = sessions
            .filter { $0.isTelevision && !connected.contains($0.id) }
            .sorted { ($0.lastSeenAt ?? "") > ($1.lastSeenAt ?? "") }
            .filter { seen.insert($0.deviceName).inserted }
            .prefix(3)
            .map { $0 }
    }
}

/// The strip that keeps a remote session reachable from anywhere.
///
/// Modelled on the system's own Now Playing bar: material background, artwork,
/// two lines, one transport control, and the whole strip opens the full remote.
struct CastBar: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var cast: CastController
    @State private var showingRemote = false

    var body: some View {
        if let target = cast.target {
            Button { showingRemote = true } label: {
                HStack(spacing: 12) {
                    RemoteImage(url: model.posterURL(target.state?.posterUrl))
                        .frame(width: 36, height: 36)
                        .clipShape(.rect(cornerRadius: 6))

                    VStack(alignment: .leading, spacing: 1) {
                        Text(target.state?.title ?? target.deviceName)
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                        Text(cast.lost
                             ? "\(target.deviceName) disconnected"
                             : (target.state?.title != nil ? "On \(target.deviceName)" : "Ready to play"))
                            .font(.caption)
                            .foregroundStyle(cast.lost ? .red : .secondary)
                            .lineLimit(1)
                    }

                    Spacer()

                    if !cast.lost, target.state?.title != nil {
                        Button {
                            if target.state?.paused == true { cast.resume() } else { cast.pause() }
                        } label: {
                            Image(systemName: target.state?.paused == true ? "play.fill" : "pause.fill")
                                .font(.system(size: 18))
                                .frame(width: 40, height: 40)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(target.state?.paused == true ? "Resume" : "Pause")
                        .accessibilityIdentifier("castBarPlayPause")
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)
            .background(.bar)
            .sheet(isPresented: $showingRemote) { RemoteView() }
        }
    }
}

/// What to call the device in hand: the same app is an iPhone's, an iPad's
/// and, through Catalyst, a Mac's.
@MainActor var thisDeviceName: String {
    switch UIDevice.current.userInterfaceIdiom {
    case .pad: "iPad"
    case .mac: "Mac"
    default: "iPhone"
    }
}
