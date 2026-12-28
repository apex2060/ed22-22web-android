package org.ed22.web22

import android.app.Application
import android.os.Build
import android.os.SystemClock
import android.webkit.WebView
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
import org.ed22.web22.core.SnapStore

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
    lateinit var bookmarks: org.ed22.web22.core.BookmarkStore
        private set
    lateinit var snaps: SnapStore
        private set
    lateinit var flagAudit: SnapStore
        private set
    lateinit var streamer: LiveStreamer
        private set
    /** Parent uid from the kiosk site token, once we have seen it. */
    @Volatile var parentUid: String = ""
        private set
    private data class BookmarkJwt(val token: String, val uid: String, val exp: Long)
    @Volatile private var bookmarkJwt: BookmarkJwt? = null
    /** Per log chain random id (see ReportConfig.installId); lives in the log folder so it is renewed with it. */
    lateinit var installId: String
        private set
    val filterLimiter = FilterRateLimiter(maxPerHour = 30)
    @Volatile var imageFilterActive = false

    override fun onCreate() {
        super.onCreate()
        WebView.enableSlowWholeDocumentDraw()
        snaps = SnapStore(File(filesDir, "snapshots")).also { it.prune() }
        flagAudit = SnapStore(File(filesDir, "flag_audit"), maxBytes = SnapStore.AUDIT_MAX_BYTES, maxSingleBytes = SnapStore.AUDIT_MAX_SINGLE_BYTES, maxFiles = SnapStore.AUDIT_MAX_FILES).also { it.prune() }
        streamer = LiveStreamer(this)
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
        bookmarks = org.ed22.web22.core.BookmarkStore(
            file = File(noBackupFilesDir, "ed22-bookmarks.json"),
            token = { bookmarkToken() },
            put = { t, path, doc -> BookmarkClient.put(t, path, doc) },
            delete = { t, path -> BookmarkClient.delete(t, path) },
            list = { t, sid -> BookmarkClient.list(t, sid) },
            currentStudent = { studentId },
            parentUid = { ensureParentUid() },
            familyLinks = { t, uid -> BookmarkClient.familyLinks(t, uid) },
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
            try { bookmarks.flush() } catch (e: Exception) { }
        }
    }

    // ---------------- window.ed22 on ed22.org pages (core/SiteContext, docs/window-ed22.md) ----------------

    private data class SiteInfo(val sid: String, val name: String, val tool: Map<String, Any?>?, val uid: String, val at: Long)
    @Volatile private var siteInfo: SiteInfo? = null
    /** lockToEd22 for one child (the last answer; kept when a refresh fails). */
    @Volatile private var lock: Pair<String, Boolean>? = null
    /** web22BookmarksOnly for one child (the last answer; kept when a refresh fails). */
    @Volatile private var bookmarksOnly: Pair<String, Boolean>? = null

    /**
     * What the parent set that 22 Web enforces itself: lockToEd22 (off unless the parent turned it on, read from students/{sid}.appAccess
     * with the parent's token, refreshed with [site]) and time up (Little Explorer's access for this tool, counted down between refreshes).
     */
    fun gate(): org.ed22.web22.core.Gate {
        val sid = studentId
        val info = siteInfo?.takeIf { it.sid == sid }
        return org.ed22.web22.core.Gate(
            lockEd22 = lock?.let { it.first == sid && it.second } == true,
            timeUp = info?.let { org.ed22.web22.core.ChildAccess.timeUp(it.tool, SystemClock.elapsedRealtime() - it.at) },
            bookmarksOnly = bookmarksOnly?.let { it.first == sid && it.second } == true,
            bookmarkHosts = bookmarks.hosts(sid),
        )
    }

    private fun refreshLock(sid: String) {
        val token = bookmarkToken() ?: return
        val doc = BookmarkClient.student(token, sid) ?: return
        lock = sid to org.ed22.web22.core.ChildAccess.lockFromStudentDoc(doc)
        bookmarksOnly = sid to org.ed22.web22.core.ChildAccess.bookmarksOnlyFromStudentDoc(doc)
    }

    /**
     * The child's name + 22 Web tool from Little Explorer (getCurrentChild / getToolInstance) and the parent's uid (the site token
     * hand-off), cached 5 minutes per child. Off the main thread.
     */
    private fun site(): SiteInfo? {
        val sid = studentId
        if (sid.isEmpty()) return null
        // Refresh every 5 minutes, every 30 s while out of time (so extra time from a parent opens it again soon).
        siteInfo?.let {
            val age = SystemClock.elapsedRealtime() - it.at
            val ttl = if (org.ed22.web22.core.ChildAccess.timeUp(it.tool, age) != null) 30_000L else 5 * 60_000L
            if (it.sid == sid && age < ttl) return it
        }
        val asked = SystemClock.elapsedRealtime() // leftMs is as of now, not as of when the slower calls below finish
        val child = KioskLink.request(this, "getCurrentChild")
        val name = (child?.get("studentId") as? String)?.takeIf { it == sid }?.let { child["name"] as? String }.orEmpty()
        val answer = KioskLink.request(this, "getToolInstance", mapOf("studentId" to sid))
        // No answer (Little Explorer busy, restarting): keep what we knew, a failed ask must not lift Time's Up or drop the countdown.
        if (answer == null) siteInfo?.takeIf { it.sid == sid }?.let { return it }
        val tool = org.ed22.web22.core.SiteContext.tool(answer)
        val uid = try { KioskLink.siteToken(this)?.second } catch (e: Exception) { null }.orEmpty()
        if (uid.isNotEmpty()) parentUid = uid
        try { refreshLock(sid) } catch (e: Exception) { }
        return SiteInfo(sid, name, tool, uid, asked).also { siteInfo = it }
    }

    /** window.ed22 for the current child (null = none). Reads the local log and may ask the kiosk: off the main thread. */
    fun siteContext(): Map<String, Any?>? {
        val info = site() ?: return null
        val today = log.localDate(System.currentTimeMillis())
        val dates = log.listSegmentDates().filter { it <= today }.takeLast(3).reversed()
        val entries = ArrayList<SecureLog.Entry>()
        for (d in dates) {
            entries += log.readSegment(d).filter { it.type == "visit" }
            if (entries.count { it.data["studentId"] == info.sid } >= org.ed22.web22.core.SiteContext.HISTORY_MAX) break
        }
        return org.ed22.web22.core.SiteContext.build(info.uid, info.sid, info.name, info.tool, BuildConfig.VERSION_NAME,
            org.ed22.web22.core.SiteContext.history(entries, info.sid),
            bookmarks.publicList(info.sid))
    }

    /** Parent uid from the kiosk, remembered so bookmarks can be shown before the next site-token call. */
    fun ensureParentUid(): String {
        if (parentUid.isNotEmpty()) return parentUid
        val u = try { KioskLink.siteToken(this)?.second } catch (e: Exception) { null }.orEmpty()
        if (u.isNotEmpty()) parentUid = u
        return parentUid
    }

    /**
     * ID token for the child's bookmark collection. Exchanges the kiosk's explorerAuth custom token
     * (the signed-in parent). The write stays on that parent's credentials.
     * Null when the kiosk has no token (offline queue keeps the local copy). Never logged.
     */
    private fun bookmarkToken(): String? {
        val now = System.currentTimeMillis()
        val site = try { KioskLink.siteToken(this) } catch (e: Exception) { null } ?: return null
        if (site.second.isNotEmpty()) parentUid = site.second
        bookmarkJwt?.let { if (it.uid == site.second && it.exp > now + 60_000) return it.token }
        val exchanged = try { BookmarkClient.exchange(site.first) } catch (e: Exception) { null } ?: return null
        bookmarkJwt = BookmarkJwt(exchanged.first, site.second, now + exchanged.second)
        return exchanged.first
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
