/* Photos and files that stay in the family's own storage.
   The app remembers only a small link for each one: { kind, store, id } = which storage, which file. This file turns those
   links back into pictures, works out dates and groups when adding many photos, and keeps small previews on this device. */
(function (root) {
  'use strict';

  const { VaultError } = root.Vault || (typeof require !== 'undefined' ? require('./vault.js') : {});
  const P = () => root.Providers || (typeof require !== 'undefined' ? require('./providers.js') : null);

  /* ---------- what kind of file is it ---------- */
  const MIME = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', weba: 'audio/webm', ogg: 'audio/ogg',
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', pdf: 'application/pdf',
  };
  const KNOWN = new Set([...Object.values(MIME), 'audio/x-m4a', 'audio/x-wav']);
  // Windows and some Android browsers report no type for HEIC and M4A files, so the name decides when the type is unknown.
  function mimeFor(name, type) {
    if (KNOWN.has(type)) return type;
    return MIME[String(name).split('.').pop().toLowerCase()] || null;
  }
  const withType = (file) => { const t = mimeFor(file.name, file.type); return t && t !== file.type ? new File([file], file.name, { type: t, lastModified: file.lastModified }) : file; };

  /* ---------- when was it taken ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  function validDay(y, m, d, today = new Date()) {
    const t = new Date(y, m - 1, d);
    return y >= 1980 && t.getMonth() === m - 1 && t.getDate() === d && t <= today ? iso(t) : null;
  }
  // IMG_20240512_1030.jpg, PXL_20240512…, IMG-20240512-WA0001.jpg (WhatsApp), 2024-05-12 sports day.jpg
  function dateFromName(name, today) {
    for (const m of String(name).matchAll(/(?<!\d)((?:19|20)\d{2})([-_. ]?)(\d{2})\2(\d{2})(?!\d)/g)) {
      const hit = validDay(Number(m[1]), Number(m[3]), Number(m[4]), today);
      if (hit) return hit;
    }
    return null;
  }
  // The day the camera wrote into the photo (EXIF DateTimeOriginal). Works for JPEG, and HEIC when the block is near the start.
  function dateFromExif(buffer) {
    const b = new Uint8Array(buffer);
    let at = -1;
    for (let i = 0; i < b.length - 14; i++) if (b[i] === 0x45 && b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 && b[i + 4] === 0 && b[i + 5] === 0) { at = i + 6; break; }
    if (at < 0) return null;
    try {
      const v = new DataView(buffer, at);
      const le = v.getUint16(0) === 0x4949;
      if (!le && v.getUint16(0) !== 0x4d4d) return null;
      const u16 = (o) => v.getUint16(o, le), u32 = (o) => v.getUint32(o, le);
      const read = (ifd, want) => {
        for (let i = 0, n = u16(ifd); i < n; i++) { const o = ifd + 2 + i * 12; if (u16(o) === want) return o; }
        return null;
      };
      const text = (o) => { const p = u32(o + 8); let s = ''; for (let i = 0; i < 10; i++) s += String.fromCharCode(v.getUint8(p + i)); return s; };
      const main = u32(4);
      const sub = read(main, 0x8769);
      const taken = sub !== null ? read(u32(sub + 8), 0x9003) : null;
      const any = taken !== null ? taken : read(main, 0x0132);
      const m = any !== null && /^(\d{4}):(\d{2}):(\d{2})$/.exec(text(any));
      return m ? validDay(Number(m[1]), Number(m[2]), Number(m[3])) : null;
    } catch { return null; } // cut short or damaged
  }
  async function dateOf(item) {
    if (item.file && /^image\/(jpeg|hei[cf])$/.test(item.mime)) {
      const d = dateFromExif(await item.file.slice(0, 256 * 1024).arrayBuffer());
      if (d) return d;
    }
    const named = dateFromName(item.name);
    if (named) return named;
    const t = item.modified ? new Date(item.modified) : null;
    return t && !Number.isNaN(t.getTime()) && t <= new Date() ? iso(t) : iso(new Date());
  }

  /* ---------- many photos -> a few moments ---------- */
  const CAMERA = /^(img|dsc|dscn|pxl|vid|mov|image|photo|screenshot|whatsapp|signal|snapchat|fb|received|p\d|\d)[\s_\-.\d]*/i;
  function titleFrom(name) {
    const s = String(name).replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
    if (CAMERA.test(s) || !/\p{L}{3}/u.test(s)) return '';
    return s.slice(0, 160);
  }
  // One moment per day; each needs { name, date }. A single well-named file, or a well-named folder, gives the moment its title.
  function groupByDay(items) {
    const days = new Map();
    for (const it of items) { if (!days.has(it.date)) days.set(it.date, []); days.get(it.date).push(it); }
    return [...days].sort(([a], [b]) => (a < b ? 1 : -1)).map(([date, list]) => {
      const folders = [...new Set(list.map((x) => x.folder || ''))];
      return { date, items: list, title: (list.length === 1 && titleFrom(list[0].name)) || (folders.length === 1 && titleFrom(folders[0])) || '' };
    });
  }

  /* ---------- links <-> files ---------- */
  const sameRef = (a, b) => Boolean(a && b && a.kind === b.kind && a.store === b.store && a.id === b.id);
  async function keyOf(kit, item) {
    if (item.source) return item.source;
    let handleName;
    if (item.kind === 'folder') { const hd = await kit.handles.get(item.id); handleName = hd && hd.name; }
    const source = P().sourceKey(item.kind, item.config, handleName);
    kit.store.update(item.id, { source });
    return source;
  }
  async function storageFor(kit, ref) {
    for (const item of kit.store.list()) if (item.kind === ref.kind && (await keyOf(kit, item)) === ref.store) return item;
    return null;
  }
  // Ready-to-use client for a link. `tapped` = the person just tapped, so a sign-in window may open.
  async function clientFor(kit, ref, tapped) {
    const item = await storageFor(kit, ref);
    if (!item) throw new VaultError('This storage is not connected on this device.', 'connect');
    if (ref.kind === 'gdrive' && !tapped && !kit.auth.ready()) throw new VaultError('Sign in to Google to see this.', 'auth');
    return kit.open(item, !tapped);
  }

  const niceName = (name) => String(name || 'file').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f#%]+/g, '-').slice(-80);
  // Put a new file in the family's storage and return the link to remember.
  async function store(kit, item, file, date) {
    const client = await kit.open(item, false);
    const name = `photo-${date || iso(new Date())}-${Math.random().toString(36).slice(2, 8)}-${niceName(file.name)}`;
    const { id } = await client.put(name, file);
    if (!id) throw new VaultError('The storage did not confirm the file.', 'storage');
    return { original: file.name, mime: mimeFor(file.name, file.type), size: file.size, ref: { kind: item.kind, store: await keyOf(kit, item), id }, storedName: name };
  }

  /* ---------- previews: small, made here, kept on this device only ---------- */
  const PREVIEWS = 'kaizen-previews-v1';
  const previewKey = (ref) => `/__preview/${encodeURIComponent(`${ref.kind}|${ref.store}|${ref.id}`)}`;
  let running = 0;
  const waiting = [];
  const slot = async (fn) => { // at most four downloads at once, so a long page does not swamp a phone
    if (running >= 4) await new Promise((r) => waiting.push(r));
    running += 1;
    try { return await fn(); } finally { running -= 1; const n = waiting.shift(); if (n) n(); }
  };
  async function shrink(blob, max = 640) {
    const bmp = await root.createImageBitmap(blob);
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('No preview'))), 'image/jpeg', 0.8));
  }
  async function preview(kit, ref, tapped = false) {
    const cache = root.caches ? await caches.open(PREVIEWS).catch(() => null) : null;
    const hit = cache && await cache.match(previewKey(ref));
    if (hit) return hit.blob();
    return slot(async () => {
      const blob = await (await clientFor(kit, ref, tapped)).get(ref.id);
      let small;
      try { small = await shrink(blob); } catch { throw new VaultError('This browser cannot show this picture format.', 'format'); }
      if (cache) await cache.put(previewKey(ref), new Response(small, { headers: { 'Content-Type': 'image/jpeg' } })).catch(() => {});
      return small;
    });
  }
  // The original: a direct link when the storage can give one (so video streams), otherwise the file itself.
  async function original(kit, m, tapped = true) {
    const client = await clientFor(kit, m.ref, tapped);
    const direct = await client.url(m.ref.id);
    if (direct) return direct;
    const blob = await client.get(m.ref.id);
    return URL.createObjectURL(new Blob([blob], { type: m.mime }));
  }
  const previewOf = (file) => slot(() => shrink(file, 320));
  const clearPreviews = () => (root.caches ? caches.delete(PREVIEWS) : Promise.resolve());

  /* ---------- Google's own file picker: the person chooses, and only those files are shared with the app ---------- */
  function loadPicker() {
    return new Promise((resolve, reject) => {
      if (root.google && root.google.picker) return resolve();
      const s = document.createElement('script');
      s.src = 'https://apis.google.com/js/api.js';
      s.onload = () => root.gapi.load('picker', { callback: resolve, onerror: () => reject(new VaultError('Could not open Google’s file picker.', 'network')) });
      s.onerror = () => reject(new VaultError('Could not load Google’s file picker. Check your connection.', 'network'));
      document.head.append(s);
    });
  }
  async function pickFromDrive(kit) {
    const token = await kit.auth.getToken();
    await loadPicker();
    const { picker } = root.google;
    return new Promise((resolve) => {
      const view = new picker.DocsView(picker.ViewId.DOCS).setIncludeFolders(true).setMimeTypes([...KNOWN].join(','));
      new picker.PickerBuilder().addView(view).enableFeature(picker.Feature.MULTISELECT_ENABLED)
        .setOAuthToken(token).setDeveloperKey(kit.google.apiKey).setAppId(kit.google.appId).setMaxItems(100)
        .setCallback((r) => {
          if (r.action === picker.Action.CANCEL) resolve([]);
          if (r.action === picker.Action.PICKED) resolve(r.docs.map((d) => ({ id: d.id, name: d.name, size: Number(d.sizeBytes) || 0, modified: d.lastEditedUtc ? new Date(d.lastEditedUtc).toISOString() : null, mime: d.mimeType })));
        }).build().setVisible(true);
    });
  }

  const api = { mimeFor, withType, dateFromName, dateFromExif, dateOf, titleFrom, groupByDay, sameRef, keyOf, storageFor, clientFor, store, preview, previewOf, original, clearPreviews, pickFromDrive, PREVIEWS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Files = api;
}(typeof self !== 'undefined' ? self : globalThis));
