'use strict';
// Bundles the app's own server code + SQLite (WebAssembly) into public/engine.js for the browser, and copies the .wasm.
const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const shim = (n) => path.join(root, 'engine/shims', `${n}.js`);

esbuild.buildSync({
  entryPoints: [path.join(root, 'engine/entry.js')],
  outfile: path.join(root, 'public/engine.js'),
  bundle: true,
  format: 'iife',
  globalName: 'KaizenEngine',
  platform: 'browser',
  target: ['es2022'],
  minify: !process.env.KF_DEBUG,
  legalComments: 'none',
  inject: [shim('globals')],
  define: { __dirname: '"/app"', 'process.env.NODE_ENV': '"production"' },
  alias: {
    express: shim('express'), multer: shim('multer'),
    fs: shim('fs'), 'node:fs': shim('fs'), path: shim('path'), 'node:path': shim('path'),
    crypto: shim('crypto'), 'node:crypto': shim('crypto'), zlib: shim('zlib'), 'node:zlib': shim('zlib'),
    'node:sqlite': shim('sqlite'),
  },
  footer: { js: 'if(typeof module!=="undefined"&&module.exports)module.exports=KaizenEngine;' },
  logLevel: 'warning',
});
fs.copyFileSync(path.join(root, 'node_modules/sql.js/dist/sql-wasm.wasm'), path.join(root, 'public/sql-wasm.wasm'));
console.log('engine built:', (fs.statSync(path.join(root, 'public/engine.js')).size / 1024).toFixed(0), 'KB + wasm');
