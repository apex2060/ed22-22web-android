'use strict';
// Windows 1.4.1/1.4.2: lock to Ed22 (off by default in 1.4.2), ?headless=true (1.4.2; was headless=1) on ed22.org pages, Parent area title, all-open-time counting.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { blockReason, pathAllowed, lockAllows, cleanLockPaths, withHeadless, stripHeadless, applyPolicies } = require('../src/main/policy');
const { normalizeUrl, bookmarkId } = require('../src/main/bookmarks');
const { parentTitle } = require('../src/renderer/parenttitle');
const { settingsOf, countableMs, Usage, timeState } = require('../src/main/screentime');
const { loadConfig } = require('../src/main/config');

const PATHS = ['/browser', '/studio'];
const locked = (extra = {}) => ({ alwaysAllowHosts: ['ed22.org'], _lock: () => PATHS, ...extra });

test('headless: added to every ed22.org page, other params and hash kept, idempotent', () => {
  assert.equal(withHeadless('https://us.ed22.org/browser'), 'https://us.ed22.org/browser?headless=true');
  assert.equal(withHeadless('https://ed22.org/'), 'https://ed22.org/?headless=true');
  assert.equal(withHeadless('https://alpha.ed22.org/x/y?a=1&b=two%20words#sec'), 'https://alpha.ed22.org/x/y?a=1&b=two%20words&headless=true#sec');
  assert.equal(withHeadless('https://us.ed22.org/browser#top'), 'https://us.ed22.org/browser?headless=true#top');
  // already right: the very same string comes back, so a redirect can never loop
  for (const u of ['https://us.ed22.org/browser?headless=true', 'https://us.ed22.org/studio?x=1&headless=true#h']) assert.equal(withHeadless(u), u);
  const once = withHeadless('https://us.ed22.org/studio?x=1');
  assert.equal(withHeadless(once), once);
  // other values or duplicates are replaced by exactly one headless=true
  assert.equal(withHeadless('https://us.ed22.org/browser?headless=1'), 'https://us.ed22.org/browser?headless=true');
  assert.equal(withHeadless('https://us.ed22.org/browser?headless=0&q=1&HEADLESS=1'), 'https://us.ed22.org/browser?q=1&headless=true');
  // not ed22.org: untouched
  for (const u of ['https://www.google.com/search?q=a', 'https://ed22.org.evil.example/', 'https://noted22.org/', 'ed22://pages/blocked.html', 'about:blank', 'not a url']) assert.equal(withHeadless(u), u);
});

test('headless: the policy redirects the main frame once, GET only, never subframes, and can be turned off', () => {
  let handler;
  const ses = { webRequest: { onBeforeRequest: (h) => { handler = h; }, onBeforeSendHeaders() {} }, on() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  const cfg = { alwaysAllowHosts: ['ed22.org'], enforceSafeSearch: true, ed22Headless: true };
  applyPolicies(ses, cfg, { onBlocked() {}, onDownload() {} });
  const run = (details) => { let out; handler(details, (r) => { out = r; }); return out; };
  assert.deepEqual(run({ url: 'https://us.ed22.org/browser?a=1', resourceType: 'mainFrame', method: 'GET' }), { redirectURL: 'https://us.ed22.org/browser?a=1&headless=true' });
  assert.deepEqual(run({ url: 'https://us.ed22.org/browser?a=1&headless=true', resourceType: 'mainFrame', method: 'GET' }), {});
  assert.deepEqual(run({ url: 'https://us.ed22.org/browser', resourceType: 'subFrame', method: 'GET' }), {});
  assert.deepEqual(run({ url: 'https://us.ed22.org/browser', resourceType: 'xhr', method: 'GET' }), {});
  assert.deepEqual(run({ url: 'https://us.ed22.org/browser', resourceType: 'mainFrame', method: 'POST' }), {});
  assert.deepEqual(run({ url: 'https://example.com/', resourceType: 'mainFrame', method: 'GET' }), {});
  cfg.ed22Headless = false;
  assert.deepEqual(run({ url: 'https://us.ed22.org/browser', resourceType: 'mainFrame', method: 'GET' }), {});
});

test('bookmarks: headless never changes the saved URL or the id', () => {
  const plain = 'https://us.ed22.org/browser?tab=books';
  const id = crypto.createHash('sha256').update(plain).digest('hex');
  assert.equal(normalizeUrl('https://us.ed22.org/browser?tab=books&headless=1#x'), plain);
  assert.equal(normalizeUrl('https://us.ed22.org/browser?headless=1&tab=books'), plain);
  assert.equal(bookmarkId('https://us.ed22.org/browser?tab=books&headless=1'), id);
  // 1.4.2 adds headless=true: still stripped, same saved URL and id as before
  assert.equal(normalizeUrl('https://us.ed22.org/browser?tab=books&headless=true#x'), plain);
  assert.equal(normalizeUrl('https://us.ed22.org/browser?headless=true&tab=books'), plain);
  assert.equal(bookmarkId('https://us.ed22.org/browser?tab=books&headless=true'), id);
  assert.equal(bookmarkId(withHeadless('https://us.ed22.org/browser?tab=books')), id);
  assert.equal(bookmarkId(plain), id);
  assert.equal(normalizeUrl('https://us.ed22.org/browser?headless=1'), 'https://us.ed22.org/browser');
  assert.equal(normalizeUrl('https://us.ed22.org/browser?headless=true'), 'https://us.ed22.org/browser');
  // other hosts keep a parameter that happens to be called headless
  assert.equal(normalizeUrl('https://example.com/?headless=1'), 'https://example.com/?headless=1');
  assert.equal(stripHeadless('https://us.ed22.org/x?a=1&headless=1&b=2'), 'https://us.ed22.org/x?a=1&b=2');
});

test('lock: allowed path check (subpaths, query strings, hashes) and what is shut', () => {
  assert.deepEqual(cleanLockPaths(undefined), ['/browser', '/studio']);
  assert.deepEqual(cleanLockPaths(['browser', '/Studio/', '/a b', '', '/']), ['/studio']);
  for (const p of ['/browser', '/browser/', '/Browser', '/browser/books/1', '/studio', '/studio/x/y']) assert.ok(pathAllowed(p, PATHS), p);
  for (const p of ['/', '/browserx', '/studios', '/me', '/stud', '/x/browser', '/browser/..%2fme', '/browser%2f..%2fme']) assert.ok(!pathAllowed(p, PATHS), p);
  for (const u of ['https://us.ed22.org/browser', 'https://us.ed22.org/browser?headless=1&a=b#frag', 'https://US.ED22.ORG/studio/x?y=1']) assert.ok(lockAllows(u, PATHS), u);
  for (const u of [
    'http://us.ed22.org/browser', 'https://ed22.org/browser', 'https://alpha.ed22.org/browser', 'https://us.ed22.org:8443/browser',
    'https://us.ed22.org.evil.example/browser', 'https://evil.example/browser', 'https://u:p@us.ed22.org/browser', 'https://us.ed22.org/', 'https://us.ed22.org/project/x',
    'https://www.google.com/search?q=x', 'https://us.ed22.org/browser/..%2fme', 'https://us.ed22.org/browser/%2e%2e/me',
  ]) assert.ok(!lockAllows(u, PATHS), u);
});

test('lock: uses the existing block policy (blockReason), main frames only, off when no lock', () => {
  assert.equal(blockReason('https://us.ed22.org/browser?headless=1', locked()), null);
  assert.equal(blockReason('https://us.ed22.org/studio/x', locked()), null);
  assert.equal(blockReason('https://alpha.ed22.org/browser', locked()), 'locked_to_ed22');
  assert.equal(blockReason('https://other.ed22.org/', locked()), 'locked_to_ed22');
  assert.equal(blockReason('https://ed22.org/browser', locked()), 'locked_to_ed22');
  assert.equal(blockReason('http://us.ed22.org/browser', locked()), 'locked_to_ed22');
  assert.equal(blockReason('https://us.ed22.org./project/x', locked()), 'locked_to_ed22');
  assert.equal(blockReason('https://us.ed22.org/project/x', locked()), 'locked_to_ed22');
  assert.equal(blockReason('https://us.ed22.org/', locked()), 'locked_to_ed22');
  // /me is still the parent's page: the older parent_page rule wins, lock or not
  assert.equal(blockReason('https://us.ed22.org/me', locked()), 'parent_page');
  assert.equal(blockReason('https://us.ed22.org/me/kid', { ...locked(), _lock: () => ['/me', '/browser'] }), 'parent_page');
  // an iframe on an allowed page (video embed) is not judged by the lock
  assert.equal(blockReason('https://www.youtube.com/embed/x', locked(), { subFrame: true }), null);
  // no lock: as before
  assert.equal(blockReason('https://www.google.com/', locked({ _lock: () => null })), null);
  assert.equal(blockReason('https://www.google.com/', { alwaysAllowHosts: ['ed22.org'] }), null);
  assert.equal(blockReason('ed22://pages/blocked.html?r=x', locked()), null);
});

test('lock: only limits ed22.org; other sites ignore it and follow the normal rules (1.4.2 fix)', () => {
  // external sites are allowed with the lock on
  for (const u of ['https://www.google.com/', 'https://www.google.com/search?q=x', 'https://www.youtube.com/watch?v=x', 'https://en.wikipedia.org/wiki/Cat',
    'http://example.com/', 'https://ed22.org.evil.example/project/x', 'https://noted22.org/']) assert.equal(blockReason(u, locked()), null, u);
  // allowed ed22 pages
  for (const u of ['https://us.ed22.org/browser', 'https://us.ed22.org/browser/books/1?headless=1#x', 'https://us.ed22.org/studio', 'https://us.ed22.org/studio/a?b=1'])
    assert.equal(blockReason(u, locked()), null, u);
  // other ed22 paths and hosts
  for (const u of ['https://us.ed22.org/', 'https://us.ed22.org/project/x', 'https://other.ed22.org/', 'https://other.ed22.org/browser', 'https://us.ed22.org/browserx'])
    assert.equal(blockReason(u, locked()), 'locked_to_ed22', u);
  // /me is still parent_page
  assert.equal(blockReason('https://us.ed22.org/me', locked()), 'parent_page');
  // external sites still get blocked by the normal rules with the lock on
  const strict = locked({ allowlistOnly: true, allowedHosts: ['wikipedia.org'] });
  assert.equal(blockReason('https://www.google.com/', strict), 'not_on_allowlist');
  assert.equal(blockReason('https://en.wikipedia.org/wiki/Cat', strict), null);
  assert.equal(blockReason('https://us.ed22.org/browser', strict), null);
  assert.equal(blockReason('https://us.ed22.org/project/x', strict), 'locked_to_ed22');
  assert.equal(blockReason('https://bad.example/', locked({ blockedHosts: ['bad.example'] })), 'blocked_host');
  // screen time applies to every page (1.4.4)
  const out = locked({ _timeBlock: () => 'out_of_time' });
  assert.equal(blockReason('https://www.google.com/', out), 'out_of_time');
  assert.equal(blockReason('https://us.ed22.org/browser', out), 'out_of_time'); // 1.4.4: ed22 waits too
  assert.equal(blockReason('https://us.ed22.org/project/x', out), 'locked_to_ed22'); // the lock still comes first
  // same result as with no lock for external sites
  const plain = { alwaysAllowHosts: ['ed22.org'], allowlistOnly: true, allowedHosts: ['google.com'] };
  for (const u of ['https://www.google.com/', 'https://www.bing.com/']) assert.equal(blockReason(u, { ...plain, _lock: () => PATHS }), blockReason(u, plain), u);
});

test('lock: managed file key, per-child key, defaults (off since 1.4.2)', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), '22web-')), '22web.json');
  const load = (obj) => { if (obj) fs.writeFileSync(f, JSON.stringify(obj)); else try { fs.unlinkSync(f); } catch { /* none */ } process.env.ED22_CONFIG = f; return loadConfig().config; };
  const d = load(null);
  assert.equal(d.lockToEd22, false);
  assert.equal(load({}).lockToEd22, false);
  assert.equal(load({ lockToEd22: true }).lockToEd22, true);
  assert.equal(load({ lockToEd22: 'true' }).lockToEd22, true);
  assert.equal(load({ lockToEd22: 'yes' }).lockToEd22, false);
  assert.deepEqual(d.lockAllowedPaths, ['/browser', '/studio']);
  assert.equal(d.ed22Headless, true);
  assert.equal(d.homepage, 'https://us.ed22.org/browser');
  const off = load({ lockToEd22: false, ed22Headless: false });
  assert.equal(off.lockToEd22, false);
  assert.equal(off.ed22Headless, false);
  assert.deepEqual(load({ lockAllowedPaths: ['/browser', '/studio', '/library/'] }).lockAllowedPaths, ['/browser', '/studio', '/library']);
  assert.deepEqual(load({ lockAllowedPaths: 'nonsense' }).lockAllowedPaths, ['/browser', '/studio']);
  delete process.env.ED22_CONFIG;
  // per child: students/{sid}.appAccess['org~ed22~web22'].lockToEd22 === true
  assert.equal(settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', lockToEd22: true, rules: [] } } }).lockToEd22, true);
  assert.equal(settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', rules: [] } } }).lockToEd22, false);
  assert.equal(settingsOf({ appAccess: { 'org~ed22~web22': { lockToEd22: 'yes' } } }).lockToEd22, false);
  assert.equal(settingsOf(null).lockToEd22, false);
});

test('Parent area title: child name when chosen, the old text when not', () => {
  assert.equal(parentTitle('Maya'), 'Parent area: Maya');
  assert.equal(parentTitle('  Maya   Rose \n'), 'Parent area: Maya Rose');
  assert.equal(parentTitle(''), 'Parent area');
  assert.equal(parentTitle(null), 'Parent area');
  assert.equal(parentTitle(undefined), 'Parent area');
  assert.equal(parentTitle('x'.repeat(200)).length, 'Parent area: '.length + 60);
});

test('screen time counts the whole time the app is open with a child chosen', () => {
  const t0 = 1_000_000_000_000;
  // each 5 s tick credits 5 s whether the window is focused, behind another one, or minimized (focus is no longer an input)
  assert.equal(countableMs({ ready: true, now: t0 + 5000, last: t0 }), 5000);
  assert.equal(countableMs({ ready: true, now: t0 + 5000, last: t0, focused: false, minimized: true, idle: 9999 }), 5000);
  // no child chosen (sign-in, picker): nothing
  assert.equal(countableMs({ ready: false, now: t0 + 5000, last: t0 }), 0);
  assert.equal(countableMs({ ready: true, now: t0 + 5000, last: 0 }), 0);
  // sleep or a stall is capped, a clock step back is nothing
  assert.equal(countableMs({ ready: true, now: t0 + 3 * 3600 * 1000, last: t0 }), 10000);
  assert.equal(countableMs({ ready: true, now: t0 - 1000, last: t0 }), 0);
  // an hour with the window in the background uses the hour, and the daily limit then applies
  const usage = new Usage('/nonexistent/none.json');
  let last = t0;
  for (let i = 1; i <= 720; i++) { const now = t0 + i * 5000; usage.add('kid', now, countableMs({ ready: true, now, last })); last = now; }
  assert.equal(Math.round(usage.minutes('kid', t0 - 1, last)), 60);
  const settings = settingsOf({ deviceTime: { windows: [], limits: [{ minutes: 60 }] } });
  const st = timeState({ settings, sid: 'kid', now: last, usage });
  assert.equal(st.allowed, false);
});
