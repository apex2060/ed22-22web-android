'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { BookmarkStore, normalizeUrl, bookmarkId, bookmarkPath, bookmarkCollection, pickImage, PAGE_IMAGE_JS, MENU_MAX } = require('../src/main/bookmarks');
const { Ed22Client, fsEncode } = require('../src/main/ed22auth');
const { buildSiteContext } = require('../src/main/sitecontext');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), '22web-bm-'));
const RAW = 'HTTPS://User:pw@Example.com:443/a?b=1#h';
const NORM = 'https://example.com/a?b=1';
const ID = '6cb547ac73ee23b7a1582362e5f81431897f9046258084a8d4a071c5e54fb864';

test('bookmark url, id and path: one document per normalized page', () => {
  assert.equal(normalizeUrl(RAW), NORM);
  assert.equal(normalizeUrl('http://example.com:80'), 'http://example.com/');
  assert.equal(normalizeUrl('https://example.com:8443/x'), 'https://example.com:8443/x');
  assert.equal(normalizeUrl('http://example.com/a#b'), 'http://example.com/a');
  assert.equal(normalizeUrl('https://example.com/a/'), 'https://example.com/a/');
  assert.equal(normalizeUrl('https://münchen.de/a'), 'https://xn--mnchen-3ya.de/a');
  assert.equal(normalizeUrl('https://example.com.'), 'https://example.com/');
  assert.equal(normalizeUrl('http://user@localhost:8080/p'), 'http://localhost:8080/p');
  assert.equal(normalizeUrl('javascript:alert(1)'), '');
  assert.equal(normalizeUrl('ed22://pages/blocked.html'), '');
  assert.equal(bookmarkId(RAW), ID);
  assert.equal(bookmarkId(NORM), ID);
  assert.equal(ID, crypto.createHash('sha256').update(NORM).digest('hex'));
  const path = `students/kid/team/portfolio/bookmarks/${ID}`;
  assert.equal(bookmarkPath('kid', ID), path);
  assert.equal(bookmarkCollection('kid'), 'students/kid/team/portfolio/bookmarks');
  assert.equal(path.split('/').length, 6);
  assert.equal(bookmarkPath('a/b', ID), '');
  assert.equal(bookmarkPath('kid', 'nope'), '');
  assert.equal(bookmarkPath('kid kid', ID), '');
  assert.equal(path.startsWith('profile/'), false);
  assert.equal(bookmarkId('https://example.com/a?b=1'), bookmarkId('https://example.com/a?b=1#other'));
});

test('img is an http(s) URL: og:image, else the platform icon, else the page icon', () => {
  assert.equal(pickImage({ og: 'https://cdn.example/og.png', platform: 'https://x/p.png', icon: 'https://x/i.ico' }), 'https://cdn.example/og.png');
  assert.equal(pickImage({ og: 'data:image/png;base64,aaaa', platform: 'https://x/p.png', icon: 'https://x/i.ico' }), 'https://x/p.png');
  assert.equal(pickImage({ og: '', platform: 'javascript:alert(1)', icon: 'https://x/favicon.ico' }), 'https://x/favicon.ico');
  assert.equal(pickImage({ og: 'blob:https://x/1' }), '');
  assert.ok(PAGE_IMAGE_JS.includes('og:image') && PAGE_IMAGE_JS.includes('favicon.ico'));
});

function store(dir, hooks = {}) {
  const writes = [];
  const deletes = [];
  let online = hooks.online !== false;
  let deny = !!hooks.deny;
  const remote = [];
  const s = new BookmarkStore({
    file: path.join(dir, 'bookmarks.json'),
    now: hooks.now || (() => 1_700_000_000_000),
    getToken: async () => {
      if (!online) throw new Error('offline');
      return 'id-token';
    },
    getStudentId: () => 'kid',
    put: async (_t, docPath, doc) => {
      writes.push({ docPath, doc });
      if (deny) return { ok: false, status: 403, denied: true, reason: 'PERMISSION_DENIED' };
      return { ok: true, status: 200 };
    },
    del: async (_t, docPath) => {
      deletes.push(docPath);
      return { ok: true, status: 200 };
    },
    list: async (_t, sid) => {
      if (sid === 'kid') return { ok: true, docs: remote.slice() };
      const docs = writes
        .filter((w) => w.docPath.startsWith(`students/${sid}/team/portfolio/bookmarks/`) && !deletes.includes(w.docPath))
        .map((w) => ({
          id: w.docPath.split('/').pop(),
          url: w.doc.url,
          title: w.doc.title,
          img: w.doc.img,
          createdAt: w.doc.createdAt,
          studentId: sid,
        }));
      return { ok: true, docs };
    },
  });
  return { s, writes, deletes, remote, setOnline: (v) => { online = v; }, setDeny: (v) => { deny = v; } };
}

test('add and remove: fields, no duplicate, offline queue, then the same path', async () => {
  const dir = tmp();
  const { s, writes, deletes, setOnline } = store(dir, { online: false });
  assert.equal(s.toggle({ studentId: 'kid', url: RAW, title: 'A title', img: 'https://cdn.example/og.png' }), 'added');
  assert.equal(s.toggle({ studentId: 'kid', url: NORM, title: 'again', img: 'https://cdn.example/other.png' }), 'removed');
  // removed before it was ever uploaded: nothing to delete
  let off = await s.flush();
  assert.equal(off.offline, true);
  assert.equal(writes.length, 0);
  assert.equal(deletes.length, 0);

  assert.equal(s.add({ studentId: 'kid', url: RAW, title: 'A title', img: 'https://cdn.example/og.png' }).id, ID);
  assert.equal(s.add({ studentId: 'kid', url: NORM, title: 'again', img: 'https://other.example/x.png' }), null);
  assert.equal(s.publicList('kid').length, 1);
  assert.deepStrictEqual(s.publicList('kid')[0], { url: NORM, title: 'A title', img: 'https://cdn.example/og.png' });
  assert.equal(s.publicList('kid2').length, 0);
  assert.equal(s.publicList('').length, 0);
  assert.ok(!JSON.stringify(s.publicList('kid')).includes('studentId'));

  off = await s.flush();
  assert.equal(off.offline, true);
  assert.equal(off.queued, 1);
  assert.equal(writes.length, 0);
  assert.equal(s.publicList('kid').length, 1);

  setOnline(true);
  const on = await s.flush();
  assert.equal(on.uploaded, 1);
  assert.equal(writes[0].docPath, `students/kid/team/portfolio/bookmarks/${ID}`);
  const doc = writes[0].doc;
  assert.deepStrictEqual(Object.keys(doc).sort(), ['createdAt', 'img', 'studentId', 'title', 'url']);
  assert.equal(doc.url, NORM);
  assert.equal(doc.title, 'A title');
  assert.equal(doc.img, 'https://cdn.example/og.png');
  assert.equal(doc.studentId, 'kid');
  assert.ok(doc.createdAt instanceof Date);
  const wire = fsEncode(doc).mapValue.fields;
  assert.equal(wire.url.stringValue, NORM);
  assert.equal(wire.title.stringValue, 'A title');
  assert.equal(wire.img.stringValue, 'https://cdn.example/og.png');
  assert.equal(wire.studentId.stringValue, 'kid');
  assert.ok(wire.createdAt.timestampValue);
  assert.equal(wire.createdAt.integerValue, undefined);

  assert.equal(s.toggle({ studentId: 'kid', url: 'https://example.com/a?b=1#zzz', title: '', img: '' }), 'removed');
  assert.equal(s.publicList('kid').length, 0);
  const gone = await s.flush();
  assert.equal(gone.uploaded, 1);
  assert.deepStrictEqual(deletes, [`students/kid/team/portfolio/bookmarks/${ID}`]);
  assert.equal(s.publicList('kid').length, 0);

  // a later add of the same page reuses the id
  assert.equal(s.add({ studentId: 'kid', url: NORM, title: 'Back', img: '' }).id, ID);
});

test('siblings do not share a list or a queue', async () => {
  const dir = tmp();
  const { s, writes, deletes } = store(dir);
  assert.equal(s.toggle({ studentId: 'kid', url: RAW, title: 'A', img: 'https://cdn.example/og.png' }), 'added');
  assert.equal(s.toggle({ studentId: 'kid2', url: NORM, title: 'B', img: 'https://cdn.example/other.png' }), 'added');
  assert.equal(s.publicList('kid').length, 1);
  assert.equal(s.publicList('kid2').length, 1);
  assert.equal(s.publicList('kid')[0].title, 'A');
  assert.equal(s.publicList('kid2')[0].title, 'B');
  const on = await s.flush();
  assert.equal(on.uploaded, 2);
  const paths = writes.map((w) => w.docPath).sort();
  assert.deepStrictEqual(paths, [
    `students/kid/team/portfolio/bookmarks/${ID}`,
    `students/kid2/team/portfolio/bookmarks/${ID}`,
  ].sort());
  assert.equal(writes.find((w) => w.docPath.includes('/kid/')).doc.studentId, 'kid');
  assert.equal(writes.find((w) => w.docPath.includes('/kid2/')).doc.studentId, 'kid2');
  assert.equal(s.toggle({ studentId: 'kid', url: NORM, title: '', img: '' }), 'removed');
  await s.flush();
  assert.deepStrictEqual(deletes, [`students/kid/team/portfolio/bookmarks/${ID}`]);
  assert.equal(s.publicList('kid2').length, 1);
  assert.equal(s.publicList('kid').length, 0);
});

test('a rules denial is not retried; a data-url image is not stored; non-http is rejected', async () => {
  const dir = tmp();
  const { s, writes, setDeny } = store(dir);
  assert.equal(s.toggle({ studentId: 'kid', url: 'file:///tmp/a', title: 'x', img: '' }), 'rejected');
  assert.equal(s.add({ studentId: 'kid', url: NORM, title: 'A', img: 'data:image/png;base64,aaaa' }).img, '');
  setDeny(true);
  const den = await s.flush();
  assert.equal(den.denied, 1);
  assert.equal(writes.length, 1);
  const again = await s.flush();
  assert.equal(again.uploaded, 0);
  assert.equal(again.denied, 0);
  assert.equal(writes.length, 1);
  assert.equal(s.publicList('kid')[0].img, '');
  assert.equal(s.publicList('kid')[0].url, NORM);
});

test('list merges this child only and a reload keeps the local copy', async () => {
  const dir = tmp();
  const { s, remote } = store(dir);
  const other = 'https://www.khanacademy.org/math';
  remote.push({
    id: bookmarkId(other),
    url: other,
    title: 'Math',
    img: 'https://www.khanacademy.org/favicon.ico',
    createdAt: '2026-12-01T00:00:00.000Z',
    studentId: 'kid2',
  });
  await s.flush();
  assert.deepStrictEqual(s.publicList('kid'), [
    { url: other, title: 'Math', img: 'https://www.khanacademy.org/favicon.ico' },
  ]);
  assert.equal(s.publicList('kid2').length, 0);
  const s2 = new BookmarkStore({
    file: path.join(dir, 'bookmarks.json'),
    getToken: async () => 'id-token',
    getStudentId: () => 'kid',
    put: async () => ({ ok: true }),
    del: async () => ({ ok: true }),
    list: async () => ({ ok: true, docs: [] }),
  });
  assert.equal(s2.publicList('kid').length, 1);
  // a later list that no longer has it drops the remote row
  remote.length = 0;
  await s2.flush();
  assert.equal(s2.publicList('kid').length, 0);
});

test('the menu list stays short', () => {
  const dir = tmp();
  let t = 1000;
  const { s } = store(dir, { now: () => ++t });
  for (let i = 0; i < MENU_MAX + 5; i++) s.add({ studentId: 'kid', url: `https://example.com/p/${i}`, title: `T${i}`, img: '' });
  assert.equal(s.menuList('kid').length, MENU_MAX);
  assert.equal(s.publicList('kid').length, MENU_MAX + 5);
  assert.equal(s.menuList('kid')[0].url, `https://example.com/p/${MENU_MAX + 4}`);
});

test('window.ed22 bookmarks are {url, title, img} only', () => {
  const session = { uid: 'parent1', name: 'Ryan', studentId: 'kid', studentName: 'Matthew' };
  const c = buildSiteContext({
    session,
    version: '1.3.1',
    bookmarks: [
      { url: RAW, title: 'A', img: 'https://cdn.example/og.png', studentId: 'kid', createdAt: 5 },
      { url: 'https://example.com/b', title: 'B', img: 'data:image/png;base64,xx' },
      { url: 'javascript:alert(1)', title: 'no', img: 'https://x/a.png' },
      { url: NORM, title: 'dup', img: 'https://cdn.example/other.png' },
    ],
  });
  assert.deepStrictEqual(c.browser.bookmarks, [
    { url: NORM, title: 'A', img: 'https://cdn.example/og.png' },
    { url: 'https://example.com/b', title: 'B', img: '' },
  ]);
  assert.ok(Object.isFrozen(c.browser.bookmarks));
  const json = JSON.stringify(c.browser.bookmarks);
  assert.ok(!json.includes('studentId'));
  assert.ok(!json.includes('kid'));
  assert.ok(!json.includes('data:image'));
});

test('firestore list and delete use the child bookmark collection', async () => {
  const calls = [];
  const fields = fsEncode({
    url: NORM, title: 'A', img: 'https://cdn.example/og.png', createdAt: new Date('2026-12-09T13:00:00.000Z'), studentId: 'kid',
  }).mapValue.fields;
  const name = `projects/homeschool-express/databases/(default)/documents/students/kid/team/portfolio/bookmarks/${ID}`;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (init.method === 'DELETE') return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ documents: [{ name, fields }] }) };
  };
  const c = new Ed22Client({ fetchImpl, apiKey: 'KEY' });
  const listed = await c.listCollection('id-token', bookmarkCollection('kid'));
  assert.equal(listed.ok, true);
  assert.equal(listed.docs.length, 1);
  assert.equal(listed.docs[0].id, ID);
  assert.equal(listed.docs[0].url, NORM);
  assert.equal(listed.docs[0].title, 'A');
  assert.equal(listed.docs[0].img, 'https://cdn.example/og.png');
  assert.equal(listed.docs[0].studentId, 'kid');
  assert.equal(listed.docs[0].createdAt, '2026-12-09T13:00:00.000Z');
  assert.ok(calls[0].url.includes(`/students/kid/team/portfolio/bookmarks?`));
  assert.ok(calls[0].url.includes('pageSize=100'));
  assert.equal(calls[0].init.headers.Authorization, 'Bearer id-token');
  assert.ok(!calls[0].url.includes('id-token'));
  const del = await c.deleteDoc('id-token', bookmarkPath('kid', ID));
  assert.equal(del.ok, true);
  assert.equal(del.status, 404);
  assert.equal(calls[1].init.method, 'DELETE');
  assert.ok(calls[1].url.endsWith(`/students/kid/team/portfolio/bookmarks/${ID}`));
});

test('family bookmarks come from Library Links tagged bookmark, merged read-only with the child list', async () => {
  const { familyOf } = require('../src/main/bookmarks');
  const docs = [
    { createdBy: 'P', tags: ['Digital', 'Bookmark'], link: { href: 'https://fam.example/' }, title: 'Fam', createdOn: '2026-12-01T00:00:00Z' },
    { createdBy: 'P', tags: ['Digital'], link: { href: 'https://plain.example/' }, title: 'Plain' },
    { createdBy: 'P', tags: ['bookmark'], archived: true, link: { href: 'https://old.example/' }, title: 'Archived' },
    { createdBy: 'Q', tags: ['bookmark'], link: { href: 'https://other.example/' }, title: 'Other parent' },
  ];
  assert.deepEqual(familyOf(docs, 'P').map((f) => f.url), ['https://fam.example/']);
  const dir = tmp();
  const deleted = [];
  const s = new BookmarkStore({
    file: path.join(dir, 'bookmarks.json'),
    getToken: async () => 'id-token',
    getStudentId: () => 'kid',
    put: async () => ({ ok: true }),
    del: async (_t, p) => { deleted.push(p); return { ok: true }; },
    list: async () => ({ ok: true, docs: [
      { id: bookmarkId('https://kid.example/'), url: 'https://kid.example/', title: 'Kid' },
      { id: bookmarkId('https://copy.example/'), url: 'https://copy.example/', title: 'Old copy', family: true },
    ] }),
    familyLinks: async () => ({ uid: 'P', docs }),
  });
  await s.flush();
  assert.deepEqual(s.publicList('kid').map((b) => b.url).sort(), ['https://fam.example/', 'https://kid.example/']);
  assert.equal(s.has('kid', 'https://fam.example/'), true);
  assert.equal(s.remove('kid', 'https://fam.example/'), false);
  assert.equal(deleted.length, 0);
  assert.equal(s.has('kid', 'https://fam.example/'), true);
  assert.equal(s.remove('kid', 'https://kid.example/'), true);
  const again = new BookmarkStore({ file: path.join(dir, 'bookmarks.json'), getToken: async () => 'id-token', getStudentId: () => 'kid', put: async () => ({ ok: true }), del: async () => ({ ok: true }), list: async () => ({ ok: true, docs: [] }) });
  assert.deepEqual(again.publicList('kid').map((b) => b.url), ['https://fam.example/']);
});
