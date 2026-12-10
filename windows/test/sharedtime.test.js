'use strict';
// Shared screen time: one record per child per day for every device (sharedtime.js), and the audit fixes around it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ST = require('../src/main/sharedtime');
const { timeState, settingsOf, Usage } = require('../src/main/screentime');
const { Ed22Client } = require('../src/main/ed22auth');

const SID = 's1';
const at = (h, m = 0, s = 0, d = 9) => new Date(2026, 11, d, h, m, s).getTime();
const tmp = (n) => path.join(os.tmpdir(), `st-${process.pid}-${n}.json`);
// the other devices' slots for Dec 9 as the shared record holds them
const docs = (devices) => ({ '2026-12-09': devices });
const minutes = (from, n, sec = 60) => { const o = {}; for (let i = 0; i < n; i++) o[ST.slotKey(from + i)] = sec; return o; };

test('slotsOf: seconds per local minute, split at minute and day edges', () => {
  const day = ST.startOfDay(at(12));
  assert.deepEqual(ST.slotsOf([[at(9, 30, 30), at(9, 32, 15)]], day), { t0930: 30, t0931: 60, t0932: 15 });
  // a chunk over midnight: only this day's part
  assert.deepEqual(ST.slotsOf([[at(23, 59, 0), at(0, 1, 0, 10)]], day), { t2359: 60 });
  assert.deepEqual(ST.slotsOf([[at(23, 59, 0), at(0, 1, 0, 10)]], ST.startOfDay(at(12, 0, 0, 10))), { t0000: 60 });
});

test('changed: only the minutes that differ from what was written (offline time goes out later, retries never add twice)', () => {
  const now = { all: { t0930: 60, t0931: 20 } };
  assert.deepEqual(ST.changed(now, null), now);
  assert.equal(ST.changed(now, { all: { t0930: 60, t0931: 20 } }), null);
  assert.deepEqual(ST.changed({ all: { t0930: 60, t0931: 45 } }, now), { all: { t0931: 45 } });
});

test('othersMinutes: other devices only, a minute counts when it starts inside [from, to)', () => {
  const d = docs({ me: { use: { all: minutes(600, 30) } }, tab: { use: { all: minutes(540, 20), [ST.WEB22]: minutes(900, 10) } }, pc2: { use: { all: minutes(610, 5, 30) } } });
  assert.equal(ST.othersMinutes(d, 'me', ST.ALL, ST.startOfDay(at(12)), at(23)), 20 + 2.5);
  assert.equal(ST.othersMinutes(d, 'me', ST.WEB22, at(15, 5), at(16)), 5);
  assert.equal(ST.othersMinutes(d, 'me', ST.WEB22, at(8), at(12)), 0);
  assert.equal(ST.othersMinutes(null, 'me', ST.ALL, 0, Date.now()), 0);
});

const kid = () => settingsOf({
  deviceTime: { limits: [{ minutes: 60 }] },
  appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', rules: [{ start: '08:00', end: '12:00', minutesPerDay: 60 }, { start: '15:00', end: '17:00', minutesPerDay: 30 }] } },
});

test('daily limit counts every device: here + others; old tablets\' total counts when it is more', () => {
  const now = at(16);
  const u = new Usage(tmp('a')); u.add(SID, now, 20 * 60000);
  const others = (tool, from, to) => ST.othersMinutes(docs({ tab: { use: { all: minutes(540, 45) } } }), 'me', tool, from, to);
  assert.equal(timeState({ settings: kid(), sid: SID, now, usage: u, others }).why, 'limit'); // 20 + 45 >= 60
  assert.equal(timeState({ settings: kid(), sid: SID, now, usage: u }).allowed, true); // 20 alone
  assert.equal(timeState({ settings: kid(), sid: SID, now, usage: u, elsewhereMinutes: 45 }).why, 'limit');
  // the shared 45 and the old tablet total 45 are the same minutes: not added twice
  const s = timeState({ settings: settingsOf({ deviceTime: { limits: [{ minutes: 100 }] } }), sid: SID, now, usage: u, others, elsewhereMinutes: 45 });
  assert.equal(Math.round(s.left), 35);
});

test('22 Web rules count each rule\'s own window across devices (morning minutes do not use up the afternoon rule)', () => {
  const now = at(16);
  const u = new Usage(tmp('b')); u.add(SID, at(10), 50 * 60000); // 50 min this morning on this computer
  const settings = settingsOf({ appAccess: { 'org~ed22~web22': { package: 'org.ed22.web22', rules: [{ start: '08:00', end: '12:00', minutesPerDay: 60 }, { start: '15:00', end: '17:00', minutesPerDay: 30 }] } } });
  assert.equal(timeState({ settings, sid: SID, now, usage: u }).allowed, true);
  // 25 min of 22 Web on a tablet since 15:00 -> 5 left in the afternoon rule
  const others = (tool, from, to) => ST.othersMinutes(docs({ tab: { use: { [ST.WEB22]: minutes(900, 25) } } }), 'me', tool, from, to);
  const s = timeState({ settings, sid: SID, now, usage: u, others });
  assert.equal(s.allowed, true);
  assert.equal(Math.round(s.left), 5);
  const others2 = (tool, from, to) => ST.othersMinutes(docs({ tab: { use: { [ST.WEB22]: minutes(900, 30) } } }), 'me', tool, from, to);
  assert.equal(timeState({ settings, sid: SID, now, usage: u, others: others2 }).why, 'app_rules');
});

test('Usage: slots per tool, sent/shared cache survives a restart, keepDays prunes, save is atomic', () => {
  const f = tmp('c');
  const u = new Usage(f); u.add(SID, at(9, 31), 60000);
  assert.deepEqual(u.slots(SID, ST.startOfDay(at(9))), { all: { t0930: 60 }, [ST.WEB22]: { t0930: 60 } });
  assert.equal(u.slots('nobody', ST.startOfDay(at(9))), null);
  u.sent = { [SID]: { '2026-12-08': { all: { t0100: 5 } }, '2026-12-01': {} } };
  u.shared = { [SID]: { '2026-12-09': { tab: { use: {} } } } };
  u.keepDays(['2026-12-08', '2026-12-09']);
  u.save();
  assert.equal(fs.existsSync(f + '.tmp'), false);
  const v = new Usage(f);
  assert.deepEqual(Object.keys(v.sent[SID]), ['2026-12-08']);
  assert.ok(v.shared[SID]['2026-12-09'].tab);
  assert.equal(Math.round(v.minutes(SID, at(0), at(23))), 1);
  fs.unlinkSync(f);
});

test('mergeDoc: one commit with an update mask of only our leaves (quoted segments)', async () => {
  let seen;
  const client = new Ed22Client({ apiKey: 'k', fetchImpl: async (url, init) => { seen = { url, body: JSON.parse(init.body) }; return { ok: true, status: 200, json: async () => ({}) }; } });
  const r = await client.mergeDoc('jwt', ST.docPath(SID, '2026-12-09'), { date: '2026-12-09', devices: { 'win-1': { use: { [ST.WEB22]: { t0930: 60 } } } } },
    [['date'], ['devices', 'win-1', 'use', ST.WEB22, 't0930']]);
  assert.equal(r.ok, true);
  assert.match(seen.url, /\/documents:commit$/);
  const w = seen.body.writes[0];
  assert.equal(w.update.name, 'projects/homeschool-express/databases/(default)/documents/students/s1/team/portfolio/screenTime/2026-12-09');
  assert.deepEqual(w.updateMask.fieldPaths, ['date', 'devices.`win-1`.use.`org~ed22~web22`.t0930']);
  assert.equal(w.update.fields.devices.mapValue.fields['win-1'].mapValue.fields.use.mapValue.fields[ST.WEB22].mapValue.fields.t0930.integerValue, '60');
});
