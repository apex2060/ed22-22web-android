package org.ed22.web22.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamPlanTest {
    @Test
    fun validStartChecksSchemeTicketChannelAndOrigin() {
        assertTrue(StreamPlan.validStart(
            "wss://atfiliate-realtime-c1aa4a409c06.herokuapp.com/ws",
            "rt1.payload.sig",
            "ed22:generic:web22_exp_parent1_dev1",
            "https://us.ed22.org",
        ))
        assertFalse(StreamPlan.validStart("ws://insecure/ws", "rt1.a.b", "ed22:generic:web22_exp_parent1_dev1", "https://us.ed22.org"))
        assertFalse(StreamPlan.validStart("wss://ok/ws", "badtoken", "ed22:generic:web22_exp_parent1_dev1", "https://us.ed22.org"))
        assertFalse(StreamPlan.validStart("wss://ok/ws", "rt1.a.b", "ed22:textbook:stu1:std1", "https://us.ed22.org"))
        assertFalse(StreamPlan.validStart("wss://ok/ws", "rt1.a.b", "ed22:generic:web22_exp*", "https://us.ed22.org"))
        assertFalse(StreamPlan.validStart("wss://ok/ws", "rt1.a.b", "ed22:generic:web22_exp_parent1_dev1", "http://us.ed22.org"))
    }

    @Test
    fun chunkFrameFitsWithinGenericEventMaxBytes() {
        val fakeBase64 = "A".repeat(48_000)
        val chunks = StreamPlan.chunkFrame(
            frameId = 7,
            base64 = fakeBase64,
            url = "https://example.com/" + "x".repeat(400),
            w = 480,
            h = 960,
            ts = 1_700_000_000_000L,
        )
        assertEquals(15, chunks.size)
        val reassembled = StringBuilder()
        for ((idx, chunk) in chunks.withIndex()) {
            val bytes = Json.encode(chunk).toByteArray(Charsets.UTF_8).size
            assertTrue("chunk $idx exceeded 4096 bytes: $bytes", bytes <= StreamPlan.MAX_EVENT_BYTES)
            assertEquals("c", chunk["k"])
            assertEquals(7, chunk["f"])
            assertEquals(idx, chunk["i"])
            assertEquals(chunks.size, chunk["n"])
            reassembled.append(chunk["d"] as String)
        }
        assertEquals(fakeBase64, reassembled.toString())
        assertEquals(StreamPlan.MAX_URL_CHARS, (chunks[0]["url"] as String).length)
    }

    @Test
    fun nextDelayThrottlesLargeFramesBelowRateLimit() {
        assertEquals(StreamPlan.FRAME_INTERVAL_MS, StreamPlan.nextDelayMs(1))
        assertEquals(StreamPlan.FRAME_INTERVAL_MS, StreamPlan.nextDelayMs(10))
        assertTrue(StreamPlan.nextDelayMs(15) >= 1275L)
    }

    @Test
    fun frameDeduperSkipsUnchangedBytesAndUrl() {
        val d = StreamPlan.FrameDeduper()
        val a = byteArrayOf(1, 2, 3, 4)
        val b = byteArrayOf(1, 2, 3, 5)
        assertFalse(d.isDuplicate(a, "https://a.test"))
        assertTrue(d.isDuplicate(a.copyOf(), "https://a.test"))
        assertFalse(d.isDuplicate(a, "https://b.test"))
        assertFalse(d.isDuplicate(b, "https://b.test"))
        d.reset()
        assertFalse(d.isDuplicate(b, "https://b.test"))
    }

    @Test
    fun streamSessionAutoStopsOnViewerLeaveNoViewerAndMaxDuration() {
        val s1 = StreamPlan.StreamSession(startedAtMs = 1_000L)
        assertNull(s1.onViewers(0))
        assertNull(s1.checkTimeout(10_000L))
        assertEquals("no_viewer", s1.checkTimeout(21_000L))

        val s2 = StreamPlan.StreamSession(startedAtMs = 1_000L)
        assertNull(s2.onViewers(1))
        assertTrue(s2.viewerSeen)
        assertNull(s2.checkTimeout(30_000L))
        assertEquals("viewer_left", s2.onViewers(0))

        val s3 = StreamPlan.StreamSession(startedAtMs = 1_000L)
        assertNull(s3.onViewers(1))
        assertEquals("max_duration", s3.checkTimeout(1_000L + StreamPlan.MAX_DURATION_MS))
    }

    @Test
    fun parseServerFrameHandlesJoinedPresenceAndStop() {
        val j = StreamPlan.parseServerFrame(
            """{"op":"joined","self":{"uid":"dev:d1"},"presence":[{"uid":"dev:d1"},{"uid":"parent1"}]}""",
            "",
        ) as StreamPlan.ServerEvent.Joined
        assertEquals("dev:d1", j.selfUid)
        assertEquals(1, j.otherViewers)

        val p = StreamPlan.parseServerFrame(
            """{"op":"presence","action":"leave","presence":[{"uid":"dev:d1"}]}""",
            "dev:d1",
        ) as StreamPlan.ServerEvent.Presence
        assertEquals(0, p.otherViewers)

        val st = StreamPlan.parseServerFrame(
            """{"op":"msg","type":"event","data":{"k":"stop"}}""",
            "dev:d1",
        )
        assertTrue(st is StreamPlan.ServerEvent.StopRequested)
    }

    @Test
    fun chunkAuditFitsWithinGenericEventMaxBytesAndReassembles() {
        val auditId = "8f3c0123456789ab"
        val fakeBase64 = "B".repeat(120_000)
        val chunks = StreamPlan.chunkAudit(auditId, fakeBase64)
        assertEquals(36, chunks.size)
        val reassembled = StringBuilder()
        for ((idx, chunk) in chunks.withIndex()) {
            val bytes = Json.encode(chunk).toByteArray(Charsets.UTF_8).size
            assertTrue("audit chunk $idx exceeded 4096 bytes: $bytes", bytes <= StreamPlan.MAX_EVENT_BYTES)
            assertEquals("ac", chunk["k"])
            assertEquals(auditId, chunk["id"])
            assertEquals(idx, chunk["i"])
            assertEquals(chunks.size, chunk["n"])
            if (idx == 0) assertEquals("image/webp", chunk["mime"])
            else assertNull(chunk["mime"])
            reassembled.append(chunk["d"] as String)
        }
        assertEquals(fakeBase64, reassembled.toString())
        assertTrue(StreamPlan.chunkAudit("../bad", fakeBase64).isEmpty())
        assertTrue(StreamPlan.chunkAudit(auditId, "").isEmpty())
    }

    @Test
    fun auditChunkDelayPacesAfterBurst() {
        assertEquals(0L, StreamPlan.auditChunkDelayMs(0))
        assertEquals(0L, StreamPlan.auditChunkDelayMs(StreamPlan.AUDIT_BURST - 1))
        assertEquals(StreamPlan.AUDIT_CHUNK_DELAY_MS, StreamPlan.auditChunkDelayMs(StreamPlan.AUDIT_BURST))
        assertEquals(5L * StreamPlan.AUDIT_CHUNK_DELAY_MS, StreamPlan.auditChunkDelayMs(StreamPlan.AUDIT_BURST + 4))
    }

    @Test
    fun auditErrAndAckParseCleanly() {
        val err = StreamPlan.auditErrData("0123456789abcdef", "not_found")
        assertEquals("ae", err["k"])
        assertEquals("0123456789abcdef", err["id"])
        assertEquals("not_found", err["err"])
        val ackJson = """{"op":"msg","channel":"ed22:generic:web22_dev1","type":"event","data":{"k":"ack","id":"0123456789abcdef"}}"""
        assertEquals(StreamPlan.ServerEvent.AuditAck("0123456789abcdef"), StreamPlan.parseServerFrame(ackJson, "dev:1"))
    }
}
