'use strict';
// Windows 1.4.4: "Give more time" covers every limit, and the Time's Up screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { timeState, settingsOf, Usage, isTimeUp, grantExtra, EXTRA_MS } = require('../src/main/screentime');
const { blockReason } = require('../src/main/policy');

const SID = 's1';
const at = (h, m = 0) => new Date(2026, 11, 9, h, m).getTime(); // a Wednesday
const matthew = () => settingsOf({
  deviceTime: { windows: [{ start: '08:00', end: '20:00' }], limits: [{ minutes: 180 }] },
  appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', rules: [{ minutesPerDay: 30 }] } },
});
const used = (min, now) => { const u = new Usage(path.join(require('os').tmpdir(), 'none-' + process.pid + '.json')); u.add(SID, now, min * 60000); return u; };
const run = (o) => timeState({ settings: matthew(), sid: SID, ...o });

test('Matthew\'s case: daily limit AND 22 Web rule used up; one grant opens both, then it ends', () => {
  const now = at(14, 15);
  const base = { now, usage: used(47, now), elsewhereMinutes: 139 };
  assert.deepEqual([run(base).allowed, run(base).why], [false, 'limit']);
  assert.ok(isTimeUp(true, run(base)));
  const extra = grantExtra({}, SID, now);
  assert.equal(extra[SID], now + EXTRA_MS);
  const open = run({ ...base, extraUntil: extra[SID] });
  assert.deepEqual([open.allowed, open.why, open.left], [true, 'extra', 30]);
  assert.equal(isTimeUp(true, open), false);
  // 10 minutes later (tablet minutes grew meanwhile): still open
  const later = at(14, 25);
  assert.equal(run({ now: later, usage: used(57, later), elsewhereMinutes: 149, extraUntil: extra[SID] }).allowed, true);
  // after it runs out: blocked again
  const end = at(14, 46);
  assert.equal(run({ now: end, usage: used(78, end), elsewhereMinutes: 160, extraUntil: extra[SID] }).allowed, false);
});

test('the grant covers each limit on its own: only the app rule, only hours, only the daily limit, app off', () => {
  const now = at(14, 15);
  const cases = {
    app_rules: { s: settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', rules: [{ minutesPerDay: 30 }] } } }), u: 47, e: 0 },
    limit: { s: settingsOf({ deviceTime: { windows: [], limits: [{ minutes: 60 }] } }), u: 70, e: 0 },
    window: { s: settingsOf({ deviceTime: { windows: [{ start: '08:00', end: '12:00' }], limits: [] } }), u: 5, e: 0 },
    app_off: { s: settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', off: true, rules: [] } } }), u: 5, e: 0 },
  };
  for (const [why, c] of Object.entries(cases)) {
    const base = { settings: c.s, sid: SID, now, usage: used(c.u, now), elsewhereMinutes: c.e };
    const b = timeState(base);
    assert.deepEqual([b.allowed, b.why], [false, why], why);
    const g = timeState({ ...base, extraUntil: grantExtra({}, SID, now)[SID] });
    assert.deepEqual([g.allowed, g.why], [true, 'extra'], why);
  }
});

test('grants add up from the end of running extra time, one child never touches another', () => {
  const now = at(14, 15);
  const a = grantExtra({ other: 5 }, SID, now);
  const b = grantExtra(a, SID, now + 60000);
  assert.equal(b[SID], now + 2 * EXTRA_MS);
  assert.equal(b.other, 5);
  assert.equal(grantExtra(a, SID, now + 3 * EXTRA_MS)[SID], now + 4 * EXTRA_MS, 'an old grant restarts from now');
  assert.deepEqual(grantExtra(undefined, SID, now), { [SID]: now + EXTRA_MS });
});

test('isTimeUp: only with a child chosen and a blocked state', () => {
  assert.equal(isTimeUp(true, { allowed: false, why: 'limit' }), true);
  assert.equal(isTimeUp(true, { allowed: true, why: 'ok' }), false);
  assert.equal(isTimeUp(true, null), false, 'settings not loaded yet');
  assert.equal(isTimeUp(false, { allowed: false, why: 'limit' }), false, 'sign-in screen / child picker');
});

test('while time is up every page waits (ed22 too); granting time opens google.com and ed22 again', () => {
  let st = { allowed: false, why: 'limit' };
  const cfg = { alwaysAllowHosts: ['ed22.org'], _timeBlock: () => (st.allowed ? null : `time_${st.why}`) };
  for (const u of ['https://www.google.com/', 'https://us.ed22.org/browser', 'https://us.ed22.org/studio/x']) assert.equal(blockReason(u, cfg), 'time_limit', u);
  assert.equal(blockReason('https://us.ed22.org/me', cfg), 'parent_page');
  st = { allowed: true, why: 'extra' };
  for (const u of ['https://www.google.com/', 'https://us.ed22.org/browser']) assert.equal(blockReason(u, cfg), null, u);
});

test('the Time\'s Up screen exists in the UI, covers the window and keeps the Parent area reachable', () => {
  const r = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
  const html = r('renderer/index.html'), js = r('renderer/chrome.js'), css = r('renderer/styles.css'), main = r('main/main.js');
  assert.match(html, /id="timesup"/);
  assert.match(html, /Time's Up/);
  assert.match(html, /id="tu-parent"/);
  assert.match(js, /\$\('tu-parent'\)\.onclick = \(\) => openParent\(\)/);
  assert.match(js, /renderTimeUp\(state\.timeUp\)/);
  assert.match(css, /#timesup \{ position: fixed; inset: 0;/);
  assert.match(css, /body\.timesup #parent \{ inset: 0; z-index: 30; \}/);
  // main: the window is covered, tabs hidden, new tabs/addresses refused while it is up; updater is not tied to the UI
  assert.match(main, /t\.view\.setVisible\(ready\(\) && !timeUp\(\)/);
  assert.match(main, /timeUp\(\) \? \{ why: timeNow\.why/);
  assert.match(main, /if \(!timeUp\(\)\) createTab/);
  assert.match(main, /if \(!timeUp\(\)\) activeWc\(\)\?\.loadURL\(normalizeInput/);
  assert.match(main, /grantExtra\(session\.extra, sid, now\)/);
});
