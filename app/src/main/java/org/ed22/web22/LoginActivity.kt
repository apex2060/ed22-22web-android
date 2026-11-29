package org.ed22.web22

import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Bundle
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.addCallback
import androidx.appcompat.app.AppCompatActivity
import java.util.concurrent.Executors
import org.ed22.web22.core.Ed22Client

/**
 * Nothing in 22Web works until a parent signs in with a Quick Connect code (made in Ed22 on another
 * signed-in device) and picks which child is using the browser. Same backend as 22Web desktop.
 */
class LoginActivity : AppCompatActivity() {
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var app: Ed22App
    private lateinit var box: LinearLayout
    private lateinit var status: TextView
    private lateinit var spinner: ProgressBar

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        app = application as Ed22App
        val scroll = ScrollView(this).apply { setBackgroundColor(Color.WHITE); isFillViewport = true }
        box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL
            val p = dp(28); setPadding(p, p, p, p)
        }
        scroll.addView(box)
        setContentView(scroll)
        onBackPressedDispatcher.addCallback(this) { moveTaskToBack(true) }
        if (app.account.signedIn) showChildren() else showCode()
    }

    override fun onDestroy() { io.shutdownNow(); super.onDestroy() }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun header(title: String, body: String) {
        box.removeAllViews()
        box.addView(TextView(this).apply { text = "22Web"; textSize = 30f; setTextColor(Color.parseColor("#2456d6")); gravity = Gravity.CENTER })
        box.addView(TextView(this).apply { text = title; textSize = 22f; setTextColor(Color.BLACK); gravity = Gravity.CENTER; setPadding(0, dp(16), 0, dp(6)) })
        box.addView(TextView(this).apply { text = body; textSize = 15f; setTextColor(Color.DKGRAY); gravity = Gravity.CENTER; setPadding(0, 0, 0, dp(16)) })
        spinner = ProgressBar(this).apply { visibility = View.GONE }
        status = TextView(this).apply { textSize = 15f; setTextColor(Color.parseColor("#b00020")); gravity = Gravity.CENTER; setPadding(0, dp(10), 0, dp(10)) }
    }

    private fun footer() { box.addView(spinner); box.addView(status) }

    private fun busy(on: Boolean, msg: String = "") {
        spinner.visibility = if (on) View.VISIBLE else View.GONE
        status.text = msg
    }

    private fun showCode() {
        header("Sign in with Quick Connect", "On a device that is signed in to Ed22, open Quick Connect to get a 6-digit code, then enter it here.")
        val code = EditText(this).apply {
            hint = "6-digit code"; textSize = 26f; gravity = Gravity.CENTER
            inputType = InputType.TYPE_CLASS_NUMBER; filters = arrayOf(InputFilter.LengthFilter(6))
            imeOptions = EditorInfo.IME_ACTION_GO; importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }
        val go = Button(this).apply { text = "Connect" }
        val submit = {
            val c = code.text.toString()
            go.isEnabled = false; busy(true)
            io.execute {
                val err = try { app.account.signIn(c); null } catch (e: Ed22Client.AuthError) { e.message } catch (e: Exception) { "Something went wrong. Try again." }
                runOnUiThread {
                    if (isFinishing) return@runOnUiThread
                    go.isEnabled = true
                    if (err == null) { app.onSignedIn(); showChildren() } else busy(false, err)
                }
            }
        }
        go.setOnClickListener { submit() }
        code.setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_GO) { submit(); true } else false }
        box.addView(code, LinearLayout.LayoutParams(dp(260), LinearLayout.LayoutParams.WRAP_CONTENT))
        box.addView(go, LinearLayout.LayoutParams(dp(260), LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12) })
        footer()
        code.requestFocus()
    }

    private fun showChildren() {
        val email = app.account.saved?.email.orEmpty()
        header("Who is using 22Web?", if (email.isNotEmpty()) "Signed in as $email" else "Pick the child who will use this browser.")
        footer()
        busy(true)
        io.execute {
            val res = try { Result.success(app.account.client.listChildren(app.account.idToken(), app.account.saved?.uid.orEmpty())) } catch (e: Exception) { Result.failure(e) }
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                busy(false)
                res.onSuccess { kids ->
                    if (kids.isEmpty()) status.text = "No children yet. Add a child in Ed22, then try again."
                    kids.forEach { k ->
                        box.addView(Button(this).apply {
                            text = k.name; textSize = 18f; isAllCaps = false; setTextColor(Color.WHITE)
                            backgroundTintList = ColorStateList.valueOf(try { Color.parseColor(k.color) } catch (e: Exception) { Color.parseColor("#2456d6") })
                            setOnClickListener {
                                app.account.chooseChild(k.id, k.name)
                                app.onChildChosen()
                                startActivity(Intent(this@LoginActivity, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
                                finish()
                            }
                        }, LinearLayout.LayoutParams(dp(300), dp(56)).apply { topMargin = dp(10) })
                    }
                }.onFailure { e ->
                    status.text = (e as? Ed22Client.AuthError)?.message ?: "Could not load your children. Try again."
                    if (!app.account.signedIn) { showCode(); return@runOnUiThread }
                    box.addView(Button(this).apply { text = "Try again"; setOnClickListener { showChildren() } })
                }
                box.addView(Button(this).apply {
                    text = "Use a different account"; isAllCaps = false
                    setOnClickListener { app.account.signOut(); showCode() }
                }, LinearLayout.LayoutParams(dp(300), LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(24) })
            }
        }
    }
}
