'use strict';
// ===========================================================================
// EXCHANGE COMMISSION (Exchange Engine Module 12) — server/commission.js
//
// A configurable % charged on NET POSITIVE market winnings ONLY:
//   * gross profit > 0  -> commission = Math.round(gross * rate / 100)
//   * gross profit <= 0 -> commission 0 (losses and breakevens are never
//     charged — a loser never pays commission on top of losing).
// Gross P/L, commission and net P/L are kept separate everywhere: the
// winner is credited (pot - commission), the house is credited the
// commission, and one commission_charges row records gross / rate /
// amount per settlement. The charge is idempotent — keyed by
// settlement id, so a re-settle of the same settlement never charges
// twice (a second charge attempt returns the existing 'charged' row).
// A charge reversed by a corrected result is the exception: the
// re-settle charges fresh and the same row flips back to 'charged'.
//
// RATE RESOLUTION (admin-configurable, default 0 — the exchange stays
// commission-free unless an admin sets a rate, preserving current
// behaviour): user override > market override > base rate.
//   * base rate: admin_settings 'exchange_commission_pct' (0..50).
//   * market override: commission_overrides row (scope_type 'market',
//     scope_id = market name, e.g. 'Fancy' or 'Match Winner').
//   * user override: commission_overrides row (scope_type 'user',
//     scope_id = user id).
// Overrides are managed by the master admin only (routes in
// server/index.js). Rates are read straight from the DB on every
// charge (never cached) so an admin change applies to the very next
// settlement.
//
// AGENT DIFFERENTIAL COMMISSION reuses server/agents.js helpers —
// nothing is rebuilt here. When exchange commission C is charged on a
// player's net winnings, the player's upline shares it by the
// differential model: each ancestor earns (own rate - downline rate)
// on the same base C (agent 20% / master 50% -> agent 20% of C,
// master 30% of C). Shares accrue as commission_entries rows for the
// current ISO week (kind 'commission', source = the settlement id);
// a reversal posts kind 'reversal' rows. These are ACCRUAL entries
// only — no balance moves — the existing weekly settlements flow
// (server/index.js computeSettlement) consumes them. Money issuance
// stays admin-only; commission accrual never creates spendable money.
//
// All amounts are integer VIRTUAL PLAY CREDITS. Math.round per step.
// ===========================================================================
const crypto = require('node:crypto');
const agents = require('./agents');

const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

const MAX_RATE = 50;

// Base exchange commission rate (%) from admin_settings. Default 0.
function baseRate(db) {
  try {
    const row = db.prepare("SELECT value FROM admin_settings WHERE key = 'exchange_commission_pct'").get();
    const v = row ? Number(row.value) : 0;
    return Number.isFinite(v) && v >= 0 && v <= MAX_RATE ? v : 0;
  } catch { return 0; }
}

// Override rate for one scope ('market' | 'user'), or null when none.
function overrideRate(db, scopeType, scopeId) {
  try {
    const row = db.prepare(
      'SELECT rate FROM commission_overrides WHERE scope_type = ? AND scope_id = ?').get(scopeType, scopeId);
    return row ? Number(row.rate) : null;
  } catch { return null; }
}

// Effective rate for a user on a market: user > market > base.
function getExchangeCommissionRate(db, { market, userId } = {}) {
  if (userId) {
    const u = overrideRate(db, 'user', userId);
    if (u !== null && Number.isFinite(u)) return Math.max(0, Math.min(MAX_RATE, u));
  }
  if (market) {
    const m = overrideRate(db, 'market', market);
    if (m !== null && Number.isFinite(m)) return Math.max(0, Math.min(MAX_RATE, m));
  }
  return baseRate(db);
}

// Commission on a gross profit. Zero on loss/breakeven, zero rate.
function computeCommission(grossProfit, rate) {
  if (!Number.isFinite(grossProfit) || grossProfit <= 0) return 0;
  if (!Number.isFinite(rate) || rate <= 0) return 0;
  return Math.round(grossProfit * rate / 100);
}

// Set / clear an override (master admin only — enforced by the route).
function setOverride(db, scopeType, scopeId, rate, createdBy) {
  if (scopeType !== 'market' && scopeType !== 'user') {
    throw new Error("scopeType must be 'market' or 'user'");
  }
  if (typeof scopeId !== 'string' || !scopeId) throw new Error('scopeId is required');
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > MAX_RATE) {
    throw new Error(`rate must be a number 0..${MAX_RATE}`);
  }
  db.prepare(`INSERT INTO commission_overrides (id, scope_type, scope_id, rate, created_by, created_at)
              VALUES (?,?,?,?,?,?)
              ON CONFLICT(scope_type, scope_id) DO UPDATE SET rate = excluded.rate, created_by = excluded.created_by, created_at = excluded.created_at`)
    .run(id('ovr'), scopeType, scopeId, rate, createdBy || null, nowIso());
  return { scopeType, scopeId, rate };
}
function clearOverride(db, scopeType, scopeId) {
  const r = db.prepare('DELETE FROM commission_overrides WHERE scope_type = ? AND scope_id = ?')
    .run(scopeType, scopeId);
  return r.changes > 0;
}
function listOverrides(db) {
  return db.prepare('SELECT scope_type AS scopeType, scope_id AS scopeId, rate, created_by AS createdBy, created_at AS createdAt FROM commission_overrides ORDER BY scope_type, scope_id').all();
}

// Charge commission for one settlement. Idempotent: a charge row for
// the settlement id already existing is returned unchanged (no second
// charge, no second house credit). The winner's payout is NOT moved
// here — the settlement code credits the winner (pot - commission)
// and this function credits the HOUSE the commission, so gross /
// commission / net stay separate. Returns { rate, commission,
// gross, charged } where charged=false means "nothing to charge"
// (zero gross or zero rate) or "already charged".
function chargeCommission(db, changeBalance, { settlementId, userId, eventId, market, rowName, grossProfit, refType }) {
  const existing = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?').get(settlementId);
  // Idempotent: a 'charged' row for this settlement is returned
  // unchanged — a re-settle never charges twice. A 'reversed' row is
  // different: the old charge was undone by a corrected result, so
  // the re-settle charges FRESH (the row is updated back to
  // 'charged' — one row per settlement id, always).
  if (existing && existing.status === 'charged') {
    return { rate: existing.rate, commission: existing.amount, gross: existing.gross, charged: false, alreadyCharged: true };
  }
  const rate = getExchangeCommissionRate(db, { market, userId });
  const commission = computeCommission(grossProfit, rate);
  if (commission <= 0) {
    return { rate, commission: 0, gross: grossProfit, charged: false, alreadyCharged: false };
  }
  const house = db.prepare("SELECT * FROM users WHERE email = 'house@sahara.local'").get();
  const chargeId = existing ? existing.id : id('chg');
  // House credit first, then the charge row (single-threaded facade;
  // a failure between the two is surfaced, never silently swallowed).
  // NOTE: no refId is passed — the ledger wrapper generates a fresh
  // transactions id for the house credit. Reusing the charge row's id
  // would collide with the original charge's transaction row on a
  // corrected re-settle (UNIQUE transactions.id). The settlement id
  // stays in the note for traceability.
  if (house) {
    changeBalance(house, commission, 'commission',
      `Exchange commission ${rate}% on ${market} winnings (settlement ${settlementId}, gross ${grossProfit})`,
      { refType: refType || 'commission', market, eventId });
  }
  if (existing) {
    db.prepare(`UPDATE commission_charges
      SET user_id = ?, event_id = ?, market = ?, row_name = ?, gross = ?, rate = ?, amount = ?,
          status = 'charged', created_at = ? WHERE id = ?`)
      .run(userId, eventId || null, market || null, rowName || '',
        grossProfit, rate, commission, nowIso(), chargeId);
  } else {
    db.prepare(`INSERT INTO commission_charges
      (id, settlement_id, user_id, event_id, market, row_name, gross, rate, amount, status, created_at)
      VALUES (?,?,?,?,?,?,?,?,?, 'charged', ?)`)
      .run(chargeId, settlementId, userId, eventId || null, market || null, rowName || '',
        grossProfit, rate, commission, nowIso());
  }
  recordAgentShares(db, { settlementId, userId, grossProfit, commission });
  return { rate, commission, gross: grossProfit, charged: true, alreadyCharged: false };
}

// Reverse every 'charged' commission for one event+market (corrected
// result): the house returns the commission into the pot, and the
// charge row is marked 'reversed'. The winner is NOT credited here —
// the settlement reversal (reverseExchangeSettlement / the bookmaker
// reversal in settle.js) debits the winner only what they actually
// received (pot - commission) and refunds each side's escrow, so the
// pot is reconstituted exactly: winner (pot - C) + house C = pot.
// Agent accrual shares are reversed with kind='reversal' rows.
// Returns the reversed rows.
function reverseCommissionForEvent(db, changeBalance, eventId, market, rowName) {
  const rows = db.prepare(`
    SELECT * FROM commission_charges
    WHERE event_id = ? AND market = ? AND row_name = ? AND status = 'charged'`)
    .all(eventId, market, rowName || '');
  const reversed = [];
  for (const row of rows) {
    const house = db.prepare("SELECT * FROM users WHERE email = 'house@sahara.local'").get();
    // House returns the commission (available -> commission account).
    // It re-enters the pot via the settlement reversal, which refunds
    // each side's escrow in full — crediting the winner here as well
    // would pay the commission twice. NOTE: no refId is passed — the
    // ledger wrapper generates a fresh transactions id; reusing the
    // charge row's id would collide with the original charge's
    // transaction row (UNIQUE transactions.id). The settlement id
    // stays in the note for traceability.
    if (house && row.amount > 0) {
      changeBalance(house, -row.amount, 'commission_reversal',
        `Commission reversed — corrected result (settlement ${row.settlement_id})`,
        { refType: 'commission', market, eventId });
    }
    db.prepare("UPDATE commission_charges SET status = 'reversed' WHERE id = ?").run(row.id);
    reverseAgentShares(db, row);
    reversed.push(row);
  }
  return reversed;
}

// Agent differential shares on a commission charge (accrual only).
// Walk the winner's parent chain: each ancestor earns
// (own rate - child rate) on the commission base. Reuses agents.js
// helpers (currentPeriod / isoWeek); the master override is the top
// of the same chain, so no separate masterOverride call is needed.
function recordAgentShares(db, { settlementId, userId, grossProfit, commission }) {
  if (!commission || commission <= 0) return [];
  const period = agents.currentPeriod();
  const shares = [];
  let child = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!child) return shares;
  let childRate = 0;
  // The winner's own rate is 0 (players hold no commission rate);
  // the first ancestor (the agent) earns its full rate, the next
  // earns the difference, and so on up to the master.
  let cur = child.parent_id
    ? db.prepare('SELECT * FROM users WHERE id = ?').get(child.parent_id)
    : null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const ownRate = cur.commission_pct || 0;
    const diff = Math.max(0, ownRate - childRate);
    if (diff > 0) {
      const amount = Math.round(commission * diff / 100);
      if (amount > 0) {
        db.prepare(`INSERT INTO commission_entries
          (id, agent_id, period, source_bet_id, ggr, rate, amount, kind, note, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(id('ce'), cur.id, period, settlementId, grossProfit, diff, amount,
            'commission', `Exchange commission share (${diff}% of ${commission})`, nowIso());
        shares.push({ agentId: cur.id, rate: diff, amount });
      }
    }
    childRate = ownRate;
    if (!cur.parent_id) break;
    cur = db.prepare('SELECT * FROM users WHERE id = ?').get(cur.parent_id);
  }
  return shares;
}

function reverseAgentShares(db, chargeRow) {
  const period = agents.currentPeriod();
  const rows = db.prepare(
    "SELECT * FROM commission_entries WHERE source_bet_id = ? AND kind = 'commission'").all(chargeRow.settlement_id);
  for (const r of rows) {
    db.prepare(`INSERT INTO commission_entries
      (id, agent_id, period, source_bet_id, ggr, rate, amount, kind, note, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(id('ce'), r.agent_id, period, chargeRow.settlement_id, r.ggr, r.rate, -r.amount,
        'reversal', `Reversal of commission share (corrected result)`, nowIso());
  }
  return rows.length;
}

module.exports = {
  MAX_RATE, baseRate, overrideRate, getExchangeCommissionRate,
  computeCommission, setOverride, clearOverride, listOverrides,
  chargeCommission, reverseCommissionForEvent,
  recordAgentShares, reverseAgentShares,
};
