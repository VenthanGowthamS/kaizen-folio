'use strict';
// A stand-in for node:sqlite's DatabaseSync, backed by sql.js (SQLite compiled to WebAssembly).
// Same small surface the app uses: exec(sql), prepare(sql).run/get/all(...params).
const state = require('../state');

const clean = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);
const WRITE = /^\s*(insert|update|delete|replace|create|drop|alter|pragma\s+\w+\s*=|vacuum|begin|commit|rollback)/i;

class Statement {
  constructor(owner, sql) { this.owner = owner; this.sql = sql; this.writes = WRITE.test(sql); }
  _stmt(params) {
    const s = this.owner.raw.prepare(this.sql);
    if (params.length) s.bind(params.map(clean));
    return s;
  }
  run(...params) {
    const s = this._stmt(params);
    try { s.step(); } finally { s.free(); }
    if (this.writes) this.owner.dirty = true;
    const id = this.owner.raw.exec('SELECT last_insert_rowid()')[0].values[0][0];
    return { changes: this.owner.raw.getRowsModified(), lastInsertRowid: id };
  }
  get(...params) {
    const s = this._stmt(params);
    try { return s.step() ? s.getAsObject() : undefined; } finally { s.free(); }
  }
  all(...params) {
    const s = this._stmt(params);
    try { const out = []; while (s.step()) out.push(s.getAsObject()); return out; } finally { s.free(); }
  }
}

class DatabaseSync {
  constructor() {
    if (!state.SQL) throw new Error('SQLite is not loaded yet');
    this.raw = state.initialDb ? new state.SQL.Database(state.initialDb) : new state.SQL.Database();
    this.dirty = false;
  }
  exec(sql) {
    this.raw.exec(sql);
    if (WRITE.test(sql) || /;\s*\S/.test(sql)) this.dirty = true;
  }
  prepare(sql) { return new Statement(this, sql); }
  export() { return this.raw.export(); }
  close() { this.raw.close(); }
}
module.exports = { DatabaseSync };
