'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { openDb, seedLadder, tx } = require('./db');
const { addSampleContent, removeSampleContent, refreshSamples, restoreSampleFile } = require('./demo-content');
const { streamExport, lightBundle } = require('./export');
const { createStorage } = require('./storage');
const CSP = require('./csp');

const catalog = require('./public/catalog');

// One catalog shared with the browser, so the server accepts exactly what the app offers.
const CATEGORIES = Object.keys(catalog.CATS);
const LEVELS = catalog.LEVELS.map(([k]) => k);
const SUBJECTS = catalog.SUBJECTS.map(([k]) => k);
const AUTHORSHIP = catalog.AUTHORSHIP.map(([k]) => k);
const QUALITIES = catalog.QUALITIES.map(([k]) => k);
const FEELINGS = catalog.FEELINGS.map(([k]) => k);
const EVENT_KINDS = catalog.EVENT_KINDS.map(([k]) => k);
const STAGES = catalog.ALL_STAGES; // every school system's stages (MOE, CBSE, IB, Cambridge)
const CURRICULA = catalog.CURRICULA.map(([k]) => k);
const GOAL_STATUS = catalog.GOAL_STATUS.map(([k]) => k);
const SESSION_DAYS = 90; // sliding: every visit renews it, so regular use never signs you out
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// "2026-02-30" matches the pattern but is not a day; round-trip through Date to be sure.
function isRealDate(v) {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const MIME_EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/heic': '.heic', 'image/heif': '.heif',
  'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/webm': '.weba', 'audio/ogg': '.ogg',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm',
  'application/pdf': '.pdf',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Field specs drive validation for the simple CRUD resources.
const RESOURCES = {
  // Goals on the pathway: PSLE -> secondary -> JC/poly -> university.
  goals: {
    table: 'goals',
    // Earlier stages first (in catalog order, university last), then open goals before achieved ones.
    order: `CASE stage ${STAGES.filter((k) => k !== 'university').map((k, i) => `WHEN '${k}' THEN ${i}`).join(' ')} ELSE 99 END, status = 'achieved', sort, id`,
    fields: {
      stage: { type: 'enum', values: STAGES, req: true },
      title: { type: 'str', max: 160, req: true },
      category: { type: 'enum', values: CATEGORIES },
      target: { type: 'str', max: 200 },
      due: { type: 'date' },
      status: { type: 'enum', values: GOAL_STATUS },
      notes: { type: 'str', max: 2000 },
      sort: { type: 'int' },
    },
  },
  activities: {
    table: 'activities',
    order: 'active DESC, name COLLATE NOCASE',
    fields: {
      name: { type: 'str', max: 120, req: true },
      category: { type: 'enum', values: CATEGORIES },
      schedule: { type: 'str', max: 200 },
      provider: { type: 'str', max: 120 },
      notes: { type: 'str', max: 2000 },
      active: { type: 'bool' },
    },
  },
  events: {
    table: 'events',
    order: 'date ASC, id ASC',
    fields: {
      title: { type: 'str', max: 160, req: true },
      date: { type: 'date', req: true },
      kind: { type: 'enum', values: EVENT_KINDS },
      location: { type: 'str', max: 160 },
      status: { type: 'enum', values: ['upcoming', 'done', 'skipped'] },
      result: { type: 'str', max: 300 },
      notes: { type: 'str', max: 2000 },
    },
  },
  ladder: {
    table: 'ladder',
    order: 'track COLLATE NOCASE, sort ASC, id ASC',
    fields: {
      track: { type: 'str', max: 80, req: true },
      level: { type: 'str', max: 80, req: true },
      status: { type: 'enum', values: ['planned', 'preparing', 'passed'] },
      date: { type: 'date' },
      score: { type: 'str', max: 120 },
      notes: { type: 'str', max: 2000 },
      sort: { type: 'int' },
    },
  },
};

const ENTRY_FIELDS = {
  title: { type: 'str', max: 160, req: true },
  category: { type: 'enum', values: CATEGORIES, req: true },
  date: { type: 'date', req: true },
  notes: { type: 'str', max: 5000 },
  level: { type: 'enum', values: LEVELS },
  result: { type: 'str', max: 120 },
  subject: { type: 'enum', values: SUBJECTS },
  score: { type: 'str', max: 40 },
  role: { type: 'str', max: 60 },
  authorship: { type: 'enum', values: AUTHORSHIP },
  qualities: { type: 'list', values: QUALITIES, maxItems: 4 },
  next_step: { type: 'str', max: 200 },
  next_done: { type: 'bool' },
};

const CHILD_FIELDS = {
  name: { type: 'str', max: 120, req: true },
  nickname: { type: 'str', max: 60 },
  dob: { type: 'date' },
  bio: { type: 'str', max: 2000 },
  psle_year: { type: 'int', min: 2000, max: 2100 },
  curriculum: { type: 'enum', values: CURRICULA },
};

// Returns an object of validated column values. With partial=true, only the
// fields present in the body are returned (used for updates).
function parseFields(spec, body, partial = false) {
  const out = {};
  for (const [key, rule] of Object.entries(spec)) {
    const present = body && body[key] !== undefined;
    if (!present) {
      if (rule.req && !partial) throw new HttpError(400, `${key} is required`);
      continue;
    }
    let v = body[key];
    if (rule.type === 'list') {
      // Accepts an array or a comma-separated string; stored as "a,b,c" (or NULL when empty).
      const items = [...new Set((Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean))];
      if (items.some((s) => !rule.values.includes(s))) throw new HttpError(400, `${key} is invalid`);
      if (rule.maxItems && items.length > rule.maxItems) throw new HttpError(400, `Pick up to ${rule.maxItems} ${key}`);
      out[key] = items.length ? items.join(',') : null;
      continue;
    }
    if (rule.type === 'bool') {
      out[key] = v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
      continue;
    }
    if (rule.type === 'int') {
      if (v === '' || v === null) {
        if (rule.req) throw new HttpError(400, `${key} is required`);
        out[key] = null;
        continue;
      }
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n)) throw new HttpError(400, `${key} must be a number`);
      if ((rule.min != null && n < rule.min) || (rule.max != null && n > rule.max)) throw new HttpError(400, `${key} is out of range`);
      out[key] = n;
      continue;
    }
    v = v == null ? '' : String(v).trim();
    if (v === '') {
      if (rule.req) throw new HttpError(400, `${key} is required`);
      out[key] = null;
      continue;
    }
    if (rule.type === 'date' && !isRealDate(v)) throw new HttpError(400, `${key} must be YYYY-MM-DD`);
    if (rule.type === 'enum' && !rule.values.includes(v)) throw new HttpError(400, `${key} is invalid`);
    if (rule.max && v.length > rule.max) throw new HttpError(400, `${key} is too long`);
    out[key] = v;
  }
  return out;
}

// Files that stay in the family's own storage: we keep only WHERE each one is (which storage, which file), never the bytes
// and never a key. `store` names the storage ("s3.eu-west-1.amazonaws.com/our-bucket"), so connecting the same storage on a
// new device is enough to find every file again.
const LINK_KINDS = ['gdrive', 's3', 'azure', 'folder'];
function parseRef(ref) {
  const { kind, store, id } = ref && typeof ref === 'object' ? ref : {};
  const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
  if (!LINK_KINDS.includes(kind) || !text(store, 300) || !text(id, 1100)) throw new HttpError(400, 'That file link is not valid');
  if (/[?#]|\/\//.test(store)) throw new HttpError(400, 'A storage name must not contain a link or key');
  return JSON.stringify({ kind, store, id });
}
function parseLinks(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { throw new HttpError(400, 'links is invalid'); } }
  if (!Array.isArray(list)) throw new HttpError(400, 'links is invalid');
  if (list.length > 100) throw new HttpError(400, 'Link up to 100 files at a time');
  return list.map((l) => {
    if (!l || !MIME_EXT[l.mime]) throw new HttpError(400, `Unsupported file type: ${l && l.mime}`);
    return { filename: '', originalname: String(l.original || ''), mimetype: l.mime, size: Math.max(0, Math.floor(Number(l.size)) || 0), ref: parseRef(l.ref) };
  });
}

function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
// The family's calendar day, not UTC: in Singapore, UTC is still "yesterday" until 8am.
// Uses the server's local time zone, so set TZ (e.g. TZ=Asia/Singapore) on the host.
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function createApp({ dataDir, cookieSecure = false, storage } = {}) {
  dataDir = dataDir || process.env.ANKUR_DATA_DIR || path.join(__dirname, 'data');
  storage = storage || createStorage({ dataDir });
  const uploadDir = path.join(dataDir, 'uploads');
  const db = openDb(dataDir);
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY) app.set('trust proxy', 1);

  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  {
    const { files, refreshed } = refreshSamples(db, uploadDir, tx);
    files.forEach((f) => fs.rm(path.join(uploadDir, f), { force: true }, () => {}));
    if (refreshed) console.log(`Sample moments updated to the latest set for ${refreshed} child${refreshed > 1 ? 'ren' : ''}.`);
  }
  const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

  // Any successful change schedules a database snapshot to storage (no-op unless Supabase is configured).
  // While a new version is taking over, changes are refused for a few seconds; the app waits and sends them again (see api() in app.js).
  let writing = 0;
  app.use((req, res, next) => {
    if (/^(GET|HEAD|OPTIONS)$/.test(req.method) || req.path === '/api/handover') return next();
    if (storage.holding?.()) {
      res.setHeader('Retry-After', '3');
      return res.status(503).json({ error: 'A new version is starting. Please try again in a few seconds.' });
    }
    writing++;
    let open = true;
    const done = () => { if (open) { open = false; writing--; } };
    res.on('finish', () => { if (res.statusCode < 400) storage.scheduleSnapshot(db); done(); });
    res.on('close', done);
    next();
  });
  // Resolves when every change that has already started is finished (or after a while, so one stuck upload cannot block a deployment).
  const writesDone = async (ms = 8000) => { for (const end = Date.now() + ms; writing > 0 && Date.now() < end;) await new Promise((r) => setTimeout(r, 50)); };
  // The new version calls this before it reads the database: finish what is under way, save it, and accept no more changes here.
  app.post('/api/handover', async (req, res) => {
    if (!storage.mayHandOver?.(req.headers)) throw new HttpError(404, 'Not found');
    storage.hold();
    try {
      await writesDone();
      await storage.saveNow(db);
    } catch (err) { storage.release(); throw err; }
    res.json({ ok: true });
  });

  // ---- security headers: this is a private app, keep it out of search engines and frames
  app.use((req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', CSP);
    next();
  });
  // Public health check, called by .github/workflows/supabase-keepalive.yml. Says only whether storage works; details go to the log.
  app.get('/api/health', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json({ ok: true, storage: await storage.check() });
    } catch (err) {
      console.error('Health check failed:', err.message);
      res.status(503).json({ ok: false, storage: 'error' });
    }
  });
  app.use(express.json({ limit: '200kb' }));

  // ---- sessions
  const sessionCookie = (token, maxAge) =>
    `ankur_sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${cookieSecure ? '; Secure' : ''}`;
  function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const maxAge = SESSION_DAYS * 86400;
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256(token), userId, Date.now() + maxAge * 1000);
    res.setHeader('Set-Cookie', sessionCookie(token, maxAge));
  }
  function endSession(req, res) {
    const token = getCookie(req, 'ankur_sid');
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    res.setHeader('Set-Cookie', `ankur_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecure ? '; Secure' : ''}`);
  }
  app.use((req, res, next) => {
    const token = getCookie(req, 'ankur_sid');
    req.user = null;
    if (token) {
      const row = db.prepare(
        `SELECT u.id, u.name, u.email, u.role, u.child_id, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`
      ).get(sha256(token), Date.now());
      if (row) {
        const { expires_at: expiresAt, ...user } = row;
        req.user = user;
        // Sliding session: renew once a day of use, so you stay signed in as long as you keep coming back.
        if (expiresAt - Date.now() < (SESSION_DAYS - 1) * 864e5) {
          db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(Date.now() + SESSION_DAYS * 864e5, sha256(token));
          res.setHeader('Set-Cookie', sessionCookie(token, SESSION_DAYS * 86400));
        }
      }
    }
    next();
  });
  const requireAuth = (req, res, next) => (req.user ? next() : next(new HttpError(401, 'Please sign in')));
  const requireParent = (req, res, next) => {
    if (!req.user) return next(new HttpError(401, 'Please sign in'));
    if (req.user.role !== 'parent') return next(new HttpError(403, 'Parents only'));
    next();
  };

  // ---- login throttling (in memory), by IP *and* by account. Per-IP alone is not enough: behind a proxy
  // without TRUST_PROXY every visitor shares one IP, and a kid's short password could be guessed from many IPs.
  const attempts = new Map();
  function throttle(key) {
    const now = Date.now();
    if (attempts.size > 1000) for (const [k, r] of attempts) if (r.reset < now) attempts.delete(k);
    const rec = attempts.get(key);
    if (!rec || rec.reset < now) { attempts.set(key, { count: 0, reset: now + 15 * 60 * 1000 }); return attempts.get(key); }
    return rec;
  }

  const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const cleanEmail = (v) => String(v || '').trim().toLowerCase();
  function checkCreds({ name, email, password }) {
    name = String(name || '').trim();
    email = cleanEmail(email);
    if (!name || name.length > 80) throw new HttpError(400, 'Name is required');
    // The sign-in name can be an email or a simple username (letters, numbers, . _ -).
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !/^[a-z0-9._-]{3,40}$/.test(email)) throw new HttpError(400, 'Use an email, or a simple username (3+ letters or numbers, no spaces)');
    if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
    return { name, email };
  }

  // ---- auth routes
  app.get('/api/me', (req, res) => {
    res.json({ user: req.user, needsSetup: userCount() === 0 });
  });

  app.post('/api/setup', (req, res) => {
    const { name, email } = checkCreds(req.body);
    const hash = bcrypt.hashSync(req.body.password, 10);
    const childName = String(req.body.childName || '').trim();
    if (!childName) throw new HttpError(400, 'Child name is required');
    const child = parseFields(CHILD_FIELDS, { name: childName, dob: req.body.childDob });
    const userId = tx(db, () => {
      if (userCount() > 0) throw new HttpError(403, 'Setup is already complete');
      const u = db.prepare('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)')
        .run(name, email, hash, 'parent');
      const c = db.prepare('INSERT INTO children (name, dob) VALUES (?, ?)').run(child.name, child.dob ?? null);
      seedLadder(db, Number(c.lastInsertRowid));
      return Number(u.lastInsertRowid);
    });
    startSession(res, userId);
    res.status(201).json({ user: { id: userId, name, email, role: 'parent' } });
  });

  app.post('/api/login', (req, res) => {
    const email = cleanEmail(req.body.email);
    const byIp = throttle(`ip:${req.ip}`);
    const byAccount = throttle(`acct:${email}`);
    if (byIp.count >= 10 || byAccount.count >= 10) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const ok = bcrypt.compareSync(String(req.body.password || ''), user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) { byIp.count++; byAccount.count++; throw new HttpError(401, 'Wrong email or password'); }
    attempts.delete(`acct:${email}`); attempts.delete(`ip:${req.ip}`);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    startSession(res, user.id);
    res.json({ user: { id: user.id, name: user.name, email: user.email, role: user.role, child_id: user.child_id } });
  });

  app.post('/api/logout', (req, res) => { endSession(req, res); res.json({ ok: true }); });

  app.post('/api/me/password', requireAuth, (req, res) => {
    const { current, next: nextPw } = req.body || {};
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!bcrypt.compareSync(String(current || ''), row.password_hash)) throw new HttpError(400, 'Current password is wrong');
    if (typeof nextPw !== 'string' || nextPw.length < 8) throw new HttpError(400, 'New password must be at least 8 characters');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(nextPw, 10), req.user.id);
    // A new password signs out every other device; this one stays signed in.
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(req.user.id, sha256(getCookie(req, 'ankur_sid') || ''));
    res.json({ ok: true });
  });

  // ---- family accounts (parents manage who can view)
  app.get('/api/users', requireParent, (req, res) => {
    res.json(db.prepare('SELECT id, name, email, role, child_id, created_at FROM users ORDER BY id').all());
  });
  app.post('/api/users', requireParent, (req, res) => {
    const role = ['parent', 'family', 'child'].includes(req.body.role) ? req.body.role : 'family';
    let name, email, childId = null;
    if (role === 'child') {
      // Kids sign in with a simple username and a short password set by a parent.
      name = String(req.body.name || '').trim();
      email = String(req.body.email || '').trim().toLowerCase();
      if (!name || name.length > 80) throw new HttpError(400, 'Name is required');
      if (!/^[a-z0-9._-]{3,30}$/.test(email)) throw new HttpError(400, 'Username: 3–30 letters or numbers, no spaces');
      if (typeof req.body.password !== 'string' || req.body.password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
      childId = Number(req.body.childId);
      if (!getChild(childId)) throw new HttpError(400, 'Choose which child this login is for');
    } else {
      ({ name, email } = checkCreds(req.body));
    }
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'That email or username is already taken');
    const r = db.prepare('INSERT INTO users (name, email, password_hash, role, child_id) VALUES (?, ?, ?, ?, ?)')
      .run(name, email, bcrypt.hashSync(req.body.password, 10), role, childId);
    res.status(201).json({ id: Number(r.lastInsertRowid), name, email, role, child_id: childId });
  });
  app.delete('/api/users/:id', requireParent, (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) throw new HttpError(400, "You can't remove yourself");
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // ---- children
  const getChild = (id) => db.prepare('SELECT * FROM children WHERE id = ?').get(Number(id));
  function childParam(req, res, next) {
    const child = getChild(req.params.cid);
    if (!child) return next(new HttpError(404, 'Child not found'));
    if (req.user && req.user.role === 'child' && req.user.child_id !== child.id) return next(new HttpError(403, 'Not your profile'));
    req.child = child;
    next();
  }
  app.get('/api/children', requireAuth, (req, res) => {
    if (req.user.role === 'child') return res.json(db.prepare('SELECT * FROM children WHERE id = ?').all(req.user.child_id));
    res.json(db.prepare('SELECT * FROM children ORDER BY id').all());
  });
  app.post('/api/children', requireParent, (req, res) => {
    const v = parseFields(CHILD_FIELDS, req.body);
    const id = tx(db, () => {
      const r = db.prepare('INSERT INTO children (name, nickname, dob, bio, psle_year, curriculum) VALUES (?, ?, ?, ?, ?, ?)')
        .run(v.name, v.nickname ?? null, v.dob ?? null, v.bio ?? null, v.psle_year ?? null, v.curriculum ?? 'moe');
      seedLadder(db, Number(r.lastInsertRowid));
      return Number(r.lastInsertRowid);
    });
    res.status(201).json(getChild(id));
  });
  app.put('/api/children/:cid', requireParent, childParam, (req, res) => {
    const v = parseFields(CHILD_FIELDS, req.body, true);
    updateRow('children', req.child.id, v);
    res.json(getChild(req.child.id));
  });

  function updateRow(table, id, values) {
    const keys = Object.keys(values);
    if (!keys.length) return;
    db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => values[k]), id);
  }

  // ---- uploads
  const diskStorage = multer.diskStorage({
    destination: uploadDir,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (MIME_EXT[file.mimetype] || '')),
  });
  const upload = multer({
    storage: diskStorage,
    limits: { fileSize: 80 * 1024 * 1024, files: 8 },
    fileFilter: (req, file, cb) =>
      MIME_EXT[file.mimetype] ? cb(null, true) : cb(new HttpError(400, `Unsupported file type: ${file.mimetype}`)),
  });
  const removeFile = (name) => { if (!name) return; /* linked: the original belongs to the family */ fs.rm(path.join(uploadDir, name), { force: true }, () => {}); storage.remove(name); };
  const discard = (files) => (files || []).forEach((f) => removeFile(f.filename));
  // Copy fresh uploads to storage before answering, so "saved" means saved even if the host's disk is wiped next.
  const mirror = async (req, res, next) => {
    const files = req.files || (req.file ? [req.file] : []);
    try { for (const f of files) await storage.put(f.filename); }
    catch (err) { console.error(err.message); discard(files); return next(new HttpError(502, 'Could not save the file. Please try again.')); }
    next();
  };
  // Sample pictures ship with the app and are not copied to storage, so after a deployment they are put back from the app itself.
  const ensureFile = async (file, sample) => {
    await storage.ensureLocal(file);
    if (sample && !fs.existsSync(path.join(uploadDir, file))) restoreSampleFile(uploadDir, file, sample);
  };
  const sendStored = (res, next, file, sample) =>
    ensureFile(file, sample)
      .then(() => res.sendFile(path.join(uploadDir, file), (err) => { if (err) next(err.status ? new HttpError(err.status, 'File missing') : err); }))
      .catch(next);
  function saveMedia(entryId, files) {
    const ins = db.prepare('INSERT INTO media (entry_id, file, original, mime, size, ref) VALUES (?, ?, ?, ?, ?, ?)');
    for (const f of files || []) {
      ins.run(entryId, f.filename, String(f.originalname || '').slice(0, 200), f.mimetype, f.size, f.ref || null);
    }
  }
  const mediaFor = (entryIds) => {
    if (!entryIds.length) return new Map();
    const rows = db.prepare(
      `SELECT id, entry_id, original, mime, size, ref FROM media WHERE entry_id IN (${entryIds.map(() => '?').join(',')}) ORDER BY id`
    ).all(...entryIds);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.entry_id)) map.set(r.entry_id, []);
      map.get(r.entry_id).push({ id: r.id, original: r.original, mime: r.mime, size: r.size, ref: r.ref ? JSON.parse(r.ref) : null });
    }
    return map;
  };
  // Cheers: short notes from family on a moment (the "family voice"). Returned with each entry.
  const cheersFor = (entryIds) => {
    const map = new Map();
    if (!entryIds.length) return map;
    const rows = db.prepare(
      `SELECT c.id, c.entry_id, c.user_id, c.body, c.created_at, u.name FROM cheers c LEFT JOIN users u ON u.id = c.user_id
       WHERE c.entry_id IN (${entryIds.map(() => '?').join(',')}) ORDER BY c.id`
    ).all(...entryIds);
    for (const r of rows) {
      if (!map.has(r.entry_id)) map.set(r.entry_id, []);
      map.get(r.entry_id).push({ id: r.id, user_id: r.user_id, name: r.name || 'Family', body: r.body, created_at: r.created_at });
    }
    return map;
  };
  const withExtras = (rows) => {
    const ids = rows.map((r) => r.id);
    const media = mediaFor(ids);
    const cheers = cheersFor(ids);
    return rows.map((r) => ({ ...r, media: media.get(r.id) || [], cheers: cheers.get(r.id) || [] }));
  };
  const entryWithMedia = (id) => {
    const e = db.prepare('SELECT * FROM entries WHERE id = ?').get(id);
    return e ? withExtras([e])[0] : null;
  };

  // ---- portfolio entries
  app.get('/api/children/:cid/entries', requireAuth, childParam, (req, res) => {
    const cat = req.query.category;
    const rows = cat && CATEGORIES.includes(cat)
      ? db.prepare('SELECT * FROM entries WHERE child_id = ? AND category = ? ORDER BY date DESC, id DESC').all(req.child.id, cat)
      : db.prepare('SELECT * FROM entries WHERE child_id = ? ORDER BY date DESC, id DESC').all(req.child.id);
    res.json(withExtras(rows));
  });

  app.post('/api/children/:cid/entries', requireParent, childParam, upload.array('files', 8), mirror, (req, res) => {
    try {
      const v = parseFields(ENTRY_FIELDS, req.body);
      const links = parseLinks(req.body.links);
      const id = tx(db, () => {
        // Columns come from ENTRY_FIELDS (validated above), so a new field can't be silently dropped here.
        const cols = ['child_id', 'created_by', ...Object.keys(v)];
        const r = db.prepare(`INSERT INTO entries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
          .run(req.child.id, req.user.id, ...Object.values(v));
        saveMedia(Number(r.lastInsertRowid), [...(req.files || []), ...links]);
        return Number(r.lastInsertRowid);
      });
      res.status(201).json(entryWithMedia(id));
    } catch (err) { discard(req.files); throw err; }
  });

  const entryParam = (req, res, next) => {
    const e = db.prepare('SELECT * FROM entries WHERE id = ?').get(Number(req.params.id));
    if (!e) return next(new HttpError(404, 'Entry not found'));
    req.entry = e;
    next();
  };
  app.put('/api/entries/:id', requireParent, entryParam, (req, res) => {
    updateRow('entries', req.entry.id, parseFields(ENTRY_FIELDS, req.body, true));
    res.json(entryWithMedia(req.entry.id));
  });
  // The child's own words and feeling about a moment. The one place a kid login can write text,
  // and only on their own moments. Parents can fill it in too (e.g. typing what she said aloud).
  const ownMomentOnly = (req) => {
    if (req.user.role === 'family') throw new HttpError(403, 'Only the child or a parent can write this');
    if (req.user.role === 'child' && req.user.child_id !== req.entry.child_id) throw new HttpError(403, 'Not your moment');
  };
  app.put('/api/entries/:id/words', requireAuth, entryParam, (req, res) => {
    ownMomentOnly(req);
    const v = parseFields({ kid_words: { type: 'str', max: 500 }, kid_feeling: { type: 'enum', values: FEELINGS } },
      { kid_words: req.body.words ?? '', kid_feeling: req.body.feeling ?? '' });
    updateRow('entries', req.entry.id, v);
    res.json(entryWithMedia(req.entry.id));
  });

  // Family cheers: parents and family members can leave a short note; a kid reads them (but doesn't post).
  app.post('/api/entries/:id/cheers', requireAuth, entryParam, (req, res) => {
    if (req.user.role === 'child') throw new HttpError(403, 'Cheers are from family — add your own words instead');
    const body = String(req.body.body || '').trim();
    if (!body) throw new HttpError(400, 'Write a short cheer');
    if (body.length > 280) throw new HttpError(400, 'Keep it short (280 letters)');
    if (db.prepare('SELECT COUNT(*) AS n FROM cheers WHERE entry_id = ?').get(req.entry.id).n >= 50) throw new HttpError(400, 'That moment has plenty of cheers');
    db.prepare('INSERT INTO cheers (entry_id, user_id, body) VALUES (?, ?, ?)').run(req.entry.id, req.user.id, body);
    res.status(201).json(entryWithMedia(req.entry.id));
  });
  app.delete('/api/cheers/:id', requireAuth, (req, res) => {
    const c = db.prepare('SELECT * FROM cheers WHERE id = ?').get(Number(req.params.id));
    if (!c) throw new HttpError(404, 'Not found');
    // Your own cheer, or any cheer if you're a parent (parents moderate).
    if (c.user_id !== req.user.id && req.user.role !== 'parent') throw new HttpError(403, 'You can only remove your own cheers');
    db.prepare('DELETE FROM cheers WHERE id = ?').run(c.id);
    res.json(entryWithMedia(c.entry_id));
  });

  app.post('/api/entries/:id/media', requireParent, entryParam, upload.array('files', 8), mirror, (req, res) => {
    try { const all = [...(req.files || []), ...parseLinks(req.body && req.body.links)]; tx(db, () => saveMedia(req.entry.id, all)); } catch (err) { discard(req.files); throw err; }
    res.status(201).json(entryWithMedia(req.entry.id));
  });
  app.delete('/api/entries/:id', requireParent, entryParam, (req, res) => {
    const files = db.prepare('SELECT file FROM media WHERE entry_id = ?').all(req.entry.id);
    db.prepare('DELETE FROM entries WHERE id = ?').run(req.entry.id);
    files.forEach((f) => removeFile(f.file));
    res.json({ ok: true });
  });
  app.delete('/api/media/:id', requireParent, (req, res) => {
    const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
    if (!m) throw new HttpError(404, 'File not found');
    db.prepare('DELETE FROM media WHERE id = ?').run(m.id);
    removeFile(m.file);
    res.json({ ok: true });
  });

  // "This file now lives in my own storage": keep the link, drop our copy. The browser calls this only after it has
  // uploaded the file and checked that the copy is really there.
  app.post('/api/media/:id/link', requireParent, (req, res) => {
    const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
    if (!m) throw new HttpError(404, 'File not found');
    db.prepare("UPDATE media SET ref = ?, file = '' WHERE id = ?").run(parseRef(req.body.ref), m.id);
    removeFile(m.file);
    res.json(entryWithMedia(m.entry_id));
  });

  // Media is only ever served to signed-in users — never from a public static path.
  app.get('/media/:id', requireAuth, (req, res, next) => {
    const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
    if (!m) return next(new HttpError(404, 'File not found'));
    const owner = db.prepare('SELECT child_id, is_sample FROM entries WHERE id = ?').get(m.entry_id);
    if (req.user.role === 'child' && (!owner || owner.child_id !== req.user.child_id)) return next(new HttpError(403, 'Not your file'));
    if (!m.file) return next(new HttpError(409, 'This file is kept in your own storage'));
    res.setHeader('Content-Type', m.mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(m.original || 'file')}`);
    sendStored(res, next, m.file, owner && owner.is_sample ? m.original : null);
  });

  // ---- parent-only resources: activities, events, exam ladder
  for (const [name, spec] of Object.entries(RESOURCES)) {
    app.get(`/api/children/:cid/${name}`, requireParent, childParam, (req, res) => {
      res.json(db.prepare(`SELECT * FROM ${spec.table} WHERE child_id = ? ORDER BY ${spec.order}`).all(req.child.id));
    });
    app.post(`/api/children/:cid/${name}`, requireParent, childParam, (req, res) => {
      const v = parseFields(spec.fields, req.body);
      const cols = ['child_id', ...Object.keys(v)];
      const r = db.prepare(`INSERT INTO ${spec.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(req.child.id, ...Object.values(v));
      res.status(201).json(db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).get(Number(r.lastInsertRowid)));
    });
    app.put(`/api/${name}/:id`, requireParent, (req, res) => {
      const row = db.prepare(`SELECT id FROM ${spec.table} WHERE id = ?`).get(Number(req.params.id));
      if (!row) throw new HttpError(404, 'Not found');
      updateRow(spec.table, row.id, parseFields(spec.fields, req.body, true));
      res.json(db.prepare(`SELECT * FROM ${spec.table} WHERE id = ?`).get(row.id));
    });
    app.delete(`/api/${name}/:id`, requireParent, (req, res) => {
      db.prepare(`DELETE FROM ${spec.table} WHERE id = ?`).run(Number(req.params.id));
      res.json({ ok: true });
    });
  }

  // ---- Buddy: a few safe, read-only facts the kid-mode helper talks about. No free text in or out.
  app.get('/api/children/:cid/buddy', requireAuth, childParam, (req, res) => {
    const cid = req.child.id;
    const withThumb = (e) => {
      if (!e) return null;
      const m = db.prepare("SELECT id FROM media WHERE entry_id = ? AND mime LIKE 'image/%' AND file != '' ORDER BY id LIMIT 1").get(e.id);
      return { id: e.id, title: e.title, category: e.category, date: e.date, imageId: m ? m.id : null };
    };
    const counts = {};
    for (const r of db.prepare('SELECT category, COUNT(*) AS n FROM entries WHERE child_id = ? GROUP BY category').all(cid)) counts[r.category] = r.n;
    const today = localDay();
    const qualities = {};
    for (const r of db.prepare('SELECT qualities FROM entries WHERE child_id = ? AND qualities IS NOT NULL').all(cid)) {
      for (const q of r.qualities.split(',')) qualities[q] = (qualities[q] || 0) + 1;
    }
    res.json({
      qualities,
      name: req.child.nickname || req.child.name,
      total: Object.values(counts).reduce((a, b) => a + b, 0),
      counts,
      latest: withThumb(db.prepare('SELECT * FROM entries WHERE child_id = ? ORDER BY date DESC, id DESC LIMIT 1').get(cid)),
      remember: withThumb(db.prepare('SELECT * FROM entries WHERE child_id = ? ORDER BY RANDOM() LIMIT 1').get(cid)),
      nextEvent: db.prepare("SELECT title, date, kind FROM events WHERE child_id = ? AND status = 'upcoming' AND date >= ? ORDER BY date LIMIT 1").get(cid, today) || null,
      lastPassed: db.prepare("SELECT track, level, score FROM ladder WHERE child_id = ? AND status = 'passed' ORDER BY (date IS NULL), date DESC, id DESC LIMIT 1").get(cid) || null,
    });
  });

  // ---- Buddy pictures: parents upload a few pictures, the child picks one as their Buddy.
  // Private like every photo here: served only to signed-in family, and a kid only sees their own.
  const BUDDY_MIME = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
  const BUILTIN_BUDDIES = [-1, -2, -3]; // Zen friends drawn in the app: panda, dragon, cat
  const buddyUpload = multer({
    storage: multer.diskStorage({ destination: uploadDir, filename: (req, file, cb) => cb(null, 'buddy-' + crypto.randomBytes(16).toString('hex') + BUDDY_MIME[file.mimetype]) }),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => (BUDDY_MIME[file.mimetype] ? cb(null, true) : cb(new HttpError(400, 'Use a JPG, PNG, GIF or WebP picture'))),
  });
  const buddiesOf = (cid) => db.prepare('SELECT id, name FROM buddies WHERE child_id = ? ORDER BY id').all(cid);
  app.get('/api/children/:cid/buddies', requireAuth, childParam, (req, res) => {
    res.json({ chosen: req.child.buddy_id ?? null, buddies: buddiesOf(req.child.id) });
  });
  app.post('/api/children/:cid/buddies', requireParent, childParam, buddyUpload.single('picture'), mirror, (req, res) => {
    try {
      if (!req.file) throw new HttpError(400, 'Choose a picture');
      const name = String(req.body.name || '').trim();
      if (!name || name.length > 40) throw new HttpError(400, 'Give the buddy a name (up to 40 letters)');
      if (buddiesOf(req.child.id).length >= 12) throw new HttpError(400, 'That’s plenty of buddies — remove one first');
      const r = db.prepare('INSERT INTO buddies (child_id, name, file, mime) VALUES (?, ?, ?, ?)').run(req.child.id, name, req.file.filename, req.file.mimetype);
      res.status(201).json({ id: Number(r.lastInsertRowid), name });
    } catch (err) { discard(req.file ? [req.file] : []); throw err; }
  });
  app.delete('/api/buddies/:id', requireParent, (req, res) => {
    const b = db.prepare('SELECT * FROM buddies WHERE id = ?').get(Number(req.params.id));
    if (!b) throw new HttpError(404, 'Not found');
    tx(db, () => {
      db.prepare('UPDATE children SET buddy_id = NULL WHERE buddy_id = ?').run(b.id);
      db.prepare('DELETE FROM buddies WHERE id = ?').run(b.id);
    });
    removeFile(b.file);
    res.json({ ok: true });
  });
  // The one thing a kid can change: which buddy they want. Parents can set it too; family can't.
  app.put('/api/children/:cid/buddy', requireAuth, childParam, (req, res) => {
    if (req.user.role === 'family') throw new HttpError(403, 'Only the child or a parent can choose');
    const id = req.body.buddyId == null ? null : Number(req.body.buddyId);
    // Negative ids are the built-in Zen friends (-1 panda, -2 dragon, -3 cat); positive ids are pictures a parent uploaded.
    if (id !== null && !BUILTIN_BUDDIES.includes(id) && !db.prepare('SELECT 1 FROM buddies WHERE id = ? AND child_id = ?').get(id, req.child.id)) throw new HttpError(400, 'Unknown buddy');
    db.prepare('UPDATE children SET buddy_id = ? WHERE id = ?').run(id, req.child.id);
    res.json({ chosen: id });
  });
  app.get('/buddy-pic/:id', requireAuth, (req, res, next) => {
    const b = db.prepare('SELECT * FROM buddies WHERE id = ?').get(Number(req.params.id));
    if (!b) return next(new HttpError(404, 'Not found'));
    if (req.user.role === 'child' && req.user.child_id !== b.child_id) return next(new HttpError(403, 'Not yours'));
    res.setHeader('Content-Type', b.mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    sendStored(res, next, b.file);
  });

  // ---- sample moments: try the app with fictional content, remove it with one tap
  app.post('/api/children/:cid/samples', requireParent, childParam, (req, res) => {
    const have = db.prepare('SELECT COUNT(*) AS n FROM entries WHERE child_id = ? AND is_sample = 1').get(req.child.id).n;
    if (have) throw new HttpError(409, 'Sample moments are already loaded');
    tx(db, () => addSampleContent(db, uploadDir, req.child.id, req.user.id));
    res.status(201).json({ ok: true });
  });
  app.delete('/api/children/:cid/samples', requireParent, childParam, (req, res) => {
    const files = tx(db, () => removeSampleContent(db, req.child.id));
    files.forEach(removeFile);
    res.json({ ok: true });
  });

  // ---- "Download everything": a ZIP the family owns (JSON + original files + an offline index.html)
  app.get('/api/export', requireParent, async (req, res, next) => {
    try {
      const rows = db.prepare("SELECT m.file, CASE WHEN e.is_sample = 1 THEN m.original END AS sample FROM media m JOIN entries e ON e.id = m.entry_id WHERE m.file != '' UNION SELECT file, NULL FROM buddies").all();
      for (const r of rows) await ensureFile(r.file, r.sample);
      await streamExport(res, db, uploadDir, catalog);
    }
    catch (err) { if (res.headersSent) res.destroy(err); else next(err); }
  });

  // ---- "Your own storage": settings for saving a copy to the family's own Google Drive (the browser does the uploading)
  app.get('/api/vault-config', (req, res) => res.json({
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    googleApiKey: process.env.GOOGLE_API_KEY || '', // public browser key, only for Google's file picker
    googleAppId: process.env.GOOGLE_APP_ID || '', // the Google Cloud project number
  }));
  app.get('/api/export/light', requireParent, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ files: lightBundle(db, catalog) });
  });

  // ---- dashboard summary
  app.get('/api/children/:cid/summary', requireParent, childParam, (req, res) => {
    const cid = req.child.id;
    const counts = {};
    for (const r of db.prepare('SELECT category, COUNT(*) AS n FROM entries WHERE child_id = ? GROUP BY category').all(cid)) counts[r.category] = r.n;
    res.json({
      entries: Object.values(counts).reduce((a, b) => a + b, 0),
      counts,
      media: db.prepare('SELECT COUNT(*) AS n FROM media m JOIN entries e ON e.id = m.entry_id WHERE e.child_id = ?').get(cid).n,
      activeActivities: db.prepare('SELECT COUNT(*) AS n FROM activities WHERE child_id = ? AND active = 1').get(cid).n,
      upcomingEvents: db.prepare("SELECT COUNT(*) AS n FROM events WHERE child_id = ? AND status = 'upcoming'").get(cid).n,
      examsPassed: db.prepare("SELECT COUNT(*) AS n FROM ladder WHERE child_id = ? AND status = 'passed'").get(cid).n,
      samples: db.prepare('SELECT COUNT(*) AS n FROM entries WHERE child_id = ? AND is_sample = 1').get(cid).n,
    });
  });

  // ---- static app + errors
  app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  app.use('/api', (req, res, next) => next(new HttpError(404, 'Not found')));
  app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', extensions: ['html'] }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = err.status || 500;
    let message = err.message;
    if (err instanceof multer.MulterError) {
      status = 400;
      message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (80 MB max)' : err.message;
    } else if (err.type === 'entity.parse.failed') {
      status = 400; message = 'Bad request';
    } else if (status >= 500) {
      console.error(err);
      message = 'Something went wrong';
    }
    if (req.path.startsWith('/api') || req.path.startsWith('/media') || req.path.startsWith('/buddy-pic')) return res.status(status).json({ error: message });
    res.status(status).type('text/plain').send(message);
  });

  app.locals.db = db;
  app.locals.storage = storage;
  app.locals.writesDone = writesDone;
  return app;
}

module.exports = { createApp };

if (require.main === module) {
  (async () => {
    const dataDir = process.env.ANKUR_DATA_DIR || path.join(__dirname, 'data');
    const storage = createStorage({ dataDir });
    // Render keeps the old version running while this one starts: let it save and stop taking changes before we read the database.
    await storage.takeOver(process.env.RENDER_EXTERNAL_URL || process.env.APP_URL);
    await storage.restoreDb(); // before the database is opened; throws (and stops the boot) rather than start empty over real data
    const port = Number(process.env.PORT) || 3000;
    const app = createApp({ dataDir, cookieSecure: process.env.COOKIE_SECURE === '1', storage });
    const server = app.listen(port, (err) => {
      if (err) { console.error(`Cannot listen on port ${port}:`, err.message); process.exit(1); } // never run half-started next to a working copy
      console.log(`Kaizen Folio is growing on http://localhost:${port}`);
      storage.announce();
    });
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      server.close();
      try { await app.locals.writesDone(); await storage.flush(app.locals.db); } catch (err) { console.error('Could not save before stopping:', err.message); }
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  })().catch((err) => { console.error(err); process.exit(1); });
}
