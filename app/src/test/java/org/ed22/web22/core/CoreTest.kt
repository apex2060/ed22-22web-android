package org.ed22.web22.core

import java.io.File
import java.nio.file.Files
import java.security.SecureRandom
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CoreTest {
    private val key = ByteArray(32).also { SecureRandom().nextBytes(it) }
    private fun tmp(): File = Files.createTempDirectory("22web").toFile()
    private fun seg(dir: File) = dir.listFiles()!!.filter { it.name.startsWith("seg-") }.sortedBy { it.name }

    @Test fun encryptedAtRestAndReadable() {
        val dir = tmp()
        val log = SecureLog(dir, key)
        log.append("visit", mapOf("host" to "secret-site.example"))
        assertFalse(seg(dir).joinToString { it.readText() }.contains("secret-site"))
        assertEquals("secret-site.example", log.readSegment(log.localDate(System.currentTimeMillis())).first { it.type == "visit" }.data["host"])
        assertEquals(true, SecureLog(dir, key).integrity()["chainOk"])
    }

    @Test fun editDetected() {
        val dir = tmp(); val log = SecureLog(dir, key)
        repeat(5) { log.append("visit", mapOf("i" to it)) }
        val f = seg(dir)[0]; val lines = f.readLines().toMutableList()
        lines[2] = lines[2].replace(Regex("\"ct\":\"[^\"]+\""), "\"ct\":\"AAAA\"")
        f.writeText(lines.joinToString("\n") + "\n")
        assertEquals(false, SecureLog(dir, key).integrity()["chainOk"])
    }

    @Test fun middleDeletionAndTruncationDetected() {
        val dir = tmp(); val log = SecureLog(dir, key)
        repeat(5) { log.append("visit", mapOf("i" to it)) }
        val f = seg(dir)[0]; val lines = f.readLines().toMutableList()
        lines.removeAt(3); f.writeText(lines.joinToString("\n") + "\n")
        assertEquals(false, SecureLog(dir, key).integrity()["chainOk"])

        val dir2 = tmp(); val l2 = SecureLog(dir2, key)
        repeat(5) { l2.append("visit", mapOf("i" to it)) }
        val f2 = seg(dir2)[0]; f2.writeText(f2.readLines().dropLast(2).joinToString("\n") + "\n")
        assertTrue(SecureLog(dir2, key).tamperEvents.any { it["reason"] == "truncated" })
    }

    @Test fun dayFileAndAnchorDeletionDetected() {
        var now = System.currentTimeMillis() - 3 * SecureLog.DAY_MS
        val dir = tmp(); val log = SecureLog(dir, key, now = { now })
        repeat(3) { log.append("visit", mapOf("d" to it)); now += SecureLog.DAY_MS }
        seg(dir)[1].delete()
        assertEquals(false, SecureLog(dir, key, now = { now }).integrity()["chainOk"])

        val dir2 = tmp(); SecureLog(dir2, key).append("visit")
        File(dir2, "anchor.json").delete()
        assertTrue(SecureLog(dir2, key).tamperEvents.any { it["reason"] == "anchor_missing" })
    }

    @Test fun wrongKeyCannotForge() {
        val dir = tmp(); SecureLog(dir, key).append("visit")
        assertEquals(false, SecureLog(dir, ByteArray(32) { 7 }).integrity()["chainOk"])
    }

    @Test fun retentionPrunesWithoutTamper() {
        var now = System.currentTimeMillis() - 200 * SecureLog.DAY_MS
        val dir = tmp(); val log = SecureLog(dir, key, 183, { now })
        for (d in 0 until 200 step 10) { log.append("visit", mapOf("d" to d)); now += 10 * SecureLog.DAY_MS }
        val re = SecureLog(dir, key, 183, { now })
        val cutoff = re.localDate(now - 183 * SecureLog.DAY_MS)
        assertTrue(re.listSegmentDates().all { it >= cutoff })
        assertEquals(true, re.integrity()["chainOk"])
        assertEquals(true, SecureLog(dir, key, 183, { now }).integrity()["chainOk"])
    }

    @Test fun backwardsClockKeepsChain() {
        var now = System.currentTimeMillis()
        val dir = tmp(); val log = SecureLog(dir, key, now = { now })
        log.append("visit"); now -= 2 * SecureLog.DAY_MS; log.append("visit")
        assertEquals(true, SecureLog(dir, key, now = { now }).integrity()["chainOk"])
    }

    @Test fun categorizer() {
        val c = Categorizer(mapOf("youtube.com" to "education"))
        assertEquals("search", c.categorize("www.google.com"))
        assertEquals("productivity", c.categorize("docs.google.com"))
        assertEquals("education", c.categorize("m.youtube.com"))
        assertEquals("games", c.categorize("www.roblox.com"))
        assertEquals("education", c.categorize("www.district.k12.az.us"))
        assertEquals("other", c.categorize("unknown.example"))
    }

    @Test fun policy() {
        val cfg = PolicyConfig(blockedHosts = listOf("bad.example"))
        assertEquals("blocked_host", Policy.blockReason("https://sub.bad.example/x", cfg))
        assertNull(Policy.blockReason("https://good.example/", cfg))
        assertEquals("scheme_not_allowed", Policy.blockReason("file:///sdcard/x.html", cfg))
        assertNull(Policy.blockReason("file:///android_asset/blocked.html?u=x", cfg))
        assertEquals("not_on_allowlist", Policy.blockReason("https://x.example/", PolicyConfig(allowlistOnly = true, allowedHosts = listOf("y.example"))))
        assertEquals("blocked_category:games", Policy.blockReason("https://www.roblox.com/", PolicyConfig(blockedCategories = listOf("games")), Categorizer()))
        assertTrue(Policy.safeSearchRedirect("https://www.google.com/search?q=cats")!!.contains("safe=active"))
        assertNull(Policy.safeSearchRedirect("https://www.google.com/search?q=cats&safe=active"))
        assertTrue(Policy.safeSearchRedirect("https://www.bing.com/search?q=cats")!!.contains("adlt=strict"))
        assertEquals("https://site.example/a/b", Policy.sanitizeForLog("https://u:p@site.example/a/b?token=1#x", false))
        assertEquals("https://www.khanacademy.org", Policy.normalizeInput("www.khanacademy.org", "h", "s?q=%s"))
        assertEquals("s?q=solar+system", Policy.normalizeInput("solar system", "h", "s?q=%s"))
        assertTrue(Policy.downloadBlocked("game.apk", PolicyConfig()))
        assertFalse(Policy.downloadBlocked("worksheet.pdf", PolicyConfig()))
    }

    @Test fun trackerCountsOnlyForegroundTimeWithAChild() {
        var now = System.currentTimeMillis()
        val dir = tmp(); val log = SecureLog(dir, key, now = { now })
        var active: Tracker.Active? = Tracker.Active("www.youtube.com")
        val tr = Tracker(log, Categorizer(), { active }, now = { now })
        repeat(12) { now += 5000; tr.tick() }   // 60 s in front, however idle or with media playing
        active = null; repeat(12) { now += 5000; tr.tick() } // no child chosen: nothing counts
        now += 600_000; tr.tick()               // a stalled app (sleep) is capped at three ticks
        active = Tracker.Active("www.youtube.com")
        repeat(6) { now += 5000; tr.tick() }    // 30 s more in front
        now += 2000; tr.foreground(false)       // backgrounded / screen off: the 2 s before count
        repeat(60) { now += 5000; tr.tick() }   // 5 min in the background: nothing counts
        tr.foreground(true)
        repeat(2) { now += 5000; tr.tick() }    // 10 s in front again
        tr.flush()
        val time = mutableListOf<SecureLog.Entry>(); log.scan { e, _ -> if (e.type == "time") time += e }
        assertEquals(102.0, time.filter { it.data["host"] == "www.youtube.com" }.sumOf { it.data["seconds"].asNum() }, 0.01)
    }

    @Test fun reporterSendsOnceWithIntegrity() {
        var now = System.currentTimeMillis() - 2 * SecureLog.DAY_MS
        val dir = tmp(); val log = SecureLog(dir, key, now = { now })
        val day = log.localDate(now)
        log.append("visit", mapOf("url" to "https://www.khanacademy.org/math", "host" to "www.khanacademy.org", "category" to "education"))
        log.append("time", mapOf("host" to "www.khanacademy.org", "category" to "education", "seconds" to 600.0))
        log.append("filter_flag", mapOf("host" to "x.example", "action" to "blurred"))
        now += 2 * SecureLog.DAY_MS
        val cfg = ReportConfig("https://us.ed22.org/project/me/cloud/security", "https://us.ed22.org/project/mobile/cloud/filterCheck", deviceToken = "tok")
        val calls = mutableListOf<Triple<String, Map<String, String>, String>>()
        var status = 503
        val rep = Reporter(log, cfg, { u, h, b -> calls += Triple(u, h, b); status }, now = { now })
        assertFalse(rep.runDue())
        status = 200
        assertTrue(rep.runDue()); assertTrue(rep.runDue())
        assertEquals(2, calls.count { (Json.parseObject(it.third)["date"]) == day })
        val body = Json.parseObject(calls.last().third)
        assertEquals(cfg.reportEndpoint, calls.last().first)
        assertEquals(600L, body["stats"].asMap()["byCategory"].asMap()["education"])
        assertEquals(1L, body["stats"].asMap()["imagesBlurred"])
        assertEquals(true, body["integrity"].asMap()["chainOk"])
        assertEquals("sha256=" + Signing.hmac("tok", calls.last().third), calls.last().second["X-Ed22-Signature"])
        assertFalse(Reporter(log, cfg, { _, _, _ -> 200 }, now = { now }).dueDates().contains(day))
    }

    @Test fun imageFilterDecisionsAndPayload() {
        assertEquals(ImageFilter.Action.BLUR, ImageFilter.decide(floatArrayOf(0f, .1f, .05f, .8f, .05f)).action)
        assertEquals(ImageFilter.Action.REPORT, ImageFilter.decide(floatArrayOf(.1f, .1f, .2f, .5f, .1f)).action)
        assertEquals(ImageFilter.Action.REPORT, ImageFilter.decide(floatArrayOf(0f, 0f, .1f, 0f, .9f)).action)
        assertEquals(ImageFilter.Action.NONE, ImageFilter.decide(floatArrayOf(.3f, 0f, .6f, .05f, .05f)).action)
        val h = ImageFilter.dHash(IntArray(72) { (it * 37) % 256 })
        assertEquals(16, h.length)
        val v = ImageFilter.decide(floatArrayOf(0f, .1f, .05f, .8f, .05f))
        val cfg = ReportConfig("a", "b")
        val p = ImageFilter.buildFilterCheck(cfg, 0, "https://x.example/p", "x.example", "other", "img", "data:image/png;base64,AAAA", 300, 200, h, v, "m", 5)
        val json = Json.encode(p)
        assertFalse("no pixels or data URIs may be sent", json.contains("base64"))
        assertNull(p["image"].asMap()["src"])
        assertEquals(false, p["pixelsIncluded"])
        val rl = FilterRateLimiter(2)
        assertTrue(rl.allow("a")); assertFalse(rl.allow("a")); assertTrue(rl.allow("b")); assertFalse(rl.allow("c"))
    }

    @Test fun tornWriteIsNotTamper() {
        val dir = tmp(); val log = SecureLog(dir, key)
        log.append("visit", mapOf("a" to 1))
        seg(dir)[0].appendText("{\"v\":1,\"seq\":9") // crash mid-write, head never advanced
        val re = SecureLog(dir, key)
        re.append("visit", mapOf("a" to 2))
        val again = SecureLog(dir, key)
        assertEquals(true, again.integrity()["chainOk"])
        assertTrue(again.warnings >= 1)
    }

    @Test fun jsonRoundTrip() {
        val o = mapOf("s" to "a\"b\n\u0001", "n" to 3L, "d" to 1.5, "l" to listOf(true, null), "m" to mapOf("x" to "y"))
        assertEquals(o, Json.parse(Json.encode(o)))
        assertNotNull(Json.parse("""{"a":[1,2,{"b":-3.5e2}]}"""))
    }
}
