package com.streamhub.tv.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class TvUpdatesTest {
    private val hash = "a".repeat(64)
    private val metadata = """{"versionCode":21,"versionName":"0.9.1","size":123,"sha256":"$hash"}"""

    @Test fun onlyNewerReleasesAreOffered() {
        assertEquals(TvRelease(21, "0.9.1", 123, hash), parseRelease(metadata, 20))
        assertNull(parseRelease(metadata, 21))
        assertNull(parseRelease(metadata, 22))
    }

    @Test fun rejectsPathsAndUnboundedDownloads() {
        assertThrows(IllegalArgumentException::class.java) { parseRelease(metadata.replace(hash, "../other"), 20) }
        assertThrows(IllegalArgumentException::class.java) { parseRelease(metadata.replace("123", "300000000"), 20) }
    }
}
