'use strict';
// End to end, with real server processes: eleven made-up families use the app as parent, family and child,
// then new versions are deployed the way Render's free plan does it (an empty disk, and the new copy starts
// while the old one still answers). Nothing may be missing afterwards.
// Supabase Storage is played by a small in-memory server, so this needs no account and no network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Boys and girls, 5 to 17, four school systems, eleven universities. None of them is a real child.
const CHILDREN = [
  { key: 'aarav', name: 'Aarav Nair', dob: '2021-06-14', curriculum: 'moe', family: 'Ammamma',
    study: 'Marine biology', university: 'National University of Singapore', goal: ['psle', 'Read one picture book every night'],
    moments: [
      { category: 'art', title: 'First dinosaur drawing', authorship: 'own', files: ['png'] },
      { category: 'swimming', title: 'Floated on his own', next_step: 'Float for ten seconds', files: ['jpg', 'mp4'] },
    ] },
  { key: 'diya', name: 'Diya Krishnan', dob: '2019-03-02', curriculum: 'cbse', family: 'Paati',
    study: 'Data science', university: 'Indian Institute of Technology Madras', goal: ['cbse10', 'Dance debut on stage by 15'],
    moments: [
      { category: 'dance', title: 'First Bharatanatyam stage show', level: 'zonal', result: 'Participation', files: ['jpg', 'mp4'] },
      { category: 'hindi', title: 'Hindi poem: नन्हीं चींटी', level: 'school', result: 'Second prize', files: ['m4a'] },
      { category: 'exam', title: 'Class 1 report', score: '96/100', files: ['pdf'] },
    ] },
  { key: 'ethan', name: 'Ethan Lee', dob: '2018-01-19', curriculum: 'ib', family: 'Grandpa Lee',
    study: 'Mechanical engineering', university: 'Massachusetts Institute of Technology', goal: ['ib_pyp', 'Finish the exhibition on clean water'],
    moments: [
      { category: 'coding', title: 'First Scratch game', authorship: 'own', next_step: 'Add a second level', files: ['png'] },
      { category: 'sports', title: 'Under-8 football league', level: 'zonal', result: 'Runner-up', role: 'Goalkeeper', files: ['jpg', 'mov'] },
    ] },
  { key: 'meilin', name: 'Tan Mei Lin', dob: '2017-08-08', curriculum: 'moe', family: 'Ah Ma',
    study: 'Chinese medicine', university: 'Nanyang Technological University', goal: ['psle', 'Direct school admission through wushu'],
    moments: [
      { category: 'martial', title: 'Zonal wushu championship', level: 'zonal', result: 'Gold medal', files: ['jpg', 'mp4'] },
      { category: 'chinese', title: '书法比赛 Calligraphy contest', level: 'school', result: 'First prize', files: ['png'] },
    ] },
  { key: 'kabir', name: 'Kabir Singh', dob: '2015-04-27', curriculum: 'cbse', family: 'Nani',
    study: 'Medicine', university: 'All India Institute of Medical Sciences, Delhi', goal: ['cbse10', 'Biology olympiad, national stage'],
    moments: [
      { category: 'sports', title: 'State under-11 chess', level: 'national', result: 'Silver medal', files: ['jpg'] },
      { category: 'community', title: 'Planted 50 trees', role: 'Event organiser', files: ['jpg', 'png'] },
    ] },
  { key: 'sofia', name: 'Sofia Fernandes', dob: '2014-10-30', curriculum: 'cambridge', family: 'Avó',
    study: 'Law', university: 'University of Cambridge', goal: ['cam_igcse', 'Grade 5 violin with distinction'],
    moments: [
      { category: 'singing', title: 'Violin Grade 4', score: '133/150', result: 'Distinction', files: ['jpg', 'm4a'] },
      { category: 'speech', title: 'Inter-school debate', level: 'zonal', result: 'Best speaker', files: ['webm'] },
    ] },
  { key: 'arjun', name: 'Arjun Pillai', dob: '2013-02-05', curriculum: 'moe', family: 'Thatha',
    study: 'Robotics engineering', university: 'Singapore University of Technology and Design', goal: ['secondary', 'National robotics finals'],
    moments: [
      { category: 'robotics', title: 'National junior robotics', level: 'national', result: 'Third place', role: 'Team captain', files: ['jpg', 'mp4'] },
      { category: 'sports', title: '2.4 km run', score: '10:58' },
    ] },
  { key: 'hana', name: 'Hana Sato', dob: '2012-07-16', curriculum: 'ib', family: 'Obaachan',
    study: 'Architecture', university: 'The University of Tokyo', goal: ['ib_myp', 'Personal project: a tiny house'],
    moments: [
      { category: 'art', title: '海の絵 Sea in twelve colours', level: 'national', result: 'Youth art prize', files: ['png', 'jpg'] },
      { category: 'community', title: 'Beach clean-up lead', role: 'Team leader', files: ['mov'] },
    ] },
  { key: 'omar', name: 'Omar Haddad', dob: '2010-11-03', curriculum: 'cambridge', family: 'Teta',
    study: 'Aeronautics', university: 'Imperial College London', goal: ['cam_igcse', 'Physics olympiad, national round'],
    moments: [
      { category: 'olympiad', title: 'Physics olympiad, round 1', level: 'national', score: '61/80', result: 'Merit', files: ['pdf'] },
      { category: 'sports', title: '200 m final', level: 'national', result: 'Gold medal', files: ['jpg', 'webm'] },
    ] },
  { key: 'ananya', name: 'Ananya Rao', dob: '2009-01-22', curriculum: 'moe', family: 'Ajji',
    study: 'Bioengineering', university: 'Stanford University', goal: ['university', 'Lead the science mentorship'],
    moments: [
      { category: 'school', title: 'Student council president', role: 'President', level: 'school', files: ['jpg', 'mp4'] },
      { category: 'exam', title: 'Preliminary exams', score: '85/90', files: ['pdf'] },
    ] },
  { key: 'leo', name: 'Leo Martins', dob: '2009-05-11', curriculum: 'ib', family: 'Vovó',
    study: 'Computer science', university: 'ETH Zurich', goal: ['university', 'Diploma with 42 points'],
    moments: [
      { category: 'singing', title: 'Piano recital', level: 'international', result: 'Pass with distinction', files: ['jpg', 'm4a'] },
      { category: 'coding', title: 'Open source: train delay map', authorship: 'own', next_step: 'Write the tests', files: ['png'] },
    ] },
];
const PARENT = { email: 'parent@test.example', password: 'folio-test-2026' };
const password = (who) => `${who}-pass-1`;

const TYPES = { png: 'image/png', jpg: 'image/jpeg', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4a: 'audio/mp4', pdf: 'application/pdf' };
// Different bytes for every file, so a mix-up between two children would show.
const bytesOf = (name) => Buffer.concat(Array.from({ length: name.match(/mp4|mov|webm/) ? 6000 : 900 }, (_, i) => crypto.createHash('sha256').update(name + i).digest()));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ---- the storage that outlives every deployment (the part of Supabase Storage's API the app uses)
const stored = new Map();
let storage;
function startStorage() {
  storage = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const key = decodeURIComponent(req.url.replace('/storage/v1/object/kaizen-folio/', ''));
    const reply = (status, body = '{}') => { res.writeHead(status); res.end(body); };
    if (req.headers.authorization !== 'Bearer test-key') return reply(403);
    if (req.method === 'POST') { stored.set(key, Buffer.concat(chunks)); return reply(200); }
    if (req.method === 'DELETE') { stored.delete(key); return reply(200); }
    return stored.has(key) ? reply(200, stored.get(key)) : reply(400, '{"statusCode":"404","error":"not_found"}');
  });
  return new Promise((r) => { storage.listen(0, '127.0.0.1', r); });
}

// ---- one running copy of the app, always on a new and empty disk
const disks = [];
const running = new Set();
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
async function startApp(replacing) {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-families-'));
  disks.push(disk);
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), ANKUR_DATA_DIR: disk, SUPABASE_URL: `http://127.0.0.1:${storage.address().port}`, SUPABASE_SERVICE_KEY: 'test-key', SUPABASE_BUCKET: 'kaizen-folio', RENDER_EXTERNAL_URL: replacing ? replacing.url : '', APP_URL: '' };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
  let log = '';
  const stopped = new Promise((r) => { child.on('exit', () => { running.delete(child); r(); }); });
  running.add(child);
  await new Promise((ready, fail) => {
    const read = (d) => { log += d; if (/is growing on/.test(log)) ready(); };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    stopped.then(() => fail(new Error(`The app stopped while starting:\n${log}`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    async stop() {
      if (process.platform === 'win32') await sleep(4000); // Windows has no polite stop signal, so let the regular save happen
      child.kill('SIGTERM');
      await stopped;
    },
    async crash() { child.kill('SIGKILL'); await stopped; },
  };
}
let live; // the copy visitors reach
async function deploy() { await live.stop(); live = await startApp(); }

// ---- someone on their own device; the login cookie stays with them from one deployment to the next
class Person {
  constructor(name) { this.name = name; this.cookie = ''; }
  async ask(method, url, body, headers = {}) {
    const json = body !== undefined && !(body instanceof FormData);
    const res = await fetch((this.at || live).url + url, { method, headers: { cookie: this.cookie, ...(json ? { 'content-type': 'application/json' } : {}), ...headers }, body: json ? JSON.stringify(body) : body });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, bytes, headers: res.headers, json: () => JSON.parse(bytes) };
  }
  async do(method, url, body) {
    const r = await this.ask(method, url, body);
    assert.ok(r.status < 300, `${this.name}: ${method} ${url} answered ${r.status} ${r.bytes.subarray(0, 200)}`);
    return r.json();
  }
  async signIn(email, pass) {
    const r = await this.ask('POST', '/api/login', { email, password: pass });
    assert.equal(r.status, 200, `${this.name} can sign in`);
    this.cookie = r.headers.get('set-cookie').split(';')[0];
    return this;
  }
}
const parent = new Person('parent');
const people = {}; // key -> { child, family }

// Everything the parent can see, with a fingerprint of every photo, video, recording and document.
async function everything() {
  const out = { users: await parent.do('GET', '/api/users'), children: await parent.do('GET', '/api/children'), files: {} };
  for (const c of out.children) {
    for (const part of ['entries', 'activities', 'goals', 'ladder', 'summary']) out[`${c.name}: ${part}`] = await parent.do('GET', `/api/children/${c.id}/${part}`);
    for (const m of out[`${c.name}: entries`].flatMap((e) => e.media)) {
      const f = await parent.ask('GET', `/media/${m.id}`);
      out.files[`${c.name}: ${m.original}`] = `${f.status} ${f.headers.get('content-type')} ${sha(f.bytes)}`;
    }
  }
  return out;
}

before(async () => { await startStorage(); live = await startApp(); });
after(() => {
  for (const child of running) child.kill('SIGKILL');
  storage.close();
  for (const d of disks) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('eleven children get their moments, files, classes, goals up to university, and two logins each', async () => {
  const setup = await parent.ask('POST', '/api/setup', { name: 'Test Parent', ...PARENT, childName: CHILDREN[0].name, childDob: CHILDREN[0].dob });
  assert.equal(setup.status, 201);
  parent.cookie = setup.headers.get('set-cookie').split(';')[0];

  for (const [n, c] of CHILDREN.entries()) {
    const profile = { name: c.name, dob: c.dob, curriculum: c.curriculum };
    c.id = (n ? await parent.do('POST', '/api/children', profile) : await parent.do('PUT', '/api/children/1', profile)).id;
    c.entries = [];
    for (const [i, { files = [], ...moment }] of c.moments.entries()) {
      const form = new FormData();
      for (const [k, v] of Object.entries({ ...moment, date: `2026-0${i + 3}-14` })) form.append(k, v);
      for (const type of files) { const name = `${c.key}-${i}.${type}`; form.append('files', new Blob([bytesOf(name)], { type: TYPES[type] }), name); }
      const e = await parent.do('POST', `/api/children/${c.id}/entries`, form);
      assert.equal(e.media.length, files.length, `${c.name}: every file of "${moment.title}" is stored`);
      c.entries.push(e);
    }
    await parent.do('POST', `/api/children/${c.id}/activities`, { name: `${c.moments[0].title}: weekly class`, category: c.moments[0].category, schedule: 'Saturday 9am', active: true });
    await parent.do('POST', `/api/children/${c.id}/goals`, { stage: c.goal[0], title: c.goal[1], category: c.moments[0].category, status: 'working' });
    await parent.do('POST', `/api/children/${c.id}/goals`, { stage: 'university', title: `Study ${c.study}`, target: c.university, status: 'idea' });
    await parent.do('POST', '/api/users', { role: 'child', name: c.name.split(' ')[0], email: c.key, password: password(c.key), childId: c.id });
    await parent.do('POST', '/api/users', { role: 'family', name: c.family, email: `family-${c.key}`, password: password(`family-${c.key}`) });
  }

  const list = await parent.do('GET', '/api/children');
  assert.deepEqual(list.map((c) => [c.name, c.dob, c.curriculum]), CHILDREN.map((c) => [c.name, c.dob, c.curriculum]));
  assert.equal((await parent.do('GET', '/api/users')).length, 1 + 2 * CHILDREN.length);
});

test('every child signs in and adds their own words; every grandparent signs in and cheers', async () => {
  for (const c of CHILDREN) {
    const child = await new Person(c.name).signIn(c.key, password(c.key));
    const family = await new Person(c.family).signIn(`family-${c.key}`, password(`family-${c.key}`));
    people[c.key] = { child, family };
    await child.do('PUT', `/api/entries/${c.entries[0].id}/words`, { words: `I am ${c.name} and I was proud.`, feeling: 'proud' });
    await family.do('POST', `/api/entries/${c.entries[0].id}/cheers`, { body: `Well done, from ${c.family}` });
  }
});

test('parent, family and child each see and do only what their role allows', async () => {
  const visitor = new Person('signed out');
  let checks = 0;
  const expect = async (who, status, method, url, body) => { checks += 1; assert.equal((await who.ask(method, url, body)).status, status, `${who.name}: ${method} ${url}`); };
  for (const [n, c] of CHILDREN.entries()) {
    const other = CHILDREN[(n + 3) % CHILDREN.length];
    const { child, family } = people[c.key];
    const [mine, theirs] = [c.entries[0], other.entries[0]];
    const [photo, theirPhoto] = [mine.media[0].id, theirs.media[0].id];
    const moment = { category: 'art', title: 'x', date: '2026-01-01' };

    assert.deepEqual((await child.do('GET', '/api/children')).map((x) => x.id), [c.id], `${c.name} sees only their own journey`);
    for (const who of [child, family, parent]) {
      await expect(who, 200, 'GET', `/api/children/${c.id}/entries`);
      await expect(who, 200, 'GET', `/media/${photo}`);
    }
    await expect(child, 403, 'GET', `/api/children/${other.id}/entries`);
    await expect(child, 403, 'GET', `/media/${theirPhoto}`);
    await expect(child, 403, 'PUT', `/api/entries/${theirs.id}/words`, { words: 'x' });
    await expect(family, 403, 'PUT', `/api/entries/${mine.id}/words`, { words: 'x' });
    for (const who of [child, family]) {
      await expect(who, 403, 'POST', `/api/children/${c.id}/entries`, moment);
      await expect(who, 403, 'PUT', `/api/entries/${mine.id}`, moment);
      await expect(who, 403, 'DELETE', `/api/entries/${mine.id}`);
      await expect(who, 403, 'DELETE', `/api/media/${photo}`);
      await expect(who, 403, 'PUT', `/api/children/${c.id}`, { name: 'x' });
      await expect(who, 403, 'GET', `/api/children/${c.id}/goals`);
      await expect(who, 403, 'POST', `/api/children/${c.id}/goals`, { stage: 'university', title: 'x' });
      await expect(who, 403, 'GET', '/api/users');
      await expect(who, 403, 'POST', '/api/users', { role: 'parent', name: 'x', email: 'x@test.example', password: '12345678' });
      await expect(who, 403, 'GET', '/api/export');
    }
    for (const url of [`/api/children/${c.id}/entries`, `/api/children/${c.id}/goals`, `/media/${photo}`, '/api/children', '/api/users', '/api/export']) await expect(visitor, 401, 'GET', url);
  }
  assert.equal(checks, CHILDREN.length * 36);
});

test('each portfolio has everything its PDF prints, and every file opens exactly as it was saved', async () => {
  for (const c of CHILDREN) {
    const entries = await parent.do('GET', `/api/children/${c.id}/entries`);
    const goals = await parent.do('GET', `/api/children/${c.id}/goals`);
    for (const [i, m] of c.moments.entries()) {
      const e = entries.find((x) => x.id === c.entries[i].id);
      for (const field of ['title', 'level', 'result', 'score', 'role', 'next_step', 'authorship']) if (m[field]) assert.equal(e[field], m[field], `${c.name}: ${field} of "${m.title}"`);
      for (const f of e.media) {
        const file = await parent.ask('GET', `/media/${f.id}`);
        assert.equal(file.headers.get('content-type'), f.mime);
        assert.equal(sha(file.bytes), sha(bytesOf(f.original)), `${c.name}: ${f.original}`);
        if (f.mime.startsWith('video/')) assert.equal((await people[c.key].child.ask('GET', `/media/${f.id}`, undefined, { range: 'bytes=0-99' })).status, 206, 'videos can be played from any point');
      }
    }
    const first = entries.find((x) => x.id === c.entries[0].id);
    assert.equal(first.kid_words, `I am ${c.name} and I was proud.`);
    assert.deepEqual(first.cheers.map((x) => x.name), [c.family]);
    assert.ok(goals.some((g) => g.stage === 'university' && g.target === c.university), `${c.name}: the goal at ${c.university}`);
  }
});

test('a deployment on an empty disk brings everything back and signs nobody out', async () => {
  const sample = await parent.do('POST', '/api/children', { name: 'Sample Child' });
  await parent.do('POST', `/api/children/${sample.id}/samples`, {}); // its pictures come with the app, not from storage
  const saved = await everything();
  assert.equal(Object.keys(saved.files).filter((k) => !k.startsWith('Sample')).length, CHILDREN.flatMap((c) => c.moments.flatMap((m) => m.files || [])).length);

  await deploy();

  assert.deepEqual(await everything(), saved);
  for (const c of CHILDREN) {
    assert.equal((await people[c.key].child.do('GET', '/api/me')).user.role, 'child');
    assert.equal((await people[c.key].family.do('GET', '/api/me')).user.role, 'family');
  }
});

test('whatever is saved while a new version is starting is still there afterwards', async () => {
  const { id } = CHILDREN[5];
  const old = live;
  parent.at = old; // visitors stay on the old copy until the new one answers
  let started = false;
  const next = startApp(old).then((app) => { started = true; return app; });
  const kept = [];
  for (let n = 1; !started && n < 400; n += 1) {
    const title = `Saved during a deployment (${n})`;
    const r = await parent.ask('POST', `/api/children/${id}/entries`, { category: 'art', title, date: '2026-12-20' });
    if (r.status === 201) kept.push(title);
    else assert.equal(r.status, 503, 'the page is told to try again in a moment'); // public/app.js then sends it again by itself
    await sleep(40);
  }
  live = await next;
  parent.at = null;
  await old.stop(); // Render stops the old copy last: it must not write its older data over the newer
  await parent.do('POST', `/api/children/${id}/entries`, { category: 'art', title: 'Saved on the new version', date: '2026-12-21' });
  assert.ok(kept.length > 0, 'at least one change was accepted by the old copy');

  const titles = async () => (await parent.do('GET', `/api/children/${id}/entries`)).map((e) => e.title);
  const now = await titles();
  assert.deepEqual(kept.filter((t) => !now.includes(t)), [], 'changes that were accepted and then lost');
  await deploy();
  const later = await titles();
  assert.deepEqual([...kept, 'Saved on the new version'].filter((t) => !later.includes(t)), [], 'changes lost by the deployment after that');
});

test('a crash a few seconds after saving loses nothing', async () => {
  const { id } = CHILDREN[8];
  await parent.do('POST', `/api/children/${id}/entries`, { category: 'other', title: 'Saved four seconds before a crash', date: '2026-12-22' });
  await sleep(4000);
  await live.crash();
  live = await startApp();
  assert.ok((await parent.do('GET', `/api/children/${id}/entries`)).some((e) => e.title === 'Saved four seconds before a crash'));
  assert.equal((await parent.do('GET', '/api/children')).length, CHILDREN.length + 1);
});
