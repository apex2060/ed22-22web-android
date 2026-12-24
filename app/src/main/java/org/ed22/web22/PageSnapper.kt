package org.ed22.web22

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.Build
import android.webkit.WebView
import java.io.ByteArrayOutputStream
import java.util.concurrent.ExecutorService
import org.ed22.web22.core.Policy
import org.ed22.web22.core.SnapStore

/**
 * Full-page compressed WebP capture for 22 Web's WebView.
 * Renders the document onto an RGB_565 bitmap scaled to <=720px wide and <=4500px tall on the main thread,
 * then compresses to WebP and saves via [SnapStore] + logs a "snap" entry on [io].
 */
object PageSnapper {
    const val TARGET_W = 720
    const val MAX_H = 4500
    private val QUALITIES = intArrayOf(72, 50, 35)

    fun capture(
        web: WebView,
        app: Ed22App,
        io: ExecutorService,
        rawUrl: String,
        kind: String,
        studentId: String,
    ): Boolean {
        if (kind !in SnapStore.KINDS || studentId.isEmpty() || !SnapStore.canCaptureUrl(rawUrl)) return false
        val viewW = web.width
        val viewH = web.height
        if (viewW <= 0 || viewH <= 0) return false
        @Suppress("DEPRECATION")
        val contentH = (web.contentHeight * web.scale).toInt().coerceAtLeast(viewH)
        val scale = if (viewW > TARGET_W) TARGET_W.toFloat() / viewW else 1f
        val outW = (viewW * scale).toInt().coerceAtLeast(1)
        val outH = (contentH * scale).toInt().coerceIn(1, MAX_H)

        val bmp = try {
            Bitmap.createBitmap(outW, outH, Bitmap.Config.RGB_565)
        } catch (e: OutOfMemoryError) {
            return false
        }
        try {
            val canvas = Canvas(bmp)
            canvas.drawColor(Color.WHITE)
            canvas.scale(scale, scale)
            canvas.translate(web.scrollX.toFloat(), web.scrollY.toFloat())
            web.draw(canvas)
        } catch (e: Exception) {
            bmp.recycle()
            return false
        }

        val cleanUrl = Policy.sanitizeForLog(rawUrl, app.config.logFullUrl)
        val host = Policy.hostOf(rawUrl)
        val id = SnapStore.newId()
        val at = System.currentTimeMillis()
        io.execute {
            try {
                val bytes = encodeWebp(bmp) ?: return@execute
                if (app.snaps.save(id, bytes, at)) {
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
