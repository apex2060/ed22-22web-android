package org.ed22.web22.core

import java.nio.file.Files
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Ed22Test {
    @Test fun meBlockedAndHeadless() {
        val cfg = PolicyConfig()
        assertEquals("parent_page", Policy.blockReason("https://us.ed22.org/me", cfg))
        assertEquals("parent_page", Policy.blockReason("https://us.ed22.org/me/kids?x=1", cfg))
        assertNull(Policy.blockReason("https://us.ed22.org/memory", cfg))
        assertNull(Policy.blockReason("https://us.ed22.org/browser", cfg))
        assertEquals("https://us.ed22.org/browser?headless=true", Policy.withHeadless("https://us.ed22.org/browser"))
        assertEquals("https://us.ed22.org/a?x=1&headless=true#h", Policy.withHeadless("https://us.ed22.org/a?x=1&headless=false#h"))
        val done = "https://us.ed22.org/a?headless=true"
        assertEquals(done, Policy.withHeadless(done))
        assertEquals("https://example.com/", Policy.withHeadless("https://example.com/"))
    }

    @Test fun historySyncBuildsUploadsAndDedupes() {
        val dir = Files.createTempDirectory("hs").toFile()
        val zone = ZoneId.systemDefault()
        val log = SecureLog(dir, ByteArray(32) { 3 })
        log.append("visit", mapOf("url" to "https://www.khanacademy.org/math?x=1", "host" to "www.khanacademy.org", "category" to "education", "studentId" to "k1"))
        log.append("time", mapOf("host" to "www.khanacademy.org", "category" to "education", "seconds" to 130.0, "studentId" to "k1"))
        log.append("blocked", mapOf("url" to "https://bad.example/", "host" to "bad.example", "reason" to "blocked_host", "studentId" to "k1"))
        log.append("visit", mapOf("url" to "https://other.example/", "host" to "other.example", "category" to "other", "studentId" to "k2"))
        val sent = mutableListOf<Pair<String, Map<String, Any?>>>()
        var deny = false
        val hs = HistorySync(log, java.io.File(dir, "state.json"),
            send = { sid, date, d -> sent += HistorySync.path(sid, date) to d; if (deny) HistorySync.Ack.of("denied") else HistorySync.Ack.of("ok") },
            available = { true }, deviceId = "dev1", zone = zone)
        val r = hs.flush()
        assertEquals(2, r.uploaded)
        val today = LocalDate.now(zone).toString()
        val (path, doc) = sent.first { it.first.contains("/k1/") }
        assertEquals("students/k1/team/portfolio/activity/22web:$today", path)
        @Suppress("UNCHECKED_CAST") val web = doc["web"] as Map<String, Any?>
        assertEquals(2L, (doc["metrics"] as Map<*, *>)["minutes"])
        assertEquals(1L, web["blocked"])
        assertEquals("https://www.khanacademy.org/math?x=1", ((web["visits"] as List<*>)[0] as Map<*, *>)["url"])
        assertFalse(Json.encode(web["sites"]).contains("\"seconds\""))
        // the kiosk fills in `by`; `at` goes over the wire as ISO-8601; title uses the new name
        assertEquals("", doc["by"])
        assertEquals("Browsing in 22 Web", doc["title"])
        val wire = Json.parseObject(HistorySync.toWire(doc))
        assertTrue((wire["at"] as String).matches(Regex("\\d{4}-\\d{2}-\\d{2}T.*Z")))
        assertEquals("k1", wire["studentId"])
        // unchanged -> nothing re-sent
        assertEquals(0, hs.flush().uploaded)
        // new activity re-sends that day; a denial is recorded and not retried
        log.append("visit", mapOf("url" to "https://www.khanacademy.org/b", "host" to "www.khanacademy.org", "category" to "education", "studentId" to "k1"))
        deny = true
        assertEquals(1, hs.flush().denied)
        val before = sent.size
        hs.flush(); assertEquals(before, sent.size)
    }

    @Test fun filterCheckStatusAndInstallId() {
        assertEquals("ok", FilterCheck.result(200)); assertEquals("ok", FilterCheck.result(201))
        assertEquals("error", FilterCheck.result(401)); assertEquals("error", FilterCheck.result(429))
        assertEquals("error", FilterCheck.result(503)); assertEquals("error", FilterCheck.result(0))
        assertEquals("denied", FilterCheck.result(400)); assertEquals("denied", FilterCheck.result(403)); assertEquals("denied", FilterCheck.result(404))
        val cfg = ReportConfig("r", "https://us.ed22.org/project/mobile/cloud/filterCheck", studentId = "k1", installId = "i-1")
        val d = Signing.device(cfg)
        assertEquals("k1", d["studentId"]); assertEquals("i-1", d["installId"])
        assertNull(Signing.device(ReportConfig("r", "f"))["installId"])
    }

    @Test fun filterCheckUrlsAreRealAndFull() {
        val page = "https://www.example.com/search?q=cats&safe=active#top"
        assertEquals(page, FilterUrls.pageUrl(page))
        assertEquals("https://cdn.example.com/a.jpg?w=800&sig=abc", FilterUrls.imageSrc("https://cdn.example.com/a.jpg?w=800&sig=abc", page))
        assertEquals(page, FilterUrls.imageSrc("", page))                       // blob:/data: blanked by the scan -> page URL
        assertEquals(page, FilterUrls.imageSrc("data:image/png;base64,AAAA", page))
        assertEquals(page, FilterUrls.imageSrc("blob:https://www.example.com/1234", page))
        assertEquals(page, FilterUrls.imageSrc(null, page))
        assertNull(FilterUrls.imageSrc("data:image/png;base64,AAAA", "file:///android_asset/blocked.html"))
        assertNull(FilterUrls.pageUrl("about:blank"))
        val long = "https://ex.com/?" + "a".repeat(1990)                        // 2,006 chars: kept whole
        assertEquals(long, FilterUrls.imageSrc(long, page))
        assertEquals(2048, FilterUrls.pageUrl("https://ex.com/?" + "b".repeat(5000))!!.length)
        val body = Json.encode(ImageFilter.buildFilterCheck(ReportConfig("r", "f"), 0L, FilterUrls.pageUrl(page)!!, "www.example.com", "other",
            "img", FilterUrls.imageSrc("https://cdn.example.com/a.jpg?w=800", page), 100, 100, "00", ImageFilter.Verdict(ImageFilter.Action.REPORT, 0.6, 0.0, emptyMap()), "m", 1L))
        assertTrue(body.contains("cats&safe=active#top")); assertTrue(body.contains("a.jpg?w=800")); assertFalse(body.contains("data:"))
    }

    @Test fun kioskAckMapping() {
        assertTrue(HistorySync.Ack.of("ok").ok)
        assertTrue(HistorySync.Ack.of("queued").ok)
        assertTrue(HistorySync.Ack.of("denied", "not_this_child").denied)
        assertEquals("not_this_child", HistorySync.Ack.of("denied", "not_this_child").reason)
        val retry = HistorySync.Ack.of("error", "network")
        assertFalse(retry.ok); assertFalse(retry.denied)
        assertFalse(HistorySync.Ack.of(null).ok)
    }

    @Test fun historySyncOfflineKeepsQueue() {
        val dir = Files.createTempDirectory("hs2").toFile()
        val log = SecureLog(dir, ByteArray(32) { 4 })
        log.append("visit", mapOf("url" to "https://a.example/", "host" to "a.example", "category" to "other", "studentId" to "k1"))
        var kiosk = false
        var answer = "no_kiosk"
        val hs = HistorySync(log, java.io.File(dir, "state.json"), send = { _, _, _ -> HistorySync.Ack.of(answer) },
            available = { kiosk }, deviceId = "d")
        assertTrue(hs.flush().offline)          // no kiosk / not signed in: stays queued
        kiosk = true
        assertEquals(1, hs.flush().failed)      // kiosk did not acknowledge: still queued
        answer = "queued"
        assertEquals(1, hs.flush().uploaded)    // queued in the kiosk's Firestore cache counts as acknowledged
        assertEquals(0, hs.flush().uploaded)
    }
}
