import SwiftUI

/// Where a Play went.
enum CastPlayOutcome: Sendable {
    /// No device is chosen: this phone plays it.
    case local
    /// Handed to the chosen device.
    case sent
    /// A device is chosen but cannot be reached. Do not quietly play here
    /// instead — the next Play would land somewhere the person is not looking.
    case unreachable
}

/// Which device this phone is driving, and how to drive it.
///
/// Being connected to a television is app-wide state rather than something the
/// player owns, and that is the whole design: pick a device once and *every*
/// Play goes there until you say otherwise. The alternative — a "cast this"
/// action on each Play — asks the same question every time and lets the phone
/// and the television end up playing different things.
///
/// The device is held by session id, never by the receiver object: a
/// television that drops off the socket and comes back is the same device —
/// the session id is the sign-in, not the socket — and the phone reattaches
/// to it rather than silently forgetting.
///
/// Matches the Android phone client exactly, because the two drive the same
/// televisions.
@MainActor
final class CastController: ObservableObject {

    /// Every device on this account that is connected and willing to be
    /// driven, as of the last time this phone heard from the server.
    ///
    /// Empty while this phone's own socket has been down past the grace: the
    /// list is only as fresh as the link that carried it, and offering devices
    /// that may well be gone invites commands into nothing.
    @Published private(set) var receivers: [CastReceiver] = []

    /// The chosen device, by session id. Nil means playback belongs to this
    /// phone.
    ///
    /// Everything the person can see keys off this rather than off `target`:
    /// the cast bar, the cast button, and where a Play goes. A device that
    /// goes away does not un-choose itself — it used to, invisibly, which left
    /// the bar gone and every later Play still aimed at the television.
    @Published private(set) var targetId: String?

    /// The chosen device as it was last seen on the list.
    ///
    /// Kept because a device that drops off the list leaves nothing to name it
    /// with, and "disconnected" with no device beside it is not worth showing.
    @Published private(set) var lastKnownTarget: CastReceiver?

    /// Whether this phone's own socket is up — authenticated and carrying
    /// events. It is down for a moment on every reconnect; `linkStale` is what
    /// that turning into a problem looks like.
    @Published private(set) var linkUp = false

    /// This phone's own socket has been down for longer than the grace, so the
    /// receiver list it is holding is a list of devices that may be gone.
    @Published private(set) var linkStale = false

    /// What the server calls this phone, from the socket handshake. The remote
    /// compares it against a receiver's `controlledBy` so only *another*
    /// controller's hand is called out, never this phone's own.
    @Published private(set) var ownDeviceName: String?
    /// This phone's session, which the server stamps on a receiver it drove.
    @Published private(set) var ownSessionId: String?

    /// A one-line problem for the remote to show, cleared by `clearNotice()`.
    ///
    /// A remote whose buttons do nothing without comment reads as broken, not
    /// as offline.
    @Published private(set) var notice: String?

    private var realtime: RealtimeClient?
    private var graceTask: Task<Void, Never>?
    /// The last command handed to the socket. The next one waits for it, so
    /// two commands a finger apart reach the server in the order made.
    private var queued: Task<Void, Never>?

    /// How long this phone's own socket may be down before the list it holds
    /// is treated as stale. Short enough that a dead link is admitted, long
    /// enough that the reconnect after a token renewal — every few hours —
    /// does not flash "disconnected" each time.
    private static let linkGrace = Duration.seconds(4)

    /// The device being driven: live when it is on the list, otherwise its
    /// last known picture.
    ///
    /// Derived rather than stored, and never nil while a device is chosen. It
    /// used to go nil instead, which made the remote screen close itself on
    /// any blip. `lost` is what says the device is away.
    var target: CastReceiver? {
        guard let targetId else { return nil }
        return liveTarget ?? lastKnownTarget.filter { $0.sessionId == targetId }
    }

    /// The chosen device as it is on the list right now — nil when it is not
    /// there.
    var liveTarget: CastReceiver? {
        guard let targetId else { return nil }
        return receivers.first { $0.sessionId == targetId }
    }

    /// A device was chosen but cannot be reached: it left the receiver list,
    /// or this phone's own socket has been down long enough that the list is
    /// stale.
    ///
    /// Distinct from simply not casting: the phone has to say the television
    /// went away rather than quietly dropping back to local playback.
    var lost: Bool {
        targetId != nil && (linkStale || liveTarget == nil)
    }

    func start(model: AppModel) async {
        guard realtime == nil else { return }
        let client = RealtimeClient(
            baseURL: ApiConfig.serverURL,
            store: model.store,
            renew: { [api = model.api] stale in await api.renewSession(stale: stale) }
        )
        realtime = client
        await client.start()

        // Collected for the life of the app rather than per screen: the cast
        // button has to know whether a television is there before anyone opens
        // a player, and this subscription is what keeps the socket alive.
        for await event in client.stream() {
            switch event {
            case .receivers(let list):
                take(list)
            case .linkUp(let up):
                linkWent(up)
            default:
                continue
            }
            ownDeviceName = await client.deviceName
            ownSessionId = await client.sessionId
        }
    }

    /// A fresh receiver list from the server.
    ///
    /// When the chosen device is on it, this is the whole of reattaching: its
    /// picture is updated and nothing is sent. Picking the set up again after
    /// it came back is not the same act as starting something on it, and a
    /// `play` here restarted the episode for everybody in the room.
    private func take(_ list: [CastReceiver]) {
        linkStale = false
        graceTask?.cancel()
        graceTask = nil
        receivers = list
        if let targetId, let mine = list.first(where: { $0.sessionId == targetId }) {
            lastKnownTarget = mine
        }
    }

    private func linkWent(_ up: Bool) {
        linkUp = up
        graceTask?.cancel()
        graceTask = nil

        guard !up else { return }
        // The list is only as fresh as the socket that carried it. Down for
        // longer than the grace, it is a list of devices that may well be
        // gone; the `ready` after a reconnect brings the current one.
        graceTask = Task { [weak self] in
            try? await Task.sleep(for: Self.linkGrace)
            guard !Task.isCancelled, let self else { return }
            self.linkStale = true
            self.receivers = []
        }
    }

    /// Every device this phone may drive. Televisions were merely the first
    /// kind — a browser that has taken the receiver role announces the same
    /// way and answers the same commands. This phone never announces, so its
    /// own session is never in the list; the filter is only there for the day
    /// that stops being true.
    var controllable: [CastReceiver] {
        guard let ownSessionId else { return receivers }
        return receivers.filter { $0.sessionId != ownSessionId }
    }

    /// Sends everything from now on to `receiver`.
    func connect(to receiver: CastReceiver) {
        targetId = receiver.sessionId
        lastKnownTarget = receiver
        notice = nil
    }

    /// Stops driving the device but leaves it playing. Walking away from the
    /// remote is not the same as wanting the television to go dark.
    func disconnect() {
        targetId = nil
        lastKnownTarget = nil
        notice = nil
    }

    /// Ends playback on the device and takes control back to the phone.
    func stopAndDisconnect() {
        // Gone, there is nothing there to stop, and nothing to carry a stop.
        if let targetId, !lost { send(.stop, to: targetId) }
        disconnect()
    }

    /// Whether the chosen device is already showing this episode.
    ///
    /// The reason a Play is answered by opening the remote instead of sending
    /// `play` again, which would restart the episode for everybody watching
    /// that screen. A device that gave up on the episode is not "showing" it:
    /// there, sending `play` is the retry.
    func isShowingOnTarget(_ request: PlaybackRequest) -> Bool {
        guard !lost, let state = liveTarget?.state else { return false }
        return state.error != true && state.isShowing(request)
    }

    /// Where Play goes. Casting is app-wide state, so the decision belongs
    /// here rather than in each button: once a device is chosen, every Play in
    /// the app follows it until that choice is undone.
    func play(_ request: PlaybackRequest) -> CastPlayOutcome {
        guard let targetId else { return .local }
        guard !lost else { return .unreachable }

        // Switching the source of an episode already on that screen starts it
        // where the screen is, not where the account's progress says; anything
        // else starts at the resume point.
        let showing = liveTarget?.state.filter { $0.isShowing(request) }
        let sent = send(.play(CastPlayRequest(
            streamUrl: request.directUrl,
            provider: request.providerKey,
            itemUrl: request.itemUrl,
            title: request.title,
            subtitle: [request.seasonLabel, request.sourceLabel]
                .compactMap { $0 }
                .joined(separator: " · "),
            sourceLabel: request.sourceLabel,
            posterUrl: request.posterUrl,
            episodeLabel: request.episodeLabel,
            episodeUrl: request.seasonUrl,
            nextEpisodeLabel: request.nextEpisodeLabel,
            prevEpisodeLabel: request.prevEpisodeLabel,
            // The receiver resumes where this account left off, so handing a
            // title to the television lands where it would have on the phone.
            positionMs: showing.map { $0.positionMs } ?? (request.resumeAtSeconds * 1000)
        )), to: targetId)
        return sent ? .sent : .unreachable
    }

    func pause() { if let targetId { send(.pause, to: targetId) } }
    func resume() { if let targetId { send(.resume, to: targetId) } }
    func fullscreen() { if let targetId { send(.fullscreen, to: targetId) } }
    func next() { if let targetId { send(.next, to: targetId) } }
    func previous() { if let targetId { send(.previous, to: targetId) } }
    func seek(toMs positionMs: Int) {
        if let targetId { send(.seek(positionMs: max(positionMs, 0)), to: targetId) }
    }

    func clearNotice() {
        notice = nil
    }

    /// Every command goes through here.
    ///
    /// False — and a notice — when there is nothing to send on, so the caller
    /// can refuse a Play out loud instead of dropping it.
    @discardableResult
    private func send(_ command: CastCommand, to sessionId: String) -> Bool {
        guard linkUp, let realtime else {
            notice = unreachableNotice
            return false
        }
        let previous = queued
        queued = Task { @MainActor in
            _ = await previous?.value
            let sent = await realtime.sendCommand(to: sessionId, command: command)
            // The link can die between one line and the next; the socket is
            // the authority on whether the frame left.
            if !sent { self.notice = self.unreachableNotice }
        }
        return true
    }

    private var unreachableNotice: String {
        "\(target?.deviceName ?? "The device") is not reachable right now."
    }
}
