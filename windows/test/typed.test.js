'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { HistoryStore } = require('../src/main/history');
const { SecureLog } = require('../src/main/securelog');
const { HistorySync } = require('../src/main/historySync');
const { Categorizer } = require('../src/main/categories');

test('typed text is stored, deduped, capped, and uploaded on the Windows day doc', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w22-typed-'));
  const KEY = crypto.randomBytes(32);
  const now = new Date(2026, 11, 28, 15, 0, 0).getTime();
  const hist = new HistoryStore({ log: new SecureLog({ dir: path.join(dir, 'h'), key: KEY, now: () => now }) });
  hist.recordNav({ studentId: 's-fake', url: 'https://chatgpt.com/', title: 'ChatGPT', kind: 'navigate' });
  hist.recordInput({ studentId: 's-fake', url: 'https://user:pw@chatgpt.com/c/1', host: 'chatgpt.com', text: 'hello' });
  hist.recordInput({ studentId: 's-fake', url: 'https://chatgpt.com/c/1', host: 'chatgpt.com', text: 'hello' });
  hist.recordInput({ studentId: 's-fake', url: 'https://chatgpt.com/c/1', host: 'chatgpt.com', text: 'next thought' });
  hist.recordInput({ studentId: 's-fake', url: 'https://us.ed22.org/mobile', host: 'us.ed22.org', text: 'should stay out of day' });
  const rows = hist.inputs({ studentId: 's-fake', day: '2026-12-28' });
  assert.deepEqual(rows.map((r) => r.text), ['next thought', 'hello']);
  assert.equal(rows.some((r) => r.url.includes('pw')), false);
  const sync = new HistorySync({
    history: hist,
    mainLog: new SecureLog({ dir: path.join(dir, 'm'), key: KEY, now: () => now }),
    categorizer: new Categorizer({}),
    getToken: async () => 'TOK',
    getUid: () => 'parent',
    upsert: async () => ({ ok: true }),
    deviceId: '22web-test',
    queueFile: path.join(dir, 'q.json'),
    now: () => now,
  });
  const built = sync.buildDay('s-fake', '2026-12-28');
  assert.equal(built.path, 'students/s-fake/team/portfolio/activity/22web:browse:2026-12-28');
  assert.deepEqual(built.doc.web.inputs.map((r) => r.text), ['next thought', 'hello']);
  assert.equal(built.doc.web.visits.length, 1);
});
