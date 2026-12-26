'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Optional mirror of the data folder in a private Supabase Storage bucket, so the app can run on a host
// whose disk is wiped on every deploy (Render's free tier). The local disk stays the working copy:
//   - each upload is copied to the bucket before we answer "saved";
//   - a file missing locally is fetched back on demand;
//   - the SQLite database is snapshotted shortly after any change and restored on boot if the disk is empty;
//   - on a deployment the old and the new copy run side by side for a while. Before it reads the database, the new copy asks
//     the old one to save everything and stop accepting changes ("handover"), so nothing saved in between is lost.
// Without SUPABASE_URL and SUPABASE_SERVICE_KEY every method is a no-op, so local use and tests are unchanged.

const SNAPSHOT_DELAY_MS = 1_500; // a short pause, so a burst of edits becomes one upload
const SNAPSHOT_MAX_WAIT_MS = 8_000; // a long burst is still saved along the way
const DAILY_EVERY_MS = 10 * 60_000; // how often the day's backup copy is refreshed
const HOLD_MS = 120_000; // after a handover, changes are refused this long; if the new copy never came up, we carry on
const LIVE_KEY = 'db/live.json'; // which copy of the app is running now
const CHECK_REUSE_MS = 5 * 60_000;

function createStorage({ dataDir, env = process.env, fetchImpl = globalThis.fetch, restoreAttempts = 4, retryDelayMs = 3000, handoverTimeoutMs = 10_000, snapshotDelayMs = SNAPSHOT_DELAY_MS } = {}) {
  const base = (env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = env.SUPABASE_SERVICE_KEY || '';
  const bucket = env.SUPABASE_BUCKET || 'kaizen-folio';
  const enabled = Boolean(base && key);
  const uploadDir = path.join(dataDir, 'uploads');
  const dbFile = path.join(dataDir, 'ankur.db');

  const url = (k) => `${base}/storage/v1/object/${bucket}/${k.split('/').map(encodeURIComponent).join('/')}`;
  const auth = { Authorization: `Bearer ${key}`, apikey: key };

  async function upload(k, body, contentType) {
    const res = await fetchImpl(url(k), { method: 'POST', headers: { ...auth, 'Content-Type': contentType, 'x-upsert': 'true' }, body });
    if (!res.ok) throw new Error(`Storage upload of ${k} failed: ${res.status} ${await res.text().catch(() => '')}`);
  }
  // Resolves to a Buffer, or null when the object does not exist (Supabase answers 400 or 404 for that).
  async function download(k) {
    const res = await fetchImpl(url(k), { headers: auth });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const text = await res.text().catch(() => '');
    if (res.status === 404 || /not.?found/i.test(text)) return null;
    throw new Error(`Storage download of ${k} failed: ${res.status} ${text}`);
  }

  async function put(name) {
    if (!enabled) return;
    await upload(`uploads/${name}`, await fs.promises.readFile(path.join(uploadDir, name)), 'application/octet-stream');
  }
  async function ensureLocal(name) {
    if (!enabled) return;
    const file = path.join(uploadDir, name);
    if (fs.existsSync(file)) return;
    const data = await download(`uploads/${name}`);
    if (!data) return; // genuinely missing: the caller reports 404
    await fs.promises.mkdir(uploadDir, { recursive: true });
    await fs.promises.writeFile(file, data);
  }
  async function ensureLocalAll(names) {
    for (const n of names) await ensureLocal(n);
  }
  function remove(name) {
    if (!enabled) return;
    fetchImpl(url(`uploads/${name}`), { method: 'DELETE', headers: auth }).catch((err) => console.error('Storage delete failed:', err.message));
  }

  // On boot: if there is no local database, bring back the latest snapshot. A bucket with no snapshot means a
  // brand-new install. Any other failure must stop the boot: starting empty and then snapshotting would overwrite real data.
  // The download is retried a few times first: a project that was just restored from "paused" takes a minute to wake.
  async function downloadWithRetry(k) {
    let lastErr;
    for (let attempt = 1; attempt <= restoreAttempts; attempt++) {
      try { return await download(k); } catch (err) {
        lastErr = err;
        console.error(`Storage download of ${k} failed (attempt ${attempt} of ${restoreAttempts}): ${err.message}`);
        if (attempt < restoreAttempts) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
      }
    }
    const e = new Error(
      `Cannot reach Supabase storage, so the database cannot be restored and the app will not start empty. ` +
      `If the Supabase project "${base}" is paused, restore it in the Supabase dashboard, then redeploy on Render. ` +
      `Last error: ${lastErr.message}`
    );
    e.cause = lastErr;
    throw e;
  }
  async function restoreDb() {
    if (!enabled || fs.existsSync(dbFile)) return false;
    const data = await downloadWithRetry('db/ankur.db');
    if (!data) return false;
    await fs.promises.mkdir(dataDir, { recursive: true });
    await fs.promises.writeFile(dbFile, data);
    console.log(`Restored the database from storage (${data.length} bytes).`);
    return true;
  }

  // Used by GET /api/health: really read the snapshot from Supabase, which also counts as activity so the project is not paused.
  // The result is reused for a few minutes, because the endpoint is public and must not become a way to hammer Supabase.
  let lastCheck = null;
  function check() {
    if (!enabled) return Promise.resolve('off');
    if (!lastCheck || Date.now() - lastCheck.at > CHECK_REUSE_MS) {
      const result = download('db/ankur.db').then((data) => {
        if (!data) throw new Error('The database snapshot is missing from storage');
        return 'ok';
      });
      lastCheck = { at: Date.now(), result };
    }
    return lastCheck.result;
  }

  let timer = null;
  let running = null; // the upload in progress
  let dirty = false; // is there a change that is not in storage yet?
  let burstStart = 0;
  let failures = 0;
  let lastDaily = 0;
  async function snapshot(db) {
    if (!enabled) return;
    const tmp = path.join(dataDir, 'snapshot.tmp.db');
    fs.rmSync(tmp, { force: true });
    dirty = false; // anything written from here on sets it again
    try {
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const data = await fs.promises.readFile(tmp);
      await upload('db/ankur.db', data, 'application/octet-stream');
      if (Date.now() - lastDaily > DAILY_EVERY_MS) {
        await upload(`db/daily/${new Date().toISOString().slice(0, 10)}.db`, data, 'application/octet-stream'); // one backup per day
        lastDaily = Date.now();
      }
      failures = 0;
    } catch (err) { dirty = true; throw err; } finally { fs.rmSync(tmp, { force: true }); }
  }
  function arm(db, delay) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      burstStart = 0;
      if (running) return; // it looks at `dirty` again when it ends
      running = snapshot(db)
        .catch((err) => { failures++; console.error(`Database snapshot failed (will try again): ${err.message}`); })
        .finally(() => { running = null; if (dirty && !holding()) arm(db, failures ? Math.min(60_000, retryDelayMs * 2 ** (failures - 1)) : snapshotDelayMs); });
    }, delay);
    timer.unref?.();
  }
  // Debounced: a burst of edits becomes one snapshot, moments after the last one.
  function scheduleSnapshot(db) {
    if (!enabled) return;
    dirty = true;
    burstStart = burstStart || Date.now();
    arm(db, Math.max(0, Math.min(snapshotDelayMs, burstStart + SNAPSHOT_MAX_WAIT_MS - Date.now())));
  }
  // Save anything pending now, and make sure it arrived.
  async function saveNow(db, attempts = 3) {
    if (!enabled) return;
    clearTimeout(timer);
    timer = null;
    burstStart = 0;
    if (running) await running;
    for (let i = 1; dirty; i++) {
      try { await snapshot(db); } catch (err) {
        if (i >= attempts) throw err;
        await new Promise((r) => setTimeout(r, retryDelayMs / 3));
      }
    }
  }

  // ---- handover: a new copy of the app is about to take our place
  const self = enabled ? crypto.randomBytes(8).toString('hex') : '';
  const sign = (time) => crypto.createHmac('sha256', key).update(`handover:${time}`).digest('hex');
  let heldUntil = 0;
  const holding = () => heldUntil > Date.now();
  const release = () => { heldUntil = 0; };
  const readLive = async () => { const data = await download(LIVE_KEY); return data ? JSON.parse(data.toString('utf8')) : null; };
  const writeLive = (state) => upload(LIVE_KEY, Buffer.from(JSON.stringify({ id: self, state, at: new Date().toISOString() })), 'application/json');

  // New copy, before it reads the database: ask the running copy (still answering at our public address) to save and stop.
  // Nobody running (a first start, or waking from sleep) means nothing to wait for.
  async function takeOver(url) {
    if (!enabled || fs.existsSync(dbFile)) return 'not needed';
    let live = null;
    try { live = await readLive(); } catch (err) { console.warn('Could not see whether another copy is running:', err.message); }
    if (!url || !live || live.state !== 'running') return 'nobody running';
    try {
      const time = String(Date.now());
      const res = await fetchImpl(`${url.replace(/\/+$/, '')}/api/handover`, {
        method: 'POST', headers: { 'x-handover-time': time, 'x-handover-key': sign(time) }, signal: AbortSignal.timeout(handoverTimeoutMs),
      });
      if (res.ok) { console.log('The running copy saved everything and handed over.'); return 'handed over'; }
      console.warn(`The running copy did not hand over (${res.status}).`);
    } catch (err) { console.warn('The running copy did not answer:', err.message); }
    return 'no answer';
  }
  // Running copy: is this request really from our own new copy? Only a holder of the storage key can sign it.
  function mayHandOver(headers) {
    if (!enabled) return false;
    const time = String(headers['x-handover-time'] || '');
    const given = Buffer.from(String(headers['x-handover-key'] || ''));
    const want = Buffer.from(sign(time));
    return Math.abs(Date.now() - Number(time)) < 5 * 60_000 && given.length === want.length && crypto.timingSafeEqual(given, want);
  }
  const hold = () => { heldUntil = Date.now() + HOLD_MS; };
  const announce = () => (enabled ? writeLive('running').catch((err) => console.warn('Could not record that this copy is running:', err.message)) : Promise.resolve());

  // Called on shutdown (Render sends SIGTERM before sleeping or redeploying): save anything pending now.
  async function flush(db) {
    if (!enabled) return;
    let live = null;
    try { live = await readLive(); } catch { /* storage trouble: still try to save below */ }
    const replaced = live && live.state === 'running' && live.id !== self;
    if (replaced && (dirty || running)) {
      // A newer copy is live and owns the database now, so ours must not overwrite it. Keep ours beside it instead of losing it.
      clearTimeout(timer);
      if (running) await running;
      const tmp = path.join(dataDir, 'late.tmp.db');
      fs.rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      await upload(`db/late/${new Date().toISOString().replace(/[:.]/g, '-')}.db`, await fs.promises.readFile(tmp), 'application/octet-stream');
      console.warn('This copy was replaced while it still had changes; they are kept in db/late.');
      return;
    }
    await saveNow(db);
    if (!replaced) await writeLive('stopped').catch(() => {});
  }

  return { enabled, put, ensureLocal, ensureLocalAll, remove, restoreDb, check, snapshot, scheduleSnapshot, saveNow, flush, takeOver, mayHandOver, hold, release, holding, announce };
}

module.exports = { createStorage };
