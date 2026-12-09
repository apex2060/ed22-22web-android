package org.ed22.web22.core

import java.net.URI

/**
 * window.ed22 for ed22.org pages (Ryan t738u; spec: docs/window-ed22.md). Pure, so it is JVM-tested.
 * Never put tokens, the parent PIN, the parent's email or device ids in it.
 */
object SiteContext {
    const val HISTORY_MAX = 20
    const val TOOL_ID = "app:org.ed22.web22"
    /** addDocumentStartJavaScript origin rules: ed22.org and its subdomains, https only. */
    val ORIGINS = setOf("https://ed22.org", "https://*.ed22.org")

    private fun s(v: Any?, max: Int) = (v as? String)?.take(max) ?: ""

    /** http(s) URL without credentials, query or fragment ("" otherwise). */
    fun stripUrl(url: String): String = try {
        val u = URI(url)
        val scheme = u.scheme?.lowercase()
        if ((scheme != "https" && scheme != "http") || u.host.isNullOrEmpty()) "" else URI(scheme, null, u.host, u.port, u.path, null, null).toString().take(2048)
    } catch (e: Exception) { "" }

    /** SecureLog `visit` entries (any order) of [studentId] -> newest first [{url, title, at}], max [max]. */
    fun history(entries: List<SecureLog.Entry>, studentId: String, max: Int = HISTORY_MAX): List<Map<String, Any?>> =
        entries.asSequence()
            .filter { it.type == "visit" && it.data["studentId"] == studentId }
            .sortedByDescending { it.seq }
            .mapNotNull { e -> stripUrl(s(e.data["url"], 4096)).takeIf { it.isNotEmpty() }?.let { mapOf("url" to it, "title" to "", "at" to e.ts) } }
            .take(max).toList()

    /** Little Explorer's getToolInstance answer -> the tool part ({off, access{allowed, why, leftMs, usedTodayMs}}); null if none. */
    fun tool(instance: Map<String, Any?>?): Map<String, Any?>? {
        if (instance == null) return null
        val a = instance["access"].asMap()
        val num = { v: Any? -> (v as? Number)?.toLong() }
        return linkedMapOf(
            "id" to TOOL_ID,
            "off" to (instance["off"] == true),
            "allowed" to (a["allowed"] != false),
            "why" to s(a["why"], 40).ifEmpty { "open" },
            "leftMs" to num(a["leftMs"]),
            "next" to null,
            "usedTodayMs" to num(a["usedTodayMs"]),
            "rules" to emptyList<Any?>(),
            "deviceTime" to null,
        )
    }

    /** The whole object, or null when no child is using the tablet. [bookmarks] are this parent's saved pages. */
    fun build(uid: String, studentId: String, childName: String, tool: Map<String, Any?>?, version: String, history: List<Map<String, Any?>>, bookmarks: List<Map<String, Any?>> = emptyList()): Map<String, Any?>? {
        if (studentId.isEmpty()) return null
        return linkedMapOf(
            "v" to 1,
            "profile" to linkedMapOf("uid" to uid.take(128), "displayName" to ""),
            "child" to linkedMapOf("id" to studentId.take(64), "name" to childName.take(100)),
            "tool" to tool,
            "browser" to linkedMapOf(
                "version" to version.take(40), "platform" to "android", "history" to history,
                "bookmarks" to Bookmarks.publicView(bookmarks),
            ),
        )
    }

    /**
     * The page script: sets a deep-frozen window.ed22 (main frame only; read-only, replaced only by 22 Web when the child changes)
     * and fires `ed22:ready` after DOMContentLoaded, or right away when [fireNow] (the child changed on an open page).
     * [ctx] null = removes window.ed22 (no child).
     */
    fun script(ctx: Map<String, Any?>?, fireNow: Boolean): String {
        val data = if (ctx == null) "null" else Json.encode(ctx).replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        return """(function(){if(window.top!==window)return;var h=location.hostname;if(location.protocol!=='https:'||!(h==='ed22.org'||/\.ed22\.org${'$'}/.test(h)))return;
var d=$data;if(!d){try{delete window.ed22}catch(e){}return}
(function f(o){if(o&&typeof o==='object'&&!Object.isFrozen(o)){Object.freeze(o);Object.keys(o).forEach(function(k){f(o[k])})}})(d);
try{Object.defineProperty(window,'ed22',{value:d,writable:false,enumerable:true,configurable:true})}catch(e){return}
function fire(){if(window.ed22===d)window.dispatchEvent(new CustomEvent('ed22:ready',{detail:d}))}
if(${if (fireNow) "true" else "false"}||document.readyState!=='loading')fire();else document.addEventListener('DOMContentLoaded',fire,{once:true})})();"""
    }
}
