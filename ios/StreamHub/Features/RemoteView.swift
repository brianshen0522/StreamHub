import SwiftUI

/// The phone as a remote.
///
/// Everything here is a picture of state the television owns, which is what
/// makes the two hard parts hard — both of them in `RemoteTimeline`, where
/// they are pure:
///
/// - The reported position arrives about once a second, so the bar is advanced
///   locally between reports, and only while the television is playing.
/// - A scrub — or a skip, which is a seek too — keeps showing where it was
///   left until the television confirms it got there, or the bar snaps back to
///   a stale position for a second and reads as a failed seek.
struct RemoteView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var cast: CastController
    @Environment(\.dismiss) private var dismiss

    @State private var timeline = RemoteTimeline()
    /// Where the thumb is while it is down. The bar follows it instead of the
    /// clock until it is lifted.
    @State private var scrubbing: Double?

    /// What the play button just asked for, shown until the television
    /// confirms it. State reports lag the command by up to a second, and a
    /// glyph that flips only on the report reads as a dead button.
    @State private var assumedPaused: Bool?

    /// Everything one frame of the picture needs, read once per update.
    ///
    /// The clock below redraws thirty times a second, so the values are
    /// gathered here rather than read from the controller inside it.
    private struct Frame {
        let target: CastReceiver
        let state: CastPlaybackState?
        let lost: Bool
        let failed: Bool
        let buffering: Bool
        /// What the play button shows: the last press until the television
        /// confirms it, otherwise what it reported. A receiver that gave up
        /// reads as paused — play there is the retry.
        let paused: Bool
        /// There is something to control: a reachable device with a state.
        let controllable: Bool
        /// Without a duration every position maps to zero: a stray touch
        /// would restart the episode.
        let canSeek: Bool
        let otherController: String?
        let notice: String?
        let poster: URL?
        let scrubbing: Double?
        let timeline: RemoteTimeline
    }

    var body: some View {
        sized(
            NavigationStack {
                if let target = cast.target {
                    let snapshot = frame(target)
                    // The clock only runs while something on screen moves with
                    // it — not while paused, not while buffering. A paused
                    // schedule also costs nothing to leave open.
                    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !running)) { context in
                        content(snapshot, at: running ? context.date : Date())
                    }
                    .navigationTitle(target.deviceName)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { dismiss() }
                        }
                    }
                } else {
                    EmptyNotice(
                        title: "Not Connected",
                        systemImage: "airplayvideo",
                        message: "Pick a device to control it from here."
                    )
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { dismiss() }
                        }
                    }
                }
            }
            .presentationDragIndicator(.visible)
        )
        .background(Color.streamHubBackground)
        // A report: fold it in. Keyed on the whole state rather than on the
        // position alone, because a change of intent — a pause from the
        // television's own remote, buffering starting — moves the clock's
        // meaning without moving the number.
        .onAppear { report(cast.target?.state) }
        .onChange(of: cast.target?.state) { state in report(state) }
        // An optimistic pause or resume, buffering, or the device going away
        // stops or restarts the clock at once rather than at the next report.
        // This is what keeps the position right after a long pause: the clock
        // is anchored when a report arrives, so without it a resume ten
        // minutes later counted those ten minutes on top of where it stopped.
        .onChange(of: running) { isRunning in
            timeline.setPlaying(isRunning, at: Date())
        }
        .onChange(of: cast.target?.sessionId) { _ in
            // Another device: nothing the timeline knows about the old one is
            // true of this one.
            timeline = RemoteTimeline()
            scrubbing = nil
            assumedPaused = nil
            report(cast.target?.state)
        }
        // The assumption clears when the television confirms it; the task
        // below expires it if it never does, so an ignored command cannot pin
        // a wrong glyph.
        .onChange(of: cast.target?.state?.paused) { paused in
            if let assumed = assumedPaused, paused == assumed { assumedPaused = nil }
        }
        .task(id: timeline.pendingSeek) {
            // A seek the receiver ignored must not hold a wrong position on
            // screen forever — the same four-second give-up the other remotes
            // have. The four seconds run from the seek, not from the latest
            // report: restarting them on each report held a seek the receiver
            // ignored for as long as it kept reporting.
            guard timeline.pendingSeek != nil else { return }
            try? await Task.sleep(for: .seconds(RemoteTimeline.hold))
            timeline.pendingSeek = nil
        }
        .task(id: assumedPaused) {
            guard assumedPaused != nil else { return }
            try? await Task.sleep(for: .seconds(2.5))
            assumedPaused = nil
        }
        .task(id: cast.notice) {
            guard cast.notice != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            cast.clearNotice()
        }
    }

    // MARK: - What the picture shows

    /// Whether the bar should run: reported intent, not buffering, receiver
    /// reachable, and no optimistic pause in flight.
    private var running: Bool {
        runs(cast.target?.state)
    }

    /// Anchors the clock on what the device last said.
    private func report(_ state: CastPlaybackState?) {
        guard let state else { return }
        timeline.report(
            position: Double(state.positionMs) / 1000,
            duration: Double(state.durationMs) / 1000,
            playing: runs(state),
            at: Date()
        )
    }

    private func runs(_ state: CastPlaybackState?) -> Bool {
        guard let state, !cast.lost else { return false }
        if let assumedPaused {
            return !assumedPaused && state.buffering == false && state.error != true
        }
        return state.isRunning
    }

    private func frame(_ target: CastReceiver) -> Frame {
        let state = target.state
        let lost = cast.lost
        let failed = state?.error == true
        return Frame(
            target: target,
            state: state,
            lost: lost,
            failed: failed,
            buffering: state?.buffering == true,
            paused: assumedPaused ?? (failed || (state?.paused ?? true)),
            controllable: state != nil && !lost,
            canSeek: state != nil && !lost && timeline.duration > 0,
            otherController: state?.otherController(ownSessionId: cast.ownSessionId, ownName: cast.ownDeviceName),
            notice: cast.notice,
            poster: model.posterURL(state?.posterUrl),
            scrubbing: scrubbing,
            timeline: timeline
        )
    }

    @ViewBuilder
    private func content(_ frame: Frame, at now: Date) -> some View {
        let upper = max(frame.timeline.duration, 1)
        let shown = min(max(frame.scrubbing ?? frame.timeline.shown(at: now), 0), upper)
        let detail = [
            frame.state?.episodeLabel.flatMap { $0.isEmpty ? nil : "Episode \($0)" },
            frame.state?.subtitle,
        ]
        .compactMap { $0 }
        .joined(separator: " · ")

        // Side by side where there is the width for it — an iPad or the Mac —
        // and one column on a telephone. The row is given a minimum so the
        // choice is made on the room there actually is.
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 40) {
                artwork(frame)
                    .frame(maxWidth: 250)
                controls(frame, shown: shown, detail: detail)
                    .frame(maxWidth: 440)
            }
            .frame(minWidth: 520)
            VStack(spacing: 20) {
                artwork(frame)
                    .frame(maxHeight: 300)
                controls(frame, shown: shown, detail: detail)
            }
        }
        .padding(.horizontal, 28)
        .padding(.vertical, 20)
    }

    private func controls(_ frame: Frame, shown: Double, detail: String) -> some View {
        VStack(spacing: 22) {
            caption(frame, detail: detail)
            seekBar(frame, shown: shown)
            transport(frame)
            actions(frame)
        }
    }

    private func artwork(_ frame: Frame) -> some View {
        RemoteImage(url: frame.poster)
            .aspectRatio(2 / 3, contentMode: .fit)
            .clipShape(.rect(cornerRadius: StreamHubStyle.cardRadius, style: .continuous))
            .shadow(radius: 18, y: 8)
            .opacity(frame.lost ? 0.45 : 1)
    }

    private func caption(_ frame: Frame, detail: String) -> some View {
        VStack(spacing: 6) {
            if let status = status(frame) {
                Text(status)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(frame.lost ? Color.streamHubDanger : Color.secondary)
            }
            Text(frame.state?.title ?? "Nothing Playing")
                .font(.title2.weight(.bold))
                .multilineTextAlignment(.center)
                .lineLimit(2)
            if !detail.isEmpty {
                Text(detail)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            // Another remote's hand, so a jump in the bar reads as a person
            // elsewhere rather than as this phone glitching. Own commands
            // echo back with this phone's name; those stay quiet.
            if let other = frame.otherController, !frame.lost {
                Text("Also controlled from \(other)")
                    .font(.footnote)
                    .foregroundStyle(Color.streamHubHighlight)
                    .lineLimit(1)
            }
            if let notice = frame.notice {
                Text(notice)
                    .font(.footnote)
                    .foregroundStyle(Color.streamHubDanger)
                    .multilineTextAlignment(.center)
            }
        }
    }

    /// One line above the title when the picture alone does not say it.
    private func status(_ frame: Frame) -> String? {
        if frame.lost { return "Disconnected — waiting for it to come back" }
        if frame.state == nil { return "Ready to play" }
        return nil
    }

    private func seekBar(_ frame: Frame, shown: Double) -> some View {
        let duration = frame.timeline.duration
        let upper = max(duration, 1)
        return VStack(spacing: 6) {
            Slider(
                value: Binding(
                    get: { min(max(shown, 0), upper) },
                    set: { scrubbing = $0 }
                ),
                in: 0...upper,
                onEditingChanged: { editing in
                    guard !editing, let position = scrubbing else { return }
                    scrubbing = nil
                    timeline.seek(to: position, at: Date())
                    cast.seek(toMs: Int(position * 1000))
                }
            )
            .disabled(!frame.canSeek)

            HStack {
                Text(timeLabel(shown))
                Spacer()
                if frame.failed, frame.controllable {
                    // Not paused: the device gave up on it. Saying "paused"
                    // over a dead screen made Play look ignored; Play here is
                    // the retry.
                    Text("Could not play — press play to retry")
                        .foregroundStyle(Color.streamHubDanger)
                } else if frame.buffering, frame.controllable {
                    Text("Buffering…")
                }
                Spacer()
                Text(duration > 0 ? timeLabel(duration) : "--:--")
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(.secondary)
        }
    }

    private func transport(_ frame: Frame) -> some View {
        HStack(spacing: 28) {
            // Every control here is an icon, so each carries its own label:
            // an unlabelled icon button is silent under VoiceOver, which
            // makes the remote unusable rather than merely awkward.
            //
            // The season's edges are the television's to know: at the first
            // episode there is no previous, at the last no next, and the
            // buttons say so by dimming rather than by doing nothing.
            Button {
                cast.previous()
            } label: {
                Image(systemName: "backward.end.fill").font(.system(size: 22))
            }
            .disabled(!frame.controllable || frame.state?.hasPrevious != true)
            .accessibilityLabel("Previous Episode")

            // Through the same hold as a scrub, and from what is on screen:
            // a second tap before the first is confirmed adds to it rather
            // than repeating it, so three quick taps move thirty seconds.
            Button {
                skip(frame.timeline, by: -RemoteTimeline.skip)
            } label: {
                Image(systemName: "gobackward.10").font(.system(size: 28))
            }
            .disabled(!frame.canSeek)
            .accessibilityLabel("Back 10 Seconds")

            Button {
                togglePlay(frame)
            } label: {
                Image(systemName: frame.paused ? "play.fill" : "pause.fill")
                    .font(.system(size: 34))
                    .frame(width: 72, height: 72)
                    .background(Color.streamHubAccent, in: .circle)
                    .foregroundStyle(.white)
            }
            .disabled(!frame.controllable)
            .accessibilityLabel(frame.paused ? (frame.failed ? "Retry" : "Resume") : "Pause")
            // The bar behind this sheet carries the same control, so the
            // two need telling apart by something other than their glyph.
            .accessibilityIdentifier("remotePlayPause")

            Button {
                skip(frame.timeline, by: RemoteTimeline.skip)
            } label: {
                Image(systemName: "goforward.10").font(.system(size: 28))
            }
            .disabled(!frame.canSeek)
            .accessibilityLabel("Forward 10 Seconds")

            Button {
                cast.next()
            } label: {
                Image(systemName: "forward.end.fill").font(.system(size: 22))
            }
            .disabled(!frame.controllable || frame.state?.hasNext != true)
            .accessibilityLabel("Next Episode")
        }
        .foregroundStyle(.primary)
    }

    private func actions(_ frame: Frame) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { actionButtons(frame) }
            VStack(spacing: 10) { actionButtons(frame) }
        }
    }

    @ViewBuilder
    private func actionButtons(_ frame: Frame) -> some View {
        // While the device is away there is nothing there to stop, and
        // nothing to carry a stop: the button says what it can still do.
        Button(frame.lost ? "Disconnect" : "Stop", role: .destructive) {
            cast.stopAndDisconnect()
            dismiss()
        }
        .secondaryCapsule(tint: .streamHubDanger)

        // For receivers that have a windowed state at all — a browser.
        // A television ignores it, which costs nothing.
        Button("Fullscreen") {
            cast.fullscreen()
        }
        .secondaryCapsule(tint: .secondary)
        .disabled(!frame.controllable)

        // Neutral, not accented. Red already means the transport and means
        // Stop; a third red control on one screen and none of them is the
        // obvious one.
        Button("Play on \(thisDeviceName)") {
            cast.disconnect()
            dismiss()
        }
        .secondaryCapsule(tint: .secondary)
    }

    // MARK: - What the controls do

    private func togglePlay(_ frame: Frame) {
        let next = !frame.paused
        assumedPaused = next
        if next { cast.resume() } else { cast.pause() }
    }

    /// A skip is a seek to a held target: the bar shows where it is going at
    /// once, and the next tap counts from there.
    private func skip(_ timeline: RemoteTimeline, by delta: Double) {
        var next = timeline
        next.seek(by: delta, at: Date())
        self.timeline = next
        if let target = next.pendingSeek { cast.seek(toMs: Int(target * 1000)) }
    }

    /// The sheet is a window on the Mac, and a window takes its size from its
    /// content; elsewhere the system already knows how big a sheet is.
    private func sized<V: View>(_ view: V) -> some View {
        #if targetEnvironment(macCatalyst)
        return view.frame(minWidth: 560, idealWidth: 640, minHeight: 480, idealHeight: 560)
        #else
        return view
        #endif
    }
}
