'use strict';
// ===========================================================================
// SETTLEMENT RECORDS (Exchange Engine) — server/settlementRecords.js
//
// One durable row per settled market: (event_id, market, row_name)
// uniquely identifies a Match Winner settlement (row_name '') or one
// fancy row's settlement (row_name = the fancy row name). The row is
// the idempotency key for settlement itself:
//   * same result settled twice  -> the second call is a no-op (the
//     pairs/bets are already settled, and the record proves it —
//     duplicate settlement can never credit twice);
//   * a DIFFERENT result later  -> a CORRECTED result: the caller
//     reverses the previous settlement (reversal ledger entries,
//     escrow refunded, commission reversed) and re-settles, then the
//     record is updated with result_type 'corrected'. History is never
//     silently overwritten — the reversal is on the ledger.
// Result encoding: Match Winner -> the winning team name, or 'void';
// fancy -> 'yes' | 'no' | 'void' | 'numeric:<value>'.
// ===========================================================================
const crypto = require('node:crypto');

const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

function findSettlement(db, eventId, market, rowName) {
  return db.prepare(
    'SELECT * FROM settlement_records WHERE event_id = ? AND market = ? AND row_name = ?')
    .get(eventId, market, rowName || '');
}

function recordSettlement(db, { eventId, market, rowName, result, resultType }) {
  const row = id('srec');
  db.prepare(`INSERT INTO settlement_records
    (id, event_id, market, row_name, result, result_type, created_at)
    VALUES (?,?,?,?,?,?,?)`)
    .run(row, eventId, market, rowName || '', String(result), resultType || 'settled', nowIso());
  return row;
}

function updateSettlement(db, { eventId, market, rowName, result, resultType }) {
  db.prepare(`UPDATE settlement_records SET result = ?, result_type = ?, created_at = ?
              WHERE event_id = ? AND market = ? AND row_name = ?`)
    .run(String(result), resultType || 'corrected', nowIso(), eventId, market, rowName || '');
}

// Settle-or-correct decision for a market that is about to be settled
// with `result`. Returns:
//   { action: 'settle' }            — no previous record; settle now.
//   { action: 'duplicate', record } — same result already settled;
//                                     caller must NOT settle again.
//   { action: 'correct', record }   — a different result was settled
//                                     before; caller must reverse the
//                                     old settlement, then settle, then
//                                     call updateSettlement with
//                                     resultType 'corrected'.
function settlementDecision(db, { eventId, market, rowName, result }) {
  const prev = findSettlement(db, eventId, market, rowName);
  if (!prev) return { action: 'settle', record: null };
  if (prev.result === String(result)) return { action: 'duplicate', record: prev };
  return { action: 'correct', record: prev };
}

module.exports = { findSettlement, recordSettlement, updateSettlement, settlementDecision };
