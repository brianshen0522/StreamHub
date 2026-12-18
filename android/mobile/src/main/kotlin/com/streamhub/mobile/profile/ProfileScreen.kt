package com.streamhub.mobile.profile

import androidx.compose.ui.Alignment
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.streamhub.core.model.User

@Composable
fun ProfileScreen(
    user: User?,
    serverUrl: String,
    buildId: String,
    onSignOut: () -> Unit,
    onOpenDownloads: () -> Unit,
    modifier: Modifier = Modifier,
    /** Rendered inline so the diagnostics sit where someone looks when stuck. */
    statusSection: @Composable () -> Unit = {},
    /** Sits above the device list: the television it signs in appears there. */
    pairTvSection: @Composable () -> Unit = {},
    devicesSection: @Composable () -> Unit = {},
) {
    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            // On a tablet a settings list as wide as the screen puts a label
            // at one edge and its button at the other. Held to a readable
            // column and centred; a phone never reaches the limit.
            .wrapContentWidth(Alignment.CenterHorizontally)
            .widthIn(max = 640.dp)
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = user?.displayName?.takeIf { it.isNotBlank() } ?: user?.username.orEmpty(),
                style = MaterialTheme.typography.headlineSmall,
            )
            Text(
                text = user?.email.orEmpty(),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        HorizontalDivider()

        // No server address here. It is not a secret — it is compiled into the
        // APK and the device is talking to it — but it is deployment detail with
        // nothing a viewer can do about it, and it was left over from
        // development.
        //
        // With nothing pushing updates, "which build is on this device" is a
        // real question, and a commit is the only answer that is never ambiguous.
        Row("Build", buildId)

        HorizontalDivider()

        OutlinedButton(onClick = onOpenDownloads, modifier = Modifier.fillMaxWidth()) {
            Text("Downloads")
        }

        HorizontalDivider()

        statusSection()

        HorizontalDivider()

        pairTvSection()

        HorizontalDivider()

        devicesSection()

        HorizontalDivider()

        OutlinedButton(onClick = onSignOut, modifier = Modifier.fillMaxWidth()) {
            Text("Sign out")
        }
    }
}

@Composable
private fun Row(label: String, value: String) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(text = value.ifBlank { "—" }, style = MaterialTheme.typography.bodyLarge)
    }
}
