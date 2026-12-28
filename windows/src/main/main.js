'use strict';
/**
 * 22Web — Ed22's moderated school browser (Chromium via Electron).
 */
const {
  app, BaseWindow, WebContentsView, ipcMain, session: electronSession, powerMonitor, safeStorage, net, protocol, Menu, shell,
} = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const { pathToFileURL } = require('url');

const { loadConfig, HOME_URL } = require('./config');
const { SecureLog } = require('./securelog');
const { Categorizer } = require('./categories');
const { Tracker } = require('./tracker');
const { Reporter } = require('./reporter');
const { applyPolicies, sanitizeUrlForLog, hostOf, blockReason, stripHeadless } = require('./policy');
const { loadOrCreateKey } = require('./keystore');
const { Ed22Client, AuthError, uidFromIdToken } = require('./ed22auth');
const { SessionStore } = require('./session');
const { HistoryStore } = require('./history');
const { HistorySync } = require('./historySync');
const pinlib = require('./parentpin');
const { settingsOf, Usage, timeState, tabletMinutes, countableMs, isTimeUp, grantExtra } = require('./screentime');
const { accessOf, ACCESS_TYPES } = require('./policy');
const F = require('./imagefilter');
const { ImageGuard, Classifier } = require('./imageguard');
const crypto = require('crypto');
const os = require('os');
const ST = require('./sharedtime');
const { buildSiteContext, siteReply } = require('./sitecontext');
const { Updater, statusView, RELEASES_PAGE } = require('./updater');
const { BookmarkStore, bookmarkCollection, pickImage, normalizeUrl, PAGE_IMAGE_JS } = require('./bookmarks');

const UI_HEIGHT = 86;
const PARTITION = 'persist:22web';
const PAGES_DIR = path.join(__dirname, '..', 'renderer', 'pages');

app.setName('22Web');
protocol.registerSchemesAsPrivileged([{ scheme: 'ed22', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// 22Web has no incognito/guest mode at all. Refuse to start with remote debugging enabled.
if (app.commandLine.hasSwitch('remote-debugging-port')) app.exit(1);

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let config, configSource, log, categorizer, tracker, reporter, keyProtection;
let client, sessions, history, historySync, bookmarkStore, updater;
let updateQuitDone = false;
// Sign-in state. Nothing but the gate is shown until step === 'ready' (code accepted AND a child chosen).
//   session = { uid, refreshToken, studentId, studentName, pin, lock }   tokens = { idToken, expiresAt }
let session = null;
let tokens = null;
let gate = { step: 'loading', busy: false, error: '', children: [] };
let parentUnlock = { until: 0, level: 'none' }; // 'full' (PIN ok) | 'nopin' (parent has no PIN set: switch/sign-out only)
const PARENT_WINDOW_MS = 5 * 60 * 1000;
const ready = () => gate.step === 'ready' && !!(session && session.studentId);
const currentStudent = () => (ready() ? session.studentId : null);
let win = null;
let uiView = null;
let panelOpen = false;
const tabs = new Map(); // id -> {id, view, lastLogged}
let activeTabId = null;
let nextTabId = 1;
let installId = '';
// In-memory custom token for signing ed22.org pages in as the parent. Never written to disk or logs.
let siteAuth = { token: null, expiresAt: 0, uid: '' };
// Screen time (screentime.js): usage on this computer, the state now. Settings + tablets' minutes are kept in the session.
let usage = null;
let timeNow = null;
let lastTimeTick = 0;
// Picture filter (imageguard.js); reports go out with this computer's explorerAuth session (never logged).
let guard = null;
let filterQueue = null;
const filterLimiter = new F.RateLimiter(30);
let filterAuth = { token: null, expiresAt: 0 };


// ---------------- logging helpers ----------------

function logVisit(tab, url) {
  if (!/^https?:/i.test(url) || !ready()) return;
  const clean = sanitizeUrlForLog(url, config.logFullUrl);
  if (tab.lastLogged === clean) return; // ignore reloads / duplicate in-page events
  tab.lastLogged = clean;
  const host = hostOf(url);
  const data = { url: clean, host, category: categorizer.categorize(host), tab: tab.id, studentId: session.studentId };
  if (config.logPageTitles) data.title = tab.view.webContents.getTitle().slice(0, 200);
  log.append('visit', data);
}

// ---------------- window / tabs ----------------

function layout() {
  if (!win) return;
  const [width, height] = win.getContentSize();
  uiView.setBounds({ x: 0, y: 0, width, height: panelOpen || !ready() || activeCovered() || timeUp() ? height : UI_HEIGHT });
  for (const [id, t] of tabs) {
    t.view.setVisible(ready() && !timeUp() && id === activeTabId);
    t.view.setBounds({ x: 0, y: UI_HEIGHT, width, height: Math.max(0, height - UI_HEIGHT) });
  }
}

/** Out of time (any limit): the whole window is the Time's Up screen; every tab is hidden and silenced. */
const timeUp = () => isTimeUp(ready(), timeNow);

const activeCovered = () => {
  const t = tabs.get(activeTabId);
  return !!(t && t.covered);
};

/** The toolbar view goes in front of the page while the Parent area or a cover is shown. */
function raiseUi() {
  if (!win || !uiView) return;
  const front = panelOpen || activeCovered() || timeUp();
  win.contentView.removeChildView(uiView);
  win.contentView.addChildView(uiView, front ? undefined : 0);
  layout();
}

function setCovered(tab, on) {
  if (!tab || tab.covered === on) return;
  tab.covered = on;
  if (tab.id === activeTabId) raiseUi();
  pushState();
}

function tabState() {
  const time = ready() && timeNow && timeNow.allowed && timeNow.left !== Infinity ? { left: Math.max(0, Math.floor(timeNow.left)), warn: !!timeNow.warn } : null;
  return {
    covered: activeCovered(),
    timeUp: timeUp() ? { why: timeNow.why, next: timeNow.next || null } : null,
    time,
    activeTabId,
    tabs: [...tabs.values()].map((t) => {
      const wc = t.view.webContents;
      const url = wc.getURL();
      return {
        id: t.id,
        title: wc.getTitle() || url || 'New tab',
        url: url.startsWith('ed22://blocked') ? '' : url,
        loading: wc.isLoading(),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
        audible: wc.isCurrentlyAudible(),
        favicon: t.favicon || null,
      };
    }),
  };
}

let pushTimer = null;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    if (uiView && !uiView.webContents.isDestroyed()) uiView.webContents.send('tabs:state', tabState());
  }, 30);
}

function createTab(url = HOME_URL, { activate = true } = {}) {
  if (!ready()) return null; // no browsing before sign-in + child
  const id = nextTabId++;
  const view = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !!config.allowDevTools,
      safeDialogs: true,
      preload: path.join(__dirname, '..', 'preload', 'site-preload.js'), // window.ed22 on ed22.org pages only
    },
  });
  const tab = { id, view, lastLogged: null, favicon: null, lastNav: null, gen: 0, covered: false };
  tabs.set(id, tab);
  win.contentView.addChildView(view);
  const wc = view.webContents;

  wc.setWindowOpenHandler(({ url: target }) => {
    // Popups open as normal, tracked tabs.
    createTab(target);
    return { action: 'deny' };
  });
  wc.on('did-start-navigation', (e, _u, isInPlace, isMainFrame) => {
    const main = typeof isMainFrame === 'boolean' ? isMainFrame : !!(e && e.isMainFrame);
    const same = typeof isInPlace === 'boolean' ? isInPlace : !!(e && e.isSameDocument);
    if (main && !same) {
      tab.gen++; // a scan that started on the old page is thrown away
      setCovered(tab, false);
    }
  });
  wc.on('did-navigate', (_e, u) => {
    logVisit(tab, u);
    recordNav(tab, u, 'navigate', '');
    pushState();
  });
  wc.on('did-navigate-in-page', (_e, u, isMainFrame) => {
    if (isMainFrame) {
      logVisit(tab, u);
      recordNav(tab, u, 'in-page', wc.getTitle());
    }
    pushState();
  });
  wc.on('page-title-updated', (_e, title) => {
    if (tab.lastNav && history && ready()) history.recordTitle({ studentId: session.studentId, ref: tab.lastNav, title });
  });
  wc.on('did-fail-load', (_e, code, _desc, failedUrl, isMainFrame) => {
    // -20 = ERR_BLOCKED_BY_CLIENT (our policy cancelled the request)
    if (isMainFrame && code === -20) {
      const reason = blockReason(failedUrl, config) || 'blocked';
      const next = /^time_/.test(reason) && timeNow && timeNow.next ? `&n=${timeNow.next}` : '';
      wc.loadURL(`ed22://pages/blocked.html?u=${encodeURIComponent(failedUrl)}&r=${encodeURIComponent(reason)}${next}`);
    }
  });
  wc.on('page-favicon-updated', (_e, icons) => {
    tab.favicon = icons && icons[0];
    pushState();
  });
  for (const ev of ['page-title-updated', 'did-start-loading', 'did-stop-loading', 'audio-state-changed']) wc.on(ev, pushState);
  wc.on('before-input-event', (event, input) => handleShortcut(event, input));
  attachSiteAuth(wc);

  if (timeUp()) wc.setAudioMuted(true);
  wc.loadURL(normalizeInput(url));
  if (activate || activeTabId === null) switchTab(id);
  else layout();
  pushState();
  return id;
}

/** Full-URL history entry for every main-frame navigation, SPA/in-page ones included. */
function recordNav(tab, url, kind, title) {
  if (!history || !ready()) return;
  const ref = history.recordNav({ studentId: session.studentId, url: stripHeadless(url), title, kind, tab: tab.id });
  if (ref) tab.lastNav = ref;
}

function switchTab(id) {
  if (!tabs.has(id)) return;
  tracker && tracker.flush(); // attribute time to the previous tab's site first
  activeTabId = id;
  raiseUi();
  pushState();
}

function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  tracker && tracker.flush();
  win.contentView.removeChildView(t.view);
  t.view.webContents.close();
  tabs.delete(id);
  if (tabs.size === 0) {
    if (ready()) createTab();
    return;
  }
  if (activeTabId === id) switchTab([...tabs.keys()].pop());
  pushState();
}

function activeWc() {
  const t = tabs.get(activeTabId);
  return t ? t.view.webContents : null;
}

/** Top-right overflow menu: bookmark the current page, or open one that was saved. */
function showNavMenu() {
  if (!win || !ready() || !bookmarkStore) return;
  const tab = tabs.get(activeTabId);
  const wc = tab && tab.view.webContents;
  const url = wc && !wc.isDestroyed() ? wc.getURL() : '';
  const sid = session && session.studentId;
  const saved = !!(sid && bookmarkStore.has(sid, url));
  const items = sid ? bookmarkStore.menuList(sid) : [];
  const template = [
    {
      label: saved ? 'Remove bookmark' : 'Bookmark this site',
      enabled: !!(sid && normalizeUrl(url)),
      click: () => { toggleBookmark().catch(() => {}); },
    },
    { type: 'separator' },
    {
      label: 'Bookmarks',
      submenu: items.length
        ? items.map((b) => ({
          label: (b.title || b.url).replace(/[\r\n]+/g, ' ').slice(0, 80).replace(/&/g, '&&'),
          click: () => openBookmark(b.url),
        }))
        : [{ label: 'No bookmarks', enabled: false }],
    },
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
}

function openBookmark(url) {
  if (!ready() || !normalizeUrl(url)) return;
  const wc = activeWc();
  if (wc && !wc.isDestroyed()) wc.loadURL(url);
  else createTab(url);
}

async function toggleBookmark() {
  if (!bookmarkStore || !ready() || !session || !session.studentId) return;
  const tab = tabs.get(activeTabId);
  const wc = tab && tab.view.webContents;
  if (!wc || wc.isDestroyed()) return;
  const url = wc.getURL();
  if (!normalizeUrl(url)) return;
  if (bookmarkStore.has(session.studentId, url)) bookmarkStore.remove(session.studentId, url);
  else {
    let found = null;
    try { found = await wc.executeJavaScript(PAGE_IMAGE_JS, true); } catch { found = null; }
    const img = pickImage({
      og: found && found.og,
      icon: found && found.icon,
      platform: tab.favicon,
    });
    bookmarkStore.add({
      studentId: session.studentId,
      url,
      title: wc.getTitle() || '',
      img,
    });
  }
  bookmarkStore.flush().catch(() => {});
}

function normalizeInput(input) {
  const s = String(input || '').trim();
  if (!s) return HOME_URL;
  if (/^(https?|ed22):\/\//i.test(s) || s === 'about:blank') return s;
  if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(s) && !s.includes(' ')) return 'https://' + s;
  if (/^localhost(:\d+)?(\/.*)?$/.test(s)) return 'http://' + s;
  return config.searchUrl.replace('%s', encodeURIComponent(s));
}

let focusAddressNow = () => {};
/**
 * Keyboard shortcuts. The File/Edit/View menu bar is gone, so the shortcuts it provided live here.
 * Handled in both the page views and the toolbar view.
 */
function handleShortcut(event, input) {
  if (input.type !== 'keyDown') return;
  const mac = process.platform === 'darwin';
  const mod = mac ? input.meta : input.control;
  const key = input.key.toLowerCase();
  // Block DevTools / view-source shortcuts regardless of sign-in state.
  if ((key === 'i' && mod && input.shift) || key === 'f12' || (key === 'u' && mod)) {
    if (!config.allowDevTools) event.preventDefault();
    return;
  }
  if (!ready()) return;
  const act = (fn) => {
    event.preventDefault();
    fn();
  };
  const wc = activeWc();
  if (mod && !input.alt) {
    if (!input.shift && key === 't') return act(() => createTab());
    if (!input.shift && key === 'w') return act(() => closeTab(activeTabId));
    if (!input.shift && key === 'r') return act(() => wc && wc.reload());
    if (key === 'r' && input.shift) return act(() => wc && wc.reloadIgnoringCache());
    if (!input.shift && key === 'l') return act(focusAddressNow);
    if (key === '=' || key === '+') return act(() => wc && wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5)));
    if (key === '-' || key === '_') return act(() => wc && wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -5)));
    if (key === '0') return act(() => wc && wc.setZoomLevel(0));
    if (key === 'tab') {
      return act(() => {
        const ids = [...tabs.keys()];
        if (ids.length > 1) switchTab(ids[(ids.indexOf(activeTabId) + (input.shift ? ids.length - 1 : 1)) % ids.length]);
      });
    }
  }
  if (key === 'f5') return act(() => wc && wc.reload());
  if (key === 'f6') return act(focusAddressNow);
  if (key === 'f11') return act(() => win && win.setFullScreen(!win.isFullScreen()));
  if (input.alt && key === 'arrowleft') return act(() => wc && wc.navigationHistory.goBack());
  if (input.alt && key === 'arrowright') return act(() => wc && wc.navigationHistory.goForward());
}

/** No menu bar at all (Windows/Linux). macOS always has a system menu bar, so it keeps only the app menu. */
function removeMenu() {
  if (process.platform === 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }]));
  else Menu.setApplicationMenu(null);
}

function createWindow() {
  // Unpackaged runs read the repo icon. A packaged Windows build embeds the same
  // file in the exe (see package.json build.win.icon); the window uses that icon
  // when this path is not on disk.
  const opts = { width: 1280, height: 840, minWidth: 640, minHeight: 400, title: '22Web', backgroundColor: '#ffffff', autoHideMenuBar: true };
  const iconPath = path.join(__dirname, '..', '..', 'assets', 'icon.ico');
  if (fs.existsSync(iconPath)) opts.icon = iconPath;
  win = new BaseWindow(opts);
  if (typeof win.removeMenu === 'function') win.removeMenu();
  if (typeof win.setMenuBarVisibility === 'function') win.setMenuBarVisibility(false);
  uiView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'ui-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: !!config.allowDevTools,
    },
  });
  uiView.setBackgroundColor('#00000000');
  win.contentView.addChildView(uiView);
  uiView.webContents.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  uiView.webContents.on('before-input-event', handleShortcut);
  uiView.webContents.on('did-finish-load', pushState);
  win.on('resize', layout);
  win.on('focus', pushState);
  win.on('closed', () => {
    win = null;
    tabs.clear();
  });
  focusAddressNow = () => {
    uiView.webContents.focus();
    uiView.webContents.send('ui:focus-address');
  };
  if (ready()) createTab(HOME_URL);
}

function setPanel(open) {
  panelOpen = !!open;
  // Bring the UI view to the front while the panel is open so it can overlay the page.
  raiseUi();
  // Keyboard focus follows the panel: the toolbar view while it is open (PIN box), the page when it closes.
  const target = panelOpen ? uiView.webContents : activeWc();
  if (target && !target.isDestroyed()) target.focus();
}

// ---------------- IPC from the browser UI ----------------

function fromUi(handler) {
  return (event, ...args) => {
    if (!uiView || event.sender !== uiView.webContents) return undefined; // only our own UI may drive the browser
    return handler(...args);
  };
}

ipcMain.on('web22:typed', (e, entry) => {
  if (!history || !ready() || !session || !session.studentId || !entry || typeof entry !== 'object') return;
  const url = String(entry.url || '');
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return; }
  if (!/^https?:/i.test(url) || /(^|\.)ed22\.org$/i.test(host)) return;
  const text = String(entry.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!text) return;
  const day = require('./securelog').localDate(Date.now());
  const already = history.inputs({ studentId: session.studentId, day }).length;
  if (already >= 200) return;
  history.recordInput({ studentId: session.studentId, url, host, text });
  if (historySync) { historySync.enqueue(session.studentId); historySync.flush().catch(() => {}); }
});
ipcMain.on('tab:new', fromUi((url) => { if (!timeUp()) createTab(url || HOME_URL); }));
ipcMain.on('tab:close', fromUi((id) => closeTab(Number(id))));
ipcMain.on('tab:switch', fromUi((id) => switchTab(Number(id))));
ipcMain.on('nav:go', fromUi((input) => { if (!timeUp()) activeWc()?.loadURL(normalizeInput(input)); }));
ipcMain.on('nav:back', fromUi(() => activeWc()?.navigationHistory.goBack()));
ipcMain.on('nav:forward', fromUi(() => activeWc()?.navigationHistory.goForward()));
ipcMain.on('nav:reload', fromUi(() => activeWc()?.reload()));
ipcMain.on('nav:stop', fromUi(() => activeWc()?.stop()));
ipcMain.on('nav:home', fromUi(() => { if (!timeUp()) activeWc()?.loadURL(HOME_URL); })); // Home is always https://us.ed22.org/browser
ipcMain.on('nav:menu', fromUi(() => showNavMenu()));
ipcMain.on('ui:panel', fromUi((open) => ready() && setPanel(open)));
// The picture-filter cover's Back button: leave the page.
ipcMain.on('cover:back', fromUi(() => {
  const t = tabs.get(activeTabId);
  if (!t) return;
  setCovered(t, false);
  const wc = t.view.webContents;
  if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
  else wc.loadURL(HOME_URL);
}));

// ---------------- sign-in gate: Quick Connect code -> choose child ----------------

const pushGate = () => {
  if (uiView && !uiView.webContents.isDestroyed()) uiView.webContents.send('gate:state', publicGate());
};
const publicGate = () => ({
  step: gate.step,
  busy: gate.busy,
  error: gate.error,
  children: gate.step === 'children' ? gate.children : [],
  student: ready() ? { id: session.studentId, name: session.studentName } : null,
});
function setGate(patch) {
  gate = { ...gate, ...patch };
  layout();
  pushGate();
}
const persist = () => session && sessions.save(session);

/** Load the signed-in parent's email (and correct a missing uid) from the Firebase account. */
async function ensureProfile() {
  if (!session) return;
  try {
    const info = await client.lookupAccount(await idToken());
    let changed = false;
    if (info.uid && info.uid !== session.uid) {
      session.uid = info.uid;
      changed = true;
    }
    if (info.email && info.email !== session.email) {
      session.email = info.email;
      changed = true;
    }
    if (typeof info.name === 'string' && info.name !== (session.name || '')) {
      session.name = info.name; // window.ed22.profile.displayName
      changed = true;
    }
    if (changed) persist();
  } catch {
    /* leave whatever we already have */
  }
}

function isEd22SiteUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (u.protocol !== 'https:') return false;
    if (!(host === 'ed22.org' || host.endsWith('.ed22.org'))) return false;
    if (config && blockReason(url, config)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Mint (or reuse) the same explorerAuth custom token /mobile hands to the kiosk. Never logged. */
async function explorerToken() {
  const jwt = await idToken();
  const uid = uidFromIdToken(jwt) || (session && session.uid) || '';
  if (siteAuth.token && siteAuth.uid === uid && siteAuth.expiresAt - Date.now() > 5 * 60 * 1000) return siteAuth.token;
  const token = await client.mintExplorerToken(jwt, installId);
  siteAuth = { token, uid, expiresAt: Date.now() + 50 * 60 * 1000 };
  return token;
}

function attachSiteAuth(wc) {
  const inject = () => { injectSiteAuth(wc).catch(() => {}); };
  wc.on('dom-ready', inject);
  wc.on('did-finish-load', inject);
  wc.on('dom-ready', () => fireEd22Ready(wc));
}

// ---------------- window.ed22 on ed22.org pages (sitecontext.js, src/preload/site-preload.js) ----------------

function siteContext() {
  if (!ready()) return null;
  const now = Date.now();
  const sid = session.studentId;
  const t = session.time && session.time.sid === sid ? session.time : null;
  let used = null;
  try {
    used = (usage ? usage.minutes(sid, new Date(new Date(now).toDateString()).getTime(), now) : 0) + otherMinutesToday(sid, now);
  } catch { used = null; }
  let historyRows = [];
  try { historyRows = history ? history.query({ studentId: sid, limit: 60 }) : []; } catch { historyRows = []; }
  let marks = [];
  try { marks = bookmarkStore && session.studentId ? bookmarkStore.publicList(session.studentId) : []; } catch { marks = []; }
  return buildSiteContext({ session, version: app.getVersion(), historyRows, settings: t ? t.settings : null, state: timeNow, usedMinutes: used, bookmarks: marks });
}

// Sync answer to the tab preload: the context only for the main frame of one of our tabs on an ed22.org page.
ipcMain.on('ed22:site', (e) => {
  e.returnValue = siteReply(e, {
    isTab: (wc) => [...tabs.values()].some((t) => t.view.webContents === wc),
    isSite: isEd22SiteUrl,
    build: siteContext,
  });
});

/** window.dispatchEvent(new CustomEvent('ed22:ready', {detail: window.ed22})) in the page, after DOMContentLoaded. */
function fireEd22Ready(wc) {
  if (!wc || wc.isDestroyed() || !ready() || !isEd22SiteUrl(wc.getURL())) return;
  wc.executeJavaScript("window.ed22 && window.dispatchEvent(new CustomEvent('ed22:ready', { detail: window.ed22 }))").catch(() => {});
}

/** Sign ed22.org pages in as the same parent, using firebase.auth().signInWithCustomToken (what the site already uses). */
async function injectSiteAuth(wc) {
  if (!wc || wc.isDestroyed() || !ready()) return;
  const url = wc.getURL();
  if (!isEd22SiteUrl(url)) return;
  let token, uid;
  try {
    token = await explorerToken();
    uid = siteAuth.uid;
  } catch (e) {
    console.log(`[22Web] site auth: mint failed${e instanceof AuthError ? '; kind=' + e.kind : ''}`);
    return;
  }
  if (!token || wc.isDestroyed()) return;
  const src = `(() => {
    const TOKEN = ${JSON.stringify(token)};
    const UID = ${JSON.stringify(uid)};
    const go = () => {
      const f = window.firebase;
      if (!f || typeof f.auth !== 'function') return false;
      const auth = f.auth();
      const cur = auth.currentUser;
      if (cur && cur.uid === UID) return true;
      const signIn = () => auth.signInWithCustomToken(TOKEN).catch(function () {});
      if (cur) auth.signOut().then(signIn).catch(function () {});
      else signIn();
      return true;
    };
    if (go()) return;
    const t = setInterval(() => { if (go()) clearInterval(t); }, 80);
    setTimeout(() => clearInterval(t), 20000);
  })()`;
  try {
    await wc.executeJavaScript(src);
  } catch {
    /* page gone; do not log — the script contains a token */
  }
}


/** A valid Firebase id token, refreshed when it is about to expire. Throws AuthError. */
async function idToken() {
  if (!session) throw new AuthError('Please sign in.', 'rejected');
  if (!tokens || tokens.expiresAt - Date.now() < 120000) {
    const t = await client.refresh(session.refreshToken);
    tokens = { idToken: t.idToken, expiresAt: t.expiresAt };
    let changed = false;
    if (t.refreshToken && t.refreshToken !== session.refreshToken) { session.refreshToken = t.refreshToken; changed = true; }
    if (t.uid && t.uid !== session.uid) { session.uid = t.uid; changed = true; }
    if (changed) persist();
  }
  return tokens.idToken;
}

/** Drop everything tied to the previous child/parent: tabs, cookies, cache, the parent unlock. */
async function closeBrowsing() {
  tracker && tracker.flush();
  for (const t of [...tabs.values()]) {
    try {
      win && win.contentView.removeChildView(t.view);
      t.view.webContents.close();
    } catch {
      /* already closed */
    }
  }
  tabs.clear();
  activeTabId = null;
  parentUnlock = { until: 0, level: 'none' };
  panelOpen = false;
  siteAuth = { token: null, expiresAt: 0, uid: '' };
  filterAuth = { token: null, expiresAt: 0 };
  timeNow = null;
  try {
    const ses = session_(); // the browsing session (cookies/logins of whoever was using it)
    await ses.clearStorageData();
    await ses.clearCache();
  } catch {
    /* best effort */
  }
}
const session_ = () => electronSession.fromPartition(PARTITION);

async function loadChildren() {
  const id = await idToken();
  return client.listChildren(id, session.uid);
}

async function toChildPicker(error = '') {
  await closeBrowsing();
  if (session) {
    session.studentId = '';
    session.studentName = '';
    persist();
  }
  setGate({ step: 'children', busy: true, error, children: [] });
  try {
    const children = await loadChildren();
    setGate({ step: 'children', busy: false, error: children.length ? '' : 'No children yet. Add them in Ed22 (My Home), then try again.', children });
  } catch (e) {
    if (e instanceof AuthError && e.kind === 'rejected') return signOut('Please sign in again.');
    setGate({ step: 'children', busy: false, error: e instanceof AuthError ? e.message : 'Could not load your children. Try again.', children: [] });
  }
}

async function signOut(error = '') {
  await closeBrowsing();
  session = null;
  tokens = null;
  sessions.clear();
  config.studentId = '';
  setGate({ step: 'code', busy: false, error, children: [] });
}

async function enterBrowser() {
  config.studentId = session.studentId;
  log.append('student_selected', { studentId: session.studentId });
  setGate({ step: 'ready', busy: false, error: '', children: [] });
  updateTime(Date.now());
  refreshTimeSettings().catch((e) => log.append('time_settings_failed', { error: String((e && e.message) || e).slice(0, 120) }));
  syncShared().catch(() => {});
  setPanel(false);
  if (win && tabs.size === 0) createTab(HOME_URL);
  layout();
  if (historySync) {
    historySync.enqueue(session.studentId);
    historySync.flush().catch(() => {});
  }
  if (bookmarkStore) bookmarkStore.flush().catch(() => {});
}

ipcMain.handle('gate:get', fromUi(() => publicGate()));

ipcMain.handle('gate:redeem', fromUi(async (code) => {
  if (gate.step !== 'code' || gate.busy) return publicGate();
  setGate({ busy: true, error: '' });
  try {
    const customToken = await client.redeem(code);
    const t = await client.signInWithCustomToken(customToken);
    tokens = { idToken: t.idToken, expiresAt: t.expiresAt };
    session = { uid: t.uid || uidFromIdToken(t.idToken), refreshToken: t.refreshToken, studentId: '', studentName: '', email: '', pin: null, lock: { misses: 0, lockedUntil: 0 } };
    persist();
    log.append('signed_in', {});
    await ensureProfile();
    await toChildPicker();
  } catch (e) {
    setGate({ step: 'code', busy: false, error: e instanceof AuthError ? e.message : 'Could not sign in. Try again.' });
  }
  return publicGate();
}));

ipcMain.handle('gate:pick', fromUi(async (studentId) => {
  if (gate.step !== 'children' || gate.busy) return publicGate();
  const child = gate.children.find((c) => c.id === studentId);
  if (!child) return publicGate();
  session.studentId = child.id;
  session.studentName = child.name;
  persist();
  await enterBrowser();
  return publicGate();
}));

ipcMain.handle('gate:retry', fromUi(async () => {
  if (gate.step === 'children' && session) await toChildPicker();
  return publicGate();
}));

// From the picker (nothing is being browsed yet) the parent may start over with a new code.
ipcMain.handle('gate:signout', fromUi(async () => {
  if (gate.step === 'children' || gate.step === 'code') await signOut();
  return publicGate();
}));

// ---------------- parent area: the same parent PIN (profile.pin), then history / stats / switch / sign out ----------------

const unlocked = (level) => Date.now() < parentUnlock.until && (level === 'any' ? parentUnlock.level !== 'none' : parentUnlock.level === level);

ipcMain.handle('parent:info', fromUi(() => {
  if (!ready()) return { email: '', student: null };
  return { email: session.email || '', student: { id: session.studentId, name: session.studentName } };
}));

ipcMain.handle('parent:verify', fromUi(async (entered) => {
  if (!ready()) return { ok: false, error: 'Not signed in.' };
  const now = Date.now();
  const lock = session.lock || { misses: 0, lockedUntil: 0 };
  if (lock.lockedUntil > now) return { ok: false, locked: true, waitMs: lock.lockedUntil - now, error: 'Too many tries. Wait a minute.' };
  entered = String(entered || '');
  let match = null; // true / false / null (could not check)
  let noPin = false;
  let badFormat = false;
  try {
    const jwt = await idToken();
    const pin = await client.getProfilePin(jwt, session.uid);
    if (pinlib.isValidPin(pin)) {
      match = pinlib.pinMatches(entered, pin);
      if (match || !session.pin || !pinlib.matchesHash(String(pin), session.pin)) session.pin = pinlib.hashPin(pin); // keep the offline copy current
    } else if (pin !== null && pin !== undefined && pin !== '') {
      badFormat = true;
      session.pin = null;
    } else {
      noPin = true;
      session.pin = null;
    }
  } catch (e) {
    if (e instanceof AuthError && (e.kind === 'denied' || e.kind === 'rejected')) {
      return { ok: false, error: e.message, email: session.email || '' };
    }
    if (session.pin) match = pinlib.matchesHash(entered, session.pin); // offline: last known PIN
    else return { ok: false, error: e instanceof AuthError ? e.message : 'Could not check the PIN right now. Connect to the internet and try again.', email: session.email || '' };
  }
  const account = { email: session.email || '', student: { id: session.studentId, name: session.studentName } };
  if (badFormat) {
    persist();
    return { ok: false, error: 'The parent PIN on this account is not a 4-digit PIN (1000–9999). Set it in Ed22 (the same PIN used on /mobile).', ...account };
  }
  if (noPin) {
    parentUnlock = { until: now + 2 * 60 * 1000, level: 'nopin' };
    persist();
    return { ok: false, noPin: true, error: 'No parent PIN is set. Set one in Ed22 (the same PIN used on /mobile) to see history.', ...account };
  }
  if (match === null) return { ok: false, error: 'Could not check the PIN right now. Connect to the internet and try again.', ...account };
  session.lock = pinlib.afterAttempt(lock, match, now);
  persist();
  if (!match) {
    if (session.lock.lockedUntil) return { ok: false, locked: true, waitMs: session.lock.lockedUntil - now, error: 'Too many tries. Wait a minute.', ...account };
    return { ok: false, error: 'That PIN is not right.', ...account };
  }
  parentUnlock = { until: now + PARENT_WINDOW_MS, level: 'full' };
  log.append('parent_unlocked', { studentId: session.studentId });
  return { ok: true, ...account };
}));

ipcMain.handle('parent:lock', fromUi(() => {
  parentUnlock = { until: 0, level: 'none' };
  return true;
}));

ipcMain.handle('parent:history', fromUi((q = {}) => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  return { rows: history.query({ studentId: session.studentId, day: /^\d{4}-\d{2}-\d{2}$/.test(q.day || '') ? q.day : null, text: String(q.text || '').slice(0, 200), limit: q.limit }) };
}));

ipcMain.handle('parent:stats', fromUi((q = {}) => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  tracker.flush();
  return history.stats({ studentId: session.studentId, mainLog: log, categorizer, days: q.days });
}));

ipcMain.handle('parent:switchChild', fromUi(async () => {
  if (!ready() || !(unlocked('full') || unlocked('nopin'))) return { error: 'locked' };
  setPanel(false);
  await toChildPicker();
  return publicGate();
}));

ipcMain.handle('parent:signOut', fromUi(async () => {
  if (!ready() || !(unlocked('full') || unlocked('nopin'))) return { error: 'locked' };
  setPanel(false);
  await signOut();
  return publicGate();
}));

// ---------------- screen time (same Ed22 settings and rule code as Little Explorer; screentime.js) ----------------

const dayKeyOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** students/{sid}.deviceTime + the 22 Web App tool, and today's minutes on the parent's tablets. Kept in the session for offline use. */
async function refreshTimeSettings() {
  if (!ready()) return;
  const sid = session.studentId;
  const jwt = await idToken();
  const student = await client.getStudentRules(jwt, sid);
  let tablets = null;
  try {
    tablets = tabletMinutes(await client.listTablets(jwt, session.uid), sid, Date.now());
  } catch {
    /* tablets unknown: keep today's last answer (0 would hand the child the tablet minutes back) */
  }
  if (tablets === null) {
    const p = session.time;
    tablets = p && p.sid === sid && p.date === dayKeyOf(Date.now()) ? p.tablets : 0;
  }
  if (!ready() || session.studentId !== sid) return;
  session.time = { sid, settings: settingsOf(student), tablets, date: dayKeyOf(Date.now()), at: Date.now() };
  persist();
  updateTime(Date.now());
}

function computeTime(now) {
  if (!ready()) return null;
  const sid = session.studentId;
  const t = session.time && session.time.sid === sid ? session.time : null;
  const extra = (session.extra && Number(session.extra[sid])) || 0;
  return timeState({ settings: t ? t.settings : null, sid, now, usage, elsewhereMinutes: t && t.date === dayKeyOf(now) ? t.tablets : 0, extraUntil: extra, others: othersFn(sid) });
}

// ---------------- shared screen time (one record per child per day for every device; sharedtime.js) ----------------

const sharedKey = () => `win-${installId}`;
/** (tool, from, to) -> minutes the child's OTHER devices used, from the last read of the shared record. */
const othersFn = (sid) => (tool, from, to) => (usage ? ST.othersMinutes(usage.shared[sid], sharedKey(), tool, from, to) : 0);
/** Minutes on other devices today: the shared record, or the tablets' old status.deviceTime total when that is more. */
function otherMinutesToday(sid, now) {
  const t = session && session.time && session.time.sid === sid ? session.time : null;
  return Math.max(t && t.date === dayKeyOf(now) ? t.tablets || 0 : 0, othersFn(sid)(ST.ALL, ST.startOfDay(now), now));
}

/**
 * Every 2 minutes (and when a child is chosen): write this computer's minutes per child to the shared record (only the minutes
 * that changed since the last successful write, so offline time goes out when the internet is back), then read the current
 * child's record for today and yesterday (overnight 22 Web rules) and recheck.
 */
let sharedBusy = false;
async function syncShared() {
  if (!ready() || sharedBusy || !usage || !installId) return;
  sharedBusy = true;
  try {
    const now = Date.now();
    const days = [ST.startOfDay(ST.startOfDay(now) - 1), ST.startOfDay(now)];
    const dates = days.map(ST.dayKey);
    const jwt = await idToken();
    const key = sharedKey();
    const meta = { platform: 'windows', name: `Windows ${os.hostname()}`.slice(0, 60), tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '' };
    for (const sid of Object.keys(usage.chunks)) {
      for (let i = 0; i < days.length; i++) {
        const date = dates[i];
        const diff = ST.changed(usage.slots(sid, days[i]), usage.sent[sid] && usage.sent[sid][date]);
        if (!diff) continue;
        const paths = [['studentId'], ['date'], ...['platform', 'name', 'tz', 'at'].map((f) => ['devices', key, f])];
        for (const [tool, slots] of Object.entries(diff)) for (const k of Object.keys(slots)) paths.push(['devices', key, 'use', tool, k]);
        const r = await client.mergeDoc(jwt, ST.docPath(sid, date), { studentId: sid, date, devices: { [key]: { ...meta, at: now, use: diff } } }, paths);
        if (!r.ok && !r.denied) return; // offline / server trouble: try again next time
        // written (or not this parent's child: keep it local and stop retrying)
        const bySid = (usage.sent[sid] = usage.sent[sid] || {});
        const day = (bySid[date] = bySid[date] || {});
        for (const [tool, slots] of Object.entries(diff)) Object.assign((day[tool] = day[tool] || {}), slots);
      }
    }
    const sid = session.studentId;
    for (const date of dates) {
      const doc = await client.getDoc(jwt, ST.docPath(sid, date));
      (usage.shared[sid] = usage.shared[sid] || {})[date] = (doc && typeof doc.devices === 'object' && doc.devices) || {};
    }
    usage.keepDays(dates);
    if (ready()) updateTime(Date.now());
  } finally {
    sharedBusy = false;
    usage.save();
  }
}

/** Tabs that were stopped by a time block go back to the page they were on (new time, new day, hours started). */
function restoreTimeBlockedTabs() {
  for (const t of tabs.values()) {
    const wc = t.view.webContents;
    const url = wc.getURL();
    if (!url.startsWith('ed22://pages/blocked.html')) continue;
    const q = new URL(url).searchParams;
    if (/^time_/.test(q.get('r') || '') && /^https?:/i.test(q.get('u') || '')) wc.loadURL(q.get('u'));
  }
}

/** Recompute; when the child runs out (or gets time back), every non-ed22 tab is reloaded so the block (or the page) shows. */
function updateTime(now) {
  const prev = timeNow;
  timeNow = computeTime(now);
  const was = prev ? prev.allowed : true;
  const is = timeNow ? timeNow.allowed : true;
  if (was !== is) {
    if (timeNow) log.append(is ? 'time_open' : 'time_up', { studentId: session.studentId, why: timeNow.why });
    for (const t of tabs.values()) {
      const wc = t.view.webContents;
      const url = wc.getURL();
      // Out of time: every page (ed22.org too) is replaced by the blocked page, which also stops any video, and is muted.
      if (!is && /^https?:/i.test(url) && blockReason(url, config)) wc.reload();
      wc.setAudioMuted(!is);
    }
    raiseUi();
    const target = timeUp() || panelOpen ? uiView.webContents : activeWc();
    if (target && !target.isDestroyed()) target.focus();
  }
  if (is) restoreTimeBlockedTabs();
  const key = (x) => (x ? `${x.allowed}|${x.warn}|${x.left === Infinity ? '' : Math.floor(x.left)}` : '');
  if (key(prev) !== key(timeNow)) pushState();
}

/** Every 5 s: count the time since the last tick while a child is chosen (focused or not, see countableMs), then recheck. */
let timeTicks = 0;
function timeTick() {
  const now = Date.now();
  // Ryan (Dec 9): every moment the app is open with a child chosen counts, whether the window is focused, behind another
  // window or minimized, and whether or not anyone is touching the keyboard (a movie left playing is still use).
  // Not while the Time's Up screen is showing: a PC left on overnight outside the allowed hours must not use up tomorrow's minutes.
  const ms = countableMs({ ready: ready() && !isTimeUp(ready(), timeNow), now, last: lastTimeTick });
  if (ms > 0) usage.add(session.studentId, now, ms);
  lastTimeTick = now;
  updateTime(now);
  if (++timeTicks % 12 === 0) usage.save();
  if (timeTicks % 60 === 0) refreshTimeSettings().catch(() => {}); // settings + tablets every 5 minutes
  if (timeTicks % 24 === 0) syncShared().catch(() => {}); // the shared record every 2 minutes
}

// ---------------- picture filter ----------------

/** An ID token for this computer's explorerAuth session (claim explorerDevice = installId), what filterCheck checks. Never logged. */
async function filterToken() {
  if (filterAuth.token && filterAuth.expiresAt - Date.now() > 120000) return { token: filterAuth.token, device: installId };
  const custom = await explorerToken();
  const t = await client.signInWithCustomToken(custom);
  filterAuth = { token: t.idToken, expiresAt: t.expiresAt };
  return { token: filterAuth.token, device: installId };
}

function onFlag({ url, kind, src, w, h, hash, verdict }) {
  if (!ready() || !filterLimiter.allow(hash)) return;
  const host = hostOf(url);
  const category = categorizer.categorize(host);
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const seq = log.append('filter_flag', {
    url: sanitizeUrlForLog(url, config.logFullUrl), host, category, kind, src: src && /^https?:/i.test(src) ? sanitizeUrlForLog(src, false) : null,
    dHash: hash, explicit: r3(verdict.explicit), suggestive: r3(verdict.suggestive), action: verdict.action === 'blur' ? 'blurred' : 'reported', studentId: session.studentId,
  });
  const uid = session.uid || '';
  filterQueue.add(F.buildFilterCheck({
    device: { deviceId: `exp_${uid}_${installId}`, schoolId: config.schoolId || null, studentId: session.studentId, app: '22Web', appVersion: app.getVersion(), platform: 'windows', installId },
    ts: Date.now(), pageUrl: url, host, category, kind, src, widthPx: w, heightPx: h, hash, verdict, logSeq: seq,
  }));
  filterQueue.flush().catch(() => {});
}

async function startImageFilter() {
  if (!config.imageFilterEnabled) return;
  const modelPath = app.isPackaged ? path.join(process.resourcesPath, 'model', 'nsfw.onnx') : path.join(__dirname, '..', '..', 'model', 'nsfw.onnx');
  let classifier;
  try {
    classifier = await new Classifier(modelPath).load();
  } catch (e) {
    log.append('filter_unavailable', { reason: 'model_missing_or_invalid' });
    console.log('[22Web] picture filter unavailable:', e && e.message);
    return;
  }
  guard = new ImageGuard({
    classifier,
    intervalMs: config.filterScanIntervalMs,
    thresholds: { blur: Number(config.filterBlurThreshold) || 0.8, report: Number(config.filterReportThreshold) || 0.5, suggestive: Number(config.filterSuggestiveThreshold) || 0.85 },
    current: () => {
      const t = tabs.get(activeTabId);
      if (!ready() || !t || !win || win.isMinimized()) return null;
      return { tab: t, url: t.view.webContents.getURL() };
    },
    cover: (tab) => setCovered(tab, true),
    flag: onFlag,
  });
  guard.start();
  log.append('filter_started', { model: F.MODEL_NAME });
}

// Parent area › Settings: camera / microphone / location (allow or block each, default allow) and screen time.
ipcMain.handle('parent:settings', fromUi(() => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  const access = {};
  for (const t of ACCESS_TYPES) access[t] = accessOf(t, session.access, config);
  const now = Date.now();
  const s = computeTime(now) || {};
  const used = usage ? Math.round(usage.minutes(session.studentId, new Date(new Date(now).toDateString()).getTime(), now)) : 0;
  const t = session.time && session.time.sid === session.studentId ? session.time : null;
  return {
    access,
    time: {
      allowed: s.allowed !== false, why: s.why || 'open', left: s.left === Infinity ? null : Math.floor(s.left || 0), next: s.next || null,
      usedHere: used, tablets: Math.round(otherMinutesToday(session.studentId, now)), loadedAt: t ? t.at : null,
      extraUntil: (session.extra && session.extra[session.studentId]) || null,
    },
  };
}));

ipcMain.handle('parent:setAccess', fromUi((type, value) => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  if (!ACCESS_TYPES.includes(type) || !['allow', 'block'].includes(value)) return { error: 'bad' };
  session.access = { ...(session.access || {}), [type]: value };
  persist();
  log.append('access_set', { type, value, studentId: session.studentId });
  return { ok: true };
}));

// Parent area › Settings › 22 Web version and updates (1.4.3). The updater exists only in the installed or portable
// Windows build with autoUpdate on; elsewhere the panel just shows the version.
function updateView() {
  let v = statusView(updater ? updater.status : null);
  if (!updater && config && config.autoUpdate === false) v = { ...v, text: 'Automatic updates are turned off on this computer (autoUpdate is false in 22web.json).' };
  return { version: app.getVersion(), ...v };
}

ipcMain.handle('parent:update', fromUi(() => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  return updateView();
}));

// "Check for updates": the updater's own check (same checksum, never a downgrade). It runs in the background (a
// download can take a while); the panel polls parent:update until it settles.
ipcMain.handle('parent:checkUpdate', fromUi(() => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  if (updater) {
    log.append('update_check_manual', {});
    updater.check().catch(() => {});
  }
  return updateView();
}));

// "Restart to update": install the downloaded setup now, the same silent way as on quit (UAC as usual), then quit;
// setup reopens 22Web when it finishes. If approval is declined, 22Web keeps running and the button stays.
ipcMain.handle('parent:restartUpdate', fromUi(async () => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  if (!updater) return updateView();
  const started = await updater.installStaged({ now: true }).catch(() => false);
  if (started) {
    updateQuitDone = true; // setup is already running: before-quit must not try again
    setTimeout(() => app.quit(), 300);
    return { ...updateView(), restarting: true };
  }
  return updateView();
}));

// Portable copies: open the release page in the parent's normal web browser (only this repo's releases).
ipcMain.handle('parent:openRelease', fromUi((url) => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  url = String(url || '');
  if (!url.startsWith(RELEASES_PAGE + '/') || /[\s"'<>]/.test(url)) return { error: 'bad' };
  shell.openExternal(url).catch(() => {});
  return { ok: true };
}));

// "30 more minutes" (from now, or from the end of extra time still running), like the tablet's PIN grant. One end time
// per child covers every limit (daily limit, hours, 22 Web rules), the screen goes back to normal right away.
ipcMain.handle('parent:moreTime', fromUi(() => {
  if (!ready() || !unlocked('full')) return { error: 'locked' };
  const sid = session.studentId, now = Date.now();
  session.extra = grantExtra(session.extra, sid, now);
  persist();
  log.append('time_extra', { studentId: sid, until: session.extra[sid], version: app.getVersion() });
  updateTime(now);
  restoreTimeBlockedTabs(); // even when nothing flipped (a page that was stopped earlier)
  return { ok: true, until: session.extra[sid], allowed: !timeNow || timeNow.allowed, why: timeNow ? timeNow.why : 'open' };
}));

/** On launch: restore the saved sign-in (refresh token) and child, or show the code screen. */
async function restoreSession() {
  session = sessions.load();
  if (!session) return setGate({ step: 'code', busy: false });
  session.lock = session.lock || { misses: 0, lockedUntil: 0 };
  setGate({ step: 'loading', busy: true });
  try {
    await idToken();
    await ensureProfile();
  } catch (e) {
    if (e instanceof AuthError && e.kind === 'rejected') {
      session = null;
      sessions.clear();
      return setGate({ step: 'code', busy: false, error: 'Please sign in again.' });
    }
    // Offline: a child that was already chosen keeps working (history/PIN use the saved copies); otherwise wait for a connection.
    if (session.studentId) return enterBrowser();
    return setGate({ step: 'children', busy: false, error: 'Could not reach Ed22. Check the internet connection and try again.', children: [] });
  }
  if (!session.studentId) return toChildPicker();
  try {
    const kids = await loadChildren();
    if (!kids.some((c) => c.id === session.studentId)) return toChildPicker();
  } catch (e) {
    if (e instanceof AuthError && e.kind === 'rejected') return signOut('Please sign in again.');
    /* network trouble: keep the saved child */
  }
  return enterBrowser();
}

// ---------------- startup ----------------

app.whenReady().then(async () => {
  ({ config, source: configSource } = loadConfig());
  categorizer = new Categorizer(config.categoryOverrides);
  config._categorizer = categorizer;

  const logDir = config.logDir || path.join(app.getPath('userData'), 'ed22-secure-log');
  const k = loadOrCreateKey(logDir, safeStorage);
  keyProtection = k.protection;
  log = new SecureLog({ dir: logDir, key: k.key, retentionDays: config.retentionDays });
  const histDir = config.historyDir || path.join(app.getPath('userData'), 'ed22-history');
  history = new HistoryStore({ log: new SecureLog({ dir: histDir, key: k.key, retentionDays: config.historyRetentionDays }) });
  sessions = new SessionStore(path.join(app.getPath('userData'), 'ed22-session.bin'), safeStorage);
  client = new Ed22Client({ fetchImpl: (url, opts) => net.fetch(url, opts), apiKey: config.firebaseApiKey, projectId: config.firebaseProjectId, qcUrl: config.quickConnectUrl, explorerAuthUrl: config.explorerAuthUrl });
  const deviceIdFile = path.join(app.getPath('userData'), 'ed22-device-id');
  installId = config.deviceId || '';
  try { if (!installId) installId = fs.readFileSync(deviceIdFile, 'utf8').trim(); } catch { /* first run */ }
  if (!installId) {
    installId = '22web-' + crypto.randomBytes(8).toString('hex');
    try { fs.writeFileSync(deviceIdFile, installId, { mode: 0o600 }); } catch { /* ignore */ }
  }
  historySync = new HistorySync({
    history,
    mainLog: log,
    categorizer,
    getToken: () => idToken(),
    getUid: () => (session && session.uid) || '',
    upsert: (token, docPath, data) => client.upsertDoc(token, docPath, data),
    deviceId: installId,
    queueFile: path.join(app.getPath('userData'), 'ed22-web-sync-queue.json'),
  });
  historySync.start();
  bookmarkStore = new BookmarkStore({
    file: path.join(app.getPath('userData'), 'ed22-bookmarks.json'),
    getToken: () => idToken(),
    getStudentId: () => (session && session.studentId) || '',
    put: (token, docPath, data) => client.upsertDoc(token, docPath, data),
    del: (token, docPath) => client.deleteDoc(token, docPath),
    list: (token, studentId) => {
      const collection = bookmarkCollection(studentId);
      return collection ? client.listCollection(token, collection) : Promise.resolve({ ok: false, denied: false, docs: [] });
    },
    familyLinks: (token) => client.familyLinks(token),
  });
  bookmarkStore.start();
  log.append('app_start', { version: app.getVersion(), chromium: process.versions.chrome, configSource, keyProtection });

  // Auto-update (Windows installed copy only; a portable copy only logs that a newer version exists; see updater.js).
  // A setup downloaded earlier is installed now, before any window or sign-in, so nobody is interrupted.
  if (process.platform === 'win32' && app.isPackaged && config.autoUpdate !== false) {
    updater = new Updater({
      dir: path.join(app.getPath('userData'), 'ed22-update'),
      currentVersion: app.getVersion(),
      projectId: config.firebaseProjectId,
      canInstall: !process.env.PORTABLE_EXECUTABLE_FILE,
      fetchImpl: (url, opts) => net.fetch(url, opts),
      spawnImpl: spawn,
      log: (type, data) => log.append(type, data),
    });
    if (await updater.installStaged().catch(() => false)) return app.quit();
    updater.start();
  }

  const ses = electronSession.fromPartition(PARTITION);
  ses.protocol.handle('ed22', (req) => {
    const { pathname } = new URL(req.url);
    const file = path.normalize(path.join(PAGES_DIR, pathname));
    if (!file.startsWith(PAGES_DIR)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  applyPolicies(ses, config, {
    onBlocked: ({ url, reason }) => {
      if (!ready()) return;
      log.append('blocked', { url: sanitizeUrlForLog(url, config.logFullUrl), host: hostOf(url), reason, studentId: session.studentId });
      history.recordNav({ studentId: session.studentId, url, kind: 'blocked' });
    },
    onDownload: (d) => log.append('download', d),
  });

  tracker = new Tracker({
    log,
    categorizer,
    idleThresholdSec: config.idleThresholdSec,
    getIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    getExtra: () => ({ studentId: currentStudent() }),
    getActive: () => {
      const wc = activeWc();
      if (!wc || !win || !ready()) return null;
      const url = wc.getURL();
      if (!/^https?:/i.test(url)) return null;
      return { host: hostOf(url), focused: win.isFocused() && !win.isMinimized(), audible: wc.isCurrentlyAudible() };
    },
  });
  tracker.start();

  reporter = new Reporter({
    log,
    config,
    fetchImpl: (url, opts) => net.fetch(url, opts),
    appInfo: { version: app.getVersion(), chromium: process.versions.chrome, platform: process.platform, keyProtection },
  });
  reporter.start();

  for (const ev of ['suspend', 'lock-screen', 'shutdown']) powerMonitor.on(ev, () => tracker.flush());

  config._timeBlock = () => (ready() && timeNow && !timeNow.allowed ? `time_${timeNow.why}` : null);
  // Lock to Ed22: on from the managed file (default true) or for one child (appAccess['org~ed22~web22'].lockToEd22 === true).
  // Before a child is chosen nothing browses, so the managed value alone decides.
  config._lock = () => {
    const t = session && session.studentId && session.time && session.time.sid === session.studentId ? session.time : null;
    const child = !!(t && t.settings && t.settings.lockToEd22);
    return config.lockToEd22 || child ? config.lockAllowedPaths : null;
  };
  config._access = (type) => accessOf(type, session && session.access, config);
  // Bookmarks only: the bookmarked sites while students/{sid}.web22BookmarksOnly is on for the chosen child, else null.
  config._bookmarksOnly = () => {
    const t = session && session.studentId && session.time && session.time.sid === session.studentId ? session.time : null;
    return t && t.settings && t.settings.bookmarksOnly && bookmarkStore ? bookmarkStore.hosts(session.studentId) : null;
  };
  usage = new Usage(path.join(app.getPath('userData'), 'ed22-screentime.json'));
  setInterval(timeTick, 5000);
  filterQueue = new F.FilterQueue({
    file: path.join(app.getPath('userData'), 'ed22-filter-queue.json'),
    url: config.filterEndpoint,
    auth: filterToken,
    resetAuth: () => { filterAuth = { token: null, expiresAt: 0 }; siteAuth = { token: null, expiresAt: 0, uid: '' }; },
    fetchImpl: (url, opts) => net.fetch(url, opts),
  });
  setInterval(() => ready() && filterQueue.flush().catch(() => {}), 5 * 60 * 1000);
  startImageFilter().catch(() => {});

  removeMenu();
  createWindow();
  restoreSession().catch(() => setGate({ step: 'code', busy: false, error: 'Could not start sign-in. Try again.' }));
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('web-contents-created', (_e, wc) => {
  // Defence in depth: never allow <webview> or external protocol launches.
  wc.on('will-attach-webview', (ev) => ev.preventDefault());
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('activate', () => {
  if (!win && app.isReady()) {
    createWindow();
    pushGate();
  }
});

let stopping = false;
app.on('before-quit', (e) => {
  // Quitting is the other safe moment to install a downloaded update. Wait for setup to start (at most 90 s), then quit.
  if (updater && !updateQuitDone) {
    updateQuitDone = true;
    e.preventDefault();
    updater.stop();
    Promise.race([updater.installStaged().catch(() => false), new Promise((r) => setTimeout(r, 90000))]).finally(() => app.quit());
    return;
  }
  if (stopping || !log || !tracker) return;
  stopping = true;
  tracker.stop();
  reporter.stop();
  if (usage) usage.save();
  if (guard) guard.stop();
  if (historySync) {
    historySync.stop();
    if (session && session.studentId) historySync.enqueue(session.studentId);
    historySync.flush().catch(() => {});
  }
  if (bookmarkStore) {
    bookmarkStore.stop();
    bookmarkStore.flush().catch(() => {});
  }
  log.append('app_stop', {});
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

