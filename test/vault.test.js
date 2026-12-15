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
      return json({ files: files.filter((f) => (name === null || f.name === name) && (!parent || (f.parents || []).includes(parent[1])) && (folder ? f.mime === 'folder' : f.mime !== 'folder')).map(({ id, name: nm }) => ({ id, name: nm })) });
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
