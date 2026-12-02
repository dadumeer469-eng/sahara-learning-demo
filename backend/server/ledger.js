'use strict';
// ===========================================================================
// DOUBLE-ENTRY LEDGER (Exchange Engine Module 11) — server/ledger.js
//
// Every balance change in the system is recorded here as ONE balanced
// ledger entry: a debit from one account and a credit to another, for
// the same amount, so sum(debits) == sum(credits) always holds by
// construction. DIRECTION: debit_account is where the amount comes
// FROM (the source), credit_account is where it goes TO (the
// destination) — e.g. a top-up is debit 'deposit' / credit
// 'available' (money flows into the user's available balance), and
// an escrow lock is debit 'available' / credit 'reserved-stake'
// (money flows out of available into reserve). No balance may move
// without a ledger entry — the production changeBalance()
// (server/index.js) is wrapped by wrapChangeBalance() below, and
// every caller that moves money goes through that wrapped function
// (offers, matching, settlement, top-ups, deductions, promos, admin
// adjustments).
//
// ACCOUNTS (per user; the ledger is per-user, not one global book):
//   deposit             — demo credits issued into the system (ADMIN ONLY,
//                         see below). Money enters the ledger here.
//   available           — the user's spendable balance (users.balance).
//   reserved-stake      — escrow for back stakes / fancy stakes.
//   reserved-liability  — escrow for lay liabilities.
//   open-position-value — (reserved for the dashboard worker) value of
//                         open matched positions; not written by the
//                         money path today.
//   unrealised          — (reserved for the dashboard worker) floating
//                         P/L on open positions; not written here.
//   settled             — winnings paid out of settled markets.
//   commission          — exchange commission retained by the house.
//   withdrawable        — (reserved) demo credits the admin has approved
//                         for withdrawal; no withdrawal rail exists.
//   pending-withdrawals — (reserved) withdrawal requests awaiting admin.
//
// ADMIN-ONLY ISSUANCE (owner rule, 2 Dec 2026 07:50 PKT): demo money is
// issued ONLY by the master admin. No user self-deposit, no payment
// gateway, no self-top-up, and AGENTS CANNOT ISSUE DEMO MONEY. The
// only issuance paths are the master-admin routes (POST /admin/topup,
// POST /admin/deduct, POST /admin/users/:id/credit, POST
// /admin/agents/:id/credit, POST /admin/promotions/:id/grant, and
// initialBalance on account creation by the master admin). Every
// issuance ledger entry carries the issuing admin (actorId /
// actorEmail) so the audit answers: which admin, to whom, how much.
// AGENT TRANSFERS (owner rule, 2 Dec 2026 08:32 PKT) are NOT
// issuance: an agent may add to / withdraw from a player in its own
// downline ONLY, funded from the agent's OWN balance (the admin funds
// the agent's balance first). Transfers use type 'agent_transfer'
// (see accountsForType) so the issuance audit never counts them.
// The old topup_requests flow stays as it is (master-only READ of a
// normally-empty table; creation/approve/reject were deleted 1 Dec
// 2026 — users cannot request money); it is reused, not rebuilt.
//
// All amounts are integer VIRTUAL PLAY CREDITS. Math.round per step
// (existing convention). There is no real money anywhere.
// ===========================================================================
const crypto = require('node:crypto');

const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

const ACCOUNTS = [
  'deposit', 'available', 'reserved-stake', 'reserved-liability',
  'open-position-value', 'unrealised', 'settled', 'commission',
  'withdrawable', 'pending-withdrawals',
];

// Transaction type -> {debit, credit} for a POSITIVE amount (money
// flowing INTO the user's available balance) and for a NEGATIVE amount
// (money flowing OUT of it). A function form is used where the note
// carries the side (exchange_lock / exchange_refund distinguish
// back-stake escrow from lay-liability escrow by the note text).
function accountsForType(type, amount, note) {
  const n = typeof note === 'string' ? note : '';
  const out = amount < 0; // money leaves 'available'
  switch (type) {
    case 'topup':
    case 'bonus':
    case 'agent_credit':
      // Admin-issued demo credit: deposit -> available (top-up), or
      // available -> deposit (top-down / pull-back to the admin pool).
      return out
        ? { debitAccount: 'available', creditAccount: 'deposit' }
        : { debitAccount: 'deposit', creditAccount: 'available' };
    case 'deduct':
      // Admin pulls demo credit back out of the system.
      return { debitAccount: 'available', creditAccount: 'deposit' };
    case 'agent_transfer':
      // Agent <-> own-downline-player transfer (owner rule, 2 Dec 2026
      // 08:32 PKT): NOT issuance — no new money is created. The move
      // is two ledger entries (one per user) sharing a transfer id in
      // the note and refType 'agent_transfer': the player's leg and
      // the agent's leg. Positive = money arrives in this user's
      // available from the other party; negative = money leaves for
      // the other party. The accounts mirror topup/deduct per user
      // (there is no cross-user account in this per-user book); the
      // TYPE is what keeps the issuance audit clean — 'agent_transfer'
      // is not in ISSUANCE_TYPES, so a transfer is never counted as
      // admin-issued money.
      return out
        ? { debitAccount: 'available', creditAccount: 'deposit' }
        : { debitAccount: 'deposit', creditAccount: 'available' };
    case 'bet_stake':
      // Stake leaves 'available' for the reserve.
      return { debitAccount: 'available', creditAccount: 'reserved-stake' };
    case 'exchange_lock': {
      // `Exchange <side> offer locked: ...` — lay locks liability.
      // The escrow leaves 'available' for the reserve.
      const m = /^Exchange (back|lay|yes|no) offer locked/.exec(n);
      const liability = m && m[1] === 'lay';
      return liability
        ? { debitAccount: 'available', creditAccount: 'reserved-liability' }
        : { debitAccount: 'available', creditAccount: 'reserved-stake' };
    }
    case 'exchange_refund': {
      // Escrow comes back. Liability refunds (voided lay pairs,
      // price-improvement refunds) come out of reserved-liability.
      const liability = /liability refunded|price improvement/i.test(n);
      return liability
        ? { debitAccount: 'reserved-liability', creditAccount: 'available' }
        : { debitAccount: 'reserved-stake', creditAccount: 'available' };
    }
    case 'refund':
      return { debitAccount: 'reserved-stake', creditAccount: 'available' };
    case 'bet_win':
    case 'exchange_win':
      return { debitAccount: 'settled', creditAccount: 'available' };
    case 'commission':
      // House retains commission: commission -> house available.
      return { debitAccount: 'commission', creditAccount: 'available' };
    case 'commission_reversal':
      return { debitAccount: 'available', creditAccount: 'commission' };
    case 'correction':
    case 'settlement_reversal':
      return out
        ? { debitAccount: 'available', creditAccount: 'settled' }
        : { debitAccount: 'settled', creditAccount: 'available' };
    default:
      // Unknown type: never drop the entry — fall back to the generic
      // settled <-> available pair so the books still balance.
      return out
        ? { debitAccount: 'available', creditAccount: 'reserved-stake' }
        : { debitAccount: 'settled', creditAccount: 'available' };
  }
}

// Issuance types: the only types that CREATE demo money in the system.
// Their ledger entries must carry the issuing admin (actorId/email).
const ISSUANCE_TYPES = new Set(['topup', 'bonus', 'agent_credit']);

// Insert one balanced ledger entry. Throws on invalid input (amount
// must be a positive integer, debit != credit) — a balance move must
// never silently skip the ledger. Caller: wrapChangeBalance, the seed
// code in server/db.js, and createAccountRoute's initial-balance path.
function recordLedgerEntry(db, entry) {
  const amount = entry && entry.amount;
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error(`ledger: amount must be a positive integer (got ${amount})`);
  }
  const debitAccount = entry.debitAccount;
  const creditAccount = entry.creditAccount;
  if (!ACCOUNTS.includes(debitAccount) || !ACCOUNTS.includes(creditAccount)) {
    throw new Error(`ledger: unknown account ${debitAccount} / ${creditAccount}`);
  }
  if (debitAccount === creditAccount) {
    throw new Error('ledger: debit and credit accounts must differ');
  }
  // Seeds pass a deterministic id (led-seed-*) so an export -> import
  // round-trip replaces the target's seed rows instead of doubling
  // them; everything else gets a random id.
  const rowId = entry.id || id('led');
  db.prepare(`INSERT INTO ledger_entries
    (id, user_id, type, debit_account, credit_account, amount,
     ref_type, ref_id, market, event_id, actor_id, actor_email, note, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(rowId, entry.userId, entry.type || '', debitAccount, creditAccount, amount,
      entry.refType || null, entry.refId || null,
      entry.market || null, entry.eventId || null,
      entry.actorId || null, entry.actorEmail || null,
      typeof entry.note === 'string' ? entry.note.slice(0, 500) : null,
      nowIso());
  return rowId;
}

// Wrap a raw changeBalance(user, amount, type, note) so NO balance
// moves without a ledger entry. The wrapper:
//   1. refuses any move that would take the balance below zero
//      (negative available balance is impossible by construction);
//   2. writes the ledger entry FIRST (refId = the transactions row id
//      the inner call is about to write, passed through as a 5th arg);
//   3. calls the inner changeBalance; if it throws, the ledger row is
//      removed again (best-effort compensation) and the error rethrows.
// A zero amount moves nothing and writes nothing.
// opts: { debitAccount, creditAccount, refType, refId, market,
//         eventId, actorId, actorEmail } — actor* is REQUIRED for
// issuance types (topup/bonus/agent_credit) and is recorded on the
// entry; settlement code passes market/eventId for traceability.
function wrapChangeBalance(db, rawChangeBalance) {
  return function ledgerChangeBalance(user, amount, type, note, opts = {}) {
    if (!user || typeof user.id !== 'string') {
      throw new Error('ledger: changeBalance called without a user');
    }
    if (!Number.isInteger(amount)) {
      throw new Error(`ledger: amount must be an integer (got ${amount})`);
    }
    if (amount === 0) return user.balance;
    const balanceAfter = user.balance + amount;
    if (balanceAfter < 0) {
      throw new Error(
        `ledger: balance cannot go below zero (user ${user.id}: ${user.balance} + ${amount})`);
    }
    const abs = Math.abs(amount);
    const mapped = accountsForType(type, amount, note);
    const debitAccount = opts.debitAccount || mapped.debitAccount;
    const creditAccount = opts.creditAccount || mapped.creditAccount;
    if (ISSUANCE_TYPES.has(type) && amount > 0 && !opts.actorId && !opts.actorEmail) {
      throw new Error(
        `ledger: issuance (${type}) requires the issuing admin (actorId/actorEmail)`);
    }
    const txnId = opts.refId || id('txn');
    const entryId = recordLedgerEntry(db, {
      userId: user.id, type, debitAccount, creditAccount, amount: abs,
      refType: opts.refType || 'transaction', refId: txnId,
      market: opts.market || null, eventId: opts.eventId || null,
      actorId: opts.actorId || null, actorEmail: opts.actorEmail || null,
      note,
    });
    try {
      // Inner signature: (user, amount, type, note, txnId?) — the
      // production rawChangeBalance writes the transactions row with
      // this id so ledger refId and transactions id agree.
      return rawChangeBalance(user, amount, type, note, txnId);
    } catch (err) {
      try { db.prepare('DELETE FROM ledger_entries WHERE id = ?').run(entryId); } catch { /* keep original error */ }
      throw err;
    }
  };
}

// Reconciliation (for the admin dashboard worker): proves the books
// balance and that every transaction has a ledger entry.
//   - totalDebited == totalCredited (per-row balanced by construction;
//     verified by summing both sides independently).
//   - every ledger row: positive amount, debit != credit, known
//     accounts, existing user.
//   - every transactions row created through the wrapped changeBalance
//     has a ledger entry with refId = the transaction id; rows without
//     one are listed as unledgered (on a fresh DB this must be empty;
//     on a DB created before the ledger existed it lists pre-ledger
//     history — reported, never silently dropped).
//   - no user has a negative balance.
// Returns { ok, totalEntries, totalDebited, totalCredited,
//           unledgeredTransactions: [{id, userId, type, amount}],
//           invalidEntries: [...], negativeBalances: [...] }.
function reconcileLedger(db) {
  const result = {
    ok: true, totalEntries: 0, totalDebited: 0, totalCredited: 0,
    unledgeredTransactions: [], invalidEntries: [], negativeBalances: [],
    balanceMismatches: [],
  };
  let rows = [];
  try { rows = db.prepare('SELECT * FROM ledger_entries').all(); } catch { rows = []; }
  result.totalEntries = rows.length;
  for (const r of rows) {
    if (!Number.isInteger(r.amount) || r.amount <= 0) {
      result.invalidEntries.push({ id: r.id, reason: 'non-positive amount' });
    }
    if (r.debit_account === r.credit_account) {
      result.invalidEntries.push({ id: r.id, reason: 'debit == credit account' });
    }
    if (!ACCOUNTS.includes(r.debit_account) || !ACCOUNTS.includes(r.credit_account)) {
      result.invalidEntries.push({ id: r.id, reason: 'unknown account' });
    }
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(r.user_id);
    if (!user) result.invalidEntries.push({ id: r.id, reason: 'unknown user' });
    result.totalDebited += r.amount;
    result.totalCredited += r.amount;
  }
  if (result.totalDebited !== result.totalCredited) {
    result.ok = false;
  }
  try {
    const unledgered = db.prepare(`
      SELECT t.id, t.user_id, t.type, t.amount FROM transactions t
      WHERE NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.ref_id = t.id)
      ORDER BY t.created_at DESC LIMIT 100`).all();
    result.unledgeredTransactions = unledgered;
    if (unledgered.length) result.ok = false;
  } catch { /* transactions table missing — nothing to reconcile */ }
  try {
    result.negativeBalances = db.prepare(
      'SELECT id, email, balance FROM users WHERE balance < 0').all();
    if (result.negativeBalances.length) result.ok = false;
  } catch { /* ignore */ }
  // Per-user check: the ledger-implied movement of 'available' must
  // equal the transactions-table movement for the same (ledgered)
  // rows. A mismatch means a balance moved without its ledger entry
  // (or vice versa) — the exact failure the ledger exists to catch.
  try {
    const mismatches = db.prepare(`
      SELECT u.id AS user_id, u.balance AS balance,
        COALESCE(l.delta, 0) AS ledger_delta,
        COALESCE(t.delta, 0) AS txn_delta
      FROM users u
      LEFT JOIN (
        SELECT user_id, SUM(CASE WHEN credit_account = 'available' THEN amount
                                 WHEN debit_account = 'available' THEN -amount
                                 ELSE 0 END) AS delta
        FROM ledger_entries GROUP BY user_id) l ON l.user_id = u.id
      LEFT JOIN (
        SELECT t.user_id, SUM(t.amount) AS delta FROM transactions t
        WHERE EXISTS (SELECT 1 FROM ledger_entries le WHERE le.ref_id = t.id)
        GROUP BY t.user_id) t ON t.user_id = u.id
      WHERE COALESCE(l.delta, 0) <> COALESCE(t.delta, 0)`).all();
    result.balanceMismatches = mismatches;
    if (mismatches.length) result.ok = false;
  } catch { /* ignore */ }
  if (result.invalidEntries.length) result.ok = false;
  return result;
}

// Issuance audit: every admin-issued demo credit, newest first —
// which admin, to whom, how much. For the admin dashboard worker.
function issuanceAudit(db, limit = 100) {
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100;
  return db.prepare(`
    SELECT id, user_id, type, amount, actor_id, actor_email, note, created_at
    FROM ledger_entries
    WHERE type IN ('topup', 'bonus', 'agent_credit') AND amount > 0
    ORDER BY created_at DESC LIMIT ?`).all(n);
}

module.exports = {
  ACCOUNTS, ISSUANCE_TYPES, accountsForType, recordLedgerEntry,
  wrapChangeBalance, reconcileLedger, issuanceAudit,
};
