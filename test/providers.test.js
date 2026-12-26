'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../public/vault.js');
globalThis.Vault = V; // providers.js looks for the error class here in a browser; in Node it requires vault.js itself
const P = require('../public/providers.js');

const memoryStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) }; };
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('request signing matches the example published in the AWS documentation', async () => {
  const { signature } = await P.signV4({
    method: 'GET', path: '/test.txt', query: '', region: 'us-east-1', amzDate: '20130524T000000Z', payloadHash: EMPTY,
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY, 'x-amz-date': '20130524T000000Z' },
  });
  assert.equal(signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

// A pretend S3 bucket: it re-checks every signature the way a real one does, using the same published algorithm.
function fakeBucket({ accessKeyId = 'AKID', secretAccessKey = 'SECRET', region = 'us-east-1', bucket = 'fam', pageSize = 2 } = {}) {
  const objects = new Map();
  const calls = [];
  async function fetchImpl(url, opts = {}) {
    const u = new URL(url);
    const method = opts.method || 'GET';
    calls.push(`${method} ${u.pathname}`);
    const h = opts.headers;
    const body = opts.body ? Buffer.from(await new Response(opts.body).arrayBuffer()) : Buffer.alloc(0);
    assert.equal(h['x-amz-content-sha256'], require('node:crypto').createHash('sha256').update(body).digest('hex'), 'the payload hash is honest');
    const query = [...u.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    const again = await P.signV4({ method, path: u.pathname, query, region, accessKeyId, secretAccessKey, amzDate: h['x-amz-date'], payloadHash: h['x-amz-content-sha256'],
      headers: { host: u.host, 'x-amz-content-sha256': h['x-amz-content-sha256'], 'x-amz-date': h['x-amz-date'] } });
    if (h.Authorization !== again.authorization) return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
    if (!u.pathname.startsWith(`/${bucket}`)) return new Response('', { status: 404 });
    if (method === 'PUT') { objects.set(decodeURIComponent(u.pathname.slice(bucket.length + 2)), body); return new Response('', { status: 200 }); }
    if (u.searchParams.get('list-type') === '2') {
      const prefix = u.searchParams.get('prefix') || '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = Number(u.searchParams.get('continuation-token') || 0);
      const max = Math.min(pageSize, Number(u.searchParams.get('max-keys')));
      const page = keys.slice(start, start + max);
      const more = start + max < keys.length;
      return new Response(`<ListBucketResult>${page.map((k) => `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key><Size>${objects.get(k).length}</Size></Contents>`).join('')}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + max}</NextContinuationToken>` : ''}</ListBucketResult>`, { status: 200 });
    }
    const key = decodeURIComponent(u.pathname.slice(bucket.length + 2));
    return objects.has(key) ? new Response(objects.get(key)) : new Response('', { status: 404 });
  }
  return { objects, calls, fetchImpl };
}
const s3 = (fake, extra = {}) => P.makeS3({ endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1', bucket: 'fam', accessKeyId: 'AKID', secretAccessKey: 'SECRET', fetchImpl: fake.fetchImpl, ...extra });

test('S3: sign, upload, replace in place, list across pages, download', async () => {
  const fake = fakeBucket();
  const d = s3(fake);
  const folder = await d.ensureFolder();
  assert.equal(folder, 'kaizen-folio/');
  await d.upsert(folder, 'kaizen-private.db', new Blob([Buffer.from([1, 2, 3, 255])]));
  await d.upsert(folder, 'media-a b&c.png', new Blob(['x']));
  await d.upsert(folder, 'portfolio.html', new Blob(['<p>hi</p>']));
  await d.upsert(folder, 'portfolio.html', new Blob(['<p>hi again</p>']));
  const files = await d.list(folder);
  assert.deepEqual(files.map((f) => f.name).sort(), ['kaizen-private.db', 'media-a b&c.png', 'portfolio.html']);
  assert.equal(files.find((f) => f.name === 'portfolio.html').size, 15, 'the second upload replaced the first');
  assert.deepEqual([...Buffer.from(await (await d.download(files.find((f) => f.name === 'kaizen-private.db').id)).arrayBuffer())], [1, 2, 3, 255]);
});

test('S3: the full backup and restore work through it, and wrong keys are explained', async () => {
  const fake = fakeBucket();
  const store = V.makeStore(memoryStorage());
  const item = store.add({ kind: 's3', label: 'Bucket', config: { bucket: 'fam' } });
  const photos = { 'a.png': Buffer.from([1, 2, 3]) };
  const engine = { db: Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.from('data')]), photos, resets: 0 };
  const eng = async (url, o = {}) => {
    const p = new URL(url, 'http://x').pathname; const m = o.method || 'GET';
    if (p === '/api/export/light') return new Response(JSON.stringify({ files: { 'portfolio.html': '<p/>' } }));
    if (p === '/__engine/snapshot' && m === 'GET') return new Response(engine.db);
    if (p === '/__engine/snapshot') { engine.db = Buffer.from(await new Response(o.body).arrayBuffer()); return new Response('{}'); }
    if (p === '/__engine/files') return new Response(JSON.stringify({ files: Object.entries(engine.photos).map(([name, b]) => ({ name, size: b.length, type: 'image/png' })) }));
    if (p === '/__engine/reset') { engine.resets++; engine.photos = {}; return new Response('{}'); }
    const name = decodeURIComponent(p.split('/').pop());
    if (m === 'PUT') { engine.photos[name] = Buffer.from(await new Response(o.body).arrayBuffer()); return new Response('{}'); }
    return new Response(engine.photos[name]);
  };
  const d = s3(fake);
  const r = await V.backupPrivate({ drive: d, store, item, fetchImpl: eng });
  assert.equal(r.sent, 1);
  assert.ok(fake.objects.has('kaizen-folio/media-a.png') && fake.objects.has('kaizen-folio/kaizen-private.db'));
  const again = await V.backupPrivate({ drive: d, store, item: store.list()[0], fetchImpl: eng });
  assert.equal(again.sent, 0, 'unchanged photos are not uploaded twice');
  engine.photos = {};
  await V.restorePrivate({ drive: d, folderId: 'kaizen-folio/', fetchImpl: eng });
  assert.deepEqual([...engine.photos['a.png']], [1, 2, 3]);
  const wrong = s3(fake, { secretAccessKey: 'nope' });
  await assert.rejects(wrong.ensureFolder(), { code: 'forbidden' });
  await assert.rejects(s3(fake, { bucket: 'other' }).ensureFolder(), { code: 'missing' }, 'a bucket that does not exist is reported as such');
});

test('S3: bad settings and unreachable storage give clear errors', async () => {
  const fake = fakeBucket();
  assert.throws(() => s3(fake, { endpoint: 'http://s3.amazonaws.com' }), { code: 'config' });
  assert.throws(() => s3(fake, { endpoint: 'https://evil.example.com' }), { code: 'config' }, 'only hosts the page is allowed to talk to');
  assert.throws(() => s3(fake, { endpoint: 'not a url' }), { code: 'config' });
  assert.throws(() => s3(fake, { secretAccessKey: '' }), { code: 'config' });
  const offline = s3({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } }, { fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  await assert.rejects(offline.ensureFolder(), { code: 'network' });
});

// A pretend Azure container.
function fakeAzure() {
  const blobs = new Map();
  const sig = 'sig=abc';
  async function fetchImpl(url, opts = {}) {
    const u = new URL(url);
    const method = opts.method || 'GET';
    if (u.searchParams.get('sig') !== 'abc') return new Response('', { status: 403 });
    if (method === 'PUT') { assert.equal(opts.headers['x-ms-blob-type'], 'BlockBlob'); blobs.set(decodeURIComponent(u.pathname.split('/').slice(2).join('/')), Buffer.from(await new Response(opts.body).arrayBuffer())); return new Response('', { status: 201 }); }
    if (u.searchParams.get('comp') === 'list') {
      const prefix = u.searchParams.get('prefix') || '';
      const keys = [...blobs.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = Number(u.searchParams.get('marker') || 0);
      const max = Math.min(2, Number(u.searchParams.get('maxresults')));
      const page = keys.slice(start, start + max);
      const more = start + max < keys.length;
      return new Response(`<EnumerationResults><Blobs>${page.map((k) => `<Blob><Name>${k}</Name><Properties><Content-Length>${blobs.get(k).length}</Content-Length></Properties></Blob>`).join('')}</Blobs>${more ? `<NextMarker>${start + max}</NextMarker>` : '<NextMarker />'}</EnumerationResults>`);
    }
    const key = decodeURIComponent(u.pathname.split('/').slice(2).join('/'));
    return blobs.has(key) ? new Response(blobs.get(key)) : new Response('', { status: 404 });
  }
  return { blobs, fetchImpl, link: `https://acct.blob.core.windows.net/family?sv=2022-11-02&${sig}` };
}

test('Azure: upload, replace, list across pages, download; only a container link is accepted', async () => {
  const fake = fakeAzure();
  const d = P.makeAzure({ sasUrl: fake.link, fetchImpl: fake.fetchImpl });
  const folder = await d.ensureFolder();
  for (const n of ['a.json', 'b.json', 'c.json']) await d.upsert(folder, n, new Blob([n]));
  await d.upsert(folder, 'a.json', new Blob(['new a']));
  const files = await d.list(folder);
  assert.deepEqual(files.map((f) => f.name).sort(), ['a.json', 'b.json', 'c.json']);
  assert.equal(await (await d.download(files.find((f) => f.name === 'a.json').id)).text(), 'new a');
  assert.throws(() => P.makeAzure({ sasUrl: 'https://acct.blob.core.windows.net/?sv=1&sig=abc' }), { code: 'config' }, 'account link, not a container');
  assert.throws(() => P.makeAzure({ sasUrl: 'https://acct.blob.core.windows.net/family' }), { code: 'config' }, 'no signature');
  assert.throws(() => P.makeAzure({ sasUrl: 'https://evil.example.com/family?sig=abc' }), { code: 'config' });
  const expired = P.makeAzure({ sasUrl: 'https://acct.blob.core.windows.net/family?sig=old', fetchImpl: fake.fetchImpl });
  await assert.rejects(expired.ensureFolder(), { code: 'forbidden' });
});

// A pretend folder on a computer (File System Access API).
function fakeDirectory(granted = 'granted') {
  const sub = new Map();
  const mk = () => {
    const files = new Map();
    return {
      kind: 'directory', files,
      async getFileHandle(name, o = {}) {
        if (!files.has(name)) { if (!o.create) throw new Error('NotFound'); files.set(name, Buffer.alloc(0)); }
        return { kind: 'file', async getFile() { return new Blob([files.get(name)]); }, async createWritable() { return { async write(b) { files.set(name, Buffer.from(await new Response(b).arrayBuffer())); }, async close() {} }; } };
      },
      async *entries() { for (const [n, b] of files) yield [n, { kind: 'file', async getFile() { return new Blob([b]); } }]; },
    };
  };
  const handle = {
    perm: granted, asked: 0,
    async queryPermission() { return this.perm; },
    async requestPermission() { this.asked++; this.perm = 'granted'; return 'granted'; },
    async getDirectoryHandle(name, o) { if (!sub.has(name)) { if (!o.create) throw new Error('NotFound'); sub.set(name, mk()); } return sub.get(name); },
  };
  return { handle, sub };
}

test('Folder: files are written, replaced, listed and read; permission is asked only after a tap', async () => {
  const fake = fakeDirectory();
  const d = P.makeFolder({ handle: fake.handle });
  const f = await d.ensureFolder();
  await d.upsert(f, 'kaizen-private.db', new Blob([Buffer.from([9, 8, 7])]));
  await d.upsert(f, 'kaizen-private.db', new Blob([Buffer.from([1, 2])]));
  const files = await d.list();
  assert.deepEqual(files.map((x) => [x.name, x.size]), [['kaizen-private.db', 2]]);
  assert.deepEqual([...Buffer.from(await (await d.download('kaizen-private.db')).arrayBuffer())], [1, 2]);

  const needs = fakeDirectory('prompt');
  const silent = P.makeFolder({ handle: needs.handle, interactive: false });
  await assert.rejects(silent.ensureFolder(), { code: 'auth' });
  assert.equal(needs.handle.asked, 0, 'a background save never pops up a permission box');
  await P.makeFolder({ handle: needs.handle, interactive: true }).ensureFolder();
  assert.equal(needs.handle.asked, 1);
});

test('open() picks the right client for each kind of storage', async () => {
  const fake = fakeBucket();
  const az = fakeAzure();
  const handles = { get: async (id) => (id === 'f1' ? fakeDirectory().handle : undefined) };
  const base = { drive: { kind: 'drive' }, silentDrive: { kind: 'silent' }, handles };
  assert.equal((await P.open({ kind: 'gdrive' }, base)).kind, 'drive');
  assert.equal((await P.open({ kind: 'gdrive' }, { ...base, silent: true })).kind, 'silent');
  assert.equal(typeof (await P.open({ kind: 's3', config: { endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1', bucket: 'fam', accessKeyId: 'a', secretAccessKey: 'b' } }, { ...base, fetchImpl: fake.fetchImpl })).list, 'function');
  assert.equal(typeof (await P.open({ kind: 'azure', config: { sasUrl: az.link } }, { ...base, fetchImpl: az.fetchImpl })).list, 'function');
  assert.equal(typeof (await P.open({ kind: 'folder', id: 'f1' }, base)).list, 'function');
  await assert.rejects(P.open({ kind: 'folder', id: 'other' }, base), { code: 'auth' }, 'a folder not chosen on this device must be chosen again');
  await assert.rejects(P.open({ kind: 'dropbox' }, base), { code: 'config' });
});

test('S3 as a source: folders, a short-lived link, new files, and removal', async () => {
  const seen = [];
  const objects = new Set(['kaizen-folio/photo-1.jpg']);
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url); const m = opts.method || 'GET';
    seen.push(m);
    if (m === 'PUT') { objects.add(decodeURIComponent(u.pathname.slice(5))); return new Response(''); }
    if (m === 'DELETE') { objects.delete(decodeURIComponent(u.pathname.slice(5))); return new Response(null, { status: 204 }); }
    assert.equal(u.searchParams.get('delimiter'), '/');
    assert.equal(u.searchParams.get('prefix'), 'pics/');
    return new Response(`<R><Contents><Key>pics/</Key><Size>0</Size></Contents><Contents><Key>pics/a &amp; b.jpg</Key><Size>5</Size><LastModified>2024-05-12T01:00:00Z</LastModified></Contents>
      <CommonPrefixes><Prefix>pics/2024/</Prefix></CommonPrefixes><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken></R>`);
  };
  const d = P.makeS3({ endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1', bucket: 'fam', accessKeyId: 'AKID', secretAccessKey: 'SECRET', fetchImpl });
  assert.deepEqual(await d.browse('pics/'), { folders: [{ id: 'pics/2024/', name: '2024' }], files: [{ id: 'pics/a & b.jpg', name: 'a & b.jpg', size: 5, modified: '2024-05-12T01:00:00Z' }], next: 't2' });
  assert.deepEqual(await d.put('photo-2.jpg', new Blob(['x'])), { id: 'kaizen-folio/photo-2.jpg' });
  await d.remove('kaizen-folio/photo-1.jpg');
  assert.deepEqual([...objects], ['kaizen-folio/photo-2.jpg']);
});

test('S3 links match the presigned URL example published in the AWS documentation', async () => {
  // AWS signs https://examplebucket.s3.amazonaws.com/test.txt; ours puts the bucket in the path, so check the signature maths directly.
  const query = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host';
  const { signature } = await P.signV4({ method: 'GET', path: '/test.txt', query, payloadHash: 'UNSIGNED-PAYLOAD', region: 'us-east-1', amzDate: '20130524T000000Z',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', headers: { host: 'examplebucket.s3.amazonaws.com' } });
  assert.equal(signature, 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  const d = P.makeS3({ endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1', bucket: 'fam', accessKeyId: 'AKID', secretAccessKey: 'SECRET' });
  const url = new URL(await d.url('pics/a & b.jpg'));
  assert.equal(url.pathname, '/fam/pics/a%20%26%20b.jpg');
  assert.match(url.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
  assert.doesNotMatch(url.href, /SECRET/);
});

test('Azure as a source: folders, files and paging', async () => {
  const d = P.makeAzure({ sasUrl: 'https://acct.blob.core.windows.net/family?sv=1&sig=abc', fetchImpl: async (url) => {
    assert.equal(new URL(url).searchParams.get('delimiter'), '/');
    return new Response('<E><Blobs><BlobPrefix><Name>2024/</Name></BlobPrefix><Blob><Name>x.jpg</Name><Properties><Last-Modified>Sun, 12 May 2024 01:00:00 GMT</Last-Modified><Content-Length>9</Content-Length></Properties></Blob></Blobs><NextMarker>m2</NextMarker></E>');
  } });
  const r = await d.browse('');
  assert.deepEqual(r.folders, [{ id: '2024/', name: '2024' }]);
  assert.equal(r.files[0].size, 9);
  assert.equal(r.next, 'm2');
});

test('a folder on the computer: files are linked by path and found again; a moved file says so', async () => {
  const file = (name) => ({ kind: 'file', getFile: async () => new File(['hello'], name, { lastModified: 1715475600000 }) });
  const dir = (entries) => ({ kind: 'directory', entries: async function* () { yield* Object.entries(entries); },
    getDirectoryHandle: async (n) => { if (entries[n]?.kind !== 'directory') throw new Error('NotFound'); return entries[n]; },
    getFileHandle: async (n) => { if (entries[n]?.kind !== 'file') throw new Error('NotFound'); return entries[n]; } });
  const handle = Object.assign(dir({ '2024': dir({ 'a.jpg': file('a.jpg') }), '.hidden': file('.hidden') }), { queryPermission: async () => 'granted' });
  const d = P.makeFolder({ handle });
  assert.deepEqual((await d.browse('')).folders, [{ id: '2024/', name: '2024' }]);
  const [a] = (await d.browse('2024/')).files;
  assert.equal(a.id, '2024/a.jpg');
  assert.equal(await (await d.get(a.id)).text(), 'hello');
  await assert.rejects(d.get('2024/gone.jpg'), { code: 'missing' });
  await assert.rejects(d.get('2023/a.jpg'), { code: 'missing' });
});

test('a storage always gets the same name, and never one with a key in it', () => {
  assert.equal(P.sourceKey('s3', { endpoint: 'https://s3.us-east-1.amazonaws.com/', bucket: 'fam', secretAccessKey: 'SECRET' }), 's3.us-east-1.amazonaws.com/fam');
  assert.equal(P.sourceKey('azure', { sasUrl: 'https://acct.blob.core.windows.net/family?sig=abc' }), 'acct.blob.core.windows.net/family');
  assert.equal(P.sourceKey('gdrive'), 'google-drive');
  assert.equal(P.sourceKey('folder', null, 'Pictures'), 'Pictures');
});
