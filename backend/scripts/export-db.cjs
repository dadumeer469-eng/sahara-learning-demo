'use strict';
// Export a LOCAL SQLite file (the live Railway sahara-demo.db, or any
// SAHARA_DB file) to a JSON dump for the Turso import.
//
//   node scripts/export-db.mjs [dbfile] [--out dump.json]
//
// Dumps EVERY table (from sqlite_master, excluding sqlite_% internals)
// with ALL columns and ALL rows — nothing is filtered, so nothing can be
// silently dropped. Each table carries its row count + sha256 checksum of
// the canonical row set, so the import can prove nothing was lost.
// Password hashes (users.password_hash) are exported verbatim — they are
// scrypt hashes, never plaintext, and users keep the SAME password after
// the move. The dump file is SENSITIVE: it contains those hashes. Never
// commit it, never paste it into chat, handle it like a credential and
// delete it after the migration is verified.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { checksumFor } = require('./migration-lib.cjs');

function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
  const fileArg = args.find((a) => !a.startsWith('--') && a !== outFile);
  const dbFile = fileArg || process.env.SAHARA_DB || path.join(__dirname, '..', 'sahara-demo.db');
  if (!fs.existsSync(dbFile)) {
    console.error(`export-db: no such file: ${dbFile}`);
    process.exit(2);
  }
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((r) => r.name);
  const dump = { exportedAt: new Date().toISOString(), source: dbFile, tables: {} };
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all();
    const columns = cols.map((c) => c.name);
    const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const orderBy = pkCols.length ? `ORDER BY ${pkCols.map((c) => `"${c}"`).join(', ')}` : 'ORDER BY rowid';
    const rows = db.prepare(`SELECT * FROM "${t}" ${orderBy}`).all();
    dump.tables[t] = {
      columns,
      pk: pkCols,
      count: rows.length,
      checksum: checksumFor(columns, pkCols, rows),
      rows: rows.map((r) => columns.map((c) => (r[c] === undefined ? null : r[c]))),
    };
    console.error(`  ${t}: ${rows.length} rows, sha256 ${dump.tables[t].checksum.slice(0, 12)}…`);
  }
  db.close();
  const json = JSON.stringify(dump);
  if (outFile) fs.writeFileSync(outFile, json);
  else process.stdout.write(json + '\n');
  console.error(`export-db: ${tables.length} tables, ${Object.values(dump.tables).reduce((s, t) => s + t.count, 0)} rows total.`);
}

main();
