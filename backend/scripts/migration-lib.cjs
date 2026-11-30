'use strict';
// Shared canonical-checksum helpers for the Turso migration scripts.
// A table checksum is sha256 over the canonical JSON of its rows:
// rows as arrays of values in PRAGMA column order, sorted by primary-key
// columns. Identical on node:sqlite (export side) and @libsql/client
// (import/verify side), so "before" and "after" can be compared exactly,
// including REAL odds, NULLs and password hashes (which migrate verbatim).
const crypto = require('node:crypto');

function canonicalRows(columns, pkCols, rows) {
  const arr = rows.map((r) => columns.map((c) => (r[c] === undefined ? null : r[c])));
  const idx = pkCols.map((c) => columns.indexOf(c)).filter((i) => i >= 0);
  const cmp = (a, b) => {
    for (const i of idx) {
      const x = a[i]; const y = b[i];
      if (x === y) continue;
      if (x === null) return -1;
      if (y === null) return 1;
      return String(x) < String(y) ? -1 : 1;
    }
    return 0;
  };
  arr.sort(cmp);
  return arr;
}

function checksumFor(columns, pkCols, rows) {
  const canon = canonicalRows(columns, pkCols, rows);
  return crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}

module.exports = { canonicalRows, checksumFor };
