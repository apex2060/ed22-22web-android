'use strict';
/**
 * Managed configuration. IT deploys a read-only JSON file; students cannot
 * change it. Lookup order:
 *   1. $ED22_CONFIG (for testing)
 *   2. Windows: %ProgramData%\Ed22\22web.json
 *      macOS:   /Library/Application Support/Ed22/22web.json
 *      Linux:   /etc/ed22/22web.json
 *   3. Built-in defaults (below)
 */
const fs = require('fs');
const path = require('path');
const { cleanLockPaths } = require('./policy');

/** Home, the start page and every new tab. Fixed on purpose: a managed config cannot change it. */
const HOME_URL = 'https://us.ed22.org/browser';

const DEFAULTS = Object.freeze({
  // Ed22 sign-in (same backend as the Ed22 site and the Little Explorer kiosk). The web API key is public by design.
  firebaseApiKey: 'AIzaSyA3te7DmhRT1pIY56j4wWI9jDQkV6NCpUI',
  firebaseProjectId: 'homeschool-express',
  quickConnectUrl: 'https://us.ed22.org/project/admin/cloud/quickConnect',
  explorerAuthUrl: 'https://us.ed22.org/project/mobile/cloud/explorerAuth',
  historyRetentionDays: 183, // full-URL history kept this long (rolling)
  historyDir: '', // empty = <userData>/ed22-history

  reportEndpoint: 'https://us.ed22.org/project/me/cloud/security',
  deviceToken: '', // provisioned per device by Ed22 IT; sent as Bearer token
  deviceId: '',
  schoolId: '',
  studentId: '',

  homepage: HOME_URL, // ignored: HOME_URL always wins
  searchUrl: 'https://www.google.com/search?q=%s',

  retentionDays: 183, // rolling ~6 months
  idleThresholdSec: 60, // no input for this long = not counted (unless audio is playing)
  logFullUrl: false, // false: log scheme+host+path only (no query strings / fragments)
  logPageTitles: false,

  enforceSafeSearch: true,
  youtubeRestrict: 'Moderate', // "Moderate" | "Strict" | "" (off)
  allowlistOnly: false,
  allowedHosts: [],
  alwaysAllowHosts: ['ed22.org'],
  blockedHosts: [],
  blockedCategories: [], // e.g. ["games", "social"]
  categoryOverrides: {}, // e.g. {"youtube.com": "education"}
  blockDownloads: false,
  blockedDownloadExtensions: ['exe', 'msi', 'bat', 'cmd', 'scr', 'ps1', 'vbs', 'dmg', 'pkg', 'apk'],
  deniedPermissions: [],
  // Camera, microphone and location for web pages: 'allow' | 'block' each (default allow). The parent can change each one
  // in the Parent area (PIN) on this computer; that choice wins over these defaults.
  cameraAccess: 'allow',
  microphoneAccess: 'allow',
  locationAccess: 'allow',

  // On-device picture filter (same model and thresholds as 22 Web for Android)
  imageFilterEnabled: true,
  filterBlurThreshold: 0.8, // explicit >= this: blurred + reported
  filterReportThreshold: 0.5, // explicit >= this: reported
  filterSuggestiveThreshold: 0.85, // "sexy" >= this: reported
  filterScanIntervalMs: 2500,
  filterEndpoint: 'https://us.ed22.org/project/mobile/cloud/filterCheck',

  // Lock to Ed22 (off by default; a parent turns it on): it only limits ed22.org pages. On ed22.org and *.ed22.org the browser only opens
  // https://us.ed22.org pages under lockAllowedPaths (and their subpaths, with any query string); other ed22 paths and hosts
  // show the blocked page. Other sites ignore the lock and follow the normal rules. /me is the parent's page and stays blocked.
  // Set true to turn the lock on for every child on this computer. A child's appAccess['org~ed22~web22'].lockToEd22 === true turns it on for that child.
  lockToEd22: false,
  lockAllowedPaths: ['/browser', '/studio'],
  // ed22.org pages (main frame) always get ?headless=true, like Android (hides the site's own toolbar). Set false to stop adding it.
  ed22Headless: true,

  autoUpdate: true, // Windows installed copy: download new versions and install them when 22Web starts or quits
  allowDevTools: false,
  logDir: '', // empty = <userData>/ed22-secure-log
});

function managedConfigPath() {
  if (process.env.ED22_CONFIG) return process.env.ED22_CONFIG;
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.ProgramData || 'C:\\ProgramData', 'Ed22', '22web.json');
    case 'darwin':
      return '/Library/Application Support/Ed22/22web.json';
    default:
      return '/etc/ed22/22web.json';
  }
}

function loadConfig() {
  const file = managedConfigPath();
  let managed = {};
  let source = 'defaults';
  try {
    managed = JSON.parse(fs.readFileSync(file, 'utf8'));
    source = file;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[22Web] Could not read managed config ${file}:`, err.message);
  }
  const cfg = { ...DEFAULTS, ...managed };
  cfg.retentionDays = Math.max(1, Number(cfg.retentionDays) || DEFAULTS.retentionDays);
  cfg.historyRetentionDays = Math.max(1, Number(cfg.historyRetentionDays) || DEFAULTS.historyRetentionDays);
  cfg.filterScanIntervalMs = Math.min(30000, Math.max(1000, Number(cfg.filterScanIntervalMs) || DEFAULTS.filterScanIntervalMs));
  cfg.homepage = HOME_URL;
  cfg.lockToEd22 = cfg.lockToEd22 === true || cfg.lockToEd22 === 'true' || cfg.lockToEd22 === 1; // off unless a parent turns it on
  cfg.lockAllowedPaths = cleanLockPaths(cfg.lockAllowedPaths);
  cfg.ed22Headless = cfg.ed22Headless !== false && cfg.ed22Headless !== 'false' && cfg.ed22Headless !== 0;
  // The home page and the Ed22 sites must always load, whatever the block lists say.
  cfg.alwaysAllowHosts = [...new Set([...(Array.isArray(cfg.alwaysAllowHosts) ? cfg.alwaysAllowHosts : []), 'ed22.org'])];
  return { config: cfg, source };
}

module.exports = { loadConfig, DEFAULTS, managedConfigPath, HOME_URL };
