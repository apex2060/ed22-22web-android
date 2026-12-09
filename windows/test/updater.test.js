'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Updater, parseVersion, compareVersions, parseOffer, URL_PREFIX } = require('../src/main/updater');

const BYTES = Buffer.from('pretend installer');
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');
const urlFor = (v) => `${URL_PREFIX}windows-${v}/22Web-Setup-${v}.exe`;
const s = (stringValue) => ({ stringValue });
const docFor = (v, extra = {}) => ({
  fields: {
    apps: { arrayValue: { values: [] } },
    windows: { mapValue: { fields: { web22: { mapValue: { fields: { versionName: s(v), url: s(urlFor(v)), sha256: s(SHA), portableUrl: s('x'), ...extra } } } } } },
  },
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), '22web-upd-'));

function make({ current = '1.3.2', doc = docFor('1.4.0'), body = BYTES, canInstall = true, spawnImpl } = {}) {
  const dir = path.join(tmp(), 'ed22-update');
  const logs = [];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('firestore.googleapis.com')) return new Response(JSON.stringify(doc), { status: doc ? 200 : 404 });
    return new Response(body, { status: 200 });
  };
  const u = new Updater({ dir, currentVersion: current, projectId: 'p', canInstall, fetchImpl, spawnImpl: spawnImpl || (() => { throw new Error('no spawn'); }), log: (t, d) => logs.push([t, d]) });
  return { u, dir, logs, calls };
}

test('versions compare numerically and only plain x.y.z counts', () => {
  assert.deepEqual(parseVersion('1.3.2'), [1, 3, 2]);
  assert.equal(parseVersion('1.3'), null);
  assert.equal(parseVersion('1.3.2-beta'), null);
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.ok(compareVersions('1.3.1', '1.3.2') < 0);
  assert.equal(compareVersions('1.3.2', '1.3.2'), 0);
  assert.ok(Number.isNaN(compareVersions('x', '1.0.0')));
});

test('offer must be a github release setup file of this repo with a matching version and a sha256', () => {
  assert.deepEqual(parseOffer(docFor('1.4.0')), { version: '1.4.0', url: urlFor('1.4.0'), sha256: SHA, portableUrl: 'x' });
  assert.equal(parseOffer(null), null);
  assert.equal(parseOffer({ fields: { apps: { arrayValue: {} } } }), null);
  assert.equal(parseOffer(docFor('1.4.0', { url: s('https://evil.example/22Web-Setup-1.4.0.exe') })), null);
  assert.equal(parseOffer(docFor('1.4.0', { url: s(urlFor('1.4.1')) })), null, 'file version differs from versionName');
  assert.equal(parseOffer(docFor('1.4.0', { url: s(urlFor('1.4.0') + '?x=1') })), null);
  assert.equal(parseOffer(docFor('1.4.0', { sha256: s('abc') })), null);
  assert.equal(parseOffer(docFor('1.4')), null);
});

test('newer version is downloaded, checked and staged; the same check twice downloads once', async () => {
  const { u, dir, logs, calls } = make();
  assert.equal(await u.check(), 'staged');
  assert.ok(fs.existsSync(path.join(dir, '22Web-Setup-1.4.0.exe')));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['22Web-Setup-1.4.0.exe', 'staged.json']);
  assert.equal(await u.check(), 'staged');
  assert.equal(calls.filter((c) => c === urlFor('1.4.0')).length, 1);
  assert.deepEqual(logs.map((l) => l[0]), ['update_available', 'update_downloaded']);
  assert.equal(JSON.stringify(logs).includes('http'), false, 'no urls in the log');
});

test('a wrong checksum is thrown away and nothing is staged', async () => {
  const { u, dir, logs } = make({ body: Buffer.from('tampered') });
  assert.equal(await u.check(), 'none');
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
  assert.equal(logs.at(-1)[0], 'update_failed');
  assert.match(logs.at(-1)[1].reason, /checksum/);
});

test('same or older version is never offered (no downgrade) and leftovers are removed', async () => {
  for (const current of ['1.4.0', '1.5.0']) {
    const { u, dir } = make({ current });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '22Web-Setup-1.4.0.exe'), BYTES);
    fs.writeFileSync(path.join(dir, 'staged.json'), JSON.stringify({ version: '1.4.0', sha256: SHA, file: '22Web-Setup-1.4.0.exe', tried: 0 }));
    assert.equal(await u.check(), 'none');
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(await u.installStaged(), false);
  }
});

test('portable copy only logs; it never downloads or installs', async () => {
  const { u, logs, calls } = make({ canInstall: false });
  assert.equal(await u.check(), 'notified');
  assert.equal(calls.length, 1);
  assert.deepEqual(logs, [['update_available', { from: '1.3.2', to: '1.4.0', mode: 'portable' }]]);
  assert.equal(await u.installStaged(), false);
});

test('a missing doc, a network error or no windows field changes nothing', async () => {
  assert.equal(await make({ doc: { fields: {} } }).u.check(), 'none');
  const m = make();
  m.u.fetchImpl = async () => { throw new Error('offline'); };
  assert.equal(await m.u.check(), 'none');
  assert.equal(m.logs.at(-1)[0], 'update_failed');
});

function fakeSpawn(plan) {
  const runs = [];
  const fn = (cmd, args) => {
    runs.push([cmd, args]);
    const p = new EventEmitter();
    p.unref = () => {};
    const step = plan.shift();
    setImmediate(() => step(p));
    return p;
  };
  fn.runs = runs;
  return fn;
}

test('install runs setup silently and reopens 22Web; cooldown stops a second try', async () => {
  const spawnImpl = fakeSpawn([() => {}]);
  const { u, dir } = make({ spawnImpl });
  await u.check();
  assert.equal(await u.installStaged(), true);
  assert.deepEqual(spawnImpl.runs[0], [path.join(dir, '22Web-Setup-1.4.0.exe'), ['/S', '--updated', '--force-run']]);
  assert.equal(await u.installStaged(), false, 'once per run');
  // a new run (e.g. after a declined prompt) within 24 hours does not ask again, after 24 hours it does
  const again = new Updater({ ...u, dir, currentVersion: '1.3.2', projectId: 'p', canInstall: true, fetchImpl: u.fetchImpl, spawnImpl, log: () => {} });
  assert.equal(await again.installStaged(), false);
  const later = new Updater({ dir, currentVersion: '1.3.2', projectId: 'p', canInstall: true, fetchImpl: u.fetchImpl, spawnImpl: fakeSpawn([() => {}]), log: () => {}, now: () => Date.now() + 25 * 3600 * 1000 });
  assert.equal(await later.installStaged(), true);
});

test('when setup needs administrator rights, PowerShell asks Windows for approval; declining keeps the app running', async () => {
  const spawnImpl = fakeSpawn([(p) => p.emit('error', new Error('spawn UNKNOWN')), (p) => p.emit('exit', 1)]);
  const { u, logs } = make({ spawnImpl });
  await u.check();
  assert.equal(await u.installStaged(), false);
  assert.equal(spawnImpl.runs[1][0], 'powershell.exe');
  assert.match(spawnImpl.runs[1][1].at(-1), /-Verb RunAs/);
  assert.match(spawnImpl.runs[1][1].at(-1), /'\/S','--updated','--force-run'/);
  assert.equal(logs.at(-1)[0], 'update_failed');

  const ok = fakeSpawn([(p) => p.emit('error', new Error('spawn UNKNOWN')), (p) => p.emit('exit', 0)]);
  const m = make({ spawnImpl: ok });
  await m.u.check();
  assert.equal(await m.u.installStaged(), true);
});

test('a staged file that no longer matches its checksum is deleted, not run', async () => {
  const spawnImpl = fakeSpawn([]);
  const { u, dir } = make({ spawnImpl });
  await u.check();
  fs.appendFileSync(path.join(dir, '22Web-Setup-1.4.0.exe'), 'x');
  assert.equal(await u.installStaged(), false);
  assert.equal(spawnImpl.runs.length, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});
