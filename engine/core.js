'use strict';
/* The in-browser engine: the app's own server code (server.js, db.js, export.js, ...) running next to the page,
   with SQLite compiled to WebAssembly and the family's photos in the browser's own storage.
   `handle(request)` takes a fetch Request for /api, /media or /buddy-pic and returns a fetch Response.
   Nothing here talks to a server; the data lives in this browser until it is saved to the family's own storage. */
const initSqlJs = require('sql.js/dist/sql-wasm.js');
const state = require('./state');
const { createVfs } = require('./stores');
const { createApp } = require('../server');

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

async function createEngine({ wasmBinary, kv, blobs }) {
  state.SQL = await initSqlJs({ wasmBinary });
  let app;
  let jar = (await kv.get('cookies')) || {};

  async function boot() {
    state.initialDb = (await kv.get('db')) || null;
    state.vfs = await createVfs(blobs);
    app = createApp({ dataDir: '/data', cookieSecure: false });
  }
  await boot();

  const cookieHeader = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  async function absorbCookies(res) {
    const sc = res.headers['set-cookie'];
    if (!sc) return;
    const [pair, ...attrs] = sc.split(';').map((s) => s.trim());
    const i = pair.indexOf('=');
    const name = pair.slice(0, i);
    const gone = attrs.some((a) => /^max-age=0$/i.test(a)) || pair.slice(i + 1) === '';
    if (gone) delete jar[name]; else jar[name] = pair.slice(i + 1);
    await kv.set('cookies', jar);
  }
  async function persist() {
    await state.vfs.idle();
    const db = app.locals.db;
    if (db.dirty) { db.dirty = false; await kv.set('db', db.export()); }
  }

  async function buildReq(request) {
    const url = new URL(request.url);
    const headers = {};
    request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    headers.cookie = headers.cookie ?? cookieHeader(); // the browser hides cookies from the service worker, so ours live in the engine; tests pass their own
    const req = { method: request.method, url: url.pathname + url.search, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, params: {}, body: {}, ip: '127.0.0.1', _files: [], get: (n) => headers[String(n).toLowerCase()] };
    const ct = headers['content-type'] || '';
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      if (ct.includes('application/json')) {
        const text = await request.text();
        if (text) { try { req.body = JSON.parse(text); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); } }
      } else if (ct.includes('multipart/form-data')) {
        const form = await request.formData();
        for (const [k, v] of form.entries()) {
          if (typeof v === 'string') req.body[k] = v;
          else req._files.push({ field: k, name: v.name || '', type: v.type || 'application/octet-stream', blob: v });
        }
      }
    }
    return req;
  }

  function toResponse(res, request) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (k !== 'set-cookie') headers.set(k, v);
    if (res.headers['set-cookie']) headers.set('x-kf-set-cookie', res.headers['set-cookie']); // browsers drop Set-Cookie here; the engine keeps its own jar
    let body = res.body;
    if (!body) {
      const parts = res.chunks;
      body = parts.length ? new Blob(parts) : null;
    }
    let status = res.statusCode;
    const range = request.headers.get('range');
    if (body instanceof Blob && status === 200) {
      headers.set('Accept-Ranges', 'bytes');
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && (m[1] || m[2])) {
        const size = body.size;
        let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
        let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
        body = body.slice(start, end + 1, body.type);
        headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
        status = 206;
      }
      headers.set('Content-Length', String(body.size));
    }
    return new Response(status === 204 || status === 304 ? null : body, { status, headers });
  }

  async function control(request, url) {
    const op = url.pathname.slice('/__engine/'.length);
    if (op === 'status') {
      const db = app.locals.db;
      return json(200, { ready: true, mode: (await kv.get('mode')) || 'hosted', users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n, files: state.vfs.index.size });
    }
    if (op === 'mode' && request.method === 'POST') {
      const { mode } = await request.json();
      if (mode !== 'local' && mode !== 'hosted') return json(400, { error: 'Unknown mode' });
      await kv.set('mode', mode);
      return json(200, { mode });
    }
    if (op === 'snapshot' && request.method === 'GET') {
      await persist();
      return new Response(app.locals.db.export(), { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
    }
    if (op === 'snapshot' && request.method === 'PUT') {
      await kv.set('db', new Uint8Array(await request.arrayBuffer()));
      await boot();
      return json(200, { ok: true });
    }
    // The files the database still refers to, so a restore skips photos that were deleted or moved to the family's storage.
    if (op === 'wanted') return json(200, { files: app.locals.db.prepare("SELECT file FROM media WHERE file != '' UNION SELECT file FROM buddies").all().map((r) => r.file) });
    if (op === 'files' && request.method === 'GET') return json(200, { files: [...state.vfs.index.entries()].map(([name, f]) => ({ name, size: f.size, type: f.type })) });
    const m = /^file\/(.+)$/.exec(op);
    if (m && /^[\w.-]{1,120}$/.test(decodeURIComponent(m[1]))) {
      const name = decodeURIComponent(m[1]);
      if (request.method === 'GET') { const b = await state.vfs.get(name); return b ? new Response(b, { headers: { 'Content-Type': b.type || 'application/octet-stream' } }) : json(404, { error: 'No such file' }); }
      if (request.method === 'PUT') { const b = await request.blob(); await state.vfs.put(name, new Blob([b], { type: request.headers.get('content-type') || '' })); return json(200, { ok: true }); }
    }
    if (op === 'reset' && request.method === 'POST') {
      await kv.del('db'); await kv.del('cookies'); jar = {};
      await state.vfs.clear();
      await boot();
      return json(200, { ok: true });
    }
    return json(404, { error: 'Unknown engine call' });
  }

  async function handle(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/__engine/')) return control(request, url);
    if (request.method === 'POST' && /^\/api\/children\/\d+\/samples$/.test(url.pathname)) {
      return json(501, { error: 'Sample moments are not available in private mode yet.' });
    }
    let req;
    try { req = await buildReq(request); } catch (e) { return json(e.status || 400, { error: e.message }); }
    const res = await app.handle(req);
    await absorbCookies(res);
    await persist();
    return toResponse(res, request);
  }

  return { handle, persist, kv, blobs };
}

module.exports = { createEngine };
