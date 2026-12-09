'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { SecureLog, localDate, DAY_MS } = require('../src/main/securelog');
const { Categorizer } = require('../src/main/categories');
const { Tracker } = require('../src/main/tracker');
const { Reporter } = require('../src/main/reporter');
const { blockReason, safeSearchRedirect, sanitizeUrlForLog } = require('../src/main/policy');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), '22web-'));
const KEY = crypto.randomBytes(32);

test('log entries are encrypted at rest and readable with the key', () => {
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY });
  log.append('visit', { url: 'https://secret-site.example/', host: 'secret-site.example' });
  const raw = fs.readdirSync(dir).filter((f) => f.startsWith('seg-')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
  assert.ok(!raw.includes('secret-site'), 'plaintext must not appear on disk');
  const entries = log.readSegment(localDate(Date.now()));
  assert.equal(entries.find((e) => e.type === 'visit').data.host, 'secret-site.example');
  assert.equal(new SecureLog({ dir, key: KEY }).integrity().chainOk, true);
});

test('editing an entry is detected', () => {
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY });
  for (let i = 0; i < 5; i++) log.append('visit', { i });
  const seg = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('seg-')));
  const lines = fs.readFileSync(seg, 'utf8').trim().split('\n');
  const e = JSON.parse(lines[2]);
  e.ct = Buffer.from('tampered').toString('base64');
  lines[2] = JSON.stringify(e);
  fs.writeFileSync(seg, lines.join('\n') + '\n');
  const again = new SecureLog({ dir, key: KEY });
  assert.equal(again.integrity().chainOk, false);
  assert.ok(again.tamperEvents.some((t) => t.reason === 'chain_break'));
});

test('deleting an entry from the middle is detected', () => {
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY });
  for (let i = 0; i < 5; i++) log.append('visit', { i });
  const seg = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('seg-')));
  const lines = fs.readFileSync(seg, 'utf8').trim().split('\n');
  lines.splice(3, 1);
  fs.writeFileSync(seg, lines.join('\n') + '\n');
  assert.equal(new SecureLog({ dir, key: KEY }).integrity().chainOk, false);
});

test('truncating the newest entries is detected', () => {
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY });
  for (let i = 0; i < 5; i++) log.append('visit', { i });
  const seg = path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith('seg-')));
  const lines = fs.readFileSync(seg, 'utf8').trim().split('\n');
  fs.writeFileSync(seg, lines.slice(0, -2).join('\n') + '\n');
  const again = new SecureLog({ dir, key: KEY });
  assert.ok(again.tamperEvents.some((t) => t.reason === 'truncated'));
});

test('deleting a whole day file or the anchor is detected', () => {
  let now = Date.now() - 3 * DAY_MS;
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY, now: () => now });
  for (let d = 0; d < 3; d++) {
    log.append('visit', { d });
    now += DAY_MS;
  }
  const segs = fs.readdirSync(dir).filter((f) => f.startsWith('seg-')).sort();
  fs.unlinkSync(path.join(dir, segs[1]));
  assert.equal(new SecureLog({ dir, key: KEY, now: () => now }).integrity().chainOk, false);

  const dir2 = tmp();
  const l2 = new SecureLog({ dir: dir2, key: KEY });
  l2.append('visit', {});
  fs.unlinkSync(path.join(dir2, 'anchor.json'));
  assert.ok(new SecureLog({ dir: dir2, key: KEY }).tamperEvents.some((t) => t.reason === 'anchor_missing'));
});

test('a wrong key cannot forge a valid chain', () => {
  const dir = tmp();
  new SecureLog({ dir, key: KEY }).append('visit', {});
  const other = new SecureLog({ dir, key: crypto.randomBytes(32) });
  assert.equal(other.integrity().chainOk, false);
});

test('rolling retention prunes old days without flagging tampering', () => {
  let now = Date.now() - 200 * DAY_MS;
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY, retentionDays: 183, now: () => now });
  for (let d = 0; d < 200; d += 10) {
    log.append('visit', { d });
    now += 10 * DAY_MS;
  }
  const reopened = new SecureLog({ dir, key: KEY, retentionDays: 183, now: () => now });
  const dates = reopened.listSegmentDates();
  const cutoff = localDate(now - 183 * DAY_MS);
  assert.ok(dates.every((d) => d >= cutoff), 'no segment older than retention remains');
  assert.equal(reopened.integrity().chainOk, true, 'pruning is not tampering');
  // A further restart must also verify cleanly.
  assert.equal(new SecureLog({ dir, key: KEY, retentionDays: 183, now: () => now }).integrity().chainOk, true);
});

test('a backwards clock does not break the chain', () => {
  let now = Date.now();
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY, now: () => now });
  log.append('visit', { a: 1 });
  now -= 2 * DAY_MS;
  log.append('visit', { a: 2 });
  assert.equal(new SecureLog({ dir, key: KEY, now: () => now }).integrity().chainOk, true);
});

test('categorizer uses the longest matching suffix and overrides', () => {
  const c = new Categorizer({ 'youtube.com': 'education' });
  assert.equal(c.categorize('www.google.com'), 'search');
  assert.equal(c.categorize('docs.google.com'), 'productivity');
  assert.equal(c.categorize('classroom.google.com'), 'education');
  assert.equal(c.categorize('www.youtube.com'), 'education');
  assert.equal(c.categorize('www.roblox.com'), 'games');
  assert.equal(c.categorize('cs.stanford.edu'), 'education');
  assert.equal(c.categorize('www.district.k12.az.us'), 'education');
  assert.equal(c.categorize('unknown.example'), 'other');
});

test('policy: blocking, SafeSearch and URL sanitising', () => {
  const cfg = { blockedHosts: ['bad.example'], alwaysAllowHosts: ['ed22.org'] };
  assert.equal(blockReason('https://sub.bad.example/x', cfg), 'blocked_host');
  assert.equal(blockReason('https://good.example/', cfg), null);
  assert.equal(blockReason('file:///etc/passwd', cfg), 'scheme_not_allowed');
  assert.equal(blockReason('https://x.example/', { allowlistOnly: true, allowedHosts: ['y.example'] }), 'not_on_allowlist');
  assert.equal(blockReason('https://us.ed22.org/', { allowlistOnly: true, allowedHosts: [], alwaysAllowHosts: ['ed22.org'] }), null);
  const ed = { allowlistOnly: true, allowedHosts: [], alwaysAllowHosts: ['ed22.org'] };
  assert.equal(blockReason('https://us.ed22.org/me', ed), 'parent_page');
  assert.equal(blockReason('https://us.ed22.org/me/', ed), 'parent_page');
  assert.equal(blockReason('https://us.ed22.org/me/settings', ed), 'parent_page');
  assert.equal(blockReason('https://US.ED22.ORG/ME?x=1', ed), 'parent_page');
  assert.equal(blockReason('https://www.ed22.org/me/foo', ed), 'parent_page');
  assert.equal(blockReason('https://ed22.org/me', ed), 'parent_page');
  assert.equal(blockReason('https://us.ed22.org/browser', ed), null);
  assert.equal(blockReason('https://us.ed22.org/mobile', ed), null);
  assert.equal(blockReason('https://us.ed22.org/memory', ed), null);
  assert.equal(blockReason('https://not-ed22.org/me', ed), 'not_on_allowlist');
  const cat = { blockedCategories: ['games'], _categorizer: new Categorizer() };
  assert.equal(blockReason('https://www.roblox.com/', cat), 'blocked_category:games');
  assert.match(safeSearchRedirect('https://www.google.com/search?q=cats'), /safe=active/);
  assert.equal(safeSearchRedirect('https://www.google.com/search?q=cats&safe=active'), null);
  assert.match(safeSearchRedirect('https://www.bing.com/search?q=cats'), /adlt=strict/);
  assert.equal(sanitizeUrlForLog('https://u:p@site.example/a/b?token=1#x', false), 'https://site.example/a/b');
  assert.equal(sanitizeUrlForLog('https://site.example/a?q=1', true), 'https://site.example/a?q=1');
});

test('tracker counts all open time (focused or not, idle or not), nothing without a child, caps sleep gaps', () => {
  let now = Date.now();
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY, now: () => now });
  let active = { host: 'www.khanacademy.org', focused: true, audible: false };
  let idle = 0;
  const tr = new Tracker({ log, categorizer: new Categorizer(), getActive: () => active, getIdleSeconds: () => idle, tickMs: 5000, flushMs: 60000, now: () => now });
  for (let i = 0; i < 12; i++) { now += 5000; tr.tick(); } // 60s focused
  idle = 300;
  for (let i = 0; i < 12; i++) { now += 5000; tr.tick(); } // idle: still counted
  active = { host: 'www.youtube.com', focused: false, audible: false };
  for (let i = 0; i < 6; i++) { now += 5000; tr.tick(); } // unfocused / minimized, not even audible: counted
  now += 3 * 3600 * 1000; tr.tick(); // sleep gap: capped at 15s
  active = null; // no child chosen (or no page): nothing is counted
  for (let i = 0; i < 12; i++) { now += 5000; tr.tick(); }
  tr.flush();
  const time = [];
  log.scan((e) => e.type === 'time' && time.push(e));
  const sum = (h) => time.filter((e) => e.data.host === h).reduce((a, e) => a + e.data.seconds, 0);
  assert.equal(sum('www.khanacademy.org'), 120);
  assert.equal(sum('www.youtube.com'), 45);
});

test('reporter sends each completed day once, with integrity data', async () => {
  let now = Date.now() - 2 * DAY_MS;
  const dir = tmp();
  const log = new SecureLog({ dir, key: KEY, now: () => now });
  const yesterdayish = localDate(now);
  log.append('visit', { url: 'https://www.khanacademy.org/math', host: 'www.khanacademy.org', category: 'education' });
  log.append('time', { host: 'www.khanacademy.org', category: 'education', seconds: 600 });
  log.append('time', { host: 'www.roblox.com', category: 'games', seconds: 120 });
  log.append('blocked', { url: 'https://bad.example/', host: 'bad.example', reason: 'blocked_host' });
  now += 2 * DAY_MS;

  const calls = [];
  let fail = true;
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return fail ? { ok: false, status: 503 } : { ok: true, status: 200 };
  };
  const config = { reportEndpoint: 'https://us.ed22.org/project/me/cloud/security', deviceToken: 'tok', schoolId: 'S1' };
  const rep = new Reporter({ log, config, fetchImpl, appInfo: { version: '1.0.0' }, now: () => now });

  await rep.runDue();
  assert.equal(calls.length, 1, 'failed send attempted once then stops');
  fail = false;
  await rep.runDue();
  await rep.runDue();
  const ok = calls.filter((c) => JSON.parse(c.opts.body).date === yesterdayish);
  assert.equal(ok.length, 2, 'one failed + one successful attempt, no duplicates after success');

  const body = JSON.parse(calls[calls.length - 1].opts.body);
  assert.equal(calls[0].url, config.reportEndpoint);
  assert.equal(body.schema, 'org.ed22.22web.daily-summary/1');
  assert.equal(body.stats.byCategory.education, 600);
  assert.equal(body.stats.byCategory.games, 120);
  assert.equal(body.stats.activeSeconds, 720);
  assert.equal(body.log.visits.length, 1);
  assert.equal(body.log.blocked.length, 1);
  assert.equal(body.integrity.chainOk, true);
  assert.match(body.integrity.segmentSha256, /^[0-9a-f]{64}$/);
  const sig = crypto.createHmac('sha256', 'tok').update(calls[calls.length - 1].opts.body).digest('hex');
  assert.equal(calls[calls.length - 1].opts.headers['X-Ed22-Signature'], 'sha256=' + sig);

  // A restarted reporter remembers what was sent (from the log itself).
  const rep2 = new Reporter({ log, config, fetchImpl, now: () => now });
  assert.ok(!rep2.dueDates().includes(yesterdayish));
});
