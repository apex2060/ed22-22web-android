package org.ed22.web22

import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import org.ed22.web22.core.BookmarkStore
import org.ed22.web22.core.Bookmarks
import org.ed22.web22.core.Json

/**
 * Writes `students/{studentId}/team/portfolio/bookmarks/{id}` as the parent the kiosk already identified.
 *
 * The kiosk's siteToken is an explorerAuth custom token, not a Firestore bearer token. This exchanges it
 * (the same Identity Toolkit call the ed22.org page makes) and commits the document with POST, which
 * Android's HttpURLConnection can send. Tokens are never logged. The parent profile bookmark collection is not used.
 *
 * The web API key is public by design; it is the same one Windows uses (windows/src/main/config.js).
 */
object BookmarkClient {
    const val API_KEY = "AIzaSyA3te7DmhRT1pIY56j4wWI9jDQkV6NCpUI"
    const val PROJECT = "homeschool-express"

    private fun root() = "https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents"

    private fun enc(seg: String) = URLEncoder.encode(seg, "UTF-8").replace("+", "%20")

    /** (id token, ttl ms), or null. Never logs the custom token or the id token. */
    fun exchange(customToken: String): Pair<String, Long>? {
        if (customToken.isEmpty()) return null
        val body = Json.encode(mapOf("token" to customToken, "returnSecureToken" to true))
        val (code, text) = request(
            "POST",
            "https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=$API_KEY",
            mapOf("Content-Type" to "application/json"),
            body,
        ) ?: return null
        if (code !in 200..299) return null
        val parsed = try { Json.parseObject(text) } catch (e: Exception) { return null }
        return Bookmarks.idTokenOf(parsed)
    }

    /** students/{studentId} with only `appAccess` (the per-app settings) and `web22BookmarksOnly`, as Firestore REST JSON; null when it can't be read. */
    fun student(idToken: String, studentId: String): String? {
        if (!Bookmarks.okStudent(studentId)) return null
        val (code, text) = request("GET", "${root()}/students/${enc(studentId)}?mask.fieldPaths=appAccess&mask.fieldPaths=web22BookmarksOnly", headers(idToken, json = false), null) ?: return null
        return if (code in 200..299) text else null
    }

    /**
     * The parent's Library Links (share/library/myItems, realBoxId 'link') as Firestore REST documents, read as the
     * signed-in parent; null when they can't be read. BookmarkStore keeps the ones tagged 'bookmark' (family bookmarks).
     */
    fun familyLinks(idToken: String, parentUid: String): List<Map<String, Any?>>? {
        if (parentUid.isEmpty()) return null
        val query = mapOf(
            "structuredQuery" to mapOf(
                "from" to listOf(mapOf("collectionId" to "myItems")),
                "where" to mapOf(
                    "compositeFilter" to mapOf(
                        "op" to "AND",
                        "filters" to listOf(
                            mapOf("fieldFilter" to mapOf("field" to mapOf("fieldPath" to "realBoxId"), "op" to "EQUAL", "value" to mapOf("stringValue" to "link"))),
                            mapOf("fieldFilter" to mapOf("field" to mapOf("fieldPath" to "_readIds"), "op" to "ARRAY_CONTAINS", "value" to mapOf("stringValue" to parentUid))),
                        ),
                    ),
                ),
            ),
        )
        val (code, text) = request("POST", "${root()}/share/library:runQuery", headers(idToken, json = true), Json.encode(query)) ?: return null
        if (code !in 200..299) return null
        return try { Bookmarks.parseQuery(text) } catch (e: Exception) { null }
    }

    fun put(idToken: String, path: String, doc: Map<String, Any?>): Bookmarks.Ack {
        val (code, text) = request("POST", "${root()}:commit", headers(idToken, json = true), Bookmarks.commitWrite(PROJECT, path, doc, delete = false))
            ?: return Bookmarks.Ack(false, false, "network")
        return Bookmarks.ack(code, text, missingOk = false)
    }

    fun delete(idToken: String, path: String): Bookmarks.Ack {
        val (code, text) = request("POST", "${root()}:commit", headers(idToken, json = true), Bookmarks.commitWrite(PROJECT, path, null, delete = true))
            ?: return Bookmarks.Ack(false, false, "network")
        return Bookmarks.ack(code, text, missingOk = true)
    }

    fun list(idToken: String, studentId: String): BookmarkStore.RemoteList {
        val collection = Bookmarks.collection(studentId)
        if (collection.isEmpty()) return BookmarkStore.RemoteList(ok = false)
        val docs = ArrayList<Map<String, Any?>>()
        var page = ""
        val coll = collection.split('/').joinToString("/") { enc(it) }
        repeat(5) {
            val q = buildString {
                append("pageSize=100")
                if (page.isNotEmpty()) append("&pageToken=").append(enc(page))
            }
            val (code, text) = request("GET", "${root()}/$coll?$q", headers(idToken, json = false), null)
                ?: return BookmarkStore.RemoteList(ok = false)
            if (code == 404) return BookmarkStore.RemoteList(ok = true, docs = docs)
            if (code == 401 || code == 403 || text.contains("PERMISSION_DENIED")) return BookmarkStore.RemoteList(ok = false, denied = true)
            if (code !in 200..299) return BookmarkStore.RemoteList(ok = false)
            val parsed = try { Bookmarks.parseListPage(text) } catch (e: Exception) { return BookmarkStore.RemoteList(ok = false) }
            docs += parsed.docs
            page = parsed.nextPageToken
            if (page.isEmpty()) return BookmarkStore.RemoteList(ok = true, docs = docs)
        }
        return BookmarkStore.RemoteList(ok = true, docs = docs)
    }

    private fun headers(idToken: String, json: Boolean): Map<String, String> {
        val h = linkedMapOf("Authorization" to "Bearer $idToken")
        if (json) h["Content-Type"] = "application/json"
        return h
    }

    /** HTTP status and body, or null on a network failure. Does not log the URL or body (they can carry tokens). */
    private fun request(method: String, url: String, headers: Map<String, String>, body: String?): Pair<Int, String>? {
        val c = URL(url).openConnection() as HttpURLConnection
        return try {
            c.requestMethod = method
            c.connectTimeout = 15_000
            c.readTimeout = 20_000
            c.instanceFollowRedirects = false
            headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
            if (body != null) {
                c.doOutput = true
                c.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val code = c.responseCode
            val text = (if (code >= 400) c.errorStream else c.inputStream)?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            code to text
        } catch (e: Exception) {
            null
        } finally {
            c.disconnect()
        }
    }
}
