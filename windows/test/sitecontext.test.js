'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildSiteContext, siteReply, historyOf, stripUrl, toolOf, HISTORY_MAX } = require('../src/main/sitecontext');

const session = {
  uid: 'parentUid1', name: 'Ryan Q', email: 'parent@example.com', refreshToken: 'REFRESH-SECRET', pin: { hash: 'PINHASH' },
  studentId: 'kid123', studentName: 'Matthew', lock: { misses: 0 },
};

test('window.ed22: shape, no secrets, frozen', () => {
  const rows = [
    { ts: 3, url: 'https://www.khanacademy.org/math?q=secret#x', title: 'Math', kind: 'navigate' },
    { ts: 2, url: 'https://bad.example/', title: '', kind: 'blocked' },
    { ts: 1, url: 'https://user:pw@example.com/a?b=1', title: 'A', kind: 'in-page' },
  ];
  const settings = { deviceTime: { windows: [{ start: '08:00', end: '20:00' }], limits: [{ minutes: 120 }] }, app: { off: false, rules: [{ days: [1, 2], minutesPerDay: 60, token: 'x' }] } };
  const c = buildSiteContext({ session, version: '1.3.0', historyRows: rows, settings, state: { allowed: true, why: 'open', left: 30, next: null }, usedMinutes: 15 });
  assert.deepStrictEqual(c.profile, { uid: 'parentUid1', displayName: 'Ryan Q' });
  assert.deepStrictEqual(c.child, { id: 'kid123', name: 'Matthew' });
  assert.equal(c.v, 1);
  assert.equal(c.browser.platform, 'windows');
  assert.equal(c.browser.version, '1.3.0');
  assert.deepStrictEqual(c.browser.bookmarks, []);
  assert.deepStrictEqual(c.browser.history, [
    { url: 'https://www.khanacademy.org/math', title: 'Math', at: 3 },
    { url: 'https://example.com/a', title: 'A', at: 1 },
  ]);
  assert.deepStrictEqual(c.tool, {
    id: 'app:org.ed22.web22', off: false, allowed: true, why: 'open', leftMs: 1800000, next: null, usedTodayMs: 900000,
    rules: [{ days: [1, 2], minutesPerDay: 60 }],
    deviceTime: { windows: [{ start: '08:00', end: '20:00' }], limits: [{ minutes: 120 }] },
  });
  const json = JSON.stringify(c);
  for (const bad of ['parent@example.com', 'REFRESH-SECRET', 'PINHASH', 'secret', 'pw@', 'token']) assert.ok(!json.includes(bad), bad);
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.child) && Object.isFrozen(c.browser.history) && Object.isFrozen(c.browser.history[0]));
});

test('no child = no object; no limit = leftMs null; no settings = tool null', () => {
  assert.equal(buildSiteContext({ session: { ...session, studentId: '' } }), null);
  assert.equal(toolOf({ settings: { app: null, deviceTime: { windows: [], limits: [] } }, state: { allowed: true, why: 'open', left: Infinity } }).leftMs, null);
  assert.equal(buildSiteContext({ session, version: '1' }).tool, null);
});

test('history: max 20, only http(s), query/hash stripped', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ ts: i, url: `https://s${i}.example/p?x=${i}`, title: `t${i}`, kind: 'navigate' }));
  rows.unshift({ ts: 99, url: 'ed22://pages/blocked.html', kind: 'navigate' });
  const h = historyOf(rows);
  assert.equal(h.length, HISTORY_MAX);
  assert.equal(h[0].url, 'https://s0.example/p');
  assert.equal(stripUrl('javascript:alert(1)'), '');
});

test('siteReply: only the main frame of a tab on an ed22.org page', () => {
  const main = { url: 'https://us.ed22.org/browser', routingId: 1, parent: null };
  const wc = { mainFrame: main };
  const deps = { isTab: (w) => w === wc, isSite: (u) => /^https:\/\/([a-z0-9-]+\.)*ed22\.org\//.test(u), build: () => ({ ok: 1 }) };
  assert.deepStrictEqual(siteReply({ sender: wc, senderFrame: main }, deps), { ok: 1 });
  assert.equal(siteReply({ sender: wc, senderFrame: { url: 'https://us.ed22.org/x', routingId: 2, parent: main } }, deps), null);
  const other = { url: 'https://evil.example/', routingId: 1, parent: null };
  assert.equal(siteReply({ sender: { mainFrame: other }, senderFrame: other }, deps), null);
  assert.equal(siteReply({ sender: { mainFrame: main }, senderFrame: main }, { ...deps, isTab: () => false }), null);
  const fake = { url: 'https://ed22.org.evil.example/', routingId: 1, parent: null };
  assert.equal(siteReply({ sender: { mainFrame: fake }, senderFrame: fake }, { ...deps, isTab: () => true }), null);
});
