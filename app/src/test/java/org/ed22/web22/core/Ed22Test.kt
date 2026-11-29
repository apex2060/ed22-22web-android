package org.ed22.web22.core

import java.nio.file.Files
import java.time.LocalDate
import java.time.ZoneId
import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class Ed22Test {
    private fun jwt(uid: String): String {
        val b = Base64.getUrlEncoder().withoutPadding()
        return b.encodeToString("{\"alg\":\"none\"}".toByteArray()) + "." + b.encodeToString("{\"user_id\":\"$uid\"}".toByteArray()) + ".sig"
    }

    private class Fake(val routes: (String, String, String?) -> Pair<Int, String>) {
        val calls = mutableListOf<Triple<String, String, String?>>()
        val http: HttpCall = { m, u, _, b -> calls += Triple(m, u, b); routes(m, u, b) }
    }

    @Test fun fieldPathQuotesUidStartingWithDigit() {
        assertEquals("team.`9abc`.roles", Ed22Client.fieldPath(listOf("team", "9abc", "roles")))
        assertEquals("team.abc_1.roles", Ed22Client.fieldPath(listOf("team", "abc_1", "roles")))
    }

    @Test fun quickConnectSignInAndChildren() {
        val id = jwt("1Ryan")
        val f = Fake { _, u, _ ->
            when {
                u.contains("quickConnect") -> 200 to "{\"customToken\":\"ct\"}"
                u.contains("signInWithCustomToken") -> 200 to "{\"idToken\":\"$id\",\"refreshToken\":\"rt\",\"expiresIn\":\"3600\"}"
                u.endsWith(":runQuery") -> 200 to """[{"document":{"name":"x/students/k2","fields":{"name":{"stringValue":"Rachel"},"birthday":{"stringValue":"2015-01-01"},"color":{"stringValue":"#FFFFFF"}}}},
                    {"document":{"name":"x/students/k1","fields":{"name":{"stringValue":"Ethan"},"birthday":{"stringValue":"2012-05-05"}}}}]"""
                else -> 404 to ""
            }
        }
        val c = Ed22Client(f.http)
        val t = c.signInWithCustomToken(c.redeem("123456"))
        assertEquals("1Ryan", t.uid) // from the ID token when localId is missing
        val kids = c.listChildren(t.idToken)
        assertEquals(listOf("Ethan", "Rachel"), kids.map { it.name })
        assertEquals("#2456d6", kids[1].color)
        assertTrue(f.calls.last().third!!.contains("team.`1Ryan`.roles"))
    }

    @Test fun badCodeAndPermissionDenied() {
        val c = Ed22Client(Fake { _, u, _ ->
            if (u.contains("quickConnect")) 200 to "{\"error\":\"Code expired\"}" else 200 to "[{\"error\":{\"status\":\"PERMISSION_DENIED\"}}]"
        }.http)
        try { c.redeem("12"); fail() } catch (e: Ed22Client.AuthError) { assertEquals("invalid", e.kind) }
        try { c.redeem("123456"); fail() } catch (e: Ed22Client.AuthError) { assertEquals("Code expired", e.message) }
        try { c.listChildren(jwt("u")); fail() } catch (e: Ed22Client.AuthError) { assertEquals("denied", e.kind) }
    }

    @Test fun profilePin() {
        var body = "{\"fields\":{\"pin\":{\"integerValue\":\"4321\"}}}"; var code = 200
        val f = Fake { _, _, _ -> code to body }
        val c = Ed22Client(f.http)
        assertEquals("4321", c.getProfilePin(jwt("abc")))
        assertTrue(f.calls.last().second.contains("/profile/abc?mask.fieldPaths=pin"))
        body = "{\"fields\":{\"pin\":{\"stringValue\":\"1234\"}}}"; assertEquals("1234", c.getProfilePin(jwt("abc")))
        body = "{}"; code = 404; assertNull(c.getProfilePin(jwt("abc")))
        code = 403; try { c.getProfilePin(jwt("abc")); fail() } catch (e: Ed22Client.AuthError) { assertEquals("denied", e.kind) }
    }

    @Test fun meBlockedAndHeadless() {
        val cfg = PolicyConfig()
        assertEquals("parent_page", Policy.blockReason("https://us.ed22.org/me", cfg))
        assertEquals("parent_page", Policy.blockReason("https://us.ed22.org/me/kids?x=1", cfg))
        assertNull(Policy.blockReason("https://us.ed22.org/memory", cfg))
        assertNull(Policy.blockReason("https://us.ed22.org/browser", cfg))
        assertEquals("https://us.ed22.org/browser?headless=true", Policy.withHeadless("https://us.ed22.org/browser"))
        assertEquals("https://us.ed22.org/a?x=1&headless=true#h", Policy.withHeadless("https://us.ed22.org/a?x=1&headless=false#h"))
        val done = "https://us.ed22.org/a?headless=true"
        assertEquals(done, Policy.withHeadless(done))
        assertEquals("https://example.com/", Policy.withHeadless("https://example.com/"))
    }

    @Test fun historySyncBuildsUploadsAndDedupes() {
        val dir = Files.createTempDirectory("hs").toFile()
        val zone = ZoneId.systemDefault()
        val log = SecureLog(dir, ByteArray(32) { 3 })
        log.append("visit", mapOf("url" to "https://www.khanacademy.org/math?x=1", "host" to "www.khanacademy.org", "category" to "education", "studentId" to "k1"))
        log.append("time", mapOf("host" to "www.khanacademy.org", "category" to "education", "seconds" to 130.0, "studentId" to "k1"))
        log.append("blocked", mapOf("url" to "https://bad.example/", "host" to "bad.example", "reason" to "blocked_host", "studentId" to "k1"))
        log.append("visit", mapOf("url" to "https://other.example/", "host" to "other.example", "category" to "other", "studentId" to "k2"))
        val sent = mutableListOf<Pair<String, Map<String, Any?>>>()
        var deny = false
        val hs = HistorySync(log, java.io.File(dir, "state.json"),
            upsert = { _, p, d -> sent += p to d; if (deny) Ed22Client.Upsert(false, 403, true, "PERMISSION_DENIED") else Ed22Client.Upsert(true, 200) },
            getToken = { "tok" }, deviceId = "dev1", getUid = { "1Ryan" }, zone = zone)
        val r = hs.flush()
        assertEquals(2, r.uploaded)
        val today = LocalDate.now(zone).toString()
        val (path, doc) = sent.first { it.first.contains("/k1/") }
        assertEquals("students/k1/team/portfolio/activity/22web:browse:$today", path)
        @Suppress("UNCHECKED_CAST") val web = doc["web"] as Map<String, Any?>
        assertEquals(2L, (doc["metrics"] as Map<*, *>)["minutes"])
        assertEquals(1L, web["blocked"])
        assertEquals("https://www.khanacademy.org/math?x=1", ((web["visits"] as List<*>)[0] as Map<*, *>)["url"])
        assertFalse(Json.encode(web["sites"]).contains("\"seconds\""))
        // Fire-encoded doc: `at` is a timestamp
        assertTrue(Json.encode(Ed22Client.fsEncode(doc)).contains("timestampValue"))
        // unchanged -> nothing re-sent
        assertEquals(0, hs.flush().uploaded)
        // new activity re-sends that day; a denial is recorded and not retried
        log.append("visit", mapOf("url" to "https://www.khanacademy.org/b", "host" to "www.khanacademy.org", "category" to "education", "studentId" to "k1"))
        deny = true
        assertEquals(1, hs.flush().denied)
        val before = sent.size
        hs.flush(); assertEquals(before, sent.size)
    }

    @Test fun historySyncOfflineKeepsQueue() {
        val dir = Files.createTempDirectory("hs2").toFile()
        val log = SecureLog(dir, ByteArray(32) { 4 })
        log.append("visit", mapOf("url" to "https://a.example/", "host" to "a.example", "category" to "other", "studentId" to "k1"))
        var offline = true
        val hs = HistorySync(log, java.io.File(dir, "state.json"), upsert = { _, _, _ -> Ed22Client.Upsert(true, 200) },
            getToken = { if (offline) throw Ed22Client.AuthError("x", "network") else "t" }, deviceId = "d", getUid = { "u" })
        assertTrue(hs.flush().offline)
        offline = false
        assertEquals(1, hs.flush().uploaded)
    }
}
