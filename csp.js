'use strict';
// One Content-Security-Policy for both places that serve the app: server.js and the Cloudflare Worker.
// They used to have their own copies, and the Worker's older one blocked private mode, Google Drive and every bucket.
const STORAGE_HOSTS = 'https://*.amazonaws.com https://*.r2.cloudflarestorage.com https://*.backblazeb2.com https://*.wasabisys.com https://*.blob.core.windows.net';

module.exports = [
  "default-src 'self'",
  `img-src 'self' data: blob: ${STORAGE_HOSTS}`,
  `media-src 'self' blob: ${STORAGE_HOSTS}`, // video plays straight from the family's own bucket
  "style-src 'self'",
  // wasm-unsafe-eval: SQLite in the browser (private mode). Google: sign-in, and the file picker.
  "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com/gsi/client https://apis.google.com",
  // The browser talks to the family's storage directly; our server never sees their token or keys.
  `connect-src 'self' https://www.googleapis.com https://accounts.google.com ${STORAGE_HOSTS}`,
  'frame-src https://accounts.google.com https://docs.google.com',
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');
