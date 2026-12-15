'use strict';
// Serves the in-browser engine over HTTP so the SAME API tests can run against it (KF_ENGINE=1 npm test).
const http = require('http');
const fs = require('fs');
const path = require('path');
const E = require('../public/engine.js');

async function startEngineServer() {
  const stores = E.memoryStores();
  const engine = await E.createEngine({ wasmBinary: fs.readFileSync(path.join(__dirname, '../public/sql-wasm.wasm')), ...stores });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const hasBody = !/^(GET|HEAD)$/.test(req.method);
    const request = new Request(`http://localhost${req.url}`, { method: req.method, headers: { cookie: '', ...req.headers }, body: hasBody && chunks.length ? Buffer.concat(chunks) : undefined });
    const response = await engine.handle(request);
    const headers = {};
    response.headers.forEach((v, k) => { headers[k] = v; });
    if (headers['x-kf-set-cookie']) { headers['set-cookie'] = headers['x-kf-set-cookie']; delete headers['x-kf-set-cookie']; }
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  return { server, engine, stores };
}
module.exports = { startEngineServer };
