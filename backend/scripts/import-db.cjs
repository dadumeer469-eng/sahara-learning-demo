'use strict';
// Import a dump produced by scripts/export-db.mjs into Turso (or a local
// libSQL file for testing).
//
//   TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... node scripts/import-db.mjs dump.json
//   TURSO_DATABASE_URL=file:/tmp/target.db node scripts/import-db.mjs dump.json   (test only)
//
// Credentials come ONLY from the environment — never as CLI arguments.
// The target database MUST already have the schema: boot the server once
// against it first (require server/db with the same env), which creates
// the tables, runs the versioned migrations and seeds the master admin +
// bots. Import then overwrites with INSERT OR REPLACE, so re-running it
// is safe and the exported rows win over the seeds where ids collide.
// Verifies every table afterwards (row count + checksum vs the dump) and
// exits 1 if anything mismatches — nothing is claimed done without that.
const fs = require('node:fs');
const { createClient } = require('@libsql/client');
const { checksumFor } = require('./migration-lib.cjs');

// Users first (everything else references them by id); the rest have no
// foreign keys, so order is otherwise for readability.
const TABLE_ORDER = [
  'users', 'transactions', 'bets', 'events', 'favorites', 'scraped_rates',
  'exchange_offers', 'exchange_pairs', 'admin_settings', 'admin_audit_log',
  'topup_requests', 'promotions', 'promo_grants', 'commission_entries',
  'settlements', '_migrations',
  'verification_log', 'market_lock_history',
  'ledger_entries', 'commission_charges', 'commission_overrides',
  'settlement_records',
];

async function main() {
  const dumpFile = process.argv[2];
  if (!dumpFile || !fs.existsSync(dumpFile)) {
    console.error('import-db: usage: TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... node scripts/import-db.mjs dump.json');
    process.exit(2);
  }
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) {
    console.error('import-db: TURSO_DATABASE_URL is not set (use file:/tmp/x.db for a local test target)');
    process.exit(2);
  }
  const dump = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));
  const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
  let failed = false;
  const names = Object.keys(dump.tables).sort((a, b) => {
    const ia = TABLE_ORDER.indexOf(a); const ib = TABLE_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const name of names) {
    const t = dump.tables[name];
    const cols = t.columns;
    const placeholders = cols.map(() => '?').join(', ');
    const colList = cols.map((c) => `"${c}"`).join(', ');
    const CHUNK = 100;
    for (let i = 0; i < t.rows.length; i += CHUNK) {
      const chunk = t.rows.slice(i, i + CHUNK);
      await client.batch(chunk.map((row) => ({
        sql: `INSERT OR REPLACE INTO "${name}" (${colList}) VALUES (${placeholders})`,
        args: row,
      })));
    }
    // Verify this table immediately: count + checksum from the target.
    const res = await client.execute(`SELECT * FROM "${name}"`);
    const gotChecksum = checksumFor(cols, t.pk, res.rows);
    const ok = res.rows.length === t.count && gotChecksum === t.checksum;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${res.rows.length}/${t.count} rows, checksum ${ok ? 'match' : `MISMATCH (want ${t.checksum.slice(0, 12)}…, got ${gotChecksum.slice(0, 12)}…)`}`);
    if (!ok) failed = true;
  }
  client.close();
  if (failed) {
    console.error('import-db: FAILED — some tables did not match the dump. Do not cut over.');
    process.exit(1);
  }
  console.log(`import-db: OK — ${names.length} tables verified against the dump.`);
}

main().catch((err) => { console.error('import-db: error:', err && err.message ? err.message : err); process.exit(1); });
