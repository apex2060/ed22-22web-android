package org.ed22.web22.core

/**
 * Foreground-time measurement (Ryan, Dec 23 2026: only active foreground time counts). Time counts while 22 Web is in front
 * ([foreground]) with a child chosen; nothing counts while it is backgrounded or the screen is off. [getActive] returns null when
 * no child is chosen or there is no page, and nothing counts then. Gaps over three ticks (sleep) are capped.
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
    private var foreground = true

    /** MainActivity onResume (true) / onPause (false): the time up to the change is counted as before it. */
    @Synchronized
    fun foreground(on: Boolean) {
        tick()
        foreground = on
    }

    @Synchronized
    fun tick() {
        val t = now()
        val dt = ((t - lastTick) / 1000.0).coerceIn(0.0, tickMs / 1000.0 * 3) // cap gaps (sleep)
        lastTick = t
        val today = log.localDate(t)
        if (today != day) { flush(); day = today }
        val a = if (foreground) getActive() else null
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
