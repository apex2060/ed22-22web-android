package org.ed22.web22.core

import java.security.MessageDigest

/**
 * Pure protocol & state-machine logic for 22 Web's 1–2 fps viewport .webp live stream
 * over atfiliate-realtime's `generic` channel (`event` messages, maxBytes 4096, 20 msg/s).
 * No Android imports so every rule runs in JVM unit tests.
 */
object StreamPlan {
    const val M_START_STREAM = "startStream"
    const val M_STOP_STREAM = "stopStream"
    const val M_STREAM_AUDIT = "streamAudit"

    const val TARGET_W = 480
    const val FALLBACK_W = 360
    const val MAX_FRAME_BYTES = 36 * 1024
    const val MAX_CHUNK_CHARS = 3400          // keeps each `event` data JSON comfortably <= 4096 bytes
    const val MAX_EVENT_BYTES = 4096          // atfiliate-realtime generic.js event maxBytes
    const val FRAME_INTERVAL_MS = 900L        // ~1.1 fps baseline
    const val MS_PER_CHUNK = 85L              // keeps average send rate <= ~12 msg/s (server limit 20/s)
    const val MAX_DURATION_MS = 10 * 60_000L  // 10-minute safety cap
    const val WAIT_VIEWER_MS = 20_000L        // stop if no parent joins within 20 s
    const val MAX_URL_CHARS = 240
    const val AUDIT_BURST = 20
    const val AUDIT_CHUNK_DELAY_MS = 60L

    private val CHANNEL_RE = Regex("^[a-z0-9]+:generic:web22_[A-Za-z0-9_-]{6,80}$")

    fun validStart(wsUrl: String?, ticket: String?, channel: String?, origin: String?): Boolean {
        if (wsUrl.isNullOrBlank() || !wsUrl.startsWith("wss://")) return false
        if (ticket.isNullOrBlank() || !ticket.startsWith("rt1.") || ticket.length > 8192) return false
        if (channel.isNullOrBlank() || !CHANNEL_RE.matches(channel)) return false
        if (origin.isNullOrBlank() || !origin.startsWith("https://")) return false
        return true
    }

    /** Adaptive delay between frames so large frames never trip atfiliate-realtime's 20 msg/s rate limit. */
    fun nextDelayMs(chunkCount: Int): Long = maxOf(FRAME_INTERVAL_MS, chunkCount.coerceAtLeast(1) * MS_PER_CHUNK)

    /** Builds the `event` data maps for one base64-encoded WebP frame, each serialized <= [MAX_EVENT_BYTES]. */
    fun chunkFrame(
        frameId: Int,
        base64: String,
        url: String,
        w: Int,
        h: Int,
        ts: Long,
        maxChunkChars: Int = MAX_CHUNK_CHARS,
    ): List<Map<String, Any>> {
        if (base64.isEmpty()) return emptyList()
        val safeUrl = url.take(MAX_URL_CHARS)
        val total = (base64.length + maxChunkChars - 1) / maxChunkChars
        val out = ArrayList<Map<String, Any>>(total)
        for (i in 0 until total) {
            val start = i * maxChunkChars
            val end = minOf(base64.length, start + maxChunkChars)
            val chunk = base64.substring(start, end)
            val m = LinkedHashMap<String, Any>()
            m["k"] = "c"
            m["f"] = frameId
            m["i"] = i
            m["n"] = total
            m["d"] = chunk
            if (i == 0) {
                if (safeUrl.isNotEmpty()) m["url"] = safeUrl
                m["w"] = w
                m["h"] = h
                m["ts"] = ts
            }
            out.add(m)
        }
        return out
    }

    /** Delay before sending audit chunk [chunkIndex] so large images stay safely under 20 msg/s (burst 40). */
    fun auditChunkDelayMs(chunkIndex: Int): Long =
        if (chunkIndex < AUDIT_BURST) 0L else (chunkIndex - AUDIT_BURST + 1).toLong() * AUDIT_CHUNK_DELAY_MS

    /** Builds the `event` data maps for one base64-encoded flagged audit image, each serialized <= [MAX_EVENT_BYTES]. */
    fun chunkAudit(
        auditId: String,
        base64: String,
        mime: String = "image/webp",
        maxChunkChars: Int = MAX_CHUNK_CHARS,
    ): List<Map<String, Any>> {
        if (!SnapStore.validId(auditId) || base64.isEmpty()) return emptyList()
        val total = (base64.length + maxChunkChars - 1) / maxChunkChars
        val out = ArrayList<Map<String, Any>>(total)
        for (i in 0 until total) {
            val start = i * maxChunkChars
            val end = minOf(base64.length, start + maxChunkChars)
            val m = LinkedHashMap<String, Any>()
            m["k"] = "ac"
            m["id"] = auditId
            m["i"] = i
            m["n"] = total
            m["d"] = base64.substring(start, end)
            if (i == 0) m["mime"] = mime
            out.add(m)
        }
        return out
    }

    fun auditErrData(auditId: String, error: String): Map<String, Any> = mapOf(
        "k" to "ae",
        "id" to auditId,
        "err" to error,
    )

    fun statusData(state: String, reason: String = "", url: String = "", ts: Long): Map<String, Any> {
        val m = LinkedHashMap<String, Any>()
        m["k"] = "s"
        m["st"] = state
        if (reason.isNotEmpty()) m["reason"] = reason
        if (url.isNotEmpty()) m["url"] = url.take(MAX_URL_CHARS)
        m["ts"] = ts
        return m
    }

    fun eventWire(channel: String, data: Map<String, Any>): String = Json.encode(
        mapOf(
            "op" to "msg",
            "channel" to channel,
            "type" to "event",
            "data" to data,
        )
    )

    fun authWire(ticket: String): String = Json.encode(mapOf("op" to "auth", "ticket" to ticket))
    fun joinWire(channel: String): String = Json.encode(mapOf("op" to "join", "channel" to channel))
    fun leaveWire(channel: String): String = Json.encode(mapOf("op" to "leave", "channel" to channel))

    /** Parses an incoming server JSON frame to extract presence viewer count or stop request. */
    sealed class ServerEvent {
        data class Ready(val uid: String) : ServerEvent()
        data class Joined(val selfUid: String, val otherViewers: Int) : ServerEvent()
        data class Presence(val otherViewers: Int) : ServerEvent()
        object StopRequested : ServerEvent()
        data class AuditAck(val id: String) : ServerEvent()
        data class Error(val code: String, val message: String) : ServerEvent()
        object Ignore : ServerEvent()
    }

    @Suppress("UNCHECKED_CAST")
    fun parseServerFrame(text: String, selfUid: String): ServerEvent {
        val obj = try { Json.parse(text) as? Map<String, Any?> } catch (_: Exception) { null } ?: return ServerEvent.Ignore
        return when (obj["op"] as? String) {
            "ready" -> ServerEvent.Ready((obj["uid"] as? String).orEmpty())
            "joined" -> {
                val self = (obj["self"] as? Map<String, Any?>)?.get("uid") as? String ?: selfUid
                val others = countOthers(obj["presence"] as? List<Any?>, self)
                ServerEvent.Joined(self, others)
            }
            "presence" -> ServerEvent.Presence(countOthers(obj["presence"] as? List<Any?>, selfUid))
            "msg" -> {
                val data = obj["data"] as? Map<String, Any?>
                when (data?.get("k")) {
                    "stop" -> ServerEvent.StopRequested
                    "ack" -> ServerEvent.AuditAck((data["id"] as? String).orEmpty())
                    else -> ServerEvent.Ignore
                }
            }
            "error" -> ServerEvent.Error(
                (obj["code"] as? String).orEmpty(),
                (obj["message"] as? String).orEmpty(),
            )
            else -> ServerEvent.Ignore
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun countOthers(list: List<Any?>?, selfUid: String): Int {
        if (list == null) return 0
        var n = 0
        for (item in list) {
            val uid = (item as? Map<String, Any?>)?.get("uid") as? String ?: continue
            if (uid != selfUid) n++
        }
        return n
    }

    /** Skips identical frames so static pages send 0 msg/s. */
    class FrameDeduper {
        private var lastHash: String? = null
        private var lastUrl: String? = null

        fun isDuplicate(bytes: ByteArray, url: String): Boolean {
            val h = sha256(bytes)
            if (h == lastHash && url == lastUrl) return true
            lastHash = h
            lastUrl = url
            return false
        }

        fun reset() {
            lastHash = null
            lastUrl = null
        }

        private fun sha256(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    }

    /** Auto-stop state machine: max duration, viewer leave, or no viewer joined in time. */
    class StreamSession(
        val startedAtMs: Long,
        private val maxDurationMs: Long = MAX_DURATION_MS,
        private val waitViewerMs: Long = WAIT_VIEWER_MS,
    ) {
        var viewerSeen: Boolean = false
            private set
        var viewerCount: Int = 0
            private set

        /** Updates viewer count from joined/presence. Returns stop reason if stream should end, else null. */
        fun onViewers(otherViewers: Int): String? {
            viewerCount = otherViewers.coerceAtLeast(0)
            if (viewerCount > 0) {
                viewerSeen = true
                return null
            }
            return if (viewerSeen) "viewer_left" else null
        }

        /** Periodic check; returns stop reason if expired or nobody joined in time, else null. */
        fun checkTimeout(nowMs: Long): String? {
            if (nowMs - startedAtMs >= maxDurationMs) return "max_duration"
            if (!viewerSeen && nowMs - startedAtMs >= waitViewerMs) return "no_viewer"
            return null
        }
    }
}
