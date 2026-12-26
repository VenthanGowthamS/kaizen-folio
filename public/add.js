'use strict';
/* "Add photos": pick from a phone, a computer, a folder, Google Drive or a bucket, check the suggested moments, save.
   Photos already in the family's storage are only linked. Photos from a device go to their storage first, then get linked. */

const ACCEPT = 'image/*,video/*,audio/*,application/pdf,.heic,.heif';
const STORE_ICON = { gdrive: '☁️', s3: '🪣', azure: '🔷', folder: '📁' };
const sizeText = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const isPhone = () => matchMedia('(pointer: coarse)').matches;

async function viewAdd(main) {
  const c = child();
  if (!c || !isParent()) { state.view = 'portfolio'; return renderShell(); }
  const kit = await getVaultKit();
  const { store } = kit;
  const seen = await alreadyAdded(c);
  let items = [];

  /* ---------- step 1: where are they? ---------- */
  function sources() {
    const choose = (attrs, folderOf) => {
      const input = h('input', { type: 'file', multiple: true, accept: ACCEPT, class: 'hidden', ...attrs });
      input.addEventListener('change', () => { const files = [...input.files]; input.remove(); if (files.length) take(files.map((f) => ({ file: f, name: f.name, size: f.size, type: f.type, modified: f.lastModified, folder: folderOf ? folderOf(f) : '' }))); });
      document.body.append(input);
      input.click();
    };
    const tile = (icon, title, note, onclick) => h('button', { class: 'source', type: 'button', onclick: async () => { try { await onclick(); } catch (ex) { if (ex.name !== 'AbortError') toast(ex.message); } } },
      h('span', { class: 'source-ic', 'aria-hidden': 'true' }, icon), h('span', null, h('strong', null, title), h('span', { class: 'small muted' }, note)));
    const connected = store.list().map((it) => tile(STORE_ICON[it.kind], it.label, 'Connected. Photos stay there.', () => browse(it)));
    const connect = (kind) => async () => { const it = await addStorage(kit, { kind, quiet: true }); if (it) await browse(it); };
    const P = window.Providers;
    const has = (k) => store.list().some((x) => x.kind === k);
    main.replaceChildren(
      pageHead('Add photos and files', 'Choose where they are now. You can check everything before it is saved.', () => { state.view = 'portfolio'; renderShell(); }),
      h('h2', { class: 'sub' }, isPhone() ? 'On this phone' : 'On this computer'),
      h('div', { class: 'sources' },
        tile('🖼️', isPhone() ? 'Photos on this phone' : 'Photos and files', isPhone() ? 'Pick as many as you like' : 'Pick any number of files', () => choose({})),
        isPhone() && tile('📷', 'Take a photo now', 'Opens the camera', () => choose({ accept: 'image/*', capture: 'environment', multiple: false })),
        !isPhone() && P.supportsFolders() && tile('📁', 'A folder that stays put', 'Linked where it is, nothing is copied', connect('folder')),
        !isPhone() && tile('🗂️', 'Everything in a folder', 'Adds all photos inside, with subfolders', () => choose({ webkitdirectory: true }, (f) => (f.webkitRelativePath || '').split('/').slice(-2, -1)[0] || ''))),
      h('h2', { class: 'sub' }, 'In your own storage'),
      h('div', { class: 'sources' }, connected,
        kit.auth.configured() && !has('gdrive') && tile('☁️', 'Google Drive', 'Sign in with Google', connect('gdrive')),
        tile('🪣', has('s3') ? 'Another bucket' : 'Amazon S3 or similar', 'S3, Cloudflare R2, Backblaze, Wasabi', connect('s3')),
        !has('azure') && tile('🔷', 'Azure Blob', 'Paste a container link', connect('azure'))),
      !kit.auth.configured() && h('p', { class: 'small muted' }, isPhone()
        ? 'Google Drive sign-in is not switched on for this site yet. You can still reach Drive files through “Photos on this phone” if the Drive app is installed.'
        : 'Google Drive sign-in is not switched on for this site yet.'));
  }

  /* ---------- step 1b: look inside a storage ---------- */
  async function browse(item) {
    if (item.kind === 'gdrive' && kit.google.apiKey && kit.google.appId) {
      const docs = await Files.pickFromDrive(kit);
      const source = await Files.keyOf(kit, item);
      if (docs.length) take(docs.map((d) => ({ ...d, type: d.mime, ref: { kind: 'gdrive', store: source, id: d.id } })));
      return;
    }
    const client = await kit.open(item, false);
    if (item.kind === 'gdrive') await kit.auth.getToken();
    const source = await Files.keyOf(kit, item);
    const picked = new Map();
    let path = '', files = [], folders = [], next = '';
    const grid = h('div', { class: 'pick-grid' });
    const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Folder' });
    const bar = h('div', { class: 'sticky-bar' });
    const usable = () => files.filter((f) => Files.mimeFor(f.name));
    const refOf = (f) => ({ kind: item.kind, store: source, id: f.id });
    const folderName = (f) => { const p = f.id.split('/'); return item.kind !== 'gdrive' && p.length > 1 ? p[p.length - 2] : ''; };

    const drawBar = () => bar.replaceChildren(
      h('span', null, picked.size ? `${picked.size} chosen` : 'Tap to choose'),
      h('button', { class: 'btn', type: 'button', disabled: !usable().length, onclick: () => {
        const all = usable().every((f) => picked.has(f.id));
        usable().forEach((f) => (all ? picked.delete(f.id) : picked.set(f.id, f)));
        draw();
      } }, usable().length && usable().every((f) => picked.has(f.id)) ? 'Clear these' : 'Choose all here'),
      h('button', { class: 'btn primary', type: 'button', disabled: !picked.size, onclick: () => take([...picked.values()].map((f) => ({ ...f, folder: folderName(f), ref: refOf(f) }))) }, 'Continue'));
    const draw = () => {
      const parts = path.split('/').filter(Boolean);
      crumbs.replaceChildren(h('button', { class: 'link', type: 'button', onclick: () => go('') }, item.label),
        ...parts.flatMap((p, i) => [' › ', h('button', { class: 'link', type: 'button', onclick: () => go(`${parts.slice(0, i + 1).join('/')}/`) }, p)]));
      const hidden = files.length - usable().length;
      grid.replaceChildren(
        ...folders.map((f) => h('button', { class: 'pick folder', type: 'button', onclick: () => go(f.id) }, h('span', { class: 'pick-ic' }, '📁'), h('span', { class: 'pick-n' }, f.name))),
        ...usable().map((f) => {
          const known = seen.has(f, refOf(f));
          const el = h('button', { class: 'pick', type: 'button', 'aria-pressed': String(picked.has(f.id)), title: `${f.name} · ${sizeText(f.size)}`, onclick: () => {
            if (picked.has(f.id)) picked.delete(f.id); else picked.set(f.id, f);
            el.setAttribute('aria-pressed', String(picked.has(f.id))); drawBar();
          } }, thumb({ ...f, mime: Files.mimeFor(f.name), ref: refOf(f) }), h('span', { class: 'pick-n' }, f.name), known && h('span', { class: 'pick-tag' }, 'Added'));
          return el;
        }));
      if (!grid.childElementCount) grid.append(h('p', { class: 'muted' }, item.kind === 'gdrive' ? 'Nothing here yet. Google only shows this app the files it saved itself.' : 'No photos or files in this folder.'));
      if (hidden) grid.append(h('p', { class: 'small muted wide' }, `${plural(hidden, 'other file')} hidden (not a photo, video, recording or PDF).`));
      if (next) grid.append(h('button', { class: 'btn wide', type: 'button', onclick: () => load(true).catch((ex) => toast(ex.message)) }, 'Show more'));
      drawBar();
    };
    async function load(more) {
      const r = await client.browse(path, more ? next : '');
      if (more) { files = files.concat(r.files); folders = folders.concat(r.folders); } else { files = r.files; folders = r.folders; }
      next = r.next;
      draw();
    }
    async function go(p) { const old = path; path = p; try { await load(false); } catch (ex) { path = old; toast(ex.message); } }
    await load(false);
    main.replaceChildren(pageHead(`Choose from ${item.label}`, 'Your files stay where they are. The app only remembers the link.', sources), crumbs, grid, bar);
  }

  /* ---------- step 2: suggested moments ---------- */
  async function take(raw) {
    main.replaceChildren(pageHead('Reading your files…', plural(raw.length, 'file')), h('div', { class: 'w-bar' }, h('span')));
    const fresh = [];
    let dup = 0, odd = 0;
    for (const r of raw) {
      const mime = Files.mimeFor(r.name, r.type);
      if (!mime) { odd += 1; continue; }
      if (seen.has(r, r.ref) || fresh.some((x) => (r.ref ? Files.sameRef(x.ref, r.ref) : !x.ref && x.name === r.name && x.size === r.size))) { dup += 1; continue; }
      const it = { ...r, mime, file: r.file ? Files.withType(r.file) : undefined };
      it.date = await Files.dateOf(it);
      fresh.push(it);
    }
    items = fresh;
    review([dup && `${plural(dup, 'file')} already in the portfolio`, odd && `${plural(odd, 'file')} of a kind that can’t be shown`].filter(Boolean));
  }

  function review(skipped) {
    if (!items.length) {
      main.replaceChildren(pageHead('Nothing new to add', skipped.length ? `Skipped: ${skipped.join(', ')}.` : 'No photos were chosen.', sources), h('button', { class: 'btn primary', type: 'button', onclick: sources }, 'Choose again'));
      return;
    }
    let groups = Files.groupByDay(items).map((g) => ({ ...g, category: 'other' }));
    const fromDevice = items.filter((x) => x.file);
    const homes = [...store.list().map((s) => [s.id, `${s.label} (your storage)`]), ['', state.mode === 'local' ? 'This browser only' : 'The app’s server']];
    const dest = h('select', null, homes.map(([v, l]) => h('option', { value: v, selected: v === ((store.active() || {}).id || '') }, l)));
    const list = h('div', { class: 'groups' });
    const status = h('div', { class: 'small', role: 'status' });
    const save = h('button', { class: 'btn primary', type: 'button', onclick: () => run() });
    const areaAll = h('select', { onchange: () => { groups.forEach((g) => { g.category = areaAll.value; }); draw(); } }, catOptions().map(([v, l]) => h('option', { value: v, selected: v === 'other' }, l)));

    const draw = () => {
      groups = groups.filter((g) => g.items.length);
      if (!groups.length) return review([]);
      save.textContent = `Save ${plural(groups.length, 'moment')}`;
      list.replaceChildren(...groups.map((g) => h('section', { class: 'card group' },
        g.error && h('p', { class: 'error' }, g.error),
        h('div', { class: 'group-fields' },
          h('label', { class: 'field wide' }, 'Title', h('input', { value: g.title, maxlength: 160, placeholder: `Photos from ${fmtDate(g.date)}`, oninput: (e) => { g.title = e.target.value; } })),
          h('label', { class: 'field' }, 'Date', h('input', { type: 'date', value: g.date, max: todayIso(), onchange: (e) => { if (e.target.value) g.date = e.target.value; } })),
          h('label', { class: 'field' }, 'Area', h('select', { onchange: (e) => { g.category = e.target.value; } }, catOptions().map(([v, l]) => h('option', { value: v, selected: v === g.category }, l))))),
        h('div', { class: 'strip' }, g.items.slice(0, 12).map((it) => h('div', { class: 'strip-i' }, thumb(it),
          h('button', { type: 'button', class: 'strip-x', 'aria-label': `Leave out ${it.name}`, onclick: () => { g.items = g.items.filter((x) => x !== it); draw(); } }, '✕'))),
          g.items.length > 12 && h('div', { class: 'strip-more' }, `+${g.items.length - 12}`)))));
    };

    async function run() {
      save.disabled = true;
      groups.forEach((g) => { g.error = ''; });
      const home = store.list().find((x) => x.id === dest.value) || null;
      const total = groups.reduce((n, g) => n + g.items.length, 0);
      let done = 0, made = 0;
      const tick = () => { status.textContent = `Saving ${Math.min(done + 1, total)} of ${total}. Keep this page open.`; };
      tick();
      if (home && home.kind === 'gdrive' && fromDevice.length) { try { await kit.auth.getToken(); } catch (ex) { status.textContent = ex.message; save.disabled = false; return; } }
      const failed = [];
      for (const g of groups) {
        try {
          // Files first, then the moment, so a moment never points at a photo that is not there. A retry reuses finished uploads.
          const local = g.items.filter((x) => x.file && !x.link);
          if (home) await inBatches(local, 3, async (it) => { it.link = await Files.store(kit, home, it.file, g.date); done += 1; tick(); });
          const links = g.items.map((x) => x.link || (x.ref && { original: x.name, mime: x.mime, size: x.size, ref: x.ref })).filter(Boolean);
          const uploads = g.items.filter((x) => x.file && !x.link);
          const send = async (url, i, extra) => {
            const fd = new FormData();
            Object.entries(extra || {}).forEach(([k, v]) => fd.set(k, v));
            const part = links.slice(i * 100, (i + 1) * 100);
            if (part.length) fd.set('links', JSON.stringify(part));
            uploads.slice(i * 8, (i + 1) * 8).forEach((x) => fd.append('files', x.file));
            return api('POST', url, fd);
          };
          if (!g.id) { g.id = (await send(`/api/children/${c.id}/entries`, 0, { title: g.title.trim() || `Photos from ${fmtDate(g.date)}`, category: g.category, date: g.date })).id; g.part = 1; }
          for (; g.part * 100 < links.length || g.part * 8 < uploads.length; g.part++) await send(`/api/entries/${g.id}/media`, g.part);
          done += g.items.filter((x) => !x.link).length; made += 1; tick();
        } catch (ex) { g.error = `Not saved yet: ${ex.message}`; failed.push(g); }
      }
      if (made) toast(`${plural(made, 'moment')} added to ${c.nickname || c.name}’s portfolio`);
      if (!failed.length) { Object.assign(state, { view: 'portfolio', group: 'all', filter: 'all' }); return renderShell(); }
      groups = failed; save.disabled = false;
      draw();
      status.textContent = `${plural(failed.length, 'moment')} could not be saved. Tap Save to try again.`;
    }

    main.replaceChildren(
      pageHead('Check your moments', `${plural(items.length, 'file')} grouped by the day they were taken.${skipped.length ? ` Skipped: ${skipped.join(', ')}.` : ''}`, sources),
      h('div', { class: 'card review-opts' },
        groups.length > 1 && h('button', { class: 'btn', type: 'button', onclick: (e) => { groups = [{ date: groups[0].date, title: '', category: groups[0].category, items: groups.flatMap((g) => g.items) }]; e.target.remove(); draw(); } }, 'Put all in one moment'),
        groups.length > 1 && h('label', { class: 'field' }, 'Area for all', areaAll),
        fromDevice.length > 0 && h('label', { class: 'field' }, 'Keep the files in', dest),
        fromDevice.length > 0 && !store.list().length && h('p', { class: 'small muted' }, 'Connect a storage under Family to keep new files in a place you own.')),
      list, h('div', { class: 'sticky-bar' }, status, save));
    draw();
  }
  sources();
}

const pageHead = (title, note, back) => h('div', { class: 'page-head' },
  back && h('button', { class: 'btn ghost back', type: 'button', 'aria-label': 'Back', onclick: back }, '←'),
  h('div', null, h('h1', null, title), note && h('p', { class: 'muted' }, note)));

async function inBatches(list, size, fn) {
  const queue = [...list];
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length && !failure) { try { await fn(queue.shift()); } catch (ex) { failure = failure || ex; } }
  }));
  if (failure) throw failure;
}

// What this child's portfolio already holds, so picking the same folder twice adds only what is new.
async function alreadyAdded(c) {
  const media = (await api('GET', `/api/children/${c.id}/entries`)).flatMap((e) => e.media);
  const refs = new Set(media.filter((m) => m.ref).map((m) => `${m.ref.kind}|${m.ref.store}|${m.ref.id}`));
  const names = new Set(media.map((m) => `${m.original}|${m.size}`));
  return { has: (f, ref) => (ref ? refs.has(`${ref.kind}|${ref.store}|${ref.id}`) : names.has(`${f.name}|${f.size}`)) };
}

const KIND_ICON = (mime) => (mime.startsWith('video/') ? '🎬' : mime.startsWith('audio/') ? '🎙️' : mime.startsWith('image/') ? '🖼️' : '📄');
// Runs `fn` the first time an element comes near the screen, so long lists cost nothing until they are seen.
function whenSeen(el, fn) {
  const io = new IntersectionObserver((hits) => { if (hits.some((x) => x.isIntersecting)) { io.disconnect(); fn(); } }, { rootMargin: '300px' });
  io.observe(el);
}
function thumb(it) {
  const box = h('span', { class: 'thumb' }, h('span', { class: 'thumb-ic', 'aria-hidden': 'true' }, KIND_ICON(it.mime)));
  if (it.mime.startsWith('image/')) {
    whenSeen(box, async () => {
      try {
        const blob = it.file ? await Files.previewOf(it.file) : await Files.preview(await getVaultKit(), it.ref);
        const src = URL.createObjectURL(blob);
        const img = h('img', { alt: '' });
        img.addEventListener('load', () => URL.revokeObjectURL(src));
        img.src = src;
        box.replaceChildren(img);
      } catch { /* keep the icon */ }
    });
  }
  return box;
}

/* ---------- a photo or file that lives in the family's own storage ---------- */
const WHERE = { gdrive: 'Google Drive', s3: 'your bucket', azure: 'Azure', folder: 'a folder on your computer' };
function linkedMedia(m) {
  const image = m.mime.startsWith('image/');
  const box = h('div', { class: `linked${image ? '' : ' wide'}` });
  const label = m.original || 'File';
  const problem = (ex) => {
    const text = ex.code === 'connect' ? (isParent() ? `Kept in ${WHERE[m.ref.kind]}. Tap to connect it.` : `Kept in ${WHERE[m.ref.kind]}. Ask a parent to show you.`)
      : ex.code === 'auth' ? `Tap to show from ${WHERE[m.ref.kind]}`
      : ex.code === 'missing' ? 'This file was moved or deleted in your storage.'
      : ex.code === 'format' ? `${label}: this browser can’t show this format. Tap to download.` : `${ex.message} Tap to try again.`;
    box.replaceChildren(h('button', { class: 'linked-msg', type: 'button', onclick: async () => {
      if (ex.code === 'connect') { if (isParent()) { try { await addStorage(await getVaultKit(), { ref: m.ref }); } catch (e) { toast(e.message); } } return; }
      if (ex.code === 'format') return download();
      if (ex.code === 'auth') { try { await (await getVaultKit()).auth.getToken(); refresh(); } catch (e) { toast(e.message); } return; }
      show(true);
    } }, KIND_ICON(m.mime), h('span', null, text)));
  };
  const download = async () => {
    try { const a = h('a', { href: await Files.original(await getVaultKit(), m), download: label, target: '_blank', rel: 'noopener' }); document.body.append(a); a.click(); a.remove(); } catch (ex) { problem(ex); }
  };
  const show = async (tapped) => {
    try {
      const src = URL.createObjectURL(await Files.preview(await getVaultKit(), m.ref, tapped));
      const img = h('img', { alt: label });
      img.addEventListener('load', () => URL.revokeObjectURL(src));
      img.src = src;
      box.replaceChildren(h('button', { class: 'linked-img', type: 'button', 'aria-label': `Open ${label}`, onclick: async () => {
        try { lightbox(await Files.original(await getVaultKit(), m), label); } catch (ex) { toast(ex.message); }
      } }, img));
    } catch (ex) { problem(ex); }
  };
  if (image) { box.append(h('span', { class: 'thumb' }, h('span', { class: 'thumb-ic' }, '🖼️'))); whenSeen(box, () => show(false)); return box; }
  const playable = /^(audio|video)\//.test(m.mime);
  box.append(h('button', { class: 'linked-msg', type: 'button', onclick: async () => {
    if (!playable) return download();
    try {
      const src = await Files.original(await getVaultKit(), m);
      const player = h(m.mime.startsWith('video/') ? 'video' : 'audio', { src, controls: true, playsinline: true });
      box.replaceChildren(player);
      player.play().catch(() => {});
    } catch (ex) { problem(ex); }
  } }, playable ? '▶️' : '📄', h('span', null, label, ' ', h('span', { class: 'muted small' }, sizeText(m.size)))));
  return box;
}
// For the printed book: a larger picture than the timeline preview.
function linkedPhoto(m) {
  const img = h('img', { alt: m.original || '' });
  getVaultKit().then(async (kit) => { try { img.src = await Files.original(kit, m, false); } catch { try { img.src = URL.createObjectURL(await Files.preview(kit, m.ref)); } catch { img.remove(); } } });
  return img;
}

/* ---------- moving files the app still holds into the family's storage ---------- */
async function heldFiles() {
  const all = [];
  for (const c of state.children) for (const e of await api('GET', `/api/children/${c.id}/entries`)) if (!e.is_sample) e.media.forEach((m) => all.push({ ...m, date: e.date }));
  return { held: all.filter((m) => !m.ref), linked: all.filter((m) => m.ref) };
}
async function moveToStorage(kit, item, files, onProgress) {
  if (item.kind === 'gdrive') await kit.auth.getToken();
  const client = await kit.open(item, false);
  const folder = await client.ensureFolder();
  let moved = 0;
  for (let i = 0; i < files.length; i += 10) {
    const sent = [];
    await inBatches(files.slice(i, i + 10), 3, async (m) => {
      const r = await fetch(`/media/${m.id}`);
      if (!r.ok) throw new Error(`Could not read ${m.original || 'a file'}`);
      const blob = await r.blob();
      sent.push([m, blob.size, await Files.store(kit, item, new File([blob], m.original || 'file', { type: m.mime }), m.date)]);
    });
    // Only let go of our copy once the storage itself lists the new file with the right size.
    const there = new Map((await client.list(folder)).map((f) => [f.name, Number(f.size)]));
    for (const [m, size, link] of sent) {
      if (there.get(link.storedName) !== size) throw new Error(`${m.original || 'A file'} did not arrive complete, so nothing was removed for it.`);
      await api('POST', `/api/media/${m.id}/link`, { ref: link.ref });
      moved += 1; onProgress(moved, files.length);
    }
  }
  return moved;
}
