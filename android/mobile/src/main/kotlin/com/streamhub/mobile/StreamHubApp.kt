package com.streamhub.mobile

import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DateRange
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import coil3.ImageLoader
import coil3.compose.setSingletonImageLoaderFactory
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import com.streamhub.core.model.Session
import androidx.compose.foundation.layout.Column
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.streamhub.mobile.auth.LoginScreen
import com.streamhub.mobile.cast.CastBar
import com.streamhub.mobile.cast.CastButton
import com.streamhub.mobile.cast.CastController
import com.streamhub.mobile.cast.CastSheet
import com.streamhub.mobile.cast.RemoteScreen
import com.streamhub.mobile.auth.LoginViewModel
import com.streamhub.mobile.continuewatching.ContinueScreen
import com.streamhub.mobile.continuewatching.ContinueViewModel
import com.streamhub.mobile.detail.DetailScreen
import com.streamhub.mobile.detail.DetailViewModel
import com.streamhub.mobile.devices.DevicesSection
import com.streamhub.mobile.devices.DevicesViewModel
import com.streamhub.mobile.devices.PairTvSection
import com.streamhub.mobile.devices.PairTvViewModel
import com.streamhub.mobile.library.FavoritesScreen
import com.streamhub.mobile.library.FavoritesViewModel
import com.streamhub.mobile.library.HistoryScreen
import com.streamhub.mobile.library.HistoryViewModel
import com.streamhub.mobile.status.StatusSection
import com.streamhub.mobile.status.StatusViewModel
import com.streamhub.mobile.player.PlayerScreen
import com.streamhub.mobile.player.PlayerViewModel
import com.streamhub.mobile.profile.ProfileScreen
import com.streamhub.mobile.search.SearchScreen
import com.streamhub.mobile.search.SearchViewModel
import kotlinx.coroutines.launch

private enum class Destination(val route: String, val label: String, val icon: ImageVector) {
    SEARCH("search", "Search", Icons.Default.Search),
    CONTINUE("continue", "Continue", Icons.Default.PlayArrow),
    FAVORITES("favorites", "Saved", Icons.Default.Favorite),
    HISTORY("history", "History", Icons.Default.DateRange),
    PROFILE("profile", "Settings", Icons.Default.Settings),
}

/** The width, in dp, from which the tabs move from the bottom to the side. */
private const val WIDE_LAYOUT_DP = 600

private const val ROUTE_DETAIL = "detail"
private const val ROUTE_PLAYER = "player"
private const val ROUTE_REMOTE = "remote"
private const val ROUTE_DOWNLOADS = "downloads"

@Composable
fun StreamHubApp(container: AppContainer) {
    var session by remember { mutableStateOf(container.sessionStore.load()) }

    // Posters sit behind auth, so the image loader has to use the client that
    // carries the bearer token; a plain fetch answers 401 and the grid is empty.
    setSingletonImageLoaderFactory { context ->
        ImageLoader.Builder(context)
            .components {
                add(OkHttpNetworkFetcherFactory(callFactory = { container.api.authenticatedClient }))
            }
            .build()
    }

    // A session that cannot be renewed has to take the app back to sign-in.
    // Otherwise every screen keeps failing with a server message and a Try again
    // button that can never succeed.
    //
    // Guarded on there being a session: before the first sign-in there is no
    // server address either, and building an API client without one throws.
    LaunchedEffect(container, session != null) {
        if (session == null) return@LaunchedEffect
        container.api.sessionEnded.collect { session = null }
    }

    val current = session
    if (current == null) {
        LoginScreen(
            viewModel = viewModel { LoginViewModel(container) },
            onSignedIn = { session = container.sessionStore.load() },
        )
    } else {
        SignedIn(
            container = container,
            session = current,
            onSignedOut = {
                // The chosen television belongs to the account that chose it.
                // Kept, the next account to sign in saw the last one's set as
                // "disconnected" in its cast bar.
                container.cast.disconnect()
                session = null
            },
        )
    }
}

@Composable
private fun SignedIn(container: AppContainer, session: Session, onSignedOut: () -> Unit) {
    val navController = rememberNavController()
    val backStack by navController.currentBackStackEntryAsState()
    val route = backStack?.destination?.route
    val scope = rememberCoroutineScope()

    val receivers by container.cast.receivers.collectAsStateWithLifecycle()
    val castTarget by container.cast.target.collectAsStateWithLifecycle()
    val castLost by container.cast.lost.collectAsStateWithLifecycle()
    val castPaused by container.cast.paused.collectAsStateWithLifecycle()
    val castStarting by container.cast.starting.collectAsStateWithLifecycle()
    val castNotice by container.cast.notice.collectAsStateWithLifecycle()
    var pickingDevice by remember { mutableStateOf(false) }

    // Supplied to the screens that have somewhere to put it. It renders nothing
    // when there is no device to cast to, so those screens are unchanged on a
    // network with no television on it.
    val castAction: @Composable () -> Unit = {
        CastButton(
            receivers = receivers,
            connected = castTarget != null,
            lost = castLost,
            onClick = { pickingDevice = true },
        )
    }

    // One rail for passing notices up from any screen; starting a download is
    // the first thing that talks through it.
    val snackbar = remember { SnackbarHostState() }

    /**
     * Where Play goes. Casting is app-wide state, so the decision belongs here
     * rather than in each screen: once a television is chosen, every Play in
     * the app follows it until that choice is undone.
     */
    val startPlayback: (PlaybackRequest) -> Unit = { request ->
        when (container.cast.play(request)) {
            CastController.PlayOutcome.SENT -> {
                container.handover.playback = request
                navController.navigate(ROUTE_REMOTE) { launchSingleTop = true }
            }
            CastController.PlayOutcome.UNREACHABLE -> {
                // Not quietly on the phone instead: the person is looking at
                // the television. Say so, and offer the choice.
                val name = container.cast.target.value?.deviceName ?: "The television"
                scope.launch { snackbar.showSnackbar("$name is not connected. Pick where to play.") }
                pickingDevice = true
            }
            CastController.PlayOutcome.LOCAL,
            CastController.PlayOutcome.LOCAL_ONLY -> {
                container.handover.playback = request
                navController.navigate(ROUTE_PLAYER)
            }
        }
    }

    val posterUrl: (String) -> String? = { target ->
        target.takeIf { it.isNotBlank() }?.let { container.api.posterUrl(it) }
    }

    // The detail screen and the player are full-screen; a tab bar under them
    // would be an escape hatch out of a video rather than navigation.
    val showTabs = Destination.entries.any { it.route == route }

    // A tablet, an unfolded phone, a phone on its side: wide enough that a
    // bar across the bottom wastes the height and strands five tabs in the
    // middle of it. There the tabs stand down the side instead. Decided by
    // the width available, never by the kind of device.
    val wide = LocalConfiguration.current.screenWidthDp >= WIDE_LAYOUT_DP

    val goTab: (Destination) -> Unit = { destination ->
        navController.navigate(destination.route) {
            // Tapping a tab returns to it rather than stacking another copy,
            // and keeps each tab's own state.
            popUpTo(navController.graph.findStartDestination().id) { saveState = true }
            launchSingleTop = true
            restoreState = true
        }
    }

    Row(Modifier.fillMaxSize()) {
    if (wide && showTabs) {
        NavigationRail(containerColor = MaterialTheme.colorScheme.surfaceContainer) {
            Spacer(Modifier.weight(1f))
            for (destination in Destination.entries) {
                NavigationRailItem(
                    selected = route == destination.route,
                    onClick = { goTab(destination) },
                    icon = { Icon(destination.icon, contentDescription = null) },
                    label = { Text(destination.label) },
                    colors = NavigationRailItemDefaults.colors(
                        selectedIconColor = MaterialTheme.colorScheme.onSurface,
                        selectedTextColor = MaterialTheme.colorScheme.onSurface,
                        unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
                        unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    ),
                )
            }
            Spacer(Modifier.weight(1f))
        }
    }
    Scaffold(
        modifier = Modifier.weight(1f),
        snackbarHost = { SnackbarHost(snackbar) },
        bottomBar = {
            if (!showTabs) return@Scaffold
            // The tab bar used to keep this clear of the system's own bar.
            // With the tabs down the side nothing did, and on a tablet the
            // cast bar sat underneath the taskbar.
            Column(if (wide) Modifier.navigationBarsPadding() else Modifier) {
                // Above the tabs, so leaving the remote screen does not look
                // like the cast stopped. Hidden on the remote screen itself,
                // where it would only duplicate what is already on screen.
                val active = castTarget
                if (active != null && route != ROUTE_REMOTE) {
                    CastBar(
                        target = active,
                        lost = castLost,
                        paused = castPaused,
                        onOpen = { navController.navigate(ROUTE_REMOTE) { launchSingleTop = true } },
                        onTogglePlay = {
                            if (!container.cast.togglePause()) {
                                scope.launch { snackbar.showSnackbar("${active.deviceName} is not reachable right now.") }
                            }
                        },
                        onDisconnect = container.cast::disconnect,
                    )
                }
            if (!wide) {
            NavigationBar {
                for (destination in Destination.entries) {
                    NavigationBarItem(
                        selected = route == destination.route,
                        onClick = { goTab(destination) },
                        icon = { Icon(destination.icon, contentDescription = null) },
                        label = { Text(destination.label) },
                        // Material takes the selected label from `secondary`,
                        // which this palette leaves dark: the tab you were
                        // on was the one whose name you could not read.
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = MaterialTheme.colorScheme.onSurface,
                            selectedTextColor = MaterialTheme.colorScheme.onSurface,
                            unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
                            unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                        ),
                    )
                }
            }
            }
            }
        },
    ) { padding ->
        // Deliberately unpadded. The tab screens below take the inset
        // individually; the detail screen has its own Scaffold, and the player
        // needs the whole screen — padding it here is what kept "full screen"
        // from ever reaching the edges.
        val tabPadding = Modifier.padding(padding)

        NavHost(
            navController = navController,
            startDestination = Destination.SEARCH.route,
            modifier = Modifier.fillMaxSize(),
        ) {
            composable(Destination.SEARCH.route) {
                SearchScreen(
                    viewModel = viewModel { SearchViewModel(container) },
                    modifier = tabPadding,
                    posterUrl = posterUrl,
                    castAction = castAction,
                    onOpen = { item ->
                        container.handover.selection = MediaSelection(
                            provider = item.provider,
                            itemUrl = item.url,
                            title = item.title,
                            mediaType = item.mediaType,
                            posterUrl = item.posterUrl,
                        )
                        navController.navigate(ROUTE_DETAIL)
                    },
                )
            }
            composable(Destination.CONTINUE.route) {
                ContinueScreen(
                    viewModel = viewModel { ContinueViewModel(container) },
                    modifier = tabPadding,
                    posterUrl = posterUrl,
                    onOpen = { item ->
                        container.handover.selection = MediaSelection(
                            provider = item.providerKey,
                            itemUrl = item.itemUrl,
                            title = item.title,
                            mediaType = item.mediaType,
                            posterUrl = item.posterUrl,
                        )
                        navController.navigate(ROUTE_DETAIL)
                    },
                )
            }
            composable(ROUTE_DETAIL) {
                val selection = container.handover.selection
                if (selection == null) {
                    // Only reachable if the process was killed on this screen.
                    LaunchedEffect(Unit) { navController.popBackStack() }
                } else {
                    val detailViewModel = viewModel { DetailViewModel(container, selection) }
                    val detailState by detailViewModel.state.collectAsStateWithLifecycle()
                    var startWhenReady by rememberSaveable { mutableStateOf(false) }

                    // Coming back from the player's next-episode button. The
                    // screen kept its state on the back stack, so this only has
                    // to move the selection.
                    LaunchedEffect(Unit) {
                        container.handover.pendingEpisode?.let { episode ->
                            container.handover.pendingEpisode = null
                            detailViewModel.selectEpisode(episode)
                            startWhenReady = true
                        }
                    }

                    // Answering "play the next episode" by selecting it and
                    // stopping there asks for a second tap to do the thing that
                    // was already asked for. It waits here rather than starting
                    // immediately because the episode's sources arrive one at a
                    // time over NDJSON, so there is nothing to play yet.
                    LaunchedEffect(startWhenReady, detailState.sources.firstOrNull()) {
                        if (!startWhenReady) return@LaunchedEffect
                        val best = detailState.sources.firstOrNull() ?: return@LaunchedEffect
                        startWhenReady = false
                        startPlayback(detailViewModel.playbackFor(best))
                    }

                    DetailScreen(
                        viewModel = detailViewModel,
                        posterUrl = posterUrl,
                        onBack = { navController.popBackStack() },
                        onPlay = { source -> startPlayback(detailViewModel.playbackFor(source)) },
                        onDownload = { source ->
                            val request = detailViewModel.playbackFor(source)
                            scope.launch {
                                val outcome = runCatching { container.downloads.start(request) }
                                snackbar.showSnackbar(
                                    if (outcome.isSuccess) "Downloading — see Settings › Downloads"
                                    else "Could not start the download.",
                                )
                            }
                        },
                        castAction = castAction,
                        playsOn = castTarget?.deviceName,
                    )
                }
            }
            composable(ROUTE_PLAYER) {
                val request = container.handover.playback
                if (request == null) {
                    LaunchedEffect(Unit) { navController.popBackStack() }
                } else {
                    PlayerScreen(
                        container = container,
                        request = request,
                        viewModel = viewModel { PlayerViewModel(container, request) },
                        castAction = {
                            CastButton(
                                receivers = receivers,
                                connected = castTarget != null,
                                lost = castLost,
                                onClick = { pickingDevice = true },
                                tint = androidx.compose.ui.graphics.Color.White,
                            )
                        },
                        onNextEpisode = { episode ->
                            container.handover.pendingEpisode = episode
                            navController.popBackStack()
                        },
                        onBack = { navController.popBackStack() },
                    )
                }
            }
            composable(ROUTE_DOWNLOADS) {
                com.streamhub.mobile.downloads.DownloadsScreen(
                    repository = container.downloads,
                    onBack = { navController.popBackStack() },
                    onPlay = { record ->
                        // Straight to the local player, not through startPlayback:
                        // that would offer the file to a connected television,
                        // and a path on this phone means nothing to a television.
                        container.handover.playback = (
                            PlaybackRequest(
                                providerKey = record.providerKey,
                                mediaType = record.mediaType,
                                title = record.title,
                                posterUrl = record.posterUrl,
                                itemUrl = record.itemUrl,
                                seasonUrl = record.seasonUrl,
                                seasonLabel = record.seasonLabel,
                                episodeLabel = record.episodeLabel,
                                sourceLabel = record.sourceLabel,
                                // The local file. The player spots the scheme and
                                // plays it directly instead of asking the server
                                // for a manifest it does not need.
                                directUrl = android.net.Uri.fromFile(container.downloads.mediaFile(record.id)).toString(),
                                durationSeconds = record.totalDurationSeconds.toInt(),
                                resumeAtSeconds = 0,
                            )
                        )
                        navController.navigate(ROUTE_PLAYER)
                    },
                )
            }
            composable(ROUTE_REMOTE) {
                val active = castTarget
                // Always by name, never a bare pop. This screen keeps
                // recomposing while it animates out, by which time the cast is
                // already disconnected — a bare pop then removes whatever
                // replaced it, which is what stopped "Play on this phone" from
                // ever reaching the player.
                val leaveRemote = { navController.popBackStack(ROUTE_REMOTE, inclusive = true) }
                if (active == null) {
                    // The chosen device went away for good, or the cast was
                    // stopped from elsewhere. There is nothing to control.
                    LaunchedEffect(Unit) { leaveRemote() }
                } else {
                    val ownDeviceName by container.realtime.deviceName.collectAsStateWithLifecycle()
                    val ownSessionId by container.realtime.sessionId.collectAsStateWithLifecycle()
                    RemoteScreen(
                        target = active,
                        lost = castLost,
                        paused = castPaused,
                        starting = castStarting,
                        notice = castNotice,
                        ownDeviceName = ownDeviceName,
                        ownSessionId = ownSessionId,
                        posterUrl = posterUrl,
                        onTogglePause = container.cast::togglePause,
                        onFullscreen = container.cast::fullscreen,
                        onSeek = container.cast::seekTo,
                        onPrevious = container.cast::previous,
                        onNext = container.cast::next,
                        onStop = {
                            container.cast.stopAndDisconnect()
                            leaveRemote()
                        },
                        onPlayHere = { positionMs ->
                            // Pick up what the television is showing, where it
                            // is showing it: a handover, not a restart. Only
                            // the phone's own last request can be replayed,
                            // and only while the television is still on it.
                            val handBack = CastController.handBack(
                                state = active.state,
                                last = container.handover.playback,
                                positionMs = positionMs,
                            )
                            // Taking this phone's own title with it ends it
                            // on the television. Anything else there belongs
                            // to someone — another remote, the person on the
                            // sofa — and putting the remote down must not
                            // switch their screen off.
                            if (handBack is CastController.HandBack.Play) container.cast.stopAndDisconnect()
                            else container.cast.disconnect()
                            leaveRemote()
                            when (handBack) {
                                is CastController.HandBack.Play -> {
                                    container.handover.playback = handBack.request
                                    navController.navigate(ROUTE_PLAYER)
                                }
                                is CastController.HandBack.Open -> {
                                    container.handover.selection = handBack.selection
                                    navController.navigate(ROUTE_DETAIL)
                                }
                                CastController.HandBack.Nothing -> Unit
                            }
                        },
                        onClearNotice = container.cast::clearNotice,
                        onBack = { leaveRemote() },
                    )
                }
            }
            composable(Destination.FAVORITES.route) {
                FavoritesScreen(
                    viewModel = viewModel { FavoritesViewModel(container) },
                    modifier = tabPadding,
                    posterUrl = posterUrl,
                    onOpen = { favorite ->
                        container.handover.selection = MediaSelection(
                            provider = favorite.providerKey,
                            itemUrl = favorite.itemUrl,
                            title = favorite.title,
                            mediaType = favorite.mediaType,
                            posterUrl = favorite.posterUrl,
                        )
                        navController.navigate(ROUTE_DETAIL)
                    },
                )
            }
            composable(Destination.HISTORY.route) {
                HistoryScreen(
                    viewModel = viewModel { HistoryViewModel(container) },
                    modifier = tabPadding,
                    posterUrl = posterUrl,
                    onOpen = { entry ->
                        container.handover.selection = MediaSelection(
                            provider = entry.providerKey,
                            itemUrl = entry.itemUrl,
                            title = entry.title,
                            mediaType = entry.mediaType,
                            posterUrl = entry.posterUrl,
                        )
                        navController.navigate(ROUTE_DETAIL)
                    },
                )
            }
            composable(Destination.PROFILE.route) {
                // Hoisted out of the slot so pairing can refresh it: the
                // television signs itself in a moment later and should appear
                // in the list below without anyone having to ask.
                val devicesViewModel = viewModel { DevicesViewModel(container) }
                ProfileScreen(
                    onOpenDownloads = { navController.navigate(ROUTE_DOWNLOADS) },
                    user = session.user,
                    serverUrl = container.serverUrl,
                    buildId = BuildConfig.GIT_SHA,
                    modifier = tabPadding,
                    statusSection = {
                        StatusSection(viewModel = viewModel { StatusViewModel(container) })
                    },
                    pairTvSection = {
                        PairTvSection(
                            viewModel = viewModel { PairTvViewModel(container) },
                            onPaired = devicesViewModel::refresh,
                        )
                    },
                    devicesSection = {
                        DevicesSection(
                            viewModel = devicesViewModel,
                            onSignedOutHere = onSignedOut,
                        )
                    },
                    onSignOut = {
                        scope.launch {
                            runCatching { container.api.logout() }
                            onSignedOut()
                        }
                    },
                )
            }
        }
    }
    }

    if (pickingDevice) {
        CastSheet(
            container = container,
            receivers = receivers,
            target = castTarget,
            lost = castLost,
            onPick = { receiver ->
                pickingDevice = false
                container.cast.connect(receiver.sessionId)
                // Only move an existing playback across. Choosing a device with
                // nothing playing simply arms the next Play, which is why the
                // sheet can be opened from the detail screen at all.
                val pending = container.handover.playback
                if (route == ROUTE_PLAYER && pending != null) {
                    // From where the picture is now, not from where the
                    // player was opened.
                    val moving = container.handover.localPositionMs?.invoke()
                        ?.let { pending.copy(resumeAtSeconds = (it / 1000).toInt()) }
                        ?: pending
                    when (container.cast.play(moving)) {
                        CastController.PlayOutcome.SENT -> {
                            container.handover.playback = moving
                            navController.popBackStack(ROUTE_PLAYER, inclusive = true)
                            navController.navigate(ROUTE_REMOTE)
                        }
                        CastController.PlayOutcome.LOCAL_ONLY -> scope.launch {
                            snackbar.showSnackbar("A downloaded episode plays on this phone only. The next Play goes to ${receiver.deviceName}.")
                        }
                        else -> scope.launch {
                            snackbar.showSnackbar("Could not reach ${receiver.deviceName}. Still playing here.")
                        }
                    }
                }
            },
            onPlayHere = {
                pickingDevice = false
                container.cast.disconnect()
            },
            onDismiss = { pickingDevice = false },
        )
    }
}
