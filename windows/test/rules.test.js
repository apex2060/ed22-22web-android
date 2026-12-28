'use strict';
// Screen time, picture filter, permissions and mixed content (Windows 1.2.0).
process.env.TZ = 'America/Phoenix'; // the shared Ed22 cases are local times in America/Phoenix
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DT = require('../src/main/vendor/edDeviceTime');
const R = require('../src/main/vendor/edRules');
const { settingsOf, Usage, timeState, tabletMinutes } = require('../src/main/screentime');
const F = require('../src/main/imagefilter');
const { blockReason, deviceTypes, accessOf, isHttpsPage } = require('../src/main/policy');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8'));
const t = (s) => new Date(s).getTime(); // "YYYY-MM-DDTHH:MM" = local time

test('edDeviceTime passes the shared device-time cases (same file as Little Explorer DeviceTimeTest)', () => {
  const cases = fx('device-time-cases.json'), pols = fx('device-time-policies.json');
  assert.equal(cases.length, 28);
  for (const c of cases) {
    const p = JSON.parse(JSON.stringify(pols[c.dt]));
    for (const k of Object.keys(p.extra || {})) p.extra[k] = t(p.extra[k]);
    const s = DT.forStudent(p, new Date(t(c.time)), c.studentId, c.usedHere, c.localExtra ? t(c.localExtra) : null);
    const e = c.expect;
    assert.equal(s.allowed, e.allowed, c.name);
    if ('why' in e) assert.equal(s.why, e.why, c.name);
    if ('left' in e) assert.equal(e.left === 'Infinity' ? s.left === Infinity : s.left === e.left, true, `${c.name}: left ${s.left}`);
    if ('until' in e) assert.equal(s.until, t(e.until), c.name);
    if ('next' in e) assert.equal(s.next, e.next ? t(e.next) : null, c.name);
    if ('warn' in e) assert.equal(s.warn, e.warn, c.name);
  }
});

test('edRules passes the shared allowed-apps cases (same file as Little Explorer RulesTest)', () => {
  const cases = fx('cases.json');
  assert.equal(cases.length, 29);
  for (const c of cases) {
    const used = (pkg, sid, from, to) => c.sessions.filter((x) => x.pkg === pkg && (!sid || x.studentId === sid))
      .reduce((m, x) => m + Math.max(0, Math.min(to, t(x.to)) - Math.max(from, t(x.from))) / 60000, 0);
    const s = R.state(c.entry, new Date(t(c.time)), c.studentId, used);
    assert.equal(s.allowed, c.expect.allowed, c.name);
    if ('left' in c.expect) assert.equal(c.expect.left === 'Infinity' ? s.left === Infinity : s.left === c.expect.left, true, c.name);
    if ('until' in c.expect) assert.equal(s.until, t(c.expect.until), c.name);
  }
});

const kid = {
  deviceTime: { windows: [{ days: [1, 2, 3, 4, 5], start: '07:00', end: '20:00' }], limits: [{ minutes: 60 }] },
};

test('screen time: hours, daily minutes (this computer + tablets), 30 more minutes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '22web-st-'));
  const u = new Usage(path.join(dir, 'st.json'));
  const settings = settingsOf(kid);
  const fri10 = t('2026-11-13T10:00');
  assert.equal(timeState({ settings, sid: 'kid1', now: fri10, usage: u }).allowed, true);
  assert.equal(timeState({ settings, sid: 'kid1', now: t('2026-11-13T21:00'), usage: u }).why, 'window');
  for (let i = 0; i < 40 * 12; i++) u.add('kid1', t('2026-11-13T08:00') + (i + 1) * 5000, 5000); // 40 minutes
  assert.equal(Math.round(u.minutes('kid1', t('2026-11-13T00:00'), fri10)), 40);
  let s = timeState({ settings, sid: 'kid1', now: fri10, usage: u, elsewhereMinutes: 15 });
  assert.equal(s.allowed, true);
  assert.equal(Math.round(s.left), 5);
  assert.equal(s.warn, true);
  s = timeState({ settings, sid: 'kid1', now: fri10, usage: u, elsewhereMinutes: 25 });
  assert.equal(s.allowed, false);
  assert.equal(s.why, 'limit');
  assert.equal(s.next, t('2026-11-14T00:00')); // Saturday has no hours set: open from midnight
  s = timeState({ settings, sid: 'kid1', now: fri10, usage: u, elsewhereMinutes: 25, extraUntil: fri10 + 30 * 60000 });
  assert.equal(s.allowed, true);
  assert.equal(s.why, 'extra');
  // other children and other days are not counted
  assert.equal(timeState({ settings, sid: 'kid2', now: fri10, usage: u }).left, 60);
  u.save();
  assert.equal(Math.round(new Usage(path.join(dir, 'st.json')).minutes('kid1', 0, fri10)), 40);
});

test('screen time: the 22 Web App tool (off, rules, minutes in the window)', () => {
  const u = new Usage(path.join(os.tmpdir(), 'nope-' + Date.now(), 'x.json'));
  const off = settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', off: true, rules: [] } } });
  assert.equal(timeState({ settings: off, sid: 'a', now: t('2026-11-13T10:00'), usage: u }).why, 'app_off');
  const always = settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', rules: [] } } });
  assert.equal(timeState({ settings: always, sid: 'a', now: t('2026-11-13T10:00'), usage: u }).allowed, true);
  const rule = settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', rules: [{ start: '15:00', end: '17:00', minutesPerDay: 30 }] } } });
  assert.equal(timeState({ settings: rule, sid: 'a', now: t('2026-11-13T10:00'), usage: u }).why, 'app_rules');
  for (let i = 0; i < 30 * 12; i++) u.add('a', t('2026-11-13T15:00') + (i + 1) * 5000, 5000);
  assert.equal(timeState({ settings: rule, sid: 'a', now: t('2026-11-13T15:40'), usage: u }).why, 'app_rules');
  assert.equal(timeState({ settings: rule, sid: 'a', now: t('2026-11-13T15:20'), usage: u }).allowed, true);
  // another app's entry is ignored
  assert.equal(settingsOf({ appAccess: { 'org~khan': { package: 'org.khan', off: true } } }).app, null);
});

test('tablet minutes come from status.deviceTime[today][sid] (seconds)', () => {
  const now = t('2026-11-13T10:00');
  const devs = [{ status: { deviceTime: { '2026-11-13': { kid1: 600, kid2: 60 } } } }, { status: { deviceTime: { '2026-11-12': { kid1: 6000 } } } }, {}];
  assert.equal(tabletMinutes(devs, 'kid1', now), 10);
});

test('time up blocks everything, ed22.org included (1.4.4); /me and the page schemes are unchanged', () => {
  const cfg = { alwaysAllowHosts: ['ed22.org', 'khanacademy.org'], _timeBlock: () => 'time_limit' };
  assert.equal(blockReason('https://www.youtube.com/', cfg), 'time_limit');
  assert.equal(blockReason('https://khanacademy.org/', cfg), 'time_limit');
  assert.equal(blockReason('https://us.ed22.org/browser', cfg), 'time_limit');
  assert.equal(blockReason('https://alpha.ed22.org/studio/x', cfg), 'time_limit');
  assert.equal(blockReason('https://us.ed22.org/me', cfg), 'parent_page');
  assert.equal(blockReason('ed22://pages/blocked.html?r=time_limit', cfg), null); // our own blocked page still shows
  assert.equal(blockReason('https://us.ed22.org/browser', { ...cfg, _timeBlock: () => null }), null);
  assert.equal(blockReason('https://www.youtube.com/', { ...cfg, _timeBlock: () => null }), null);
});

test('picture filter decisions match Android (ImageFilter.kt)', () => {
  assert.equal(F.decide([0, 0.4, 0, 0.45, 0]).action, 'blur'); // explicit 0.85
  assert.equal(F.decide([0, 0.3, 0, 0.3, 0]).action, 'report'); // 0.6
  assert.equal(F.decide([0, 0, 0.1, 0, 0.9]).action, 'report'); // suggestive
  assert.equal(F.decide([0.5, 0.1, 0.3, 0.1, 0]).action, 'none');
  const g = Array.from({ length: 72 }, (_, i) => (i % 9) * 10); // rising left to right: no bits set
  assert.equal(F.dHash(g), '0000000000000000');
  assert.equal(F.dHash(g.map((v) => 255 - v)), 'ffffffffffffffff');
});

test('filter-check/1 report: addresses and scores only, the shape filterCheck accepts', () => {
  const v = F.decide([0.01, 0.5, 0.1, 0.38, 0.01]);
  const b = F.buildFilterCheck({
    device: { deviceId: 'exp_u_22web-abc', studentId: 'kid1', installId: '22web-abc', platform: 'windows' },
    ts: Date.UTC(2026, 10, 13), pageUrl: 'https://ex.com/a?b=1', host: 'ex.com', category: 'other', kind: 'img', src: 'data:image/png;base64,xx',
    widthPx: 100, heightPx: 80, hash: 'a1b2c3d4e5f60718', verdict: v, logSeq: 7,
  });
  assert.equal(b.schema, 'org.ed22.22web.filter-check/1');
  assert.equal(b.pixelsIncluded, false);
  assert.equal(b.action, 'blurred');
  assert.equal(b.image.src, 'https://ex.com/a?b=1'); // data: never sent: the page URL instead
  assert.deepEqual(Object.keys(b.image).sort(), ['dHash', 'heightPx', 'kind', 'src', 'widthPx']);
  assert.ok(!/data:[a-z]+\/|blob:|;base64,/i.test(JSON.stringify(b)));
});

test('at most 30 reports an hour, one per picture a day', () => {
  let now = 0;
  const l = new F.RateLimiter(30, () => now);
  assert.equal(l.allow('x'), true);
  assert.equal(l.allow('x'), false);
  for (let i = 0; i < 29; i++) assert.equal(l.allow('k' + i), true);
  assert.equal(l.allow('y'), false);
  now = 3600001;
  assert.equal(l.allow('y'), true);
});

test('filter queue: ok sent, 4xx dropped, 404/5xx/offline kept, 401 resets the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '22web-fq-'));
  const codes = [200, 400, 503];
  let resets = 0;
  const seen = [];
  const q = new F.FilterQueue({
    file: path.join(dir, 'q.json'), url: 'https://x/filterCheck',
    auth: async () => ({ token: 'T', device: 'D' }), resetAuth: () => resets++,
    fetchImpl: async (_u, o) => { seen.push(o.headers); return { status: codes.shift() }; },
  });
  q.add({ n: 1 }); q.add({ n: 2 }); q.add({ n: 3 });
  assert.deepEqual(await q.flush(), { sent: 1, dropped: 1, left: 1 });
  assert.equal(seen[0]['X-Ed22-Device'], 'D');
  codes.push(401);
  await q.flush();
  assert.equal(resets, 1);
  codes.push(404);
  assert.equal((await q.flush()).left, 1);
  assert.equal(new F.FilterQueue({ file: path.join(dir, 'q.json'), url: '', auth: null, fetchImpl: null }).items.length, 1);
});

test('camera / microphone / location: parent choice, then managed config, default allow', () => {
  assert.deepEqual(deviceTypes('media', ['audio', 'video']), ['camera', 'microphone']);
  assert.deepEqual(deviceTypes('geolocation'), ['location']);
  assert.deepEqual(deviceTypes('notifications'), []);
  assert.equal(accessOf('camera', null, {}), 'allow');
  assert.equal(accessOf('camera', null, { cameraAccess: 'block' }), 'block');
  assert.equal(accessOf('camera', { camera: 'allow' }, { cameraAccess: 'block' }), 'allow');
  assert.equal(accessOf('location', { location: 'block' }, {}), 'block');
  assert.equal(accessOf('microphone', { microphone: 'nope' }, {}), 'allow');
});

test('permission handlers deny blocked types; mixed content is cancelled', () => {
  const { applyPolicies } = require('../src/main/policy');
  const h = {};
  const ses = {
    webRequest: { onBeforeRequest: (f) => (h.req = f), onBeforeSendHeaders: () => {} },
    on: () => {},
    setPermissionRequestHandler: (f) => (h.perm = f),
    setPermissionCheckHandler: (f) => (h.check = f),
  };
  const access = { camera: 'block', microphone: 'allow', location: 'block' };
  applyPolicies(ses, { _access: (t) => access[t], alwaysAllowHosts: [] }, { onBlocked: () => {}, onDownload: () => {} });
  const ask = (p, d) => { let r; h.perm(null, p, (x) => (r = x), d); return r; };
  assert.equal(ask('media', { mediaTypes: ['audio'] }), true);
  assert.equal(ask('media', { mediaTypes: ['video'] }), false);
  assert.equal(ask('media', { mediaTypes: ['audio', 'video'] }), false);
  assert.equal(ask('geolocation', {}), false);
  assert.equal(ask('notifications', {}), true);
  assert.equal(ask('openExternal', {}), false);
  assert.equal(h.check(null, 'media', 'https://x', { mediaType: 'audio' }), true);
  assert.equal(h.check(null, 'media', 'https://x', { mediaType: 'video' }), false);
  const run = (d) => { let r; h.req(d, (x) => (r = x)); return r; };
  const https = { getURL: () => 'https://secure.example/' };
  assert.deepEqual(run({ resourceType: 'image', url: 'http://plain.example/a.png', webContents: https }), { cancel: true });
  assert.deepEqual(run({ resourceType: 'image', url: 'https://plain.example/a.png', webContents: https }), {});
  assert.deepEqual(run({ resourceType: 'image', url: 'http://plain.example/a.png', webContents: { getURL: () => 'http://x/' } }), {});
  assert.deepEqual(run({ resourceType: 'mainFrame', url: 'http://plain.example/', webContents: https }), {});
  assert.equal(isHttpsPage({ frame: { url: 'https://f/' } }), true);
});

test('bookmarks only: only ed22.org and the sites of the bookmarks open', () => {
  const sites = new Set(['khanacademy.org', 'docs.example.com']);
  const cfg = { alwaysAllowHosts: ['ed22.org'], _bookmarksOnly: () => sites };
  assert.equal(blockReason('https://www.khanacademy.org/math', cfg), null);
  assert.equal(blockReason('https://khanacademy.org/', cfg), null);
  assert.equal(blockReason('https://a.docs.example.com/', cfg), null);
  assert.equal(blockReason('https://example.com/', cfg), 'not_bookmarked'); // a subdomain bookmark does not open the parent site
  assert.equal(blockReason('https://www.google.com/search?q=x', cfg), 'not_bookmarked');
  assert.equal(blockReason('https://us.ed22.org/browser', cfg), null);
  assert.equal(blockReason('https://us.ed22.org/me', cfg), 'parent_page');
  assert.equal(blockReason('https://www.google.com/', { ...cfg, _bookmarksOnly: () => null }), null); // off
  assert.equal(blockReason('https://www.google.com/', { ...cfg, _bookmarksOnly: () => new Set() }), 'not_bookmarked'); // on, no bookmarks
  assert.equal(settingsOf({ web22BookmarksOnly: true }).bookmarksOnly, true);
  assert.equal(settingsOf({ web22BookmarksOnly: 'true' }).bookmarksOnly, false);
  assert.equal(settingsOf({}).bookmarksOnly, false);
});
