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

/** Situation-dependent gates for [Policy.blockReason]. */
data class Gate(
    /** The parent turned on lockToEd22 for this child: ed22.org pages are limited to [Policy.LOCK_HOST] [Policy.LOCK_PATHS]. */
    val lockEd22: Boolean = false,
    /** Non-null = the child is out of time (reason "time_<why>"): every page waits, ed22.org included. */
    val timeUp: String? = null,
    /** The parent turned on Bookmarks only for this child: only ed22.org and the sites of [bookmarkHosts] open. */
    val bookmarksOnly: Boolean = false,
    /** Hosts of this child's and the family bookmarks, as [Policy.siteHost] gives them. */
    val bookmarkHosts: Set<String> = emptySet(),
)

object Policy {
    const val ASSET_PREFIX = "file:///android_asset/"
    const val LOCK_HOST = "us.ed22.org"
    val LOCK_PATHS = listOf("/browser", "/studio")

    fun hostOf(url: String?): String = try { URI(url).host?.lowercase() ?: "" } catch (e: Exception) { "" }

    fun matchesHost(host: String, pattern: String): Boolean {
        val p = pattern.lowercase().removePrefix("*.")
        return host == p || host.endsWith(".$p")
    }

    /** A host as bookmarks-only compares it: lower case, no trailing dot, no leading "www.". */
    fun siteHost(host: String): String = host.lowercase().trimEnd('.').removePrefix("www.")

    /** Bookmarks-only: [host] is a bookmarked site or one of its subdomains. */
    fun bookmarked(host: String, hosts: Set<String>): Boolean = siteHost(host).let { h -> hosts.any { matchesHost(h, it) } }

    /** Reason string if the URL must be blocked, else null. */
    fun blockReason(url: String, cfg: PolicyConfig, categorizer: Categorizer? = null, gate: Gate = Gate()): String? {
        if (url == "about:blank" || url.startsWith(ASSET_PREFIX)) return null
        val u = try { URI(url) } catch (e: Exception) { return "invalid_url" }
        val scheme = u.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") return "scheme_not_allowed"
        val host = u.host?.lowercase() ?: return "invalid_url"
        // Parent account pages (/me and below) on any ed22.org host are blocked for the child. This runs
        // before alwaysAllowHosts, which would otherwise let us.ed22.org/me through.
        if (isEd22Host(host) && isMePath(u.path)) return "parent_page"
        // lockToEd22 (off by default): ed22.org pages only on us.ed22.org under /browser or /studio. Other sites are not affected.
        if (gate.lockEd22 && isEd22Host(host) && !lockAllows(u)) return "locked_to_ed22"
        // Out of time: nothing opens, ed22.org and Home included (MainActivity shows the full-screen Time's Up).
        if (gate.timeUp != null) return gate.timeUp
        if (cfg.alwaysAllowHosts.any { matchesHost(host, it) }) return null
        // Bookmarks only (off by default): every other site must be the site of one of the child's or family bookmarks.
        if (gate.bookmarksOnly && !bookmarked(host, gate.bookmarkHosts)) return "not_bookmarked"
        if (cfg.allowlistOnly && cfg.allowedHosts.none { matchesHost(host, it) }) return "not_on_allowlist"
        if (cfg.blockedHosts.any { matchesHost(host, it) }) return "blocked_host"
        if (categorizer != null && cfg.blockedCategories.isNotEmpty()) {
            val cat = categorizer.categorize(host)
            if (cat in cfg.blockedCategories) return "blocked_category:$cat"
        }
        return null
    }

    /** ed22.org and *.ed22.org; a trailing dot ("us.ed22.org.") is the same host. */
    fun isEd22Host(host: String): Boolean { val h = host.lowercase().trimEnd('.'); return h == "ed22.org" || h.endsWith(".ed22.org") }

    /** https, exactly [LOCK_HOST] (no trailing dot, credentials or odd port), and a path equal to or below one of [LOCK_PATHS]. */
    private fun lockAllows(u: URI): Boolean {
        if (!u.scheme.equals("https", true) || u.host?.lowercase() != LOCK_HOST || u.userInfo != null || (u.port != -1 && u.port != 443)) return false
        val p = (u.path ?: return false).lowercase().trimEnd('/')
        if (p.split('/', '\\').any { it == ".." || it == "." }) return false // "/browser/..%2fme" must not slip through
        return LOCK_PATHS.any { p == it || p.startsWith("$it/") }
    }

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
