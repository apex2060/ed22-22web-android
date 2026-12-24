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
            if (method != SnapStore.M_GET_SNAP) return null
            val snapId = extras?.getString("snapId")
            if (!SnapStore.validId(snapId)) return fail("bad_id")
            val store = (ctx.applicationContext as? Ed22App)?.snaps ?: SnapStore(File(ctx.filesDir, "snapshots"))
            val bytes = store.read(snapId!!) ?: return fail("not_found")
            return Bundle().apply {
                putBoolean("ok", true)
                putString("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
                putString("mime", "image/webp")
                putInt("bytes", bytes.size)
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
