/* More places to keep the family's copy, behind the SAME small interface the Google Drive client uses:
     ensureFolder() -> folder id        upsert(folderId, name, blob)
     list(folderId) -> [{id,name,size}] download(id) -> Blob
   so vault.js (save, back up, restore) does not care where the bytes go.
   Each one can also be used as a SOURCE of photos that stay where they are:
     browse(path, cursor) -> {folders:[{id,name}], files:[{id,name,size,modified}], next}
     put(name, blob) -> {id}   get(id) -> Blob   url(id) -> a short-lived direct link, or null   remove(id)
   The id from browse/put is what the app remembers; sourceKey() names the storage, so reconnecting it finds the files again.
   - makeS3:     any S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, Wasabi), requests signed here in the browser
   - makeAzure:  an Azure Blob container, using a shared-access (SAS) link the owner creates and can revoke
   - makeFolder: a folder or external drive on the computer (File System Access API: desktop Chrome/Edge only)
   Everything talks straight from the browser to the owner's storage. Keys stay in this browser. */
(function (root) {
  'use strict';

  const { VaultError } = root.Vault || (typeof require !== 'undefined' ? require('./vault.js') : {});
  const PREFIX = 'kaizen-folio/';
  const enc = new TextEncoder();
  const subtle = () => (root.crypto || globalThis.crypto).subtle;

  // The Content-Security-Policy only lets the page talk to these hosts (see server.js), so check before saving a form.
  const S3_HOSTS = /(^|\.)(amazonaws\.com|r2\.cloudflarestorage\.com|backblazeb2\.com|wasabisys\.com)$/i;
  const AZURE_HOSTS = /\.blob\.core\.windows\.net$/i;

  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const sha256Hex = async (data) => hex(await subtle().digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
  async function hmac(key, data) {
    const k = await subtle().importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle().sign('HMAC', k, typeof data === 'string' ? enc.encode(data) : data));
  }
  const uriEnc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const unxml = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const tag = (xml, name) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? unxml(m[1]) : ''; };
  const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'; // sha256 of nothing

  const NETWORK = 'Could not reach the storage. Check the address, and that its CORS setting allows this website (see the setup steps).';
  function failure(status, what) {
    if (status === 401 || status === 403) return new VaultError(`${what} refused the request. The key or link is wrong, expired, or lacks permission.`, 'forbidden');
    if (status === 404) return new VaultError(`${what} was not found. Check the bucket or container name.`, 'missing');
    if (status === 301 || status === 307 || status === 400) return new VaultError(`${what} did not accept the request. Check the region and address.`, 'config');
    return new VaultError(`${what} error ${status}.`, 'storage');
  }
  async function send(fetchImpl, url, opts, what) {
    let res;
    try { res = await fetchImpl(url, opts); } catch { throw new VaultError(NETWORK, 'network'); }
    if (!res.ok) throw failure(res.status, what);
    return res;
  }

  /* ---------- AWS Signature Version 4 (what every S3-compatible store expects) ---------- */
  async function signV4({ method, path, query, headers, payloadHash, region, service = 's3', accessKeyId, secretAccessKey, amzDate }) {
    const dateStamp = amzDate.slice(0, 8);
    const names = Object.keys(headers).sort();
    const canonicalHeaders = names.map((n) => `${n}:${String(headers[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
    const signedHeaders = names.join(';');
    const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
    let k = await hmac(enc.encode(`AWS4${secretAccessKey}`), dateStamp);
    for (const part of [region, service, 'aws4_request']) k = await hmac(k, part);
    const signature = hex(await hmac(k, stringToSign));
    return { signature, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
  }

  // The last part of a path: "a/b/c.jpg" -> "c.jpg", "a/b/" -> "b"
  const leaf = (p) => String(p).replace(/\/$/, '').split('/').pop();

  /* ---------- S3-compatible bucket ---------- */
  function makeS3({ endpoint, region, bucket, accessKeyId, secretAccessKey, fetchImpl = (...a) => root.fetch(...a), now = () => new Date() }) {
    let base;
    try { base = new URL(String(endpoint).trim()); } catch { throw new VaultError('That address is not valid. It should look like https://s3.us-east-1.amazonaws.com', 'config'); }
    if (base.protocol !== 'https:' || !S3_HOSTS.test(base.hostname)) throw new VaultError('Supported addresses end in amazonaws.com, r2.cloudflarestorage.com, backblazeb2.com or wasabisys.com.', 'config');
    if (!bucket || !accessKeyId || !secretAccessKey || !region) throw new VaultError('Bucket, region, access key and secret key are all needed.', 'config');

    async function request(method, key, { query = {}, body } = {}) {
      const path = `/${uriEnc(bucket)}${key ? `/${key.split('/').map(uriEnc).join('/')}` : ''}`;
      const canonicalQuery = Object.keys(query).sort().map((k) => `${uriEnc(k)}=${uriEnc(query[k])}`).join('&');
      const amzDate = now().toISOString().replace(/[:-]|\.\d{3}/g, '');
      const payloadHash = body ? await sha256Hex(await body.arrayBuffer()) : EMPTY;
      const { authorization } = await signV4({
        method, path, query: canonicalQuery, payloadHash, region, accessKeyId, secretAccessKey, amzDate,
        headers: { host: base.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate },
      });
      return send(fetchImpl, `${base.origin}${path}${canonicalQuery ? `?${canonicalQuery}` : ''}`, {
        method, body, headers: { 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, Authorization: authorization },
      }, 'The bucket');
    }
    async function list(folder = PREFIX) {
      const out = [];
      let token = '';
      do {
        const query = { 'list-type': '2', prefix: folder, 'max-keys': '1000' };
        if (token) query['continuation-token'] = token;
        const xml = await (await request('GET', '', { query })).text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = tag(m[1], 'Key');
          const name = key.slice(folder.length);
          if (name && !name.includes('/')) out.push({ id: key, name, size: Number(tag(m[1], 'Size')) });
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? tag(xml, 'NextContinuationToken') : '';
      } while (token && out.length < 5000);
      return out;
    }
    return {
      async ensureFolder() { await request('GET', '', { query: { 'list-type': '2', prefix: PREFIX, 'max-keys': '1' } }); return PREFIX; }, // proves the keys work
      async upsert(folder, name, blob) { await request('PUT', `${folder || PREFIX}${name}`, { body: blob }); return { id: `${folder || PREFIX}${name}` }; },
      list,
      async download(id) { return (await request('GET', id)).blob(); },
      async browse(path = '', cursor = '') {
        const query = { 'list-type': '2', prefix: path, delimiter: '/', 'max-keys': '500' };
        if (cursor) query['continuation-token'] = cursor;
        const xml = await (await request('GET', '', { query })).text();
        return {
          folders: [...xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)].map((m) => tag(m[1], 'Prefix')).map((id) => ({ id, name: leaf(id) })),
          files: [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)]
            .map((m) => ({ id: tag(m[1], 'Key'), name: leaf(tag(m[1], 'Key')), size: Number(tag(m[1], 'Size')), modified: tag(m[1], 'LastModified') }))
            .filter((f) => !f.id.endsWith('/')),
          next: /<IsTruncated>true<\/IsTruncated>/.test(xml) ? tag(xml, 'NextContinuationToken') : '',
        };
      },
      async put(name, blob) { return this.upsert(PREFIX, name, blob); },
      async get(id) { return this.download(id); },
      // A signed link that works for one hour, so pictures and video load straight from the bucket (and video can seek).
      async url(id, seconds = 3600) {
        const path = `/${uriEnc(bucket)}/${id.split('/').map(uriEnc).join('/')}`;
        const amzDate = now().toISOString().replace(/[:-]|\.\d{3}/g, '');
        const q = {
          'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${accessKeyId}/${amzDate.slice(0, 8)}/${region}/s3/aws4_request`,
          'X-Amz-Date': amzDate, 'X-Amz-Expires': String(seconds), 'X-Amz-SignedHeaders': 'host',
        };
        const query = Object.keys(q).sort().map((k) => `${uriEnc(k)}=${uriEnc(q[k])}`).join('&');
        const { signature } = await signV4({ method: 'GET', path, query, payloadHash: 'UNSIGNED-PAYLOAD', region, accessKeyId, secretAccessKey, amzDate, headers: { host: base.host } });
        return `${base.origin}${path}?${query}&X-Amz-Signature=${signature}`;
      },
      async remove(id) { await request('DELETE', id); },
    };
  }

  /* ---------- Azure Blob container, via a SAS link ---------- */
  function makeAzure({ sasUrl, fetchImpl = (...a) => root.fetch(...a) }) {
    let u;
    try { u = new URL(String(sasUrl).trim()); } catch { throw new VaultError('That link is not valid. Paste the whole “Container SAS URL”.', 'config'); }
    if (u.protocol !== 'https:' || !AZURE_HOSTS.test(u.hostname)) throw new VaultError('The link must be https and end in .blob.core.windows.net.', 'config');
    if (!/^\/[^/]+\/?$/.test(u.pathname) || !u.searchParams.get('sig')) throw new VaultError('This looks like an account link. Create the SAS link for the container itself, with read, add, create, write and list permissions.', 'config');
    const container = `${u.origin}${u.pathname.replace(/\/$/, '')}`;
    const sas = u.search.slice(1);
    const blobUrl = (name) => `${container}/${name.split('/').map(uriEnc).join('/')}?${sas}`;
    return {
      async ensureFolder() { await send(fetchImpl, `${container}?restype=container&comp=list&maxresults=1&${sas}`, {}, 'The container'); return PREFIX; },
      async upsert(folder, name, blob) {
        await send(fetchImpl, blobUrl(`${folder || PREFIX}${name}`), { method: 'PUT', body: blob, headers: { 'x-ms-blob-type': 'BlockBlob', 'x-ms-version': '2021-08-06' } }, 'The container');
        return { id: `${folder || PREFIX}${name}` };
      },
      async list(folder = PREFIX) {
        const out = [];
        let marker = '';
        do {
          const url = `${container}?restype=container&comp=list&maxresults=1000&prefix=${uriEnc(folder)}${marker ? `&marker=${uriEnc(marker)}` : ''}&${sas}`;
          const xml = await (await send(fetchImpl, url, {}, 'The container')).text();
          for (const m of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
            const key = tag(m[1], 'Name');
            const name = key.slice(folder.length);
            if (name && !name.includes('/')) out.push({ id: key, name, size: Number(tag(m[1], 'Content-Length')) });
          }
          marker = tag(xml, 'NextMarker');
        } while (marker && out.length < 5000);
        return out;
      },
      async download(id) { return (await send(fetchImpl, blobUrl(id), {}, 'The container')).blob(); },
      async browse(path = '', cursor = '') {
        const url = `${container}?restype=container&comp=list&maxresults=500&delimiter=%2F&prefix=${uriEnc(path)}${cursor ? `&marker=${uriEnc(cursor)}` : ''}&${sas}`;
        const xml = await (await send(fetchImpl, url, {}, 'The container')).text();
        return {
          folders: [...xml.matchAll(/<BlobPrefix>([\s\S]*?)<\/BlobPrefix>/g)].map((m) => tag(m[1], 'Name')).map((id) => ({ id, name: leaf(id) })),
          files: [...xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)]
            .map((m) => ({ id: tag(m[1], 'Name'), name: leaf(tag(m[1], 'Name')), size: Number(tag(m[1], 'Content-Length')), modified: tag(m[1], 'Last-Modified') })),
          next: tag(xml, 'NextMarker'),
        };
      },
      async put(name, blob) { return this.upsert(PREFIX, name, blob); },
      async get(id) { return this.download(id); },
      async url(id) { return blobUrl(id); },
      async remove(id) { await send(fetchImpl, blobUrl(id), { method: 'DELETE' }, 'The container'); },
    };
  }

  /* ---------- a folder or external drive on this computer ---------- */
  const supportsFolders = () => typeof root.showDirectoryPicker === 'function';
  function makeFolder({ handle, interactive = true, folderName = 'Kaizen Folio' }) {
    let dir = null;
    async function allowed() {
      let perm = await handle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted' && interactive) perm = await handle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') throw new VaultError('Allow this website to use the folder again.', 'auth');
    }
    async function opened() {
      if (dir) return dir;
      await allowed();
      dir = await handle.getDirectoryHandle(folderName, { create: true });
      return dir;
    }
    // Ids are paths inside the chosen folder, e.g. "2024/Sports day/IMG_1.jpg".
    async function walkTo(path) {
      await allowed();
      let d = handle;
      try { for (const part of path.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part); } catch { throw new VaultError('That folder was moved or renamed.', 'missing'); }
      return d;
    }
    return {
      async ensureFolder() { await opened(); return folderName; },
      async upsert(_folder, name, blob) {
        const fh = await (await opened()).getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(blob);
        await w.close();
        return { id: name };
      },
      async list() {
        const d = await opened();
        const out = [];
        for await (const [name, entry] of d.entries()) if (entry.kind === 'file') out.push({ id: name, name, size: (await entry.getFile()).size });
        return out;
      },
      async download(id) { return (await (await opened()).getFileHandle(id)).getFile(); },
      async browse(path = '') {
        const d = await walkTo(path);
        const folders = [];
        const files = [];
        for await (const [name, entry] of d.entries()) {
          if (name.startsWith('.')) continue;
          if (entry.kind === 'directory') { folders.push({ id: `${path}${name}/`, name }); continue; }
          const f = await entry.getFile();
          files.push({ id: `${path}${name}`, name, size: f.size, modified: new Date(f.lastModified).toISOString() });
        }
        const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
        return { folders: folders.sort(byName), files: files.sort(byName), next: '' };
      },
      async put(name, blob) { await this.upsert(null, name, blob); return { id: `${folderName}/${name}` }; },
      async get(id) {
        const cut = id.lastIndexOf('/');
        const d = await walkTo(id.slice(0, cut + 1));
        try { return await (await d.getFileHandle(id.slice(cut + 1))).getFile(); } catch { throw new VaultError('That file was moved, renamed or deleted.', 'missing'); }
      },
      async url() { return null; },
      async remove(id) { await (await opened()).removeEntry(id); },
    };
  }

  // Folder handles cannot live in localStorage; IndexedDB can keep them (and only on this device).
  function makeHandleStore(indexedDB = root.indexedDB, name = 'kaizen-vault') {
    const open = () => new Promise((res, rej) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('handles');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const run = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction('handles', mode); const out = fn(t.objectStore('handles')); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); }); };
    return { put: (id, h) => run('readwrite', (s) => s.put(h, id)), get: (id) => run('readonly', (s) => s.get(id)), del: (id) => run('readwrite', (s) => s.delete(id)) };
  }

  // A stable name for a storage, without any key in it. Saved with every linked file; the same storage always gives the same name.
  function sourceKey(kind, config, handleName) {
    if (kind === 'gdrive') return 'google-drive';
    if (kind === 's3') return `${new URL(config.endpoint).host}/${config.bucket}`;
    if (kind === 'azure') { const u = new URL(config.sasUrl); return `${u.host}${u.pathname.replace(/\/$/, '')}`; }
    return handleName || 'folder';
  }

  /* ---------- pick the right client for a saved storage ---------- */
  const KINDS = { gdrive: 'Google Drive', s3: 'S3-compatible bucket', azure: 'Azure Blob', folder: 'Folder on this computer' };
  async function open(item, { drive, silentDrive, silent = false, handles, fetchImpl } = {}) {
    const c = item.config || {};
    if (item.kind === 'gdrive') return silent ? silentDrive : drive;
    if (item.kind === 's3') return makeS3({ ...c, fetchImpl });
    if (item.kind === 'azure') return makeAzure({ ...c, fetchImpl });
    if (item.kind === 'folder') {
      const handle = handles && (await handles.get(item.id));
      if (!handle) throw new VaultError('This folder has to be chosen again on this device.', 'auth');
      return makeFolder({ handle, interactive: !silent });
    }
    throw new VaultError('Unknown kind of storage.', 'config');
  }

  const api = { S3_HOSTS, AZURE_HOSTS, KINDS, PREFIX, signV4, makeS3, makeAzure, makeFolder, makeHandleStore, sourceKey, supportsFolders, open };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Providers = api;
}(typeof self !== 'undefined' ? self : globalThis));
