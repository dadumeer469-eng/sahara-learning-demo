'use strict';
const { settleExchange, settleExchangeVoid, reverseExchangeSettlement } = require('./exchange');
const commission = require('./commission');
const settlementRecords = require('./settlementRecords');
// ---------------------------------------------------------------------------
// Shared settlement logic — ONE implementation, two callers:
//   1. POST /demo/events/:id/result   (a human posts a final score)
//   2. The simulated live-cricket engine (server/live.js) when a match ends
// Marks the event finished with the given result and settles every open bet
// on it: winners are credited their potential return in VIRTUAL PLAY CREDITS
// through the caller's changeBalance(), so every credit movement is written
// to the transactions ledger AND the double-entry ledger. Losers simply
// lose their (already debited) stake. There is no real money anywhere
// in this flow.
//
// SETTLEMENT IDEMPOTENCY + CORRECTION (Exchange Engine, Module 13):
// every Match Winner settlement is recorded in settlement_records
// (server/settlementRecords.js). Settling the same result twice is a
// no-op (duplicate settlement can never credit twice); settling a
// DIFFERENT result later is a CORRECTED result — the previous
// settlement is reversed first (the winner gives the payout back —
// reversal ledger entries — and the commission is reversed; the
// escrow stays locked inside the reopened pairs) and then re-settled.
// History is never silently overwritten.
// COMMISSION (Module 12): winners pay the configured % on NET
// POSITIVE winnings only (gross = payout - stake; zero on loss /
// breakeven). The winner is credited (payout - commission), the house
// is credited the commission, and gross / commission / net stay
// separate in commission_charges + the ledger.
// ---------------------------------------------------------------------------

// Reverse the bookmaker bets of a previous settlement (correction):
// won bets give their payout back (payout MINUS the commission they
// were charged — the house returns the commission separately via
// reverseCommissionForEvent), lost bets just reopen. Pre-checks every
// debit FIRST: if any winner already spent the payout, the correction
// is refused with an Error before anything is mutated (a balance can
// never go below zero).
function reverseBookmakerBets(db, changeBalance, ev) {
  const settled = db.prepare(
    "SELECT * FROM bets WHERE event_id = ? AND status IN ('won', 'lost')").all(ev.id);
  for (const bet of settled) {
    if (bet.status !== 'won') continue;
    const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
    if (!owner) continue;
    const charge = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?')
      .get(`bet:${bet.id}`);
    const received = Math.round(bet.potential_return) - (charge ? charge.amount : 0);
    if (received > owner.balance) {
      throw new Error(
        `correction blocked: ${owner.email || owner.id} already spent the winnings of bet ${bet.id} `
        + `(needs ${received}, has ${owner.balance}) — deduct them first`);
    }
  }
  for (const bet of settled) {
    if (bet.status === 'won') {
      const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
      if (owner) {
        const charge = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?')
          .get(`bet:${bet.id}`);
        const received = Math.round(bet.potential_return) - (charge ? charge.amount : 0);
        if (received > 0) {
          changeBalance(owner, -received, 'settlement_reversal',
            `Bet ${bet.id} payout reversed — corrected result (${ev.home} vs ${ev.away})`,
            { market: 'Match Winner', eventId: ev.id });
        }
      }
    }
    db.prepare("UPDATE bets SET status = 'open', settled_at = NULL WHERE id = ?").run(bet.id);
  }
  return settled.length;
}

function settleEvent(db, changeBalance, ev, winner, result) {
  // NOTE (live/Turso split, 1 Dec 2026): the event itself is NOT
  // updated here any more — events live in the in-memory live store
  // (server/liveStore.js), never in Turso. The caller marks the mirror
  // entry finished (liveStore.markFinished). Only bet/balance writes
  // (the bet lifecycle) touch Turso.
  const decision = settlementRecords.settlementDecision(db,
    { eventId: ev.id, market: 'Match Winner', rowName: '', result: winner });
  if (decision.action === 'duplicate') return 0; // already settled — single credit, guaranteed
  if (decision.action === 'correct') {
    // Corrected result: reverse the old settlement (bets + pairs +
    // commission) BEFORE re-settling. Any refusal (e.g. a winner who
    // spent the payout) aborts here with nothing half-applied.
    reverseBookmakerBets(db, changeBalance, ev);
    reverseExchangeSettlement(db, changeBalance, ev, 'Match Winner', '');
    commission.reverseCommissionForEvent(db, changeBalance, ev.id, 'Match Winner', '');
  }
  const open = db.prepare("SELECT * FROM bets WHERE event_id = ? AND status = 'open'").all(ev.id);
  let settled = 0;
  for (const bet of open) {
    const won = bet.selection === winner;
    db.prepare('UPDATE bets SET status = ?, settled_at = ? WHERE id = ?')
      .run(won ? 'won' : 'lost', new Date().toISOString(), bet.id);
    if (won) {
      const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
      if (owner) {
        const payout = Math.round(bet.potential_return);
        const gross = payout - bet.stake; // net positive winnings only
        const charge = commission.chargeCommission(db, changeBalance, {
          settlementId: `bet:${bet.id}`, userId: owner.id,
          eventId: ev.id, market: 'Match Winner', grossProfit: gross,
          refType: 'commission',
        });
        const net = payout - charge.commission;
        if (net > 0) {
          changeBalance(owner, net, 'bet_win',
            `Bet ${bet.id} won (result: ${winner} won)`
            + (charge.commission > 0 ? ` — gross ${payout}, commission ${charge.commission} (${charge.rate}%), net ${net}` : ''),
            { market: 'Match Winner', eventId: ev.id });
        }
      }
    }
    settled += 1;
  }
  // Exchange positions on the same event settle off the SAME winner, so
  // bookmaker and exchange outcomes can never disagree (server/exchange.js).
  settled += settleExchange(db, changeBalance, ev, winner);
  if (decision.action === 'correct') {
    settlementRecords.updateSettlement(db,
      { eventId: ev.id, market: 'Match Winner', rowName: '', result: winner, resultType: 'corrected' });
  } else if (settled > 0) {
    // Record only when something actually settled — an empty settle
    // must not poison a later first settlement of this event.
    settlementRecords.recordSettlement(db,
      { eventId: ev.id, market: 'Match Winner', rowName: '', result: winner, resultType: 'settled' });
  }
  return settled;
}

// Void settlement — used when a match produces no winner (drawn, abandoned,
// no result, washed out, postponed). Every open bet is marked 'refunded'
// and its stake is credited back through changeBalance(), so the refund
// lands in the transactions ledger like every other credit movement.
// A previous WIN settlement corrected to void reverses first (same
// correction discipline as settleEvent).
function settleEventVoid(db, changeBalance, ev, result) {
  // NOTE (live/Turso split, 1 Dec 2026): see settleEvent above — the
  // mirror entry is marked finished by the caller, not here.
  const decision = settlementRecords.settlementDecision(db,
    { eventId: ev.id, market: 'Match Winner', rowName: '', result: 'void' });
  if (decision.action === 'duplicate') return 0;
  if (decision.action === 'correct') {
    reverseBookmakerBets(db, changeBalance, ev);
    reverseExchangeSettlement(db, changeBalance, ev, 'Match Winner', '');
    commission.reverseCommissionForEvent(db, changeBalance, ev.id, 'Match Winner', '');
  }
  const open = db.prepare("SELECT * FROM bets WHERE event_id = ? AND status = 'open'").all(ev.id);
  let refunded = 0;
  for (const bet of open) {
    db.prepare("UPDATE bets SET status = 'refunded', settled_at = ? WHERE id = ?")
      .run(new Date().toISOString(), bet.id);
    const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
    if (owner) {
      changeBalance(owner, bet.stake, 'refund',
        `Bet ${bet.id} refunded — match void (${result.reason || 'no result'})`,
        { market: 'Match Winner', eventId: ev.id });
    }
    refunded += 1;
  }
  // Exchange pairs and resting offers are refunded in full on a void too.
  refunded += settleExchangeVoid(db, changeBalance, ev);
  if (decision.action === 'correct') {
    settlementRecords.updateSettlement(db,
      { eventId: ev.id, market: 'Match Winner', rowName: '', result: 'void', resultType: 'corrected' });
  } else if (refunded > 0) {
    settlementRecords.recordSettlement(db,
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
function settleLineBets(db, changeBalance, ev, marketNames, actual) {
  const names = Array.isArray(marketNames) ? marketNames : [marketNames];
  if (!names.length) return 0;
  const placeholders = names.map(() => '?').join(',');
  const open = db.prepare(
    `SELECT * FROM bets WHERE event_id = ? AND status = 'open' AND market IN (${placeholders})`,
  ).all(ev.id, ...names);
  let settled = 0;
  for (const bet of open) {
    if (actual === null) {
      db.prepare("UPDATE bets SET status = 'refunded', settled_at = ? WHERE id = ?")
        .run(new Date().toISOString(), bet.id);
      const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
      if (owner) {
        changeBalance(owner, bet.stake, 'refund',
          `Bet ${bet.id} refunded — fancy market void (${bet.market})`,
          { market: bet.market, eventId: ev.id });
      }
    } else {
      const parsed = /^(Over|Under)\s+([\d.]+)$/.exec(bet.selection || '');
      const won = parsed
        ? (parsed[1] === 'Over' ? actual > Number(parsed[2]) : actual < Number(parsed[2]))
        : false;
      db.prepare('UPDATE bets SET status = ?, settled_at = ? WHERE id = ?')
        .run(won ? 'won' : 'lost', new Date().toISOString(), bet.id);
      if (won) {
        const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
        if (owner) {
          const payout = Math.round(bet.potential_return);
          const gross = payout - bet.stake;
          const charge = commission.chargeCommission(db, changeBalance, {
            settlementId: `linebet:${bet.id}`, userId: owner.id,
            eventId: ev.id, market: bet.market, grossProfit: gross,
            refType: 'commission',
          });
          const net = payout - charge.commission;
          if (net > 0) {
            changeBalance(owner, net, 'bet_win',
              `Bet ${bet.id} won (fancy ${bet.market}: actual ${actual})`
              + (charge.commission > 0 ? ` — gross ${payout}, commission ${charge.commission} (${charge.rate}%), net ${net}` : ''),
              { market: bet.market, eventId: ev.id });
          }
        }
      }
    }
    settled += 1;
  }
  return settled;
}

module.exports = { settleEvent, settleEventVoid, settleLineBets, reverseBookmakerBets };
