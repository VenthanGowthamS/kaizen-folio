'use strict';
// The "disk" for uploads: file names and sizes are answered at once, bytes come from the blob store.
const state = require('../state');
const path = require('./path');

const nameOf = (p) => { const s = String(p); return s.includes('/uploads/') ? path.basename(s) : null; };
const enoent = (p) => Object.assign(new Error(`ENOENT: no such file, '${p}'`), { code: 'ENOENT', status: 404 });

function readStream(p) {
  const name = nameOf(p);
  const listeners = { data: [], end: [], error: [] };
  let started = false;
  async function* chunks() {
    const blob = name && (await state.vfs.get(name));
    if (!blob) throw enoent(p);
    const reader = blob.stream().getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) return; yield Buffer.from(value); }
  }
  const stream = {
    [Symbol.asyncIterator]: () => chunks()[Symbol.asyncIterator](),
    on(ev, fn) {
      listeners[ev] && listeners[ev].push(fn);
      if (ev === 'data' && !started) {
        started = true;
        (async () => { try { for await (const c of chunks()) listeners.data.forEach((f) => f(c)); listeners.end.forEach((f) => f()); } catch (e) { listeners.error.forEach((f) => f(e)); } })();
      }
      return stream;
    },
  };
  return stream;
}

const fs = {
  existsSync: (p) => { const n = nameOf(p); return Boolean(n && state.vfs.has(n)); },
  statSync: (p) => { const n = nameOf(p); const size = n && state.vfs.size(n); if (size == null) throw enoent(p); return { size, isFile: () => true }; },
  mkdirSync: () => {},
  rm: (p, opts, cb) => { const n = nameOf(p); if (n) state.vfs.remove(n); if (typeof opts === 'function') cb = opts; if (cb) cb(null); },
  rmSync: (p) => { const n = nameOf(p); if (n) state.vfs.remove(n); },
  copyFileSync: (from) => { throw enoent(from); }, // sample media is not available in the browser engine
  createReadStream: readStream,
  promises: {
    mkdir: async () => {},
    readFile: async (p) => { const n = nameOf(p); const b = n && (await state.vfs.get(n)); if (!b) throw enoent(p); return Buffer.from(await b.arrayBuffer()); },
    writeFile: async (p, data) => { const n = nameOf(p); if (n) await state.vfs.put(n, new Blob([data])); },
  },
};
module.exports = fs;
