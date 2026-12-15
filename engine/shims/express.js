'use strict';
// A small stand-in for Express, enough for this app's routes: path params, middleware, error handlers, json/send/status.
// The engine builds `req` and awaits `res.done`.
const state = require('../state');

const STATUS = { 200: 'OK', 201: 'Created', 204: 'No Content', 206: 'Partial Content', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 413: 'Payload Too Large', 500: 'Internal Server Error', 502: 'Bad Gateway' };

function compile(path, end) {
  const keys = [];
  const src = path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; });
  return { re: new RegExp(`^${src}${end ? '/?$' : '(?=/|$)'}`), keys };
}

function makeRes(req) {
  const listeners = {};
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  const res = {
    statusCode: 200, headers: {}, chunks: [], body: null, headersSent: false, done,
    status(n) { res.statusCode = n; return res; },
    setHeader(k, v) { res.headers[String(k).toLowerCase()] = String(v); return res; },
    set(k, v) { return res.setHeader(k, v); },
    getHeader: (k) => res.headers[String(k).toLowerCase()],
    type(t) { return res.setHeader('Content-Type', /\//.test(t) ? (/^text\//.test(t) ? `${t}; charset=utf-8` : t) : t); },
    on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); return res; },
    once(ev, fn) { return res.on(ev, fn); },
    write(chunk) { res.chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk); return true; },
    end(chunk) {
      if (chunk != null) res.write(chunk);
      if (res.headersSent) return res;
      res.headersSent = true;
      (listeners.finish || []).forEach((f) => f());
      resolve(res);
      return res;
    },
    send(body) {
      if (typeof body === 'string' && !res.getHeader('content-type')) res.type('text/html');
      if (body != null) res.write(typeof body === 'string' ? body : body);
      return res.end();
    },
    json(obj) { res.setHeader('Content-Type', 'application/json; charset=utf-8'); return res.end(JSON.stringify(obj)); },
    sendFile(p, cb) {
      const name = String(p).split('/').pop();
      state.vfs.get(name).then((blob) => {
        if (!blob) { const e = Object.assign(new Error('ENOENT'), { status: 404 }); if (cb) cb(e); return; }
        res.body = blob;
        res.end();
        if (cb) cb();
      }, (e) => cb && cb(e));
    },
    destroy(err) { res.statusCode = 500; res.chunks = []; res.end(String(err && err.message || 'error')); },
  };
  return res;
}

function express() {
  const layers = [];
  const settings = {};
  const add = (method, args) => {
    let path = typeof args[0] === 'string' ? args.shift() : null;
    const handlers = args.flat();
    const c = path ? compile(path, method !== null) : null;
    layers.push({ method, path, re: c && c.re, keys: c ? c.keys : [], handlers });
  };
  const app = { locals: {} };
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) app[m] = (...a) => add(m.toUpperCase(), a);
  app.use = (...a) => add(null, a);
  app.disable = (k) => { settings[k] = false; };
  app.set = (k, v) => { settings[k] = v; };

  // Run one request through the layers. Resolves when the response has ended.
  app.handle = (req) => {
    const res = makeRes(req);
    req.res = res;
    const queue = [];
    for (const l of layers) {
      if (l.method && l.method !== req.method) continue;
      let params = {};
      if (l.re) {
        const m = l.re.exec(req.path);
        if (!m) continue;
        l.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      }
      for (const h of l.handlers) queue.push({ h, params });
    }
    let i = 0;
    const next = (err) => {
      if (res.headersSent) return;
      while (i < queue.length) {
        const { h, params } = queue[i++];
        const isErr = h.length === 4;
        if (err ? !isErr : isErr) continue;
        req.params = { ...req.params, ...params };
        try {
          const out = err ? h(err, req, res, next) : h(req, res, next);
          if (out && typeof out.catch === 'function') out.catch(next);
        } catch (e) { next(e); }
        return;
      }
      if (err) { res.status(err.status || 500).type('text/plain').end(err.status ? err.message : 'Something went wrong'); }
      else res.status(404).type('text/plain').end('Not found');
    };
    next();
    return res.done;
  };
  return app;
}
express.json = () => (req, res, next) => next();
express.static = () => (req, res, next) => next();
express.STATUS = STATUS;
module.exports = express;
