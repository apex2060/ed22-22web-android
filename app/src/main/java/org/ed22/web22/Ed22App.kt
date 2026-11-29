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
    lateinit var historySync: org.ed22.web22.core.HistorySync
        private set
    /** Per log chain random id (see ReportConfig.installId); lives in the log folder so it is renewed with it. */
    lateinit var installId: String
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
        installId = File(dir, "install-id").let { f ->
            f.takeIf { it.exists() }?.readText()?.trim()?.takeIf { it.isNotEmpty() }
                ?: java.util.UUID.randomUUID().toString().also { f.writeText(it) }
        }
        if (keyLost) log.append("tamper_detected", mapOf("events" to listOf(mapOf("reason" to "key_lost")), "count" to 1))
        log.append("app_start", mapOf("version" to BuildConfig.VERSION_NAME, "sdk" to Build.VERSION.SDK_INT, "model" to Build.MODEL))

        historySync = org.ed22.web22.core.HistorySync(
            log = log, stateFile = File(noBackupFilesDir, "ed22-history-sync.json"),
            send = { sid, date, doc -> KioskLink.putDay(this, sid, date, doc) },
            available = { KioskLink.refresh(this).signedIn }, deviceId = deviceId,
        )
        buildReporter()
        scheduleReports()
        HistorySyncWorker.schedule(this)
    }

    /** Install id used in activity docs (managed device_id wins). */
    val deviceId: String by lazy {
        config.deviceId.ifEmpty {
            val f = File(noBackupFilesDir, "ed22-device-id")
            f.takeIf { it.exists() }?.readText()?.trim()?.takeIf { it.isNotEmpty() }
                ?: ("22web-" + java.util.UUID.randomUUID().toString().replace("-", "").take(20)).also { f.writeText(it) }
        }
    }

    /** The child using the tablet, from the Little Explorer kiosk (managed student_id when there is no kiosk). */
    val studentId: String get() = KioskLink.last.studentId.ifEmpty { config.studentId }

    private fun buildReporter() {
        reportCfg = ReportConfig(
            reportEndpoint = config.reportEndpoint, filterEndpoint = config.filterEndpoint,
            deviceToken = config.deviceToken, deviceId = deviceId, schoolId = config.schoolId,
            studentId = studentId, appVersion = BuildConfig.VERSION_NAME, platform = "android",
            keyProtection = LogKey.PROTECTION, installId = installId,
        )
        reporter = Reporter(log, reportCfg, Http::post, extraIntegrity = { mapOf("imageFilterActive" to imageFilterActive) })
    }

    /** Re-asks the kiosk who is using the tablet (off the main thread); a new child is logged and uploads are kicked. */
    fun refreshChild() {
        val before = studentId
        val s = KioskLink.refresh(this)
        if (studentId != before) {
            log.append("child_selected", mapOf("studentId" to studentId, "from" to "kiosk", "kiosk" to s.linked))
            buildReporter()
            HistorySyncWorker.kick(this)
        }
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
