'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createStorage } = require('../storage');

// An in-memory stand-in for Supabase Storage's object API.
function fakeSupabase({ failWith } = {}) {
  const objects = new Map();
  const fetchImpl = async (url, opts = {}) => {
    if (failWith) return new Response('boom', { status: failWith });
    const key = decodeURIComponent(new URL(url).pathname.replace('/storage/v1/object/kaizen-folio/', ''));
    const method = opts.method || 'GET';
    if (method === 'POST') { objects.set(key, Buffer.from(opts.body)); return new Response('{}', { status: 200 }); }
    if (method === 'DELETE') { objects.delete(key); return new Response('{}', { status: 200 }); }
    if (!objects.has(key)) return new Response('{"statusCode":"404","error":"not_found","message":"Object not found"}', { status: 400 });
    return new Response(objects.get(key), { status: 200 });
  };
  return { objects, fetchImpl };
}
const env = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_KEY: 'k' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kf-storage-'));

test('storage is a no-op without Supabase settings', async () => {
  const s = createStorage({ dataDir: tmp(), env: {} });
  assert.equal(s.enabled, false);
  await s.put('nothing.png');
  await s.ensureLocal('nothing.png');
  assert.equal(await s.restoreDb(), false);
});

test('an upload survives the disk being wiped', async () => {
  const sb = fakeSupabase();
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'uploads'));
  fs.writeFileSync(path.join(dir, 'uploads', 'a.png'), 'picture-bytes');
  const s = createStorage({ dataDir: dir, env, fetchImpl: sb.fetchImpl });
  await s.put('a.png');
  fs.rmSync(path.join(dir, 'uploads'), { recursive: true });
  await s.ensureLocal('a.png');
  assert.equal(fs.readFileSync(path.join(dir, 'uploads', 'a.png'), 'utf8'), 'picture-bytes');
  s.remove('a.png');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sb.objects.has('uploads/a.png'), false);
});

test('a missing file is left missing, not an error', async () => {
  const s = createStorage({ dataDir: tmp(), env, fetchImpl: fakeSupabase().fetchImpl });
  await s.ensureLocal('ghost.png');
});

test('the database comes back after a wipe, with a daily copy kept', async () => {
  const sb = fakeSupabase();
  const dir = tmp();
  const db = new DatabaseSync(path.join(dir, 'ankur.db'));
  db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('her first medal')");
  const s = createStorage({ dataDir: dir, env, fetchImpl: sb.fetchImpl });
  await s.snapshot(db);
  assert.ok(sb.objects.has('db/ankur.db'));
  assert.ok([...sb.objects.keys()].some((k) => /^db\/daily\/\d{4}-\d{2}-\d{2}\.db$/.test(k)));
  assert.equal(fs.existsSync(path.join(dir, 'snapshot.tmp.db')), false);
  db.close();

  const fresh = tmp();
  const restored = await createStorage({ dataDir: fresh, env, fetchImpl: sb.fetchImpl }).restoreDb();
  assert.equal(restored, true);
  assert.equal(new DatabaseSync(path.join(fresh, 'ankur.db')).prepare('SELECT v FROM t').get().v, 'her first medal');
});

test('a brand-new install restores nothing; a storage outage stops the boot', async () => {
  assert.equal(await createStorage({ dataDir: tmp(), env, fetchImpl: fakeSupabase().fetchImpl }).restoreDb(), false);
  await assert.rejects(createStorage({ dataDir: tmp(), env, fetchImpl: fakeSupabase({ failWith: 500 }).fetchImpl, retryDelayMs: 0 }).restoreDb(), /download/);
});

test('an existing local database is never overwritten by a restore', async () => {
  const sb = fakeSupabase();
  sb.objects.set('db/ankur.db', Buffer.from('remote'));
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'ankur.db'), 'local');
  assert.equal(await createStorage({ dataDir: dir, env, fetchImpl: sb.fetchImpl }).restoreDb(), false);
  assert.equal(fs.readFileSync(path.join(dir, 'ankur.db'), 'utf8'), 'local');
});

test('a paused Supabase project gives a clear message after retries; a project that wakes up mid-retry still restores', async () => {
  let calls = 0;
  const down = async () => { calls++; throw new TypeError('fetch failed'); };
  await assert.rejects(
    createStorage({ dataDir: tmp(), env, fetchImpl: down, restoreAttempts: 3, retryDelayMs: 0 }).restoreDb(),
    /paused[\s\S]*Supabase dashboard/
  );
  assert.equal(calls, 3);

  const sb = fakeSupabase();
  sb.objects.set('db/ankur.db', Buffer.from('db-bytes'));
  let n = 0;
  const wakesUp = (url, opts) => (++n < 3 ? Promise.reject(new TypeError('fetch failed')) : sb.fetchImpl(url, opts));
  const dir = tmp();
  assert.equal(await createStorage({ dataDir: dir, env, fetchImpl: wakesUp, restoreAttempts: 4, retryDelayMs: 0 }).restoreDb(), true);
  assert.equal(fs.readFileSync(path.join(dir, 'ankur.db'), 'utf8'), 'db-bytes');
});

test('the health check reads the snapshot, and reports a missing or unreachable one', async () => {
  assert.equal(await createStorage({ dataDir: tmp(), env: {} }).check(), 'off');

  const sb = fakeSupabase();
  sb.objects.set('db/ankur.db', Buffer.from('db'));
  let calls = 0;
  const s = createStorage({ dataDir: tmp(), env, fetchImpl: (...a) => { calls++; return sb.fetchImpl(...a); } });
  assert.equal(await s.check(), 'ok');
  assert.equal(await s.check(), 'ok');
  assert.equal(calls, 1); // the second answer is reused

  await assert.rejects(createStorage({ dataDir: tmp(), env, fetchImpl: fakeSupabase().fetchImpl }).check(), /missing/);
  await assert.rejects(createStorage({ dataDir: tmp(), env, fetchImpl: fakeSupabase({ failWith: 540 }).fetchImpl }).check(), /540/);
});

test('GET /api/health answers without signing in, and hides error details', async () => {
  const { createApp } = require('../server');
  const get = async (storage) => {
    const app = createApp({ dataDir: tmp(), storage });
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
      return [res.status, await res.json()];
    } finally { server.close(); app.locals.db.close(); }
  };
  assert.deepEqual(await get({ check: async () => 'ok' }), [200, { ok: true, storage: 'ok' }]);
  assert.deepEqual(await get({ check: async () => { throw new Error('secret detail'); } }), [503, { ok: false, storage: 'error' }]);
});
