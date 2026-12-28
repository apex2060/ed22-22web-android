package org.ed22.web22.core

import java.io.File
import java.nio.file.Files
import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SnapStoreTest {
    private val fakeStudent = "stu_fake_snap_01"
    private val kioskCert = "20b1728dc8261dc160f421cb4f22ccc618f507689b8c455cdfd87d80152ec549"

    @Test fun snapIdValidationRejectsPathTraversal() {
        assertTrue(SnapStore.validId("0123456789abcdef"))
        assertTrue(SnapStore.validId("a1b2c3d4e5f60718293a4b5c"))
        assertTrue(SnapStore.validId(SnapStore.newId()))
        for (bad in listOf(
            null, "", "short", "../secret", "../../etc/passwd", "0123456789abcdef.webp",
            "0123456789ABCDEF", "0123456789abcdef/a", "0123456789abcdef\\a", "0123456789abcdefg",
            "a".repeat(33),
        )) {
            assertFalse("should reject: $bad", SnapStore.validId(bad))
        }
    }

    @Test fun urlFilterSkipsEd22AndNonHttp() {
        assertTrue(SnapStore.canCaptureUrl("https://khanacademy.org/math"))
        assertTrue(SnapStore.canCaptureUrl("http://example.com/page"))
        assertFalse(SnapStore.canCaptureUrl("https://us.ed22.org/browser"))
        assertFalse(SnapStore.canCaptureUrl("https://ed22.org/"))
        assertFalse(SnapStore.canCaptureUrl("about:blank"))
        assertFalse(SnapStore.canCaptureUrl("file:///android_asset/blocked.html"))
        assertFalse(SnapStore.canCaptureUrl(""))
        assertFalse(SnapStore.canCaptureUrl(null))
    }

    @Test fun exitDedupeWithinTenSeconds() {
        val url = "https://example.com/lesson"
        assertTrue(SnapStore.shouldSkipExit(url, 10_000L, url, 15_000L))
        assertTrue(SnapStore.shouldSkipExit(url, 10_000L, url, 19_999L))
        assertFalse(SnapStore.shouldSkipExit(url, 10_000L, url, 20_000L))
        assertFalse(SnapStore.shouldSkipExit("https://other.com/", 10_000L, url, 12_000L))
        assertFalse(SnapStore.shouldSkipExit(null, 0L, url, 12_000L))
    }

    @Test fun ttlPruningAndDiskCapEviction() {
        val dir = Files.createTempDirectory("snap-store-test").toFile()
        try {
            var clock = 1_000_000_000L
            val store = SnapStore(dir, ttlMs = SnapStore.TTL_MS, maxBytes = 100L, maxSingleBytes = 60, now = { clock })
            val id1 = "0000000000000001"
            val id2 = "0000000000000002"
            val id3 = "0000000000000003"
            assertTrue(store.save(id1, ByteArray(40) { 1 }, clock))
            clock += 1_000L
            assertTrue(store.save(id2, ByteArray(40) { 2 }, clock))
            assertArrayEquals(ByteArray(40) { 1 }, store.read(id1, clock))

            // Adding a 3rd 40-byte file exceeds 100-byte cap -> oldest (id1) evicted
            clock += 1_000L
            assertTrue(store.save(id3, ByteArray(40) { 3 }, clock))
            assertNull(store.read(id1, clock))
            assertNotNull(store.read(id2, clock))
            assertNotNull(store.read(id3, clock))

            // Single file over maxSingleBytes rejected
            assertFalse(store.save("0000000000000004", ByteArray(61) { 4 }, clock))

            // Past 3 days TTL -> expired and deleted on read/prune
            clock += SnapStore.TTL_MS + 1L
            assertNull(store.read(id2, clock))
            assertEquals(1, store.prune(clock)) // id3 pruned
            assertNull(store.read(id3, clock))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun callerMustBePinnedKiosk() {
        assertTrue(SnapStore.callerOk(listOf("org.ed22.kiosk"), "org.ed22.kiosk", setOf(kioskCert)) { setOf(kioskCert) })
        assertTrue(SnapStore.callerOk(listOf("org.ed22.kiosk"), "org.ed22.kiosk", setOf(kioskCert)) { setOf(kioskCert.uppercase()) })
        assertFalse(SnapStore.callerOk(listOf("org.ed22.kiosk"), "org.ed22.kiosk", setOf(kioskCert)) { setOf("00".repeat(32)) })
        assertFalse(SnapStore.callerOk(listOf("com.other.app"), "org.ed22.kiosk", setOf(kioskCert)) { setOf(kioskCert) })
    }

    @Test fun historySyncAttachesSnapsToVisits() {
        val zone = ZoneId.of("America/Phoenix")
        val t1 = Instant.parse("2026-12-23T18:00:00Z").toEpochMilli()
        val t2 = Instant.parse("2026-12-23T18:10:00Z").toEpochMilli()
        fun entry(ts: Long, type: String, data: Map<String, Any?>) = SecureLog.Entry(0L, ts, type, data)
        val entries = listOf(
            entry(t1, "visit", mapOf("url" to "https://khanacademy.org/math", "host" to "khanacademy.org", "title" to "Math", "studentId" to fakeStudent)),
            entry(t1 + 1_500, "snap", mapOf("id" to "aaaaaaaaaaaaaaaa", "kind" to "loaded", "url" to "https://khanacademy.org/math", "host" to "khanacademy.org", "studentId" to fakeStudent)),
            entry(t1 + 300_000, "snap", mapOf("id" to "bbbbbbbbbbbbbbbb", "kind" to "10m", "url" to "https://khanacademy.org/math", "host" to "khanacademy.org", "studentId" to fakeStudent)),
            entry(t1 + 400_000, "snap", mapOf("id" to "cccccccccccccccc", "kind" to "exit", "url" to "https://khanacademy.org/math", "host" to "khanacademy.org", "studentId" to fakeStudent)),
            entry(t2, "visit", mapOf("url" to "https://wikipedia.org/wiki/Moon", "host" to "wikipedia.org", "title" to "Moon", "studentId" to fakeStudent)),
            entry(t2 + 1_500, "snap", mapOf("id" to "../evil", "kind" to "loaded", "url" to "https://wikipedia.org/wiki/Moon", "host" to "wikipedia.org", "studentId" to fakeStudent)),
        )
        val doc = HistorySync.buildDay(entries, fakeStudent, "2026-12-23", "install-1", zone)!!
        @Suppress("UNCHECKED_CAST")
        val web = doc["web"] as Map<String, Any?>
        @Suppress("UNCHECKED_CAST")
        val visits = web["visits"] as List<Map<String, Any?>>
        assertEquals(2, visits.size)
        // visits are newest first: Moon (no valid snaps), then Math (3 snaps)
        assertNull(visits[0]["snaps"])
        @Suppress("UNCHECKED_CAST")
        val snaps = visits[1]["snaps"] as List<Map<String, Any?>>
        assertEquals(3, snaps.size)
        assertEquals(listOf("loaded", "10m", "exit"), snaps.map { it["kind"] })
        assertEquals(listOf("aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"), snaps.map { it["id"] })
    }

    @Test fun historySyncKeepsEveryRepeatingTenMinuteSnap() {
        val zone = ZoneId.of("America/Phoenix")
        val t1 = Instant.parse("2026-12-28T11:29:00Z").toEpochMilli()
        fun entry(ts: Long, type: String, data: Map<String, Any?>) = SecureLog.Entry(0L, ts, type, data)
        val url = "https://chatgpt.com/uc/thread"
        val entries = mutableListOf(
            entry(t1, "visit", mapOf("url" to url, "host" to "chatgpt.com", "title" to "Chat", "studentId" to fakeStudent)),
            entry(t1 + 1_500, "snap", mapOf("id" to "aaaaaaaaaaaaaaaa", "kind" to "loaded", "url" to url, "host" to "chatgpt.com", "studentId" to fakeStudent)),
        )
        val ids = (1..12).map { "%016x".format(it) }
        ids.forEachIndexed { i, id -> entries += entry(t1 + (i + 1) * 600_000L, "snap", mapOf("id" to id, "kind" to "10m", "url" to url, "host" to "chatgpt.com", "studentId" to fakeStudent)) }
        entries += entry(t1 + 7_300_000L, "snap", mapOf("id" to "cccccccccccccccc", "kind" to "exit", "url" to url, "host" to "chatgpt.com", "studentId" to fakeStudent))
        val doc = HistorySync.buildDay(entries, fakeStudent, "2026-12-28", "install-1", zone)!!
        @Suppress("UNCHECKED_CAST")
        val visits = (doc["web"] as Map<String, Any?>)["visits"] as List<Map<String, Any?>>
        @Suppress("UNCHECKED_CAST")
        val snaps = visits[0]["snaps"] as List<Map<String, Any?>>
        assertEquals(listOf("aaaaaaaaaaaaaaaa") + ids + "cccccccccccccccc", snaps.map { it["id"] })
        assertEquals(List(12) { "10m" }, snaps.map { it["kind"] }.subList(1, 13))
    }

    @Test
    fun auditStoreSavesByDHashAndPrunesByMaxFiles() {
        val dir = kotlin.io.path.createTempDirectory("flag_audit_test").toFile()
        try {
            var now = 1_700_000_000_000L
            val store = SnapStore(dir, maxBytes = 10_000_000L, maxSingleBytes = SnapStore.AUDIT_MAX_SINGLE_BYTES, maxFiles = 2) { now }
            val h1 = "0123456789abcdef"
            val h2 = "fedcba9876543210"
            val h3 = "1122334455667788"
            assertTrue(store.save(h1, byteArrayOf(1, 2, 3), now))
            now += 1000L
            assertTrue(store.save(h2, byteArrayOf(4, 5, 6), now))
            now += 1000L
            assertTrue(store.save(h3, byteArrayOf(7, 8, 9), now))
            // Oldest (h1) evicted to satisfy maxFiles = 2
            assertNull(store.read(h1, now))
            assertEquals(3, store.read(h2, now)?.size)
            assertEquals(3, store.read(h3, now)?.size)
            // After 3-day TTL, expired entries return null and are removed
            val afterTtl = now + SnapStore.TTL_MS + 1_000L
            assertNull(store.read(h2, afterTtl))
            assertNull(store.read(h3, afterTtl))
        } finally {
            dir.deleteRecursively()
        }
    }
}
