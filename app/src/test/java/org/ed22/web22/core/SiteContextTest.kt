package org.ed22.web22.core

import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SiteContextTest {
    @Test fun historyNewestFirstStrippedCappedPerChild() {
        val log = SecureLog(Files.createTempDirectory("sc").toFile(), ByteArray(32) { 5 })
        for (i in 0 until 30) log.append("visit", mapOf("url" to "https://s$i.example/p?q=secret#h", "host" to "s$i.example", "studentId" to "k1"))
        log.append("visit", mapOf("url" to "https://other.example/", "studentId" to "k2"))
        log.append("blocked", mapOf("url" to "https://bad.example/", "studentId" to "k1"))
        val entries = log.listSegmentDates().flatMap { log.readSegment(it) }
        val h = SiteContext.history(entries, "k1")
        assertEquals(SiteContext.HISTORY_MAX, h.size)
        assertEquals("https://s29.example/p", h[0]["url"])
        assertEquals("", h[0]["title"])
        assertTrue((h[0]["at"] as Long) > 0)
        assertFalse(Json.encode(h).contains("secret"))
        assertFalse(Json.encode(h).contains("other.example") || Json.encode(h).contains("bad.example"))
        assertEquals("", SiteContext.stripUrl("javascript:alert(1)"))
        assertEquals("https://a.example/x", SiteContext.stripUrl("https://u:pw@a.example/x?y=1"))
    }

    @Test fun buildShapeAndTool() {
        assertNull(SiteContext.build("p1", "", "", null, "1.2.3", emptyList()))
        val inst = mapOf("toolId" to "app:org.ed22.web22", "off" to false, "data" to mapOf("secret" to "x"),
            "access" to mapOf("allowed" to true, "why" to "ok", "leftMs" to 600000L, "usedTodayMs" to 60000L, "minutesPerDay" to 30L))
        val c = SiteContext.build("p1", "k1", "Matthew", SiteContext.tool(inst), "1.2.14", emptyList())!!
        assertEquals(mapOf("uid" to "p1", "displayName" to ""), c["profile"])
        assertEquals(mapOf("id" to "k1", "name" to "Matthew"), c["child"])
        val tool = c["tool"].asMap()
        assertEquals("app:org.ed22.web22", tool["id"]); assertEquals(true, tool["allowed"]); assertEquals(600000L, tool["leftMs"])
        assertEquals(60000L, tool["usedTodayMs"]); assertEquals(false, tool["off"])
        val b = c["browser"].asMap()
        assertEquals("android", b["platform"]); assertEquals(emptyList<Any?>(), b["bookmarks"]); assertEquals("1.2.14", b["version"])
        assertFalse(Json.encode(c).contains("secret"))
        assertNull(SiteContext.tool(null))
        assertEquals(null, SiteContext.tool(mapOf("access" to mapOf("leftMs" to null)))!!["leftMs"])
    }

    @Test fun scriptEscapesAndChecksOrigin() {
        val c = SiteContext.build("p1", "k1", "</script><b>", null, "1", emptyList())
        val js = SiteContext.script(c, false)
        assertFalse(js.contains("</script>"))
        assertTrue(js.contains("window.top!==window"))
        assertTrue(js.contains("'ed22:ready'"))
        assertTrue(SiteContext.script(null, true).contains("delete window.ed22"))
        System.getenv("SITE_JS_OUT")?.let { java.io.File(it).writeText(SiteContext.script(c, false) + "\n//--\n" + SiteContext.script(SiteContext.build("p1", "k2", "Ann", null, "1", emptyList()), true)) }
    }
}
