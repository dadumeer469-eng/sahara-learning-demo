'use strict';
// ===========================================================================
// SETTLEMENT RECORDS (Exchange Engine) — server/settlementRecords.js
//
// Firestore port (Phase 3 merge): one durable doc per settled market:
// (event_id, market, row_name) uniquely identifies a Match Winner
// settlement (row_name '') or one fancy row's settlement (row_name =
// the fancy row name). The doc is the idempotency key for settlement
// itself:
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
//
// Firestore notes: the doc ID is the composite key
// `${eventId}__${market}__${encodeURIComponent(rowName)}`, so a
// duplicate record can never be created (setDoc overwrites the same
// doc). All functions are async — callers await them. The pair/bet
// level idempotency (status re-read inside each settle transaction)
// is what prevents a double credit; this record is the audit proof
// and the correction trigger.
// ===========================================================================
const crypto = require('node:crypto');
const { getDoc, setDoc, updateDoc, nowIso } = require('./firestore');

const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;

const docIdFor = (eventId, market, rowName) =>
  `${eventId}__${market}__${encodeURIComponent(rowName || '')}`;

async function findSettlement(_db, eventId, market, rowName) {
  return getDoc('settlement_records', docIdFor(eventId, market, rowName));
}

async function recordSettlement(_db, { eventId, market, rowName, result, resultType }) {
  const rowId = id('srec');
  await setDoc('settlement_records', docIdFor(eventId, market, rowName), {
    id: rowId, event_id: eventId, market, row_name: rowName || '',
    result: String(result), result_type: resultType || 'settled', created_at: nowIso(),
  });
  return rowId;
}

async function updateSettlement(_db, { eventId, market, rowName, result, resultType }) {
  await updateDoc('settlement_records', docIdFor(eventId, market, rowName), {
    result: String(result), result_type: resultType || 'corrected', created_at: nowIso(),
  });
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
async function settlementDecision(_db, { eventId, market, rowName, result }) {
  const prev = await findSettlement(_db, eventId, market, rowName);
  if (!prev) return { action: 'settle', record: null };
  if (prev.result === String(result)) return { action: 'duplicate', record: prev };
  return { action: 'correct', record: prev };
}

module.exports = { findSettlement, recordSettlement, updateSettlement, settlementDecision };
