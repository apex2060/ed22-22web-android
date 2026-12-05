'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { Ed22Client, AuthError, fsValue, fieldPath, uidFromIdToken, fsEncode } = require('../src/main/ed22auth');
const { HistorySync, activityPath, docIdFor, minutesFrom } = require('../src/main/historySync');
const pin = require('../src/main/parentpin');
const { SessionStore } = require('../src/main/session');
const { HistoryStore } = require('../src/main/history');
const { SecureLog, localDate } = require('../src/main/securelog');
const { Categorizer } = require('../src/main/categories');
const { Tracker } = require('../src/main/tracker');
const { loadConfig, HOME_URL } = require('../src/main/config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), '22web-login-'));
const KEY = crypto.randomBytes(32);
const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function client(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    for (const [needle, fn] of routes) if (url.includes(needle)) return fn(url, init);
    throw new Error('unexpected ' + url);
  };
  return { c: new Ed22Client({ fetchImpl, apiKey: 'KEY', qcUrl: 'https://qc.test/x' }), calls };
}

test('quick connect: code format is checked before any request; server errors are shown; token is returned', async () => {
  const { c, calls } = client([['qc.test', async (_u, init) => {
    const b = JSON.parse(init.body);
    return b.code === '123456' ? json(200, { customToken: 'CT' }) : json(200, { error: 'That code did not work. Get a new code and try again.' });
  }]]);
  await assert.rejects(c.redeem('12ab'), (e) => e instanceof AuthError && e.kind === 'invalid');
  assert.equal(calls.length, 0);
  assert.equal(await c.redeem(' 123456 '), 'CT');
  assert.equal(JSON.parse(calls[0].init.body).action, 'redeem');
  await assert.rejects(c.redeem('000000'), (e) => e.kind === 'rejected' && /did not work/.test(e.message));
});

test('network failure is reported as a network AuthError', async () => {
  const c = new Ed22Client({ fetchImpl: async () => { throw new Error('boom'); }, apiKey: 'K' });
  await assert.rejects(c.redeem('123456'), (e) => e.kind === 'network');
  await assert.rejects(c.refresh('r'), (e) => e.kind === 'network');
});

function fakeJwt(uid) {
  const payload = Buffer.from(JSON.stringify({ user_id: uid, sub: uid })).toString('base64url');
  return `eyJhbGciOiJub25lIn0.${payload}.sig`;
}

test('sign in with custom token and refresh', async () => {
  const { c } = client([
    ['accounts:signInWithCustomToken', async () => json(200, { idToken: 'ID', refreshToken: 'RT', localId: 'uid1', expiresIn: '3600' })],
    ['securetoken', async (_u, init) => (String(init.body).includes('refresh_token=RT') ? json(200, { id_token: 'ID2', refresh_token: 'RT2', user_id: 'uid1', expires_in: '3600' }) : json(400, {}))],
  ]);
  const t = await c.signInWithCustomToken('CT');
  assert.deepEqual([t.idToken, t.refreshToken, t.uid], ['ID', 'RT', 'uid1']);
  const r = await c.refresh('RT');
  assert.equal(r.idToken, 'ID2');
  await assert.rejects(c.refresh('bad'), (e) => e.kind === 'rejected');
});

test('signInWithCustomToken reads uid from the id token when localId is omitted', async () => {
  const id = fakeJwt('8Xo3VgWrCMaOhGgUck1sBWe1tIp1');
  const { c } = client([
    ['accounts:signInWithCustomToken', async () => json(200, { idToken: id, refreshToken: 'RT', expiresIn: '3600' })],
  ]);
  const t = await c.signInWithCustomToken('CT');
  assert.equal(t.uid, '8Xo3VgWrCMaOhGgUck1sBWe1tIp1');
  assert.equal(t.idToken, id);
});

test('children: queries students by team.<uid>.roles contains Parent and returns only picker fields', async () => {
  const doc = (id, fields) => ({ document: { name: `projects/p/databases/(default)/documents/students/${id}`, fields } });
  const { c, calls } = client([['runQuery', async () => json(200, [
    doc('s2', { name: { stringValue: 'Zed' }, birthday: { stringValue: '2016-01-01' }, color: { stringValue: '#FFFFFF' }, secret: { stringValue: 'x' } }),
    doc('s1', { name: { stringValue: 'Ava' }, birthday: { stringValue: '2012-05-05' }, img: { stringValue: 'https://img.test/a.jpg' }, color: { stringValue: '#0277bd' } }),
    { readTime: 'x' },
  ])]]);
  const kids = await c.listChildren('ID', 'uid1');
  const q = JSON.parse(calls[0].init.body).structuredQuery;
  assert.equal(q.from[0].collectionId, 'students');
  assert.equal(q.where.fieldFilter.field.fieldPath, 'team.uid1.roles'); // simple identifiers stay unquoted, as /mobile's SDK would send
  assert.equal(q.where.fieldFilter.op, 'ARRAY_CONTAINS');
  assert.equal(q.where.fieldFilter.value.stringValue, 'Parent');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ID');
  assert.deepEqual(kids.map((k) => k.id), ['s1', 's2']); // oldest first
  assert.equal(kids[0].img, 'https://img.test/a.jpg');
  assert.equal(kids[1].color, '#2456d6'); // white -> default
  assert.equal(kids[0].secret, undefined);
});

test('children: 403 is denied, not a crash', async () => {
  const { c } = client([['runQuery', async () => json(403, [{ error: {} }])]]);
  await assert.rejects(c.listChildren('ID', 'u'), (e) => e.kind === 'denied');
});

test('profile pin: number, string, missing doc, missing field', async () => {
  const id = fakeJwt('uid1');
  for (const [res, want] of [[json(200, { fields: { pin: { integerValue: '4321' } } }), 4321], [json(404, {}), null], [json(200, { fields: {} }), null]]) {
    const { c } = client([['/profile/', async () => res]]);
    assert.equal(await c.getProfilePin(id, 'uid1'), want);
  }
  assert.equal(fsValue({ mapValue: { fields: { a: { arrayValue: { values: [{ stringValue: 'x' }] } } } } }).a[0], 'x');
});

test('profile pin: uses uid from the id token (not a missing session uid) and does not treat HTTP 200 errors as no PIN', async () => {
  const id = fakeJwt('8Xo3VgWrCMaOhGgUck1sBWe1tIp1');
  const { c, calls } = client([['/profile/', async (url) => {
    assert.match(url, /\/profile\/8Xo3VgWrCMaOhGgUck1sBWe1tIp1\?/);
    assert.ok(!url.includes('undefined'));
    return json(200, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Missing or insufficient permissions.' } });
  }]]);
  await assert.rejects(c.getProfilePin(id, undefined), (e) => e instanceof AuthError && e.kind === 'denied');
  assert.equal(calls.length, 1);

  const { c: c404, calls: calls404 } = client([['/profile/', async (url) => {
    assert.match(url, /\/profile\/8Xo3VgWrCMaOhGgUck1sBWe1tIp1\?/);
    return json(404, {});
  }]]);
  assert.equal(await c404.getProfilePin(id, ''), null);
  assert.equal(calls404.length, 1);
});

test('lookupAccount returns the email and mintExplorerToken posts jwt+deviceId (token is not logged)', async () => {
  const id = fakeJwt('uid1');
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const { c, calls } = client([
      ['accounts:lookup', async () => json(200, { users: [{ localId: 'uid1', email: 'parent@example.com', displayName: 'Pat' }] })],
      ['explorerAuth', async (_u, init) => {
        const b = JSON.parse(init.body);
        assert.equal(b.jwt, id);
        assert.equal(b.deviceId, '22web-abc');
        return json(200, { token: 'CUSTOM-TOKEN-SECRET', deviceDocId: 'exp_uid1_22web-abc' });
      }],
    ]);
    const acct = await c.lookupAccount(id);
    assert.deepEqual([acct.email, acct.uid], ['parent@example.com', 'uid1']);
    const tok = await c.mintExplorerToken(id, '22web-abc');
    assert.equal(tok, 'CUSTOM-TOKEN-SECRET');
    assert.equal(calls[1].url.includes('explorerAuth'), true);
    const dumped = logs.join('\n');
    assert.ok(!dumped.includes('CUSTOM-TOKEN-SECRET'));
    assert.ok(!dumped.includes(id));
  } finally {
    console.log = orig;
  }
});

test('parent pin: same rules as /mobile (1000-9999), constant-shape compare, 5 misses lock for a minute', () => {
  assert.ok(pin.isValidPin(4321) && pin.isValidPin('1000') && !pin.isValidPin('0123') && !pin.isValidPin('12345') && !pin.isValidPin(null));
  assert.ok(pin.pinMatches('4321', 4321));
  assert.ok(!pin.pinMatches('4322', 4321) && !pin.pinMatches('', 4321) && !pin.pinMatches('4321', null));
  const rec = pin.hashPin(4321);
  assert.ok(!JSON.stringify(rec).includes('4321'));
  assert.ok(pin.matchesHash('4321', rec) && !pin.matchesHash('1234', rec) && !pin.matchesHash('4321', null));
  let st = { misses: 0, lockedUntil: 0 };
  for (let i = 0; i < 4; i++) st = pin.afterAttempt(st, false, 1000);
  assert.equal(st.lockedUntil, 0);
  st = pin.afterAttempt(st, false, 1000);
  assert.equal(st.lockedUntil, 1000 + pin.LOCK_MS);
  assert.deepEqual(pin.afterAttempt(st, true, 5), { misses: 0, lockedUntil: 0 });
});

test('session store: encrypted round trip, no plaintext token on disk, clear removes it', () => {
  const file = path.join(tmp(), 's.bin');
  const fake = { isEncryptionAvailable: () => true, encryptString: (t) => Buffer.from(t).reverse(), decryptString: (b) => Buffer.from(b).reverse().toString() };
  const store = new SessionStore(file, fake);
  store.save({ uid: 'u1', refreshToken: 'SECRET-RT', studentId: 's1', studentName: 'Ava', pin: null, lock: { misses: 0, lockedUntil: 0 } });
  assert.ok(!fs.readFileSync(file).toString('latin1').includes('SECRET-RT'));
  const s = store.load();
  assert.deepEqual([s.uid, s.refreshToken, s.studentId], ['u1', 'SECRET-RT', 's1']);
  assert.equal(s.childId, undefined);
  store.clear();
  assert.equal(store.load(), null);
});

function mkHistory(now) {
  const hist = new HistoryStore({ log: new SecureLog({ dir: path.join(tmp(), 'h'), key: KEY, now: () => now.t }) });
  const main = new SecureLog({ dir: path.join(tmp(), 'm'), key: KEY, now: () => now.t });
  return { hist, main };
}

test('history: full URLs (query + hash kept, credentials dropped), in-page navs, titles attach, per-student', () => {
  const now = { t: new Date(2026, 10, 20, 10, 0, 0).getTime() };
  const { hist } = mkHistory(now);
  const ref = hist.recordNav({ studentId: 's1', url: 'https://u:p@www.khanacademy.org/math?q=fractions#top', kind: 'navigate', tab: 1 });
  hist.recordTitle({ studentId: 's1', ref, title: 'Fractions | Khan' });
  now.t += 5000;
  hist.recordNav({ studentId: 's1', url: 'https://app.example/#/lesson/2', title: 'Lesson 2', kind: 'in-page', tab: 1 });
  hist.recordNav({ studentId: 's2', url: 'https://other.example/', kind: 'navigate', tab: 1 });
  assert.equal(hist.recordNav({ studentId: 's1', url: 'ed22://pages/blocked.html', kind: 'navigate' }), null);
  assert.equal(hist.recordNav({ studentId: '', url: 'https://x.example/' }), null);
  const rows = hist.query({ studentId: 's1' });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].url, 'https://app.example/#/lesson/2');
  assert.equal(rows[1].url, 'https://www.khanacademy.org/math?q=fractions#top');
  assert.equal(rows[1].title, 'Fractions | Khan');
  assert.equal(rows[0].kind, 'in-page');
  assert.equal(hist.query({ studentId: 's1', text: 'khan' }).length, 1);
  assert.equal(hist.query({ studentId: 's2' }).length, 1);
});

test('history on disk is encrypted', () => {
  const dir = path.join(tmp(), 'h');
  const hist = new HistoryStore({ log: new SecureLog({ dir, key: KEY }) });
  hist.recordNav({ studentId: 's1', url: 'https://very-private.example/page?x=1' });
  const raw = fs.readdirSync(dir).filter((f) => f.startsWith('seg-')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
  assert.ok(!raw.includes('very-private'));
});

test('stats: time per site per day from the main log + visit counts from history, per student', () => {
  const now = { t: new Date(2026, 10, 20, 10, 0, 0).getTime() };
  const { hist, main } = mkHistory(now);
  const cat = new Categorizer({});
  main.append('time', { host: 'khanacademy.org', category: 'education', seconds: 120, studentId: 's1' });
  main.append('time', { host: 'khanacademy.org', category: 'education', seconds: 60, studentId: 's1' });
  main.append('time', { host: 'roblox.com', category: 'games', seconds: 500, studentId: 's2' });
  main.append('time', { host: 'old.example', category: 'other', seconds: 99 }); // pre-1.1 entry, no student
  hist.recordNav({ studentId: 's1', url: 'https://www.khanacademy.org/a', kind: 'navigate' });
  hist.recordNav({ studentId: 's1', url: 'https://www.khanacademy.org/b', kind: 'in-page' });
  hist.recordNav({ studentId: 's1', url: 'https://bad.example/', kind: 'blocked' });
  now.t += 86400000;
  main.append('time', { host: 'typing.com', category: 'education', seconds: 30, studentId: 's1' });
  hist.recordNav({ studentId: 's1', url: 'https://www.typing.com/', kind: 'navigate' });
  const st = hist.stats({ studentId: 's1', mainLog: main, categorizer: cat, days: 7, now: now.t });
  assert.equal(st.perDay.length, 2);
  assert.equal(st.perDay[0].date, localDate(now.t)); // newest first
  assert.equal(st.perDay[1].seconds, 180);
  assert.equal(st.perDay[1].pageViews, 2);
  assert.equal(st.perDay[1].blocked, 1);
  assert.equal(st.totals.seconds, 210);
  assert.equal(st.totals.pageViews, 3);
  const khan = st.totals.sites.find((x) => x.host === 'khanacademy.org' || x.host === 'www.khanacademy.org');
  assert.ok(khan);
  assert.equal(st.totals.sites.find((x) => x.host === 'roblox.com'), undefined);
});

test('tracker stamps studentId on time entries (getExtra)', () => {
  const entries = [];
  const t = { t: 0 };
  const tr = new Tracker({
    log: { append: (type, data) => entries.push({ type, data }) },
    categorizer: new Categorizer({}),
    getActive: () => ({ host: 'a.example', focused: true, audible: false }),
    getIdleSeconds: () => 0,
    getExtra: () => ({ studentId: 's1' }),
    now: () => t.t,
  });
  t.t = 5000; tr.tick(); tr.flush();
  assert.equal(entries[0].data.studentId, 's1');
});

test('config: home is always https://us.ed22.org/browser and ed22.org is always allowed', () => {
  const dir = tmp();
  const f = path.join(dir, 'c.json');
  fs.writeFileSync(f, JSON.stringify({ homepage: 'https://evil.example', alwaysAllowHosts: ['x.example'], allowlistOnly: true }));
  process.env.ED22_CONFIG = f;
  try {
    const { config } = loadConfig();
    assert.equal(config.homepage, 'https://us.ed22.org/browser');
    assert.equal(HOME_URL, 'https://us.ed22.org/browser');
    assert.ok(config.alwaysAllowHosts.includes('ed22.org') && config.alwaysAllowHosts.includes('x.example'));
  } finally {
    delete process.env.ED22_CONFIG;
  }
});


test('field paths quote uids that start with a digit (Firestore REST requirement)', () => {
  assert.equal(fieldPath(['team', 'uid1', 'roles']), 'team.uid1.roles');
  assert.equal(fieldPath(['team', '8Xo3VgWrCMaOhGgUck1sBWe1tIp1', 'roles']), 'team.`8Xo3VgWrCMaOhGgUck1sBWe1tIp1`.roles');
  assert.equal(fieldPath(['team', 'RArKRJlt38dmfaaVnSJwShNbwSF3', 'roles']), 'team.RArKRJlt38dmfaaVnSJwShNbwSF3.roles');
});

test('listChildren: a uid that starts with a digit is quoted; HTTP 200 error objects are not treated as no children', async () => {
  const { c, calls } = client([['runQuery', async (_u, init) => {
    const path = JSON.parse(init.body).structuredQuery.where.fieldFilter.field.fieldPath;
    assert.equal(path, 'team.`8Xo3VgWrCMaOhGgUck1sBWe1tIp1`.roles');
    return json(200, [{ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Missing or insufficient permissions.' } }]);
  }]]);
  await assert.rejects(c.listChildren('ID', '8Xo3VgWrCMaOhGgUck1sBWe1tIp1'), (e) => e.kind === 'denied' && /not allowed/.test(e.message));
  assert.equal(calls.length, 1);
});

test('uidFromIdToken reads user_id without needing to verify the token', () => {
  const payload = Buffer.from(JSON.stringify({ user_id: 'abc123', sub: 'abc123' })).toString('base64url');
  assert.equal(uidFromIdToken(`eyJhbGciOiJub25lIn0.${payload}.sig`), 'abc123');
  assert.equal(uidFromIdToken('not-a-token'), null);
});

test('history sync writes activity v1 docs under students/{studentId}/team/portfolio/activity, queues while offline, keeps local data', async () => {
  const dir = tmp();
  const KEY = crypto.randomBytes(32);
  const now = { t: new Date(2026, 10, 28, 15, 0, 0).getTime() };
  const hist = new HistoryStore({ log: new SecureLog({ dir: path.join(dir, 'h'), key: KEY, now: () => now.t }) });
  const main = new SecureLog({ dir: path.join(dir, 'm'), key: KEY, now: () => now.t });
  hist.recordNav({ studentId: 's1', url: 'https://www.khanacademy.org/math?q=1', title: 'Math', kind: 'navigate' });
  main.append('time', { host: 'www.khanacademy.org', category: 'education', seconds: 180, studentId: 's1' });
  const writes = [];
  const ups = async (_tok, pth, data) => {
    writes.push({ pth, data });
    return { ok: true, status: 200 };
  };
  const sync = new HistorySync({
    history: hist,
    mainLog: main,
    categorizer: new Categorizer({}),
    getToken: async () => 'TOK',
    getUid: () => 'parentUid',
    upsert: ups,
    deviceId: '22web-test',
    queueFile: path.join(dir, 'q.json'),
    now: () => now.t,
  });
  const built = sync.buildDay('s1', '2026-11-28');
  assert.equal(built.path, 'students/s1/team/portfolio/activity/22web:browse:2026-11-28');
  assert.equal(activityPath('s1', '2026-11-28'), built.path);
  assert.equal(docIdFor('2026-11-28'), '22web:browse:2026-11-28');
  assert.equal(built.doc.kind, 'progress');
  assert.equal(built.doc.source.addon, '22web');
  assert.equal(built.doc.studentId, 's1');
  assert.equal(built.doc.metrics.pages, 1);
  assert.equal(built.doc.metrics.minutes, 3);
  assert.equal(built.doc.web.visits[0].url, 'https://www.khanacademy.org/math?q=1');
  assert.ok(!JSON.stringify(built.doc.web.sites).includes('"seconds"'), 'must not use seconds in maps (Fire.clean trap)');
  assert.equal(built.doc.web.sites[0].minutes, 3);
  sync.enqueue('s1');
  const r = await sync.flush();
  assert.equal(r.uploaded, 1);
  assert.equal(writes[0].pth, built.path);
  assert.equal(writes[0].data.title, 'Browsing in 22Web');
  // local history is still readable
  assert.equal(hist.query({ studentId: 's1' }).length, 1);
  // unchanged day is not uploaded again
  const r2 = await sync.flush();
  assert.equal(r2.uploaded, 0);
});

test('history sync queues when offline and records a rules denial instead of writing elsewhere', async () => {
  const dir = tmp();
  const KEY = crypto.randomBytes(32);
  const now = { t: new Date(2026, 10, 28, 15, 0, 0).getTime() };
  const hist = new HistoryStore({ log: new SecureLog({ dir: path.join(dir, 'h'), key: KEY, now: () => now.t }) });
  const main = new SecureLog({ dir: path.join(dir, 'm'), key: KEY, now: () => now.t });
  hist.recordNav({ studentId: 's1', url: 'https://example.com/', title: 'Ex', kind: 'navigate' });
  let mode = 'offline';
  const writes = [];
  const sync = new HistorySync({
    history: hist,
    mainLog: main,
    categorizer: new Categorizer({}),
    getToken: async () => { if (mode === 'offline') throw new Error('network'); return 'TOK'; },
    getUid: () => 'parentUid',
    upsert: async (_t, pth, data) => {
      writes.push(pth);
      if (mode === 'denied') return { ok: false, status: 403, denied: true, reason: 'PERMISSION_DENIED' };
      return { ok: true, status: 200 };
    },
    deviceId: 'd1',
    queueFile: path.join(dir, 'q.json'),
    now: () => now.t,
  });
  sync.enqueue('s1');
  const off = await sync.flush();
  assert.equal(off.offline, true);
  assert.ok(off.queued >= 1);
  assert.equal(writes.length, 0);
  mode = 'denied';
  const den = await sync.flush();
  assert.equal(den.denied, 1);
  assert.equal(writes.length, 1);
  assert.match(writes[0], /^students\/s1\/team\/portfolio\/activity\//);
  const again = await sync.flush();
  assert.equal(again.denied, 0); // not retried on a different path
  assert.equal(writes.length, 1);
});

test('fsEncode uses integer/timestamp types for activity metrics', () => {
  const v = fsEncode({ minutes: 3, at: new Date('2026-11-28T22:00:00Z') });
  assert.equal(v.mapValue.fields.minutes.integerValue, '3');
  assert.ok(v.mapValue.fields.at.timestampValue);
  assert.equal(minutesFrom(180), 3);
  assert.equal(minutesFrom(20), 1);
  assert.equal(minutesFrom(0), 0);
});
