// Offline shell + the in-browser engine.
// Hosted mode (the default): the app talks to the server and this worker only caches the app's own files.
// Private mode: /api, /media and /buddy-pic are answered right here by engine.js (the app's own server code
// with SQLite in WebAssembly), so the family's data stays in this browser and never reaches our server.
importScripts('/engine.js');

const CACHE = 'kaizen-shell-v13';
const SHELL = ['/', '/style.css', '/theme.js', '/catalog.js', '/worldmap.js', '/vault.js', '/providers.js', '/files.js', '/app.js', '/add.js', '/engine.js', '/sql-wasm.wasm', '/icon.svg', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('kaizen-shell-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

const stores = () => (stores.s = stores.s || KaizenEngine.idbStores(self.indexedDB));
let modeCache = null;
const getMode = async () => (modeCache = modeCache || (await stores().kv.get('mode')) || 'hosted');
let enginePromise = null;
const engine = () => (enginePromise = enginePromise || (async () => {
  const wasm = new Uint8Array(await ((await caches.match('/sql-wasm.wasm')) || (await fetch('/sql-wasm.wasm'))).arrayBuffer());
  return KaizenEngine.createEngine({ wasmBinary: wasm, ...stores() });
})().catch((err) => { enginePromise = null; throw err; }));

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const PRIVATE_PATHS = /^\/(api|media|buddy-pic)(\/|$)/;

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;

  // Which mode is this browser in? Answered without starting the engine.
  if (url.pathname === '/__engine/mode') {
    e.respondWith((async () => {
      if (e.request.method === 'POST') {
        const { mode } = await e.request.json().catch(() => ({}));
        if (mode !== 'local' && mode !== 'hosted') return json(400, { error: 'Unknown mode' });
        await stores().kv.set('mode', mode);
        modeCache = mode;
        return json(200, { mode });
      }
      return json(200, { mode: await getMode() });
    })());
    return;
  }
  if (url.pathname.startsWith('/__engine/')) {
    e.respondWith(engine().then((en) => en.handle(e.request)).catch((err) => json(500, { error: err.message })));
    return;
  }
  if (PRIVATE_PATHS.test(url.pathname)) {
    e.respondWith((async () => {
      // The Google client id is public and the same in both modes, so it always comes from the network.
      if (url.pathname === '/api/vault-config' || (await getMode()) !== 'local') return fetch(e.request);
      try { return await (await engine()).handle(e.request); } catch (err) { return json(500, { error: 'Private mode could not start: ' + err.message }); }
    })());
    return; // private: never cached
  }

  if (e.request.method !== 'GET') return;
  if (/\.mp4$/.test(url.pathname)) return; // video is streamed in ranges; let the browser handle it
  e.respondWith(fetch(e.request).then((res) => {
    const copy = res.clone();
    if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, copy));
    return res;
  }).catch(() => caches.match(e.request).then((r) => r || (e.request.mode === 'navigate' ? caches.match('/') : Response.error()))));
});
