'use strict';
const {
  getDoc, queryRows, runTx, txGet, txUpdate, txApplyBalanceKnown,
  nowIso, createdDateFor,
} = require('./firestore');
const { settleExchange, settleExchangeVoid } = require('./exchange');
// ---------------------------------------------------------------------------
// Shared settlement logic — ONE implementation, two callers:
//   1. POST /demo/events/:id/result   (a human posts a final score)
//   2. The simulated live-cricket engine (server/live.js) when a match ends
// Marks the event finished with the given result and settles every open bet
// on it: winners are credited their potential return in VIRTUAL PLAY CREDITS
// through a Firestore transaction, so every credit movement is written to
// the transactions ledger. Losers simply lose their (already debited)
// stake. There is no real money anywhere in this flow.
//
// FIRESTORE SETTLEMENT RULES (Phase 3):
//   - Every bet settles inside its OWN transaction, guarded by the
//     status transition: the bet doc is re-read inside the transaction
//     and the credit is applied ONLY if it is still `open`. A second
//     settle run over the same event finds no open docs and pays 0 —
//     settlement is idempotent, which the old code was NOT (it relied
//     on single-threaded execution + the RAM finished marker).
//   - The status update and the winner credit happen in the SAME
//     transaction — a crash between them can no longer leave a bet
//     marked won without its credit (or vice versa).
//   - Bets settle SEQUENTIALLY (never Promise.all over the same user
//     doc — concurrent transactions on one user contend and retry).
//   - The event itself is NOT updated here — events live in the
//     in-memory live store (server/liveStore.js), never in Firestore.
//     The caller marks the mirror entry finished (liveStore.markFinished)
//     AFTER this function returns, i.e. after the Firestore commits.
// ---------------------------------------------------------------------------

// Settle one open bookmaker bet inside a single transaction.
// Returns 1 if it settled, 0 if it was already settled (idempotent).
async function settleOneBet(bet, status, credit) {
  return runTx(async (tx) => {
    const fresh = await txGet(tx, 'bets', bet.id);
    if (!fresh || fresh.status !== 'open') return 0;
    // ALL reads happen before ALL writes: Firestore transactions forbid
    // reads-after-writes, so the owner row is fetched BEFORE the status
    // update below.
    const owner = credit && credit.amount > 0
      ? await txGet(tx, 'users', fresh.user_id)
      : null;
    // settled_date (PKT YYYY-MM-DD) is written alongside settled_at —
    // report code filters on it (agents.js GGR), and settled_at alone
    // cannot be filtered by date in Firestore.
    const settledAt = nowIso();
    txUpdate(tx, 'bets', fresh.id, { status, settled_at: settledAt, settled_date: createdDateFor(settledAt) });
    if (owner) {
      await txApplyBalanceKnown(tx, owner, credit.amount, credit.type, credit.note);
    }
    return 1;
  });
}

async function settleEvent(_db, changeBalance, ev, winner, result) {
  const open = await queryRows('bets', {
    filters: [['eventId', '==', ev.id], ['status', '==', 'open']],
  });
  let settled = 0;
  for (const bet of open) {
    const won = bet.selection === winner;
    settled += await settleOneBet(bet, won ? 'won' : 'lost', won ? {
      amount: Math.round(bet.potential_return),
      type: 'bet_win',
      note: `Bet ${bet.id} won (result: ${winner} won)`,
    } : null);
  }
  // Exchange positions on the same event settle off the SAME winner, so
  // bookmaker and exchange outcomes can never disagree (server/exchange.js).
  settled += await settleExchange(_db, changeBalance, ev, winner);
  return settled;
}

// Void settlement — used when a match produces no winner (drawn, abandoned,
// no result, washed out). Every open bet is marked 'refunded' and its stake
// is credited back through the ledger.
async function settleEventVoid(_db, changeBalance, ev, result) {
  const open = await queryRows('bets', {
    filters: [['eventId', '==', ev.id], ['status', '==', 'open']],
  });
  let refunded = 0;
  for (const bet of open) {
    refunded += await settleOneBet(bet, 'refunded', {
      amount: bet.stake,
      type: 'refund',
      note: `Bet ${bet.id} refunded — match void (${(result && result.reason) || 'no result'})`,
    });
  }
  // Exchange pairs and resting offers are refunded in full on a void too.
  refunded += await settleExchangeVoid(_db, changeBalance, ev);
  return refunded;
}

// Line-market settlement — used by the fancy/session markets (realdata.js)
// when an over ends, an innings ends, or a wicket falls. Each open bet on
// the named market(s) carries its OWN locked line inside its selection
// text ("Over 145.5" / "Under 145.5"), so bets placed at different times
// (different lines) all settle correctly against the single actual value:
//   Over  wins when actual > line;  Under wins when actual < line.
// (.5 lines make pushes impossible.) Pass actual === null to VOID the
// market instead — every open bet is refunded through the ledger (used
// when an innings ends before the next wicket falls, etc.).
async function settleLineBets(_db, changeBalance, ev, marketNames, actual) {
  const names = Array.isArray(marketNames) ? marketNames : [marketNames];
  if (!names.length) return 0;
  const open = await queryRows('bets', {
    filters: [['eventId', '==', ev.id], ['status', '==', 'open'], ['market', 'in', names]],
  });
  let settled = 0;
  for (const bet of open) {
    if (actual === null) {
      settled += await settleOneBet(bet, 'refunded', {
        amount: bet.stake,
        type: 'refund',
        note: `Bet ${bet.id} refunded — fancy market void (${bet.market})`,
      });
    } else {
      const parsed = /^(Over|Under)\s+([\d.]+)$/.exec(bet.selection || '');
      const won = parsed
        ? (parsed[1] === 'Over' ? actual > Number(parsed[2]) : actual < Number(parsed[2]))
        : false;
      settled += await settleOneBet(bet, won ? 'won' : 'lost', won ? {
        amount: Math.round(bet.potential_return),
        type: 'bet_win',
        note: `Bet ${bet.id} won (fancy ${bet.market}: actual ${actual})`,
      } : null);
    }
  }
  return settled;
}

module.exports = { settleEvent, settleEventVoid, settleLineBets };
