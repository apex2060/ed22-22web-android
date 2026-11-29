package org.ed22.web22

import android.content.Context
import android.content.RestrictionsManager
import android.os.Bundle
import org.ed22.web22.core.ImageFilter
import org.ed22.web22.core.PolicyConfig

/**
 * Managed configuration delivered by the school's MDM through Android
 * Enterprise managed configurations (see res/xml/app_restrictions.xml).
 * Students cannot change these values on the device.
 */
data class AppConfig(
    val reportEndpoint: String,
    val filterEndpoint: String,
    val deviceToken: String,
    val deviceId: String,
    val schoolId: String,
    val studentId: String,
    val homepage: String,
    val searchUrl: String,
    val retentionDays: Int,
    val idleThresholdSec: Int,
    val logFullUrl: Boolean,
    val enforceSafeSearch: Boolean,
    val youtubeRestrict: String,
    val categoryOverrides: Map<String, String>,
    val policy: PolicyConfig,
    val imageFilterEnabled: Boolean,
    val thresholds: ImageFilter.Thresholds,
    val scanIntervalMs: Long,
    val allowDebugging: Boolean,
    val ed22Headless: Boolean,
) {
    companion object {
        const val HOME = "https://us.ed22.org/browser"

        fun load(ctx: Context): AppConfig {
            val b: Bundle = try {
                ctx.getSystemService(RestrictionsManager::class.java)?.applicationRestrictions ?: Bundle()
            } catch (e: Exception) { Bundle() }

            fun str(k: String, d: String) = b.getString(k)?.trim()?.takeIf { it.isNotEmpty() } ?: d
            fun bool(k: String, d: Boolean) = if (b.containsKey(k)) b.getBoolean(k) else d
            fun int(k: String, d: Int) = if (b.containsKey(k)) b.getInt(k) else d
            fun dbl(k: String, d: Double) = b.getString(k)?.toDoubleOrNull() ?: d
            fun list(k: String, d: List<String> = emptyList()) =
                b.getString(k)?.split(',', '\n')?.map { it.trim() }?.filter { it.isNotEmpty() } ?: d

            val overrides = list("category_overrides").mapNotNull {
                val i = it.indexOf('='); if (i > 0) it.substring(0, i).trim() to it.substring(i + 1).trim() else null
            }.toMap()

            return AppConfig(
                reportEndpoint = str("report_endpoint", "https://us.ed22.org/project/me/cloud/security"),
                filterEndpoint = str("filter_endpoint", "https://us.ed22.org/project/mobile/cloud/filterCheck"),
                deviceToken = str("device_token", ""),
                deviceId = str("device_id", ""),
                schoolId = str("school_id", ""),
                studentId = str("student_id", ""),
                homepage = HOME, // fixed: a managed config cannot change it (same as 22Web desktop)
                searchUrl = str("search_url", "https://www.google.com/search?q=%s"),
                retentionDays = int("retention_days", 183).coerceAtLeast(1),
                idleThresholdSec = int("idle_threshold_sec", 60).coerceAtLeast(5),
                logFullUrl = bool("log_full_url", true), // full URL history (Ryan, 22Web 1.1)
                enforceSafeSearch = bool("enforce_safe_search", true),
                youtubeRestrict = str("youtube_restrict", "Moderate").let { if (it.equals("off", true)) "" else it },
                categoryOverrides = overrides,
                policy = PolicyConfig(
                    allowlistOnly = bool("allowlist_only", false),
                    allowedHosts = list("allowed_hosts"),
                    alwaysAllowHosts = (list("always_allow_hosts", listOf("ed22.org")) + "ed22.org").distinct(),
                    blockedHosts = list("blocked_hosts"),
                    blockedCategories = list("blocked_categories"),
                    blockDownloads = bool("block_downloads", false),
                    blockedDownloadExtensions = list("blocked_download_extensions", PolicyConfig().blockedDownloadExtensions),
                ),
                imageFilterEnabled = bool("image_filter_enabled", true),
                thresholds = ImageFilter.Thresholds(
                    blur = dbl("filter_blur_threshold", 0.80),
                    report = dbl("filter_report_threshold", 0.50),
                    suggestive = dbl("filter_suggestive_threshold", 0.85),
                ),
                scanIntervalMs = int("filter_scan_interval_ms", 2500).coerceIn(1000, 30000).toLong(),
                allowDebugging = bool("allow_debugging", false),
                ed22Headless = bool("ed22_headless", true),
            )
        }
    }
}
