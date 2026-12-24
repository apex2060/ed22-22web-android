package org.ed22.web22

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.util.Base64
import java.io.File
import org.ed22.web22.core.SnapStore
import org.ed22.web22.core.StreamPlan

/**
 * Cert-pinned ContentProvider (`content://org.ed22.web22.snapshots`) so the Little Explorer kiosk
 * can fetch one requested local WebP snapshot on demand without bringing 22 Web to the front.
 * Only org.ed22.kiosk signed with [KioskLink.KIOSK_CERTS] may call.
 */
class SnapProvider : ContentProvider() {
    override fun onCreate() = true
    override fun query(uri: Uri, p: Array<out String>?, s: String?, a: Array<out String>?, o: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, s: String?, a: Array<out String>?) = 0
    override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<out String>?) = 0

    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        val ctx = context ?: return null
        val pkgs = ctx.packageManager.getPackagesForUid(Binder.getCallingUid())?.toList().orEmpty()
        if (!SnapStore.callerOk(pkgs, KioskLink.PKG, KioskLink.KIOSK_CERTS) { KioskLink.certs(ctx, it) }) {
            throw SecurityException("Only Little Explorer kiosk can use this")
        }
        val token = Binder.clearCallingIdentity()
        try {
            val app = ctx.applicationContext as? Ed22App
            return when (method) {
                SnapStore.M_GET_SNAP -> {
                    val snapId = extras?.getString("snapId")
                    if (!SnapStore.validId(snapId)) return fail("bad_id")
                    val store = app?.snaps ?: SnapStore(File(ctx.filesDir, "snapshots"))
                    val bytes = store.read(snapId!!) ?: return fail("not_found")
                    Bundle().apply {
                        putBoolean("ok", true)
                        putString("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                        putString("mime", "image/webp")
                        putInt("bytes", bytes.size)
                    }
                }
                StreamPlan.M_START_STREAM -> {
                    if (app == null) return fail("no_app")
                    val wsUrl = extras?.getString("wsUrl")
                    val ticket = extras?.getString("ticket")
                    val channel = extras?.getString("channel")
                    val origin = extras?.getString("origin")
                    if (!StreamPlan.validStart(wsUrl, ticket, channel, origin)) return fail("bad_args")
                    val started = app.streamer.start(wsUrl!!, ticket!!, channel!!, origin!!)
                    if (started) Bundle().apply { putBoolean("ok", true) } else fail("start_failed")
                }
                StreamPlan.M_STOP_STREAM -> {
                    app?.streamer?.stop("kiosk_stop")
                    Bundle().apply { putBoolean("ok", true) }
                }
                StreamPlan.M_STREAM_AUDIT -> {
                    if (app == null) return fail("no_app")
                    val auditId = extras?.getString("auditId")
                    val wsUrl = extras?.getString("wsUrl")
                    val ticket = extras?.getString("ticket")
                    val channel = extras?.getString("channel")
                    val origin = extras?.getString("origin")
                    if (!SnapStore.validId(auditId) || !StreamPlan.validStart(wsUrl, ticket, channel, origin)) return fail("bad_args")
                    val started = app.streamer.sendAuditImage(auditId!!, wsUrl!!, ticket!!, channel!!, origin!!)
                    if (started) Bundle().apply { putBoolean("ok", true) } else fail("start_failed")
                }
                else -> null
            }
        } finally {
            Binder.restoreCallingIdentity(token)
        }
    }

    private fun fail(reason: String) = Bundle().apply {
        putBoolean("ok", false)
        putString("reason", reason)
    }
}
