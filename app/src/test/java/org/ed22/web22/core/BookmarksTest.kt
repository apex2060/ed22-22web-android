package org.ed22.web22.core

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BookmarksTest {
    private val raw = "HTTPS://User:pw@Example.com:443/a?b=1#h"
    private val norm = "https://example.com/a?b=1"
    private val id = "6cb547ac73ee23b7a1582362e5f81431897f9046258084a8d4a071c5e54fb864"

    @Test fun urlIdAndPath() {
        assertEquals(norm, Bookmarks.normalizeUrl(raw))
        assertEquals("http://example.com/", Bookmarks.normalizeUrl("http://example.com:80"))
        assertEquals("https://example.com:8443/x", Bookmarks.normalizeUrl("https://example.com:8443/x"))
        assertEquals("http://example.com/a", Bookmarks.normalizeUrl("http://example.com/a#b"))
        assertEquals("https://example.com/a/", Bookmarks.normalizeUrl("https://example.com/a/"))
        assertEquals("https://xn--mnchen-3ya.de/a", Bookmarks.normalizeUrl("https://münchen.de/a"))
        assertEquals("https://example.com/", Bookmarks.normalizeUrl("https://example.com."))
        assertEquals("http://localhost:8080/p", Bookmarks.normalizeUrl("http://user@localhost:8080/p"))
        assertEquals("", Bookmarks.normalizeUrl("javascript:alert(1)"))
        assertEquals("", Bookmarks.normalizeUrl("ed22://pages/blocked.html"))
        assertEquals("", Bookmarks.normalizeUrl("https://example.com/a b"))
        assertEquals(id, Bookmarks.idFor(raw))
        assertEquals(id, Bookmarks.idFor(norm))
        val path = "students/kid/team/portfolio/bookmarks/$id"
        assertEquals(path, Bookmarks.path("kid", id))
        assertEquals("students/kid/team/portfolio/bookmarks", Bookmarks.collection("kid"))
        assertEquals(6, path.split("/").size)
        assertEquals("", Bookmarks.path("a/b", id))
        assertEquals("", Bookmarks.path("kid", "nope"))
        assertEquals("", Bookmarks.path("kid kid", id))
        assertFalse(path.startsWith("profile/"))
        assertEquals(Bookmarks.idFor("https://example.com/a?b=1"), Bookmarks.idFor("https://example.com/a?b=1#other"))
    }

    @Test fun imageChoiceAndPageScript() {
        assertEquals("https://cdn.example/og.png", Bookmarks.pickImage("https://cdn.example/og.png", "https://x/i.ico", "https://x/p.png"))
        assertEquals("https://x/p.png", Bookmarks.pickImage("data:image/png;base64,aaaa", "https://x/i.ico", "https://x/p.png"))
        assertEquals("https://x/favicon.ico", Bookmarks.pickImage("", "https://x/favicon.ico", "javascript:alert(1)"))
        assertEquals("", Bookmarks.pickImage("blob:https://x/1", null, null))
        assertEquals(
            "https://cdn.example/og.png",
            Bookmarks.imageFromJs("""{"og":"https://cdn.example/og.png","icon":"https://x/f.ico"}""", "https://x/p.png"),
        )
        assertEquals("https://x/p.png", Bookmarks.imageFromJs("null", "https://x/p.png"))
        assertTrue(Bookmarks.PAGE_IMAGE_JS.contains("og:image"))
        assertTrue(Bookmarks.PAGE_IMAGE_JS.contains("favicon.ico"))
    }

    @Test fun documentShapeAndCommit() {
        val doc = linkedMapOf<String, Any?>(
            "url" to norm, "title" to "A title", "img" to "https://cdn.example/og.png",
            "createdAt" to 1_764_000_000_000L, "studentId" to "kid",
        )
        val path = Bookmarks.path("kid", id)
        val body = Bookmarks.commitWrite("homeschool-express", path, doc, delete = false)
        val root = Json.parseObject(body)
        val write = (root["writes"] as List<*>)[0].asMap()
        val update = write["update"].asMap()
        assertEquals("projects/homeschool-express/databases/(default)/documents/$path", update["name"])
        val fields = update["fields"].asMap()
        assertEquals(norm, fields["url"].asMap()["stringValue"])
        assertEquals("A title", fields["title"].asMap()["stringValue"])
        assertEquals("https://cdn.example/og.png", fields["img"].asMap()["stringValue"])
        assertEquals("kid", fields["studentId"].asMap()["stringValue"])
        val ts = fields["createdAt"].asMap()["timestampValue"] as String
        assertTrue(ts.contains("T"))
        assertFalse(body.contains("integerValue"))
        assertFalse(body.contains("base64"))
        val delPath = Bookmarks.path("kid", id)
        val del = Bookmarks.commitWrite("homeschool-express", delPath, null, delete = true)
        assertTrue(del.contains("\"delete\":\"projects/homeschool-express/databases/(default)/documents/$delPath\""))
        assertEquals("id-token" to 3_600_000L, Bookmarks.idTokenOf(mapOf("idToken" to "id-token", "expiresIn" to "3600")))
        assertNull(Bookmarks.idTokenOf(mapOf("error" to "x")))
        assertTrue(Bookmarks.ack(200, "", false).ok)
        assertTrue(Bookmarks.ack(404, "", true).ok)
        assertFalse(Bookmarks.ack(404, "", false).ok)
        assertTrue(Bookmarks.ack(403, """{"error":{"status":"PERMISSION_DENIED"}}""", false).denied)
    }

    @Test fun listPageDecodesFields() {
        val json = """{"documents":[{"name":"projects/homeschool-express/databases/(default)/documents/students/kid/team/portfolio/bookmarks/$id","fields":{"url":{"stringValue":"$norm"},"title":{"stringValue":"A"},"img":{"stringValue":"https://cdn.example/og.png"},"createdAt":{"timestampValue":"2026-12-09T13:00:00Z"},"studentId":{"stringValue":"kid"}}}],"nextPageToken":"p2"}"""
        val page = Bookmarks.parseListPage(json)
        assertEquals("p2", page.nextPageToken)
        assertEquals(id, page.docs[0]["id"])
        assertEquals(norm, page.docs[0]["url"])
        assertEquals("A", page.docs[0]["title"])
        assertEquals("https://cdn.example/og.png", page.docs[0]["img"])
        assertEquals("kid", page.docs[0]["studentId"])
        assertEquals("2026-12-09T13:00:00Z", page.docs[0]["createdAt"])
    }

    private class Fake {
        val writes = mutableListOf<Pair<String, Map<String, Any?>>>()
        val deletes = mutableListOf<String>()
        val listed = mutableListOf<String>()
        var online = true
        var deny = false
        val remote = mutableListOf<Map<String, Any?>>()
        fun store(dir: File, now: () -> Long = { 1_700_000_000_000L }) = BookmarkStore(
            file = File(dir, "bookmarks.json"),
            now = now,
            token = { if (online) "id-token" else null },
            put = { _, path, doc -> writes += path to doc; if (deny) Bookmarks.Ack(false, true, "PERMISSION_DENIED") else Bookmarks.Ack(true) },
            delete = { _, path -> deletes += path; Bookmarks.Ack(true) },
            list = { _, sid ->
                listed += sid
                val docs = if (sid == "kid") remote.toList() else writes
                    .filter { (path, _) -> path.startsWith("students/$sid/team/portfolio/bookmarks/") && path !in deletes }
                    .map { (path, doc) -> doc + mapOf("id" to path.substringAfterLast('/')) }
                BookmarkStore.RemoteList(ok = true, docs = docs)
            },
            currentStudent = { "kid" },
        )
    }

    @Test fun addAndRemoveQueueOfflineThenSamePath() {
        val dir = Files.createTempDirectory("bm").toFile()
        val fake = Fake()
        fake.online = false
        val s = fake.store(dir)
        assertEquals("added", s.toggle("kid", raw, "A title", "https://cdn.example/og.png"))
        assertEquals("removed", s.toggle("kid", norm, "again", "https://cdn.example/other.png"))
        var off = s.flush()
        assertTrue(off.offline)
        assertEquals(0, fake.writes.size)
        assertEquals(0, fake.deletes.size)

        assertTrue(s.add("kid", raw, "A title", "https://cdn.example/og.png"))
        assertFalse(s.add("kid", norm, "again", "https://other.example/x.png"))
        assertEquals(1, s.publicList("kid").size)
        assertEquals(mapOf("url" to norm, "title" to "A title", "img" to "https://cdn.example/og.png"), s.publicList("kid")[0])
        assertTrue(s.publicList("kid2").isEmpty())
        assertTrue(s.publicList("").isEmpty())
        assertFalse(Json.encode(s.publicList("kid")).contains("studentId"))

        off = s.flush()
        assertTrue(off.offline)
        assertEquals(1, off.queued)
        assertEquals(0, fake.writes.size)

        fake.online = true
        val on = s.flush()
        assertEquals(1, on.uploaded)
        assertEquals(Bookmarks.path("kid", id), fake.writes[0].first)
        val doc = fake.writes[0].second
        assertEquals(setOf("url", "title", "img", "createdAt", "studentId"), doc.keys)
        assertEquals(norm, doc["url"])
        assertEquals("A title", doc["title"])
        assertEquals("https://cdn.example/og.png", doc["img"])
        assertEquals("kid", doc["studentId"])
        assertTrue(doc["createdAt"] is Long)

        assertEquals("removed", s.toggle("kid", "https://example.com/a?b=1#zzz", "", ""))
        assertEquals(0, s.publicList("kid").size)
        s.flush()
        assertEquals(listOf(Bookmarks.path("kid", id)), fake.deletes)
        assertEquals(0, s.publicList("kid").size)
        assertTrue(s.add("kid", norm, "Back", ""))
        assertEquals(id, Bookmarks.idFor(norm))
    }

    @Test fun siblingsDoNotShareAListOrAQueue() {
        val dir = Files.createTempDirectory("bm-sib").toFile()
        val fake = Fake()
        val s = fake.store(dir)
        assertEquals("added", s.toggle("kid", raw, "A", "https://cdn.example/og.png"))
        assertEquals("added", s.toggle("kid2", norm, "B", "https://cdn.example/other.png"))
        assertEquals(1, s.publicList("kid").size)
        assertEquals(1, s.publicList("kid2").size)
        assertEquals("A", s.publicList("kid")[0]["title"])
        assertEquals("B", s.publicList("kid2")[0]["title"])
        val on = s.flush()
        assertEquals(2, on.uploaded)
        assertEquals(setOf(Bookmarks.path("kid", id), Bookmarks.path("kid2", id)), fake.writes.map { it.first }.toSet())
        assertEquals("kid", fake.writes.first { it.first == Bookmarks.path("kid", id) }.second["studentId"])
        assertEquals("kid2", fake.writes.first { it.first == Bookmarks.path("kid2", id) }.second["studentId"])
        assertEquals("removed", s.toggle("kid", norm, "", ""))
        s.flush()
        assertEquals(listOf(Bookmarks.path("kid", id)), fake.deletes)
        assertEquals(1, s.publicList("kid2").size)
        assertTrue(s.publicList("kid").isEmpty())
    }

    @Test fun denialIsNotRetriedAndDataImageDropped() {
        val dir = Files.createTempDirectory("bm2").toFile()
        val fake = Fake()
        val s = fake.store(dir)
        assertEquals("rejected", s.toggle("kid", "file:///tmp/a", "x", ""))
        assertTrue(s.add("kid", norm, "A", "data:image/png;base64,aaaa"))
        assertEquals("", s.publicList("kid")[0]["img"])
        fake.deny = true
        val den = s.flush()
        assertEquals(1, den.denied)
        assertEquals(1, fake.writes.size)
        val again = s.flush()
        assertEquals(0, again.uploaded)
        assertEquals(0, again.denied)
        assertEquals(1, fake.writes.size)
    }

    @Test fun listMergesAndReloadKeepsLocalCopy() {
        val dir = Files.createTempDirectory("bm3").toFile()
        val fake = Fake()
        val other = "https://www.khanacademy.org/math"
        fake.remote += mapOf(
            "id" to Bookmarks.idFor(other), "url" to other, "title" to "Math",
            "img" to "https://www.khanacademy.org/favicon.ico",
            "createdAt" to "2026-12-01T00:00:00Z", "studentId" to "kid2",
        )
        val s = fake.store(dir)
        s.flush()
        assertEquals(listOf(mapOf("url" to other, "title" to "Math", "img" to "https://www.khanacademy.org/favicon.ico")), s.publicList("kid"))
        assertTrue(s.publicList("kid2").isEmpty())
        assertFalse(Json.encode(s.publicList("kid")).contains("kid2"))
        val s2 = fake.store(dir)
        assertEquals(1, s2.publicList("kid").size)
        fake.remote.clear()
        s2.flush()
        assertEquals(0, s2.publicList("kid").size)
    }

    @Test fun menuListStaysShort() {
        val dir = Files.createTempDirectory("bm4").toFile()
        val fake = Fake()
        var t = 1000L
        val s = fake.store(dir) { t++ }
        for (i in 0 until Bookmarks.MENU_MAX + 5) s.add("kid", "https://example.com/p/$i", "T$i", "")
        assertEquals(Bookmarks.MENU_MAX, s.menuItems("kid").size)
        assertEquals(Bookmarks.MENU_MAX + 5, s.publicList("kid").size)
        assertEquals("https://example.com/p/${Bookmarks.MENU_MAX + 4}", s.menuItems("kid")[0]["url"])
    }

    @Test fun siteContextBookmarksAreUrlTitleImgOnly() {
        val rows = listOf(
            mapOf("url" to raw, "title" to "A", "img" to "https://cdn.example/og.png", "studentId" to "kid", "createdAt" to 5L),
            mapOf("url" to "https://example.com/b", "title" to "B", "img" to "data:image/png;base64,xx"),
            mapOf("url" to "javascript:alert(1)", "title" to "no", "img" to "https://x/a.png"),
            mapOf("url" to norm, "title" to "dup", "img" to "https://cdn.example/other.png"),
        )
        val c = SiteContext.build("parent1", "kid", "Matthew", null, "1.2.14", emptyList(), rows)!!
        val marks = c["browser"].asMap()["bookmarks"] as List<*>
        assertEquals(2, marks.size)
        assertEquals(mapOf("url" to norm, "title" to "A", "img" to "https://cdn.example/og.png"), marks[0])
        assertEquals(mapOf("url" to "https://example.com/b", "title" to "B", "img" to ""), marks[1])
        val json = Json.encode(c)
        assertFalse(json.contains("studentId"))
        assertFalse(json.contains("data:image"))
    }

    @Test fun familyBookmarksFromLibraryLinksAreReadOnly() {
        val body = """
[{"document": {"name": "p/d/share/library/myItems/a", "fields": {"createdBy": {"stringValue": "P"}, "tags": {"arrayValue": {"values": [{"stringValue": "Digital"}, {"stringValue": "Bookmark"}]}}, "link": {"mapValue": {"fields": {"href": {"stringValue": "https://fam.example/"}}}}, "title": {"stringValue": "Fam"}}}}, {"document": {"name": "p/d/share/library/myItems/b", "fields": {"createdBy": {"stringValue": "P"}, "tags": {"arrayValue": {"values": [{"stringValue": "Digital"}]}}, "link": {"mapValue": {"fields": {"href": {"stringValue": "https://plain.example/"}}}}}}}, {"document": {"name": "p/d/share/library/myItems/c", "fields": {"createdBy": {"stringValue": "Q"}, "tags": {"arrayValue": {"values": [{"stringValue": "bookmark"}]}}, "link": {"mapValue": {"fields": {"href": {"stringValue": "https://other.example/"}}}}}}}, {"readTime": "2026-12-27T00:00:00Z"}]
        """
        val docs = Bookmarks.parseQuery(body)
        assertEquals(3, docs.size)
        assertEquals(listOf("https://fam.example/"), Bookmarks.familyOf(docs, "P").map { it["url"] })
        val dir = Files.createTempDirectory("bm").toFile()
        val fake = Fake()
        fake.remote += mapOf("id" to Bookmarks.idFor("https://kid.example/"), "url" to "https://kid.example/", "title" to "Kid")
        fake.remote += mapOf("id" to Bookmarks.idFor("https://copy.example/"), "url" to "https://copy.example/", "title" to "Old copy", "family" to true)
        val store = BookmarkStore(
            file = File(dir, "bookmarks.json"),
            token = { "id-token" },
            put = { _, _, _ -> Bookmarks.Ack(true) },
            delete = { _, path -> fake.deletes += path; Bookmarks.Ack(true) },
            list = { _, _ -> BookmarkStore.RemoteList(ok = true, docs = fake.remote.toList()) },
            currentStudent = { "kid" },
            parentUid = { "P" },
            familyLinks = { _, _ -> docs },
        )
        store.flush()
        assertEquals(setOf("https://fam.example/", "https://kid.example/"), store.publicList("kid").map { it["url"] }.toSet())
        assertTrue(store.has("kid", "https://fam.example/"))
        assertFalse(store.remove("kid", "https://fam.example/"))
        assertTrue(fake.deletes.isEmpty())
        assertTrue(store.has("kid", "https://fam.example/"))
        assertTrue(store.remove("kid", "https://kid.example/"))
    }
}
