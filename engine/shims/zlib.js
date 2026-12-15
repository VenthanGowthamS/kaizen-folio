'use strict';
const table = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
// Same contract as Node's zlib.crc32(data, previous).
function crc32(data, prev = 0) {
  const b = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
module.exports = { crc32 };
