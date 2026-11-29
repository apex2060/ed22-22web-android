package org.ed22.web22.core

/** Maps a hostname to a usage category; longest matching domain suffix wins. */
class Categorizer(overrides: Map<String, String> = emptyMap()) {
    private val map = HashMap<String, String>()

    init {
        for ((cat, domains) in DEFAULTS) for (d in domains) map[d] = cat
        for ((d, cat) in overrides) map[d.lowercase().removePrefix("*.")] = cat
    }

    fun categorize(host: String?): String {
        if (host.isNullOrBlank()) return "other"
        val h = host.lowercase().trimEnd('.')
        val parts = h.split('.')
        for (i in 0 until parts.size - 1) map[parts.subList(i, parts.size).joinToString(".")]?.let { return it }
        if (h.endsWith(".edu") || Regex("""(^|\.)k12\.""").containsMatchIn(h)) return "education"
        if (h.endsWith(".gov")) return "reference"
        return "other"
    }

    companion object {
        val DEFAULTS: Map<String, List<String>> = mapOf(
            "education" to listOf(
                "khanacademy.org", "quizlet.com", "edpuzzle.com", "desmos.com", "ixl.com", "brainpop.com",
                "newsela.com", "commonlit.org", "code.org", "scratch.mit.edu", "duolingo.com", "classroom.google.com",
                "instructure.com", "schoology.com", "clever.com", "nearpod.com", "kahoot.it", "kahoot.com",
                "coursera.org", "edx.org", "ed22.org", "readworks.org", "prodigygame.com", "mathway.com",
                "pbslearningmedia.org", "typing.com", "flocabulary.com", "gimkit.com", "blooket.com",
            ),
            "reference" to listOf(
                "wikipedia.org", "britannica.com", "wolframalpha.com", "dictionary.com", "merriam-webster.com",
                "thesaurus.com", "nationalgeographic.com", "archive.org", "smithsonianmag.com", "worldbook.com",
            ),
            "search" to listOf("google.com", "bing.com", "duckduckgo.com", "search.yahoo.com", "ecosia.org", "kiddle.co"),
            "productivity" to listOf(
                "docs.google.com", "drive.google.com", "sheets.google.com", "slides.google.com", "sites.google.com",
                "office.com", "microsoft365.com", "onedrive.live.com", "sharepoint.com", "canva.com", "notion.so",
                "padlet.com", "flip.com", "grammarly.com",
            ),
            "communication" to listOf(
                "mail.google.com", "outlook.live.com", "outlook.office.com", "meet.google.com", "zoom.us",
                "teams.microsoft.com", "remind.com", "chat.google.com",
            ),
            "ai_tools" to listOf(
                "chatgpt.com", "chat.openai.com", "claude.ai", "gemini.google.com", "copilot.microsoft.com",
                "perplexity.ai", "character.ai",
            ),
            "video" to listOf(
                "youtube.com", "youtu.be", "youtube-nocookie.com", "vimeo.com", "netflix.com", "twitch.tv",
                "disneyplus.com", "hulu.com", "max.com", "primevideo.com", "dailymotion.com",
            ),
            "social" to listOf(
                "instagram.com", "tiktok.com", "snapchat.com", "facebook.com", "x.com", "twitter.com", "reddit.com",
                "discord.com", "pinterest.com", "tumblr.com", "threads.net", "bsky.app",
            ),
            "games" to listOf(
                "roblox.com", "coolmathgames.com", "poki.com", "crazygames.com", "miniclip.com", "epicgames.com",
                "steampowered.com", "chess.com", "lichess.org", "friv.com", "minecraft.net", "abcya.com", "y8.com",
            ),
            "news" to listOf(
                "cnn.com", "bbc.com", "bbc.co.uk", "nytimes.com", "npr.org", "apnews.com", "reuters.com",
                "foxnews.com", "wsj.com", "washingtonpost.com", "usatoday.com", "theguardian.com",
            ),
            "shopping" to listOf("amazon.com", "ebay.com", "walmart.com", "target.com", "etsy.com", "temu.com", "shein.com"),
        )
    }
}
