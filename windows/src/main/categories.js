'use strict';
/** Maps a hostname to a usage category. Longest matching domain suffix wins. */

const DEFAULT_CATEGORIES = {
  education: [
    'khanacademy.org', 'quizlet.com', 'edpuzzle.com', 'desmos.com', 'ixl.com', 'brainpop.com',
    'newsela.com', 'commonlit.org', 'code.org', 'scratch.mit.edu', 'duolingo.com', 'classroom.google.com',
    'instructure.com', 'schoology.com', 'clever.com', 'nearpod.com', 'kahoot.it', 'kahoot.com',
    'coursera.org', 'edx.org', 'ed22.org', 'readworks.org', 'prodigygame.com', 'mathway.com',
    'pbslearningmedia.org', 'typing.com', 'flocabulary.com', 'gimkit.com', 'blooket.com',
  ],
  reference: [
    'wikipedia.org', 'britannica.com', 'wolframalpha.com', 'dictionary.com', 'merriam-webster.com',
    'thesaurus.com', 'nationalgeographic.com', 'archive.org', 'smithsonianmag.com', 'worldbook.com',
  ],
  search: ['google.com', 'bing.com', 'duckduckgo.com', 'search.yahoo.com', 'ecosia.org', 'kiddle.co'],
  productivity: [
    'docs.google.com', 'drive.google.com', 'sheets.google.com', 'slides.google.com', 'sites.google.com',
    'office.com', 'microsoft365.com', 'onedrive.live.com', 'sharepoint.com', 'canva.com', 'notion.so',
    'padlet.com', 'flip.com', 'grammarly.com',
  ],
  communication: [
    'mail.google.com', 'outlook.live.com', 'outlook.office.com', 'meet.google.com', 'zoom.us',
    'teams.microsoft.com', 'remind.com', 'chat.google.com',
  ],
  ai_tools: [
    'chatgpt.com', 'chat.openai.com', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com',
    'perplexity.ai', 'character.ai',
  ],
  video: [
    'youtube.com', 'youtu.be', 'youtube-nocookie.com', 'vimeo.com', 'netflix.com', 'twitch.tv',
    'disneyplus.com', 'hulu.com', 'max.com', 'primevideo.com', 'dailymotion.com',
  ],
  social: [
    'instagram.com', 'tiktok.com', 'snapchat.com', 'facebook.com', 'x.com', 'twitter.com', 'reddit.com',
    'discord.com', 'pinterest.com', 'tumblr.com', 'threads.net', 'bsky.app',
  ],
  games: [
    'roblox.com', 'coolmathgames.com', 'poki.com', 'crazygames.com', 'miniclip.com', 'epicgames.com',
    'steampowered.com', 'chess.com', 'lichess.org', 'friv.com', 'minecraft.net', 'abcya.com', 'y8.com',
  ],
  news: [
    'cnn.com', 'bbc.com', 'bbc.co.uk', 'nytimes.com', 'npr.org', 'apnews.com', 'reuters.com',
    'foxnews.com', 'wsj.com', 'washingtonpost.com', 'usatoday.com', 'theguardian.com',
  ],
  shopping: ['amazon.com', 'ebay.com', 'walmart.com', 'target.com', 'etsy.com', 'temu.com', 'shein.com'],
};

class Categorizer {
  constructor(overrides = {}) {
    this.map = new Map();
    for (const [cat, domains] of Object.entries(DEFAULT_CATEGORIES)) for (const d of domains) this.map.set(d, cat);
    // School-specific overrides win, e.g. {"youtube.com": "education"}
    for (const [d, cat] of Object.entries(overrides || {})) this.map.set(d.toLowerCase().replace(/^\*\./, ''), cat);
  }

  categorize(host) {
    if (!host) return 'other';
    host = host.toLowerCase().replace(/\.$/, '');
    const parts = host.split('.');
    for (let i = 0; i < parts.length - 1; i++) {
      const cand = parts.slice(i).join('.');
      if (this.map.has(cand)) return this.map.get(cand);
    }
    if (/\.edu$/.test(host) || /(^|\.)k12\./.test(host)) return 'education';
    if (/\.gov$/.test(host)) return 'reference';
    return 'other';
  }
}

module.exports = { Categorizer, DEFAULT_CATEGORIES, CATEGORY_NAMES: [...Object.keys(DEFAULT_CATEGORIES), 'other'] };
