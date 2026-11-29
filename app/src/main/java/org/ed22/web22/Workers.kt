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

/** Delivers one filterCheck event (metadata only — no pixels), retrying while offline. */
class FilterCheckWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        val app = applicationContext as Ed22App
        val body = inputData.getString(KEY_BODY) ?: return Result.failure()
        return try {
            when (val code = Http.post(app.config.filterEndpoint, Signing.headers(app.reportCfg, body), body)) {
                in 200..299 -> Result.success()
                408, 429 -> Result.retry()
                in 400..499 -> { app.log.append("filter_check_rejected", mapOf("status" to code)); Result.failure() }
                else -> Result.retry()
            }
        } catch (e: Exception) { Result.retry() }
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
