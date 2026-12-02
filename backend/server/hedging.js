'use strict';
// ===========================================================================
// HEDGING ENGINE — server/hedging.js (exchange-A).
//
// Pure maths, no DB writes, no trades placed here. Given a user's open
// position (matched pair legs, as returned by positionsForUser) and a
// PROPOSED opposite-side trade, it computes the resulting exposure per
// outcome and classifies the trade:
//
//   * 'full-hedge'    — every outcome ends (near-)equal: the risk is
//     locked in. `lockedAmount` is the common value (profit if > 0,
//     loss if < 0 — never presented as a guaranteed profit: a voided
//     event refunds both sides instead, so the lock only holds when
//     the event settles normally).
//   * 'partial-hedge' — the spread between best and worst outcome
//     shrinks, but the outcomes are not equal yet.
//   * 'additional-risk' — the spread grows (or the worst case gets
//     worse): the trade ADDS risk instead of removing it.
//   * 'no-change'     — the trade moves nothing (zero stake).
//
// `closed` is true only when the position is fully closed: a full
// hedge whose locked amount is ~zero on every outcome. A full hedge
// that locks a non-zero amount is hedged, not closed.
//
// Opposite-side trades THEMSELVES are never placed by this module —
// they go through the normal createOffer + CBVS path (server/cashout.js
// for cash-out, POST /exchange/offer for a manual hedge), so the
// fresh-rate exact-match rule, the market lock and the escrow rules all
// still apply. And an opposite trade NEVER auto-refunds the original
// stake: reserved exposure is released only after a verified
// successful transaction, through the existing changeBalance paths
// (escrow release on cancel / settlement / refund).
//
// All amounts are integer virtual credits; liabilities use Math.round
// per step, the existing convention (see server/exchange.js).
// Fancy pairs settle 1:1 (stake won/lost — NEVER stake*(line-1)):
// a 'yes' leg is the backer, a 'no' leg the layer, liability == stake.
// ===========================================================================

// Integer-credit rounding residue: two integer stakes can never
// flatten a position EXACTLY (the flattening stake is usually
// fractional), so a spread of <= 2 credits after a hedge is the
// rounding residue of a full hedge, not a remaining position.
const FULL_HEDGE_TOLERANCE = 2;

const liabilityFor = (stake, odds) => Math.round(stake * (odds - 1));
const isFancyMarket = (market) => market === 'Fancy';

// P/L map of ONE leg (a matched pair leg as returned by
// positionsForUser, or a proposed trade) across `outcomes`.
//   * Match Winner back: +liability if the selection wins, -stake on
//     every other outcome. Lay is the mirror image.
//   * Fancy yes (backer): +stake on 'Yes', -stake on 'No'. No (layer)
//     is the mirror image. The runs line never enters the payout.
// `leg` shape: { market, selection, side, stake, entryOdds, liability }
// (`side` 'back'/'lay' for Match Winner, 'yes'/'no' for Fancy;
// `odds` is accepted as an alias for `entryOdds`, and `liability` is
// recomputed when absent). A proposed trade uses the same shape with
// `odds` (the price it would be placed at).
function legExposure(leg, outcomes) {
  const market = leg.market || 'Match Winner';
  const side = leg.side;
  const stake = leg.stake;
  const odds = leg.entryOdds !== undefined ? leg.entryOdds : leg.odds;
  const liability = leg.liability !== undefined
    ? leg.liability
    : (isFancyMarket(market) ? stake : liabilityFor(stake, odds));
  const out = {};
  for (const name of outcomes) out[name] = 0;
  const isBacker = side === 'back' || side === 'yes';
  if (isFancyMarket(market)) {
    // Fancy outcomes are always Yes/No, whatever the row name is.
    out.Yes = (out.Yes || 0) + (isBacker ? stake : -stake);
    out.No = (out.No || 0) + (isBacker ? -stake : stake);
    return out;
  }
  for (const name of outcomes) {
    out[name] += name === leg.selection
      ? (isBacker ? liability : -liability)
      : (isBacker ? -stake : stake);
  }
  return out;
}

// Combined net exposure of a set of legs, per outcome.
function exposureForLegs(legs, outcomes) {
  const out = {};
  for (const name of outcomes) out[name] = 0;
  for (const leg of legs || []) {
    const e = legExposure(leg, outcomes);
    for (const name of outcomes) out[name] += e[name];
  }
  return out;
}

// The outcome names of a positions group (its `selections` list), or
// of a leg set. Fancy groups always price Yes/No.
function outcomesForGroup(group) {
  if (group && Array.isArray(group.selections)) {
    return group.selections.map((s) => s.name);
  }
  if (group && group.market === 'Fancy') return ['Yes', 'No'];
  return [];
}

const spreadOf = (exposure) => {
  const vals = Object.values(exposure);
  if (!vals.length) return 0;
  return Math.max(...vals) - Math.min(...vals);
};
const worstOf = (exposure) => {
  const vals = Object.values(exposure);
  return vals.length ? Math.min(...vals) : 0;
};
const bestOf = (exposure) => {
  const vals = Object.values(exposure);
  return vals.length ? Math.max(...vals) : 0;
};

// Simulate a proposed trade against a current exposure map.
// `trade` is a leg-shaped object { market, selection, side, stake, odds }.
// Returns the before/after exposure per outcome, the classification,
// whether the position ends closed, the spread reduction and — for a
// full hedge — the locked amount (common value across outcomes).
function simulateHedge(currentExposure, outcomes, trade) {
  const before = {};
  for (const name of outcomes) before[name] = currentExposure[name] || 0;
  const tradeMap = legExposure(trade, outcomes);
  const after = {};
  for (const name of outcomes) after[name] = before[name] + tradeMap[name];
  const spreadBefore = spreadOf(before);
  const spreadAfter = spreadOf(after);
  const worstBefore = worstOf(before);
  const worstAfter = worstOf(after);
  const isFullHedge = spreadAfter <= FULL_HEDGE_TOLERANCE;
  const lockedAmount = isFullHedge ? Math.round(
    Object.values(after).reduce((s, v) => s + v, 0) / Math.max(1, Object.values(after).length),
  ) : null;
  const closed = isFullHedge
    && Object.values(after).every((v) => Math.abs(v) <= FULL_HEDGE_TOLERANCE);
  let classification;
  if (!trade.stake || trade.stake <= 0) classification = 'no-change';
  else if (isFullHedge) classification = 'full-hedge';
  else if (spreadAfter < spreadBefore) classification = 'partial-hedge';
  else if (spreadAfter > spreadBefore || worstAfter < worstBefore) classification = 'additional-risk';
  else classification = 'no-change';
  return {
    before, after,
    outcomes: [...outcomes],
    spreadBefore, spreadAfter,
    worstCaseBefore: worstBefore, worstCaseAfter: worstAfter,
    bestCaseBefore: bestOf(before), bestCaseAfter: bestOf(after),
    // Positive = risk removed (spread shrank); negative = risk added.
    exposureReduction: spreadBefore - spreadAfter,
    classification, closed, lockedAmount,
  };
}

// Convenience: simulate a hedge against a positions group (as returned
// by positionsForUser). The current exposure is read from the group's
// combined ifWins — the same numbers the frontend already shows — and
// the legs stay separate underneath.
function hedgeGroup(group, trade) {
  const outcomes = outcomesForGroup(group);
  const current = {};
  for (const name of outcomes) {
    current[name] = group.combined && group.combined[name]
      ? group.combined[name].ifWins
      : (group.selections || []).find((s) => s.name === name)?.ifWins || 0;
  }
  return {
    eventId: group.eventId, market: group.market,
    ...(group.market === 'Fancy' ? { selection: group.selection } : {}),
    ...simulateHedge(current, outcomes, trade),
  };
}

// The opposite-side trade that flattens `amount` of a leg's backer
// stake at the CURRENT price (`currentPrice` = the fresh scraped price
// for the opposite side, never a cached price — the caller re-reads it
// from the snapshot at quote time; a stale snapshot must 409 before
// this is ever called).
//   * Match Winner back leg (stake A @ O): lay K = round(A*O/L) @ L.
//   * Match Winner lay leg (stake A @ O): back K = round(A*O/B) @ B.
//   * Fancy leg (either side): opposite stake K = A (1:1 — the line
//     never enters the payout, so the flattening stake is the amount
//     itself and the locked amount is always 0).
// Returns { market, selection, side, stake, odds } (the trade to place
// through the normal createOffer path) or null when the leg/amount is
// invalid. The caller validates the price freshness and the user's
// balance; this function only does the sizing maths.
function oppositeTradeForLeg(leg, currentPrice, amount) {
  const market = leg.market || 'Match Winner';
  const stake = amount !== undefined ? Math.floor(Number(amount)) : leg.stake;
  if (!Number.isFinite(stake) || stake <= 0 || stake > leg.stake) return null;
  const isBacker = leg.side === 'back' || leg.side === 'yes';
  if (isFancyMarket(market)) {
    return {
      market, selection: leg.selection,
      side: isBacker ? 'no' : 'yes', stake, odds: currentPrice,
    };
  }
  if (typeof currentPrice !== 'number' || !Number.isFinite(currentPrice) || currentPrice <= 1) return null;
  const oppositeStake = Math.round((stake * leg.entryOdds) / currentPrice);
  if (oppositeStake <= 0) return null;
  return {
    market, selection: leg.selection,
    side: isBacker ? 'lay' : 'back', stake: oppositeStake, odds: currentPrice,
  };
}

// The locked P/L of cashing out `amount` of a leg with the opposite
// trade `trade` (the trade returned by oppositeTradeForLeg): the P/L
// that is (near-)the SAME on every outcome once both legs settle
// normally. Computed from the exact rounded liabilities of the
// cashed-out portion + the trade, then the rounded mean across
// outcomes — integer stakes leave up to a 2-credit spread between
// outcomes (see FULL_HEDGE_TOLERANCE); the exact per-outcome values
// are in the simulation's `after` map. A voided event refunds both
// sides instead, so this is a locked amount, never a guaranteed
// profit — the caller must say so.
function lockedAmountForLeg(leg, trade, amount) {
  const market = leg.market || 'Match Winner';
  const outcomes = isFancyMarket(market)
    ? ['Yes', 'No'] : [leg.selection, 'other'];
  const portion = {
    market, selection: leg.selection, side: leg.side,
    stake: amount, entryOdds: leg.entryOdds,
  };
  const combined = exposureForLegs([portion, trade], outcomes);
  const vals = Object.values(combined);
  return Math.round(vals.reduce((s, v) => s + v, 0) / vals.length);
}

module.exports = {
  FULL_HEDGE_TOLERANCE,
  liabilityFor,
  legExposure, exposureForLegs, outcomesForGroup,
  simulateHedge, hedgeGroup,
  oppositeTradeForLeg, lockedAmountForLeg,
};
