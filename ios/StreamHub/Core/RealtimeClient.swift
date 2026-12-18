import Foundation

/// What the server pushes down `/api/realtime`.
enum RealtimeEvent: Sendable {
    case favorites(action: String)
    case progress(action: String, historyChanged: Bool)
    case receivers([CastReceiver])
    case command(from: String?, fromName: String?, command: CastCommand)
    /// Whether this phone's own socket is carrying events: true once the
    /// server has answered `ready`, false the moment that socket closes.
    ///
    /// Not something the server sends — it is the one thing on this stream
    /// only this client can know. A remote needs it: with its own link down,
    /// the receiver list it holds is a list of devices that may well be gone.
    case linkUp(Bool)
    case unknown(String)
}

/// The live connection: library sync in, remote-control commands both ways.
///
/// Reconnects on its own with exponential backoff, and knows the close codes
/// that mean something specific:
///
/// - 4002 is an expired access token, which has to be renewed *before*
///   reconnecting or the client loops against the server with a token it
///   already knows is dead.
/// - 4003 is "unauthorized", and it is not only a revoked session. A token
///   that lapsed while the app was suspended fails verification, and the
///   server reports that with the same code. Treating it as final ended the
///   reconnect loop for good, and because a second client was never built, a
///   phone reopened past its token's lifetime came back with no socket at all
///   — no cast button, no library sync — until it was killed. So the session
///   is renewed once and the connection retried; only a refresh token the
///   server refuses ends the loop.
actor RealtimeClient {

    private let endpoint: URL
    private let store: SessionStore
    private let renew: @Sendable (String?) async -> Renewal

    /// The socket currently open, if any. It is not necessarily authenticated:
    /// `connected` says whether it has answered `ready`.
    private var task: URLSessionWebSocketTask?

    /// The one reconnect loop. `start()` does nothing while it exists, so a
    /// second call cannot open a second socket beside it.
    private var loop: Task<Void, Never>?
    /// Bumped by `stop()`, so a loop that is still winding down can neither
    /// hand back the handle of the loop that replaced it nor speak for its
    /// socket.
    private var epoch = 0

    /// True once the server has answered `ready`, until the socket closes.
    /// Nothing is sent while it is false.
    private(set) var connected = false

    private(set) var sessionId: String?
    /// What the receiver lists call this device, from the handshake — a
    /// remote needs it to tell another controller's hand from its own.
    private(set) var deviceName: String?

    private let events: AsyncStream<RealtimeEvent>
    private let continuation: AsyncStream<RealtimeEvent>.Continuation

    private static let closeTokenExpired = 4002
    private static let closeUnauthorized = 4003

    /// How close to its expiry an access token may be and still be worth
    /// opening a socket with. Inside this the session is renewed first.
    private static let expiryLeeway: TimeInterval = 60

    init(baseURL: URL, store: SessionStore, renew: @escaping @Sendable (String?) async -> Renewal) {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.scheme = (components.scheme == "https") ? "wss" : "ws"
        components.path = "/api/realtime"
        self.endpoint = components.url!
        self.store = store
        self.renew = renew

        var continuation: AsyncStream<RealtimeEvent>.Continuation!
        self.events = AsyncStream(bufferingPolicy: .bufferingNewest(64)) { continuation = $0 }
        self.continuation = continuation
    }

    nonisolated func stream() -> AsyncStream<RealtimeEvent> { events }

    // MARK: - Connection

    /// Starts the reconnect loop unless it is already running. Called as often
    /// as liked; the loop outlives every network condition but a refused
    /// refresh token, so one client serves for the life of the app.
    func start() {
        guard loop == nil else { return }
        epoch &+= 1
        let mine = epoch
        loop = Task { await runForever(epoch: mine) }
    }

    /// Closes the socket and stops reconnecting.
    func stop() {
        epoch &+= 1
        loop?.cancel()
        loop = nil
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        connected = false
        sessionId = nil
        deviceName = nil
    }

    private func runForever(epoch mine: Int) async {
        defer {
            // Only the loop that is still current hands the handle back.
            if mine == epoch {
                loop = nil
                connected = false
                sessionId = nil
                deviceName = nil
            }
        }

        var attempt = 0
        /// How many sockets in a row the server has refused with 4003.
        var refusals = 0
        /// Whether a fresh token has been fetched since those refusals began.
        /// "Renew once, then retry" — renewing on every refusal would rotate
        /// the refresh token in a tight loop against a server that keeps
        /// saying no.
        var renewedForRefusal = false

        while !Task.isCancelled {
            guard let token = await connectionToken() else { return }
            guard !Task.isCancelled else { return }

            let outcome = await runOnce(token: token)
            // Stopped while that socket was open, and perhaps replaced since.
            if mine != epoch { return }

            if outcome.sawReady {
                // A connection that reached `ready` was healthy, so a later
                // drop is the first failure, not the next in a backoff.
                attempt = 0
                refusals = 0
                renewedForRefusal = false
                // Only a socket that was up can go down. An attempt that never
                // got its `ready` is not news to anybody.
                continuation.yield(.linkUp(false))
            }

            if outcome.close == .tokenExpired {
                // Renew first. Reconnecting with the same dead token just loops.
                //
                // A renewal that could not complete is not the end of the
                // session — the tokens are kept — so the ordinary backoff
                // below applies and the next round tries again.
                switch await renew(outcome.token) {
                case .renewed:
                    attempt = 0
                    continue
                case .refused:
                    return
                case .unavailable:
                    break
                }
            } else if outcome.close == .unauthorized {
                refusals += 1
                if !renewedForRefusal {
                    switch await renew(outcome.token) {
                    case .renewed:
                        renewedForRefusal = true
                        attempt = 0
                        continue
                    case .refused:
                        // The refresh token was refused as well: the session
                        // really is over, and the app has been told.
                        return
                    case .unavailable:
                        break
                    }
                }
                // Still refused with a token that was just renewed, or with no
                // way to renew right now. Back off and try again rather than
                // hammering; the session is not known to be dead.
            }

            let delay = min(pow(2.0, Double(attempt)), 30)
            attempt += 1
            try? await Task.sleep(for: .seconds(delay))
        }
    }

    /// The access token to open the next socket with, or nil when there is no
    /// session left to connect with.
    ///
    /// The token is checked before it is used. The server authenticates a
    /// socket once, at the handshake, and holds it no longer than the token;
    /// so a token that is already past its `exp` is refused outright, and one
    /// with seconds left buys a socket that is closed again just as quickly.
    /// Either way the socket has to be reopened — renewing here means it is
    /// reopened once, with a token that lasts, instead of twice.
    private func connectionToken() async -> String? {
        guard let current = store.load()?.accessToken, !current.isEmpty else { return nil }
        guard let expiry = Self.expiry(of: current),
              Date().addingTimeInterval(Self.expiryLeeway) >= expiry else {
            return current
        }
        switch await renew(current) {
        case .renewed(let session):
            return session.accessToken
        case .refused:
            return nil
        case .unavailable:
            // Nothing better is to be had this second. Hand over what there
            // is: the connect that follows either works or is refused, and
            // the refusal path renews.
            return current
        }
    }

    /// When an access token lapses, from its own `exp` claim.
    ///
    /// Reading the claim needs no verification — the token is three
    /// base64url parts separated by dots — and none is implied: this only
    /// decides *when* to renew. The server still decides what counts.
    static func expiry(of token: String) -> Date? {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var base64 = parts[1]
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while base64.count % 4 != 0 { base64.append("=") }
        guard let data = Data(base64Encoded: base64),
              let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let seconds = claims["exp"] as? NSNumber else { return nil }
        return Date(timeIntervalSince1970: seconds.doubleValue)
    }

    private enum Close {
        case tokenExpired
        case unauthorized
    }

    private struct Outcome {
        var sawReady = false
        var close: Close? = nil
        var token: String?
    }

    private func runOnce(token: String) async -> Outcome {
        var outcome = Outcome(token: token)

        var request = URLRequest(url: endpoint)
        request.setValue(ApiConfig.clientKind, forHTTPHeaderField: ApiConfig.clientHeader)
        request.setValue(ApiConfig.userAgent, forHTTPHeaderField: "User-Agent")

        let socket = URLSession.shared.webSocketTask(with: request)
        task = socket
        socket.resume()

        // Auth travels in the first frame rather than the query string, so
        // access tokens stay out of URLs and proxy access logs. The server
        // allows five seconds for it. This is the one frame written before
        // `ready`; everything else waits for it.
        write(["type": "auth", "token": token], on: socket)

        while true {
            do {
                let message = try await socket.receive()
                guard case .string(let text) = message,
                      let data = text.data(using: .utf8),
                      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let type = object["type"] as? String else { continue }

                if type == "ready" {
                    outcome.sawReady = true
                    connected = true
                    sessionId = object["sessionId"] as? String
                    deviceName = object["deviceName"] as? String
                    continuation.yield(.linkUp(true))
                    // The handshake carries the receivers already connected, so
                    // a client that opens second still sees the television
                    // without waiting for it to report again.
                    continuation.yield(.receivers(receivers(from: object)))
                    continue
                }
                if let event = decode(type: type, object: object) {
                    continuation.yield(event)
                }
            } catch {
                // The server's reason arrives in the close code. A socket that
                // merely dropped — no network, a train tunnel, a cancelled
                // task — carries none of them and is simply retried.
                outcome.close = Self.close(code: socket.closeCode.rawValue)
                if task === socket {
                    task = nil
                    connected = false
                    sessionId = nil
                    deviceName = nil
                }
                return outcome
            }
        }
    }

    private static func close(code: Int) -> Close? {
        switch code {
        case closeTokenExpired: return .tokenExpired
        case closeUnauthorized: return .unauthorized
        default: return nil
        }
    }

    // MARK: - Sending

    /// Tells the account's other devices what this one is playing, or that it is
    /// idle. Sending this at all is what makes a device appear as a cast target.
    ///
    /// Returns false when there is no socket that has answered `ready`.
    @discardableResult
    func publishPlayback(_ state: CastPlaybackState?) -> Bool {
        var frame: [String: Any] = ["type": "playback"]
        // The key must be present even when null. A frame that simply omits it
        // still registers the receiver, but the same omission on a real state
        // would silently drop the position.
        if let state, let data = try? JSONEncoder().encode(state),
           let object = try? JSONSerialization.jsonObject(with: data) {
            frame["state"] = object
        } else {
            frame["state"] = NSNull()
        }
        return send(frame)
    }

    /// Hands a command to the socket. False when there is nothing open to send
    /// on — which the caller shows, rather than leaving a control that
    /// silently does nothing.
    @discardableResult
    func sendCommand(to sessionId: String, command: CastCommand) -> Bool {
        send(["type": "command", "to": sessionId, "command": encode(command)])
    }

    private func encode(_ command: CastCommand) -> [String: Any] {
        switch command {
        case .pause: return ["action": "pause"]
        case .resume: return ["action": "resume"]
        case .stop: return ["action": "stop"]
        case .next: return ["action": "next"]
        case .previous: return ["action": "previous"]
        case .fullscreen: return ["action": "fullscreen"]
        case .seek(let positionMs): return ["action": "seek", "positionMs": positionMs]
        case .play(let request):
            guard let data = try? JSONEncoder().encode(request),
                  let object = try? JSONSerialization.jsonObject(with: data) else {
                return ["action": "play"]
            }
            return ["action": "play", "playback": object]
        }
    }

    @discardableResult
    private func send(_ frame: [String: Any]) -> Bool {
        // Not before `ready`, and not after the socket has gone. The server
        // reads the first frame after the upgrade as the handshake; a command
        // that slipped in behind `auth` used to get the socket closed as
        // unauthorized. It is dropped instead now, but a dropped command is
        // still a button that did nothing, so the caller is told.
        guard connected, let task else { return false }
        write(frame, on: task)
        return true
    }

    private func write(_ frame: [String: Any], on socket: URLSessionWebSocketTask) {
        guard let data = try? JSONSerialization.data(withJSONObject: frame),
              let text = String(data: data, encoding: .utf8) else { return }
        socket.send(.string(text)) { _ in }
    }

    // MARK: - Decoding

    /// The receivers in a `ready` or `receivers` frame.
    ///
    /// Decoded one at a time. The list used to be decoded whole, so a single
    /// entry this build could not read — a field a newer server sends
    /// differently — failed the entire array and left every television off
    /// the picker. One unreadable row is now skipped and the rest stand.
    private func receivers(from object: [String: Any]) -> [CastReceiver] {
        guard let raw = object["receivers"] as? [Any] else { return [] }
        let decoder = JSONDecoder()
        return raw.compactMap { element in
            guard let data = try? JSONSerialization.data(withJSONObject: element),
                  let receiver = try? decoder.decode(CastReceiver.self, from: data) else {
                return nil
            }
            return receiver
        }
    }

    private func decode(type: String, object: [String: Any]) -> RealtimeEvent? {
        switch type {
        case "favorites":
            return .favorites(action: object["action"] as? String ?? "")
        case "progress":
            return .progress(
                action: object["action"] as? String ?? "",
                historyChanged: object["history"] as? Bool ?? false
            )
        case "receivers":
            return .receivers(receivers(from: object))
        case "command":
            guard let raw = object["command"] as? [String: Any],
                  let command = decodeCommand(raw) else { return .unknown(type) }
            return .command(
                from: object["from"] as? String,
                fromName: object["fromName"] as? String,
                command: command
            )
        default:
            return .unknown(type)
        }
    }

    private func decodeCommand(_ raw: [String: Any]) -> CastCommand? {
        switch raw["action"] as? String {
        case "pause": return .pause
        case "resume": return .resume
        case "stop": return .stop
        case "next": return .next
        case "previous": return .previous
        case "seek":
            guard let position = raw["positionMs"] as? Int else { return nil }
            return .seek(positionMs: position)
        case "play":
            guard let playback = raw["playback"],
                  let data = try? JSONSerialization.data(withJSONObject: playback),
                  let request = try? JSONDecoder().decode(CastPlayRequest.self, from: data) else { return nil }
            return .play(request)
        default:
            // An action this build does not know is ignored, not an error: a
            // newer server must not be able to drop an older client's socket.
            return nil
        }
    }
}
