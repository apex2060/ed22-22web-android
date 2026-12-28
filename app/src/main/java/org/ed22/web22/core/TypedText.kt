package org.ed22.web22.core

import java.net.URI
import java.time.Instant

/** Typed text from 22 Web pages. Password, card and one-time-code fields are dropped in the page script; this re-checks the URL and caps size. */
object TypedText {
    const val MAX_TEXT = 500
    const val MAX_DAY = 200
    const val CARRIER = "inputs"

    fun ed22Host(h: String?) = Regex("(^|\\.)ed22\\.org$", RegexOption.IGNORE_CASE).containsMatchIn(h.orEmpty())

    fun cleanUrl(url: String): String = try {
        val u = URI(url)
        if (u.scheme != "http" && u.scheme != "https") ""
        else URI(u.scheme, null, u.host, u.port, u.path, u.query, u.fragment).toString().take(500)
    } catch (e: Exception) { "" }

    fun hostOf(url: String): String = try { URI(url).host?.lowercase().orEmpty() } catch (e: Exception) { "" }

    /** One stored entry, or null when it must not be kept (no child, ed22.org, empty, not http). */
    fun accept(raw: String, studentId: String, already: Int): Map<String, Any?>? {
        if (studentId.isEmpty() || already >= MAX_DAY) return null
        val o = try { Json.parseObject(raw) } catch (e: Exception) { return null }
        val url = cleanUrl(o["url"] as? String ?: return null)
        if (url.isEmpty()) return null
        val host = hostOf(url).ifEmpty { (o["host"] as? String).orEmpty().lowercase() }
        if (ed22Host(host)) return null
        val text = (o["text"] as? String).orEmpty().replace(Regex("\\s+"), " ").trim().take(MAX_TEXT)
        if (text.isEmpty()) return null
        return mapOf("studentId" to studentId, "url" to url, "host" to host, "text" to text)
    }

    fun dayInputs(entries: List<SecureLog.Entry>, studentId: String): List<Map<String, Any?>> {
        val out = mutableListOf<Map<String, Any?>>()
        var prev = ""
        for (e in entries) {
            if (e.type != "input" || e.data["studentId"] != studentId) continue
            val host = e.data["host"] as? String ?: ""
            if (ed22Host(host)) continue
            val text = (e.data["text"] as? String).orEmpty()
            val url = e.data["url"] as? String ?: ""
            val key = url + "\n" + text
            if (text.isEmpty() || key == prev) continue
            prev = key
            out += linkedMapOf("at" to Instant.ofEpochMilli(e.ts).toString(), "host" to host, "url" to url, "text" to text.take(MAX_TEXT))
            if (out.size >= MAX_DAY) break
        }
        return out.asReversed()
    }
}
