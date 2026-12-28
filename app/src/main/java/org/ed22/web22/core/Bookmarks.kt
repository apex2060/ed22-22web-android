package org.ed22.web22.core

import java.io.File
import java.net.IDN
import java.security.MessageDigest
import java.time.Instant

/**
 * Bookmarks for 22 Web. One document per page on that child's student record:
 *
 *   students/{studentId}/team/portfolio/bookmarks/{id}
 *   id = hex SHA-256 of the normalized URL
 *   { url, title, img, createdAt (timestamp), studentId }
 *
 * `students/{studentId}/bookmarks/{id}` matches role `bookmarks`, allowed only when that role is in
 * `student.team[uid].roles`. A parent on the team does not have that role, so the write is denied.
 * `students/{studentId}/team/bookmarks/{id}` is not a document path (five segments). History already
 * writes `students/{studentId}/team/portfolio/activity/{docId}`, which the same rule allows for anyone
 * on the team (`role == "team"` and `student.team[uid] != null`). Bookmarks are the sibling collection.
 * `profile/{parentUid}/bookmarks` is not read or written. Rules are not changed here.
 *
 * img is an http(s) URL, never image bytes. The same normalized URL is the same document for that child.
 * Each child's local copy and upload queue are separate. PERMISSION_DENIED is not retried.
 *
 * Android has no parent ID token of its own. [idTokenOf] reads the Identity Toolkit exchange of the
 * explorerAuth custom token the kiosk already gives 22 Web. The write is still as that parent, via a
 * Firestore `documents:commit` (POST), because HttpURLConnection on Android does not reliably send PATCH.
 */
object Bookmarks {
    const val MENU_MAX = 20
    const val WINDOW_MAX = 100
    const val MAX_STORED = 200
    const val MAX_ATTEMPTS = 8
    private val ID = Regex("^[a-f0-9]{64}$")

    /** http(s) URL: lower-case host, no username, password, hash, or default port. '' when it isn't a page we can save. */
    fun normalizeUrl(raw: String?): String {
        val trimmed = raw?.trim() ?: return ""
        if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() }) return ""
        val schemeEnd = trimmed.indexOf("://")
        if (schemeEnd <= 0) return ""
        val scheme = trimmed.substring(0, schemeEnd).lowercase()
        if (scheme != "http" && scheme != "https") return ""
        var rest = trimmed.substring(schemeEnd + 3)
        val hash = rest.indexOf('#')
        if (hash >= 0) rest = rest.substring(0, hash)
        val q = rest.indexOf('?')
        val authorityAndPath = if (q >= 0) rest.substring(0, q) else rest
        val query = if (q >= 0) rest.substring(q) else ""
        val slash = authorityAndPath.indexOf('/')
        val authority = if (slash >= 0) authorityAndPath.substring(0, slash) else authorityAndPath
        var path = if (slash >= 0) authorityAndPath.substring(slash) else ""
        if (path.isEmpty()) path = "/"
        if (authority.isEmpty()) return ""
        val hostPort = authority.substringAfterLast('@')
        if (hostPort.isEmpty()) return ""
        val host: String
        val port: Int
        if (hostPort.startsWith("[")) {
            val end = hostPort.indexOf(']')
            if (end < 0) return ""
            host = hostPort.substring(1, end)
            val tail = hostPort.substring(end + 1)
            port = if (tail.isEmpty()) -1 else if (tail.startsWith(":")) tail.substring(1).toIntOrNull() ?: return "" else return ""
        } else {
            val colon = hostPort.lastIndexOf(':')
            if (colon >= 0 && hostPort.indexOf(':') == colon) {
                host = hostPort.substring(0, colon)
                port = hostPort.substring(colon + 1).toIntOrNull() ?: return ""
            } else {
                host = hostPort
                port = -1
            }
        }
        if (host.isEmpty() || host.any { it.isWhitespace() }) return ""
        val ascii = try { IDN.toASCII(host.trimEnd('.')) } catch (e: Exception) { return "" }
        if (ascii.isEmpty()) return ""
        val portPart = when {
            port == -1 -> ""
            scheme == "http" && port == 80 -> ""
            scheme == "https" && port == 443 -> ""
            port in 1..65535 -> ":$port"
            else -> return ""
        }
        return "$scheme://${ascii.lowercase()}$portPart$path$query".take(2048)
    }

    fun idFor(url: String?): String {
        val n = normalizeUrl(url)
        if (n.isEmpty()) return ""
        val dig = MessageDigest.getInstance("SHA-256").digest(n.toByteArray(Charsets.UTF_8))
        return dig.joinToString("") { "%02x".format(it) }
    }

    /** '' when [studentId] cannot be a path segment. */
    fun okStudent(studentId: String?): Boolean {
        val s = studentId ?: return false
        return s.isNotEmpty() && s.length <= 128 && !s.contains('/') && s.none { it.isWhitespace() }
    }

    /** Collection `students/{studentId}/team/portfolio/bookmarks`, or '' when the id is not usable. */
    fun collection(studentId: String?): String {
        if (!okStudent(studentId)) return ""
        return "students/$studentId/team/portfolio/bookmarks"
    }

    fun path(studentId: String?, id: String?): String {
        val c = collection(studentId)
        if (c.isEmpty() || id == null || !ID.matches(id)) return ""
        return "$c/$id"
    }

    fun cleanTitle(t: String?): String =
        (t ?: "").replace(Regex("[\\u0000-\\u001f]"), " ").replace(Regex("\\s+"), " ").trim().take(300)

    /** First usable http(s) image URL: og:image, then the platform favicon, then the page's icon. */
    fun pickImage(og: String?, icon: String?, platform: String?): String {
        for (c in listOf(og, platform, icon)) {
            val n = normalizeUrl(c)
            if (n.isNotEmpty()) return n
        }
        return ""
    }

    /** evaluateJavascript result of [PAGE_IMAGE_JS] plus the platform icon URL. */
    fun imageFromJs(raw: String?, platform: String?): String {
        val map = try {
            @Suppress("UNCHECKED_CAST")
            (Json.parse(raw ?: "null") as? Map<String, Any?>)
        } catch (e: Exception) { null }
        return pickImage(map?.get("og") as? String, map?.get("icon") as? String, platform)
    }

    fun epoch(v: Any?): Long = when (v) {
        is Long -> v
        is Int -> v.toLong()
        is Double -> v.toLong()
        is String -> try { Instant.parse(v).toEpochMilli() } catch (e: Exception) { 0L }
        else -> 0L
    }

    /** Identity Toolkit `accounts:signInWithCustomToken` body -> (id token, ttl ms), or null. The token is not logged. */
    fun idTokenOf(body: Map<String, Any?>): Pair<String, Long>? {
        val t = (body["idToken"] as? String) ?: (body["id_token"] as? String) ?: return null
        if (t.isEmpty()) return null
        val sec = when (val e = body["expiresIn"]) {
            is String -> e.toLongOrNull() ?: 3600L
            is Long -> e
            is Double -> e.toLong()
            else -> 3600L
        }.coerceIn(60L, 3600L)
        return t to sec * 1000L
    }

    fun timestampOf(v: Any?): String = when (v) {
        is Long -> Instant.ofEpochMilli(v).toString()
        is Number -> Instant.ofEpochMilli(v.toLong()).toString()
        is String -> v.ifEmpty { Instant.EPOCH.toString() }
        else -> Instant.EPOCH.toString()
    }

    /** Firestore Value map for one bookmark document, field order fixed. */
    fun fieldsOf(doc: Map<String, Any?>): Map<String, Map<String, Any?>> {
        val out = linkedMapOf<String, Map<String, Any?>>()
        for (k in listOf("url", "title", "img", "createdAt", "studentId")) {
            if (!doc.containsKey(k)) continue
            out[k] = if (k == "createdAt") mapOf("timestampValue" to timestampOf(doc[k]))
            else mapOf("stringValue" to (doc[k]?.toString() ?: ""))
        }
        return out
    }

    /**
     * POST body for `documents:commit`. [delete] writes a delete; otherwise an update (create if missing)
     * of [docPath] (`students/{studentId}/team/portfolio/bookmarks/{id}`).
     */
    fun commitWrite(project: String, docPath: String, doc: Map<String, Any?>?, delete: Boolean): String {
        val name = "projects/$project/databases/(default)/documents/$docPath"
        val write: Map<String, Any?> = if (delete) mapOf("delete" to name)
        else mapOf("update" to mapOf("name" to name, "fields" to fieldsOf(doc ?: emptyMap())))
        return Json.encode(mapOf("writes" to listOf(write)))
    }

    data class Ack(val ok: Boolean, val denied: Boolean = false, val reason: String = "")

    fun ack(status: Int, body: String, missingOk: Boolean): Ack {
        if (status in 200..299) return Ack(true, reason = "ok")
        if (missingOk && status == 404) return Ack(true, reason = "not_found")
        val denied = status == 401 || status == 403 || body.contains("PERMISSION_DENIED")
        return Ack(false, denied, if (denied) "PERMISSION_DENIED" else "http_$status")
    }

    data class ListPage(val docs: List<Map<String, Any?>>, val nextPageToken: String)

    /** One Firestore list-documents response. Each doc map has id, and the decoded fields (createdAt stays a timestamp string). */
    fun parseListPage(body: String): ListPage {
        val root = Json.parseObject(body)
        val token = root["nextPageToken"] as? String ?: ""
        val docs = (root["documents"] as? List<*>).orEmpty().mapNotNull { row ->
            val m = row as? Map<*, *> ?: return@mapNotNull null
            val name = m["name"] as? String ?: ""
            val fields = m["fields"] as? Map<*, *> ?: emptyMap<String, Any?>()
            val flat = linkedMapOf<String, Any?>("id" to name.substringAfterLast('/'))
            for ((k, v) in fields) {
                val fv = v as? Map<*, *> ?: continue
                flat[k.toString()] = fsPlain(fv)
            }
            flat
        }
        return ListPage(docs, token)
    }

    private fun fsPlain(v: Map<*, *>): Any? = when {
        v.containsKey("stringValue") -> v["stringValue"]
        v.containsKey("timestampValue") -> v["timestampValue"]
        v.containsKey("integerValue") -> (v["integerValue"] as? String)?.toLongOrNull() ?: (v["integerValue"] as? Number)?.toLong()
        v.containsKey("doubleValue") -> v["doubleValue"]
        v.containsKey("booleanValue") -> v["booleanValue"]
        v.containsKey("nullValue") -> null
        v.containsKey("mapValue") -> ((v["mapValue"] as? Map<*, *>)?.get("fields") as? Map<*, *>)?.entries
            ?.associate { (k, x) -> k.toString() to ((x as? Map<*, *>)?.let { fsPlain(it) }) }
        v.containsKey("arrayValue") -> ((v["arrayValue"] as? Map<*, *>)?.get("values") as? List<*>).orEmpty().mapNotNull { x -> (x as? Map<*, *>)?.let { fsPlain(it) } }
        else -> null
    }

    /** documents:runQuery response -> the documents' field maps (tags stays a list, archived a Boolean). */
    fun parseQuery(body: String): List<Map<String, Any?>> =
        (Json.parse(body) as? List<*>).orEmpty().mapNotNull { row ->
            val doc = (row as? Map<*, *>)?.get("document") as? Map<*, *> ?: return@mapNotNull null
            val fields = doc["fields"] as? Map<*, *> ?: emptyMap<String, Any?>()
            val flat = linkedMapOf<String, Any?>()
            for ((k, v) in fields) {
                val fv = v as? Map<*, *> ?: continue
                flat[k.toString()] = fsPlain(fv)
            }
            flat
        }

    /**
     * Family bookmarks from the parent's Library Links: links tagged 'bookmark' (any case), not archived, created by the parent.
     * -> [{url, title, img, createdAt}] newest first.
     */
    fun familyOf(docs: List<Map<String, Any?>>, parentUid: String): List<Map<String, Any?>> =
        docs.filter { d ->
            d["createdBy"] == parentUid && d["archived"] != true &&
                (d["tags"] as? List<*>).orEmpty().any { it is String && it.lowercase() == "bookmark" }
        }.mapNotNull { d ->
            val link = d["link"] as? Map<*, *>
            val youtube = d["youtube"] as? Map<*, *>
            val img0 = (d["images"] as? List<*>)?.firstOrNull() as? Map<*, *>
            val url = normalizeUrl((link?.get("href") ?: youtube?.get("href") ?: img0?.get("src")) as? String)
            if (url.isEmpty()) null
            else mapOf("url" to url, "title" to cleanTitle(d["title"] as? String), "img" to "", "createdAt" to epoch(d["createdOn"]))
        }.sortedByDescending { epoch(it["createdAt"]) }

    /** [{url, title, img}] only, http(s), newest-first order preserved, duplicates dropped. */
    fun publicView(list: List<Map<String, Any?>>, max: Int = WINDOW_MAX): List<Map<String, String>> {
        val out = ArrayList<Map<String, String>>()
        val seen = HashSet<String>()
        for (b in list) {
            val url = normalizeUrl(b["url"] as? String)
            if (url.isEmpty() || !seen.add(url)) continue
            out += mapOf("url" to url, "title" to cleanTitle(b["title"] as? String), "img" to pickImage(b["img"] as? String, null, null))
            if (out.size >= max) break
        }
        return out
    }

    /**
     * Read in the page. Returns {og, icon} as absolute http(s) URLs.
     * og is og:image / twitter:image. icon is the best link rel~=icon, else /favicon.ico.
     */
    val PAGE_IMAGE_JS = """
        (function(){
          function abs(raw){
            try {
              var u = new URL(String(raw || ''), location.href);
              if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
              u.username = ''; u.password = ''; u.hash = '';
              return String(u.href || '').slice(0, 2048);
            } catch (e) { return ''; }
          }
          var og = '', icon = '';
          var metas = document.querySelectorAll('meta[property="og:image"], meta[property="og:image:url"], meta[name="og:image"], meta[name="twitter:image"]');
          for (var i = 0; i < metas.length && !og; i++) og = abs(metas[i].content);
          var links = document.querySelectorAll('link[rel]');
          var best = null, bestScore = -1;
          for (var j = 0; j < links.length; j++) {
            var rel = String(links[j].rel || '').toLowerCase();
            if (rel.indexOf('icon') < 0) continue;
            var score = rel.indexOf('apple-touch') >= 0 ? 1000 : 0;
            var sizes = links[j].getAttribute('sizes') || '';
            var m = String(sizes).match(/[0-9]+/);
            if (m) score += parseInt(m[0], 10) || 0;
            if (score >= bestScore) { bestScore = score; best = links[j]; }
          }
          if (best) icon = abs(best.href);
          if (!icon) {
            try { icon = abs(location.origin + '/favicon.ico'); } catch (e2) { icon = ''; }
          }
          return { og: og, icon: icon };
        })()
    """.trimIndent()
}

/**
 * Local bookmark copy plus the upload queue, both keyed by student id. [list] returns null when the read failed
 * (keep that child's local copy). [token] null means offline. [currentStudent] is pulled even when nothing is queued,
 * so changing the child switches the list. Another child's rows and pending writes are never listed as this child's.
 */
class BookmarkStore(
    private val file: File,
    private val now: () -> Long = { System.currentTimeMillis() },
    private val token: () -> String?,
    private val put: (token: String, path: String, doc: Map<String, Any?>) -> Bookmarks.Ack,
    private val delete: (token: String, path: String) -> Bookmarks.Ack,
    private val list: (token: String, studentId: String) -> RemoteList?,
    private val currentStudent: () -> String = { "" },
    private val parentUid: () -> String = { "" },
    private val familyLinks: (token: String, parentUid: String) -> List<Map<String, Any?>>? = { _, _ -> null },
) {
    data class RemoteList(val ok: Boolean, val denied: Boolean = false, val docs: List<Map<String, Any?>> = emptyList())

    data class Result(
        val uploaded: Int = 0,
        val failed: Int = 0,
        val denied: Int = 0,
        val queued: Int = 0,
        val offline: Boolean = false,
        val skipped: Boolean = false,
    )

    private data class Row(
        val id: String,
        val studentId: String,
        val url: String,
        val title: String,
        val img: String,
        val createdAt: Long,
        var remote: Boolean,
    ) {
        fun toDoc(): Map<String, Any?> = linkedMapOf(
            "url" to url, "title" to title, "img" to img, "createdAt" to createdAt, "studentId" to studentId,
        )
        fun toMap(): Map<String, Any?> = linkedMapOf(
            "id" to id, "studentId" to studentId, "url" to url, "title" to title, "img" to img,
            "createdAt" to createdAt, "remote" to remote,
        )
    }

    private data class Pending(
        val studentId: String,
        val id: String,
        val op: String,
        var attempts: Int = 0,
        var denied: Boolean = false,
        var reason: String = "",
        var done: Boolean = false,
    )

    private val lock = Any()
    private val rows = ArrayList<Row>()
    private val pending = ArrayList<Pending>()
    private var loaded = false
    private var running = false
    private var again = false
    private val family = ArrayList<Map<String, Any?>>()	// the parent's family bookmarks (Library Links tagged 'bookmark'), read-only here

    private fun isFamily(id: String) = family.any { Bookmarks.idFor(it["url"] as? String) == id }

    /** This child's own bookmarks, then the family bookmarks not already there, newest first. */
    private fun merged(studentId: String): List<Map<String, Any?>> {
        val mine = rows.filter { it.studentId == studentId }.sortedByDescending { it.createdAt }
            .map { mapOf<String, Any?>("url" to it.url, "title" to it.title, "img" to it.img) }
        val urls = mine.map { it["url"] }.toSet()
        return mine + family.filter { it["url"] !in urls }
    }

    fun has(studentId: String, url: String): Boolean = synchronized(lock) {
        load()
        val id = Bookmarks.idFor(url)
        if (!Bookmarks.okStudent(studentId) || id.isEmpty()) return false
        rows.any { it.studentId == studentId && it.id == id } || isFamily(id)
    }

    fun publicList(studentId: String): List<Map<String, Any?>> = synchronized(lock) {
        load()
        if (!Bookmarks.okStudent(studentId)) return emptyList()
        merged(studentId).take(Bookmarks.WINDOW_MAX)
    }

    fun menuItems(studentId: String): List<Map<String, Any?>> = publicList(studentId).take(Bookmarks.MENU_MAX)

    /** Bookmarks only: the sites (Policy.siteHost) of this child's bookmarks and the family bookmarks, all of them (not capped like publicList). */
    fun hosts(studentId: String): Set<String> = synchronized(lock) {
        load()
        if (!Bookmarks.okStudent(studentId)) return emptySet()
        merged(studentId).map { Policy.siteHost(Policy.hostOf(it["url"] as? String)) }.filter { it.isNotEmpty() }.toSet()
    }

    fun add(studentId: String, url: String, title: String, img: String): Boolean = synchronized(lock) {
        load()
        val norm = Bookmarks.normalizeUrl(url)
        val id = Bookmarks.idFor(norm)
        if (!Bookmarks.okStudent(studentId) || id.isEmpty()) return false
        val sid = studentId.take(128)
        if (rows.any { it.studentId == sid && it.id == id }) return false
        rows.add(0, Row(id, sid, norm, Bookmarks.cleanTitle(title), Bookmarks.pickImage(img, null, null), now(), remote = false))
        pending.removeAll { it.studentId == sid && it.id == id }
        pending += Pending(sid, id, "put")
        trim(sid)
        save()
        if (running) again = true
        true
    }

    fun remove(studentId: String, url: String): Boolean = synchronized(lock) {
        load()
        val id = Bookmarks.idFor(url)
        if (!Bookmarks.okStudent(studentId) || id.isEmpty()) return false
        val row = rows.find { it.studentId == studentId && it.id == id } ?: return false
        if (isFamily(id)) return false	// family bookmarks are changed only by the parent
        rows.removeAll { it.studentId == studentId && it.id == id }
        pending.removeAll { it.studentId == studentId && it.id == id }
        if (row.remote) pending += Pending(studentId, id, "delete")
        save()
        if (running) again = true
        true
    }

    /** 'added', 'removed', or 'rejected'. Already saved for this child -> remove. Another child's copy is left alone. */
    fun toggle(studentId: String, url: String, title: String, img: String): String =
        if (has(studentId, url)) { if (remove(studentId, url)) "removed" else "rejected" }
        else if (add(studentId, url, title, img)) "added" else "rejected"

    fun flush(): Result {
        synchronized(lock) {
            if (running) { again = true; return Result(skipped = true) }
            running = true
        }
        try {
            var last = Result()
            do {
                synchronized(lock) { again = false }
                last = flushOnce()
            } while (synchronized(lock) { again })
            return last
        } finally {
            synchronized(lock) { running = false }
        }
    }

    private fun flushOnce(): Result {
        val tok = try { token() } catch (e: Exception) { null }
        if (tok.isNullOrEmpty()) {
            val queued = synchronized(lock) { load(); pending.count { !it.denied } }
            return Result(offline = true, queued = queued)
        }
        var uploaded = 0
        var failed = 0
        var denied = 0
        val justPut = HashSet<String>()
        val justDeleted = HashSet<String>()
        val work = synchronized(lock) {
            load()
            pending.filter { !it.denied && it.attempts < Bookmarks.MAX_ATTEMPTS }.map { it.copy() }
        }
        for (item in work) {
            val docPath = Bookmarks.path(item.studentId, item.id)
            if (docPath.isEmpty()) {
                synchronized(lock) {
                    pending.find { it.studentId == item.studentId && it.id == item.id && it.op == item.op }?.let { it.denied = true; it.reason = "bad_path" }
                }
                denied++
                continue
            }
            val res = if (item.op == "delete") {
                val deleted = try { delete(tok, docPath) } catch (e: Exception) { Bookmarks.Ack(false, false, "network") }
                if (deleted.ok) justDeleted += "${item.studentId}|${item.id}"
                deleted
            } else {
                val doc = synchronized(lock) { rows.find { it.studentId == item.studentId && it.id == item.id }?.toDoc() }
                if (doc == null) {
                    synchronized(lock) { pending.removeAll { it.studentId == item.studentId && it.id == item.id && it.op == "put" } }
                    continue
                }
                try { put(tok, docPath, doc) } catch (e: Exception) { Bookmarks.Ack(false, false, "network") }
            }
            synchronized(lock) {
                val p = pending.find { it.studentId == item.studentId && it.id == item.id && it.op == item.op }
                if (p != null) p.attempts += 1
                if (res.ok) {
                    if (item.op == "put") {
                        rows.find { it.studentId == item.studentId && it.id == item.id }?.remote = true
                        justPut += "${item.studentId}|${item.id}"
                    }
                    pending.removeAll { it.studentId == item.studentId && it.id == item.id && it.op == item.op }
                    uploaded++
                } else if (res.denied) {
                    if (p != null) { p.denied = true; p.reason = "PERMISSION_DENIED" }
                    denied++
                } else {
                    if (p != null) p.reason = res.reason
                    failed++
                }
            }
        }
        val uid = try { parentUid() } catch (e: Exception) { "" }
        val links = if (uid.isEmpty()) null else try { familyLinks(tok, uid) } catch (e: Exception) { null }
        if (links != null) synchronized(lock) {
            family.clear()
            family.addAll(Bookmarks.familyOf(links, uid))
            save()
        }
        val students = synchronized(lock) {
            (rows.map { it.studentId } + pending.map { it.studentId } + listOf(try { currentStudent() } catch (e: Exception) { "" }))
                .filter { Bookmarks.okStudent(it) }.toSet()
        }
        for (sid in students) {
            val listed = try { list(tok, sid) } catch (e: Exception) { null }
            if (listed == null || !listed.ok) {
                if (listed?.denied == true) denied++
                continue
            }
            synchronized(lock) { merge(sid, listed.docs, justPut, justDeleted) }
        }
        synchronized(lock) { save() }
        val queued = synchronized(lock) { pending.count { !it.denied } }
        return Result(uploaded, failed, denied, queued)
    }

    private fun merge(studentId: String, docs: List<Map<String, Any?>>, justPut: Set<String>, justDeleted: Set<String>) {
        val remote = LinkedHashMap<String, Map<String, Any?>>()
        for (d in docs) {
            if (d["family"] == true) continue	// old per-child copies of family bookmarks: family bookmarks come from Library Links
            val url = Bookmarks.normalizeUrl(d["url"] as? String)
            if (url.isEmpty()) continue
            val id = Bookmarks.idFor(url)
            val given = d["id"] as? String ?: ""
            if (given.isNotEmpty() && given != id) continue
            if ("$studentId|$id" in justDeleted) continue
            remote[id] = d
        }
        fun pendingOf(id: String) = pending.find { it.studentId == studentId && it.id == id && !it.denied }
        val kept = ArrayList<Row>()
        val seen = HashSet<String>()
        for (b in rows) {
            if (b.studentId != studentId) { kept += b; continue }
            val p = pendingOf(b.id)
            if (p != null && p.op == "put") { kept += b; seen += b.id; continue }
            val d = remote[b.id]
            if (d != null) {
                kept += fromRemote(studentId, b.id, d, b.createdAt)
                seen += b.id
                continue
            }
            // Kept when it never reached the server, or this flush just wrote it and the list has not caught up.
            if (!b.remote || "$studentId|${b.id}" in justPut) { kept += b; seen += b.id }
        }
        for ((id, d) in remote) {
            if (id in seen) continue
            val p = pendingOf(id)
            if (p != null && (p.op == "delete" || p.op == "put")) continue
            if (Bookmarks.normalizeUrl(d["url"] as? String).isEmpty()) continue
            kept += fromRemote(studentId, id, d, Bookmarks.epoch(d["createdAt"]))
        }
        rows.clear()
        rows.addAll(kept)
    }

    /** The collection we listed is the child. A studentId field on the document does not move the row. */
    private fun fromRemote(studentId: String, id: String, d: Map<String, Any?>, fallbackCreated: Long): Row {
        val url = Bookmarks.normalizeUrl(d["url"] as? String)
        val created = Bookmarks.epoch(d["createdAt"]).takeIf { it > 0 } ?: fallbackCreated
        return Row(
            id, studentId, url, Bookmarks.cleanTitle(d["title"] as? String),
            Bookmarks.pickImage(d["img"] as? String, null, null),
            created, remote = true,
        )
    }

    private fun trim(studentId: String) {
        val mine = rows.filter { it.studentId == studentId }.sortedByDescending { it.createdAt }
        if (mine.size <= Bookmarks.MAX_STORED) return
        val drop = mine.drop(Bookmarks.MAX_STORED).map { it.id }.toSet()
        rows.removeAll { it.studentId == studentId && it.id in drop && pending.none { p -> p.studentId == studentId && p.id == it.id } }
    }

    private fun load() {
        if (loaded) return
        loaded = true
        val raw = try { Json.parseObject(file.readText()) } catch (e: Exception) { return }
        for (item in (raw["bookmarks"] as? List<*>).orEmpty()) {
            val m = item as? Map<*, *> ?: continue
            val url = Bookmarks.normalizeUrl(m["url"] as? String)
            val id = Bookmarks.idFor(url)
            val sid = m["studentId"] as? String ?: ""
            if (url.isEmpty() || id.isEmpty() || !Bookmarks.okStudent(sid)) continue
            if (m["family"] == true) continue	// old per-child copies of family bookmarks
            rows += Row(
                id, sid.take(128), url, Bookmarks.cleanTitle(m["title"] as? String),
                Bookmarks.pickImage(m["img"] as? String, null, null), Bookmarks.epoch(m["createdAt"]),
                m["remote"] == true,
            )
        }
        for (item in (raw["pending"] as? List<*>).orEmpty()) {
            val m = item as? Map<*, *> ?: continue
            val op = m["op"] as? String ?: continue
            if (op != "put" && op != "delete") continue
            val sid = m["studentId"] as? String ?: continue
            val id = m["id"] as? String ?: continue
            if (!Bookmarks.okStudent(sid)) continue
            pending += Pending(sid, id, op, (m["attempts"] as? Number)?.toInt() ?: 0, m["denied"] == true, m["reason"] as? String ?: "")
        }
        for (item in (raw["family"] as? List<*>).orEmpty()) {
            val m = item as? Map<*, *> ?: continue
            val url = Bookmarks.normalizeUrl(m["url"] as? String)
            if (url.isEmpty()) continue
            family += mapOf("url" to url, "title" to Bookmarks.cleanTitle(m["title"] as? String), "img" to "", "createdAt" to Bookmarks.epoch(m["createdAt"]))
        }
    }

    private fun save() {
        file.parentFile?.mkdirs()
        val payload = linkedMapOf(
            "bookmarks" to rows.map { it.toMap() },
            "family" to family.toList(),
            "pending" to pending.map {
                linkedMapOf("studentId" to it.studentId, "id" to it.id, "op" to it.op, "attempts" to it.attempts, "denied" to it.denied, "reason" to it.reason)
            },
        )
        val tmp = File(file.path + ".tmp")
        tmp.writeText(Json.encode(payload))
        if (!tmp.renameTo(file)) {
            file.writeText(tmp.readText())
            tmp.delete()
        }
    }
}
