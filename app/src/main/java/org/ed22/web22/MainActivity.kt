package org.ed22.web22

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.Toast
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import java.net.URLEncoder
import org.ed22.web22.core.Bookmarks
import org.ed22.web22.core.Json
import org.ed22.web22.core.Policy
import org.ed22.web22.core.SiteContext
import org.ed22.web22.core.SnapStore
import org.ed22.web22.core.Tracker
import org.ed22.web22.core.asMap
import org.ed22.web22.core.asNum

class MainActivity : AppCompatActivity() {
    private lateinit var app: Ed22App
    private lateinit var web: WebView
    private lateinit var address: EditText
    private lateinit var progress: ProgressBar
    private lateinit var cover: View
    private lateinit var timeUp: View
    /** The page the child was on when time ran out; opened again when time comes back. */
    private var resumeUrl: String? = null
    private lateinit var tracker: Tracker
    private var guard: ImageGuard? = null

    private val handler = Handler(Looper.getMainLooper())
    private val io = java.util.concurrent.Executors.newSingleThreadExecutor()
    @Volatile private var currentUrl = ""
    private var lastLogged: String? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    // window.ed22 (SiteContext): the document-start script for ed22.org pages and what it was built from (UI thread only).
    private var siteScript: ScriptHandler? = null
    private var siteCtx: Map<String, Any?>? = null
    private var siteJson: String? = null
    private val siteRefresh = Runnable { refreshSite() }
    /** Apple touch icon URL for the current page, used when it has no og:image. */
    private var touchIcon = ""
    private var resumed = false
    private var snapUrl = ""
    private var snapActiveMs = 0L
    private var lastSnapUrl = ""
    private var lastSnapAt = 0L
    private var loadedSnapRunnable: Runnable? = null

    private var ticks = 0
    private val ticker = object : Runnable {
        override fun run() {
            tracker.tick()
            if (resumed && SnapStore.canCaptureUrl(currentUrl) && cover.visibility != View.VISIBLE && timeUp.visibility != View.VISIBLE) {
                snapActiveMs += 5_000L
                if (snapActiveMs >= SnapStore.TEN_MIN_MS) {
                    snapActiveMs = 0L
                    takeSnap(currentUrl, "10m")
                }
            }
            checkGate()
            // every minute: who is using the tablet (kiosk); every 30 s while time is up, so new time opens 22 Web again soon
            if (++ticks % 12 == 0 || (timeUp.visibility == View.VISIBLE && ticks % 6 == 0)) refreshChild()
            if (ticks % 36 == 0) HistorySyncWorker.kick(this@MainActivity) // report every 3 min while in front (WorkManager's periodic minimum is 15 min)
            handler.postDelayed(this, 5_000)
        }
    }

    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data))
        fileCallback = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as Ed22App
        // No sign-in: the Little Explorer kiosk says which child is using the tablet (see KioskLink).
        WebView.setWebContentsDebuggingEnabled(app.config.allowDebugging)
        setContentView(R.layout.activity_main)

        val root = findViewById<View>(R.id.root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        web = findViewById(R.id.web)
        address = findViewById(R.id.address)
        progress = findViewById(R.id.progress)
        cover = findViewById(R.id.cover)
        timeUp = findViewById(R.id.timeUp)
        findViewById<Button>(R.id.timeUpLeave).setOnClickListener { moveTaskToBack(true) } // back to Little Explorer

        findViewById<ImageButton>(R.id.reload).setOnClickListener { web.reload(); blurAddress() }
        findViewById<ImageButton>(R.id.home).setOnClickListener { load(app.config.homepage) }
        findViewById<ImageButton>(R.id.menu).setOnClickListener { showNavMenu(it) }
        findViewById<Button>(R.id.coverBack).setOnClickListener {
            guard?.hideCover()
            if (web.canGoBack()) web.goBack() else load(app.config.homepage)
        }
        // Focused address bar takes the whole toolbar; the buttons come back on blur.
        // Reload is the one button shown only while editing the address.
        val toolButtons = listOf(R.id.home, R.id.menu).map { findViewById<View>(it) }
        val reload = findViewById<View>(R.id.reload)
        address.setOnFocusChangeListener { _, focused ->
            toolButtons.forEach { it.visibility = if (focused) View.GONE else View.VISIBLE }
            reload.visibility = if (focused) View.VISIBLE else View.GONE
            if (!focused) updateAddress(currentUrl)
        }
        address.setOnEditorActionListener { _, actionId, event ->
            val enter = event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN
            if (actionId == EditorInfo.IME_ACTION_GO || enter) {
                navigate(address.text.toString())
                blurAddress()
                true
            } else false
        }

        configureWebView()

        tracker = Tracker(
            log = app.log, categorizer = app.categorizer,
            extra = { mapOf("studentId" to app.studentId) },
            getActive = {
                val url = currentUrl
                if (!url.startsWith("http") || app.studentId.isEmpty()) null else Tracker.Active(Policy.hostOf(url))
            },
        )

        if (app.config.imageFilterEnabled) {
            val classifier = NsfwClassifier.load(this)
            if (classifier != null) {
                guard = ImageGuard(this, web, app, classifier, cover) { currentUrl }
                app.imageFilterActive = true
            } else {
                app.imageFilterActive = false
                app.log.append("filter_unavailable", mapOf("reason" to "model_missing_or_invalid"))
            }
        }

        @SuppressLint("ClickableViewAccessibility")
        web.setOnTouchListener { _, e -> if (e.action == MotionEvent.ACTION_DOWN && address.hasFocus()) blurAddress(); false }

        onBackPressedDispatcher.addCallback(this) {
            if (timeUp.visibility == View.VISIBLE) moveTaskToBack(true)
            else if (address.hasFocus()) blurAddress()
            else if (cover.visibility == View.VISIBLE) { guard?.hideCover(); if (web.canGoBack()) web.goBack() }
            else if (web.canGoBack()) { captureExitSnap(); web.goBack() }
            else moveTaskToBack(true)
        }

        if (savedInstanceState != null) web.restoreState(savedInstanceState)
        else load(intent?.data?.toString() ?: app.config.homepage)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false) // target=_blank opens in this view, so it's tracked
            javaScriptCanOpenWindowsAutomatically = false
            mediaPlaybackRequiresUserGesture = true
            safeBrowsingEnabled = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            builtInZoomControls = true
            displayZoomControls = false
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true) // needed for school sign-in (Google/Microsoft)
        installTypedText()

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                val url = request.url.toString()
                if (url != currentUrl) captureExitSnap()
                Policy.blockReason(url, app.config.policy, app.categorizer, app.gate())?.let { onBlocked(url, it); return true }
                if (app.config.enforceSafeSearch) Policy.safeSearchRedirect(url)?.let { view.loadUrl(it); return true }
                if (app.config.ed22Headless && request.method == "GET") Policy.withHeadless(url).takeIf { it != url }?.let { view.loadUrl(it); return true }
                if (app.config.youtubeRestrict.isNotEmpty() && Policy.isYouTube(url) && request.method == "GET" && !request.isRedirect) {
                    view.loadUrl(url, mapOf("YouTube-Restrict" to app.config.youtubeRestrict)); return true
                }
                return false
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                touchIcon = ""
                if (url == null) return
                Policy.blockReason(url, app.config.policy, app.categorizer, app.gate())?.let { view.stopLoading(); onBlocked(url, it); return }
                currentUrl = url
                resetSnapPage(url)
                guard?.onNavigation()
                updateAddress(url)
                // Old WebViews without document-start scripts: set window.ed22 as early as we can.
                if (siteScript == null && siteCtx != null && Policy.isEd22Page(url)) view.evaluateJavascript(SiteContext.script(siteCtx, false), null)
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                if (url == null) return
                currentUrl = url
                if (!isReload) logVisit(url)
                updateAddress(url)
                // Single-page apps (history.pushState) change the URL without onPageStarted/onPageFinished.
                if (url != snapUrl) {
                    if (SnapStore.canCaptureUrl(snapUrl) && !SnapStore.shouldSkipExit(lastSnapUrl, lastSnapAt, snapUrl, System.currentTimeMillis())) takeSnap(snapUrl, "exit")
                    resetSnapPage(url)
                    if (SnapStore.canCaptureUrl(url)) {
                        val r = Runnable { if (resumed && currentUrl == url) takeSnap(url, "loaded") }
                        loadedSnapRunnable = r
                        handler.postDelayed(r, SnapStore.SETTLE_MS)
                    }
                }
            }

            override fun onPageFinished(view: WebView, url: String?) {
                guard?.scanSoon()
                injectTypedText(view, url)
                if (url != null && Policy.isEd22Page(url)) injectSiteAuth(url)
                if (url != currentUrl) return // a single-page navigation already moved on and scheduled its own loaded snap
                cancelLoadedSnap()
                if (url != null && SnapStore.canCaptureUrl(url)) {
                    val r = Runnable { if (resumed && currentUrl == url) takeSnap(url, "loaded") }
                    loadedSnapRunnable = r
                    handler.postDelayed(r, SnapStore.SETTLE_MS)
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                recreate(); return true
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.INVISIBLE
            }
            override fun onPermissionRequest(request: PermissionRequest) = request.deny()
            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) = callback.invoke(origin, false, false)
            override fun onReceivedTouchIconUrl(view: WebView, url: String, precomposed: Boolean) {
                if (url.startsWith("https://") || url.startsWith("http://")) touchIcon = url
            }
            override fun onShowFileChooser(view: WebView, cb: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = cb
                return try { filePicker.launch(params.createIntent()); true } catch (e: Exception) { fileCallback = null; false }
            }
        }

        web.setDownloadListener { url, _, contentDisposition, mime, _ ->
            val name = URLUtil.guessFileName(url, contentDisposition, mime)
            val host = Policy.hostOf(url)
            if (!url.startsWith("http") || Policy.downloadBlocked(name, app.config.policy)) {
                app.log.append("download", mapOf("host" to host, "filename" to name, "mime" to mime, "state" to "blocked"))
                Toast.makeText(this, getString(R.string.download_blocked, name), Toast.LENGTH_LONG).show()
                return@setDownloadListener
            }
            val req = DownloadManager.Request(Uri.parse(url))
                .setMimeType(mime)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            else req.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name)
            getSystemService(DownloadManager::class.java).enqueue(req)
            app.log.append("download", mapOf("host" to host, "filename" to name, "mime" to mime, "state" to "started"))
            Toast.makeText(this, getString(R.string.download_started, name), Toast.LENGTH_SHORT).show()
        }
    }

    /** Top-right overflow menu: Back / Forward, and bookmarks for the current page. */
    private fun showNavMenu(anchor: View) {
        val menu = PopupMenu(this, anchor)
        menu.menu.add(0, 1, 0, R.string.back).isEnabled = web.canGoBack()
        menu.menu.add(0, 2, 1, R.string.forward).isEnabled = web.canGoForward()
        val page = web.url ?: ""
        val sid = app.studentId
        val canSave = Bookmarks.normalizeUrl(page).isNotEmpty() && Bookmarks.okStudent(sid)
        val saved = canSave && app.bookmarks.has(sid, page)
        menu.menu.add(0, 3, 2, if (saved) R.string.bookmark_remove else R.string.bookmark_add).isEnabled = canSave
        val sub = menu.menu.addSubMenu(0, 4, 3, R.string.bookmarks)
        val items = app.bookmarks.menuItems(sid)
        if (items.isEmpty()) sub.add(1, 5, 0, R.string.bookmarks_empty).isEnabled = false
        else items.forEachIndexed { i, b ->
            val title = (b["title"] as? String).orEmpty()
            val url = b["url"] as? String ?: ""
            sub.add(1, 100 + i, i, title.ifBlank { url }.replace('\n', ' ').take(80))
        }
        menu.setOnMenuItemClickListener {
            when (it.itemId) {
                1 -> if (web.canGoBack()) web.goBack()
                2 -> if (web.canGoForward()) web.goForward()
                3 -> toggleBookmark()
                in 100..199 -> (items.getOrNull(it.itemId - 100)?.get("url") as? String)?.let { u -> load(u) }
            }
            true
        }
        menu.show()
    }

    /** Saves the current http(s) page, or removes it when it is already bookmarked. */
    private fun toggleBookmark() {
        val page = web.url ?: return
        if (Bookmarks.normalizeUrl(page).isEmpty()) return
        val sid = app.studentId
        if (!Bookmarks.okStudent(sid)) return
        if (app.bookmarks.has(sid, page)) {
            io.execute {
                val who = app.studentId
                if (Bookmarks.okStudent(who)) app.bookmarks.remove(who, page)
                try { app.bookmarks.flush() } catch (e: Exception) { }
                refreshSite()
            }
            return
        }
        val title = web.title.orEmpty()
        val platform = touchIcon
        web.evaluateJavascript(Bookmarks.PAGE_IMAGE_JS) { raw ->
            val img = Bookmarks.imageFromJs(raw, platform)
            io.execute {
                val who = app.studentId
                if (Bookmarks.okStudent(who)) app.bookmarks.add(who, page, title, img)
                try { app.bookmarks.flush() } catch (e: Exception) { }
                refreshSite()
            }
        }
    }

    private fun blurAddress() {
        getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(address.windowToken, 0)
        address.clearFocus()
    }

    // ---------------- navigation ----------------

    private fun navigate(input: String) = load(Policy.normalizeInput(input, app.config.homepage, app.config.searchUrl))

    private fun load(target: String) {
        var url = target
        Policy.blockReason(url, app.config.policy, app.categorizer, app.gate())?.let { onBlocked(url, it); return }
        if (app.config.enforceSafeSearch) Policy.safeSearchRedirect(url)?.let { url = it }
        if (app.config.ed22Headless) url = Policy.withHeadless(url)
        if (url != currentUrl) captureExitSnap()
        if (app.config.youtubeRestrict.isNotEmpty() && Policy.isYouTube(url)) web.loadUrl(url, mapOf("YouTube-Restrict" to app.config.youtubeRestrict))
        else web.loadUrl(url)
    }


    // ---------------- typed text (assets/typed.js) ----------------

    private var typedScript: String? = null

    private fun installTypedText() {
        typedScript = try { assets.open("typed.js").bufferedReader().use { it.readText() } } catch (e: Exception) { null }
        val script = typedScript ?: return
        web.addJavascriptInterface(object {
            @JavascriptInterface
            fun post(json: String?) {
                val sid = app.studentId
                if (json == null || sid.isEmpty()) return
                val day = app.log.localDate(System.currentTimeMillis())
                val already = app.log.readSegment(day).count { it.type == "input" && it.data["studentId"] == sid }
                val row = org.ed22.web22.core.TypedText.accept(json, sid, already) ?: return
                app.log.append("input", row)
            }
        }, "web22Typed")
        val boot = "globalThis.__web22TypedSend=function(e){try{web22Typed.post(JSON.stringify(e))}catch(x){}};" + script
        typedScript = boot
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try { WebViewCompat.addDocumentStartJavaScript(web, boot, setOf("*")) } catch (e: Exception) { }
        }
    }

    private fun injectTypedText(view: WebView, url: String?) {
        if (url == null || !url.startsWith("http") || Policy.isEd22Page(url)) return
        val boot = typedScript ?: return
        view.evaluateJavascript(boot, null)
    }

    private fun onBlocked(url: String, reason: String) {
        if (reason.startsWith("time_")) { showTimeUp(url, reason); return }
        app.log.append("blocked", mapOf("url" to Policy.sanitizeForLog(url, app.config.logFullUrl), "host" to Policy.hostOf(url), "reason" to reason, "studentId" to app.studentId))
        web.loadUrl("${Policy.ASSET_PREFIX}blocked.html?u=${URLEncoder.encode(url, "UTF-8")}&r=${URLEncoder.encode(reason, "UTF-8")}")
    }

    private fun logVisit(url: String) {
        if (!url.startsWith("http")) return
        val clean = Policy.sanitizeForLog(url, app.config.logFullUrl)
        if (clean == lastLogged) return
        lastLogged = clean
        handler.removeCallbacks(siteRefresh); handler.postDelayed(siteRefresh, 1_500) // window.ed22.browser.history for the next page
        val host = Policy.hostOf(url)
        app.log.append("visit", mapOf("url" to clean, "host" to host, "category" to app.categorizer.categorize(host), "studentId" to app.studentId))
    }

    private fun updateAddress(url: String) {
        if (!address.hasFocus()) address.setText(if (url.startsWith(Policy.ASSET_PREFIX)) "" else url)
    }

    // ---------------- Ed22 sign-in on ed22.org pages ----------------

    /**
     * Signs ed22.org pages in with the explorerAuth custom token the Little Explorer kiosk gives 22 Web over
     * [KioskLink] (the same account the kiosk is signed in as), via the page's own
     * firebase.auth().signInWithCustomToken. No kiosk or not signed in = no auto sign-in. Never logged.
     */
    private fun injectSiteAuth(url: String) {
        io.execute {
            val (token, uid) = try { KioskLink.siteToken(this) } catch (e: Exception) { null } ?: return@execute
            val q = { v: String -> org.ed22.web22.core.Json.encode(v) }
            val js = """(function(){var T=${q(token)},U=${q(uid)};function go(){var f=window.firebase;if(!f||typeof f.auth!=='function')return false;
                var a=f.auth(),c=a.currentUser;if(c&&c.uid===U)return true;var s=function(){a.signInWithCustomToken(T).catch(function(){})};
                if(c)a.signOut().then(s).catch(function(){});else s();return true}
                if(go())return;var t=setInterval(function(){if(go())clearInterval(t)},80);setTimeout(function(){clearInterval(t)},20000)})();"""
            runOnUiThread { if (!isFinishing && ::web.isInitialized && Policy.isEd22Page(web.url ?: "")) web.evaluateJavascript(js, null) }
        }
    }

    /**
     * Every tick (and on resume): out of time = the full-screen Time's Up; time back = the page the child was on. A page that is open when
     * the ed22 lock turns on is blocked now (not at the next link).
     */
    private fun checkGate() {
        val gate = app.gate()
        gate.timeUp?.let { showTimeUp(currentUrl, it); return }
        hideTimeUp()
        val url = currentUrl
        if (url.startsWith("http")) Policy.blockReason(url, app.config.policy, app.categorizer, gate)?.let { onBlocked(url, it) }
    }

    /** Covers the whole app and unloads the page (stops video and sound). The toolbar, menu and bookmarks can't be reached. */
    private fun showTimeUp(url: String, reason: String) {
        findViewById<android.widget.TextView>(R.id.timeUpBody).text = org.ed22.web22.core.ChildAccess.timeUpText(reason)
        if (timeUp.visibility == View.VISIBLE) return
        app.log.append("time_up", mapOf("studentId" to app.studentId, "why" to reason))
        resumeUrl = listOf(url, web.url.orEmpty()).firstOrNull { it.startsWith("http") } ?: resumeUrl
        blurAddress()
        guard?.hideCover()
        timeUp.visibility = View.VISIBLE
        timeUp.requestFocus()
        web.stopLoading()
        web.loadUrl("about:blank")
    }

    private fun hideTimeUp() {
        if (timeUp.visibility != View.VISIBLE) return
        timeUp.visibility = View.GONE
        app.log.append("time_open", mapOf("studentId" to app.studentId))
        val back = resumeUrl ?: app.config.homepage
        resumeUrl = null
        // Step back over about:blank when it leads to that page (keeps Back history), else open it.
        val list = web.copyBackForwardList()
        val prev = if (list.currentIndex > 0) list.getItemAtIndex(list.currentIndex - 1)?.url else null
        if (web.url == "about:blank" && prev == back) web.goBack() else load(back)
    }

    private fun refreshChild() {
        io.execute {
            try { app.refreshChild() } catch (e: Exception) { }
            refreshSite()
        }
    }

    // ---------------- window.ed22 on ed22.org pages (core/SiteContext, docs/window-ed22.md) ----------------

    /** Rebuilds window.ed22 off the main thread (child, tool, last pages), then installs it for the next ed22.org page load. */
    private fun refreshSite() {
        io.execute {
            val ctx = try { app.siteContext() } catch (e: Exception) { null }
            val json = ctx?.let { Json.encode(it) }
            runOnUiThread { if (!isFinishing && !isDestroyed && ::web.isInitialized) applySite(ctx, json) }
        }
    }

    private fun applySite(ctx: Map<String, Any?>?, json: String?) {
        if (json == siteJson) return
        val childOf = { c: Map<String, Any?>? -> (c?.get("child") as? Map<*, *>)?.get("id") as? String }
        val childChanged = childOf(ctx) != childOf(siteCtx)
        siteCtx = ctx; siteJson = json
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            siteScript?.remove()
            siteScript = if (ctx == null) null else try { WebViewCompat.addDocumentStartJavaScript(web, SiteContext.script(ctx, false), SiteContext.ORIGINS) } catch (e: Exception) { null }
        }
        // The child changed (or the first answer came after the page loaded): replace it on the open page and fire ed22:ready.
        if (childChanged && Policy.isEd22Page(web.url ?: "")) web.evaluateJavascript(SiteContext.script(ctx, true), null)
    }

    // ---------------- "My time" transparency panel ----------------

    private fun fmt(sec: Double): String {
        val s = sec.toLong(); val h = s / 3600; val m = (s % 3600) / 60
        return when { h > 0 -> "${h}h ${m}m"; m > 0 -> "${m}m"; else -> "${s}s" }
    }

    private fun showMyTime() {
        tracker.flush()
        val summary = app.reporter.buildSummary(app.log.localDate(System.currentTimeMillis()))
        val stats = summary["stats"].asMap()
        val labels = mapOf(
            "education" to "Learning", "reference" to "Reference", "search" to "Search", "productivity" to "Schoolwork tools",
            "communication" to "Communication", "ai_tools" to "AI tools", "video" to "Video", "social" to "Social",
            "games" to "Games", "news" to "News", "shopping" to "Shopping", "other" to "Other",
        )
        val sb = StringBuilder()
        sb.append("Active today: ${fmt(stats["activeSeconds"].asNum())}\n\n")
        stats["byCategory"].asMap().entries.sortedByDescending { it.value.asNum() }.forEach {
            sb.append("• ${labels[it.key] ?: it.key}: ${fmt(it.value.asNum())}\n")
        }
        val top = (stats["topSites"] as? List<*>).orEmpty().take(5).map { it.asMap() }
        if (top.isNotEmpty()) {
            sb.append("\nTop sites\n")
            top.forEach { sb.append("• ${it["host"]} · ${fmt(it["seconds"].asNum())}\n") }
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.my_time_title)
            .setMessage(sb.toString())
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    // ---------------- lifecycle ----------------

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.data?.toString()?.let { load(it) }
    }

    private fun cancelLoadedSnap() {
        loadedSnapRunnable?.let { handler.removeCallbacks(it) }
        loadedSnapRunnable = null
    }

    private fun resetSnapPage(url: String) {
        cancelLoadedSnap()
        if (url != snapUrl) {
            snapUrl = url
        }
    }

    private fun takeSnap(url: String, kind: String) {
        if (cover.visibility == View.VISIBLE || timeUp.visibility == View.VISIBLE) return
        if (PageSnapper.capture(this, web, app, io, url, kind, app.studentId)) {
            lastSnapUrl = url
            lastSnapAt = System.currentTimeMillis()
        }
    }

    private fun captureExitSnap() {
        cancelLoadedSnap()
        val url = currentUrl
        if (!SnapStore.canCaptureUrl(url)) return
        if (SnapStore.shouldSkipExit(lastSnapUrl, lastSnapAt, url, System.currentTimeMillis())) return
        takeSnap(url, "exit")
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        tracker.foreground(true)
        app.refreshConfig()
        refreshChild()
        io.execute {
            try { app.bookmarks.flush() } catch (e: Exception) { }
            refreshSite()
        }
        handler.removeCallbacks(ticker)
        handler.postDelayed(ticker, 5_000)
        checkGate()
        guard?.start()
        web.onResume()
        app.streamer.onActivityResumed(web) { currentUrl }
    }

    override fun onPause() {
        captureExitSnap()
        resumed = false
        // Backgrounded or screen off: no time counts until 22 Web is in front again.
        tracker.foreground(false)
        tracker.flush()
        handler.removeCallbacks(ticker)
        HistorySyncWorker.kick(this)
        app.streamer.onActivityPaused()
        guard?.stop()
        web.onPause()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onDestroy() {
        handler.removeCallbacks(ticker)
        handler.removeCallbacks(siteRefresh)
        io.shutdownNow()
        app.streamer.onActivityDestroyed(web)
        guard?.shutdown()
        if (isFinishing) app.log.append("app_stop", emptyMap())
        web.destroy()
        super.onDestroy()
    }
}
