'use strict';
// ===========================================================================
// EXCHANGE COMMISSION (Exchange Engine Module 12) — server/commission.js
//
// Firestore port (Phase 3 merge). A configurable % charged on NET
// POSITIVE market winnings ONLY:
//   * gross profit > 0  -> commission = Math.round(gross * rate / 100)
//   * gross profit <= 0 -> commission 0 (losses and breakevens are never
//     charged — a loser never pays commission on top of losing).
// Gross P/L, commission and net P/L are kept separate everywhere: the
// winner is credited (pot - commission), the house is credited the
// commission, and one commission_charges doc records gross / rate /
// amount per settlement. The charge is idempotent — keyed by
// settlement id (the charges doc ID IS the settlement id), so a
// re-settle of the same settlement never charges twice (a second
// charge attempt returns the existing 'charged' doc). A charge
// reversed by a corrected result is the exception: the re-settle
// charges fresh and the same doc flips back to 'charged'.
//
// RATE RESOLUTION (admin-configurable, default 0 — the exchange stays
// commission-free unless an admin sets a rate, preserving current
// behaviour): user override > market override > base rate.
//   * base rate: admin_settings/config field 'exchange_commission_pct'
//     (0..50), read through the shared settings cache.
//   * market override: commission_overrides doc (scope 'market',
//     id = `market:<name>`, e.g. 'Fancy' or 'Match Winner').
//   * user override: commission_overrides doc (scope 'user',
//     id = `user:<userId>`).
// Overrides are managed by the master admin only (routes in
// server/index.js). Rates are resolved OUTSIDE any settlement
// transaction (one read per settlement, passed into the per-pair
// transaction) so an admin change applies to the very next
// settlement and no non-transactional read happens inside a txn.
//
// AGENT DIFFERENTIAL COMMISSION reuses server/agents.js helpers —
// nothing is rebuilt here. When exchange commission C is charged on a
// player's net winnings, the player's upline shares it by the
// differential model: each ancestor earns (own rate - downline rate)
// on the same base C (agent 20% / master 50% -> agent 20% of C,
// master 30% of C). Shares accrue as commission_entries docs for the
// current ISO week (kind 'commission', source = the settlement id);
// a reversal posts kind 'reversal' docs. These are ACCRUAL entries
// only — no balance moves — the existing weekly settlements flow
// (server/index.js computeSettlement) consumes them. Money issuance
// stays admin-only; commission accrual never creates spendable money.
//
// All amounts are integer VIRTUAL PLAY CREDITS. Math.round per step.
//
// TRANSACTION DISCIPLINE: the charge runs INSIDE the caller's settle
// transaction (chargeCommissionTx) — the winner credit, the house
// credit, the charge doc and the agent shares all commit together,
// and the charge doc is read before any write in that transaction.
// chargeCommission (no Tx suffix) is the standalone wrapper: it
// resolves the rate and runs its own transaction (house credit only —
// the winner credit stays the caller's job, exactly as before).
// ===========================================================================
const crypto = require('node:crypto');
const agents = require('./agents');
const {
  getDoc, setDoc, updateDoc, deleteDoc, queryRows, runTx,
  txGet, txGetQuery, txCreate, txUpdate, txAdd, txApplyBalanceKnown,
} = require('./firestore');
const { getSetting: cachedGetSetting } = require('./settings');

const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

const MAX_RATE = 50;
const HOUSE_EMAIL = 'house@sahara.local';

const clampRate = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_RATE, n)) : 0;
};

// Base exchange commission rate (%) from admin settings. Default 0.
async function baseRate(_db) {
  try {
    const v = await cachedGetSetting('exchange_commission_pct');
    return clampRate(v);
  } catch { return 0; }
}

// Override rate for one scope ('market' | 'user'), or null when none.
async function overrideRate(_db, scopeType, scopeId) {
  try {
    const doc = await getDoc('commission_overrides', `${scopeType}:${scopeId}`);
    return doc ? Number(doc.rate) : null;
  } catch { return null; }
}

// Effective rate for a user on a market: user > market > base.
async function getExchangeCommissionRate(_db, { market, userId } = {}) {
  if (userId) {
    const u = await overrideRate(_db, 'user', userId);
    if (u !== null && Number.isFinite(u)) return clampRate(u);
  }
  if (market) {
    const m = await overrideRate(_db, 'market', market);
    if (m !== null && Number.isFinite(m)) return clampRate(m);
  }
  return baseRate(_db);
}

// Commission on a gross profit. Zero on loss/breakeven, zero rate.
function computeCommission(grossProfit, rate) {
  if (!Number.isFinite(grossProfit) || grossProfit <= 0) return 0;
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.round(grossProfit * rate / 100);
}

// Set / clear an override (master admin only — enforced by the route).
async function setOverride(_db, scopeType, scopeId, rate, createdBy) {
  if (scopeType !== 'market' && scopeType !== 'user') {
    throw new Error("scopeType must be 'market' or 'user'");
  }
  if (typeof scopeId !== 'string' || !scopeId) throw new Error('scopeId is required');
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > MAX_RATE) {
    throw new Error(`rate must be a number 0..${MAX_RATE}`);
  }
  await setDoc('commission_overrides', `${scopeType}:${scopeId}`, {
    scope_type: scopeType, scope_id: scopeId, rate,
    created_by: createdBy || null, created_at: nowIso(),
  });
  return { scopeType, scopeId, rate };
}
async function clearOverride(_db, scopeType, scopeId) {
  const doc = await getDoc('commission_overrides', `${scopeType}:${scopeId}`);
  if (!doc) return false;
  await deleteDoc('commission_overrides', `${scopeType}:${scopeId}`);
  return true;
}
async function listOverrides(_db) {
  const rows = await queryRows('commission_overrides', { orderBy: ['scopeType', 'asc'] });
  return rows.map((r) => ({
    scopeType: r.scope_type, scopeId: r.scope_id, rate: r.rate,
    createdBy: r.created_by || null, createdAt: r.created_at,
  }));
}

async function houseRowTx(tx) {
  const rows = await txGetQuery(tx, 'users', { filters: [['email', '==', HOUSE_EMAIL]] });
  return rows[0] || null;
}

// Charge commission for one settlement, INSIDE the caller's
// transaction. `rate` is resolved by the caller before the txn (see
// header). The winner's payout is NOT moved here — the settlement
// code credits the winner (pot - commission) and this function
// credits the HOUSE the commission, so gross / commission / net stay
// separate. Returns { rate, commission, gross, charged } where
// charged=false means "nothing to charge" (zero gross or zero rate)
// or "already charged".
async function chargeCommissionTx(tx, { settlementId, userId, eventId, market, rowName, grossProfit, rate, refType }) {
  const existing = await txGet(tx, 'commission_charges', settlementId);
  // Idempotent: a 'charged' doc for this settlement is returned
  // unchanged — a re-settle never charges twice. A 'reversed' doc is
  // different: the old charge was undone by a corrected result, so
  // the re-settle charges FRESH (the doc is updated back to
  // 'charged' — one doc per settlement id, always).
  if (existing && existing.status === 'charged') {
    return { rate: existing.rate, commission: existing.amount, gross: existing.gross, charged: false, alreadyCharged: true };
  }
  const commission = computeCommission(grossProfit, rate);
  if (commission <= 0) {
    return { rate, commission: 0, gross: grossProfit, charged: false, alreadyCharged: false };
  }
  const house = await houseRowTx(tx);
  // House credit first, then the charge doc. NOTE: the settlement id
  // stays in the note for traceability; the transactions row gets a
  // fresh id from txApplyBalanceKnown (never the charge doc's id).
  if (house) {
    await txApplyBalanceKnown(tx, house, commission, 'commission',
      `Exchange commission ${rate}% on ${market} winnings (settlement ${settlementId}, gross ${grossProfit})`);
  }
  const chargeDoc = {
    settlement_id: settlementId, user_id: userId, event_id: eventId || null,
    market: market || null, row_name: rowName || '', gross: grossProfit,
    rate, amount: commission, status: 'charged', created_at: nowIso(),
  };
  if (existing) txUpdate(tx, 'commission_charges', settlementId, chargeDoc);
  else txCreate(tx, 'commission_charges', settlementId, { id: settlementId, ...chargeDoc });
  await recordAgentSharesTx(tx, { settlementId, userId, grossProfit, commission });
  return { rate, commission, gross: grossProfit, charged: true, alreadyCharged: false };
}

// Standalone charge: resolves the rate, then runs its own transaction
// (house credit only — the winner credit stays the caller's job).
// Kept for callers/tests that charge outside a settle transaction.
async function chargeCommission(_db, _changeBalance, { settlementId, userId, eventId, market, rowName, grossProfit, refType }) {
  const rate = await getExchangeCommissionRate(_db, { market, userId });
  return runTx((tx) => chargeCommissionTx(tx, {
    settlementId, userId, eventId, market, rowName, grossProfit, rate, refType,
  }));
}

// Reverse every 'charged' commission for one event+market (corrected
// result): the house returns the commission into the pot, and the
// charge doc is marked 'reversed'. The winner is NOT credited here —
// the settlement reversal (reverseExchangeSettlement / the bookmaker
// reversal in settle.js) debits the winner only what they actually
// received (pot - commission) and refunds each side's escrow, so the
// pot is reconstituted exactly: winner (pot - C) + house C = pot.
// Agent accrual shares are reversed with kind='reversal' docs.
// Returns the reversed rows. Runs its own transaction per charge.
async function reverseCommissionForEvent(_db, _changeBalance, eventId, market, rowName) {
  const rows = await queryRows('commission_charges', {
    filters: [
      ['eventId', '==', eventId],
      ['market', '==', market],
      ['rowName', '==', rowName || ''],
      ['status', '==', 'charged'],
    ],
  });
  const reversed = [];
  for (const row of rows) {
    await runTx(async (tx) => {
      const fresh = await txGet(tx, 'commission_charges', row.id);
      if (!fresh || fresh.status !== 'charged') return;
      const house = await houseRowTx(tx);
      // House returns the commission. It re-enters the pot via the
      // settlement reversal, which refunds each side's escrow in
      // full — crediting the winner here as well would pay the
      // commission twice.
      if (house && fresh.amount > 0) {
        await txApplyBalanceKnown(tx, house, -fresh.amount, 'commission_reversal',
          `Commission reversed — corrected result (settlement ${fresh.settlement_id})`);
      }
      txUpdate(tx, 'commission_charges', fresh.id, { status: 'reversed' });
      await reverseAgentSharesTx(tx, fresh);
    });
    reversed.push(row);
  }
  return reversed;
}

// Agent differential shares on a commission charge (accrual only).
// Walk the winner's parent chain: each ancestor earns
// (own rate - child rate) on the commission base. Reuses agents.js
// helpers (currentPeriod / isoWeek); the master override is the top
// of the same chain, so no separate masterOverride call is needed.
// Runs inside the caller's transaction: reads the chain with txGet,
// writes commission_entries docs with txAdd.
async function recordAgentSharesTx(tx, { settlementId, userId, grossProfit, commission }) {
  if (!commission || commission <= 0) return [];
  const period = agents.currentPeriod();
  const shares = [];
  let child = await txGet(tx, 'users', userId);
  if (!child) return shares;
  let childRate = 0;
  // The winner's own rate is 0 (players hold no commission rate);
  // the first ancestor (the agent) earns its full rate, the next
  // earns the difference, and so on up to the master.
  let cur = child.parent_id ? await txGet(tx, 'users', child.parent_id) : null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const ownRate = cur.commission_pct || 0;
    const diff = Math.max(0, ownRate - childRate);
    if (diff > 0) {
      const amount = Math.round(commission * diff / 100);
      if (amount > 0) {
        txAdd(tx, 'commission_entries', {
          agent_id: cur.id, period, source_bet_id: settlementId,
          ggr: grossProfit, rate: diff, amount, kind: 'commission',
          note: `Exchange commission share (${diff}% of ${commission})`,
          created_at: nowIso(),
        });
        shares.push({ agentId: cur.id, rate: diff, amount });
      }
    }
    childRate = ownRate;
    if (!cur.parent_id) break;
    cur = await txGet(tx, 'users', cur.parent_id);
  }
  return shares;
}

async function reverseAgentSharesTx(tx, chargeRow) {
  const period = agents.currentPeriod();
  const rows = await txGetQuery(tx, 'commission_entries', {
    filters: [['sourceBetId', '==', chargeRow.settlement_id], ['kind', '==', 'commission']],
  });
  for (const r of rows) {
    txAdd(tx, 'commission_entries', {
      agent_id: r.agent_id, period, source_bet_id: chargeRow.settlement_id,
      ggr: r.ggr, rate: r.rate, amount: -r.amount, kind: 'reversal',
      note: 'Reversal of commission share (corrected result)',
      created_at: nowIso(),
    });
  }
  return rows.length;
}

module.exports = {
  MAX_RATE, baseRate, overrideRate, getExchangeCommissionRate,
  computeCommission, setOverride, clearOverride, listOverrides,
  chargeCommission, chargeCommissionTx, reverseCommissionForEvent,
  recordAgentSharesTx, reverseAgentSharesTx,
};
