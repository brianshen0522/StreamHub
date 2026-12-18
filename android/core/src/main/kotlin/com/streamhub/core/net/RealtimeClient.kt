package com.streamhub.core.net

import com.streamhub.core.model.CastCommand
import com.streamhub.core.model.CastPlaybackState
import com.streamhub.core.model.CastReceiver
import com.streamhub.core.model.Session
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.channelFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * Live library updates from `/api/realtime`.
 *
 * Collecting [events] opens the socket; cancelling the collection closes it. The
 * flow survives disconnects on its own, so a caller never has to reconnect.
 *
 * [renew] is [StreamHubApi.renewSession]: it returns null only when the session
 * is over, and throws when the renewal merely failed (the session is kept).
 */
class RealtimeClient(
    baseUrl: String,
    private val store: SessionStore,
    private val renew: suspend (staleAccessToken: String?) -> Session?,
    // Pinged, or a half-open socket — Wi-Fi that dropped without a FIN, a
    // sleeping router — stays "connected" forever: the remote keeps counting,
    // sends succeed, and nothing arrives.
    private val client: OkHttpClient = OkHttpClient.Builder().pingInterval(15, java.util.concurrent.TimeUnit.SECONDS).build(),
    private val json: Json = Json { ignoreUnknownKeys = true },
    private val reconnectBaseMs: Long = 1_000,
    private val reconnectMaxMs: Long = 30_000,
) {

    private val endpoint: String = baseUrl.trimEnd('/').toHttpUrl().newBuilder()
        .addPathSegment("api")
        .addPathSegment("realtime")
        .build()
        .toString()

    private val _connected = MutableStateFlow(false)

    /**
     * Whether a socket is currently authenticated and carrying events. Useful in
     * a status view: live sync being down is a different problem from the server
     * being unreachable, and they should not look the same.
     */
    val connected: StateFlow<Boolean> = _connected.asStateFlow()

    private val _sessionId = MutableStateFlow<String?>(null)
    private val _deviceName = MutableStateFlow<String?>(null)

    /**
     * This connection's own session id, as the server sees it.
     *
     * The receiver list includes every announced device on the account — this
     * one among them once it announces. Without knowing its own id a device
     * would offer itself as a target to cast to.
     */
    val sessionId: StateFlow<String?> = _sessionId.asStateFlow()

    /**
     * What the receiver lists call this device, from the handshake. A remote
     * needs it to tell "also controlled by someone else" from its own hand.
     */
    val deviceName: StateFlow<String?> = _deviceName.asStateFlow()

    /**
     * The socket currently carrying events, for the frames a client sends after
     * the handshake. Volatile because commands are sent from whichever thread
     * the UI is on, while this is assigned by the socket's own callback thread.
     *
     * Set on the server's `ready`, not when the socket opens. The server reads
     * the first frame after the upgrade as the auth frame, so a playback or
     * command frame sent in between — a television reconnecting mid-episode
     * publishes every second, a phone taps pause — was taken for a malformed
     * auth and closed 4003, which this client treats as a refused token and
     * stops reconnecting until the session changes.
     */
    @Volatile
    private var live: WebSocket? = null

    /**
     * Tells the account's other devices what this one is playing, or that it is
     * idle. Sending this at all is what makes a device appear as a cast target,
     * so a television calls it once on startup with a null state.
     *
     * Returns false when there is no socket that has answered `ready` — the
     * caller decides whether that is worth surfacing.
     */
    fun publishPlayback(state: CastPlaybackState?): Boolean {
        val socket = live ?: return false
        return socket.send(json.encodeToString(PlaybackFrame(type = "playback", state = state)))
    }

    /**
     * Takes this device off the account's cast lists and goes deaf to
     * commands already in flight. Short of closing the socket this is the
     * only way out of the receiver list once a playback frame has been sent.
     */
    fun withdrawReceiver(): Boolean {
        val socket = live ?: return false
        return socket.send("""{"type":"playback","withdraw":true}""")
    }

    /** Sends a command to one of the account's other devices. */
    fun sendCommand(to: String, command: CastCommand): Boolean {
        val socket = live ?: return false
        return socket.send(json.encodeToString(CommandFrame(type = "command", to = to, command = command)))
    }

    fun events(): Flow<RealtimeEvent> = channelFlow {
        var attempts = 0

        while (true) {
            val outcome = runSocket { trySend(it) }
            _connected.value = false

            when {
                // Nothing to authenticate with, or the server rejected the token
                // outright. Reconnecting with what we have cannot help — but the
                // flow must outlive the condition: screens subscribe once for
                // the life of the app, so a completed flow here meant signing in
                // brought up no socket (no cast button, no library sync) until
                // the process was killed. Wait for a *different* session to
                // appear and then connect with it.
                outcome.noSession || outcome.closeCode == CLOSE_UNAUTHORIZED -> {
                    attempts = 0
                    val rejected = outcome.token
                    while (true) {
                        val current = store.load()?.accessToken
                        if (!current.isNullOrEmpty() && current != rejected) break
                        delay(reconnectBaseMs)
                    }
                }

                // The socket is only authenticated at the handshake, so the
                // server drops it the moment the token lapses. Renew *first* —
                // reconnecting with the same dead token just loops.
                //
                // A renewal that *failed* (no network, 429, 5xx) is not the end
                // of the session — [renew] throws then and the tokens are kept
                // — so back off and go round again: the reconnect is closed
                // 4002 once more and the renewal retried. Only a null, the
                // refresh token refused and the session cleared, ends the flow.
                outcome.closeCode == CLOSE_TOKEN_EXPIRED -> {
                    val renewed = try {
                        renew(outcome.token)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failed: Exception) {
                        delay(backoffMs(attempts))
                        attempts += 1
                        continue
                    }
                    attempts = 0
                    if (renewed == null) return@channelFlow
                }

                else -> {
                    // A connection that reached "ready" was healthy, so treat a
                    // later drop as the first failure rather than staying at
                    // whatever backoff got us connected.
                    if (outcome.sawReady) attempts = 0
                    delay(backoffMs(attempts))
                    attempts += 1
                }
            }
        }

        awaitClose { }
    }.buffer(BUFFER)

    private fun backoffMs(attempts: Int): Long {
        val scaled = reconnectBaseMs shl attempts.coerceAtMost(16)
        return scaled.coerceIn(reconnectBaseMs, reconnectMaxMs)
    }

    /** Runs one connection and suspends until it closes. */
    private suspend fun runSocket(onEvent: (RealtimeEvent) -> Unit): Outcome {
        val token = store.load()?.accessToken?.takeIf { it.isNotEmpty() }
            ?: return Outcome(closeCode = null, sawReady = false, token = null, noSession = true)

        val closed = CompletableDeferred<Int?>()
        var sawReady = false

        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                // Auth travels in the first frame rather than the query string,
                // so access tokens stay out of proxy logs. The server allows
                // five seconds for it.
                webSocket.send(json.encodeToString(AuthFrame(type = "auth", token = token)))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val frame = runCatching { json.decodeFromString<JsonObject>(text) }.getOrNull() ?: return
                val type = frame["type"]?.jsonPrimitive?.contentOrNull ?: return
                if (type == READY) {
                    sawReady = true
                    live = webSocket
                    _connected.value = true
                    _sessionId.value = frame["sessionId"]?.jsonPrimitive?.contentOrNull
                    _deviceName.value = frame["deviceName"]?.jsonPrimitive?.contentOrNull
                    // The handshake carries the receivers already connected, so
                    // a phone that opens second still sees the television
                    // without waiting for it to report again.
                    receiversOf(frame)?.let { onEvent(RealtimeEvent.Receivers(it)) }
                    return
                }
                onEvent(toEvent(type, frame))
            }

            /** The server's code arrives here; onClosed would lose it. */
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                closed.complete(code)
                webSocket.close(NORMAL_CLOSURE, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                closed.complete(code)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                closed.complete(null)
            }
        }

        val socket = client.newWebSocket(Request.Builder().url(endpoint).build(), listener)
        return try {
            Outcome(closeCode = closed.await(), sawReady = sawReady, token = token, noSession = false)
        } finally {
            socket.cancel()
            live = null
            _sessionId.value = null
            _deviceName.value = null
        }
    }

    private fun receiversOf(frame: JsonObject): List<CastReceiver>? {
        val array = frame["receivers"] ?: return null
        return runCatching { json.decodeFromJsonElement<List<CastReceiver>>(array) }.getOrNull()
    }

    private fun toEvent(type: String, frame: JsonObject): RealtimeEvent {
        val action = frame["action"]?.jsonPrimitive?.contentOrNull.orEmpty()
        return when (type) {
            "tv-update" -> RealtimeEvent.TvUpdate
            "favorites" -> RealtimeEvent.Favorites(action, frame["id"]?.jsonPrimitive?.contentOrNull)
            "progress" -> RealtimeEvent.Progress(
                action = action,
                historyChanged = frame["history"]?.jsonPrimitive?.booleanOrNull ?: false,
            )
            "receivers" -> RealtimeEvent.Receivers(receiversOf(frame).orEmpty())
            "command" -> {
                // An action this build does not implement decodes to nothing;
                // an older client should ignore it, not drop the connection.
                val command = frame["command"]
                    ?.let { runCatching { json.decodeFromJsonElement<CastCommand>(it) }.getOrNull() }
                if (command == null) RealtimeEvent.Unknown(type)
                else RealtimeEvent.Command(
                    from = frame["from"]?.jsonPrimitive?.contentOrNull,
                    fromName = frame["fromName"]?.jsonPrimitive?.contentOrNull,
                    command = command,
                )
            }
            else -> RealtimeEvent.Unknown(type)
        }
    }

    private class Outcome(
        val closeCode: Int?,
        val sawReady: Boolean,
        val token: String?,
        val noSession: Boolean,
    )

    /**
     * `type` deliberately has no default value. kotlinx.serialization omits
     * properties that equal their default, so a default here would send
     * `{"token":"…"}` with no type, and the server closes such a frame as
     * unauthorized — the socket would never connect at all.
     */
    @Serializable
    private data class AuthFrame(val type: String, val token: String)

    /**
     * No defaults here either, and for the same reason: a `state` that defaulted
     * to null would be omitted from the frame entirely.
     */
    @Serializable
    private data class PlaybackFrame(val type: String, val state: CastPlaybackState?)

    @Serializable
    private data class CommandFrame(val type: String, val to: String, val command: CastCommand)

    private companion object {
        const val READY = "ready"
        const val NORMAL_CLOSURE = 1000
        const val BUFFER = 64

        /** The server closes with this once the token behind the handshake lapses. */
        const val CLOSE_TOKEN_EXPIRED = 4002
        const val CLOSE_UNAUTHORIZED = 4003
    }
}
