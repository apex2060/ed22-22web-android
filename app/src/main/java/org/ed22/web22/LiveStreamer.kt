package org.ed22.web22

import android.graphics.Bitmap
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.graphics.Rect
import android.view.PixelCopy
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.WebView
import java.io.ByteArrayOutputStream
import java.lang.ref.WeakReference
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.ed22.web22.core.Policy
import org.ed22.web22.core.SnapStore
import org.ed22.web22.core.StreamPlan

/**
 * 1–2 fps viewport-only .webp live streamer over atfiliate-realtime WebSocket.
 * Captures ONLY 22 Web's own WebView viewport (zero MediaProjection / extra permissions).
 */
class LiveStreamer(private val app: Ed22App) {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "web22-stream").apply { isDaemon = true } }
    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val genSeq = AtomicInteger(0)
    private val frameSeq = AtomicInteger(0)

    private var webRef: WeakReference<WebView>? = null
    private var activityRef: WeakReference<Activity>? = null
    private var copying = false
    private var urlProvider: (() -> String)? = null
    @Volatile private var foreground = false

    private var ws: WebSocket? = null
    private var channel: String = ""
    private var selfUid: String = ""
    private var joined = false
    private var activeGen = 0
    private var session: StreamPlan.StreamSession? = null
    private val deduper = StreamPlan.FrameDeduper()

    private val captureTick = Runnable { captureOnce() }

    fun onActivityResumed(web: WebView, currentUrl: () -> String) {
        main.post {
            webRef = WeakReference(web)
            activityRef = activityOf(web.context)?.let { WeakReference(it) }
            urlProvider = currentUrl
            foreground = true
            if (joined && activeGen > 0) {
                deduper.reset()
                sendStatus("resumed", "", cleanCurrentUrl())
                scheduleNext(150L)
            }
        }
    }

    fun onActivityPaused() {
        main.post {
            foreground = false
            main.removeCallbacks(captureTick)
            if (joined && activeGen > 0) {
                sendStatus("paused", "background", cleanCurrentUrl())
            }
        }
    }

    fun onActivityDestroyed(web: WebView) {
        main.post {
            if (webRef?.get() === web) {
                webRef = null
                activityRef = null
                urlProvider = null
                foreground = false
                main.removeCallbacks(captureTick)
            }
        }
    }

    fun start(wsUrl: String, ticket: String, ch: String, origin: String): Boolean {
        if (!StreamPlan.validStart(wsUrl, ticket, ch, origin)) return false
        main.post {
            stopInternal("replaced", sendEnded = false)
            val gen = genSeq.incrementAndGet()
            activeGen = gen
            channel = ch
            selfUid = ""
            joined = false
            deduper.reset()
            session = StreamPlan.StreamSession(System.currentTimeMillis())

            val req = Request.Builder()
                .url(wsUrl)
                .header("Origin", origin)
                .build()
            ws = http.newWebSocket(req, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (gen != activeGen) { webSocket.close(1000, "stale"); return }
                    webSocket.send(StreamPlan.authWire(ticket))
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    main.post {
                        if (gen != activeGen) return@post
                        handleServerMessage(webSocket, text)
                    }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    main.post { if (gen == activeGen) stopInternal("ws_closed", sendEnded = false) }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    main.post { if (gen == activeGen) stopInternal("ws_error", sendEnded = false) }
                }
            })
            // Guard against hanging before joined/viewer arrives
            scheduleNext(StreamPlan.FRAME_INTERVAL_MS)
        }
        return true
    }

    fun stop(reason: String = "stopped") {
        main.post { stopInternal(reason, sendEnded = true) }
    }

    /**
     * Streams one locally saved flagged audit image on demand over atfiliate-realtime.
     * Uses an isolated one-shot WebSocket so it never touches Firestore or disturbs live streaming.
     */
    fun sendAuditImage(auditId: String, wsUrl: String, ticket: String, ch: String, origin: String): Boolean {
        if (!SnapStore.validId(auditId) || !StreamPlan.validStart(wsUrl, ticket, ch, origin)) return false
        worker.execute {
            val bytes = app.flagAudit.read(auditId)
            val b64 = bytes?.let { Base64.encodeToString(it, Base64.NO_WRAP) }
            val chunks = if (b64 != null) StreamPlan.chunkAudit(auditId, b64) else emptyList()
            val req = Request.Builder().url(wsUrl).header("Origin", origin).build()
            var done = false
            var uid = ""
            var sockRef: WebSocket? = null
            val pending = mutableListOf<Runnable>()
            fun finish(reason: String, sendLeave: Boolean) {
                if (done) return
                done = true
                pending.forEach { main.removeCallbacks(it) }
                pending.clear()
                val s = sockRef
                sockRef = null
                if (s != null) {
                    if (sendLeave) runCatching { s.send(StreamPlan.leaveWire(ch)) }
                    runCatching { s.close(1000, reason.take(60)) }
                }
            }
            val guard = Runnable { finish("timeout", sendLeave = false) }
            pending += guard
            main.postDelayed(guard, 15_000L)
            sockRef = http.newWebSocket(req, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (done) { webSocket.close(1000, "done"); return }
                    webSocket.send(StreamPlan.authWire(ticket))
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    main.post {
                        if (done) return@post
                        when (val ev = StreamPlan.parseServerFrame(text, uid)) {
                            is StreamPlan.ServerEvent.Ready -> {
                                uid = ev.uid
                                webSocket.send(StreamPlan.joinWire(ch))
                            }
                            is StreamPlan.ServerEvent.Joined -> {
                                uid = ev.selfUid
                                if (chunks.isEmpty()) {
                                    webSocket.send(StreamPlan.eventWire(ch, StreamPlan.auditErrData(auditId, "not_found")))
                                    val closeTask = Runnable { finish("not_found", sendLeave = true) }
                                    pending += closeTask
                                    main.postDelayed(closeTask, 200L)
                                    return@post
                                }
                                var maxDelay = 0L
                                chunks.forEachIndexed { idx, data ->
                                    val delay = StreamPlan.auditChunkDelayMs(idx)
                                    if (delay > maxDelay) maxDelay = delay
                                    val wire = StreamPlan.eventWire(ch, data)
                                    if (delay == 0L) {
                                        webSocket.send(wire)
                                    } else {
                                        val r = Runnable { if (!done) webSocket.send(wire) }
                                        pending += r
                                        main.postDelayed(r, delay)
                                    }
                                }
                                val closeTask = Runnable { finish("sent", sendLeave = true) }
                                pending += closeTask
                                main.postDelayed(closeTask, maxDelay + 2_500L)
                            }
                            is StreamPlan.ServerEvent.AuditAck -> {
                                if (ev.id == auditId) finish("ack", sendLeave = true)
                            }
                            is StreamPlan.ServerEvent.Error -> finish("err", sendLeave = false)
                            else -> {}
                        }
                    }
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    main.post { finish("closed", sendLeave = false) }
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    main.post { finish("failure", sendLeave = false) }
                }
            })
        }
        return true
    }

    private fun handleServerMessage(webSocket: WebSocket, text: String) {
        when (val ev = StreamPlan.parseServerFrame(text, selfUid)) {
            is StreamPlan.ServerEvent.Ready -> {
                selfUid = ev.uid
                webSocket.send(StreamPlan.joinWire(channel))
            }
            is StreamPlan.ServerEvent.Joined -> {
                selfUid = ev.selfUid
                joined = true
                val stopWhy = session?.onViewers(ev.otherViewers)
                if (stopWhy != null) {
                    stopInternal(stopWhy, sendEnded = true)
                    return
                }
                if (foreground) {
                    sendStatus("resumed", "", cleanCurrentUrl())
                    scheduleNext(100L)
                } else {
                    sendStatus("paused", "background", cleanCurrentUrl())
                }
            }
            is StreamPlan.ServerEvent.Presence -> {
                val stopWhy = session?.onViewers(ev.otherViewers)
                if (stopWhy != null) stopInternal(stopWhy, sendEnded = true)
            }
            StreamPlan.ServerEvent.StopRequested -> stopInternal("viewer_stop", sendEnded = true)
            is StreamPlan.ServerEvent.Error -> {
                if (ev.code == "unauthorized" || ev.code == "forbidden" || ev.code == "expired") {
                    stopInternal(ev.code, sendEnded = false)
                }
            }
            is StreamPlan.ServerEvent.AuditAck, StreamPlan.ServerEvent.Ignore -> Unit
        }
    }

    private fun scheduleNext(delayMs: Long) {
        main.removeCallbacks(captureTick)
        if (activeGen > 0) main.postDelayed(captureTick, delayMs)
    }

    private fun captureOnce() {
        val gen = activeGen
        val sock = ws ?: return
        val sess = session ?: return
        val now = System.currentTimeMillis()
        val timeoutWhy = sess.checkTimeout(now)
        if (timeoutWhy != null) {
            stopInternal(timeoutWhy, sendEnded = true)
            return
        }
        if (!joined || !foreground) {
            scheduleNext(StreamPlan.FRAME_INTERVAL_MS)
            return
        }
        val web = webRef?.get()
        if (web == null || web.width <= 0 || web.height <= 0) {
            scheduleNext(StreamPlan.FRAME_INTERVAL_MS)
            return
        }
        val activity = activityRef?.get()
        if (copying || activity == null || activity.isFinishing || activity.isDestroyed || !web.isAttachedToWindow) {
            scheduleNext(StreamPlan.FRAME_INTERVAL_MS)
            return
        }
        val viewW = web.width
        val viewH = web.height
        val loc = IntArray(2).also { web.getLocationInWindow(it) }
        val src = Rect(loc[0], loc[1], loc[0] + viewW, loc[1] + viewH)
        val bmp = try {
            Bitmap.createBitmap(viewW, viewH, Bitmap.Config.ARGB_8888)
        } catch (_: OutOfMemoryError) {
            scheduleNext(StreamPlan.FRAME_INTERVAL_MS * 2)
            return
        }
        copying = true
        try {
            PixelCopy.request(activity.window, src, bmp, { res ->
                copying = false
                if (res != PixelCopy.SUCCESS || gen != activeGen) {
                    bmp.recycle()
                    if (gen == activeGen) scheduleNext(StreamPlan.FRAME_INTERVAL_MS)
                    return@request
                }
                sendFrame(bmp, gen, sock)
            }, main)
        } catch (_: Exception) {
            copying = false
            bmp.recycle()
            scheduleNext(StreamPlan.FRAME_INTERVAL_MS)
        }
    }

    private fun sendFrame(bmp: Bitmap, gen: Int, sock: WebSocket) {
        val scale = if (bmp.width > StreamPlan.TARGET_W) StreamPlan.TARGET_W.toFloat() / bmp.width else 1f
        val outW = (bmp.width * scale).toInt().coerceAtLeast(1)
        val outH = (bmp.height * scale).toInt().coerceAtLeast(1)
        val cleanUrl = cleanCurrentUrl()
        val ch = channel
        val fid = frameSeq.incrementAndGet()
        worker.execute {
            var nextMs = StreamPlan.FRAME_INTERVAL_MS
            try {
                if (gen != activeGen) return@execute
                val frame = if (scale < 1f) Bitmap.createScaledBitmap(bmp, outW, outH, true) else bmp
                val bytes = try { encodeViewportWebp(frame) } finally { if (frame !== bmp) frame.recycle() }
                if (bytes == null) return@execute
                if (deduper.isDuplicate(bytes, cleanUrl)) return@execute
                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                val chunks = StreamPlan.chunkFrame(fid, b64, cleanUrl, outW, outH, System.currentTimeMillis())
                for (chunk in chunks) {
                    if (gen != activeGen) return@execute
                    sock.send(StreamPlan.eventWire(ch, chunk))
                }
                nextMs = StreamPlan.nextDelayMs(chunks.size)
            } finally {
                bmp.recycle()
                main.post { if (gen == activeGen) scheduleNext(nextMs) }
            }
        }
    }

    private fun encodeViewportWebp(bmp: Bitmap): ByteArray? {
        val fmt = if (Build.VERSION.SDK_INT >= 30) Bitmap.CompressFormat.WEBP_LOSSY
        else @Suppress("DEPRECATION") Bitmap.CompressFormat.WEBP
        val out = ByteArrayOutputStream()
        for (q in intArrayOf(58, 42, 28)) {
            out.reset()
            if (!bmp.compress(fmt, q, out)) return null
            if (out.size() <= StreamPlan.MAX_FRAME_BYTES) return out.toByteArray()
        }
        if (bmp.width > StreamPlan.FALLBACK_W) {
            val h = (bmp.height * (StreamPlan.FALLBACK_W.toFloat() / bmp.width)).toInt().coerceAtLeast(1)
            val small = Bitmap.createScaledBitmap(bmp, StreamPlan.FALLBACK_W, h, true)
            try {
                out.reset()
                if (small.compress(fmt, 28, out) && out.size() <= StreamPlan.MAX_FRAME_BYTES) {
                    return out.toByteArray()
                }
            } finally {
                small.recycle()
            }
        }
        return null
    }

    private fun sendStatus(state: String, reason: String, url: String) {
        val sock = ws ?: return
        if (!joined || channel.isEmpty()) return
        sock.send(StreamPlan.eventWire(channel, StreamPlan.statusData(state, reason, url, System.currentTimeMillis())))
    }

    private fun cleanCurrentUrl(): String {
        val raw = urlProvider?.invoke().orEmpty()
        return if (raw.startsWith("http://", true) || raw.startsWith("https://", true)) {
            Policy.sanitizeForLog(raw, app.config.logFullUrl)
        } else ""
    }

    private fun stopInternal(reason: String, sendEnded: Boolean) {
        main.removeCallbacks(captureTick)
        val sock = ws
        val ch = channel
        val wasJoined = joined
        activeGen = 0
        joined = false
        ws = null
        channel = ""
        selfUid = ""
        session = null
        deduper.reset()
        if (sock != null) {
            if (sendEnded && wasJoined && ch.isNotEmpty()) {
                runCatching {
                    sock.send(StreamPlan.eventWire(ch, StreamPlan.statusData("ended", reason, "", System.currentTimeMillis())))
                    sock.send(StreamPlan.leaveWire(ch))
                }
            }
            runCatching { sock.close(1000, reason.take(60)) }
        }
    }

    private fun activityOf(ctx: Context): Activity? {
        var c = ctx
        while (c is ContextWrapper) {
            if (c is Activity) return c
            c = c.baseContext
        }
        return null
    }
}
