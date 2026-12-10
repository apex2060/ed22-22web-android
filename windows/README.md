# 22Web — Ed22's moderated school browser

22Web is a Chromium-based browser for students, built on Electron. Sites render and behave the same way they do in Chrome. On top of that, 22Web:

- **Tracks active time by category.** Categories are Learning, Reference, Search, Schoolwork tools, Communication, AI tools, Video, Social, Games, News, Shopping and Other.
- **Keeps a secure log of top-level sites visited.** The log rolls over every 6 months (183 days by default). It is encrypted and hash-chained, and the browser has no way to delete it.
- **Sends a daily summary** (log plus stats) to `https://us.ed22.org/project/me/cloud/security`.
- **Moderates browsing.** It enforces SafeSearch, restricts YouTube, and supports blocklists, an allowlist-only mode, blocked categories and download rules.

---

## What's new in 1.4.5

- **One screen-time record for every device.** Each child has one shared record per day in Ed22 (`students/{studentId}/team/portfolio/screenTime/{YYYY-MM-DD}`). Every 2 minutes 22 Web writes the minutes it counted (seconds per local minute, under its own device key `win-<installId>`, only the minutes that changed) and reads the other devices' minutes (Little Explorer tablets write the same record). The daily limit counts this PC + every other device; the 22 Web rules count each rule's own window across devices. Older tablets that don't write the record yet still count through their `status.deviceTime` total (the larger of the two is used, never both). Offline minutes are sent when the internet is back; the local file stays as a cache.
- **Time fixes.** Time no longer counts while the Time's Up screen is showing (a PC left on overnight outside the allowed hours used up the next day's minutes). A failed tablet read keeps the last known minutes instead of dropping them to 0. The usage file is written whole and then swapped, so a crash can't wipe the day.

## What's new in 1.4.4

- **Time's Up screen.** When a child has no time left (daily limit, allowed hours, or the 22 Web App rules), 22 Web goes fully dark: a full-window Time's Up screen covers the tabs and the address bar, every page is stopped (video included) and muted, and **even ed22.org pages are blocked** (the old exception for ed22.org on time blocks is gone). The screen says why and when 22 Web opens again, and has a **Parent area** button: a parent enters the PIN and can **Give 30 more minutes**. When time comes back (extra time, a new day, allowed hours start) the tabs return to the pages they were on. The ed22 lock and the `/me` rule are unchanged, and automatic updates keep running (the updater is not tied to the window).
- **Give 30 more minutes opens everything.** One extra-time end time per child skips the daily limit, the allowed hours and the 22 Web rules together, so it can't leave one of them still blocking. It now also reloads any page that was stopped by a time block right away, and the Parent area says if something is still blocked. Note: extra time cannot help a PC still on 1.4.1, whose lock blocks every site outside `us.ed22.org` `/browser` and `/studio` (`locked_to_ed22`); that PC needs 1.4.2 or newer (or `"lockToEd22": false`).

## What's new in 1.4.3

- **Version and updates in the Parent area.** Parent area (parent PIN) › Settings shows **22 Web <version>** and the update status: "Up to date (checked 1:45 PM)", "Checking for updates…", "Downloading update 1.4.4…", "Update 1.4.4 downloaded. It installs when you restart.", a portable-copy notice with the release page, or why a check failed (no internet, server error, checksum mismatch).
- **Check for updates** runs the updater's normal check right away (same content/apps offer, same SHA-256 check, never a downgrade). When an update is downloaded, **Restart to update** installs it now, the same silent way as on quit (Windows asks for administrator approval as usual), and setup reopens 22 Web. If approval is declined, 22 Web keeps running and the button stays. A portable copy shows **Open the release page** (opens in the normal web browser) instead.

## What's new in 1.4.2

- **Lock to Ed22 only limits ed22.org pages.** In 1.4.1 the lock blocked every site outside `us.ed22.org` `/browser` and `/studio`, including the open web (google.com and so on). Now the lock only applies to `ed22.org` and `*.ed22.org`: there, only `https://us.ed22.org` pages under `lockAllowedPaths` open, and other ed22 paths and hosts show the blocked page (`locked_to_ed22`). Every other site ignores the lock and follows the normal rules (allowlist-only, blocked hosts, categories, screen time) exactly as in 1.4.0.

- **Lock to Ed22 is off by default.** A parent turns it on for every child on a computer with `"lockToEd22": true` in `%ProgramData%\Ed22\22web.json`, or for one child with `students/{sid}.appAccess['org~ed22~web22'].lockToEd22 = true`. When it is on it works as described above. `/me` stays blocked for the child (parent_page) either way.
- **`?headless=true` instead of `?headless=1`** on ed22.org pages, to match Android. Any other headless value (including the old `headless=1`) is replaced by one `headless=true`. Bookmarks and history still strip every `headless` parameter (any value), so bookmark ids don't change.

## What's new in 1.4.1

- **Parent area PIN shows the child.** The title reads "Parent area: <child name>" while a child is chosen (plain "Parent area" otherwise).
- **Lock to Ed22 (on by default).** The browser only opens `https://us.ed22.org` pages under `lockAllowedPaths` (default `/browser` and `/studio`, with subpaths, query strings and hashes). Other ed22 paths and other ed22.org hosts show the blocked page (reason `locked_to_ed22`). *(1.4.2: off by default, and sites outside ed22.org are not affected by the lock.)* It uses the same block policy as every other rule, main frames only (a video embedded in an allowed page still loads). `/me` is the parent's page and stays blocked for the child (parent_page), lock or not. Home is still `https://us.ed22.org/browser`. Turn it off on one computer with `"lockToEd22": false` in `%ProgramData%\Ed22\22web.json`; change the pages with `"lockAllowedPaths": ["/browser", "/studio", "/library"]`. A child's `students/{sid}.appAccess['org~ed22~web22'].lockToEd22 = true` turns it on for that child even when the file says false (Manage has no switch for it yet).
- **`?headless=1` on every ed22.org page** *(1.4.2: now `headless=true`)* (`https://ed22.org` and `https://*.ed22.org`, main frame, GET). It is added before the page loads (one request, no second load); other query parameters and the hash are kept; `headless=true` or a second headless is replaced by one `headless=1`, so there is no redirect loop. Turn it off with `"ed22Headless": false`. Bookmarks and history are saved without the `headless` parameter, so bookmark ids (SHA-256 of the normalized URL) are the same as before.
- **Time counts whenever 22Web is open with a child chosen.** Focused, behind another window, minimized, idle or playing a movie: it all counts toward the daily limit and the activity stats. Nothing counts on the sign-in screen or child picker. After sleep, time is capped so the gap isn't credited.

## What's new in 1.3.0
- ed22.org pages get `window.ed22` (the parent's uid and name, the chosen child, the 22 Web screen-time rules and state, the
  version, the child's last 20 pages without query strings, and that child's bookmarks as `{url, title, img}`), set before the page's scripts run, plus an `ed22:ready` event.
  No tokens, PIN or email. The top-right menu bookmarks the current page (or removes it) and opens a saved one. Spec: [docs/window-ed22.md](../docs/window-ed22.md). Smoke test:
  `xvfb-run -a npx electron --no-sandbox test/electron/site-preload.smoke.js`.

## What's new in 1.2.0

The rules Little Explorer applies on Android tablets now apply inside 22Web on Windows.

- **Screen time.** 22Web reads the child's own Ed22 settings, the same ones Little Explorer uses:
  - allowed hours and daily minutes from `students/{studentId}.deviceTime` (*Managed device settings* in /me);
  - the 22 Web App tool rules `students/{studentId}.appAccess["org~ed22~web22"]` (hours, minutes per day, per day of week, or off).
  The rule code is Little Explorer's own (`src/main/vendor/edDeviceTime.js`, `edRules.js`, copied unchanged). Minutes the child used today on their other devices (the shared record, 1.4.5+; older tablets through `status.deviceTime`) count toward the daily limit. When time is up (1.4.4+) the whole window becomes a dark **Time's Up** screen: no tabs, no address bar, no pages (ed22.org included) until time comes back; the only thing that opens is the **Parent area** (PIN). A parent can **Give 30 more minutes** in *Parent area → Settings* (PIN). Time counts the same way as the stats (the whole time 22Web is open with a child chosen, focused or not).
- **Picture filter.** Every 2.5 s, 22Web checks the pictures on the page and the visible page on this computer, with the same model as Android (GantMan NSFW MobileNet v2, converted to ONNX; `model/nsfw.onnx`). Explicit pictures are blurred. When blurring isn't enough (a background image, a video, a canvas), the page is covered and its media paused, with a **Go back** button. Each flag is sent to `/project/mobile/cloud/filterCheck` in the Android report shape, tagged with the studentId: page and picture addresses plus scores, **never pixels**, at most 30 an hour. Reports are queued while offline.
- **Camera, microphone and location.** In *Parent area → Settings* a parent can allow or block each one separately for web pages. All three default to **Allow**. A blocked request is denied. IT can set the defaults with `cameraAccess`, `microphoneAccess` and `locationAccess` (`"allow"` / `"block"`).
- **Mixed content** (http pictures, scripts or frames on an https page) is blocked, as on Android.

## What's new in 1.1.3

- **Simpler toolbar.** The green Ed22 Protected button and its *Your time today* side panel are gone. The Parent button is now a shield + **Ed22**; it opens the same PIN-gated parent area.

## What's new in 1.1.2

- **Parent PIN fix.** The parent PIN is still `profile/<uid>.pin` (the same 4-digit PIN /mobile checks). Firebase's custom-token sign-in response often omits `localId`, so 1.1.1 looked up `profile/undefined`, got a 404, and said "No parent PIN is set." The uid is now taken from the ID token (the same source the child picker already used). A permission or network error is shown as that error, not as a missing PIN. The lookup logs status, whether the field is present, and its type — never the PIN value.
- **Parent account email** is shown in the Parent area (from the signed-in Firebase session).
- **Auto-login on ed22.org.** Pages on ed22.org (Home `/browser` included) are signed in as the same parent, using the same `/project/mobile/cloud/explorerAuth` handoff /mobile uses for the kiosk: the current ID token plus this install's device id mint a custom token, and the page calls `firebase.auth().signInWithCustomToken`. Tokens are never logged. `/me` is not signed in because it is blocked (below).
- **`/me` is blocked for the child** on us.ed22.org and any other ed22.org host, including subpaths. A blocked page is shown and the visit is counted in blocked stats. Home (`/browser`) and other ed22 pages still work. Parent actions stay in the Parent PIN area.

## What's new in 1.1.1

- **Child picker fix.** Children are loaded from `students` where `team.<uid>.roles` contains `Parent` — the same query as /me and /mobile. Firestore REST field paths now quote a uid that isn't a simple identifier (Ryan's uid starts with a digit). A `runQuery` error (for example permission denied) is shown as an error, not as "No children yet." The query path and document count are logged; codes, tokens and the PIN are not.
- **History and stats are uploaded** to each child's Ed22 record (see below), queued while offline. The local copy is kept. The daily device summary to the security endpoint is unchanged.

 On launch (and after sign-out) 22Web shows only a **Quick Connect** screen, then a **Who is using 22Web?** child picker. There is no browsing or navigation until both are done. The sign-in and the chosen `studentId` are saved (encrypted with the OS keychain), so they survive restarts. This uses the same backend as the Ed22 site and the Little Explorer kiosk: `POST /project/admin/cloud/quickConnect {action:'redeem', code}` returns a Firebase custom token, which is exchanged for a session; the children are the `students` where `team.<uid>.roles` contains `Parent` (what /me and /mobile list).
- **No File/Edit/View menu bar.** The shortcuts (Ctrl+T/W/R/L, Ctrl+Tab, Alt+Left/Right, F5, F6, F11, Ctrl +/-/0) still work.
- **Home is always `https://us.ed22.org/browser`**, for the Home button, new tabs and the start page. A managed config cannot change it, and `ed22.org` is always allowed.
- **Full URL history and stats** per student, kept on this computer and also uploaded to that child's Ed22 activity log: `students/{studentId}/team/portfolio/activity/22web:browse:YYYY-MM-DD` (activity protocol v1, `source.addon` `22web`). Uploads are batched, queued while offline, and never replace the local copy. (`historyRetentionDays`, default 183.) The daily device summary to the security endpoint is unchanged apart from the studentId.
- **Parent area** (the **Parent** button): history, stats, switch child, sign out. It is protected by the parent PIN Ed22 already uses (`profile/<uid>.pin`, the PIN /mobile checks). 5 wrong entries lock it for a minute. No second PIN exists. If the parent has no PIN yet, history stays locked and the screen says to set one in Ed22.

## Quick start

```bash
npm install
npm test          # unit tests for the log, tracker, reporter, policy, categories
npm start         # run the browser
npm run dist:win  # build an installer (also dist:mac, dist:linux)
```

To test with a configuration file, point `ED22_CONFIG` at it:

```bash
ED22_CONFIG=./config/22web.example.json npm start
```

## Building the Windows .exe

**On any Windows PC:** install [Node.js](https://nodejs.org) 20 or later, then double-click `build-windows.bat`. It installs the build tools, runs the tests, and puts these files in `dist\`:

- `22Web-Setup-1.2.0.exe`, an installer that installs for all users (use this for school deployment)
- `22Web-1.2.0-portable.exe`, a single file that runs without installing (useful for testing)

**On GitHub (no local setup):** push this folder to a GitHub repository. The workflow in `.github/workflows/build-windows.yml` builds both .exe files on every push to `main`, or when you run it by hand from the Actions tab. Download them from the run's **Artifacts** section.

The .exe files are not code-signed, so Windows SmartScreen will warn the first time they run. Sign them with your district's code-signing certificate before wide rollout: set `CSC_LINK` and `CSC_KEY_PASSWORD` before building.

## Deployment (IT)

1. Install per machine (the NSIS/MSI/PKG builds default to per-machine).
2. Deploy the managed config. It must be read-only for students:
   - Windows: `%ProgramData%\Ed22\22web.json`
   - macOS: `/Library/Application Support/Ed22/22web.json`
   - Linux: `/etc/ed22/22web.json`

   Start from `config/22web.example.json`. Set a **per-device `deviceToken`**, plus `deviceId`, `schoolId` and, optionally, `studentId`.
3. Use OS or MDM policy to make 22Web the only browser students can launch (block or remove Chrome, Edge, Safari and Firefox for student accounts). Without this, a student can simply use another browser.
4. Give students **standard (non-admin)** accounts.

### Making 22Web the only browser on a Windows PC

22Web's rules only work if the child can't open another browser. On the child's PC:

1. **Give the child a standard account.** *Settings → Accounts → Other users (Family) → Add account*. Leave it as **Standard User**, never Administrator. Keep the parent/admin account password to yourself. A standard account can't uninstall 22Web or change its settings in `%ProgramData%`.
2. **Install 22Web for all users** (`22Web-Setup-1.2.0.exe`, from the admin account).
3. **Block the other browsers.** Pick one:
   - **Kiosk / Assigned Access (strongest, single app).** *Settings → Accounts → Other users → Set up a kiosk*, choose the child's account and **22Web**. The account then runs only 22Web, full screen. For more than one app, use a multi-app Assigned Access profile (Intune, or `Set-AssignedAccess`/XML on Windows Pro/Enterprise/Education) that lists 22Web and leaves out Edge, Chrome and Firefox.
   - **Microsoft Family Safety (home PCs).** Add the child as a family member at family.microsoft.com. Under *Content filters → Apps and games*, block Chrome, Firefox and any other browser the child might install, and allow 22Web. Edge can't be blocked as an app; with Family Safety on, turn on *Filter inappropriate websites* and *Only use allowed websites* with no allowed sites, which leaves Edge with nothing to open.
   - **School PCs:** AppLocker or Intune/WDAC app control rules that allow 22Web and deny `msedge.exe`, `chrome.exe`, `firefox.exe` for student accounts.
4. **Optional:** remove Edge from the child's taskbar and Start, and turn off *Settings → Privacy → Camera/Microphone/Location* for desktop apps you don't use (22Web still follows the parent's choice in its own settings).

## How it works

```
src/main/
  main.js        window, tabs (WebContentsView), IPC, startup wiring
  securelog.js   encrypted, append-only, hash-chained log + rolling retention
  tracker.js     active-time measurement (focus + idle + audio aware)
  categories.js  domain → category mapping (+ school overrides)
  reporter.js    daily summary builder + uploader
  policy.js      URL blocking, SafeSearch, YouTube restrict, downloads, permissions
  config.js      managed config loading
  keystore.js    log key protected by the OS keychain (safeStorage)
  screentime.js  screen time: Ed22 settings → allowed or not, using vendor/ (Little Explorer's rule code)
  imagefilter.js picture-filter decisions, flag reports, rate limit, offline queue
  imageguard.js  picture filter: page scan, capture, ONNX model, blur / cover
  filter_scan.js page-side scanner (same as Android's)
model/nsfw.onnx  GantMan nsfw_model 1.2.0 mobilenet_v2_140_224 (MIT), tflite → ONNX with tflite2onnx
src/renderer/    browser UI (tabs, address bar, Ed22 parent area), blocked page
```

### What gets logged

| Entry | When | Data |
|---|---|---|
| `visit` | every top-level navigation (including in-page navigations on single-page apps) | URL (query string and fragment removed by default), host, category, tab |
| `time` | flushed each minute, on tab switch, on suspend/lock/quit | host, category, seconds |
| `blocked` | a top-level page was blocked | URL, host, reason |
| `download` | a download completes or is blocked | host, filename, state |
| `app_start` / `app_stop`, `report_sent` / `report_failed`, `retention_prune`, `tamper_detected` | system events | — |

Time counts for the whole time 22Web is open with a child chosen (window focused or not, minimized or not, idle or not). After sleep, time is capped so the gap isn't credited.

Subresources (ads, images, scripts, iframes) are **not** logged, and neither are typed text, form contents, passwords or page content. Set `logFullUrl: true` to keep query strings (and therefore search terms), and `logPageTitles: true` to record page titles.

### Log security: "logs can't be deleted"

- The browser has **no code path** that deletes or edits log entries. The only removal is the automatic rolling prune of whole days older than `retentionDays`, and every prune is itself recorded in the chain.
- Each entry is **AES-256-GCM encrypted**. Each entry also carries an **HMAC chained to the entry before it**, so editing, inserting, reordering or deleting entries breaks the chain.
- A signed **head** pointer detects truncation, and a signed **anchor** tells legitimate retention pruning apart from deletion.
- The key is stored through Electron `safeStorage` (DPAPI, Keychain or libsecret). If the OS can't protect it, the report says `keyProtection: "none"`.
- On every start the whole chain is verified. Any problem is written as a `tamper_detected` entry and reported in `integrity` every day.

**Important limitation:** software running as the student can't make files on the student's own disk physically undeletable. A student with file access could delete the whole log folder. 22Web makes that **detectable**, not impossible:

- The server receives `integrity.logId`, `headSeq` and `headHash` every day. If the log is wiped, a new `logId` appears or `headSeq` resets. If an old copy is restored, `headSeq` goes backwards. If days are missing, there will be gaps in the reports.
- **The server is the durable copy.** Treat the daily uploads as the record of truth, and flag devices with integrity anomalies.

To harden further: set `logDir` to a folder students can't modify, and run 22Web under an account that can. Alternatively, add a small system service that receives entries over a local pipe. The `SecureLog` class can run inside that service unchanged.

### Daily report

- 30 seconds after launch, and every 30 minutes after that, 22Web sends every **completed** day (up to 14 days back) that hasn't been sent yet. Days missed while the device was offline are sent later.
- `POST https://us.ed22.org/project/me/cloud/security` with these headers:
  - `Content-Type: application/json`
  - `Authorization: Bearer <deviceToken>`
  - `X-Ed22-Signature: sha256=<HMAC-SHA256(deviceToken, body)>`
  - `X-Ed22-Content-SHA256`
  - `X-Ed22-Report-Date`
- Any 2xx response counts as delivered and is recorded as `report_sent` in the log, so the same day is never sent twice.

Payload (abridged):

```json
{
  "schema": "org.ed22.22web.daily-summary/1",
  "date": "2026-11-05",
  "timezone": "America/Phoenix",
  "device": { "deviceId": "LAB-0412", "schoolId": "ED22-AZ-001", "studentId": "", "appVersion": "1.1.3", "chromiumVersion": "130.0…", "platform": "win32" },
  "stats": {
    "activeSeconds": 9420,
    "byCategory": { "education": 5100, "productivity": 2200, "video": 1400, "games": 720 },
    "uniqueSites": 23, "topLevelVisits": 141, "blockedAttempts": 2,
    "firstActivity": "…", "lastActivity": "…",
    "topSites": [{ "host": "www.khanacademy.org", "category": "education", "seconds": 3100, "visits": 18, "firstVisit": "…", "lastVisit": "…" }]
  },
  "log": { "visits": [{ "ts": "…", "url": "https://www.khanacademy.org/math", "host": "…", "category": "education" }], "blocked": [], "downloads": [], "events": [] },
  "integrity": { "logId": "…", "chainOk": true, "tamperEventCount": 0, "headSeq": 5121, "headHash": "…", "segmentSha256": "…", "keyProtection": "os", "retentionDays": 183 }
}
```

> The endpoint's authentication scheme and expected payload were not specified. The Bearer token, HMAC signature and schema above are a proposal. Adjust `reporter.js` to match the server.

### Moderation settings

| Key | Default | Effect |
|---|---|---|
| `enforceSafeSearch` | `true` | Forces SafeSearch on Google, Bing, DuckDuckGo and Yahoo |
| `youtubeRestrict` | `"Moderate"` | Sends the `YouTube-Restrict` header (`"Strict"`, or `""` to turn it off) |
| `blockedHosts` | `[]` | Domains blocked, including all subdomains |
| `blockedCategories` | `[]` | e.g. `["games","social"]` |
| `allowlistOnly` + `allowedHosts` | off | Only listed domains can open |
| `alwaysAllowHosts` | `["ed22.org"]` | Never blocked |
| `categoryOverrides` | `{}` | Re-categorise domains for your school |
| `blockDownloads` / `blockedDownloadExtensions` | executables blocked | Download control |
| `lockToEd22` + `lockAllowedPaths` | `false`, `["/browser","/studio"]` | When on: on ed22.org, only `https://us.ed22.org` pages under those paths open; other sites follow the normal rules |
| `ed22Headless` | `true` | Adds `?headless=true` to ed22.org pages |
| `autoUpdate` | `true` | Windows installed copy: download new versions and install them when 22Web starts or quits |
| `allowDevTools` | `false` | DevTools and view-source shortcuts disabled |
| `cameraAccess` / `microphoneAccess` / `locationAccess` | `"allow"` | Default for each; a parent's choice in the Parent area wins |
| `imageFilterEnabled` | `true` | Picture filter on or off |
| `filterBlurThreshold` | `0.8` | Explicit (porn + hentai) score that blurs |
| `filterReportThreshold` / `filterSuggestiveThreshold` | `0.5` / `0.85` | Explicit, or suggestive (sexy), score that is reported to Ed22 without blurring |
| `filterScanIntervalMs` | `2500` | How often pages are checked (1000–30000) |

Built in and always on: no incognito or guest mode, and no `<webview>`. Pages can't launch external apps. `file://` and other non-web schemes are blocked. Popups open as normal, tracked tabs. Only one instance can run, and launching with `--remote-debugging-port` is refused.

## Automatic updates (Windows installed copy)

22Web looks for a newer version 2 minutes after it starts and every 6 hours. It reads `windows.web22` (`versionName`, `url`, `sha256`) from the public Firestore doc `content/apps`, the same field the /browser page uses for its Install link. If the version is newer, 22Web downloads the setup file into its data folder and checks the SHA-256. The `url` must be a setup file on this repo's GitHub releases (`22Web-Setup-<versionName>.exe`).

The downloaded setup is installed silently at a safe moment: the next time 22Web starts (before any window or sign-in) or when it is quit, never while someone is using it. The same or an older version is never installed. Setup reopens 22Web when it finishes. Because the install is per machine, Windows asks for administrator approval. If that is declined (for example on a child's standard account), 22Web keeps working and asks again after 24 hours. A portable copy is never updated; it only writes `update_available` to the log. Set `"autoUpdate": false` in the managed config to turn all of this off. Log lines (`update_available`, `update_downloaded`, `update_install`, `update_failed`, `update_check_manual`) hold versions and short reasons only.

**Checking by hand (1.4.3+).** Parent area › Settings shows the version and the last check. **Check for updates** checks now; **Restart to update** installs a downloaded update right away instead of waiting for the next start or quit (it skips the 24-hour wait after a declined prompt, so a parent can approve it on the spot). Portable copies get a link to the release page. You can also see the version in Windows Settings › Apps › Installed apps › 22Web.

Versions before 1.4.0 have no updater, so each computer needs one manual install of 1.4.0 or later.

## Privacy and compliance notes

Student browsing data is an education record. Before rollout, confirm the following with your district:

- **FERPA/COPPA.** Data use is limited to school purposes, and there is a data processing agreement covering the Ed22 cloud endpoint.
- **Notice.** Students and families are told about the monitoring. The in-browser panel does part of this, but it doesn't replace a written notice.
- **Server-side retention** matches the 6-month policy. The browser only controls its local copy.
- **Search terms** are not collected by default (`logFullUrl: false`). Turn this on only if policy requires it.

## Not yet included (suggested next steps)

- Bookmarks, a downloads UI, find-in-page, and print-preview UI
- Code signing and notarisation
- Category lists pulled from the Ed22 cloud instead of only the built-in list
- A system-service log writer, for stronger protection against deletion
