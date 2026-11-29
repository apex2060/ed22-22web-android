package org.ed22.web22.core

import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneId
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** Device identity / endpoints shared by both reporters. */
data class ReportConfig(
    val reportEndpoint: String,
    val filterEndpoint: String,
    val deviceToken: String = "",
    val deviceId: String = "",
    val schoolId: String = "",
    val studentId: String = "",
    val appVersion: String = "",
    val platform: String = "android",
    val keyProtection: String = "unknown",
    /** Random id made with each new log chain (new install, or the log restarted after its key was lost), so
     *  (installId, logSeq) stays unique when logSeq starts again at 1. */
    val installId: String = "",
)

/** (url, headers, body) -> HTTP status code; throws on network failure. */
typealias HttpPost = (String, Map<String, String>, String) -> Int

object Signing {
    fun sha256(s: String) = SecureLog.hex(MessageDigest.getInstance("SHA-256").digest(s.toByteArray()))
    fun hmac(key: String, s: String) = SecureLog.hex(Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key.toByteArray(), "HmacSHA256")); doFinal(s.toByteArray()) })

    fun headers(cfg: ReportConfig, body: String, extra: Map<String, String> = emptyMap()): Map<String, String> {
        val h = linkedMapOf(
            "Content-Type" to "application/json",
            "User-Agent" to "22Web-Android/${cfg.appVersion}",
            "X-Ed22-Content-SHA256" to sha256(body),
        )
        if (cfg.deviceToken.isNotEmpty()) {
            h["Authorization"] = "Bearer ${cfg.deviceToken}"
            h["X-Ed22-Signature"] = "sha256=" + hmac(cfg.deviceToken, body)
        }
        return h + extra
    }

    fun device(cfg: ReportConfig) = mapOf(
        "deviceId" to cfg.deviceId.ifEmpty { null }, "schoolId" to cfg.schoolId.ifEmpty { null },
        "studentId" to cfg.studentId.ifEmpty { null }, "app" to "22Web", "appVersion" to cfg.appVersion,
        "platform" to cfg.platform, "installId" to cfg.installId.ifEmpty { null },
    )
}

/**
 * Builds the daily summary (stats + log) from the SecureLog and POSTs every
 * completed, unsent day (within lookbackDays) to the security endpoint.
 */
class Reporter(
    private val log: SecureLog,
    private val cfg: ReportConfig,
    private val post: HttpPost,
    private val now: () -> Long = { System.currentTimeMillis() },
    private val zone: ZoneId = ZoneId.systemDefault(),
    private val lookbackDays: Int = 14,
    private val extraIntegrity: () -> Map<String, Any?> = { emptyMap() },
) {
    private val sent = HashSet<String>()
    private val failedThisSession = HashSet<String>()

    // Only recent days can be due, so only recent segments are decrypted at startup.
    init {
        log.scan(log.localDate(now() - (lookbackDays + 1) * SecureLog.DAY_MS)) { e, _ ->
            if (e.type == "report_sent") (e.data["date"] as? String)?.let { sent += it }
        }
    }

    private fun iso(ts: Long) = Instant.ofEpochMilli(ts).toString()

    fun buildSummary(date: String): Map<String, Any?> {
        val byCategory = sortedMapOf<String, Double>()
        data class Site(val host: String, val category: String, var seconds: Double = 0.0, var visits: Int = 0, var first: Long? = null, var last: Long? = null)
        val sites = LinkedHashMap<String, Site>()
        val visits = mutableListOf<Map<String, Any?>>()
        val blocked = mutableListOf<Map<String, Any?>>()
        val downloads = mutableListOf<Map<String, Any?>>()
        val filter = mutableListOf<Map<String, Any?>>()
        val events = mutableListOf<Map<String, Any?>>()
        var active = 0.0
        var first: Long? = null
        var last: Long? = null
        fun site(h: String, c: String) = sites.getOrPut(h) { Site(h, c) }

        for (e in log.readSegment(date)) {
            first = minOf(first ?: e.ts, e.ts); last = maxOf(last ?: e.ts, e.ts)
            val d = e.data
            when (e.type) {
                "time" -> {
                    val s = d["seconds"].asNum(); val c = d["category"] as? String ?: "other"
                    active += s; byCategory[c] = (byCategory[c] ?: 0.0) + s
                    site(d["host"] as? String ?: "", c).seconds += s
                }
                "visit" -> {
                    val s = site(d["host"] as? String ?: "", d["category"] as? String ?: "other")
                    s.visits++; s.first = s.first ?: e.ts; s.last = e.ts
                    visits += mapOf("ts" to iso(e.ts), "url" to d["url"], "host" to d["host"], "category" to d["category"])
                }
                "blocked" -> blocked += mapOf("ts" to iso(e.ts), "url" to d["url"], "host" to d["host"], "reason" to d["reason"])
                "download" -> downloads += mapOf("ts" to iso(e.ts)) + d
                "filter_flag" -> filter += mapOf("ts" to iso(e.ts)) + d
                "app_start", "app_stop", "tamper_detected", "retention_prune", "filter_unavailable" -> events += mapOf("ts" to iso(e.ts), "type" to e.type, "data" to d)
            }
        }
        val siteList = sites.values.sortedWith(compareByDescending<Site> { it.seconds }.thenByDescending { it.visits }).map {
            mapOf("host" to it.host, "category" to it.category, "seconds" to Math.round(it.seconds), "visits" to it.visits,
                "firstVisit" to it.first?.let(::iso), "lastVisit" to it.last?.let(::iso))
        }
        return mapOf(
            "schema" to SCHEMA,
            "date" to date,
            "timezone" to zone.id,
            "generatedAt" to iso(now()),
            "device" to Signing.device(cfg),
            "stats" to mapOf(
                "activeSeconds" to Math.round(active),
                "byCategory" to byCategory.mapValues { Math.round(it.value) },
                "uniqueSites" to siteList.size,
                "topLevelVisits" to visits.size,
                "blockedAttempts" to blocked.size,
                "imageFilterFlags" to filter.size,
                "imagesBlurred" to filter.count { it["action"] == "blurred" },
                "firstActivity" to first?.let(::iso),
                "lastActivity" to last?.let(::iso),
                "topSites" to siteList.take(25),
            ),
            "log" to mapOf("visits" to visits, "blocked" to blocked, "downloads" to downloads, "imageFilter" to filter, "events" to events),
            "integrity" to log.integrity() + mapOf("segmentSha256" to log.segmentDigest(date), "keyProtection" to cfg.keyProtection) + extraIntegrity(),
        )
    }

    fun dueDates(): List<String> {
        val today = log.localDate(now())
        val oldest = log.localDate(now() - lookbackDays * SecureLog.DAY_MS)
        return log.listSegmentDates().filter { it < today && it >= oldest && it !in sent }
    }

    /** Sends all due days; stops at the first failure. Returns true if nothing is left. */
    @Synchronized
    fun runDue(): Boolean {
        for (d in dueDates()) if (!send(d)) return false
        return true
    }

    fun send(date: String): Boolean {
        val body = Json.encode(buildSummary(date))
        return try {
            val status = post(cfg.reportEndpoint, Signing.headers(cfg, body, mapOf("X-Ed22-Report-Date" to date)), body)
            if (status in 200..299) {
                log.append("report_sent", mapOf("date" to date, "status" to status, "bytes" to body.toByteArray().size, "sha256" to Signing.sha256(body)))
                sent += date; true
            } else { failed(date, "HTTP $status"); false }
        } catch (e: Exception) { failed(date, e.message ?: e.toString()); false }
    }

    private fun failed(date: String, reason: String) {
        if (failedThisSession.add(date)) log.append("report_failed", mapOf("date" to date, "reason" to reason))
    }

    companion object { const val SCHEMA = "org.ed22.22web.daily-summary/1" }
}
