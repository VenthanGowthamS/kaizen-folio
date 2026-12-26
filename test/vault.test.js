'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../public/vault.js');

const memoryStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };

// A pretend Google Drive: folders and files in memory, answering the few calls the client makes.
function fakeDrive({ failFirstUpload404 = false } = {}) {
  const files = []; // {id,name,parents,mime,body}
  const calls = [];
  let n = 0;
  let missingOnce = failFirstUpload404;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  async function fetchImpl(url, opts = {}) {
    const u = new URL(url);
    const method = opts.method || 'GET';
    calls.push(`${method} ${u.pathname}${u.searchParams.get('uploadType') ? `?${u.searchParams.get('uploadType')}` : ''}`);
    assert.match(opts.headers.Authorization, /^Bearer tok/, 'every call is signed in');
    if (u.pathname === '/drive/v3/files' && method === 'GET') {
      const qs = u.searchParams.get('q');
      const nm = /name='((?:[^'\\]|\\.)*)'/.exec(qs);
      const name = nm ? nm[1].replace(/\\'/g, "'") : null;
      const parent = /'([^']+)' in parents/.exec(qs);
      const folder = qs.includes('vnd.google-apps.folder');
      return json({ files: files.filter((f) => (name === null || f.name === name) && (!parent || (f.parents || []).includes(parent[1])) && (folder ? f.mime === 'folder' : f.mime !== 'folder')).map(({ id, name: nm, body }) => ({ id, name: nm, size: String(body ? body.length : 0) })) });
    }
    if (u.pathname === '/drive/v3/files' && method === 'POST') {
      const b = JSON.parse(opts.body);
      const f = { id: `f${++n}`, name: b.name, mime: 'folder', parents: [] };
      files.push(f);
      return json({ id: f.id });
    }
    if (u.pathname.startsWith('/upload/drive/v3/files')) {
      if (missingOnce) { missingOnce = false; return new Response('{}', { status: 404 }); }
      const raw = Buffer.from(await new Response(opts.body).arrayBuffer()).toString('latin1');
      const meta = JSON.parse(/\r\n\r\n(\{.*?\})\r\n--/s.exec(raw)[1]);
      const body = raw.split(/\r\n\r\n/).slice(2).join('\r\n\r\n').replace(/\r\n--[^\r]+--$/, '');
      if (method === 'POST') { const f = { id: `f${++n}`, name: meta.name, parents: meta.parents, mime: 'file', body }; files.push(f); return json({ id: f.id }); }
      const id = u.pathname.split('/').pop();
      files.find((f) => f.id === id).body = body;
      return json({ id });
    }
    if (u.pathname.startsWith('/drive/v3/files/') && method === 'GET' && u.searchParams.get('alt') === 'media') {
      const f = files.find((x) => x.id === u.pathname.split('/').pop());
      return f ? new Response(Buffer.from(f.body, 'latin1')) : new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 500 });
  }
  return { files, calls, fetchImpl };
}
const drive = (fake) => V.makeDrive({ fetchImpl: fake.fetchImpl, getToken: async () => 'tok' });

test('storages are listed, switched, renamed and forgotten, and survive a damaged save', () => {
  const st = memoryStorage();
  const s = V.makeStore(st);
  assert.equal(s.active(), null);
  const a = s.add({ kind: 'gdrive', label: ' Family Drive ', folderId: 'x' });
  const b = s.add({ kind: 'gdrive', label: 'Work Drive' });
  assert.equal(s.list().length, 2);
  assert.equal(s.active().id, a.id, 'the first one is the default');
  assert.equal(a.label, 'Family Drive');
  s.setActive(b.id);
  assert.equal(V.makeStore(st).active().id, b.id, 'default is remembered');
  s.setActive('nope');
  assert.equal(s.active().id, b.id, 'unknown ids are ignored');
  s.rename(a.id, 'Home');
  assert.equal(s.list()[0].label, 'Home');
  s.remove(b.id);
  assert.equal(s.active().id, a.id, 'default moves on when removed');
  st.setItem(V.KEY, '{broken');
  assert.deepEqual(V.makeStore(st).list(), []);
  assert.ok(!JSON.stringify([...[st.getItem(V.KEY)]]).includes('access_token'), 'no token is ever stored');
});

test('the Drive client reuses an existing folder, creates a missing one, and quotes odd names safely', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const f1 = await d.ensureFolder();
  const f2 = await d.ensureFolder();
  assert.equal(f1, f2);
  assert.equal(fake.files.filter((f) => f.mime === 'folder').length, 1);
  const id = await d.upsert(f1, "Mira's file.json", new Blob(['{}'], { type: 'application/json' }));
  assert.ok(id.id);
  await d.upsert(f1, "Mira's file.json", new Blob(['again']));
  const listed = await d.list(f1);
  assert.deepEqual(listed.map((f) => f.name), ["Mira's file.json"], 'the apostrophe survives the query and the file is replaced, not duplicated');
});

test('upsert creates a file once and then replaces it in place', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const folder = await d.ensureFolder();
  await d.upsert(folder, 'a.json', new Blob(['one']));
  await d.upsert(folder, 'a.json', new Blob(['two']));
  const mine = fake.files.filter((f) => f.name === 'a.json');
  assert.equal(mine.length, 1, 'one rolling copy, no pile-up');
  assert.equal(mine[0].body, 'two');
  assert.ok(fake.calls.some((c) => c.startsWith('PATCH')), 'second save updates the same file');
});

test('Drive errors become clear messages with a code', async () => {
  for (const [status, code] of [[401, 'auth'], [403, 'forbidden'], [404, 'missing'], [500, 'drive']]) {
    const d = V.makeDrive({ fetchImpl: async () => new Response('{}', { status }), getToken: async () => 't' });
    await assert.rejects(d.ensureFolder(), (e) => e instanceof V.VaultError && e.code === code);
  }
});

test('saving puts the small portfolio in the folder; the full ZIP only when asked', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const store = V.makeStore(memoryStorage());
  const item = store.add({ kind: 'gdrive', label: 'Home' });
  const app = async (url) => {
    if (url === '/api/export/light') return new Response(JSON.stringify({ files: { 'kaizen-folio.json': '{"a":1}', 'portfolio.html': '<p>hi</p>', 'manifest.json': '{}' } }), { status: 200 });
    if (url === '/api/export') return new Response('zip-bytes', { status: 200 });
    return new Response('', { status: 404 });
  };
  const r1 = await V.saveToDrive({ drive: d, store, item, fetchImpl: app });
  assert.deepEqual(r1.saved, ['kaizen-folio.json', 'portfolio.html', 'manifest.json']);
  assert.equal(r1.summary, 'portfolio only');
  assert.equal(fake.files.find((f) => f.name === 'portfolio.html').body, '<p>hi</p>');
  assert.ok(store.list()[0].folderId, 'the folder is remembered');
  assert.ok(store.list()[0].lastSavedAt);
  const r2 = await V.saveToDrive({ drive: d, store, item: store.list()[0], fetchImpl: app, withMedia: true });
  assert.ok(r2.saved.includes('kaizen-folio-latest.zip'));
  assert.equal(fake.files.find((f) => f.name === 'kaizen-folio-latest.zip').body, 'zip-bytes');
  assert.equal(fake.files.filter((f) => f.name === 'portfolio.html').length, 1, 'replaced, not duplicated');
});

test('if the folder was deleted in Drive, a new one is made and the save is retried once', async () => {
  const fake = fakeDrive({ failFirstUpload404: true });
  const d = drive(fake);
  const store = V.makeStore(memoryStorage());
  const item = store.add({ kind: 'gdrive', label: 'Home', folderId: 'gone' });
  const app = async () => new Response(JSON.stringify({ files: { 'manifest.json': '{}' } }), { status: 200 });
  const r = await V.saveToDrive({ drive: d, store, item, fetchImpl: app });
  assert.deepEqual(r.saved, ['manifest.json']);
  assert.notEqual(store.list()[0].folderId, 'gone');
});

test('sign-in: refuses when no client id is set, keeps the token in memory, reuses it until it expires', async () => {
  await assert.rejects(V.makeAuth({ clientId: '' }).getToken(), (e) => e.code === 'config');
  let requests = 0;
  const google = () => ({ accounts: { oauth2: { initTokenClient: ({ callback }) => ({ requestAccessToken: () => { requests++; callback({ access_token: 'tok1', expires_in: 3600 }); } }) } } });
  const auth = V.makeAuth({ clientId: 'cid', loadScript: async () => {}, google });
  assert.equal(await auth.getToken(), 'tok1');
  assert.equal(await auth.getToken(), 'tok1');
  assert.equal(requests, 1, 'second call reuses the token');
  auth.forget();
  await auth.getToken();
  assert.equal(requests, 2);
  const denied = V.makeAuth({ clientId: 'cid', loadScript: async () => {}, google: () => ({ accounts: { oauth2: { initTokenClient: ({ callback }) => ({ requestAccessToken: () => callback({ error: 'access_denied' }) }) } } }) });
  await assert.rejects(denied.getToken(), /not allowed/);
});

// A pretend in-browser engine: a database, some photos, and the few control calls the backup uses.
function fakeEngine({ db = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.from('family-data')]), photos = {} } = {}) {
  const state = { db, photos: { ...photos }, resets: 0, snapshotPuts: 0 };
  const j = (o) => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });
  async function fetchImpl(url, opts = {}) {
    const u = new URL(url, 'http://x');
    const m = opts.method || 'GET';
    if (u.pathname === '/api/export/light') return j({ files: { 'kaizen-folio.json': '{}', 'portfolio.html': '<p>hi</p>', 'README.txt': 'r', 'manifest.json': '{}' } });
    if (u.pathname === '/__engine/snapshot' && m === 'GET') return new Response(state.db);
    if (u.pathname === '/__engine/snapshot' && m === 'PUT') { state.snapshotPuts += 1; state.db = Buffer.from(await new Response(opts.body).arrayBuffer()); return j({ ok: true }); }
    if (u.pathname === '/__engine/files') return j({ files: Object.entries(state.photos).map(([name, b]) => ({ name, size: b.length, type: 'image/png' })) });
    if (u.pathname === '/__engine/reset') { state.resets += 1; state.db = null; state.photos = {}; return j({ ok: true }); }
    const f = /^\/__engine\/file\/(.+)$/.exec(u.pathname);
    if (f) {
      const name = decodeURIComponent(f[1]);
      if (m === 'PUT') { state.photos[name] = Buffer.from(await new Response(opts.body).arrayBuffer()); return j({ ok: true }); }
      return state.photos[name] ? new Response(state.photos[name]) : new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  }
  return { state, fetchImpl };
}

test('private backup saves the database and photos, then only sends new photos next time', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const store = V.makeStore(memoryStorage());
  const item = store.add({ kind: 'gdrive', label: 'Home' });
  const eng = fakeEngine({ photos: { 'a.png': Buffer.from([1, 2, 3]), 'b.png': Buffer.from([4, 5]) } });
  const r1 = await V.backupPrivate({ drive: d, store, item: store.list()[0], fetchImpl: eng.fetchImpl });
  assert.equal(r1.sent, 2);
  const names = fake.files.filter((f) => f.mime === 'file').map((f) => f.name).sort();
  assert.deepEqual(names, ['README.txt', 'kaizen-backup.json', 'kaizen-folio.json', 'kaizen-private.db', 'manifest.json', 'media-a.png', 'media-b.png', 'portfolio.html']);
  eng.state.photos['c.png'] = Buffer.from([9, 9, 9, 9]);
  const r2 = await V.backupPrivate({ drive: d, store, item: store.list()[0], fetchImpl: eng.fetchImpl });
  assert.equal(r2.sent, 1, 'a.png and b.png are unchanged and skipped');
  assert.equal(r2.total, 3);
  assert.equal(fake.files.filter((f) => f.name === 'kaizen-private.db').length, 1, 'one rolling copy, no pile-up');
  assert.match(store.list()[0].lastSummary, /everything/);
});

test('restore brings the database and photos back onto a new device', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const store = V.makeStore(memoryStorage());
  const item = store.add({ kind: 'gdrive', label: 'Home' });
  const src = fakeEngine({ photos: { 'a.png': Buffer.from([1, 2, 3, 255, 0]) } });
  const { folderId } = await V.backupPrivate({ drive: d, store, item, fetchImpl: src.fetchImpl });
  const fresh = fakeEngine({ db: Buffer.from('x'), photos: { 'old.png': Buffer.from([7]) } });
  const r = await V.restorePrivate({ drive: d, folderId, fetchImpl: fresh.fetchImpl });
  assert.equal(r.photos, 1);
  assert.equal(fresh.state.resets, 1);
  assert.deepEqual([...fresh.state.db], [...src.state.db]);
  assert.deepEqual(Object.keys(fresh.state.photos), ['a.png'], 'the old photos are replaced, not mixed in');
  assert.deepEqual([...fresh.state.photos['a.png']], [1, 2, 3, 255, 0], 'binary photos survive the round trip');
});

test('restore refuses a missing or damaged backup before touching anything', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const folderId = await d.ensureFolder();
  const eng = fakeEngine({ db: Buffer.from('keep-me') });
  await assert.rejects(V.restorePrivate({ drive: d, folderId, fetchImpl: eng.fetchImpl }), { code: 'nobackup' });
  await d.upsert(folderId, V.PRIVATE_DB, new Blob(['this is not a database at all'], { type: 'application/octet-stream' }));
  await assert.rejects(V.restorePrivate({ drive: d, folderId, fetchImpl: eng.fetchImpl }), { code: 'corrupt' });
  assert.equal(eng.state.resets, 0, 'nothing was wiped');
  assert.equal(eng.state.db.toString(), 'keep-me');
});

test('a fresh install, or another phone, cannot silently overwrite a saved portfolio', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const device = () => { const store = V.makeStore(memoryStorage()); store.add({ kind: 'gdrive', label: 'Home' }); return { store, get item() { return store.list()[0]; } }; };
  const phone = device();
  const old = fakeEngine({ db: Buffer.from('SQLite format 3\0ten years of photos') });
  const save = (dev, eng, extra) => V.backupPrivate({ drive: d, store: dev.store, item: dev.item, fetchImpl: eng.fetchImpl, ...extra });
  await save(phone, old);
  await save(phone, old); // the device that wrote it may keep saving

  const saved = () => fake.files.find((f) => f.name === V.PRIVATE_DB).id;
  const before = await (await d.download(saved())).text();
  const reinstalled = device();
  const empty = fakeEngine({ db: Buffer.from('SQLite format 3\0empty') });
  await assert.rejects(save(reinstalled, empty), { code: 'newer' });
  assert.equal(await (await d.download(saved())).text(), before, 'the good backup is untouched');

  // Restoring makes this device the current one; the first phone is then the one that has to catch up.
  const r = await V.restorePrivate({ drive: d, folderId: phone.item.folderId, fetchImpl: empty.fetchImpl });
  reinstalled.store.update(reinstalled.item.id, { stamp: r.stamp, folderId: phone.item.folderId });
  await save(reinstalled, empty);
  await assert.rejects(save(phone, old), { code: 'newer' });
  await save(phone, old, { replace: true }); // only when the person says so
});

test('restore leaves out photos that were deleted or now live in the family’s own storage', async () => {
  const fake = fakeDrive();
  const d = drive(fake);
  const store = V.makeStore(memoryStorage());
  store.add({ kind: 'gdrive', label: 'Home' });
  const src = fakeEngine({ photos: { 'keep.png': Buffer.from([1]), 'moved.png': Buffer.from([2]) } });
  const { folderId } = await V.backupPrivate({ drive: d, store, item: store.list()[0], fetchImpl: src.fetchImpl });
  const fresh = fakeEngine();
  await V.restorePrivate({ drive: d, folderId, fetchImpl: async (u, o) => (String(u).endsWith('/__engine/wanted') ? new Response(JSON.stringify({ files: ['keep.png'] })) : fresh.fetchImpl(u, o)) });
  assert.deepEqual(Object.keys(fresh.state.photos), ['keep.png']);
});
