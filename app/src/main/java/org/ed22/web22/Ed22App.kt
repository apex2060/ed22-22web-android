package org.ed22.web22

import android.app.Application
import android.os.Build
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.io.File
import java.util.concurrent.TimeUnit
import org.ed22.web22.core.Categorizer
import org.ed22.web22.core.FilterRateLimiter
import org.ed22.web22.core.ReportConfig
import org.ed22.web22.core.Reporter
import org.ed22.web22.core.SecureLog

class Ed22App : Application() {
    lateinit var config: AppConfig
        private set
    lateinit var categorizer: Categorizer
        private set
    lateinit var log: SecureLog
        private set
    lateinit var reportCfg: ReportConfig
        private set
    lateinit var reporter: Reporter
        private set
    val filterLimiter = FilterRateLimiter(maxPerHour = 30)
    @Volatile var imageFilterActive = false

    override fun onCreate() {
        super.onCreate()
        config = AppConfig.load(this)
        categorizer = Categorizer(config.categoryOverrides)

        var dir = File(noBackupFilesDir, "ed22-secure-log")
        var key = LogKey.loadOrCreate(dir)
        var keyLost = false
        if (key == null) {
            // The Keystore key is gone (e.g. a device credential reset). Keep the old files
            // untouched for IT, start a new chain, and report what happened.
            dir.renameTo(File(noBackupFilesDir, "ed22-secure-log-unreadable-${System.currentTimeMillis()}"))
            dir = File(noBackupFilesDir, "ed22-secure-log")
            key = LogKey.loadOrCreate(dir)!!
            keyLost = true
        }
        log = SecureLog(dir, key, config.retentionDays)
        if (keyLost) log.append("tamper_detected", mapOf("events" to listOf(mapOf("reason" to "key_lost")), "count" to 1))
        log.append("app_start", mapOf("version" to BuildConfig.VERSION_NAME, "sdk" to Build.VERSION.SDK_INT, "model" to Build.MODEL))

        reportCfg = ReportConfig(
            reportEndpoint = config.reportEndpoint, filterEndpoint = config.filterEndpoint,
            deviceToken = config.deviceToken, deviceId = config.deviceId, schoolId = config.schoolId,
            studentId = config.studentId, appVersion = BuildConfig.VERSION_NAME, platform = "android",
            keyProtection = LogKey.PROTECTION,
        )
        reporter = Reporter(log, reportCfg, Http::post, extraIntegrity = { mapOf("imageFilterActive" to imageFilterActive) })
        scheduleReports()
    }

    /** Re-reads managed configuration (policy changes apply without a restart). */
    fun refreshConfig() {
        config = AppConfig.load(this)
        categorizer = Categorizer(config.categoryOverrides)
    }

    private fun scheduleReports() {
        val net = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
        val wm = WorkManager.getInstance(this)
        // Each completed day is sent once; checking every 6 hours delivers it soon after midnight.
        wm.enqueueUniquePeriodicWork(
            "ed22-daily-report", ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<DailyReportWorker>(6, TimeUnit.HOURS).setConstraints(net).build(),
        )
        wm.enqueueUniqueWork(
            "ed22-daily-report-now", ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<DailyReportWorker>().setConstraints(net).setInitialDelay(30, TimeUnit.SECONDS).build(),
        )
    }
}
