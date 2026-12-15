'use strict';
// The part of multer the server uses, reading the browser's own FormData (already parsed by the engine) instead of
// a multipart stream. Files go into the engine's blob store under the name the server's `filename` callback picks.
const state = require('../state');

class MulterError extends Error {
  constructor(code, field) { super(code === 'LIMIT_FILE_SIZE' ? 'File too large' : code === 'LIMIT_FILE_COUNT' ? 'Too many files' : code); this.name = 'MulterError'; this.code = code; this.field = field; }
}

function multer({ storage, limits = {}, fileFilter } = {}) {
  const run = (mode, field, max) => async (req, res, next) => {
    try {
      const incoming = (req._files || []).filter((f) => f.field === field);
      if (mode === 'array' && incoming.length > (max || Infinity)) throw new MulterError('LIMIT_UNEXPECTED_FILE', field);
      if (mode === 'single' && incoming.length > 1) throw new MulterError('LIMIT_UNEXPECTED_FILE', field);
      if (limits.files && incoming.length > limits.files) throw new MulterError('LIMIT_FILE_COUNT', field);
      const done = [];
      const undo = () => done.forEach((f) => state.vfs.remove(f.filename));
      for (const f of incoming) {
        if (!f.blob.size && !f.name) continue; // an empty file input
        const file = { fieldname: f.field, originalname: f.name, mimetype: f.type, size: f.blob.size };
        if (limits.fileSize && f.blob.size > limits.fileSize) { undo(); throw new MulterError('LIMIT_FILE_SIZE', field); }
        if (fileFilter) await new Promise((ok, bad) => fileFilter(req, file, (err, accept) => (err ? bad(err) : accept ? ok() : bad(new MulterError('LIMIT_UNEXPECTED_FILE', field)))));
        file.filename = await new Promise((ok, bad) => storage.filename(req, file, (err, n) => (err ? bad(err) : ok(n))));
        await state.vfs.put(file.filename, new Blob([f.blob], { type: f.type }));
        file.path = `/data/uploads/${file.filename}`;
        done.push(file);
      }
      if (mode === 'array') req.files = done; else req.file = done[0];
      next();
    } catch (err) { next(err); }
  };
  return { array: (field, max) => run('array', field, max), single: (field) => run('single', field) };
}
multer.diskStorage = (opts) => opts;
multer.MulterError = MulterError;
module.exports = multer;
