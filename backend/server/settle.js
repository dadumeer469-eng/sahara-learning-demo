'use strict';
const { settleExchange, settleExchangeVoid } = require('./exchange');
// ---------------------------------------------------------------------------
// Shared demo settlement logic — ONE implementation, two callers:
//   1. POST /demo/events/:id/result   (a human posts a fake final score)
//   2. The simulated live-cricket engine (server/live.js) when a match ends
// Marks the event finished with the given result and settles every open bet
// on it: winners are credited their potential return in VIRTUAL PLAY CREDITS
// through the caller's changeBalance(), so every credit movement is written
// to the transactions ledger. Losers simply lose their (already debited)
// stake. There is no real money anywhere in this flow.
// ---------------------------------------------------------------------------
function settleEvent(db, changeBalance, ev, winner, result) {
  // NOTE (live/Turso split, 1 Dec 2026): the event itself is NOT
  // updated here any more — events live in the in-memory live store
  // (server/liveStore.js), never in Turso. The caller marks the mirror
  // entry finished (liveStore.markFinished). Only bet/balance writes
  // (the bet lifecycle) touch Turso.
  const open = db.prepare("SELECT * FROM bets WHERE event_id = ? AND status = 'open'").all(ev.id);
  let settled = 0;
  for (const bet of open) {
    const won = bet.selection === winner;
    db.prepare('UPDATE bets SET status = ?, settled_at = ? WHERE id = ?')
      .run(won ? 'won' : 'lost', new Date().toISOString(), bet.id);
    if (won) {
      const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
      if (owner) {
        changeBalance(owner, Math.round(bet.potential_return), 'bet_win',
          `Bet ${bet.id} won (demo result: ${winner} won)`);
      }
    }
    settled += 1;
  }
  // Exchange positions on the same event settle off the SAME winner, so
  // bookmaker and exchange outcomes can never disagree (server/exchange.js).
  settled += settleExchange(db, changeBalance, ev, winner);
  return settled;
}

// Void settlement — used when a match produces no winner (drawn, abandoned,
// no result, washed out). Every open bet is marked 'refunded' and its stake
// is credited back through changeBalance(), so the refund lands in the
// transactions ledger like every other credit movement.
function settleEventVoid(db, changeBalance, ev, result) {
  // NOTE (live/Turso split, 1 Dec 2026): see settleEvent above — the
  // mirror entry is marked finished by the caller, not here.
  const open = db.prepare("SELECT * FROM bets WHERE event_id = ? AND status = 'open'").all(ev.id);
  let refunded = 0;
  for (const bet of open) {
    db.prepare("UPDATE bets SET status = 'refunded', settled_at = ? WHERE id = ?")
      .run(new Date().toISOString(), bet.id);
    const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
    if (owner) {
      changeBalance(owner, bet.stake, 'refund',
        `Bet ${bet.id} refunded — match void (demo: ${result.reason || 'no result'})`);
    }
    refunded += 1;
  }
  // Exchange pairs and resting offers are refunded in full on a void too.
  refunded += settleExchangeVoid(db, changeBalance, ev);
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
          `Bet ${bet.id} refunded — fancy market void (${bet.market})`);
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
          changeBalance(owner, Math.round(bet.potential_return), 'bet_win',
            `Bet ${bet.id} won (fancy ${bet.market}: actual ${actual})`);
        }
      }
    }
    settled += 1;
  }
  return settled;
}

module.exports = { settleEvent, settleEventVoid, settleLineBets };
