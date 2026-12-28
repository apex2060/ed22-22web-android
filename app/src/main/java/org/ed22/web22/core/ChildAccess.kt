package org.ed22.web22.core

/** What the parent set for this child that 22 Web enforces itself. Pure, so it is JVM-tested. */
object ChildAccess {
    const val PKG = "org.ed22.web22"
    /** students/{sid}.appAccess key of 22 Web (package dots -> '~'); the same entry Little Explorer and Windows read. */
    const val APP_KEY = "org~ed22~web22"

    /**
     * `lockToEd22 === true` in students/{sid}.appAccess['org~ed22~web22'], from the Firestore REST document
     * (same rule as Windows screentime.js: the entry's package, when it has one, must be 22 Web). Anything else = off.
     */
    fun lockFromStudentDoc(json: String?): Boolean {
        val doc = try { Json.parseObject(json ?: return false) } catch (e: Exception) { return false }
        val fields = { m: Any? -> m.asMap()["mapValue"].asMap()["fields"].asMap() }
        val entry = fields(doc["fields"].asMap()["appAccess"])[APP_KEY]
        val a = fields(entry)
        val pkg = a["package"].asMap()["stringValue"] as? String
        return a["lockToEd22"].asMap()["booleanValue"] == true && (pkg.isNullOrEmpty() || pkg == PKG)
    }

    /**
     * `web22BookmarksOnly === true` on students/{sid}, from the Firestore REST document (the 22 Web Manage switch). Anything else = off.
     */
    fun bookmarksOnlyFromStudentDoc(json: String?): Boolean {
        val doc = try { Json.parseObject(json ?: return false) } catch (e: Exception) { return false }
        return doc["fields"].asMap()["web22BookmarksOnly"].asMap()["booleanValue"] == true
    }

    /**
     * Block reason ("time_<why>") when Little Explorer's access for the 22 Web tool (see [SiteContext.tool]) says the child may not
     * browse, or the time left it reported [ageMs] ago has run out; null when allowed or unknown (no kiosk = no limit).
     */
    fun timeUp(tool: Map<String, Any?>?, ageMs: Long): String? {
        if (tool == null) return null
        val why = (tool["why"] as? String).orEmpty().filter { it.isLetterOrDigit() || it == '_' }.take(20).ifEmpty { "limit" }
        if (tool["allowed"] == false) return "time_$why"
        val left = (tool["leftMs"] as? Number)?.toLong() ?: return null
        return if (left - ageMs <= 0) "time_limit" else null
    }

    /** The line under "Time's Up" for a [timeUp] reason. */
    fun timeUpText(reason: String?): String = when (reason) {
        "time_window" -> "It's outside your screen-time hours."
        "time_off" -> "22 Web is turned off for you right now."
        "time_limit" -> "You've used all your 22 Web time for today."
        else -> "You can't use 22 Web right now."
    }
}
