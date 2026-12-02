'use strict';
const {
  getDoc, queryRows, runTx, txGet, txUpdate, txApplyBalanceKnown,
  nowIso, createdDateFor,
} = require('./firestore');
const { settleExchange, settleExchangeVoid, reverseExchangeSettlement } = require('./exchange');
const commission = require('./commission');
const settlementRecords = require('./settlementRecords');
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
//
// SETTLEMENT HARDENING (Exchange Engine, Module 13 — merged from
// bet-lock, Firestore port):
//   - Every Match Winner settlement is recorded in settlement_records
//     (server/settlementRecords.js). Settling the same result twice is
//     a no-op; settling a DIFFERENT result later is a CORRECTED result
//     — the previous settlement is reversed first (winners give the
//     payout back, commission is reversed, escrow stays locked inside
//     the reopened pairs) and then re-settled. History is never
//     silently overwritten.
//   - COMMISSION (Module 12): winners pay the configured % on NET
//     POSITIVE winnings only (gross = payout - stake; zero on loss /
//     breakeven). The winner is credited (payout - commission), the
//     house is credited the commission, and gross / commission / net
//     stay separate in commission_charges + the ledger. The rate is
//     resolved per bet (user override > market override > base) BEFORE
//     its transaction and passed in as commissionCtx.rate, so no
//     non-transactional read happens inside a transaction.
// ---------------------------------------------------------------------------

// Settle one open bookmaker bet inside a single transaction.
// Returns 1 if it settled, 0 if it was already settled (idempotent).
// `credit` is { amount, type, note } or null for a loss (no credit).
// `commissionCtx` (wins only) is { settlementId, eventId, market,
// rowName, rate }: the commission is charged inside the SAME
// transaction (charge doc + house credit + agent shares commit with
// the winner credit), and the winner is credited the NET amount.
async function settleOneBet(bet, status, credit, commissionCtx) {
  return runTx(async (tx) => {
    const fresh = await txGet(tx, 'bets', bet.id);
    if (!fresh || fresh.status !== 'open') return 0;
    // ALL reads happen before ALL writes: Firestore transactions forbid
    // reads-after-writes, so the owner row is fetched BEFORE the status
    // update below.
    const owner = credit && credit.amount > 0
      ? await txGet(tx, 'users', fresh.user_id)
      : null;
    let netCredit = credit;
    if (owner && commissionCtx && credit && credit.type === 'bet_win') {
      const payout = Math.round(fresh.potential_return);
      const gross = payout - fresh.stake;
      const charge = await commission.chargeCommissionTx(tx, {
        settlementId: commissionCtx.settlementId,
        userId: fresh.user_id, eventId: commissionCtx.eventId,
        market: commissionCtx.market, rowName: commissionCtx.rowName,
        grossProfit: gross, rate: commissionCtx.rate, refType: 'commission',
      });
      const net = payout - charge.commission;
      netCredit = {
        amount: net, type: 'bet_win',
        note: credit.note + (charge.commission > 0
          ? ` — gross ${payout}, commission ${charge.commission} (${charge.rate}%), net ${net}` : ''),
      };
    }
    // settled_date (PKT YYYY-MM-DD) is written alongside settled_at —
    // report code filters on it (agents.js GGR), and settled_at alone
    // cannot be filtered by date in Firestore.
    const settledAt = nowIso();
    txUpdate(tx, 'bets', fresh.id, { status, settled_at: settledAt, settled_date: createdDateFor(settledAt) });
    if (owner && netCredit && netCredit.amount > 0) {
      await txApplyBalanceKnown(tx, owner, netCredit.amount, netCredit.type, netCredit.note);
    }
    return 1;
  });
}

// Reverse the bookmaker bets of a previous settlement (correction):
// won bets give their payout back (payout MINUS the commission they
// were charged — the house returns the commission separately via
// reverseCommissionForEvent), lost bets just reopen. Pre-checks every
// debit FIRST: if any winner already spent the payout, the correction
// is refused with an Error before anything is mutated (a balance can
// never go below zero).
async function reverseBookmakerBets(_db, changeBalance, ev) {
  const settled = await queryRows('bets', {
    filters: [['eventId', '==', ev.id], ['status', 'in', ['won', 'lost']]],
  });
  const debits = [];
  for (const bet of settled) {
    if (bet.status !== 'won') continue;
    const owner = await getDoc('users', bet.user_id);
    if (!owner) continue;
    const charge = await getDoc('commission_charges', `bet:${bet.id}`);
    const received = Math.round(bet.potential_return) - (charge ? charge.amount : 0);
    if (received > (owner.balance || 0)) {
      throw new Error(
        `correction blocked: ${owner.email || owner.id} already spent the winnings of bet ${bet.id} `
        + `(needs ${received}, has ${owner.balance}) — deduct them first`);
    }
    debits.push({ bet, received });
  }
  for (const { bet, received } of debits) {
    await runTx(async (tx) => {
      const fresh = await txGet(tx, 'bets', bet.id);
      if (!fresh || fresh.status !== 'won') return;
      const ownerRow = await txGet(tx, 'users', fresh.user_id);
      if (ownerRow && received > 0) {
        await txApplyBalanceKnown(tx, ownerRow, -received, 'settlement_reversal',
          `Bet ${bet.id} payout reversed — corrected result (${ev.home} vs ${ev.away})`);
      }
      txUpdate(tx, 'bets', fresh.id, { status: 'open', settled_at: null, settled_date: null });
    });
  }
  for (const bet of settled) {
    if (bet.status !== 'lost') continue;
    await runTx(async (tx) => {
      const fresh = await txGet(tx, 'bets', bet.id);
      if (!fresh || fresh.status !== 'lost') return;
      txUpdate(tx, 'bets', fresh.id, { status: 'open', settled_at: null, settled_date: null });
    });
  }
  return settled.length;
}

async function settleEvent(_db, changeBalance, ev, winner, result) {
  const decision = await settlementRecords.settlementDecision(_db,
    { eventId: ev.id, market: 'Match Winner', rowName: '', result: winner });
  if (decision.action === 'duplicate') return 0; // already settled — single credit, guaranteed
  if (decision.action === 'correct') {
    // Corrected result: reverse the old settlement (bets + pairs +
    // commission) BEFORE re-settling. Any refusal (e.g. a winner who
    // spent the payout) aborts here with nothing half-applied.
    await reverseBookmakerBets(_db, changeBalance, ev);
    await reverseExchangeSettlement(_db, changeBalance, ev, 'Match Winner', '');
    await commission.reverseCommissionForEvent(_db, changeBalance, ev.id, 'Match Winner', '');
  }
  const open = await queryRows('bets', {
    filters: [['eventId', '==', ev.id], ['status', '==', 'open']],
  });
  let settled = 0;
  for (const bet of open) {
    const won = bet.selection === winner;
    let commissionCtx = null;
    if (won) {
      const rate = await commission.getExchangeCommissionRate(_db, { market: 'Match Winner', userId: bet.user_id });
      commissionCtx = {
        settlementId: `bet:${bet.id}`, eventId: ev.id,
        market: 'Match Winner', rowName: '', rate,
      };
    }
    settled += await settleOneBet(bet, won ? 'won' : 'lost', won ? {
      amount: Math.round(bet.potential_return),
      type: 'bet_win',
      note: `Bet ${bet.id} won (result: ${winner} won)`,
    } : null, commissionCtx);
  }
  // Exchange positions on the same event settle off the SAME winner, so
  // bookmaker and exchange outcomes can never disagree (server/exchange.js).
  settled += await settleExchange(_db, changeBalance, ev, winner);
  if (decision.action === 'correct') {
    await settlementRecords.updateSettlement(_db,
      { eventId: ev.id, market: 'Match Winner', rowName: '', result: winner, resultType: 'corrected' });
  } else if (settled > 0) {
    // Record only when something actually settled — an empty settle
    // must not poison a later first settlement of this event.
    await settlementRecords.recordSettlement(_db,
      { eventId: ev.id, market: 'Match Winner', rowName: '', result: winner, resultType: 'settled' });
  }
  return settled;
}

// Void settlement — used when a match produces no winner (drawn, abandoned,
// no result, washed out). Every open bet is marked 'refunded' and its stake
// is credited back through the ledger. A previous WIN settlement corrected
// to void reverses first (same correction discipline as settleEvent).
async function settleEventVoid(_db, changeBalance, ev, result) {
  const decision = await settlementRecords.settlementDecision(_db,
    { eventId: ev.id, market: 'Match Winner', rowName: '', result: 'void' });
  if (decision.action === 'duplicate') return 0;
  if (decision.action === 'correct') {
    await reverseBookmakerBets(_db, changeBalance, ev);
    await reverseExchangeSettlement(_db, changeBalance, ev, 'Match Winner', '');
    await commission.reverseCommissionForEvent(_db, changeBalance, ev.id, 'Match Winner', '');
  }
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
  if (decision.action === 'correct') {
    await settlementRecords.updateSettlement(_db,
      { eventId: ev.id, market: 'Match Winner', rowName: '', result: 'void', resultType: 'corrected' });
  } else if (refunded > 0) {
    await settlementRecords.recordSettlement(_db,
      { eventId: ev.id, market: 'Match Winner', rowName: '', result: 'void', resultType: 'settled' });
  }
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
// Commission (Module 12) applies to won line bets on net positive
// winnings, same as every other market.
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
      let commissionCtx = null;
      if (won) {
        const rate = await commission.getExchangeCommissionRate(_db, { market: bet.market, userId: bet.user_id });
        commissionCtx = {
          settlementId: `linebet:${bet.id}`, eventId: ev.id,
          market: bet.market, rowName: '', rate,
        };
      }
      settled += await settleOneBet(bet, won ? 'won' : 'lost', won ? {
        amount: Math.round(bet.potential_return),
        type: 'bet_win',
        note: `Bet ${bet.id} won (fancy ${bet.market}: actual ${actual})`,
      } : null, commissionCtx);
    }
  }
  return settled;
}

module.exports = { settleEvent, settleEventVoid, settleLineBets };
