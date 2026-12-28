package org.ed22.web22.core

import java.io.File
import java.security.SecureRandom

/**
 * Local 3-day full-page WebP snapshot store (filesDir/snapshots/).
 * Pure (no Android imports) so retention, disk cap, ID validation, exit deduping, and caller checks run in JVM tests.
 */
class SnapStore(
    val dir: File,
    private val ttlMs: Long = TTL_MS,
    private val maxBytes: Long = MAX_BYTES,
    private val maxSingleBytes: Int = MAX_SINGLE_BYTES,
    private val maxFiles: Int = Int.MAX_VALUE,
    private val now: () -> Long = { System.currentTimeMillis() },
) {
    companion object {
        const val AUTHORITY = "org.ed22.web22.snapshots"
        const val M_GET_SNAP = "getSnap"
        const val TTL_MS = 3L * 24 * 60 * 60 * 1000
        const val MAX_BYTES = 200L * 1024 * 1024
        const val MAX_SINGLE_BYTES = 450 * 1024
        const val AUDIT_MAX_BYTES = 50L * 1024 * 1024
        const val AUDIT_MAX_SINGLE_BYTES = 350 * 1024
        const val AUDIT_MAX_FILES = 500
        const val SETTLE_MS = 1_200L
        const val TEN_MIN_MS = 10 * 60_000L
        const val EXIT_DEDUPE_MS = 10_000L
        const val MAX_SNAPS_PER_VISIT = 60
        val KINDS = setOf("loaded", "5m", "10m", "exit") // "5m": snaps logged by older builds, still within the 3-day window

        private val ID_RE = Regex("^[a-f0-9]{16,32}$")
        private val rand = SecureRandom()

        fun validId(id: String?): Boolean = id != null && ID_RE.matches(id)

        fun newId(): String {
            val b = ByteArray(12)
            rand.nextBytes(b)
            return b.joinToString("") { "%02x".format(it) }
        }

        /** Same browsing filter as HistorySync: http(s) only, no ed22.org / *.ed22.org, no about: or asset pages. */
        fun canCaptureUrl(url: String?): Boolean {
            if (url.isNullOrBlank()) return false
            if (!url.startsWith("http://", ignoreCase = true) && !url.startsWith("https://", ignoreCase = true)) return false
            val host = Policy.hostOf(url)
            if (host.isEmpty() || HistorySync.ed22Host(host)) return false
            return true
        }

        /** Skip an exit snapshot if any snapshot for this same URL was taken within EXIT_DEDUPE_MS. */
        fun shouldSkipExit(lastSnapUrl: String?, lastSnapAt: Long, url: String, nowMs: Long): Boolean =
            lastSnapUrl != null && lastSnapUrl == url && nowMs - lastSnapAt < EXIT_DEDUPE_MS

        /** Only the pinned Little Explorer kiosk may pull snapshots. */
        fun callerOk(pkgs: List<String>, kioskPkg: String, kioskCerts: Set<String>, certsOf: (String) -> Set<String>): Boolean =
            kioskPkg in pkgs && certsOf(kioskPkg).any { it.lowercase() in kioskCerts }
    }

    @Synchronized
    fun save(id: String, bytes: ByteArray, nowMs: Long = now()): Boolean {
        if (!validId(id) || bytes.isEmpty() || bytes.size > maxSingleBytes) return false
        dir.mkdirs()
        val tmp = File(dir, "$id.webp.tmp")
        val dst = File(dir, "$id.webp")
        return try {
            tmp.writeBytes(bytes)
            if (!tmp.renameTo(dst)) {
                tmp.copyTo(dst, overwrite = true)
                tmp.delete()
            }
            dst.setLastModified(nowMs)
            prune(nowMs)
            true
        } catch (e: Exception) {
            tmp.delete()
            false
        }
    }

    @Synchronized
    fun read(id: String, nowMs: Long = now()): ByteArray? {
        if (!validId(id)) return null
        val f = File(dir, "$id.webp")
        if (!f.exists() || !f.isFile) return null
        if (nowMs - f.lastModified() > ttlMs) {
            f.delete()
            return null
        }
        val len = f.length()
        if (len <= 0L || len > maxSingleBytes) return null
        return try { f.readBytes() } catch (e: Exception) { null }
    }

    @Synchronized
    fun prune(nowMs: Long = now()): Int {
        val files = dir.listFiles()?.filter { it.isFile } ?: return 0
        var removed = 0
        val kept = mutableListOf<File>()
        for (f in files) {
            val name = f.name
            val stem = if (name.endsWith(".webp")) name.removeSuffix(".webp") else ""
            if (!validId(stem) || nowMs - f.lastModified() > ttlMs) {
                if (f.delete()) removed++
            } else {
                kept += f
            }
        }
        var total = kept.sumOf { it.length() }
        var count = kept.size
        if (total > maxBytes || count > maxFiles) {
            kept.sortBy { it.lastModified() }
            for (f in kept) {
                if (total <= maxBytes && count <= maxFiles) break
                val sz = f.length()
                if (f.delete()) {
                    total -= sz
                    count--
                    removed++
                }
            }
        }
        return removed
    }
}
