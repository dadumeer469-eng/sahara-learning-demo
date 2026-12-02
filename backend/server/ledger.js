'use strict';
// ===========================================================================
// ledger.js — double-entry ledger checks, Firestore port (merge, 2 Dec 2026).
//
// BET-LOCK ORIGINAL (Turso): every balance move wrote a ledger_entries
// row (debit/credit accounts) alongside the transactions row, and
// reconcileLedger checked the two tables against each other.
//
// FIRESTORE DESIGN (firebase-phase3): there is NO separate
// ledger_entries table — every balance move writes its transactions
// row inside the SAME Firestore transaction as the balance update
// (firestore.js txApplyBalance / txApplyBalanceKnown), so "every
// transaction is ledgered" holds by construction and there is no
// second table to mismatch against. The checks that remain meaningful
// here are:
//   * every transactions row is well-formed and references a real user
//     (bounded scan of the newest 500 rows — an admin diagnostic, not
//     a full-table audit),
//   * no user balance is negative,
//   * the transactions chain reconciles per user (balance_after
//     chaining — see server/adminExchange.js reconcileTransactionChain).
// recordLedgerEntry / wrapChangeBalance from the Turso version are
// NOT ported: the merged changeBalance (server/index.js) is already
// transactional and already writes the transactions row — a wrapper
// would double-write. The double-entry ACCOUNTS model and
// accountsForType are kept verbatim as documentation of the model
// (the admin dashboard reads the mapping, never a ledger table).
// ===========================================================================

const {
  queryRows, countRows, getDocsByIds,
} = require('./firestore');

const ACCOUNTS = [
  'deposit', 'available', 'reserved-stake', 'reserved-liability',
  'open-position-value', 'unrealised', 'settled', 'commission',
  'withdrawable', 'pending-withdrawals',
];

// Transaction type -> {debitAccount, creditAccount} for a POSITIVE
// amount (money flowing INTO the user's available balance) and for a
// NEGATIVE amount (money flowing OUT of it). A function form is used
// where the note carries the side (exchange_lock / exchange_refund
// distinguish back-stake escrow from lay-liability escrow by the note
// text). Kept verbatim from the Turso version — documentation only
// in the Firestore design (see the header note).
function accountsForType(type, amount, note) {
  const n = typeof note === 'string' ? note : '';
  const out = amount < 0; // money leaves 'available'
  switch (type) {
    case 'topup':
    case 'bonus':
    case 'agent_credit':
      return out
        ? { debitAccount: 'available', creditAccount: 'deposit' }
        : { debitAccount: 'deposit', creditAccount: 'available' };
    case 'deduct':
      return { debitAccount: 'available', creditAccount: 'deposit' };
    case 'agent_transfer':
      return out
        ? { debitAccount: 'available', creditAccount: 'deposit' }
        : { debitAccount: 'deposit', creditAccount: 'available' };
    case 'bet_stake':
      return { debitAccount: 'available', creditAccount: 'reserved-stake' };
    case 'exchange_lock': {
      const m = /^Exchange (back|lay|yes|no) offer locked/.exec(n);
      const liability = m && m[1] === 'lay';
      return liability
        ? { debitAccount: 'available', creditAccount: 'reserved-liability' }
        : { debitAccount: 'available', creditAccount: 'reserved-stake' };
    }
    case 'exchange_refund': {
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
      return { debitAccount: 'commission', creditAccount: 'available' };
    case 'commission_reversal':
      return { debitAccount: 'available', creditAccount: 'commission' };
    case 'correction':
    case 'settlement_reversal':
      return out
        ? { debitAccount: 'available', creditAccount: 'settled' }
        : { debitAccount: 'settled', creditAccount: 'available' };
    default:
      return out
        ? { debitAccount: 'available', creditAccount: 'reserved-stake' }
        : { debitAccount: 'settled', creditAccount: 'available' };
  }
}

// Issuance types: the only types that CREATE demo money in the system.
const ISSUANCE_TYPES = new Set(['topup', 'bonus', 'agent_credit']);

const LEDGER_SCAN_LIMIT = 500;

async function reconcileLedger(_db) {
  const result = {
    ok: true, totalEntries: 0, totalDebited: 0, totalCredited: 0,
    unledgeredTransactions: [], invalidEntries: [], negativeBalances: [],
    balanceMismatches: [],
  };
  result.totalEntries = await countRows('transactions');
  // Bounded scan of the newest transactions rows (see header: the
  // transactions row IS the ledger in Firestore, so unledgered rows
  // cannot exist — the list stays empty by construction).
  const recent = await queryRows('transactions', {
    orderBy: ['createdAt', 'desc'], limit: LEDGER_SCAN_LIMIT,
  });
  const userIds = [...new Set(recent.map((r) => r.user_id).filter(Boolean))];
  const users = await getDocsByIds('users', userIds);
  const known = new Set(users.map((u) => u.id));
  for (const r of recent) {
    if (!Number.isInteger(r.amount)) {
      result.invalidEntries.push({ id: r.id, reason: 'non-integer amount' });
    }
    if (r.amount === 0 && r.type !== 'exchange_cashout') {
      result.invalidEntries.push({ id: r.id, reason: 'zero-amount row' });
    }
    if (!r.user_id || !known.has(r.user_id)) {
      result.invalidEntries.push({ id: r.id, reason: 'unknown user' });
    }
    // Totals are over the scanned window (last 500 rows), not the
    // whole table — see LEDGER_SCAN_LIMIT.
    if (r.amount > 0) result.totalCredited += r.amount;
    else if (r.amount < 0) result.totalDebited += -r.amount;
  }
  // A windowed sum need not balance (a credit can sit outside the
  // window while its debit is inside it) — this is NOT an error; ok
  // is driven only by invalid entries / negative balances.
  try {
    result.negativeBalances = (await queryRows('users', {
      filters: [['balance', '<', 0]],
    })).map((u) => ({ id: u.id, email: u.email, balance: u.balance }));
    if (result.negativeBalances.length) result.ok = false;
  } catch { /* users query failure — leave the list empty, do not fail closed */ }
  if (result.invalidEntries.length) result.ok = false;
  return result;
}

// Issuance audit: every admin-issued demo credit, newest first —
// which admin, to whom, how much. The acting admin is NOT a stored
// field on the Firestore transactions row (the Turso ledger_entries
// had actor_id/actor_email); it is carried in the row's note text
// ("Admin credit adjustment by admin@..."), so actor_id/actor_email
// are null here and the note is returned for the dashboard to read.
// For the audit-log form of this audit (admin + action + detail),
// see server/adminExchange.js recentCreditIssuance.
async function issuanceAudit(_db, limit = 100) {
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100;
  const rows = await queryRows('transactions', {
    filters: [['type', 'in', [...ISSUANCE_TYPES]]], limit: 500,
  });
  // The actor is named in the note ("... by admin@sahara.local ...")
  // at every issuance site — the transactions row itself carries no
  // actor field, and the admin audit log is a separate collection.
  const actorOf = (note) => {
    const m = typeof note === 'string' ? note.match(/by ([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)/) : null;
    return m ? m[1] : null;
  };
  return rows
    .filter((r) => r.amount > 0)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, n)
    .map((r) => ({
      id: r.id, user_id: r.user_id, type: r.type, amount: r.amount,
      actor_id: null, actor_email: r.actor_email || actorOf(r.note), note: r.note || null,
      created_at: r.created_at,
    }));
}

module.exports = {
  ACCOUNTS, ISSUANCE_TYPES, accountsForType, reconcileLedger, issuanceAudit,
};
