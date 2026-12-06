package org.ed22.web22

import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import java.security.MessageDigest
import org.ed22.web22.core.HistorySync

/**
 * The link to the Little Explorer kiosk (org.ed22.kiosk), which is signed in to Ed22 and knows which
 * child is using the tablet. 22 Web has no sign-in of its own: it asks the kiosk who the child is, hands
 * it each day's history to upload, and asks it for the explorerAuth token that signs ed22.org pages in.
 *
 * Transport: ContentProvider.call() on [AUTHORITY]. Before every call 22 Web checks that the provider
 * belongs to [PKG] and is signed with [KIOSK_CERTS], so history and tokens never go to another app.
 * The kiosk does the same check on 22 Web (package org.ed22.web22 + 22 Web's signing cert).
 */
object KioskLink {
    const val PKG = "org.ed22.kiosk"
    const val AUTHORITY = "org.ed22.kiosk.web22"
    /** SHA-256 of the Little Explorer release signing certificate. */
    val KIOSK_CERTS = setOf("20b1728dc8261dc160f421cb4f22ccc618f507689b8c455cdfd87d80152ec549")
    private val uri = Uri.parse("content://$AUTHORITY")
    /** Little Explorer's generic app bridge (CA-12 `request`, any Ed22-signed app): the child's name and the 22 Web tool. */
    const val APPS_AUTHORITY = "org.ed22.kiosk.apps"
    private val appsUri = Uri.parse("content://$APPS_AUTHORITY")

    data class Status(val linked: Boolean, val signedIn: Boolean, val studentId: String)

    @Volatile var last = Status(false, false, "")
        private set
    @Volatile private var site: Triple<String, String, Long>? = null // token, uid, expiry

    /** SHA-256 of each signing certificate of [pkg] (lowercase hex), empty when not installed. */
    fun certs(ctx: Context, pkg: String): Set<String> = try {
        val pm = ctx.packageManager
        val sigs = if (Build.VERSION.SDK_INT >= 28) {
            val info = pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo
            if (info == null) emptyArray() else if (info.hasMultipleSigners()) info.apkContentsSigners else info.signingCertificateHistory
        } else {
            @Suppress("DEPRECATION") pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES).signatures
        }
        sigs.orEmpty().map { s -> MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) } }.toSet()
    } catch (e: Exception) { emptySet() }

    /** The provider exists, belongs to the kiosk, and the kiosk is signed with the pinned certificate. */
    fun verified(ctx: Context, authority: String = AUTHORITY): Boolean {
        val info = try { ctx.packageManager.resolveContentProvider(authority, 0) } catch (e: Exception) { null } ?: return false
        return info.packageName == PKG && certs(ctx, PKG).any { it in KIOSK_CERTS }
    }

    private fun call(ctx: Context, method: String, extras: Bundle? = null): Bundle? {
        if (!verified(ctx)) return null
        return try { ctx.contentResolver.call(uri, method, null, extras) } catch (e: Exception) { null }
    }

    /**
     * One CA-12 `request` (v1) on the app bridge: the result object, or null on any failure (no kiosk, no child, not found, offline).
     * Off the main thread. Results hold no tokens.
     */
    fun request(ctx: Context, type: String, params: Map<String, Any?> = emptyMap()): Map<String, Any?>? {
        if (!verified(ctx, APPS_AUTHORITY)) return null
        val b = try {
            ctx.contentResolver.call(appsUri, "request", null, Bundle().apply {
                putInt("v", 1); putString("type", type); putString("params", org.ed22.web22.core.Json.encode(params))
            })
        } catch (e: Exception) { null } ?: return null
        if (!b.getBoolean("ok")) return null
        return try { org.ed22.web22.core.Json.parseObject(b.getString("result") ?: return null) } catch (e: Exception) { null }
    }

    /** Asks the kiosk who is using the tablet. Cheap (no network); call off the main thread. */
    fun refresh(ctx: Context): Status {
        val b = call(ctx, "status")
        val s = if (b == null) Status(false, false, "")
        else Status(true, b.getBoolean("signedIn"), if (b.getBoolean("signedIn")) b.getString("studentId").orEmpty() else "")
        if (s.studentId != last.studentId || !s.signedIn) site = null
        last = s
        return s
    }

    /** Hands one day's activity doc to the kiosk. */
    fun putDay(ctx: Context, studentId: String, date: String, doc: Map<String, Any?>): HistorySync.Ack {
        val b = call(ctx, "putDay", Bundle().apply {
            putString("studentId", studentId); putString("date", date); putString("doc", HistorySync.toWire(doc))
        }) ?: return HistorySync.Ack(false, false, "no_kiosk")
        return HistorySync.Ack.of(b.getString("result"), b.getString("reason"))
    }

    /**
     * Hands one filter-check/1 report to the kiosk, which POSTs it to Ed22 with its own credentials (22 Web has no
     * device token). Returns the kiosk's result: "ok" (stored), "denied" (drop it), anything else = retry later.
     */
    fun filterCheck(ctx: Context, body: String): String {
        val b = call(ctx, "filterCheck", Bundle().apply { putString("body", body) }) ?: return "no_kiosk"
        return b.getString("result") ?: "error"
    }

    /** explorerAuth custom token + uid from the kiosk (cached 50 minutes), or null. Never logged. */
    fun siteToken(ctx: Context): Pair<String, String>? {
        site?.let { (t, u, exp) -> if (exp - System.currentTimeMillis() > 5 * 60_000) return t to u }
        val b = call(ctx, "siteToken") ?: return null
        val t = b.getString("token").orEmpty(); val u = b.getString("uid").orEmpty()
        if (t.isEmpty() || u.isEmpty()) return null
        site = Triple(t, u, System.currentTimeMillis() + 50 * 60_000)
        return t to u
    }
}
