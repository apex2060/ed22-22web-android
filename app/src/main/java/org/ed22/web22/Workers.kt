package org.ed22.web22

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit
import org.ed22.web22.core.FilterCheck
import org.ed22.web22.core.Signing

object Http {
    /** POSTs a JSON body; returns the HTTP status. Throws on network errors. */
    fun post(url: String, headers: Map<String, String>, body: String): Int {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 15_000
            c.readTimeout = 30_000
            c.doOutput = true
            headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
            c.outputStream.use { it.write(body.toByteArray()) }
            val code = c.responseCode
            (if (code >= 400) c.errorStream else c.inputStream)?.use { it.readBytes() }
            return code
        } finally { c.disconnect() }
    }
}

/** Sends every completed, unsent day's summary to the security endpoint. */
class DailyReportWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        val app = applicationContext as Ed22App
        return if (app.reporter.runDue()) Result.success() else Result.retry()
    }
}

/**
 * Delivers one filterCheck event (metadata only — no pixels) through the Little Explorer kiosk, which adds its
 * credentials. device.studentId is stamped when the image is seen (the kiosk only fills it if missing).
 * Kiosk result ok = stored (incl. duplicate / full / no active student) -> done; denied (400/403/404, bad body) ->
 * dropped; anything else (no kiosk, signed out, 401 after a token refresh, 429, 5xx, offline) -> WorkManager backoff.
 * A managed device_token (MDM, no kiosk) still posts directly, with the same status handling.
 */
class FilterCheckWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        val app = applicationContext as Ed22App
        val body = inputData.getString(KEY_BODY) ?: return Result.failure()
        val result = try {
            if (!KioskLink.verified(app) && app.config.deviceToken.isNotEmpty())
                FilterCheck.result(Http.post(app.config.filterEndpoint, Signing.headers(app.reportCfg, body), body))
            else KioskLink.filterCheck(app, body)
        } catch (e: Exception) { "error" }
        return when (result) {
            "ok" -> Result.success()
            "denied" -> { app.log.append("filter_check_rejected", mapOf("result" to result)); Result.failure() }
            else -> Result.retry()
        }
    }

    companion object {
        private const val KEY_BODY = "body"
        fun enqueue(ctx: Context, body: String) {
            WorkManager.getInstance(ctx).enqueue(
                OneTimeWorkRequestBuilder<FilterCheckWorker>()
                    .setInputData(workDataOf(KEY_BODY to body))
                    .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .build()
            )
        }
    }
}

/** Hands queued per-child history/stats days to the Little Explorer kiosk, which uploads them. Unacknowledged days stay queued. */
class HistorySyncWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        val app = applicationContext as Ed22App
        app.refreshChild()
        val marks = try { app.bookmarks.flush() } catch (e: Exception) { null }
        if (marks != null && marks.uploaded + marks.failed + marks.denied > 0)
            app.log.append("bookmark_sync", mapOf("uploaded" to marks.uploaded, "failed" to marks.failed, "denied" to marks.denied, "queued" to marks.queued))
        if (!KioskLink.last.signedIn) return Result.success() // stays queued in the log until the kiosk is there and signed in
        val r = app.historySync.flush()
        if (r.uploaded + r.failed + r.denied > 0)
            app.log.append("history_upload", mapOf("uploaded" to r.uploaded, "failed" to r.failed, "denied" to r.denied, "queued" to r.queued))
        return if (r.offline || r.failed > 0) Result.retry() else Result.success()
    }

    companion object {
        // No network constraint: the hand-off is on-device IPC; the kiosk does the network part.
        fun schedule(ctx: Context) {
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(
                "ed22-history-sync", androidx.work.ExistingPeriodicWorkPolicy.UPDATE, // UPDATE drops 1.1's network constraint
                androidx.work.PeriodicWorkRequestBuilder<HistorySyncWorker>(15, TimeUnit.MINUTES).build(),
            )
        }
        fun kick(ctx: Context) {
            WorkManager.getInstance(ctx).enqueueUniqueWork(
                "ed22-history-sync-now", androidx.work.ExistingWorkPolicy.REPLACE,
                OneTimeWorkRequestBuilder<HistorySyncWorker>().setInitialDelay(10, TimeUnit.SECONDS)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 60, TimeUnit.SECONDS).build(),
            )
        }
    }
}
