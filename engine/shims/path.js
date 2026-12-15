'use strict';
const norm = (p) => {
  const abs = p.startsWith('/');
  const out = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else if (!abs) out.push('..'); } else out.push(seg);
  }
  return (abs ? '/' : '') + out.join('/') || (abs ? '/' : '.');
};
const join = (...parts) => norm(parts.filter(Boolean).join('/'));
const basename = (p, ext) => { let b = String(p).replace(/\/+$/, '').split('/').pop(); if (ext && b.endsWith(ext)) b = b.slice(0, -ext.length); return b; };
const dirname = (p) => { const i = String(p).replace(/\/+$/, '').lastIndexOf('/'); return i < 0 ? '.' : i === 0 ? '/' : p.slice(0, i); };
const extname = (p) => { const b = basename(p); const i = b.lastIndexOf('.'); return i <= 0 ? '' : b.slice(i); };
const resolve = (...parts) => { let r = ''; for (const p of parts.reverse()) { r = r ? `${p}/${r}` : p; if (p.startsWith('/')) break; } return norm(r.startsWith('/') ? r : `/${r}`); };
module.exports = { join, basename, dirname, extname, resolve, sep: '/', normalize: norm };
