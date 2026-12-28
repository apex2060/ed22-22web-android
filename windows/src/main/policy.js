'use strict';
/** Moderation policies: URL filtering, SafeSearch, downloads, permissions. */

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** A host as bookmarks-only compares it: lower case, no trailing dot, no leading "www.". */
function siteHost(host) {
  return String(host || '').toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
}

/** Bookmarks-only: host is a bookmarked site or one of its subdomains. */
function bookmarked(host, sites) {
  const h = siteHost(host);
  return [...sites].some((p) => matchesHost(h, p));
}

function matchesHost(host, pattern) {
  const p = String(pattern).toLowerCase().replace(/^\*\./, '');
  return host === p || host.endsWith('.' + p);
}


function isEd22Host(host) {
  host = String(host || '').toLowerCase();
  return host === 'ed22.org' || host.endsWith('.ed22.org');
}

/** /me and /me/* (trailing slashes ignored). /memory and /me2 are not /me. */
function isParentMePath(pathname) {
  let p = String(pathname || '');
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  p = p.toLowerCase().replace(/\/+$/, '') || '/';
  return p === '/me' || p.startsWith('/me/');
}

/** The one host the lock allows, and the paths it allows there by default (/me is not listed: it is the parent's page, see isParentMePath). */
const LOCK_HOST = 'us.ed22.org';
const DEFAULT_LOCK_PATHS = Object.freeze(['/browser', '/studio']);

/** Clean a configured path list: '/x' entries only, lower-case, no trailing slash, max 20. Empty or bad input gives the default. */
function cleanLockPaths(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const p = String(raw || '').trim().toLowerCase().replace(/\/+$/, '');
    if (/^\/[a-z0-9._~%\-\/]*$/.test(p) && p.length > 1 && p.length <= 100 && !out.includes(p)) out.push(p);
    if (out.length >= 20) break;
  }
  return out.length ? out : [...DEFAULT_LOCK_PATHS];
}

/** True when pathname is one of the allowed paths or below it ("/browser", "/browser/x"; not "/browserx"). Query strings and hashes are not part of a pathname. */
function pathAllowed(pathname, paths) {
  let p = String(pathname || '');
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  p = p.toLowerCase().replace(/\/+$/, '') || '/';
  if (p.split(/[\/\\]/).some((seg) => seg === '..' || seg === '.')) return false; // "/browser/..%2fme" must not slip through
  return cleanLockPaths(paths).some((a) => p === a || p.startsWith(a + '/'));
}

/** Lock to Ed22: only https://us.ed22.org and only the allowed paths (any query string or hash). */
function lockAllows(url, paths) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== LOCK_HOST || u.port) return false;
  if (u.username || u.password) return false;
  return pathAllowed(u.pathname, paths);
}

/**
 * ed22.org pages (https://ed22.org and https://*.ed22.org) always carry exactly one headless=true (same as Android), so the site's own toolbar stays
 * hidden (this app has its own). Other query parameters (raw, in order) and the hash are kept. Any other headless parameter
 * (headless=1, headless=0, a second one) is replaced. Returns the same string when nothing has to change, so it never loops.
 * Other hosts and non-http(s) URLs are returned unchanged.
 */
function withHeadless(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !isEd22Host(u.hostname)) return url;
  const parts = u.search.replace(/^\?/, '').split('&').filter(Boolean);
  const isH = (x) => x.split('=')[0].toLowerCase() === 'headless';
  const hs = parts.filter(isH);
  if (hs.length === 1 && hs[0] === 'headless=true') return url;
  u.search = '?' + [...parts.filter((x) => !isH(x)), 'headless=true'].join('&');
  return u.toString();
}

/** The reverse, for bookmarks and anything stored: removes every headless parameter from an ed22.org URL. */
function stripHeadless(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !isEd22Host(u.hostname) || !/(^|[?&])headless(=|&|$)/i.test(u.search)) return url;
  const rest = u.search.replace(/^\?/, '').split('&').filter((x) => x && x.split('=')[0].toLowerCase() !== 'headless');
  u.search = rest.length ? '?' + rest.join('&') : '';
  return u.toString();
}

/** Returns a reason string if the URL must be blocked, otherwise null. opts.subFrame: the request is for an iframe (the lock only limits pages the child navigates to). */
function blockReason(url, config, opts = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'invalid_url';
  }
  if (u.protocol === 'ed22:' || url === 'about:blank') return null;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'scheme_not_allowed';
  const host = u.hostname.toLowerCase();
  const ed22 = isEd22Host(host.replace(/\.+$/, '')); // "us.ed22.org." (trailing dot) is still ed22.org
  // Parent account pages (/me and /me/*) on any ed22.org host are blocked for the child.
  // This must run before alwaysAllowHosts, which would otherwise let us.ed22.org/me through.
  // Home (/browser) and other ed22 paths stay allowed.
  if (ed22 && isParentMePath(u.pathname)) return 'parent_page';
  // Lock to Ed22 (config._lock() returns the allowed path list while the lock is on, else null): it only limits ed22.org
  // pages. On ed22.org and *.ed22.org the child can only navigate to https://us.ed22.org/<allowed path>. It goes before
  // alwaysAllowHosts so other ed22.org hosts and paths are shut too. Other sites ignore the lock and follow the rules below.
  if (!opts.subFrame && ed22 && typeof config._lock === 'function') {
    const paths = config._lock();
    if (paths && !lockAllows(url, paths)) return 'locked_to_ed22';
  }
  // Out of screen time (1.4.4): everything waits, ed22.org pages included (the app shows a full-window Time's Up screen).
  // The lock and /me rules above run first and are unchanged.
  if (typeof config._timeBlock === 'function') {
    const t = config._timeBlock();
    if (t) return t;
  }
  if ((config.alwaysAllowHosts || []).some((p) => matchesHost(host, p))) return null;
  // Bookmarks only (config._bookmarksOnly() returns the bookmarked sites while it is on for this child, else null): every other site
  // must be the site of one of the child's or family bookmarks.
  if (typeof config._bookmarksOnly === 'function') {
    const sites = config._bookmarksOnly();
    if (sites && !bookmarked(host, sites)) return 'not_bookmarked';
  }
  if (config.allowlistOnly && !(config.allowedHosts || []).some((p) => matchesHost(host, p))) return 'not_on_allowlist';
  if ((config.blockedHosts || []).some((p) => matchesHost(host, p))) return 'blocked_host';
  if (config.blockedCategories && config.blockedCategories.length && config._categorizer) {
    const cat = config._categorizer.categorize(host);
    if (config.blockedCategories.includes(cat)) return `blocked_category:${cat}`;
  }
  return null;
}

/** URL as it is written to the log. By default query strings and fragments are dropped. */
function sanitizeUrlForLog(url, logFullUrl) {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    if (!logFullUrl) {
      u.search = '';
      u.hash = '';
    }
    return stripHeadless(u.toString());
  } catch {
    return '';
  }
}

/** If the URL is a search engine query without SafeSearch, return a corrected URL. */
function safeSearchRedirect(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase();
  const set = (k, v) => {
    if (u.searchParams.get(k) === v) return null;
    u.searchParams.set(k, v);
    return u.toString();
  };
  if (/(^|\.)google\.[a-z.]+$/.test(h) && (u.pathname === '/search' || u.pathname === '/images')) return set('safe', 'active');
  if (/(^|\.)bing\.com$/.test(h) && u.pathname.startsWith('/search')) return set('adlt', 'strict');
  if (/(^|\.)duckduckgo\.com$/.test(h) && u.searchParams.has('q')) return set('kp', '1');
  if (/(^|\.)search\.yahoo\.com$/.test(h)) return set('vm', 'r');
  return null;
}

const YT_HOSTS = ['youtube.com', 'm.youtube.com', 'youtubei.googleapis.com', 'youtube.googleapis.com', 'youtube-nocookie.com'];

/**
 * Install request-level policies on an Electron session.
 * @param {Electron.Session} ses
 * @param {object} config
 * @param {{onBlocked:(d:{url:string,reason:string,webContentsId?:number})=>void, onDownload:(d:object)=>void}} hooks
 */
function applyPolicies(ses, config, hooks) {
  ses.webRequest.onBeforeRequest((details, cb) => {
    // No mixed content (Android: MIXED_CONTENT_NEVER_ALLOW): an https page loads nothing over plain http.
    if (details.resourceType !== 'mainFrame' && /^http:/i.test(details.url) && isHttpsPage(details)) return cb({ cancel: true });
    if (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') {
      const reason = blockReason(details.url, config, { subFrame: details.resourceType === 'subFrame' });
      if (reason) {
        if (details.resourceType === 'mainFrame') hooks.onBlocked({ url: details.url, reason, webContentsId: details.webContentsId });
        return cb({ cancel: true });
      }
      if (config.enforceSafeSearch) {
        const r = safeSearchRedirect(details.url);
        if (r) return cb({ redirectURL: r });
      }
      // ed22.org pages get headless=true before they load (one request, no second load). A plain GET only: a form POST is left alone.
      if (config.ed22Headless !== false && details.resourceType === 'mainFrame' && (!details.method || details.method === 'GET')) {
        const h = withHeadless(details.url);
        if (h !== details.url) return cb({ redirectURL: h });
      }
    }
    cb({});
  });

  if (config.youtubeRestrict) {
    ses.webRequest.onBeforeSendHeaders((details, cb) => {
      const h = hostOf(details.url);
      if (YT_HOSTS.some((y) => matchesHost(h, y))) {
        details.requestHeaders['YouTube-Restrict'] = config.youtubeRestrict; // "Moderate" | "Strict"
      }
      cb({ requestHeaders: details.requestHeaders });
    });
  }

  ses.on('will-download', (_event, item) => {
    const info = { host: hostOf(item.getURL()), filename: item.getFilename(), mime: item.getMimeType() };
    const ext = (info.filename.split('.').pop() || '').toLowerCase();
    if (config.blockDownloads || (config.blockedDownloadExtensions || []).includes(ext)) {
      item.cancel();
      hooks.onDownload({ ...info, state: 'blocked' });
      return;
    }
    item.once('done', (_e, state) => hooks.onDownload({ ...info, state }));
  });

  // Never let pages launch outside applications. Camera, microphone and location follow the parent's setting
  // (allow by default); everything else follows Chromium defaults.
  const allowed = (permission, mediaTypes) => {
    if (permission === 'openExternal' || (config.deniedPermissions || []).includes(permission)) return false;
    const access = typeof config._access === 'function' ? config._access : () => 'allow';
    for (const type of deviceTypes(permission, mediaTypes)) if (access(type) === 'block') return false;
    return true;
  };
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => cb(allowed(permission, (details && details.mediaTypes) || ['audio', 'video'])));
  ses.setPermissionCheckHandler((_wc, permission, _origin, details) => allowed(permission, details && details.mediaType ? [details.mediaType] : ['audio', 'video']));
}

/** 'camera' | 'microphone' | 'location' a permission request touches. */
function deviceTypes(permission, mediaTypes) {
  if (permission === 'geolocation') return ['location'];
  if (permission !== 'media') return [];
  const out = [];
  const m = Array.isArray(mediaTypes) ? mediaTypes : [];
  if (m.includes('video')) out.push('camera');
  if (m.includes('audio')) out.push('microphone');
  return out;
}

/** True when the request comes from an https page (its frame, else the tab). */
function isHttpsPage(details) {
  try {
    const f = details.frame && details.frame.url;
    if (f) return /^https:/i.test(f);
    const wc = details.webContents;
    return !!wc && /^https:/i.test(wc.getURL());
  } catch {
    return false;
  }
}

const ACCESS_TYPES = ['camera', 'microphone', 'location'];
/** 'allow' | 'block' for a device type: the parent's choice on this computer, else the managed config, else allow. */
function accessOf(type, parentChoice, config) {
  const ok = (v) => v === 'allow' || v === 'block';
  if (parentChoice && ok(parentChoice[type])) return parentChoice[type];
  const k = { camera: 'cameraAccess', microphone: 'microphoneAccess', location: 'locationAccess' }[type];
  return config && ok(config[k]) ? config[k] : 'allow';
}

module.exports = { LOCK_HOST, DEFAULT_LOCK_PATHS, cleanLockPaths, pathAllowed, lockAllows, withHeadless, stripHeadless, deviceTypes, accessOf, ACCESS_TYPES, isHttpsPage, applyPolicies, blockReason, sanitizeUrlForLog, safeSearchRedirect, hostOf, matchesHost, siteHost, isEd22Host, isParentMePath };
