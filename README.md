# 22 Web for Android

22Web for Android is the Android version of Ed22's moderated school browser. It's a native Kotlin app built on Android System WebView, which is the same Chromium engine Chrome uses. It works like 22Web for desktop:

- **Time by category.** Active time is tracked per site and category. It counts only while 22Web is in the foreground and the student has touched the screen recently, or while audio is playing.
- **Secure log.** Every top-level page visit is written to an encrypted, hash-chained log that keeps a rolling 183 days. The app has no way to delete or edit entries, and any tampering is detected. The log key is wrapped by the **Android Keystore**.
- **Daily summary.** Each completed day's summary (stats plus log) is sent to `https://us.ed22.org/project/me/cloud/security`. It uses the same schema as the desktop version, with `platform: "android"` and image-filter stats added.
- **Moderation.** SafeSearch is enforced, YouTube Restricted Mode is applied, and IT can set blocklists, an allowlist-only mode, blocked categories and download rules (APKs are blocked by default).
- **Transparency.** The "Your time today" panel (the green shield) is hidden from the toolbar for now (Ryan t648u); the code is kept.

It also adds:

- **An on-device NSFW image filter.** Pictures on screen are checked with a small TensorFlow Lite model (MobileNetV2 1.4, 17 MB float). Explicit pictures are blurred on the spot. Questionable and explicit pictures are reported to `https://us.ed22.org/project/mobile/cloud/filterCheck` as **metadata only**; see [why](#why-flagged-images-are-not-uploaded).

---

## No sign-in: the Little Explorer kiosk is the account (1.2)

- **Opens straight to `https://us.ed22.org/browser`.** No Quick Connect, no child picker, no parent PIN, no intro screen. Home is always `/browser` (Home button, start page, cover "Go back"); a managed config cannot change it; `ed22.org` is always allowed.
- **The kiosk says who the child is.** 22 Web asks the Little Explorer kiosk (`org.ed22.kiosk`) on start, on resume and every minute (`KioskLink`, ContentProvider `content://org.ed22.kiosk.web22`, method `status` → `{signedIn, studentId}`). Every visit/time/blocked log entry carries that `studentId` (studentId only, never childId). No kiosk = entries have no student and stay local only (managed `student_id` is the fallback).
- **History goes through the kiosk.** Each child's day (activity v1, `students/{studentId}/team/portfolio/activity/22web:YYYY-MM-DD`, `source.addon: '22web'`, `web.platform: 'android'`, title "Browsing in 22 Web") is handed to the kiosk with `putDay {studentId, date, doc}` every 15 minutes and when 22 Web goes to the background; the kiosk writes it as its signed-in account and fills in `by`. A day stays queued until the kiosk answers `ok`/`queued`; `denied` is recorded and not retried; unchanged days are not re-sent. The local SecureLog is the source and is never changed.
- **Both sides check each other.** 22 Web only talks to the provider if it belongs to `org.ed22.kiosk` signed with the Little Explorer release certificate (`20b1728d…c549`); the kiosk only answers `org.ed22.web22` signed with the 22 Web certificate (`a6062fd8…a93e`).
- **ed22.org pages are signed in as the kiosk's account** with an explorerAuth custom token the kiosk mints for 22 Web (`siteToken`; cached 50 minutes, never logged) via the page's own `firebase.auth().signInWithCustomToken`. No kiosk or kiosk signed out = no auto sign-in.
- **`/me` (and anything under it) is blocked** on every ed22.org host and counted as a blocked visit.
- **`headless=true`** is added once to ed22.org page URLs (Little Explorer convention; managed config `ed22_headless`, default on).
- **Image-filter reports go through the kiosk too.** The filter-check/1 body is handed to the kiosk (`filterCheck {body}`), which POSTs it to `https://us.ed22.org/project/mobile/cloud/filterCheck` with its own Firebase ID token (`Authorization: Bearer`) and `X-Ed22-Device` (raw device id), setting `device.deviceId` to its device doc id. `device.studentId` is stamped by 22 Web when the image is seen (the kiosk only fills it if missing). `device.installId` is a random id made with each new log chain, so `(installId, logSeq)` stays unique if the log restarts. Kiosk result `ok` (2xx: stored, duplicate, full, or no active student) = done; `denied` (other 4xx) = dropped; anything else (401 after a token refresh, 429, 5xx, offline, no kiosk) = retried with WorkManager backoff. A managed `device_token` without a kiosk still posts directly, signed, with the same status handling.
- **Lock to Ed22 (optional, off by default).** When `students/{sid}.appAccess['org~ed22~web22'].lockToEd22 === true` (read with the parent's token, refreshed every 5 minutes), ed22.org pages may only be `https://us.ed22.org/browser` or `/studio` (subpaths, query and hash OK); other ed22.org pages and hosts get the `locked_to_ed22` block page. Other sites are not affected; `/me` stays blocked. Same field as 22 Web for Windows.
- **Time.** 22 Web counts every moment it is open with a child chosen (background, idle, media playing) for the activity report. It enforces Little Explorer's `getToolInstance` access itself: not allowed, or `leftMs` counted down locally to 0, covers the whole app with a full-screen "Time's Up" screen (no pages at all, ed22.org and Home included; no address bar, menu or bookmarks; the page is unloaded so sound stops). Back or **Leave 22 Web** returns to Little Explorer. When time comes back (re-checked every 30 s), the page the child was on opens again. Home is `https://us.ed22.org/browser`.
- **No Parent button.** Parents see history and stats in Ed22 (/me Activity).
- **Toolbar:** Home, the address bar, and a top-right three-dot menu with Back, Forward, Bookmark this site (the same item removes it), and a Bookmarks list.
- **Address bar:** when focused it takes the whole toolbar and the other buttons hide, and only Reload shows; they come back on blur (Go, Back, Reload, or tapping the page).
- **Icon:** `branding/22web-logo.png` → `python3 tools/make_icons.py` (all mipmap densities, adaptive + round icon, in-app logo; `--ico out.ico` also makes the Windows icon).

### `window.ed22` on ed22.org pages
ed22.org pages get a read-only `window.ed22` (parent uid, the child's id and name from Little Explorer's app bridge
`getCurrentChild`, the 22 Web tool's time state from `getToolInstance`, the version and the child's last 20 pages without query
strings) from a document-start script limited to `https://ed22.org` / `https://*.ed22.org`, plus an `ed22:ready` event (again when
the child changes). No tokens, PIN or email. Spec: [docs/window-ed22.md](docs/window-ed22.md).

## Building the APK

### GitHub (this repository)

Every push to `main` runs **Build APK** (`.github/workflows/build.yml`): it fetches the pinned model (`scripts/fetch_model.sh`), runs the unit tests, builds a release APK signed with the repository secrets `ED22_KEYSTORE_B64`, `ED22_KEYSTORE_PASSWORD`, `ED22_KEY_ALIAS`, `ED22_KEY_PASSWORD`, and publishes a GitHub Release `build-<versionCode>` with `ed22-22web.apk` (fixed name), `ed22-22web-<n>.apk`, a `.sha256` for each and `update.json` (`{package, versionCode, versionName, url, sha256}`). `versionCode` = run number; `versionName` = `web22.versionBase` (gradle.properties) + `.` + run number. Without the keystore secret the APK is debug-signed and not published.

Keep using the same key for every release. Android won't install an update that is signed with a different key.

### Locally

JDK 17 and the Android SDK (`ANDROID_HOME` or `local.properties`):

```bash
./build-apk.sh        # fetches + verifies the model, runs tests, builds the release APK
```

The release build **refuses to build without the model**. Pass `-PallowNoModel` to build without it; the filter is then disabled, and `imageFilterActive: false` is reported every day.

### The model

`scripts/fetch_model.sh` downloads GantMan/nsfw_model release **1.2.0** `mobilenet_v2_140_224.1.zip` (SHA-256 `22c08926…e109f7`) and installs its ready-made `mobilenet_v2_140_224/saved_model.tflite` (SHA-256 `380f98f7…96fab40`, 17.4 MB, float32 in/out, `[1,224,224,3]` RGB 0..1 → `[1,5]` drawings/hentai/neutral/porn/sexy). No TensorFlow conversion step is needed. The project is MIT-licensed (see its LICENSE.md for third-party parts).

## Deploying (IT)

22Web's protections only hold if the device is managed. With an MDM that supports Android Enterprise (Intune, Google Endpoint Management, Jamf, Hexnode and others):

1. **Install 22Web** as a required managed app.
2. **Configure it** through *managed configurations*. Every setting in `app/src/main/res/xml/app_restrictions.xml` appears in your MDM console. At minimum, set `device_token`, `device_id` and `school_id`.
3. **Block other browsers.** Hide or block Chrome, Samsung Internet, Firefox and so on, and set 22Web as the default browser, so links from other apps open in 22Web.
4. **Prevent clearing data and uninstalling.** Apply the `DISALLOW_APPS_CONTROL` / "Block app data clearing" and "Block uninstall" policies to 22Web. Without them, a student can wipe the log from Settings → Apps. That wipe would show up in the reports (see below), but it wouldn't be prevented.
5. **Block installing unknown apps** (`DISALLOW_INSTALL_UNKNOWN_SOURCES`).

## The image filter

**How it works.** About every 2.5 seconds while 22Web is on screen (`filter_scan_interval_ms`), and again shortly after each page loads, the filter:

1. Asks the page for the visible `<img>`, `<video>` and `<canvas>` elements and where they are on screen.
2. Copies the browser's on-screen pixels with `PixelCopy`, which also captures video frames.
3. Classifies each element crop, plus the whole visible area, **on the device**. Results are cached by perceptual hash, so pictures already checked aren't classified again.
4. Takes action based on the score:

   | Score | Action |
   |---|---|
   | Explicit (porn + hentai) ≥ `filter_blur_threshold` (0.80) | Blur the element. If the explicit content is a background or video that can't be blurred on its own, cover the whole page with a "content hidden" screen and pause media. Log `filter_flag`. Send a filterCheck. |
   | Explicit ≥ `filter_report_threshold` (0.50), or suggestive ≥ `filter_suggestive_threshold` (0.85) | Log `filter_flag` and send a filterCheck as *questionable*. |

Screen pixels are held in memory only for classification. They are never written to disk and never sent anywhere.

Reports are capped at **30 per device per hour**, and the same picture (by hash) is reported at most once a day. Uploads are queued with WorkManager and retried until the device is online.

### filterCheck payload

`POST https://us.ed22.org/project/mobile/cloud/filterCheck` sends the same headers as the daily report:

- `Authorization: Bearer <device_token>`
- `X-Ed22-Signature: sha256=<HMAC(device_token, body)>`
- `X-Ed22-Content-SHA256`

The body looks like this:

```json
{
  "schema": "org.ed22.22web.filter-check/1",
  "ts": "2026-11-28T22:41:07Z",
  "device": { "deviceId": "TAB-0412", "schoolId": "ED22-AZ-001", "studentId": null, "app": "22Web", "appVersion": "1.0.0", "platform": "android" },
  "page":  { "url": "https://example.com/gallery/12", "host": "example.com", "category": "other" },
  "image": { "kind": "img", "src": "https://cdn.example.com/a/b.jpg", "widthPx": 640, "heightPx": 480, "dHash": "c3e1f0f8781c0e07" },
  "model": { "name": "gantman-nsfw-mobilenet_v2_140_224", "scores": { "drawings": 0.01, "hentai": 0.02, "neutral": 0.03, "porn": 0.9, "sexy": 0.04 }, "explicit": 0.92, "suggestive": 0.04 },
  "action": "blurred",
  "logSeq": 5121,
  "pixelsIncluded": false
}
```

`page.url` is the full page URL (query and fragment included). `image.src` is the real image URL, chosen in the injected
`filter_scan.js`: `img` → `currentSrc`, then `src`; `video` → `currentSrc`, `src`, each `<source src>`, then `poster`; the
whole-screen sample → the CSS `background-image: url()` under the middle of the screen. Only http(s) URLs count, so
`blob:`/`data:` sources fall through to the next candidate; natively (`FilterUrls`) anything still missing becomes the page
URL, and `null` only when even that isn't http(s). Never `data:` payloads or pixels. Both URLs are kept up to 2,048 characters.

> The endpoint's authentication scheme and expected payload were not specified. This schema is a proposal. Adjust `ImageFilter.buildFilterCheck` and `FilterCheckWorker` to match the server.

### Why flagged images are not uploaded

You asked for questionable pictures to be sent to the endpoint. I built it to send **everything except the picture itself**, for this reason. 22Web runs on children's devices, so some of the explicit images it catches will show minors. Two likely sources are students' own photos and images shared between students. In the US, receiving, storing or forwarding sexual images of minors is a serious federal crime (18 U.S.C. §§ 2252, 2252A), and schools and their staff are not exempt. An endpoint that collects these images would expose Ed22 and the district to that liability, and every staff member who opened one would be exposed too.

What is sent gives staff what they need to act without anyone holding the image:

- **The page URL and the image's own URL.** Staff can see where it came from, and the site can be blocked.
- **The model scores and the action taken.**
- **A perceptual hash (`dHash`).** It lets the server spot the same image recurring across devices without having the image.
- **The `logSeq`.** It ties the event to the tamper-evident on-device log.

If Ed22 does need to review or report actual images, do that under legal counsel's direction, with a process designed for it (for example, reporting suspected child sexual abuse material to NCMEC's CyberTipline). Don't do it by adding image upload to this app.

### What the filter does not cover

- **Only what's inside 22Web is checked.** Android doesn't allow any app to watch the whole screen silently. Screen capture (`MediaProjection`) needs the student to approve it every session and always shows a capture indicator, so it can't be enforced. That's why making 22Web the *only* browser, through MDM, matters.
- **There is a short delay.** A picture can be visible for up to about one scan interval before it is blurred.
- **The model is small and imperfect.** Expect some false positives (swimwear, medical and art pages) and some misses. Tune the thresholds through managed configuration, and treat flags as prompts for a human to look, not as verdicts.
- **Third-party model.** The model is GantMan's open-source `nsfw_model` (MobileNetV2 1.4 224, release 1.2.0). Review its licence and test its accuracy on your own content before relying on it.

## Project layout

```
app/src/main/java/org/ed22/web22/
  core/                 pure Kotlin, unit-tested on a plain JVM
    SecureLog.kt        encrypted, append-only, hash-chained log + rolling retention
    Tracker.kt          active-time measurement
    Categorizer.kt      domain → category
    Policy.kt           blocking, SafeSearch, URL sanitising, address-bar parsing
    Reporter.kt         daily summary + upload
    ImageFilter.kt      filter thresholds, dHash, filterCheck payload, rate limiter
    Json.kt             dependency-free JSON
    HistorySync.kt      per-child activity docs + hand-off queue (until the kiosk acknowledges)
  Ed22App.kt            app startup, log/key setup, report scheduling
  MainActivity.kt       the browser
  KioskLink.kt          verified IPC with the Little Explorer kiosk (child, history hand-off, site token)
  ImageGuard.kt         on-screen capture → classify → blur/cover/report
  NsfwClassifier.kt     TensorFlow Lite wrapper
  LogKey.kt             Android Keystore-wrapped log key
  AppConfig.kt          managed configuration (MDM)
  Workers.kt            WorkManager jobs: daily report, filterCheck delivery
app/src/main/assets/    filter_scan.js, blocked.html (+ the .tflite model after conversion)
scripts/fetch_model.sh
.github/workflows/build.yml
```

## Log security

The log has the same guarantees and limits as the desktop version:

- **What's detected.** Editing, inserting, reordering or deleting entries breaks the HMAC chain. Truncation is caught by the signed head. Every daily report includes `integrity.chainOk`, `headSeq`, `headHash` and `logId`.
- **What can't be prevented.** An app can't stop a full wipe of its own data. If the data is cleared or the app is reinstalled, a new `logId` appears and `headSeq` restarts, so the server sees it. Use MDM policy (step 4 above) to prevent it in the first place.
- **Lost key.** If the Keystore key is lost (for example, after a credential reset), the old log files are kept aside unread, a new chain starts, and a `key_lost` tamper event is reported.

## Status

- **Tested:** 33 JVM unit tests (log, history hand-off, site context, and bookmark path/id/fields/add/remove, including a separate list per child). The app compiles and the release APK builds and signs in GitHub Actions; the pinned model loads in TFLite with the expected shapes.
- **Not tested on a real device:** the kiosk link (needs the kiosk build with `Web22Provider`), explorerAuth auto-login and the Firestore write through the kiosk; the image filter on real pages.
- **Server endpoints** `project/me/cloud/security` and `mobile/filterCheck` do not exist yet. Calls fail and stay queued (daily reports retry for 14 days; filterCheck uses WorkManager retry/backoff). The payload formats below are proposals.

Not included yet: multiple tabs and an Ed22-hosted category list. Each child's bookmarks are saved on that child's student record (`students/{studentId}/team/portfolio/bookmarks/{id}`) and shown in `window.ed22.browser.bookmarks`. Siblings do not share a list.
