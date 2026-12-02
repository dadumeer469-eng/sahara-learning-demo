'use strict';
// ===========================================================================
// valuation.js — CENTRALISED REAL-TIME FLOATING P/L VALUATION (worker C,
// 2 Dec 2026). Backend only: server-side mark-to-market of a user's open
// matched exchange positions + open bookmaker bets at the LATEST VERIFIED
// snapshot prices from liveStore. Recomputed on every read (no background
// timers, no new DB tables, no changes to livePush.js / the WS
// broadcaster, no changes to exchange.js / settle.js / db.js).
//
// *** VIRTUAL PLAY CREDITS ONLY. NO REAL MONEY. ***
// All amounts are integer demo credits. The `availableBalance` in the
// totals is the user's ADMIN-ISSUED demo credit balance: demo money is
// issued ONLY by the master admin — no user can deposit, there is no
// payment gateway, no self-top-up, and agents cannot issue demo money
// (owner clarification, 2 Dec 2026 07:50 PKT). This module creates no
// deposit / top-up endpoint or flow; it only READS the balance.
//
// HARD RULES PRESERVED (CBVS / bet-lock — never weakened here):
//   * Prices come ONLY from a FRESH (<= 60s) verified snapshot in
//     liveStore (same bound as CBVS). A market with no fresh snapshot
//     is valued as STALE — never from stale prices as if fresh.
//   * Suspended / ball-running / market-closed markets are flagged
//     'suspended' and valued at the LAST VERIFIED price (frozen).
//   * Event-wide suspension: suspending Match Winner locks Fancy too
//     (the 'Fancy' lock + per-row locks are all honoured).
//   * Fancy settles 1:1 (stake won / stake lost) — NEVER stake*(line-1).
//     The fancy mark below is an expected value under the current line,
//     capped at +/-stake (the 1:1 settlement bounds).
//   * Floating P/L is NEVER confused with settled profit: open
//     positions carry unrealisedPl (mark-to-market, changes with the
//     live price); realisedPl lives in the totals and comes ONLY from
//     settled pairs/bets. Per-position realisedPl is 0 while open.
//   * All calculations server-side, integer credits, Math.round per
//     step (existing codebase convention).
//
// ---------------------------------------------------------------------------
// VALUATION FORMULAS (exact — the frontend codes against these numbers)
// ---------------------------------------------------------------------------
// Let S = stake (integer credits), E = entry odds/line, C = current
// odds/line from the fresh snapshot. All amounts Math.round'ed.
//
// MATCH WINNER (decimal odds), one open pair / open bet:
//   Backer (side 'back'):
//     entryValue   = round(S * E)            // potential return at entry
//     currentValue = round(S * C)            // potential return at C
//     unrealisedPl = currentValue - entryValue = round(S * (C - E))
//     liability    = S                       // max loss if selection loses
//   Layer (side 'lay'):
//     entryValue   = -round(S * E)
//     currentValue = -round(S * C)
//     unrealisedPl = currentValue - entryValue = round(S * (E - C))
//     liability    = round(S * (C - 1))      // current worst-case payout
//   Worked example (contract): Back 1000 @ 2.00, current 3.00 ->
//     currentValue 3000, entryValue 2000, unrealisedPl +1000. A layer
//     on the same move is -1000, liability round(1000 * 2.00) = 2000.
//
// FANCY (runs line, 1:1 contract — the line is NOT decimal odds):
//   At entry the contract is fair: expected value 0 (both sides stake
//   S, the winner takes S). The current line C is the market's central
//   estimate of the result; the win probability is modelled as moving
//   linearly with the PROPORTIONAL line move from the entry line E:
//     p(Yes wins) = 0.5 + (C - E) / (2 * E)   // 0.5 at C = E, 1.0 at C = 2E
//   Expected value EV = S * (2p - 1) = S * (C - E) / E, capped at the
//   1:1 settlement bounds (+/-S), rounded per step:
//     Yes (side 'back'):  unrealisedPl = clamp(round(S*(C-E)/E), -S, +S)
//     No  (side 'lay'):   unrealisedPl = clamp(round(S*(E-C)/E), -S, +S)
//     currentValue = unrealisedPl             // entry EV is 0
//     liability    = S                       // max loss is the stake, 1:1
//   Worked example: Yes 100 @ line 50, current line 60 ->
//     unrealisedPl = round(100 * 10 / 50) = +20 (ahead, bounded by the
//     stake). This is NEVER S * (line - 1) and NEVER S * (C - E) in runs.
//   Side mapping: a fancy 'yes' is the backer and 'no' the layer
//   (server/exchange.js), so the API reports them as side 'back' /
//   'lay' with market 'Fancy' and selection = the row name.
//
// STATUS (per position, in this precedence order):
//   'suspended' — a liveStore market lock covers the market (admin /
//     source-loss / per-row lock), the mirror Match Winner market is not
//     'open', or the FRESH snapshot flags the market suspended /
//     ball-running / market-closed, or the selection / fancy row itself
//     is flagged suspended / ball-running / settled. currentOdds and
//     currentValue are FROZEN at the last verified price (in-memory
//     last-good map below, falling back to the entry odds when no fresh
//     valuation ever ran for that market) and the flag is visible.
//   'stale' — no snapshot, snapshot older than 60s, or no price for the
//     side with no suspension flag. currentOdds / currentValue /
//     unrealisedPl are null (omitted, never presented as live). The
//     liability is still shown: it is computed from the ENTRY odds, a
//     locked fact that needs no live price.
//   'open' — fresh snapshot, live price, no suspension.
//
// TOTALS (all integer credits; stale positions contribute nothing to
// currentValue / unrealisedPl / openPositionValue, and fresh=false):
//   currentValue      = sum of currentValue over open+suspended rows
//   unrealisedPl      = sum of unrealisedPl over open+suspended rows
//   realisedPl        = sum of realised P/L of SETTLED pairs/bets for
//                       the user (eventId filter applies; pairs settled
//                       before winner was recorded contribute nothing)
//   totalLiability    = sum of the per-position liability field
//                       (current mark-to-market liability, NOT escrow)
//   availableBalance  = user.balance (admin-issued demo credits; see
//                       the note at the top of this file)
//   reservedStake     = unmatched back/yes escrow + open-pair backer
//                       stakes + open bookmaker-bet stakes (funds
//                       actually locked as backer stake)
//   reservedLiability = unmatched lay/no escrow + open-pair layer
//                       liabilities (funds actually locked as layer
//                       liability — pair.liability at match time)
//   netExposure       = reservedStake + reservedLiability (total funds
//                       committed to open positions)
//   openPositionValue = sum of |currentValue| over open+suspended rows
//                       (gross notional value of open positions)
//   fresh             = true only when every open position is 'open'
//                       (no stale, no suspended); true when no open
//                       positions exist.
// Unmatched offers are NOT positions (their ifWins is zero in
// /exchange/positions too) — only their escrow appears, in the
// reserved* totals. One row is emitted per open pair / open bet (not
// aggregated), sorted by eventId, market, selection, side.
// ===========================================================================
const verifyService = require('./verifyService');
const { queryRows, getUserById } = require('./firestore');
const {
  scrapedSnapshotForEvent, isFreshSnapshot, marketLockFor, matchWinnerMarket,
} = verifyService;

const FRESH_MAX_AGE_SEC = 60; // same 60s bound as CBVS (verifyService)

// Last verified (fresh) price per market+selection+side, in memory
// only, updated on every fresh valuation. This is what a 'suspended'
// position freezes at: the last price the feed actually verified.
// Falls back to the entry odds when no fresh valuation ever ran.
// Key: `${eventId}\0${market}\0${selection}\0${side}`.
const lastGoodPrice = new Map();
const priceKey = (eventId, market, selection, side) =>
  [eventId, market, selection, side].join('\0');
const rememberPrice = (eventId, market, selection, side, price) => {
  lastGoodPrice.set(priceKey(eventId, market, selection, side), price);
};
const frozenPriceFor = (eventId, market, selection, side, entryOdds) => {
  const p = lastGoodPrice.get(priceKey(eventId, market, selection, side));
  return (typeof p === 'number' && Number.isFinite(p)) ? p : entryOdds;
};

// ---------------------------------------------------------------------------
// Price lookup for one position. Returns { status, price } where price is
// the CURRENT verified price (odds for Match Winner, line for Fancy) or
// null. `status` is 'open' | 'stale' | 'suspended' per the rules above.
// `side` is the API side ('back' | 'lay'); for Fancy it maps to the
// scraped row's 'yes' / 'no' price. Never throws on missing data —
// missing data is a status, not an exception (fail-closed).
// ---------------------------------------------------------------------------
function currentPriceFor(liveStore, ev, market, selection, side) {
  if (!ev) return { status: 'stale', price: null };
  const snap = scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
  // 1. Live market lock (admin / source-loss / per-row) — authoritative
  //    live state, wins over snapshot age.
  if (marketLockFor(liveStore, ev, market, snap)) return { status: 'suspended', price: null };
  if (market === 'Fancy' && marketLockFor(liveStore, ev, selection, snap)) {
    return { status: 'suspended', price: null };
  }
  // 2. Mirror market status: a Match Winner that is not exactly 'open'
  //    (admin-suspended / settled) suspends valuation for the event.
  if (market === 'Match Winner') {
    const mw = matchWinnerMarket(ev);
    if (!mw) {
      const markets = Array.isArray(ev.markets) ? ev.markets : [];
      if (markets.some((m) => m && m.name === 'Match Winner')) {
        return { status: 'suspended', price: null };
      }
    }
  }
  // 3. No snapshot, or snapshot older than 60s -> stale (never value
  //    from it, whatever flags it may carry — the flags are stale too).
  if (!snap || !isFreshSnapshot(snap)) return { status: 'stale', price: null };
  const data = snap.data || {};
  // 4. Whole-market snapshot flags (reference-site suspend / ball
  //    running / dimmed-overlay marketClosed).
  if (data.suspended === true || data.ballRunning === true || data.marketClosed === true) {
    return { status: 'suspended', price: null };
  }
  // 5. Per-selection / per-row flags, then the live price itself.
  if (market === 'Fancy') {
    const found = verifyService.scrapedFancyRow(
      liveStore, ev, selection, side === 'back' ? 'yes' : 'no');
    if (!found) return { status: 'stale', price: null };
    if (found.settled || found.ballRunning) return { status: 'suspended', price: null };
    if (typeof found.price !== 'number' || !Number.isFinite(found.price)) {
      return { status: 'stale', price: null };
    }
    return { status: 'open', price: found.price };
  }
  const sels = data.matchOdds && Array.isArray(data.matchOdds.selections)
    ? data.matchOdds.selections : null;
  if (!sels) return { status: 'stale', price: null };
  const sel = sels.find((s) => s && typeof s.team === 'string'
    && verifyService.teamsEqual(s.team, selection));
  if (!sel) return { status: 'stale', price: null };
  if (sel.suspended || sel.ballRunning) return { status: 'suspended', price: null };
  const ref = side === 'back' ? (sel.back && sel.back.price) : (sel.lay && sel.lay.price);
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref <= 0) {
    return { status: 'stale', price: null };
  }
  return { status: 'open', price: ref };
}

// ---------------------------------------------------------------------------
// Mark-to-market of ONE open position. `pos` is { eventId, market,
// selection, side ('back'|'lay'), stake, entryOdds }. Returns the API
// position row (status open/stale/suspended; stale rows carry null
// currentOdds/currentValue/unrealisedPl and an entry-based liability).
// ---------------------------------------------------------------------------
function valuePosition(liveStore, pos) {
  const ev = liveStore ? liveStore.getEvent(pos.eventId) : null;
  const { status, price } = currentPriceFor(liveStore, ev, pos.market, pos.selection, pos.side);
  const isFancy = pos.market === 'Fancy';
  const entryValue = isFancy ? 0 : Math.round(pos.stake * pos.entryOdds);

  if (status === 'stale') {
    // Liability from the ENTRY odds only — a locked fact, no live price.
    const liability = isFancy ? pos.stake
      : pos.side === 'back' ? pos.stake : Math.round(pos.stake * (pos.entryOdds - 1));
    return {
      eventId: pos.eventId, market: pos.market, selection: pos.selection,
      side: pos.side, stake: pos.stake, entryOdds: pos.entryOdds,
      currentOdds: null, currentValue: null, unrealisedPl: null,
      realisedPl: 0, liability, status: 'stale',
    };
  }

  // Fresh price ('open'), or frozen at the last verified price
  // ('suspended'). The frozen price is remembered on every fresh
  // valuation and falls back to the entry odds.
  const currentOdds = status === 'open'
    ? price
    : frozenPriceFor(pos.eventId, pos.market, pos.selection, pos.side, pos.entryOdds);
  if (status === 'open') {
    rememberPrice(pos.eventId, pos.market, pos.selection, pos.side, price);
  }

  let currentValue;
  let unrealisedPl;
  let liability;
  if (isFancy) {
    // 1:1 expected value under the current line (see header). Capped
    // at +/-stake — the settlement bounds. NEVER stake * (line - 1).
    const e = pos.entryOdds;
    const raw = (typeof e === 'number' && Number.isFinite(e) && e > 0)
      ? Math.round((pos.stake * (currentOdds - e)) / e) : 0;
    const capped = Math.max(-pos.stake, Math.min(pos.stake, raw));
    unrealisedPl = pos.side === 'back' ? capped : -capped;
    currentValue = unrealisedPl; // entry EV is 0
    liability = pos.stake;
  } else if (pos.side === 'back') {
    currentValue = Math.round(pos.stake * currentOdds);
    unrealisedPl = currentValue - entryValue;
    liability = pos.stake;
  } else {
    currentValue = -Math.round(pos.stake * currentOdds);
    unrealisedPl = currentValue - (-entryValue);
    liability = Math.round(pos.stake * (currentOdds - 1));
  }
  return {
    eventId: pos.eventId, market: pos.market, selection: pos.selection,
    side: pos.side, stake: pos.stake, entryOdds: pos.entryOdds,
    currentOdds, currentValue, unrealisedPl,
    realisedPl: 0, liability, status,
  };
}

// ---------------------------------------------------------------------------
// Realised P/L from settled history — the SAME money-movement logic as
// positionsForUser (server/exchange.js): a winning backer gains the
// liability, a losing backer loses the stake; a winning layer gains the
// stake, a losing layer loses the liability; a void is 0; a pair whose
// winner was never recorded contributes nothing. Bookmaker bets: won
// -> potential_return - stake, lost -> -stake, refunded -> 0. Floating
// (unrealised) P/L never enters this number.
// ---------------------------------------------------------------------------
// Firestore port (merge, 2 Dec 2026): two single-field queries merged
// in JS — Firestore has no OR across backer_id/layer_id.
async function realisedPlFor(_db, userId, eventIdFilter) {
  let total = 0;
  const settledBets = (await queryRows('bets', {
    filters: [['userId', '==', userId]],
  })).filter((bet) => bet.status !== 'open');
  for (const bet of settledBets) {
    if (eventIdFilter && bet.event_id !== eventIdFilter) continue;
    if (bet.status === 'won') total += Math.round(bet.potential_return - bet.stake);
    else if (bet.status === 'lost') total += -bet.stake;
  }
  const asBacker = await queryRows('exchange_pairs', {
    filters: [['backerId', '==', userId]],
  });
  const asLayer = await queryRows('exchange_pairs', {
    filters: [['layerId', '==', userId]],
  });
  const seen = new Set();
  const settledPairs = [...asBacker, ...asLayer].filter((p) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return p.status !== 'open';
  });
  for (const pair of settledPairs) {
    if (eventIdFilter && pair.event_id !== eventIdFilter) continue;
    const isBacker = pair.backer_id === userId;
    if (pair.winner === 'backer') total += isBacker ? pair.liability : -pair.liability;
    else if (pair.winner === 'layer') total += isBacker ? -pair.stake : pair.stake;
    // 'void' -> 0; winner NULL (settled before B-8) -> nothing.
  }
  return total;
}

// ---------------------------------------------------------------------------
// recomputeValuation(db, liveStore, userId, eventId?) — the recalculation
// hook price-change paths call. Recomputes from the DB (open pairs,
// open bets, unmatched escrow, settled history) + the CURRENT liveStore
// snapshots on every call: no cache of results, no background timers,
// no new tables. Returns the GET /exchange/valuation response body, or
// null when the user does not exist.
// ---------------------------------------------------------------------------
async function recomputeValuation(_db, liveStore, userId, eventIdFilter) {
  const user = await getUserById(userId);
  if (!user) return null;

  // Open matched positions: one row per open pair (either side) + one
  // row per open bookmaker bet. Unmatched offers are NOT positions.
  // (Two single-field queries merged in JS — no OR in queryRows.)
  const rawPositions = [];
  const asBacker = await queryRows('exchange_pairs', {
    filters: [['backerId', '==', userId]],
  });
  const asLayer = await queryRows('exchange_pairs', {
    filters: [['layerId', '==', userId]],
  });
  const seenPairs = new Set();
  const pairs = [...asBacker, ...asLayer].filter((p) => {
    if (seenPairs.has(p.id)) return false;
    seenPairs.add(p.id);
    return p.status === 'open';
  });
  for (const pair of pairs) {
    if (eventIdFilter && pair.event_id !== eventIdFilter) continue;
    const market = pair.market || 'Match Winner';
    const isBacker = pair.backer_id === userId;
    const side = market === 'Fancy'
      ? (isBacker ? 'back' : 'lay') // fancy 'yes' = backer, 'no' = layer
      : (isBacker ? 'back' : 'lay');
    rawPositions.push({
      eventId: pair.event_id, market, selection: pair.selection,
      side, stake: pair.stake, entryOdds: pair.odds,
    });
  }
  const bets = (await queryRows('bets', {
    filters: [['userId', '==', userId]],
  })).filter((b) => b.status === 'open');
  for (const bet of bets) {
    if (eventIdFilter && bet.event_id !== eventIdFilter) continue;
    rawPositions.push({
      eventId: bet.event_id, market: bet.market || 'Match Winner',
      selection: bet.selection, side: 'back',
      stake: bet.stake, entryOdds: bet.odds,
    });
  }

  const positions = rawPositions
    .map((p) => valuePosition(liveStore, p))
    .sort((a, b) => `${a.eventId}${a.market}${a.selection}${a.side}`
      .localeCompare(`${b.eventId}${b.market}${b.selection}${b.side}`));

  // Reserved funds (actually locked in escrow — NOT mark-to-market):
  // unmatched offer escrow + matched-pair stakes/liabilities at match
  // time + open bookmaker-bet stakes (already debited, locked till
  // settlement). Reconciles with /exchange/positions: reservedStake +
  // reservedLiability = totalUnmatchedEscrow + open pair stakes (as
  // backer) + open pair liabilities (as layer) + open bet stakes.
  const offers = (await queryRows('exchange_offers', {
    filters: [['userId', '==', userId]],
  })).filter((o) => o.status === 'open' || o.status === 'partially_matched');
  let reservedStake = 0;
  let reservedLiability = 0;
  for (const offer of offers) {
    if (eventIdFilter && offer.event_id !== eventIdFilter) continue;
    if (offer.side === 'back' || offer.side === 'yes') reservedStake += offer.escrow_held;
    else reservedLiability += offer.escrow_held;
  }
  for (const pair of pairs) {
    if (eventIdFilter && pair.event_id !== eventIdFilter) continue;
    if (pair.backer_id === userId) reservedStake += pair.stake;
    if (pair.layer_id === userId) reservedLiability += pair.liability;
  }
  for (const bet of bets) {
    if (eventIdFilter && bet.event_id !== eventIdFilter) continue;
    reservedStake += bet.stake;
  }

  let currentValue = 0;
  let unrealisedPl = 0;
  let totalLiability = 0;
  let openPositionValue = 0;
  let fresh = true;
  for (const p of positions) {
    totalLiability += p.liability;
    if (p.status === 'stale') { fresh = false; continue; }
    if (p.status === 'suspended') fresh = false;
    currentValue += p.currentValue;
    unrealisedPl += p.unrealisedPl;
    openPositionValue += Math.abs(p.currentValue);
  }

  return {
    userId,
    asOf: new Date().toISOString(),
    fresh,
    positions,
    totals: {
      currentValue,
      unrealisedPl,
      realisedPl: await realisedPlFor(_db, userId, eventIdFilter),
      totalLiability,
      availableBalance: user.balance, // admin-issued demo credits only
      reservedStake,
      reservedLiability,
      netExposure: reservedStake + reservedLiability,
      openPositionValue,
    },
  };
}

module.exports = { recomputeValuation, valuePosition, currentPriceFor };
