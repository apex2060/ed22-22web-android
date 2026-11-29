package org.ed22.web22.core

import java.net.URI
import java.net.URLEncoder

/** Moderation rules shared by the browser and tests. */
data class PolicyConfig(
    val allowlistOnly: Boolean = false,
    val allowedHosts: List<String> = emptyList(),
    val alwaysAllowHosts: List<String> = listOf("ed22.org"),
    val blockedHosts: List<String> = emptyList(),
    val blockedCategories: List<String> = emptyList(),
    val blockedDownloadExtensions: List<String> = listOf("apk", "xapk", "apks", "exe", "msi", "bat", "cmd", "scr", "ps1", "vbs", "dmg", "pkg"),
    val blockDownloads: Boolean = false,
)

object Policy {
    const val ASSET_PREFIX = "file:///android_asset/"

    fun hostOf(url: String?): String = try { URI(url).host?.lowercase() ?: "" } catch (e: Exception) { "" }

    fun matchesHost(host: String, pattern: String): Boolean {
        val p = pattern.lowercase().removePrefix("*.")
        return host == p || host.endsWith(".$p")
    }

    /** Reason string if the URL must be blocked, else null. */
    fun blockReason(url: String, cfg: PolicyConfig, categorizer: Categorizer? = null): String? {
        if (url == "about:blank" || url.startsWith(ASSET_PREFIX)) return null
        val u = try { URI(url) } catch (e: Exception) { return "invalid_url" }
        val scheme = u.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return "scheme_not_allowed"
        val host = u.host?.lowercase() ?: return "invalid_url"
        // Parent account pages (/me and below) on any ed22.org host are blocked for the child. This runs
        // before alwaysAllowHosts, which would otherwise let us.ed22.org/me through.
        if (isEd22Host(host) && isMePath(u.rawPath)) return "parent_page"
        if (cfg.alwaysAllowHosts.any { matchesHost(host, it) }) return null
        if (cfg.allowlistOnly && cfg.allowedHosts.none { matchesHost(host, it) }) return "not_on_allowlist"
        if (cfg.blockedHosts.any { matchesHost(host, it) }) return "blocked_host"
        if (categorizer != null && cfg.blockedCategories.isNotEmpty()) {
            val cat = categorizer.categorize(host)
            if (cat in cfg.blockedCategories) return "blocked_category:$cat"
        }
        return null
    }

    fun isEd22Host(host: String) = host == "ed22.org" || host.endsWith(".ed22.org")

    /** /me and anything under /me/ (trailing slashes ignored). /memory and /me2 are not /me. */
    fun isMePath(rawPath: String?): Boolean {
        val p = (rawPath ?: "").lowercase().trimEnd('/')
        return p == "/me" || p.startsWith("/me/")
    }

    fun isEd22Page(url: String): Boolean = try {
        val u = URI(url); u.scheme.equals("https", true) && isEd22Host(u.host?.lowercase() ?: "")
    } catch (e: Exception) { false }

    /**
     * Little Explorer convention: ed22.org pages get exactly one `headless=true` query parameter so the
     * site's own toolbar stays hidden (the app has its own). Other hosts are returned unchanged.
     */
    fun withHeadless(url: String): String {
        if (!isEd22Page(url)) return url
        val hashIdx = url.indexOf('#')
        val frag = if (hashIdx >= 0) url.substring(hashIdx) else ""
        val noFrag = if (hashIdx >= 0) url.substring(0, hashIdx) else url
        val qIdx = noFrag.indexOf('?')
        val base = if (qIdx >= 0) noFrag.substring(0, qIdx) else noFrag
        val parts = if (qIdx >= 0) noFrag.substring(qIdx + 1).split('&').filter { it.isNotEmpty() } else emptyList()
        val isH = { p: String -> p.substringBefore('=').equals("headless", true) }
        val hs = parts.filter(isH)
        if (hs.size == 1 && hs[0].substringAfter('=', "").equals("true", true) && hs[0].startsWith("headless")) return url
        val rest = parts.filterNot(isH) + "headless=true"
        return base + "?" + rest.joinToString("&") + frag
    }

    /** URL as written to the log; by default without query string, fragment or credentials. */
    fun sanitizeForLog(url: String, full: Boolean): String = try {
        val u = URI(url)
        URI(u.scheme, null, u.host, u.port, u.path, if (full) u.query else null, if (full) u.fragment else null).toString()
    } catch (e: Exception) { "" }

    /** If the URL is a search query without SafeSearch, returns a corrected URL. */
    fun safeSearchRedirect(url: String): String? {
        val u = try { URI(url) } catch (e: Exception) { return null }
        val h = u.host?.lowercase() ?: return null
        val path = u.rawPath ?: ""
        val params = (u.rawQuery ?: "").split('&').filter { it.isNotEmpty() }.map {
            val i = it.indexOf('='); if (i < 0) it to "" else it.substring(0, i) to it.substring(i + 1)
        }
        fun with(k: String, v: String): String? {
            if (params.any { it.first == k && it.second == v }) return null
            val q = (params.filter { it.first != k } + (k to v)).joinToString("&") { "${it.first}=${it.second}" }
            return URI(u.scheme, u.rawAuthority, null, null, null).toString() + path + "?" + q +
                (u.rawFragment?.let { "#$it" } ?: "")
        }
        return when {
            Regex("""(^|\.)google\.[a-z.]+$""").containsMatchIn(h) && (path == "/search" || path == "/images") -> with("safe", "active")
            Regex("""(^|\.)bing\.com$""").containsMatchIn(h) && path.startsWith("/search") -> with("adlt", "strict")
            Regex("""(^|\.)duckduckgo\.com$""").containsMatchIn(h) && params.any { it.first == "q" } -> with("kp", "1")
            Regex("""(^|\.)search\.yahoo\.com$""").containsMatchIn(h) -> with("vm", "r")
            else -> null
        }
    }

    private val YT = listOf("youtube.com", "youtube-nocookie.com", "youtu.be")
    fun isYouTube(url: String): Boolean = hostOf(url).let { h -> YT.any { matchesHost(h, it) } }

    /** Converts address-bar input into a URL. */
    fun normalizeInput(input: String, homepage: String, searchUrl: String): String {
        val s = input.trim()
        if (s.isEmpty()) return homepage
        if (Regex("""^https?://""", RegexOption.IGNORE_CASE).containsMatchIn(s)) return s
        if (!s.contains(' ') && Regex("""^[^\s/]+\.[^\s/]{2,}(/.*)?$""").matches(s)) return "https://$s"
        return searchUrl.replace("%s", URLEncoder.encode(s, "UTF-8"))
    }

    fun downloadBlocked(fileName: String, cfg: PolicyConfig): Boolean {
        val ext = fileName.substringAfterLast('.', "").lowercase()
        return cfg.blockDownloads || ext in cfg.blockedDownloadExtensions
    }
}
