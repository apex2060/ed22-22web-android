# 22Web for Android

22Web for Android is the Android version of Ed22's moderated school browser. It's a native Kotlin app built on Android System WebView, which is the same Chromium engine Chrome uses. It works like 22Web for desktop:

- **Time by category.** Active time is tracked per site and category. It counts only while 22Web is in the foreground and the student has touched the screen recently, or while audio is playing.
- **Secure log.** Every top-level page visit is written to an encrypted, hash-chained log that keeps a rolling 183 days. The app has no way to delete or edit entries, and any tampering is detected. The log key is wrapped by the **Android Keystore**.
- **Daily summary.** Each completed day's summary (stats plus log) is sent to `https://us.ed22.org/project/me/cloud/security`. It uses the same schema as the desktop version, with `platform: "android"` and image-filter stats added.
- **Moderation.** SafeSearch is enforced, YouTube Restricted Mode is applied, and IT can set blocklists, an allowlist-only mode, blocked categories and download rules (APKs are blocked by default).
- **Transparency.** The green shield button shows students their own time today and a plain list of what is recorded.

It also adds:

- **An on-device NSFW image filter.** Pictures on screen are checked with a small TensorFlow Lite model (MobileNetV2, about 3–4 MB). Explicit pictures are blurred on the spot. Questionable and explicit pictures are reported to `https://us.ed22.org/mobile/filterCheck` as **metadata only**; see [why](#why-flagged-images-are-not-uploaded).

---

## Building the APK

### Option A: GitHub (recommended, nothing to install)

1. Push this folder to a GitHub repository (it can be private).
2. The **Build 22Web for Android** workflow runs on every push to `main`, or by hand from the Actions tab. It:
   - downloads GantMan's open-source NSFW model and converts it to TensorFlow Lite (`scripts/convert_model.py`),
   - runs the unit tests,
   - builds `app-release.apk`.
3. Download the APK from the run's **Artifacts** section.

Without a signing key the APK is signed with a debug key. That's fine for testing, but **use your district's key for deployment**. To do that, add these repository secrets:

- `ED22_KEYSTORE_B64` (the .jks file, base64-encoded)
- `ED22_KEYSTORE_PASSWORD`
- `ED22_KEY_ALIAS`
- `ED22_KEY_PASSWORD`

Keep using the same key for every release. Android won't install an update that is signed with a different key.

### Option B: locally

You need JDK 17, the Android SDK (`ANDROID_HOME`), Gradle 8.9 or later, and Python 3.11. Then run:

```bash
./build-apk.sh        # converts the model if missing, runs tests, builds the release APK
```

The release build **refuses to build without the model**. Pass `-PallowNoModel` to build without it; the filter is then disabled, and `imageFilterActive: false` is reported every day.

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

`POST https://us.ed22.org/mobile/filterCheck` sends the same headers as the daily report:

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
- **Third-party model.** The model is GantMan's open-source `nsfw_model` (MobileNetV2, v1.1.0). Review its licence and test its accuracy on your own content before relying on it.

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
  Ed22App.kt            app startup, log/key setup, report scheduling
  MainActivity.kt       the browser
  ImageGuard.kt         on-screen capture → classify → blur/cover/report
  NsfwClassifier.kt     TensorFlow Lite wrapper
  LogKey.kt             Android Keystore-wrapped log key
  AppConfig.kt          managed configuration (MDM)
  Workers.kt            WorkManager jobs: daily report, filterCheck delivery
app/src/main/assets/    filter_scan.js, blocked.html (+ the .tflite model after conversion)
scripts/convert_model.py
.github/workflows/build-android.yml
```

## Log security

The log has the same guarantees and limits as the desktop version:

- **What's detected.** Editing, inserting, reordering or deleting entries breaks the HMAC chain. Truncation is caught by the signed head. Every daily report includes `integrity.chainOk`, `headSeq`, `headHash` and `logId`.
- **What can't be prevented.** An app can't stop a full wipe of its own data. If the data is cleared or the app is reinstalled, a new `logId` appears and `headSeq` restarts, so the server sees it. Use MDM policy (step 4 above) to prevent it in the first place.
- **Lost key.** If the Keystore key is lost (for example, after a credential reset), the old log files are kept aside unread, a new chain starts, and a `key_lost` tamper event is reported.

## Status

- **Tested here:** the core logic (14 unit tests covering the log, tampering cases, retention, tracking, reports, policy and filter decisions).
- **Not tested here:** the Android layer has not been compiled. The workspace has no Android SDK or internet, so the first GitHub Actions run is the first real build.
- **Also untested:** the model download and conversion step. The release asset names in the upstream repository may need adjusting.

Not included yet: multiple tabs, bookmarks, and an Ed22-hosted category list.
