'use strict';
// Standalone re-verification: compare a dump (scripts/export-db.mjs) with
// the live target database and prove nothing was lost.
//
//   TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... node scripts/verify-migration.mjs dump.json
//
// Checks per table: row count + sha256 checksum of the canonical row set.
// Then the owner-critical spot checks, field by field:
//   users: id, balance, password_hash (hash must be byte-identical — the
//     user keeps the SAME password) + role/blocked/commission_pct.
//   bets: id, odds (exact rate), stake, status (win/loss), settled_at.
//   transactions: id, type, amount, balance_after (balance history).
//   exchange_offers / exchange_pairs: id, odds, stake, status/winner.
// Exits 0 only when EVERY table and EVERY spot check passes.
const fs = require('node:fs');
const { createClient } = require('@libsql/client');
const { checksumFor } = require('./migration-lib.cjs');

const SPOT_CHECKS = {
  users: ['id', 'balance', 'password_hash', 'role', 'blocked', 'commission_pct', 'credit_limit'],
  bets: ['id', 'odds', 'stake', 'status', 'settled_at', 'potential_return'],
  transactions: ['id', 'type', 'amount', 'balance_after'],
  exchange_offers: ['id', 'odds', 'stake', 'escrow_held', 'matched_stake', 'status'],
  exchange_pairs: ['id', 'odds', 'stake', 'liability', 'winner', 'status', 'settled_at'],
  commission_entries: ['id', 'agent_id', 'period', 'amount', 'kind'],
  settlements: ['id', 'agent_id', 'period', 'commission'],
};

async function main() {
  const dumpFile = process.argv[2];
  if (!dumpFile || !fs.existsSync(dumpFile)) {
    console.error('verify-migration: usage: TURSO_DATABASE_URL=... node scripts/verify-migration.mjs dump.json');
    process.exit(2);
  }
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) { console.error('verify-migration: TURSO_DATABASE_URL is not set'); process.exit(2); }
  const dump = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));
  const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
  let failed = false;
  for (const name of Object.keys(dump.tables).sort()) {
    const t = dump.tables[name];
    const res = await client.execute(`SELECT * FROM "${name}"`);
    const gotChecksum = checksumFor(t.columns, t.pk, res.rows);
    const ok = res.rows.length === t.count && gotChecksum === t.checksum;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${res.rows.length}/${t.count} rows, checksum ${ok ? 'match' : 'MISMATCH'}`);
    if (!ok) { failed = true; continue; }
    // Spot-check critical fields row by row (exact equality, incl. hashes).
    const fields = SPOT_CHECKS[name];
    if (fields) {
      const wantById = new Map(t.rows.map((r) => [r[t.columns.indexOf('id')], r]));
      let bad = 0;
      for (const row of res.rows) {
        const want = wantById.get(row.id);
        if (!want) { bad++; continue; }
        for (const f of fields) {
          const wi = t.columns.indexOf(f);
          if (wi < 0) continue;
          if (String(row[f]) !== String(want[wi])) { bad++; break; }
        }
      }
      const sok = bad === 0;
      console.log(`  ${sok ? 'PASS' : 'FAIL'} spot-check ${name} (${fields.join(', ')}): ${sok ? 'all rows exact' : `${bad} mismatched rows`}`);
      if (!sok) failed = true;
    }
  }
  client.close();
  if (failed) { console.error('verify-migration: FAILED — migration does not match the source dump.'); process.exit(1); }
  console.log('verify-migration: OK — every table, checksum and spot check matches the source.');
}

main().catch((err) => { console.error('verify-migration: error:', err && err.message ? err.message : err); process.exit(1); });
