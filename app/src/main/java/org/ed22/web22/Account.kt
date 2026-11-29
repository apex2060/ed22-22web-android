package org.ed22.web22

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.ed22.web22.core.Ed22Client
import org.ed22.web22.core.Json
import org.ed22.web22.core.asMap

/** Plain HttpURLConnection transport for [Ed22Client]. */
object Ed22Http {
    fun call(method: String, url: String, headers: Map<String, String>, body: String?): Pair<Int, String> {
        val c = URL(url).openConnection() as HttpURLConnection
        try {
            if (method == "PATCH") { c.requestMethod = "POST"; c.setRequestProperty("X-HTTP-Method-Override", "PATCH") } else c.requestMethod = method
            c.connectTimeout = 15_000; c.readTimeout = 20_000
            headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
            if (body != null) { c.doOutput = true; c.outputStream.use { it.write(body.toByteArray()) } }
            val code = c.responseCode
            val text = (if (code >= 400) c.errorStream else c.inputStream)?.use { String(it.readBytes()) } ?: ""
            return code to text
        } finally { c.disconnect() }
    }
}

/**
 * The parent sign-in (Quick Connect) and the chosen child, saved encrypted with a non-exportable
 * Android Keystore key so they survive restarts. Tokens, codes and the PIN are never logged.
 */
class Account(private val ctx: Context, private val deviceIdOverride: String) {
    data class Saved(val refreshToken: String, val uid: String, val email: String, val studentId: String, val studentName: String)

    val client = Ed22Client(Ed22Http::call)
    private val file = File(ctx.noBackupFilesDir, "ed22-session.bin")
    @Volatile var saved: Saved? = load()
        private set
    @Volatile private var tokens: Ed22Client.Tokens? = null
    @Volatile private var site: Pair<String, Long>? = null // explorerAuth token + expiry (uid-bound via saved)

    val signedIn get() = saved?.refreshToken?.isNotEmpty() == true
    val ready get() = signedIn && saved?.studentId?.isNotEmpty() == true

    /** Install id used for explorerAuth and activity docs (managed device_id wins). */
    val deviceId: String by lazy {
        deviceIdOverride.ifEmpty {
            val f = File(ctx.noBackupFilesDir, "ed22-device-id")
            f.takeIf { it.exists() }?.readText()?.trim()?.takeIf { it.isNotEmpty() }
                ?: ("22web-" + UUID.randomUUID().toString().replace("-", "").take(20)).also { f.writeText(it) }
        }
    }

    /** Network: Quick Connect code -> signed-in parent (no child yet). */
    fun signIn(code: String) {
        val t = client.signInWithCustomToken(client.redeem(code))
        tokens = t
        val email = try { client.lookupAccount(t.idToken).email } catch (e: Exception) { "" }
        site = null
        save(Saved(t.refreshToken, t.uid, email, "", ""))
    }

    fun chooseChild(id: String, name: String) { saved?.let { save(it.copy(studentId = id, studentName = name)) } }
    fun clearChild() { saved?.let { save(it.copy(studentId = "", studentName = "")) } }
    fun signOut() { tokens = null; site = null; saved = null; file.delete() }

    /** A valid Firebase ID token (refreshed when close to expiry). Network; throws AuthError. */
    @Synchronized
    fun idToken(): String {
        val s = saved ?: throw Ed22Client.AuthError("Please sign in.", "rejected")
        val t = tokens
        if (t != null && t.expiresAt - System.currentTimeMillis() > 120_000) return t.idToken
        val n = try { client.refresh(s.refreshToken) } catch (e: Ed22Client.AuthError) {
            if (e.kind == "rejected") signOut()
            throw e
        }
        tokens = n
        if ((n.refreshToken.isNotEmpty() && n.refreshToken != s.refreshToken) || (n.uid.isNotEmpty() && n.uid != s.uid))
            save(s.copy(refreshToken = n.refreshToken.ifEmpty { s.refreshToken }, uid = n.uid.ifEmpty { s.uid }))
        if (s.email.isEmpty()) try { client.lookupAccount(n.idToken).email.takeIf { it.isNotEmpty() }?.let { e -> saved?.let { save(it.copy(email = e)) } } } catch (_: Exception) {}
        return n.idToken
    }

    /** Custom token for signing ed22.org pages in as the same parent (cached ~50 min). Network. */
    @Synchronized
    fun explorerToken(): String {
        site?.let { (tok, exp) -> if (exp - System.currentTimeMillis() > 5 * 60_000) return tok }
        val tok = client.mintExplorerToken(idToken(), deviceId)
        site = tok to System.currentTimeMillis() + 50 * 60_000
        return tok
    }

    // ---------------- encrypted storage ----------------

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build())
        }.generateKey()
    }

    private fun save(s: Saved) {
        saved = s
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val json = Json.encode(mapOf("refreshToken" to s.refreshToken, "uid" to s.uid, "email" to s.email, "studentId" to s.studentId, "studentName" to s.studentName))
        val tmp = File(file.path + ".tmp")
        tmp.writeBytes(c.iv + c.doFinal(json.toByteArray()))
        tmp.renameTo(file)
    }

    private fun load(): Saved? = try {
        val raw = file.readBytes()
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, raw.copyOfRange(0, 12))) }
        val m = Json.parseObject(String(c.doFinal(raw, 12, raw.size - 12))).asMap()
        Saved(m["refreshToken"] as? String ?: "", m["uid"] as? String ?: "", m["email"] as? String ?: "",
            m["studentId"] as? String ?: "", m["studentName"] as? String ?: "").takeIf { it.refreshToken.isNotEmpty() }
    } catch (e: Exception) { null }

    companion object { private const val ALIAS = "ed22_session" }
}
