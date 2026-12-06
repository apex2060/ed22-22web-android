# `window.ed22` on ed22.org pages (22 Web, Windows + Android)

Ryan t738u (via Parent Portal). 22 Web tells ed22.org pages (for example `https://us.ed22.org/browser`) who is browsing and with
which rules. Only pages whose URL is `https://ed22.org/...` or `https://<sub>.ed22.org/...` get it (main frame only; never iframes,
never other sites). It holds no tokens, PIN, parent email, refresh token or device ids.

```js
window.ed22 = {                       // deep-frozen, read-only (cannot be changed or replaced by the page)
  v: 1,                               // contract version
  profile: { uid: string, displayName: string },   // the signed-in parent; displayName '' when unknown (always '' on Android)
  child:   { id: string, name: string },           // id = studentId; name '' when unknown
  tool: null | {                      // the child's 22 Web App tool as the browser enforces it; null when not known
    id: 'app:org.ed22.web22',
    off: boolean,                     // the parent turned 22 Web off for this child
    allowed: boolean,                 // may browse now
    why: string,                      // Windows: 'open' 'ok' 'extra' 'window' 'limit' 'app_off' 'app_rules'; Android: Little Explorer's reason (e.g. 'off')
    leftMs: number | null,            // time left now; null = no limit
    next: number | null,              // epoch ms when browsing opens again (Windows; null on Android)
    usedTodayMs: number | null,
    rules: [{ days?, start?, end?, minutesPerDay? }],               // the tool's rules (Windows; [] on Android)
    deviceTime: null | { windows: [{days?, start, end}], limits: [{days?, minutes}] },  // students/{sid}.deviceTime (Windows; null on Android)
  },
  browser: {
    version: string,                  // 22 Web version, e.g. '1.3.0' (Windows) or '1.2.<build>' (Android)
    platform: 'windows' | 'android',
    history: [{ url: string, title: string, at: number }],   // this child's last 20 pages on this device, newest first;
                                      // http(s) only, no query string, hash or credentials; blocked pages left out;
                                      // title '' on Android (it doesn't keep titles); at = epoch ms
    bookmarks: [],                    // 22 Web has no bookmarks yet: always []
  },
};
```

## When it is set
- Before the page's own scripts run: Windows via the tab preload + `contextBridge`; Android via a document-start script
  (`WebViewCompat.addDocumentStartJavaScript`, origins `https://ed22.org` and `https://*.ed22.org`). Old Android WebViews without
  that feature get it as soon as the page starts loading instead, so pages should also listen for the event.
- It is a snapshot taken when the page loads (history as of that moment).
- No child chosen / the tablet in parent mode = `window.ed22` is not defined.

## Event
`window.dispatchEvent(new CustomEvent('ed22:ready', { detail: window.ed22 }))`
- fired after DOMContentLoaded on every ed22.org page load, and
- on Android, again when the child on the tablet changes while the page is open (`window.ed22` is then replaced by the new
  frozen object). On Windows changing the child closes every tab, so a page never sees a change.

```js
function start(ed22) { /* show ed22.child's textbooks */ }
if (window.ed22) start(window.ed22);
window.addEventListener('ed22:ready', (e) => start(e.detail));
```
