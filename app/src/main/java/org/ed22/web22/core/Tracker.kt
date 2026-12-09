package org.ed22.web22.core

/**
 * Open-time measurement (Ryan, Dec 9, same as Windows). Every moment the app is open with a child chosen counts: foreground or
 * background, screen idle or not, media playing or not (a movie left playing is use). [getActive] returns null when no child is
 * chosen or there is no page, and nothing counts then; a closed app doesn't tick. Gaps over three ticks (sleep) are capped.
 * Buffered in memory and flushed to the SecureLog each minute and on pause.
 */
class Tracker(
    private val log: SecureLog,
    private val categorizer: Categorizer,
    private val getActive: () -> Active?,
    private val tickMs: Long = 5_000,
    private val flushMs: Long = 60_000,
    private val now: () -> Long = { System.currentTimeMillis() },
    /** Extra fields for each time entry (the chosen studentId). */
    private val extra: () -> Map<String, Any?> = { emptyMap() },
) {
    /** host of the current page. */
    data class Active(val host: String)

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
        if (a != null && a.host.isNotEmpty()) pending[a.host] = (pending[a.host] ?: 0.0) + dt
        if (t - lastFlush >= flushMs) flush()
    }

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
