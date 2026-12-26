/* "Your own storage": the family's copy of their portfolio lives in a place THEY own (their Google Drive),
   not on our server. This file holds three small pieces:
     - makeStore:  the list of storages a family has set up, which one is the default, when each was last saved.
                   Saved in this browser only. Google sign-in tokens are never saved; keys for a bucket or a link for Azure
                   (which the owner typed in) are kept here, in this browser only, and removed when the storage is forgotten.
     - makeDrive:  a tiny Google Drive client. It only ever sees the folder this app created
                   (the drive.file scope), so it cannot read the rest of someone's Drive.
     - saveToDrive: copies the small portfolio (and, optionally, the full ZIP with photos) into the folder.
   The Google sign-in token is kept in memory only and talks to Google straight from the browser. */
(function (root) {
  'use strict';

  const KEY = 'kaizen.storages.v1';
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const FOLDER_NAME = 'Kaizen Folio';
  const DRIVE = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const CHUNK = 8 * 1024 * 1024; // a multiple of 256 KB, as Drive requires for resumable uploads
  const SMALL = 5 * 1024 * 1024;

  const MIME = { json: 'application/json', html: 'text/html', txt: 'text/plain', zip: 'application/zip' };
  const mimeOf = (name) => MIME[String(name).split('.').pop()] || 'application/octet-stream';
  const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); // quote a value inside a Drive query

  class VaultError extends Error {
    constructor(message, code) { super(message); this.name = 'VaultError'; this.code = code; }
  }

  /* ---------- the list of storages, kept in this browser ---------- */
  function makeStore(storage) {
    const read = () => {
      try {
        const d = JSON.parse(storage.getItem(KEY) || 'null');
        if (d && Array.isArray(d.items)) return d;
      } catch { /* damaged: start over */ }
      return { items: [], active: null };
    };
    const write = (d) => { storage.setItem(KEY, JSON.stringify(d)); return d; };
    return {
      list: () => read().items,
      active: () => { const d = read(); return d.items.find((x) => x.id === d.active) || d.items[0] || null; },
      add({ kind, label, folderId, account, config }) {
        const d = read();
        const item = { id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, kind, label: String(label || '').trim() || 'My storage', folderId: folderId || null, account: account || null, config: config || null, lastSavedAt: null, lastSummary: null };
        d.items.push(item);
        if (!d.active) d.active = item.id;
        write(d);
        return item;
      },
      setActive(id) { const d = read(); if (d.items.some((x) => x.id === id)) { d.active = id; write(d); } },
      rename(id, label) { const d = read(); const it = d.items.find((x) => x.id === id); if (it && String(label).trim()) { it.label = String(label).trim(); write(d); } },
      update(id, patch) { const d = read(); const it = d.items.find((x) => x.id === id); if (it) { Object.assign(it, patch); write(d); } },
      remove(id) {
        const d = read();
        d.items = d.items.filter((x) => x.id !== id);
        if (d.active === id) d.active = d.items[0] ? d.items[0].id : null;
        write(d);
      },
    };
  }

  /* ---------- Google sign-in (token kept in memory only) ---------- */
  function loadGoogleScript(doc = root.document) {
    return new Promise((resolve, reject) => {
      if (root.google && root.google.accounts && root.google.accounts.oauth2) return resolve();
      const s = doc.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new VaultError('Could not load Google sign-in. Check your connection.', 'network'));
      doc.head.append(s);
    });
  }

  function makeAuth({ clientId, loadScript = loadGoogleScript, google = () => root.google } = {}) {
    let token = null;
    let expires = 0;
    return {
      configured: () => Boolean(clientId),
      ready: () => Boolean(token && Date.now() < expires - 60_000), // signed in right now, so nothing would pop up
      async getToken({ interactive = true } = {}) {
        if (token && Date.now() < expires - 60_000) return token;
        if (!clientId) throw new VaultError('Google sign-in is not set up yet for this app.', 'config');
        await loadScript();
        return new Promise((resolve, reject) => {
          const client = google().accounts.oauth2.initTokenClient({
            client_id: clientId,
            scope: SCOPE,
            callback: (r) => {
              if (r.error || !r.access_token) return reject(new VaultError(r.error === 'access_denied' ? 'Google access was not allowed.' : `Google sign-in failed (${r.error || 'no token'}).`, 'auth'));
              token = r.access_token;
              expires = Date.now() + (Number(r.expires_in) || 3600) * 1000;
              resolve(token);
            },
            error_callback: (e) => reject(new VaultError(e && e.type === 'popup_closed' ? 'The Google window was closed.' : 'Google sign-in failed.', 'auth')),
          });
          client.requestAccessToken({ prompt: interactive ? '' : 'none' });
        });
      },
      forget() { token = null; expires = 0; },
    };
  }

  /* ---------- a tiny Google Drive client ---------- */
  function makeDrive({ fetchImpl = (...a) => root.fetch(...a), getToken }) {
    async function call(url, opts = {}) {
      const token = await getToken();
      const res = await fetchImpl(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` } });
      if (res.status === 401) throw new VaultError('Google sign-in expired. Try again.', 'auth');
      if (res.status === 403) throw new VaultError('Google Drive refused the request (permission or storage full).', 'forbidden');
      if (res.status === 404) throw new VaultError('That folder or file is no longer in Google Drive.', 'missing');
      if (!res.ok) throw new VaultError(`Google Drive error ${res.status}.`, 'drive');
      return res;
    }
    const find = async (query) => {
      const out = [];
      let pageToken = '';
      do {
        const params = { q: query, fields: 'nextPageToken,files(id,name,modifiedTime,size)', pageSize: '200', spaces: 'drive' };
        if (pageToken) params.pageToken = pageToken;
        const body = await (await call(`${DRIVE}/files?` + new URLSearchParams(params))).json();
        out.push(...(body.files || []));
        pageToken = body.nextPageToken || '';
      } while (pageToken && out.length < 5000);
      return out;
    };

    async function ensureFolder(name = FOLDER_NAME) {
      const hit = await find(`name='${q(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
      if (hit[0]) return hit[0].id;
      const res = await call(`${DRIVE}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' }) });
      return (await res.json()).id;
    }

    async function multipart(method, url, meta, blob) {
      const boundary = `kf${Math.random().toString(36).slice(2)}`;
      const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${boundary}--`]);
      const res = await call(url, { method, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
      return res.json();
    }

    async function resumable(method, url, meta, blob) {
      const start = await call(url, { method, headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': blob.type || 'application/octet-stream', 'X-Upload-Content-Length': String(blob.size) }, body: JSON.stringify(meta) });
      const session = start.headers.get('Location');
      if (!session) throw new VaultError('Google Drive did not start the upload.', 'drive');
      let sent = 0;
      let last;
      while (sent < blob.size) {
        const end = Math.min(sent + CHUNK, blob.size);
        const res = await fetchImpl(session, { method: 'PUT', headers: { 'Content-Range': `bytes ${sent}-${end - 1}/${blob.size}` }, body: blob.slice(sent, end) });
        if (res.status === 308) { sent = end; continue; }
        if (!res.ok) throw new VaultError(`Upload failed (${res.status}).`, 'drive');
        last = await res.json();
        sent = end;
      }
      return last;
    }

    // Create the file in the folder, or replace it if it is already there (one rolling copy, no pile-up).
    async function upsert(folderId, name, blob) {
      const existing = (await find(`name='${q(name)}' and '${q(folderId)}' in parents and trashed=false`))[0];
      const big = blob.size > SMALL;
      const send = big ? resumable : multipart;
      if (existing) return send('PATCH', `${UPLOAD}/files/${existing.id}?uploadType=${big ? 'resumable' : 'multipart'}&fields=id`, { name }, blob);
      return send('POST', `${UPLOAD}/files?uploadType=${big ? 'resumable' : 'multipart'}&fields=id`, { name, parents: [folderId] }, blob);
    }

    const list = (folderId) => find(`'${q(folderId)}' in parents and trashed=false`);
    async function download(fileId) { return (await call(`${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`)).blob(); }
    let ownFolder = null;
    return {
      ensureFolder, upsert, list, download,
      // drive.file: only what this app created, or what the person picked in Google's own file picker (picker.js).
      async browse() {
        const files = await find("mimeType!='application/vnd.google-apps.folder' and trashed=false");
        return { folders: [], files: files.map((f) => ({ id: f.id, name: f.name, size: Number(f.size) || 0, modified: f.modifiedTime })), next: '' };
      },
      async put(name, blob) { ownFolder = ownFolder || await ensureFolder(); return { id: (await upsert(ownFolder, name, blob)).id }; },
      get: download,
      async url() { return null; }, // Drive needs the sign-in header, so files are fetched rather than linked
      // To the bin, where Google keeps it for 30 days.
      async remove(id) { await call(`${DRIVE}/files/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) }); },
    };
  }

  /* ---------- the save itself ---------- */
  // Small copy first (the portfolio page + all records) so the family is never left without a readable copy,
  // then, if asked, the full ZIP with every photo and file.
  async function saveToDrive({ drive, store, item, fetchImpl = (...a) => root.fetch(...a), withMedia = false, onProgress = () => {} }) {
    let folderId = item.folderId;
    if (!folderId) {
      folderId = await drive.ensureFolder();
      store.update(item.id, { folderId });
    }
    const run = async () => {
      onProgress('Preparing your portfolio…');
      const res = await fetchImpl('/api/export/light', { credentials: 'same-origin' });
      if (!res.ok) throw new VaultError('Could not read the portfolio from the app.', 'app');
      const { files } = await res.json();
      const saved = [];
      for (const [name, text] of Object.entries(files)) {
        onProgress(`Saving ${name}…`);
        await drive.upsert(folderId, name, new Blob([text], { type: mimeOf(name) }));
        saved.push(name);
      }
      if (withMedia) {
        onProgress('Saving photos and files (this can take a while)…');
        const zr = await fetchImpl('/api/export', { credentials: 'same-origin' });
        if (!zr.ok) throw new VaultError('Could not prepare the full archive.', 'app');
        await drive.upsert(folderId, 'kaizen-folio-latest.zip', await zr.blob());
        saved.push('kaizen-folio-latest.zip');
      }
      return saved;
    };
    let saved;
    try { saved = await run(); } catch (e) {
      // The folder was deleted or trashed in Drive since last time: make a new one once and try again.
      if (e.code !== 'missing') throw e;
      folderId = await drive.ensureFolder();
      store.update(item.id, { folderId });
      saved = await run();
    }
    const summary = withMedia ? 'portfolio + photos and files' : 'portfolio only';
    store.update(item.id, { lastSavedAt: new Date().toISOString(), lastSummary: summary });
    return { folderId, saved, summary };
  }

  /* ---------- private mode: back up and restore the whole working copy ---------- */
  // In private mode the browser holds the only copy, so the backup is the database itself plus every photo and file.
  // Photos are only sent when they are new (same name and size is skipped), so later backups are small and quick.
  const PRIVATE_DB = 'kaizen-private.db';
  const MEDIA = 'media-';
  const STAMP = 'kaizen-backup.json'; // which save the backup is, so one device never silently overwrites another's

  // Is the backup in this folder one that THIS device made or restored? If not (another phone saved since, or this is a fresh
  // install connecting to an old storage), saving would replace the family's map of their files with a different one.
  async function assertOurs(drive, folderId, item) {
    let files;
    try { files = await drive.list(folderId); } catch (e) { if (e.code === 'missing') return; throw e; }
    if (!files.some((f) => f.name === PRIVATE_DB)) return;
    const s = files.find((f) => f.name === STAMP);
    let stamp = null;
    if (s) { try { stamp = JSON.parse(await (await drive.download(s.id)).text()).stamp; } catch (e) { if (e instanceof VaultError) throw e; /* unreadable: treat as someone else's */ stamp = '?'; } }
    if (stamp ? stamp !== item.stamp : !item.lastSavedAt) {
      throw new VaultError('This storage already holds a portfolio saved from another device or an earlier install. Restore it first, or choose to replace it.', 'newer');
    }
  }

  async function backupPrivate({ drive, store, item, fetchImpl = (...a) => root.fetch(...a), onProgress = () => {}, replace = false }) {
    if (!replace) await assertOurs(drive, item.folderId || await drive.ensureFolder(), item);
    // First the small readable portfolio (also keeps the folder id right), then the real working copy.
    const light = await saveToDrive({ drive, store, item, fetchImpl, withMedia: false, onProgress });
    const folderId = light.folderId;
    // Read the database first but send it last, so the saved copy never mentions a photo that did not make it across.
    const snap = await fetchImpl('/__engine/snapshot', { cache: 'no-store' });
    if (!snap.ok) throw new VaultError('Could not read your data from this browser.', 'app');
    const database = new Blob([await snap.arrayBuffer()], { type: 'application/octet-stream' });
    const { files } = await (await fetchImpl('/__engine/files')).json();
    const have = new Map((await drive.list(folderId)).map((f) => [f.name, Number(f.size)]));
    let sent = 0;
    for (const f of files) {
      if (have.get(MEDIA + f.name) === f.size) continue;
      onProgress(`Saving ${f.name}…`);
      const r = await fetchImpl(`/__engine/file/${encodeURIComponent(f.name)}`);
      if (!r.ok) continue;
      const b = await r.blob();
      await drive.upsert(folderId, MEDIA + f.name, new Blob([b], { type: f.type || b.type || 'application/octet-stream' }));
      sent += 1;
    }
    onProgress('Saving your family database…');
    await drive.upsert(folderId, PRIVATE_DB, database);
    const savedAt = new Date().toISOString();
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    await drive.upsert(folderId, STAMP, new Blob([JSON.stringify({ app: 'Kaizen Folio', stamp, saved_at: savedAt })], { type: 'application/json' }));
    const summary = files.length ? `everything (${files.length} photos and files, ${sent} new)` : 'everything';
    store.update(item.id, { lastSavedAt: savedAt, lastSummary: summary, stamp });
    return { folderId, sent, total: files.length, summary };
  }

  // Replaces what this browser holds with the copy in the folder. The database is fetched and checked BEFORE anything
  // is wiped, so a bad folder can never leave this browser empty.
  async function restorePrivate({ drive, folderId, fetchImpl = (...a) => root.fetch(...a), onProgress = () => {} }) {
    const listed = await drive.list(folderId);
    const db = listed.find((f) => f.name === PRIVATE_DB);
    if (!db) throw new VaultError('This folder has no private backup yet. Back up from the device that has your data first.', 'nobackup');
    onProgress('Reading your backup…');
    const dbBlob = await drive.download(db.id);
    const head = new Uint8Array(await dbBlob.slice(0, 15).arrayBuffer());
    if (new TextDecoder().decode(head) !== 'SQLite format 3') throw new VaultError('The backup file is damaged, so nothing was changed.', 'corrupt');
    const bad = (m) => new VaultError(m, 'app');
    if (!(await fetchImpl('/__engine/reset', { method: 'POST' })).ok) throw bad('Could not clear this browser to restore.');
    if (!(await fetchImpl('/__engine/snapshot', { method: 'PUT', body: dbBlob })).ok) throw bad('Could not load the backup into this browser.');
    // Only what the portfolio still uses: deleted photos, and those that now live in the family's own storage, stay out of this browser.
    let wanted = null;
    try { const w = await fetchImpl('/__engine/wanted'); if (w.ok) wanted = new Set((await w.json()).files); } catch { /* older engine: bring everything */ }
    let photos = 0;
    for (const f of listed.filter((x) => x.name.startsWith(MEDIA))) {
      const name = f.name.slice(MEDIA.length);
      if (wanted && !wanted.has(name)) continue;
      onProgress(`Restoring ${name}…`);
      const b = await drive.download(f.id);
      const r = await fetchImpl(`/__engine/file/${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'Content-Type': b.type || 'application/octet-stream' }, body: b });
      if (!r.ok) throw bad(`Could not restore ${name}. Try again.`);
      photos += 1;
    }
    let stamp = null;
    const s = listed.find((f) => f.name === STAMP);
    if (s) { try { stamp = JSON.parse(await (await drive.download(s.id)).text()).stamp; } catch { /* the next save will ask */ } }
    return { photos, stamp };
  }

  const api = { PRIVATE_DB, MEDIA, STAMP, backupPrivate, restorePrivate, KEY, SCOPE, FOLDER_NAME, VaultError, makeStore, makeAuth, makeDrive, saveToDrive, loadGoogleScript };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Vault = api;
}(typeof self !== 'undefined' ? self : globalThis));
