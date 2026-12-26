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

// ---- deployments: the old and the new copy run side by side for a while

const boot = async (sb, opts = {}) => {
  const { createApp } = require('../server');
  const dir = tmp();
  const storage = createStorage({ dataDir: dir, env, fetchImpl: (url, o) => (String(url).startsWith('http://127.0.0.1') ? fetch(url, o) : sb.fetchImpl(url, o)), snapshotDelayMs: 20, retryDelayMs: 30, ...opts });
  if (opts.from) await storage.takeOver(opts.from);
  await storage.restoreDb();
  const app = createApp({ dataDir: dir, storage });
  const server = app.listen(0);
  await storage.announce();
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json', cookie: opts.cookie?.() || cookie }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  return { dir, storage, app, call, cookie: () => cookie, url: `http://127.0.0.1:${server.address().port}`, stop: async () => { server.closeAllConnections(); server.close(); app.locals.db.close(); } };
};
const setup = { name: 'Parent', email: 'p@example.com', password: 'long-enough', childName: 'Mira' };
const titles = async (copy) => (await (await copy.call('GET', '/api/children/1/entries')).json()).map((e) => e.title).sort();
const moment = (title) => ({ title, category: 'art', date: '2026-01-01' });

test('nothing saved while a new version is starting is lost', async () => {
  const sb = fakeSupabase();
  const old = await boot(sb, { snapshotDelayMs: 60_000 }); // so slow that only the handover can save it in time
  await old.call('POST', '/api/setup', setup);
  assert.equal((await old.call('POST', '/api/children/1/entries', moment('just before'))).status, 201);

  const next = await boot(sb, { from: old.url, cookie: old.cookie });
  assert.deepEqual(await titles(next), ['just before']); // the new copy has it, and nobody was signed out

  const late = await old.call('POST', '/api/children/1/entries', moment('too late'));
  assert.equal(late.status, 503); // the old copy no longer accepts changes...
  assert.equal(late.headers.get('retry-after'), '3'); // ...and the app sends them again to the new one
  assert.equal((await old.call('GET', '/api/children/1/entries')).status, 200); // reading still works meanwhile

  assert.equal((await next.call('POST', '/api/children/1/entries', moment('on the new version'))).status, 201);
  await next.storage.saveNow(next.app.locals.db);
  await old.storage.flush(old.app.locals.db); // the old copy stops last: it must not put its older database back
  await old.stop();
  await next.storage.flush(next.app.locals.db);
  await next.stop();

  const after = await boot(sb, { cookie: old.cookie });
  assert.deepEqual(await titles(after), ['just before', 'on the new version']);
  await after.stop();
});

test('a copy that was replaced without a handover keeps its changes aside instead of overwriting the newer database', async () => {
  const sb = fakeSupabase();
  const old = await boot(sb, { snapshotDelayMs: 60_000 });
  await old.call('POST', '/api/setup', setup);
  await old.storage.saveNow(old.app.locals.db);
  const next = await boot(sb, { cookie: old.cookie }); // did not know the old copy's address
  await next.call('POST', '/api/children/1/entries', moment('new'));
  await next.storage.saveNow(next.app.locals.db);
  const newest = sb.objects.get('db/ankur.db');
  await old.call('POST', '/api/children/1/entries', moment('old, late'));
  await old.storage.flush(old.app.locals.db);
  assert.equal(sb.objects.get('db/ankur.db'), newest);
  assert.equal([...sb.objects.keys()].filter((k) => k.startsWith('db/late/')).length, 1);
  await old.stop(); await next.stop();
});

test('only our own new copy can ask for a handover', async () => {
  const sb = fakeSupabase();
  const app = await boot(sb);
  await app.call('POST', '/api/setup', setup);
  for (const headers of [{}, { 'x-handover-time': String(Date.now()), 'x-handover-key': 'guess' }, { 'x-handover-time': '1', 'x-handover-key': 'x'.repeat(64) }]) {
    assert.equal((await fetch(`${app.url}/api/handover`, { method: 'POST', headers })).status, 404);
  }
  assert.equal((await app.call('POST', '/api/children/1/entries', moment('still open'))).status, 201);
  await app.stop();
});

test('waking from sleep does not wait for a copy that already stopped', async () => {
  const sb = fakeSupabase();
  const first = await boot(sb);
  await first.call('POST', '/api/setup', setup);
  await first.storage.flush(first.app.locals.db);
  await first.stop();
  const s = createStorage({ dataDir: tmp(), env, fetchImpl: sb.fetchImpl });
  assert.equal(await s.takeOver('http://127.0.0.1:1'), 'nobody running');
});

test('a database save that fails is tried again by itself', async () => {
  const sb = fakeSupabase();
  let bad = 2;
  const flaky = { objects: sb.objects, fetchImpl: (url, o = {}) => (o.method === 'POST' && /ankur\.db/.test(url) && bad-- > 0 ? Promise.resolve(new Response('boom', { status: 500 })) : sb.fetchImpl(url, o)) };
  const app = await boot(flaky);
  await app.call('POST', '/api/setup', setup);
  for (let i = 0; i < 100 && !sb.objects.has('db/ankur.db'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(sb.objects.has('db/ankur.db'));
  await app.stop();
});

test('sample pictures come back after the disk is wiped', async () => {
  const sb = fakeSupabase();
  const first = await boot(sb);
  await first.call('POST', '/api/setup', setup);
  await first.call('POST', '/api/children/1/samples', {});
  await first.storage.flush(first.app.locals.db);
  await first.stop();
  const next = await boot(sb, { cookie: first.cookie });
  const media = (await (await next.call('GET', '/api/children/1/entries')).json()).flatMap((e) => e.media);
  assert.ok(media.length > 0);
  for (const m of media) assert.equal((await next.call('GET', `/media/${m.id}`)).status, 200, m.original);
  await next.stop();
});
