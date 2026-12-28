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

    @Test fun lockToEd22() {
        val cfg = PolicyConfig(); val lock = Gate(lockEd22 = true)
        fun r(u: String, g: Gate = lock) = Policy.blockReason(u, cfg, null, g)
        // off by default: nothing changes
        assertNull(r("https://us.ed22.org/library", Gate())); assertNull(r("https://www.ed22.org/", Gate()))
        // on: only https us.ed22.org under /browser or /studio (subpaths, query, hash)
        for (ok in listOf("https://us.ed22.org/browser", "https://us.ed22.org/browser/", "https://us.ed22.org/browser?headless=true#x",
            "https://us.ed22.org/studio/a/b?x=1", "https://US.ED22.ORG/Browser", "https://us.ed22.org:443/studio")) assertNull(ok, r(ok))
        for (bad in listOf("https://us.ed22.org/", "https://us.ed22.org/library", "https://us.ed22.org/browserx", "https://us.ed22.org/x/browser",
            "https://ed22.org/browser", "https://www.ed22.org/browser", "https://eu.ed22.org/studio", "http://us.ed22.org/browser",
            "https://us.ed22.org./browser", "https://ed22.org./", "https://us.ed22.org:8443/browser", "https://u@us.ed22.org/browser",
            "https://us.ed22.org/browser/..%2flibrary", "https://us.ed22.org/browser/../library", "https://us.ed22.org/browser/%2e%2e/x")) assertEquals(bad, "locked_to_ed22", r(bad))
        // /me stays blocked (also encoded and with a trailing dot); other sites are not affected
        assertEquals("parent_page", r("https://us.ed22.org/me")); assertEquals("parent_page", r("https://us.ed22.org/%6de/x"))
        assertEquals("parent_page", Policy.blockReason("https://us.ed22.org./me", cfg))
        assertNull(r("https://www.google.com/")); assertNull(r("https://www.youtube.com/watch?v=1"))
        assertEquals("not_on_allowlist", Policy.blockReason("https://www.google.com/", PolicyConfig(allowlistOnly = true), null, lock))
    }

    @Test fun timeUpBlocksEverythingIncludingEd22() {
        val up = Gate(timeUp = "time_limit"); val cfg = PolicyConfig()
        assertEquals("time_limit", Policy.blockReason("https://www.google.com/", cfg, null, up))
        assertEquals("time_limit", Policy.blockReason("https://us.ed22.org/browser", cfg, null, up))       // Home too
        assertEquals("time_limit", Policy.blockReason("https://us.ed22.org/browser?headless=true", cfg, null, up))
        assertEquals("time_window", Policy.blockReason("https://www.ed22.org/", cfg, null, Gate(timeUp = "time_window")))
        assertEquals("parent_page", Policy.blockReason("https://us.ed22.org/me", cfg, null, up))           // /me unchanged
        assertEquals("locked_to_ed22", Policy.blockReason("https://us.ed22.org/library", cfg, null, Gate(lockEd22 = true, timeUp = "time_limit")))
        assertNull(Policy.blockReason("about:blank", cfg, null, up))                                     // what the app shows behind Time's Up
        assertNull(Policy.blockReason("https://us.ed22.org/browser", cfg, null, Gate()))                 // time back: opens again
        assertNull(Policy.blockReason("https://www.google.com/", cfg, null, Gate()))
    }

    @Test fun timeUpText() {
        assertEquals("You've used all your 22 Web time for today.", ChildAccess.timeUpText("time_limit"))
        assertEquals("It's outside your screen-time hours.", ChildAccess.timeUpText("time_window"))
        assertEquals("22 Web is turned off for you right now.", ChildAccess.timeUpText("time_off"))
        assertEquals("You can't use 22 Web right now.", ChildAccess.timeUpText("time_app_rules"))
    }

    @Test fun lockReadFromStudentDoc() {
        fun doc(entry: String) = """{"fields":{"appAccess":{"mapValue":{"fields":{"org~ed22~web22":{"mapValue":{"fields":$entry}}}}}}}"""
        assertTrue(ChildAccess.lockFromStudentDoc(doc("""{"lockToEd22":{"booleanValue":true}}""")))
        assertTrue(ChildAccess.lockFromStudentDoc(doc("""{"package":{"stringValue":"org.ed22.web22"},"lockToEd22":{"booleanValue":true}}""")))
        assertFalse(ChildAccess.lockFromStudentDoc(doc("""{"package":{"stringValue":"org.other"},"lockToEd22":{"booleanValue":true}}""")))
        assertFalse(ChildAccess.lockFromStudentDoc(doc("""{"lockToEd22":{"booleanValue":false}}""")))
        assertFalse(ChildAccess.lockFromStudentDoc(doc("""{"lockToEd22":{"stringValue":"true"}}""")))
        assertFalse(ChildAccess.lockFromStudentDoc("""{"fields":{"appAccess":{"mapValue":{"fields":{"org~ed22~other":{"mapValue":{"fields":{"lockToEd22":{"booleanValue":true}}}}}}}}}"""))
        assertFalse(ChildAccess.lockFromStudentDoc("""{"name":"projects/x/documents/students/s1"}""")); assertFalse(ChildAccess.lockFromStudentDoc("nope")); assertFalse(ChildAccess.lockFromStudentDoc(null))
    }

    @Test fun timeUpFromLittleExplorerAccess() {
        fun tool(allowed: Boolean, left: Long?, why: String = "ok") = SiteContext.tool(mapOf("access" to mapOf("allowed" to allowed, "why" to why, "leftMs" to left)))
        assertNull(ChildAccess.timeUp(null, 0))                                  // no kiosk / no child = no limit
        assertNull(ChildAccess.timeUp(tool(true, null), 3_600_000))              // no limit
        assertNull(ChildAccess.timeUp(tool(true, 600_000), 599_999))
        assertEquals("time_limit", ChildAccess.timeUp(tool(true, 600_000), 600_000)) // counted down locally to 0
        assertEquals("time_window", ChildAccess.timeUp(tool(false, 0, "window"), 0))
        assertEquals("time_off", ChildAccess.timeUp(tool(false, 0, "off"), 0))
        assertEquals("time_xy", ChildAccess.timeUp(tool(false, 0, "../x y"), 0)) // odd reasons are cleaned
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

    @Test fun ed22PagesStayOutOfTheDayReport() {
        val dir = Files.createTempDirectory("hs-ed22").toFile()
        val log = SecureLog(dir, ByteArray(32) { 3 })
        val sid = "test-student-1"
        log.append("visit", mapOf("url" to "https://www.khanacademy.org/", "host" to "www.khanacademy.org", "studentId" to sid))
        log.append("time", mapOf("host" to "www.khanacademy.org", "seconds" to 120.0, "studentId" to sid))
        log.append("visit", mapOf("url" to "https://us.ed22.org/mobile", "host" to "us.ed22.org", "studentId" to sid))
        log.append("visit", mapOf("url" to "https://ed22.org/", "host" to "ED22.org", "studentId" to sid))
        log.append("time", mapOf("host" to "us.ed22.org", "seconds" to 300.0, "studentId" to sid))
        log.append("visit", mapOf("url" to "https://noted22.org/", "host" to "noted22.org", "studentId" to sid))
        val doc = HistorySync.buildDay(log.readSegment(log.localDate(System.currentTimeMillis())), sid, log.localDate(System.currentTimeMillis()), "dev1", ZoneId.systemDefault())!!
        @Suppress("UNCHECKED_CAST") val web = doc["web"] as Map<String, Any?>
        assertEquals(120L, web["activeSeconds"])
        assertEquals(2L, web["pageViews"])
        assertFalse(Json.encode(web).contains("ed22.org/mobile"))
        assertTrue(Json.encode(web["sites"]).contains("noted22.org"))
        assertTrue(HistorySync.ed22Host("ed22.org")); assertTrue(HistorySync.ed22Host("a.b.ed22.org"))
        assertFalse(HistorySync.ed22Host("noted22.org")); assertFalse(HistorySync.ed22Host("ed22.org.example.com"))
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

    @Test fun bookmarksOnly() {
        val cfg = PolicyConfig()
        val on = Gate(bookmarksOnly = true, bookmarkHosts = setOf("khanacademy.org", "docs.example.com"))
        fun r(u: String, g: Gate = on) = Policy.blockReason(u, cfg, null, g)
        assertNull(r("https://www.google.com/", Gate()))                                   // off by default
        assertNull(r("https://www.khanacademy.org/math?x=1")); assertNull(r("https://khanacademy.org/"))
        assertNull(r("https://a.docs.example.com/"))
        assertEquals("not_bookmarked", r("https://example.com/"))                          // a subdomain bookmark does not open the parent site
        assertEquals("not_bookmarked", r("https://www.google.com/search?q=x"))
        assertEquals("not_bookmarked", r("https://www.google.com/", Gate(bookmarksOnly = true)))   // on, no bookmarks
        assertNull(r("https://us.ed22.org/browser"))
        assertEquals("parent_page", r("https://us.ed22.org/me"))
        assertTrue(ChildAccess.bookmarksOnlyFromStudentDoc("""{"fields":{"web22BookmarksOnly":{"booleanValue":true}}}"""))
        assertFalse(ChildAccess.bookmarksOnlyFromStudentDoc("""{"fields":{"web22BookmarksOnly":{"booleanValue":false}}}"""))
        assertFalse(ChildAccess.bookmarksOnlyFromStudentDoc("""{"fields":{"web22BookmarksOnly":{"stringValue":"true"}}}"""))
        assertFalse(ChildAccess.bookmarksOnlyFromStudentDoc("""{"fields":{}}""")); assertFalse(ChildAccess.bookmarksOnlyFromStudentDoc(null))
    }
}
