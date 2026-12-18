package com.streamhub.tv.ui.components

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import com.streamhub.tv.R
import com.streamhub.tv.ui.theme.TvGradients

/** Offline artwork for sign-in and titles without a usable provider backdrop. */
@Composable
fun ScenicBackdrop() {
    Image(
        painter = painterResource(R.drawable.mountains),
        contentDescription = null,
        modifier = Modifier.fillMaxSize(),
        contentScale = ContentScale.Crop,
    )
    Box(Modifier.fillMaxSize().background(TvGradients.ScenicScrim))
}
