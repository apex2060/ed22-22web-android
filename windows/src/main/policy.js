'use strict';
/** Moderation policies: URL filtering, SafeSearch, downloads, permissions. */

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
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

/** Returns a reason string if the URL must be blocked, otherwise null. */
function blockReason(url, config) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'invalid_url';
  }
  if (u.protocol === 'ed22:' || url === 'about:blank') return null;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'scheme_not_allowed';
  const host = u.hostname.toLowerCase();
  // Parent account pages (/me and /me/*) on any ed22.org host are blocked for the child.
  // This must run before alwaysAllowHosts, which would otherwise let us.ed22.org/me through.
  // Home (/browser) and other ed22 paths stay allowed.
  if (isEd22Host(host) && isParentMePath(u.pathname)) return 'parent_page';
  // Out of screen time: everything but ed22.org (Home /browser included) waits, like the tablet.
  if (!isEd22Host(host) && typeof config._timeBlock === 'function') {
    const t = config._timeBlock();
    if (t) return t;
  }
  if ((config.alwaysAllowHosts || []).some((p) => matchesHost(host, p))) return null;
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
    return u.toString();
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
      const reason = blockReason(details.url, config);
      if (reason) {
        if (details.resourceType === 'mainFrame') hooks.onBlocked({ url: details.url, reason, webContentsId: details.webContentsId });
        return cb({ cancel: true });
      }
      if (config.enforceSafeSearch) {
        const r = safeSearchRedirect(details.url);
        if (r) return cb({ redirectURL: r });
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

module.exports = { deviceTypes, accessOf, ACCESS_TYPES, isHttpsPage, applyPolicies, blockReason, sanitizeUrlForLog, safeSearchRedirect, hostOf, matchesHost, isEd22Host, isParentMePath };
