package org.ed22.web22.core

import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files
import java.time.ZoneId

class TypedTextTest {
    @Test fun rejectsParentEd22AndEmpty() {
        assertNull(TypedText.accept("""{"url":"https://example.com/","text":"hi"}""", "", 0))
        assertNull(TypedText.accept("""{"url":"https://us.ed22.org/mobile","text":"hi"}""", "kid", 0))
        assertNull(TypedText.accept("""{"url":"https://example.com/","text":"   "}""", "kid", 0))
        assertNull(TypedText.accept("""{"url":"https://example.com/","text":"hi"}""", "kid", 200))
        val ok = TypedText.accept("""{"url":"https://user:secret@chatgpt.com/c/1","text":"  hello   there  "}""", "kid", 0)!!
        assertEquals("hello there", ok["text"])
        assertFalse((ok["url"] as String).contains("secret"))
        assertEquals("chatgpt.com", ok["host"])
    }

    @Test fun dayCarriesInputsWithoutCountingThemAsPages() {
        val dir = Files.createTempDirectory("typed").toFile()
        val log = SecureLog(dir, ByteArray(32) { 1 }, retentionDays = 30)
        val sid = "kid-fake"
        log.append("visit", mapOf("studentId" to sid, "url" to "https://chatgpt.com/", "host" to "chatgpt.com", "title" to "ChatGPT"))
        log.append("input", mapOf("studentId" to sid, "url" to "https://chatgpt.com/", "host" to "chatgpt.com", "text" to "first"))
        log.append("input", mapOf("studentId" to sid, "url" to "https://chatgpt.com/", "host" to "chatgpt.com", "text" to "first"))
        log.append("input", mapOf("studentId" to sid, "url" to "https://chatgpt.com/", "host" to "chatgpt.com", "text" to "second"))
        val date = log.localDate(System.currentTimeMillis())
        val doc = HistorySync.buildDay(log.readSegment(date), sid, date, "dev1", ZoneId.systemDefault())!!
        val web = doc["web"] as Map<*, *>
        val pages = web["visits"] as List<*>
        val carrier = pages.first() as Map<*, *>
        assertEquals("inputs", carrier["kind"])
        val inputs = carrier["inputs"] as List<*>
        assertEquals(listOf("second", "first"), inputs.map { (it as Map<*, *>)["text"] })
        assertEquals(1, pages.count { (it as Map<*, *>)["kind"] == "visit" })
        assertEquals(1L, web["pageViews"])
    }
}
