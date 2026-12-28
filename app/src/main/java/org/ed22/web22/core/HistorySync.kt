package org.ed22.web22.core

import java.io.File
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/**
 * Hands each child's 22 Web history + stats to the Little Explorer kiosk (org.ed22.kiosk), which is
 * signed in to Ed22 and writes it to that child's record (same path and shape as 22Web desktop 1.1.2,
 * the activity collection /me's Activity tab reads):
 *
 *   students/{studentId}/team/portfolio/activity/22web:YYYY-MM-DD (kiosk merges visits.{deviceId})
 *   { v:1, studentId, kind:'progress', source:{addon:'22web', ref:{deviceId}}, title:'Browsing in 22 Web',
 *     summary, metrics:{minutes, pages, count}, at, by, byRole:'system', href:'', dedupeKey,
 *     web:{date, deviceId, platform:'android', activeSeconds, pageViews, blocked,
 *          sites:[{host, category, minutes, visits}], visits:[{at, url, title, host, kind}]} }
 *
 * One document per child per local day. The local SecureLog is the source and is never changed. Days are
 * rebuilt from the log on every flush and only re-sent when their content changed; a day stays queued
 * (state file) until the kiosk acknowledges it; a refusal (denied) is recorded and not retried.
 * `by` is left empty: the kiosk fills in its signed-in account.
 * Maps never use a `seconds` field (Fire.clean on /me would turn those maps into Dates).
 */
class HistorySync(
    private val log: SecureLog,
    private val stateFile: File,
    /** Hands one day to the kiosk. */
    private val send: (studentId: String, date: String, doc: Map<String, Any?>) -> Ack,
    /** True when the kiosk is installed, verified and signed in (else everything stays queued). */
    private val available: () -> Boolean,
    private val deviceId: String,
    private val lookbackDays: Int = 14,
    private val now: () -> Long = { System.currentTimeMillis() },
    private val zone: ZoneId = ZoneId.systemDefault(),
) {
    /** The kiosk's answer for one day. ok = accepted (written, or queued in the kiosk's Firestore cache). */
    data class Ack(val ok: Boolean, val denied: Boolean = false, val reason: String = "") {
        companion object {
            /** Maps the kiosk's `result` string: ok / queued -> accepted, denied -> not retried, anything else -> retry. */
            fun of(result: String?, reason: String? = null): Ack = when (result) {
                "ok", "queued" -> Ack(true, reason = result)
                "denied" -> Ack(false, true, reason ?: "denied")
                else -> Ack(false, false, reason ?: result ?: "no_answer")
            }
        }
    }

    data class Result(val uploaded: Int, val failed: Int, val denied: Int, val queued: Int, val offline: Boolean = false)

    companion object {
        const val ADDON = "22web"
        const val MAX_VISITS = 500
        const val MAX_SITES = 50
        const val MAX_ATTEMPTS = 20
        fun docId(date: String) = "22web:$date" // one doc per child per day (the kiosk owns the write)
        /** The day as JSON for the kiosk (`at` as an ISO-8601 string; the kiosk turns it back into a timestamp). */
        fun toWire(doc: Map<String, Any?>): String = Json.encode(doc.mapValues { (k, v) -> if (k == "at" && v is Instant) v.toString() else v })
        fun path(studentId: String, date: String) = "students/$studentId/team/portfolio/activity/${docId(date)}"
        /** ed22.org pages are not browsing (Linux 0.3.6): left out of the day; the kiosk's screen time still counts them. */
        fun ed22Host(h: String?) = Regex("(^|\\.)ed22\\.org$", RegexOption.IGNORE_CASE).containsMatchIn(h.orEmpty())

        fun minutes(sec: Double) = when { sec <= 0 -> 0L; sec < 60 -> 1L; else -> Math.round(sec / 60) }

        /** The activity-v1 document for one student and day, or null when there was no activity. */
        fun buildDay(entries: List<SecureLog.Entry>, studentId: String, date: String, deviceId: String, zone: ZoneId): Map<String, Any?>? {
            val mine = entries.filter { it.data["studentId"] == studentId && !ed22Host(it.data["host"] as? String) }
            val visits = mine.filter { it.type == "visit" }.sortedByDescending { it.ts }
            val blocked = mine.count { it.type == "blocked" }
            class S(val host: String, var category: String, var sec: Double = 0.0, var visits: Int = 0)
            val sites = LinkedHashMap<String, S>()
            fun site(e: SecureLog.Entry) = (e.data["host"] as? String ?: "").let { h ->
                sites.getOrPut(h) { S(h, e.data["category"] as? String ?: "other") } }
            var active = 0.0
            for (e in mine) when (e.type) {
                "time" -> { val s = e.data["seconds"].asNum(); active += s; if ((e.data["host"] as? String).orEmpty().isNotEmpty()) site(e).sec += s }
                "visit" -> if ((e.data["host"] as? String).orEmpty().isNotEmpty()) site(e).visits++
            }
            val inputs = TypedText.dayInputs(mine, studentId)
            if (visits.isEmpty() && active <= 0 && blocked == 0 && inputs.isEmpty()) return null
            val siteList = sites.values.sortedWith(compareByDescending<S> { it.sec }.thenByDescending { it.visits }).take(MAX_SITES)
                .map { mapOf("host" to it.host, "category" to it.category, "minutes" to minutes(it.sec), "visits" to it.visits) }
            val mins = minutes(active)
            val pages = visits.size
            val top = siteList.take(5).joinToString(", ") { (it["host"] as String).removePrefix("www.") }
            val summary = listOf("$mins min", "$pages page${if (pages == 1) "" else "s"}", if (blocked > 0) "$blocked blocked" else "",
                if (top.isNotEmpty()) "Top: $top" else "").filter { it.isNotEmpty() }.joinToString(" · ").take(280)
            val lastAt = visits.firstOrNull()?.let { Instant.ofEpochMilli(it.ts) }
                ?: LocalDate.parse(date).atTime(12, 0).atZone(zone).toInstant()
            val dev = deviceId.take(80)
            return linkedMapOf(
                "v" to 1L, "studentId" to studentId, "kind" to "progress",
                "source" to mapOf("addon" to ADDON, "ref" to mapOf("deviceId" to dev)),
                "title" to "Browsing in 22 Web", "summary" to summary,
                "metrics" to mapOf("minutes" to mins, "pages" to pages.toLong(), "count" to pages.toLong()),
                "at" to lastAt, "by" to "", "byRole" to "system", "href" to "", "dedupeKey" to docId(date),
                "web" to linkedMapOf(
                    "date" to date, "deviceId" to dev, "platform" to "android",
                    "activeSeconds" to Math.round(active), "pageViews" to pages.toLong(), "blocked" to blocked.toLong(),
                    "sites" to siteList,
                    "visits" to run {
                        val shown = visits.take(MAX_VISITS)
                        val asc = shown.asReversed()
                        val byVisit = Array(asc.size) { mutableListOf<Map<String, Any?>>() }
                        for (s in mine.filter { it.type == "snap" }.sortedBy { it.ts }) {
                            val id = s.data["id"] as? String ?: continue
                            val kind = s.data["kind"] as? String ?: continue
                            val url = s.data["url"] as? String ?: continue
                            if (!SnapStore.validId(id) || kind !in SnapStore.KINDS) continue
                            var idx = -1
                            for (i in asc.indices) {
                                if (asc[i].ts <= s.ts) idx = i else break
                            }
                            while (idx >= 0 && (asc[idx].data["url"] as? String) != url) idx--
                            if (idx < 0) continue
                            val list = byVisit[idx]
                            val snap = mapOf("id" to id, "kind" to kind, "at" to Instant.ofEpochMilli(s.ts).toString())
                            val prev = if (kind == "10m") -1 else list.indexOfFirst { it["kind"] == kind } // 10m snaps repeat: keep each one
                            if (prev >= 0) list[prev] = snap
                            else if (list.size < SnapStore.MAX_SNAPS_PER_VISIT) list.add(snap)
                        }
                        val pageRows = shown.mapIndexed { idx, v ->
                            val snaps = byVisit[asc.size - 1 - idx].toList()
                            linkedMapOf<String, Any?>(
                                "at" to Instant.ofEpochMilli(v.ts).toString(),
                                "url" to (v.data["url"] as? String ?: ""),
                                "title" to (v.data["title"] as? String ?: ""),
                                "host" to (v.data["host"] as? String ?: ""),
                                "kind" to "visit",
                            ).apply { if (snaps.isNotEmpty()) put("snaps", snaps) }
                        }
                        // The kiosk copies web.visits into visits.{device}.pages as-is and drops other web fields,
                        // so the day's typed text rides as one carrier page (kind "inputs", no url) that /me hides from Pages.
                        if (inputs.isEmpty()) pageRows else listOf(linkedMapOf<String, Any?>("kind" to TypedText.CARRIER, "inputs" to inputs)) + pageRows
                    },
                ),
            )
        }
    }

    private fun loadState(): MutableMap<String, MutableMap<String, Any?>> = try {
        Json.parseObject(stateFile.readText()).mapValues { it.value.asMap().toMutableMap() }.toMutableMap()
    } catch (e: Exception) { mutableMapOf() }

    private fun saveState(s: Map<String, Map<String, Any?>>) {
        stateFile.parentFile?.mkdirs()
        val keep = s.entries.sortedBy { it.key.substringAfter('|') }.takeLast(200).associate { it.key to it.value }
        val tmp = File(stateFile.path + ".tmp"); tmp.writeText(Json.encode(keep)); tmp.renameTo(stateFile)
    }

    /** What would be sent now: (studentId, date, path, doc, hash), skipping days already sent unchanged or denied. */
    fun pending(): List<Triple<String, String, Map<String, Any?>>> {
        val state = loadState()
        val today = LocalDate.ofInstant(Instant.ofEpochMilli(now()), zone)
        val out = mutableListOf<Triple<String, String, Map<String, Any?>>>()
        for (i in 0 until lookbackDays) {
            val date = today.minusDays(i.toLong()).toString()
            val entries = log.readSegment(date)
            val students = entries.mapNotNull { (it.data["studentId"] as? String)?.takeIf { s -> s.isNotEmpty() } }.toSortedSet()
            for (sid in students) {
                val doc = buildDay(entries, sid, date, deviceId, zone) ?: continue
                val hash = Signing.sha256(Json.encode(doc["web"]) + doc["summary"])
                val st = state["$sid|$date"]
                if (st != null && (st["denied"] == true || (st["ok"] == true && st["hash"] == hash))) continue
                if (st != null && st["hash"] == hash && st["attempts"].asNum() >= MAX_ATTEMPTS) continue
                out += Triple("$sid|$date", hash, doc)
            }
        }
        return out
    }

    @Synchronized
    fun flush(): Result {
        val todo = pending()
        if (todo.isEmpty()) return Result(0, 0, 0, 0)
        if (!(try { available() } catch (e: Exception) { false })) return Result(0, 0, 0, todo.size, offline = true)
        val state = loadState()
        var up = 0; var failed = 0; var denied = 0
        for ((key, hash, doc) in todo) {
            val (sid, date) = key.split('|')
            val prev = state[key]
            val attempts = if (prev?.get("hash") == hash) prev["attempts"].asNum().toLong() + 1 else 1L
            val r = try { send(sid, date, doc) } catch (e: Exception) { Ack(false, false, "ipc") }
            state[key] = mutableMapOf("hash" to hash, "ok" to r.ok, "denied" to r.denied, "attempts" to attempts, "reason" to r.reason, "at" to now())
            when { r.ok -> up++; r.denied -> denied++; else -> failed++ }
        }
        saveState(state)
        return Result(up, failed, denied, failed)
    }
}
