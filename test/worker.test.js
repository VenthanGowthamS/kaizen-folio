'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const CSP = require('../csp');

// www.kaizenfolio.com is served by the Cloudflare Worker, not by server.js. It once had an older policy of its own, which
// would have blocked private mode, Google Drive and every bucket there while all worked on localhost.
test('the Cloudflare Worker sends the same security policy as the server', async () => {
  const { default: worker } = await import('../cloudflare/worker.js');
  const env = { ASSETS: { fetch: async () => new Response('ok', { headers: { 'Content-Type': 'text/html' } }) }, ORIGIN: 'https://origin.example' };
  for (const path of ['/', '/sw.js']) {
    const res = await worker.fetch(new Request(`https://www.kaizenfolio.com${path}`), env);
    assert.equal(res.headers.get('content-security-policy'), CSP);
  }
  assert.match(CSP, /'wasm-unsafe-eval'/, 'private mode needs WebAssembly');
});
