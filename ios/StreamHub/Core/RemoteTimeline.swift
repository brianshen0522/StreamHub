import Foundation

/// The remote's picture of where the television is, between its reports.
///
/// A line-for-line port of `RemoteTimeline` in android/mobile — the two
/// remotes drive the same televisions and must not disagree about where a
/// seek is — and pure, so the rules depend on no screen:
///
/// - **Interpolation.** A receiver reports about once a second; between
///   reports the position advances on the phone's clock, and only while the
///   television is playing (not paused, not buffering, not gone).
/// - **The seek hold.** After a seek the bar shows the target, not the last
///   report, until a report lands near it or `hold` passes. Repeated ±10 s
///   taps build on the held target, so three quick taps move thirty seconds
///   rather than ten three times over.
///
/// Positions are seconds.
struct RemoteTimeline: Equatable {
    /// Where the television said it was.
    var reported: Double = 0
    /// When `reported` was true.
    var anchoredAt = Date()
    /// Whether the phone's clock is carrying the position forward.
    var playing = false
    var duration: Double = 0
    /// The position a seek asked for, held on the bar until it is confirmed.
    var pendingSeek: Double? = nil
    var pendingSince = Date()

    /// How long a seek target is held without confirmation.
    static let hold: TimeInterval = 4
    /// How far the bar runs ahead of the last report before it is held.
    static let stall: TimeInterval = 4
    /// A report within this of the target counts as the seek arriving.
    static let confirmSlack: TimeInterval = 2
    /// Backwards corrections smaller than this, mid-playback, are ignored.
    static let jitter: TimeInterval = 1
    /// What the skip buttons move by.
    static let skip: Double = 10

    /// Where the television is now, by interpolation from the last report.
    func position(at now: Date) -> Double {
        // A playing device reports about once a second. Silence longer than
        // `stall` means the reports stopped — it lost power, or the link is
        // half-open — and a bar that kept counting showed a television
        // playing for up to a minute after it had gone dark.
        let elapsed = max(0, now.timeIntervalSince(anchoredAt))
        let advanced = playing ? reported + min(elapsed, Self.stall) : reported
        return clamp(advanced)
    }

    /// What the bar shows: the held seek target while there is one, else
    /// `position(at:)`.
    func shown(at now: Date) -> Double {
        guard let pending = pendingSeek,
              now.timeIntervalSince(pendingSince) < Self.hold else {
            return position(at: now)
        }
        // A held target advances too when the television is playing, or a
        // seek made while playing would sit frozen for up to four seconds.
        let elapsed = max(0, now.timeIntervalSince(pendingSince))
        return clamp(playing ? pending + elapsed : pending)
    }

    /// Folds a report in.
    ///
    /// `isPlaying` is the caller's verdict — reported intent, not buffering,
    /// receiver reachable, no optimistic pause in flight — not simply the
    /// report's own `paused`.
    mutating func report(position: Double, duration: Double, playing isPlaying: Bool, at now: Date) {
        self.duration = duration

        if let pending = pendingSeek {
            let elapsed = max(0, now.timeIntervalSince(pendingSince))
            let reached = (pending - Self.confirmSlack)...(pending + Self.confirmSlack + elapsed)
            if reached.contains(position) || elapsed >= Self.hold {
                pendingSeek = nil
            }
        }

        // The same report again — the receiver list is re-sent whenever any
        // device on the account changes — must not re-anchor: treating an old
        // position as fresh drags the bar backwards by however long ago it was
        // true.
        if position == reported && isPlaying == playing { return }

        // A report a little behind where the bar already is, while playing
        // throughout, is network latency rather than news. Rewinding for it
        // made the bar twitch back a few hundred milliseconds every second.
        let local = self.position(at: now)
        if isPlaying && playing && position < local && local - position < Self.jitter { return }

        reported = position
        anchoredAt = now
        playing = isPlaying
    }

    /// Freezes or restarts the clock without a report: an optimistic pause or
    /// resume, buffering, a receiver that went away.
    ///
    /// This is what keeps the position right after a long pause. The clock is
    /// anchored when a report arrives, so without this a resume ten minutes
    /// later would count those ten minutes on top of where it stopped.
    mutating func setPlaying(_ isPlaying: Bool, at now: Date) {
        guard isPlaying != playing else { return }
        reported = position(at: now)
        anchoredAt = now
        playing = isPlaying
    }

    /// Holds `target` on the bar until the television confirms it.
    mutating func seek(to target: Double, at now: Date) {
        pendingSeek = clampSeek(target)
        pendingSince = now
    }

    /// Relative to what is on screen, so a second tap before the first is
    /// confirmed adds to it rather than repeating it.
    mutating func seek(by delta: Double, at now: Date) {
        seek(to: shown(at: now) + delta, at: now)
    }

    /// The absolute position a seek ends up asking for.
    func clampSeek(_ target: Double) -> Double {
        // Never past the end: the television clamps to a second short of it,
        // and a target beyond that would never be "confirmed".
        let ceiling = duration > 0 ? max(0, duration - 1) : Double.greatestFiniteMagnitude
        return min(max(target, 0), ceiling)
    }

    private func clamp(_ seconds: Double) -> Double {
        if duration > 0 { return min(max(seconds, 0), duration) }
        return max(seconds, 0)
    }
}
