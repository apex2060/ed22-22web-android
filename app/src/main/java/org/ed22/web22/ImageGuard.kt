package org.ed22.web22

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.LruCache
import android.view.PixelCopy
import android.view.View
import android.webkit.WebView
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import org.ed22.web22.core.ImageFilter
import org.ed22.web22.core.Json
import org.ed22.web22.core.FilterUrls
import org.ed22.web22.core.Policy
import org.ed22.web22.core.SnapStore
import org.ed22.web22.core.asMap
import org.ed22.web22.core.asNum

/**
 * Evaluates what is on screen in the browser with the on-device NSFW model.
 *
 * Every few seconds while the browser is visible it:
 *  1. asks the page (JS) for visible <img>, <video> and <canvas> rectangles,
 *  2. copies the browser's on-screen pixels (PixelCopy, which also captures video),
 *  3. classifies each element crop plus the whole viewport on-device,
 *  4. blurs explicit elements (or covers the page if the explicit content is a
 *     background/video), logs a `filter_flag`, and queues a filterCheck report.
 *
 * Non-flagged screen pixels stay in memory and are discarded immediately. When an
 * image is flagged, the exact unblurred crop is saved locally in filesDir/flag_audit/
 * (3-day TTL) for on-demand parent review and is never auto-uploaded.
 */
class ImageGuard(
    private val activity: Activity,
    private val web: WebView,
    private val app: Ed22App,
    private val classifier: NsfwClassifier,
    private val cover: View,
    private val currentUrl: () -> String,
) {
    private data class Sample(val kind: String, val id: String?, val src: String?, val rect: Rect)

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val verdicts = LruCache<String, ImageFilter.Verdict>(1000) // dHash -> verdict
    private val scanJs: String = activity.assets.open("filter_scan.js").bufferedReader().use { it.readText() }
    @Volatile private var busy = false
    @Volatile private var generation = 0
    private var running = false
    private val periodic = object : Runnable {
        override fun run() { scan(); if (running) main.postDelayed(this, app.config.scanIntervalMs) }
    }

    fun start() { if (running) return; running = true; main.postDelayed(periodic, 800) }
    fun stop() { running = false; main.removeCallbacks(periodic) }
    fun onNavigation() { generation++; hideCover() }
    fun scanSoon(delayMs: Long = 600) { main.postDelayed({ scan() }, delayMs) }

    private fun scan() {
        if (!running || busy || cover.visibility == View.VISIBLE || web.width == 0 || web.height == 0) return
        val url = currentUrl()
        if (!url.startsWith("http")) return
        busy = true
        val gen = generation
        web.evaluateJavascript(scanJs) { result ->
            val info = try { Json.parseObject(Json.parse(result) as String) } catch (e: Exception) { emptyMap() }
            capture(info, gen, url)
        }
    }

    private fun capture(info: Map<String, Any?>, gen: Int, url: String) {
        val loc = IntArray(2).also { web.getLocationInWindow(it) }
        val src = Rect(loc[0], loc[1], loc[0] + web.width, loc[1] + web.height)
        val bmp = try { Bitmap.createBitmap(web.width, web.height, Bitmap.Config.ARGB_8888) } catch (e: OutOfMemoryError) { busy = false; return }
        try {
            PixelCopy.request(activity.window, src, bmp, { res ->
                if (res == PixelCopy.SUCCESS) worker.execute { analyze(bmp, info, gen, url) }
                else { bmp.recycle(); busy = false }
            }, main)
        } catch (e: Exception) { bmp.recycle(); busy = false }
    }

    private fun analyze(bmp: Bitmap, info: Map<String, Any?>, gen: Int, url: String) {
        val toBlur = mutableListOf<String>()
        var coverPage = false
        try {
            val vw = info["vw"].asNum().takeIf { it > 0 } ?: bmp.width.toDouble()
            val scale = bmp.width / vw
            val bounds = Rect(0, 0, bmp.width, bmp.height)
            val samples = mutableListOf(Sample("viewport", null, info["bg"] as? String, bounds)) // bg: CSS url() under the screen centre
            for (it in (info["items"] as? List<*>).orEmpty()) {
                val m = it.asMap()
                val r = Rect(
                    (m["x"].asNum() * scale).toInt(), (m["y"].asNum() * scale).toInt(),
                    ((m["x"].asNum() + m["w"].asNum()) * scale).toInt(), ((m["y"].asNum() + m["h"].asNum()) * scale).toInt(),
                )
                if (r.intersect(bounds) && r.width() >= 48 && r.height() >= 48)
                    samples += Sample(m["kind"] as? String ?: "img", m["id"] as? String, m["src"] as? String, r)
            }
            var viewportExplicit: Pair<Sample, Triple<ImageFilter.Verdict, String, Boolean>>? = null
            for (s in samples) {
                val crop = if (s.rect == bounds) bmp else Bitmap.createBitmap(bmp, s.rect.left, s.rect.top, s.rect.width(), s.rect.height())
                val hash = dHash(crop)
                val cached = verdicts.get(hash)
                val verdict = cached ?: ImageFilter.decide(classifier.classify(crop), app.config.thresholds).also { verdicts.put(hash, it) }
                if (verdict.action == ImageFilter.Action.NONE) {
                    if (crop !== bmp) crop.recycle()
                    continue
                }
                if (s.kind == "viewport") {
                    if (crop !== bmp) crop.recycle()
                    viewportExplicit = s to Triple(verdict, hash, cached == null)
                    continue
                }
                if (verdict.action == ImageFilter.Action.BLUR && s.id != null) toBlur += s.id
                if (cached == null) report(s, verdict, hash, url, crop)
                if (crop !== bmp) crop.recycle()
            }
            viewportExplicit?.let { (s, v) ->
                // Explicit content that isn't an individual element we could blur (CSS background, video, etc.).
                if (v.first.action == ImageFilter.Action.BLUR && toBlur.isEmpty()) coverPage = true
                if (v.third && toBlur.isEmpty()) report(s, v.first, v.second, url, bmp)
            }
        } catch (e: Exception) {
            // Never let the filter crash the browser.
        } finally {
            bmp.recycle()
            main.post {
                if (gen == generation) {
                    if (toBlur.isNotEmpty()) web.evaluateJavascript(blurJs(toBlur), null)
                    if (coverPage) showCover()
                }
                busy = false
            }
        }
    }

    private fun report(s: Sample, v: ImageFilter.Verdict, hash: String, url: String, crop: Bitmap) {
        if (!app.filterLimiter.allow(hash)) return
        saveAudit(crop, hash)
        val host = Policy.hostOf(url)
        val category = app.categorizer.categorize(host)
        val pageUrl = Policy.sanitizeForLog(url, app.config.logFullUrl)
        val imgSrc = s.src?.takeIf { it.startsWith("http") }?.let { Policy.sanitizeForLog(it, false) }
        val reportPage = FilterUrls.pageUrl(url) ?: pageUrl // full page URL for filterCheck
        val reportSrc = FilterUrls.imageSrc(s.src, url)    // real image URL, else the page URL, else null
        val action = if (v.action == ImageFilter.Action.BLUR) "blurred" else "reported"
        val seq = app.log.append("filter_flag", mapOf(
            "url" to pageUrl, "host" to host, "category" to category, "kind" to s.kind, "src" to imgSrc,
            "dHash" to hash, "explicit" to Math.round(v.explicit * 1000) / 1000.0,
            "suggestive" to Math.round(v.suggestive * 1000) / 1000.0, "action" to action,
        ))
        val payload = ImageFilter.buildFilterCheck(
            app.reportCfg, System.currentTimeMillis(), reportPage, host, category, s.kind, reportSrc,
            s.rect.width(), s.rect.height(), hash, v, NsfwClassifier.MODEL_NAME, seq,
        )
        FilterCheckWorker.enqueue(app, Json.encode(payload))
    }

    private fun saveAudit(bmp: Bitmap, hash: String) {
        try {
            val bytes = encodeAuditWebp(bmp) ?: return
            app.flagAudit.save(hash, bytes)
        } catch (_: Exception) {}
    }

    private fun encodeAuditWebp(bmp: Bitmap): ByteArray? {
        val fmt = if (Build.VERSION.SDK_INT >= 30) Bitmap.CompressFormat.WEBP_LOSSY
        else @Suppress("DEPRECATION") Bitmap.CompressFormat.WEBP
        val out = ByteArrayOutputStream()
        for (q in intArrayOf(85, 70, 50)) {
            out.reset()
            if (bmp.compress(fmt, q, out) && out.size() <= SnapStore.AUDIT_MAX_SINGLE_BYTES) return out.toByteArray()
        }
        val maxSide = maxOf(bmp.width, bmp.height)
        if (maxSide > 1080) {
            val scale = 1080.0 / maxSide
            val small = Bitmap.createScaledBitmap(bmp, (bmp.width * scale).toInt().coerceAtLeast(1), (bmp.height * scale).toInt().coerceAtLeast(1), true)
            try {
                for (q in intArrayOf(70, 50)) {
                    out.reset()
                    if (small.compress(fmt, q, out) && out.size() <= SnapStore.AUDIT_MAX_SINGLE_BYTES) return out.toByteArray()
                }
            } finally {
                if (small !== bmp) small.recycle()
            }
        }
        return null
    }

    private fun dHash(b: Bitmap): String {
        val small = Bitmap.createScaledBitmap(b, 9, 8, true)
        val px = IntArray(72).also { small.getPixels(it, 0, 9, 0, 0, 9, 8) }
        if (small !== b) small.recycle()
        return ImageFilter.dHash(IntArray(72) { val p = px[it]; (((p shr 16) and 0xff) * 299 + ((p shr 8) and 0xff) * 587 + (p and 0xff) * 114) / 1000 })
    }

    private fun blurJs(ids: List<String>) = """
        (function(ids){ids.forEach(function(i){
          var el=document.querySelector('[data-ed22id="'+i+'"]'); if(!el) return;
          el.dataset.ed22blur='1'; el.style.setProperty('filter','blur(40px)','important');
          if(el.tagName==='VIDEO'){try{el.pause();}catch(e){}}
        });})(${Json.encode(ids)});
    """.trimIndent()

    private fun showCover() {
        web.evaluateJavascript("document.querySelectorAll('video,audio').forEach(function(m){try{m.pause()}catch(e){}});", null)
        cover.visibility = View.VISIBLE
    }

    fun hideCover() { cover.visibility = View.GONE }

    fun shutdown() { stop(); worker.shutdown() }
}
