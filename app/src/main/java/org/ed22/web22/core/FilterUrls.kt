package org.ed22.web22.core

/**
 * URLs in a filterCheck report: the full page URL, and the real image URL. Only http(s) URLs are ever sent
 * (never data:, blob: or pixels); long URLs are kept up to [MAX] characters.
 */
object FilterUrls {
    const val MAX = 2048

    private fun http(u: String?): String? =
        u?.trim()?.takeIf { it.startsWith("http://", true) || it.startsWith("https://", true) }?.take(MAX)

    /** The page URL as-is (query and fragment included), or null when it isn't http(s). */
    fun pageUrl(page: String?): String? = http(page)

    /**
     * [src] from the page scan (img currentSrc/src; video currentSrc/src/<source>/poster; CSS background url();
     * already blank for blob:/data:) when it is http(s); otherwise the page URL; null only if neither is http(s).
     */
    fun imageSrc(src: String?, page: String?): String? = http(src) ?: http(page)
}
