package org.ed22.web22

import android.app.Activity
import android.os.SystemClock
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.widget.EditText
import android.widget.ScrollView
import android.widget.TextView
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import java.text.SimpleDateFormat
import java.time.LocalDate
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import org.ed22.web22.core.Ed22Client
import org.ed22.web22.core.HistorySync

/**
 * The Parent button: history, stats, switch child, sign out — behind the parent PIN Ed22 already uses
 * (profile/<uid>.pin, the PIN /mobile checks). 5 wrong entries lock it for a minute. The PIN value is
 * read fresh from Ed22 each time and never logged or stored.
 */
class ParentArea(private val act: Activity, private val app: Ed22App, private val onLeave: () -> Unit) {
    private val io = Executors.newSingleThreadExecutor()
    private var wrong = 0
    private var lockedUntil = 0L

    private fun dp(v: Int) = (v * act.resources.displayMetrics.density).toInt()

    fun open() {
        val left = lockedUntil - SystemClock.elapsedRealtime()
        if (left > 0) { info("Locked", "Too many wrong PINs. Try again in ${left / 1000 + 1} seconds."); return }
        val pinField = EditText(act).apply {
            inputType = InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD
            filters = arrayOf(InputFilter.LengthFilter(8)); gravity = Gravity.CENTER; textSize = 24f; hint = "PIN"
        }
        MaterialAlertDialogBuilder(act)
            .setTitle("Parent PIN")
            .setMessage("Enter the parent PIN you use in Ed22.")
            .setView(pinField.also { it.setPadding(dp(24), dp(8), dp(24), dp(8)) })
            .setPositiveButton("Unlock") { _, _ -> check(pinField.text.toString()) }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun check(entered: String) {
        io.execute {
            val res = try { Result.success(app.account.client.getProfilePin(app.account.idToken(), app.account.saved?.uid.orEmpty())) } catch (e: Exception) { Result.failure(e) }
            act.runOnUiThread {
                if (act.isFinishing) return@runOnUiThread
                res.onFailure { e -> info("Parent area", (e as? Ed22Client.AuthError)?.message ?: "Could not check the PIN. Try again.") }
                res.onSuccess { pin ->
                    when {
                        pin == null -> info("Parent area", "No parent PIN is set. Set one in Ed22, then try again.")
                        pin == entered.trim() -> { wrong = 0; app.log.append("parent_unlock", emptyMap()); menu() }
                        else -> {
                            wrong++
                            app.log.append("parent_pin_wrong", mapOf("count" to wrong))
                            if (wrong >= 5) { wrong = 0; lockedUntil = SystemClock.elapsedRealtime() + 60_000; info("Locked", "Too many wrong PINs. Try again in a minute.") }
                            else info("Wrong PIN", "That PIN didn't match. Try again.")
                        }
                    }
                }
            }
        }
    }

    private fun menu() {
        val s = app.account.saved
        val head = "Signed in as ${s?.email?.ifEmpty { "(email unavailable)" } ?: "?"}\nChild: ${s?.studentName.orEmpty()}"
        MaterialAlertDialogBuilder(act)
            .setTitle("Parent")
            .setMessage(head)
            .setPositiveButton("History") { _, _ -> history() }
            .setNeutralButton("Stats") { _, _ -> stats() }
            .setNegativeButton("More…") { _, _ -> more() }
            .show()
    }

    private fun more() {
        MaterialAlertDialogBuilder(act)
            .setTitle("Parent")
            .setItems(arrayOf("Switch child", "Sign out", "Back")) { _, which ->
                when (which) {
                    0 -> { app.account.clearChild(); app.log.append("child_cleared", emptyMap()); onLeave() }
                    1 -> { app.onSignedOut(); onLeave() }
                }
            }.show()
    }

    private fun days(n: Int) = (0 until n).map { LocalDate.now().minusDays(it.toLong()).toString() }

    private fun history() {
        val sid = app.studentId
        val fmt = SimpleDateFormat("MMM d, h:mm a", Locale.US)
        val sb = StringBuilder()
        var count = 0
        loop@ for (d in days(14)) {
            for (e in app.log.readSegment(d).filter { it.data["studentId"] == sid && (it.type == "visit" || it.type == "blocked") }.sortedByDescending { it.ts }) {
                sb.append(fmt.format(Date(e.ts))).append(if (e.type == "blocked") "  BLOCKED\n" else "\n").append(e.data["url"] ?: "").append("\n\n")
                if (++count >= 500) break@loop
            }
        }
        scrollText("History (${app.account.saved?.studentName.orEmpty()}, last 14 days)", if (count == 0) "No pages yet." else sb.toString())
    }

    private fun stats() {
        val sid = app.studentId
        val sb = StringBuilder()
        for (d in days(7)) {
            val doc = HistorySync.buildDay(app.log.readSegment(d), sid, d, app.account.deviceId, "", java.time.ZoneId.systemDefault()) ?: continue
            @Suppress("UNCHECKED_CAST") val web = doc["web"] as Map<String, Any?>
            sb.append(d).append(": ").append(doc["summary"]).append("\n")
            @Suppress("UNCHECKED_CAST")
            (web["sites"] as List<Map<String, Any?>>).take(8).forEach { sb.append("   • ${it["host"]} (${it["category"]}): ${it["minutes"]} min, ${it["visits"]} visits\n") }
            sb.append("\n")
        }
        scrollText("Stats (${app.account.saved?.studentName.orEmpty()}, last 7 days)", sb.toString().ifEmpty { "No activity yet." })
    }

    private fun scrollText(title: String, body: String) {
        val tv = TextView(act).apply { text = body; setTextIsSelectable(true); textSize = 13f; setPadding(dp(20), dp(8), dp(20), dp(8)) }
        MaterialAlertDialogBuilder(act).setTitle(title).setView(ScrollView(act).apply { addView(tv) })
            .setPositiveButton(android.R.string.ok, null).show()
    }

    private fun info(title: String, msg: String) {
        MaterialAlertDialogBuilder(act).setTitle(title).setMessage(msg).setPositiveButton(android.R.string.ok, null).show()
    }
}
