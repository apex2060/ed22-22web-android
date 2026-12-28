package org.ed22.web22

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.webkit.WebView
import java.io.ByteArrayOutputStream
import java.util.concurrent.ExecutorService
import org.ed22.web22.core.Policy
import org.ed22.web22.core.SnapStore

/**
 * Viewport WebP snapshot for 22 Web.
 * Copies the WebView's on-screen pixels from the activity window (PixelCopy, same as ImageGuard; web.draw()
 * renders blank on hardware-accelerated WebViews), scales to <=720px wide, then compresses to WebP and
 * saves via [SnapStore] + logs a "snap" entry on [io].
 */
object PageSnapper {
    const val TARGET_W = 720
    private val QUALITIES = intArrayOf(72, 50, 35)
    private val main = Handler(Looper.getMainLooper())

    fun capture(
        activity: Activity,
        web: WebView,
        app: Ed22App,
        io: ExecutorService,
        rawUrl: String,
        kind: String,
        studentId: String,
    ): Boolean {
        if (kind !in SnapStore.KINDS || studentId.isEmpty() || !SnapStore.canCaptureUrl(rawUrl)) return false
        if (activity.isFinishing || activity.isDestroyed || !web.isAttachedToWindow) return false
        val viewW = web.width
        val viewH = web.height
        if (viewW <= 0 || viewH <= 0) return false
        val loc = IntArray(2).also { web.getLocationInWindow(it) }
        val src = Rect(loc[0], loc[1], loc[0] + viewW, loc[1] + viewH)
        val bmp = try {
            Bitmap.createBitmap(viewW, viewH, Bitmap.Config.ARGB_8888)
        } catch (e: OutOfMemoryError) {
            return false
        }

        val cleanUrl = Policy.sanitizeForLog(rawUrl, app.config.logFullUrl)
        val host = Policy.hostOf(rawUrl)
        val id = SnapStore.newId()
        val at = System.currentTimeMillis()
        try {
            PixelCopy.request(activity.window, src, bmp, { res ->
                if (res != PixelCopy.SUCCESS) {
                    bmp.recycle()
                    return@request
                }
                try {
                    io.execute {
                        try {
                            val scale = if (bmp.width > TARGET_W) TARGET_W.toFloat() / bmp.width else 1f
                            val out = if (scale < 1f) Bitmap.createScaledBitmap(bmp, TARGET_W, (bmp.height * scale).toInt().coerceAtLeast(1), true) else bmp
                            val bytes = try { encodeWebp(out) } finally { if (out !== bmp) out.recycle() }
                            if (bytes != null && app.snaps.save(id, bytes, at)) {
                                app.log.append("snap", mapOf(
                                    "id" to id,
                                    "kind" to kind,
                                    "url" to cleanUrl,
                                    "host" to host,
                                    "studentId" to studentId,
                                ))
                            }
                        } finally {
                            bmp.recycle()
                        }
                    }
                } catch (e: java.util.concurrent.RejectedExecutionException) {
                    bmp.recycle() // activity destroyed, io shut down
                }
            }, main)
        } catch (e: Exception) {
            bmp.recycle()
            return false
        }
        return true
    }

    private fun encodeWebp(bmp: Bitmap): ByteArray? {
        val fmt = if (Build.VERSION.SDK_INT >= 30) Bitmap.CompressFormat.WEBP_LOSSY
        else @Suppress("DEPRECATION") Bitmap.CompressFormat.WEBP
        val out = ByteArrayOutputStream()
        for (q in QUALITIES) {
            out.reset()
            if (!bmp.compress(fmt, q, out)) return null
            if (out.size() <= SnapStore.MAX_SINGLE_BYTES) return out.toByteArray()
        }
        return null
    }
}
