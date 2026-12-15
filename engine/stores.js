'use strict';
/* Two storage backends with one shape, so the engine runs the same in a browser and in tests.
     kv:    small values (the database bytes, the cookie jar, settings)   get/set/del
     blobs: uploaded photos and files, by generated name                  get/put/del/list
   The browser one uses IndexedDB; the memory one is for tests. */

function memoryStores() {
  const k = new Map();
  const b = new Map();
  return {
    kv: { get: async (key) => k.get(key), set: async (key, v) => { k.set(key, v); }, del: async (key) => { k.delete(key); }, clear: async () => k.clear() },
    blobs: {
      get: async (n) => b.get(n),
      put: async (n, blob) => { b.set(n, blob); },
      del: async (n) => { b.delete(n); },
      list: async () => [...b.entries()].map(([name, blob]) => ({ name, size: blob.size, type: blob.type })),
      clear: async () => b.clear(),
    },
  };
}

function idbStores(indexedDB = globalThis.indexedDB, name = 'kaizen-engine') {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('kv'); req.result.createObjectStore('blobs'); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  const run = async (store, mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const out = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    kv: {
      get: (key) => run('kv', 'readonly', (s) => s.get(key)),
      set: (key, v) => run('kv', 'readwrite', (s) => s.put(v, key)),
      del: (key) => run('kv', 'readwrite', (s) => s.delete(key)),
      clear: () => run('kv', 'readwrite', (s) => s.clear()),
    },
    blobs: {
      get: (n) => run('blobs', 'readonly', (s) => s.get(n)),
      put: (n, blob) => run('blobs', 'readwrite', (s) => s.put(blob, n)),
      del: (n) => run('blobs', 'readwrite', (s) => s.delete(n)),
      list: async () => {
        const db = await open();
        return new Promise((resolve, reject) => {
          const out = [];
          const req = db.transaction('blobs', 'readonly').objectStore('blobs').openCursor();
          req.onsuccess = () => { const c = req.result; if (c) { out.push({ name: c.key, size: c.value.size, type: c.value.type }); c.continue(); } else resolve(out); };
          req.onerror = () => reject(req.error);
        });
      },
      clear: () => run('blobs', 'readwrite', (s) => s.clear()),
    },
  };
}

// The "disk" the server code thinks it has: file names and sizes are known at once (the code asks synchronously),
// the bytes live in the blob store and are read when needed.
async function createVfs(blobs) {
  const index = new Map();
  for (const f of await blobs.list()) index.set(f.name, { size: f.size, type: f.type });
  const pending = new Set();
  const track = (p) => { pending.add(p); p.finally(() => pending.delete(p)); return p; };
  return {
    index,
    has: (n) => index.has(n),
    size: (n) => (index.has(n) ? index.get(n).size : null),
    async put(n, blob) { index.set(n, { size: blob.size, type: blob.type }); await blobs.put(n, blob); },
    remove(n) { index.delete(n); track(blobs.del(n).catch(() => {})); },
    get: (n) => blobs.get(n),
    async idle() { while (pending.size) await Promise.all([...pending]); },
    async clear() { index.clear(); await blobs.clear(); },
  };
}

module.exports = { memoryStores, idbStores, createVfs };
