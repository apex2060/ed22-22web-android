package org.ed22.web22.core

import java.net.URLEncoder
import java.util.Base64

/**
 * Ed22 sign-in, the same backend as 22Web desktop 1.1.2, the Ed22 site and the Little Explorer kiosk:
 *
 *  1. Quick Connect: POST {action:'redeem', code} to /project/admin/cloud/quickConnect -> {customToken}
 *  2. Firebase Auth (Identity Toolkit REST): customToken -> idToken + refreshToken
 *  3. Children: Firestore `students` where `team.<uid>.roles` array-contains 'Parent' (what /me and /mobile list)
 *  4. Parent PIN: Firestore `profile/<uid>.pin` (the one PIN /me edits and /mobile checks)
 *  5. explorerAuth: POST {jwt, deviceId} -> {token}, a custom token the ed22.org page signs in with
 *
 * Codes, tokens and the PIN are never logged.
 */
class Ed22Client(
    private val http: HttpCall,
    private val apiKey: String = DEFAULT_API_KEY,
    private val projectId: String = "homeschool-express",
    private val qcUrl: String = DEFAULT_QC_URL,
    private val explorerAuthUrl: String = DEFAULT_EXPLORER_AUTH_URL,
) {
    class AuthError(message: String, val kind: String) : Exception(message)
    data class Tokens(val idToken: String, val refreshToken: String, val uid: String, val expiresAt: Long)
    data class Child(val id: String, val name: String, val color: String, val birthday: String)
    data class Account(val email: String, val uid: String, val name: String)
    data class Upsert(val ok: Boolean, val status: Int, val denied: Boolean = false, val reason: String = "")

    private fun call(method: String, url: String, headers: Map<String, String>, body: String?): Pair<Int, Any?> {
        val (code, text) = try { http(method, url, headers, body) } catch (e: Exception) {
            throw AuthError("Could not reach Ed22. Check the internet connection and try again.", "network")
        }
        val parsed = try { if (text.isBlank()) null else Json.parse(text) } catch (e: Exception) { null }
        return code to parsed
    }

    private val jsonHeaders = mapOf("Content-Type" to "application/json")

    /** Quick Connect code -> Firebase custom token. */
    fun redeem(code: String): String {
        val c = code.trim()
        if (!Regex("^[0-9]{6}$").matches(c)) throw AuthError("Enter the 6-digit code.", "invalid")
        val (_, body) = call("POST", qcUrl, jsonHeaders, Json.encode(mapOf("action" to "redeem", "code" to c)))
        val m = body.asMap()
        (m["customToken"] as? String)?.takeIf { it.isNotEmpty() }?.let { return it }
        val msg = (m["error"] as? String) ?: "That code did not work. Get a new code and try again."
        throw AuthError(msg.take(200), "rejected")
    }

    private fun tokens(m: Map<String, Any?>, now: Long): Tokens {
        val id = (m["idToken"] ?: m["id_token"]) as? String ?: ""
        val exp = ((m["expiresIn"] ?: m["expires_in"]) as? String)?.toLongOrNull() ?: 3600L
        return Tokens(
            idToken = id,
            refreshToken = ((m["refreshToken"] ?: m["refresh_token"]) as? String) ?: "",
            uid = (m["localId"] as? String) ?: (m["user_id"] as? String) ?: uidFromIdToken(id) ?: "",
            expiresAt = now + exp * 1000,
        )
    }

    fun signInWithCustomToken(customToken: String, now: Long = System.currentTimeMillis()): Tokens {
        val (code, body) = call("POST", "$IDTK/accounts:signInWithCustomToken?key=${enc(apiKey)}", jsonHeaders,
            Json.encode(mapOf("token" to customToken, "returnSecureToken" to true)))
        val m = body.asMap()
        if (code !in 200..299 || m["idToken"] !is String) throw AuthError("Ed22 could not sign you in. Get a new code and try again.", "rejected")
        return tokens(m, now)
    }

    /** kind 'network' = try later (keep the session); 'rejected' = the session is no longer valid. */
    fun refresh(refreshToken: String, now: Long = System.currentTimeMillis()): Tokens {
        val (code, body) = call("POST", "$STS?key=${enc(apiKey)}", mapOf("Content-Type" to "application/x-www-form-urlencoded"),
            "grant_type=refresh_token&refresh_token=${enc(refreshToken)}")
        val m = body.asMap()
        if (code in 200..299 && m["id_token"] is String) return tokens(m, now)
        if (code >= 500 || code == 429) throw AuthError("Ed22 is not available right now.", "network")
        throw AuthError("Please sign in again.", "rejected")
    }

    private fun docs() = "https://firestore.googleapis.com/v1/projects/${enc(projectId)}/databases/(default)/documents"
    private fun bearer(t: String) = mapOf("Content-Type" to "application/json", "Authorization" to "Bearer $t")

    private fun isDenied(code: Int, st: Any?) = code == 401 || code == 403 || st == "PERMISSION_DENIED"

    /** students where team.<uid>.roles array-contains 'Parent' (backtick-quoted when the uid isn't a simple identifier). */
    fun listChildren(idToken: String, uidHint: String = ""): List<Child> {
        val uid = uidFromIdToken(idToken) ?: uidHint
        val q = mapOf("structuredQuery" to mapOf(
            "from" to listOf(mapOf("collectionId" to "students")),
            "where" to mapOf("fieldFilter" to mapOf(
                "field" to mapOf("fieldPath" to fieldPath(listOf("team", uid, "roles"))),
                "op" to "ARRAY_CONTAINS",
                "value" to mapOf("stringValue" to "Parent"),
            )),
        ))
        val (code, body) = call("POST", "${docs()}:runQuery", bearer(idToken), Json.encode(q))
        // runQuery can answer HTTP 200 with [{error:{status:'PERMISSION_DENIED'}}]; that is not "no children".
        val rows: List<Any?> = (body as? List<*>) ?: listOfNotNull(body)
        val err = rows.map { it.asMap()["error"] }.firstOrNull { it != null }.asMap()
        val st = err["status"] ?: err["code"]
        if (isDenied(code, st)) throw AuthError("This sign-in is not allowed to list children.", "denied")
        if (err.isNotEmpty() || code !in 200..299) throw AuthError("Could not load your children. Try again.", "network")
        return rows.mapNotNull { it.asMap()["document"]?.asMap()?.takeIf { d -> d.isNotEmpty() } }
            .map { toChild(fsDoc(it)) }
            .sortedWith(compareBy<Child>({ it.birthday.ifEmpty { "9" } }, { it.name }))
    }

    /** profile/<uid>.pin as stored, or null when none is set. */
    fun getProfilePin(idToken: String, uidHint: String = ""): String? {
        val uid = uidFromIdToken(idToken) ?: uidHint
        if (uid.isEmpty()) throw AuthError("Could not check the PIN. Try again.", "network")
        val (code, body) = call("GET", "${docs()}/profile/${enc(uid)}?mask.fieldPaths=pin", bearer(idToken), null)
        val m = body.asMap()
        val err = m["error"].asMap()
        val st = err["status"] ?: err["code"]
        if (isDenied(code, st)) throw AuthError("This sign-in is not allowed to read the parent PIN.", "denied")
        if (code == 404 || st == "NOT_FOUND") return null
        if (err.isNotEmpty() || code !in 200..299) throw AuthError("Could not check the PIN. Try again.", "network")
        val pin = fsValue(m["fields"].asMap()["pin"]) ?: return null
        return when (pin) { is Double -> pin.toLong().toString(); is Number -> pin.toLong().toString(); else -> pin.toString().trim() }
            .takeIf { it.isNotEmpty() }
    }

    fun lookupAccount(idToken: String): Account {
        val (code, body) = call("POST", "$IDTK/accounts:lookup?key=${enc(apiKey)}", jsonHeaders, Json.encode(mapOf("idToken" to idToken)))
        val u = (body.asMap()["users"] as? List<*>)?.firstOrNull().asMap()
        if (code !in 200..299 || u.isEmpty()) throw AuthError("Could not load the account.", if (code == 401 || code == 403) "denied" else "network")
        return Account((u["email"] as? String) ?: "", (u["localId"] as? String) ?: uidFromIdToken(idToken) ?: "", (u["displayName"] as? String) ?: "")
    }

    /** Same handoff /mobile uses for the kiosk: {jwt, deviceId} -> {token}. */
    fun mintExplorerToken(idToken: String, deviceId: String): String {
        val dev = deviceId.replace(Regex("[^A-Za-z0-9_-]"), "").take(64)
        if (idToken.isEmpty()) throw AuthError("Please sign in again.", "rejected")
        if (dev.isEmpty()) throw AuthError("Could not prepare the Ed22 sign-in.", "invalid")
        val (code, body) = call("POST", explorerAuthUrl, jsonHeaders, Json.encode(mapOf("jwt" to idToken, "deviceId" to dev)))
        if (code == 401 || code == 403) throw AuthError("Please sign in again.", "rejected")
        val t = body.asMap()["token"] as? String
        if (code !in 200..299 || t.isNullOrEmpty()) throw AuthError("Could not sign in to Ed22 pages.", "network")
        return t
    }

    /** Firestore REST PATCH (upsert, all fields). */
    fun upsertDoc(idToken: String, docPath: String, data: Map<String, Any?>): Upsert {
        val segs = docPath.split('/').filter { it.isNotEmpty() }.joinToString("/") { enc(it) }
        val (code, body) = call("PATCH", "${docs()}/$segs", bearer(idToken), Json.encode(mapOf("fields" to fsEncode(data).asMap()["mapValue"].asMap()["fields"])))
        if (code in 200..299) return Upsert(true, code)
        val err = body.asMap()["error"].asMap()
        val denied = isDenied(code, err["status"] ?: err["code"])
        return Upsert(false, code, denied, if (denied) "PERMISSION_DENIED" else "http_$code")
    }

    companion object {
        /** Firebase *web* API key of homeschool-express (public by design; it is in the site's page source). */
        const val DEFAULT_API_KEY = "AIzaSyA3te7DmhRT1pIY56j4wWI9jDQkV6NCpUI"
        const val DEFAULT_QC_URL = "https://us.ed22.org/project/admin/cloud/quickConnect"
        const val DEFAULT_EXPLORER_AUTH_URL = "https://us.ed22.org/project/mobile/cloud/explorerAuth"
        private const val IDTK = "https://identitytoolkit.googleapis.com/v1"
        private const val STS = "https://securetoken.googleapis.com/v1/token"

        fun enc(s: String): String = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

        fun fieldPath(parts: List<String>): String = parts.joinToString(".") { p ->
            if (Regex("^[a-zA-Z_][a-zA-Z_0-9]*$").matches(p)) p
            else "`" + p.replace("\\", "\\\\").replace("`", "\\`") + "`"
        }

        fun uidFromIdToken(idToken: String?): String? = try {
            val mid = idToken?.split('.')?.getOrNull(1) ?: throw IllegalArgumentException()
            val p = Json.parseObject(String(Base64.getUrlDecoder().decode(mid.trimEnd('=').let { it + "=".repeat((4 - it.length % 4) % 4) })))
            ((p["user_id"] ?: p["sub"]) as? String)?.takeIf { it.isNotEmpty() }
        } catch (e: Exception) { null }

        fun fsValue(v: Any?): Any? {
            val m = v.asMap()
            return when {
                m.containsKey("stringValue") -> m["stringValue"]
                m.containsKey("integerValue") -> (m["integerValue"] as? String)?.toLongOrNull() ?: m["integerValue"]
                m.containsKey("doubleValue") -> m["doubleValue"]
                m.containsKey("booleanValue") -> m["booleanValue"]
                m.containsKey("timestampValue") -> m["timestampValue"]
                m.containsKey("arrayValue") -> (m["arrayValue"].asMap()["values"] as? List<*>).orEmpty().map { fsValue(it) }
                m.containsKey("mapValue") -> fsFields(m["mapValue"].asMap()["fields"].asMap())
                else -> null
            }
        }
        fun fsFields(f: Map<String, Any?>): Map<String, Any?> = f.mapValues { fsValue(it.value) }
        fun fsDoc(d: Map<String, Any?>): Map<String, Any?> =
            mapOf("id" to (d["name"] as? String ?: "").substringAfterLast('/')) + fsFields(d["fields"].asMap())

        fun toChild(d: Map<String, Any?>): Child {
            val color = (d["color"] as? String)?.takeIf { Regex("^#[0-9a-fA-F]{3,8}$").matches(it) && !it.equals("#FFFFFF", true) } ?: "#2456d6"
            return Child(
                id = d["id"] as? String ?: "",
                name = (d["name"] as? String)?.trim()?.takeIf { it.isNotEmpty() }?.take(60) ?: "Student",
                color = color,
                birthday = d["birthday"] as? String ?: "",
            )
        }

        /** Kotlin value -> Firestore REST Value. Instants become timestamps. */
        fun fsEncode(v: Any?): Map<String, Any?> = when (v) {
            null -> mapOf("nullValue" to null)
            is Boolean -> mapOf("booleanValue" to v)
            is Int, is Long -> mapOf("integerValue" to v.toString())
            is Number -> v.toDouble().let { if (it == Math.floor(it) && !it.isInfinite() && Math.abs(it) < 1e15) mapOf("integerValue" to it.toLong().toString()) else mapOf("doubleValue" to it) }
            is java.time.Instant -> mapOf("timestampValue" to v.toString())
            is List<*> -> mapOf("arrayValue" to mapOf("values" to v.map { fsEncode(it) }))
            is Map<*, *> -> mapOf("mapValue" to mapOf("fields" to v.entries.filter { it.value != Unit }.associate { it.key.toString() to fsEncode(it.value) }))
            else -> mapOf("stringValue" to v.toString())
        }
    }
}

/** (method, url, headers, body or null) -> (status, response text). Throws on network failure. */
typealias HttpCall = (String, String, Map<String, String>, String?) -> Pair<Int, String>
