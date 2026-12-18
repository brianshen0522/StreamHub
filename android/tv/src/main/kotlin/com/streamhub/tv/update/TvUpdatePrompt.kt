package com.streamhub.tv.update

import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.streamhub.core.net.RealtimeEvent
import com.streamhub.tv.AppContainer
import com.streamhub.tv.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.flowOf

@Composable
internal fun TvUpdatePrompt(container: AppContainer, canPrompt: Boolean) {
    val context = LocalContext.current
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val updates = remember(container) { TvUpdates(container.serverUrl) }
    var deferred by remember { mutableStateOf(0) }
    if (lifecycle != Lifecycle.State.RESUMED) return

    var available by remember { mutableStateOf<TvRelease?>(null) }
    LaunchedEffect(container) {
        // A push can be missed during sleep or network loss. Check on every
        // foreground transition and when the authenticated socket reconnects.
        merge(
            flowOf(Unit),
            container.realtimeEvents.filter { it == RealtimeEvent.TvUpdate }.map { Unit },
            container.realtime.connected.drop(1).filter { it }.map { Unit },
        ).collect {
            try {
                available = updates.latest()
            } catch (error: CancellationException) {
                throw error
            } catch (_: Exception) {
                // A missing endpoint or offline server must not block the TV.
            }
        }
    }
    val release = available ?: return
    if (!canPrompt || release.code <= deferred) return

    var downloading by remember(release) { mutableStateOf(false) }
    fun defer() { deferred = release.code }
    fun fail() {
        defer()
        Toast.makeText(context, "無法更新，請稍後重新啟動應用程式再試。", Toast.LENGTH_LONG).show()
    }

    // A separate window owns the D-pad while shown. MainActivity otherwise
    // intercepts every key before Compose can deliver it to a focused button.
    DisposableEffect(release, downloading) {
        val needsPermission = Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()
        val dialog = AlertDialog.Builder(context, R.style.Theme_StreamHubTv_Dialog)
            .setTitle("StreamHub ${release.name}")
            .setNegativeButton(if (downloading) "取消" else "稍後") { _, _ -> defer() }
            .setOnCancelListener { defer() }
        if (downloading) {
            dialog.setMessage("正在下載並驗證更新…")
        } else if (needsPermission) {
            dialog.setMessage("有新版本。若要更新，請在系統設定中允許 StreamHub 安裝應用程式，再返回確認下載。")
                .setPositiveButton("開啟設定") { _, _ ->
                    try {
                        context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")))
                    } catch (_: Exception) {
                        fail()
                    }
                }
        } else {
            dialog.setMessage("要下載更新嗎？驗證完成後，系統會請您確認安裝。")
                .setPositiveButton("下載更新") { _, _ -> downloading = true }
        }
        val window = dialog.show()
        onDispose { window.dismiss() }
    }

    if (downloading) {
        // Leaving Home, starting playback or backgrounding the activity cancels
        // the download and prevents a late result opening the installer.
        LaunchedEffect(release) {
            try {
                val apk = updates.download(context, release)
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", apk)
                context.startActivity(Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                })
                defer()
            } catch (error: CancellationException) {
                throw error
            } catch (_: ReleaseGone) {
                // Withdrawn or superseded while the prompt was up. Ask again
                // instead of blaming the viewer's connection until a restart.
                downloading = false
                available = try { updates.latest() } catch (error: CancellationException) { throw error } catch (_: Exception) { null }
            } catch (_: Exception) {
                fail()
            }
        }
    }
}
