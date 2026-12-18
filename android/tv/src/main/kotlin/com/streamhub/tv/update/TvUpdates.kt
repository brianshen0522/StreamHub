package com.streamhub.tv.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import com.streamhub.core.ApiConfig
import com.streamhub.tv.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/** The server no longer serves this release: withdrawn, or replaced by a newer one. */
internal class ReleaseGone : Exception()

internal data class TvRelease(val code: Int, val name: String, val size: Long, val hash: String)

internal fun parseRelease(text: String, installed: Int): TvRelease? {
    val data = Json.parseToJsonElement(text).jsonObject
    fun field(key: String) = data.getValue(key).jsonPrimitive.content
    val code = field("versionCode").toInt()
    if (code <= installed) return null
    val name = field("versionName")
    val size = field("size").toLong()
    val hash = field("sha256")
    require(name.matches(Regex("[a-zA-Z0-9.+_-]{1,64}")))
    require(size in 1L..(256L * 1024 * 1024))
    require(hash.matches(Regex("[a-f0-9]{64}")))
    return TvRelease(code, name, size, hash)
}

// No bearer token, cross-origin redirects or URL supplied by a release.
internal class TvUpdates(server: String) {
    private val endpoint = server + ApiConfig.BASE_PATH + "/updates/tv"
    // A debug build is pointed at a development machine over plain http, which
    // its network config already permits. A release build never is.
    private val trusted = endpoint.startsWith("https://") || BuildConfig.DEBUG
    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .callTimeout(3, TimeUnit.MINUTES)
        .build()

    // The APK is bounded by its announced size, not by the clock: a whole-call
    // limit would mean a slow link can never finish, and would retry forever.
    // A stalled connection still fails on the per-read timeout.
    private val downloads = client.newBuilder().callTimeout(0, TimeUnit.MILLISECONDS).build()

    suspend fun latest(): TvRelease? = withContext(Dispatchers.IO) {
        if (!trusted) return@withContext null
        val request = Request.Builder().url(endpoint).build()
        client.newCall(request).execute().use { response ->
            if (response.code != 200) return@use null
            // Bound metadata even when the response is chunked.
            val source = response.body.source()
            require(!source.request(4097))
            parseRelease(source.readUtf8(), BuildConfig.VERSION_CODE)
        }
    }

    suspend fun download(context: Context, release: TvRelease): File = withContext(Dispatchers.IO) {
        require(trusted)
        val dir = File(context.cacheDir, "tv-updates").apply { mkdirs() }
        // Cancelled installs and interrupted downloads leave files behind. A
        // day is long enough that the installer cannot still have one open.
        dir.listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 86_400_000L }?.forEach { it.delete() }
        val file = File.createTempFile("release-", ".apk", dir)
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            val request = Request.Builder().url("$endpoint/${release.hash}.apk").build()
            downloads.newCall(request).execute().use { response ->
                if (response.code == 404) throw ReleaseGone()
                check(response.code == 200)
                val stream = response.body.byteStream()
                file.outputStream().use { out ->
                    val bytes = ByteArray(64 * 1024)
                    var size = 0L
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val count = stream.read(bytes)
                        if (count < 0) break
                        size += count
                        check(size <= release.size)
                        digest.update(bytes, 0, count)
                        out.write(bytes, 0, count)
                    }
                    check(size == release.size)
                }
            }
            check(digest.digest().joinToString("") { "%02x".format(it) } == release.hash)
            verifyPackage(context, file, release)
            file
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }
}

@Suppress("DEPRECATION")
private fun verifyPackage(context: Context, file: File, release: TvRelease) {
    val modern = Build.VERSION.SDK_INT >= 28
    val flags = if (modern) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
    val pm = context.packageManager
    val installed = pm.getPackageInfo(context.packageName, flags)
    val apk = checkNotNull(pm.getPackageArchiveInfo(file.path, flags))
    check(apk.packageName == context.packageName && apk.versionName == release.name)
    check(PackageInfoCompat.getLongVersionCode(apk) == release.code.toLong())
    check(PackageInfoCompat.getLongVersionCode(installed) < release.code)
    fun PackageInfo.signers() =
        (if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else signatures)?.toSet().orEmpty()
    val expected = installed.signers()
    check(expected.isNotEmpty() && apk.signers() == expected)
}
