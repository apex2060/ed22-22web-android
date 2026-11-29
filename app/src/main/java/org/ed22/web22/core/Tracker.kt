package org.ed22.web22.core

/**
 * Active-time measurement. Time counts while the app is in the foreground and
 * the student touched the screen within idleThresholdSec, or while audio plays.
 * Buffered in memory and flushed to the SecureLog each minute and on pause.
 */
class Tracker(
    private val log: SecureLog,
    private val categorizer: Categorizer,
    private val getActive: () -> Active?,
    private val idleThresholdSec: Int = 60,
    private val tickMs: Long = 5_000,
    private val flushMs: Long = 60_000,
    private val now: () -> Long = { System.currentTimeMillis() },
    /** Extra fields for each time entry (the chosen studentId). */
    private val extra: () -> Map<String, Any?> = { emptyMap() },
) {
    /** host of the visible page; foreground = app resumed; idleSec = seconds since last touch. */
    data class Active(val host: String, val foreground: Boolean, val idleSec: Double, val audible: Boolean)

    private val pending = LinkedHashMap<String, Double>()
    private var lastTick = now()
    private var lastFlush = now()
    private var day = log.localDate(now())

    @Synchronized
    fun tick() {
        val t = now()
        val dt = ((t - lastTick) / 1000.0).coerceIn(0.0, tickMs / 1000.0 * 3) // cap gaps (sleep)
        lastTick = t
        val today = log.localDate(t)
        if (today != day) { flush(); day = today }
        val a = getActive()
        if (a != null && a.host.isNotEmpty()) {
            val engaged = (a.foreground && a.audible) || (a.foreground && a.idleSec < idleThresholdSec)
            if (engaged) pending[a.host] = (pending[a.host] ?: 0.0) + dt
        }
        if (t - lastFlush >= flushMs) flush()
    }

    /** Called when the app returns to the foreground so background time isn't credited. */
    @Synchronized
    fun resetClock() { lastTick = now() }

    @Synchronized
    fun flush() {
        for ((host, sec) in pending) {
            if (sec < 0.5) continue
            log.append("time", mapOf("host" to host, "category" to categorizer.categorize(host), "seconds" to Math.round(sec * 10) / 10.0) + extra())
        }
        pending.clear()
        lastFlush = now()
    }
}
