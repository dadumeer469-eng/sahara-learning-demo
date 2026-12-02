'use strict';
// ===========================================================================
// BETTING EXCHANGE (back / lay) — Sahara. Firestore port (Phase 3).
//
// *** VIRTUAL PLAY CREDITS ONLY. NO REAL MONEY. ***
//
// THE TRANSACTION RULE (spec §2.2 — this is the highest-risk conversion
// in the migration): Firestore forbids reads-after-writes in a
// transaction, so createOffer/runMatching are RESTRUCTURED, not
// translated. One transaction per placement:
//   T1 reads first — taker user doc, verify_paused config doc,
//      candidate offers query, owner user docs for improvement refunds.
//   T2 compute in memory — escrow, liability, improvement, pair list,
//      new matched_stake/escrow_held/statuses (pure planMatches()).
//   T3 writes — escrow debit + ledger, offer doc, pair docs, offer
//      updates, improvement refunds. All via tx.* helpers.
//   T4 failure — if the taker re-verification throws a verification
//      409, the transaction ABORTS WITH ZERO WRITES. There is no
//      debit-then-refund dance any more (the old code debited escrow,
//      then refunded on a 409 from runMatching; the new shape verifies
//      before any write, which is strictly cleaner).
//
// Contention: Firestore retries a contended transaction (default 5
// attempts). The txn function is pure between reads and writes — no
// audit writes, no metrics, no IDs generated outside the txn that
// would duplicate on retry (IDs are generated inside the txn function;
// a retried attempt writes nothing, so its IDs never persist).
// Write cap: a placement matches at most 100 pairs (~300 writes, under
// the 500-write transaction cap); the remainder keeps resting.
// Offer maths (the offer's `stake` is always the BACKER stake):
//   * BACK offer, stake S @ odds O: the backer risks S to win S*(O-1).
//     Escrow locked at placement = S.
//   * LAY offer, stake S @ odds O: the layer agrees to accept a backer
//     stake of S. If the selection wins the layer pays the backer
//     S*(O-1) profit, so the layer's LIABILITY — escrow locked at
//     placement — is round(S * (O - 1)). If the selection loses, the
//     layer keeps the backer's S.
//   * A matched pair's pot is therefore S + round(S * (O_matched - 1)):
//     backer stake + layer liability, paid in full to the winning side
//     when the event settles. No commission.
//   * FANCY offers (side 'no'/'yes') lock exactly S on both sides and
//     the pair's pot is 2*S: the fancy price is a runs line, not an odd,
//     so there is no liability multiplier. In a fancy pair the 'yes'
//     offer is the backer and the 'no' offer is the layer.
//     (Commission, when configured, is charged on net winnings at
//     settlement — Module 12, server/commission.js — never from the pot.)
//
// Matching (standard exchange behaviour):
//   * A new BACK at price P matches resting LAY offers with odds >= P,
//     best price first (highest lay odds), then oldest. The match happens
//     at the RESTING offer's odds — the taker gets price improvement.
//   * A new LAY at price P matches resting BACK offers with odds <= P,
//     best price first (lowest back odds), then oldest, again at the
//     resting offer's odds. A layer matched below their requested odds
//     reserved too much liability; the excess is refunded immediately
//     (ledger type exchange_refund, "price improvement").
//   * FANCY matching is price-level matching, not improvement matching:
//     a new 'yes'/'no' offer matches resting opposite-side offers on the
//     same row whose price is within one tick (the scraped tolerance),
//     oldest first, at the resting price; the pot is 1:1 either way.
//   * Partial fills are normal: matched_stake tracks the filled part and
//     the remainder keeps resting until matched, cancelled or settled.
//   * A user never matches their own offer, and the two liquidity bots
//     never match EACH OTHER (deliberate simplification — their
//     standing prices straddle the scraped prices, so without this rule
//     they would cross and fill each other every refresh and the book
//     would be empty again; users can always match bots and each other).
//
// Fail-closed scraped-rate rule (owner, 2026-11-30; B-3): no bet may
// execute at a price that does not match the fresh live scraped rate.
// The rule lives in server/verifyService.js (CBVS Slice 1) and is
// enforced THREE times: the HTTP route validates the TAKER's price at
// placement; createOffer re-verifies immediately before the escrow
// debit (covers the liquidity bots, which bypass the route); and
// runMatching re-validates BOTH the taker and each resting offer
// against the fresh scraped snapshot at match time — a resting offer
// whose price is stale, suspended, ball-running or out of tolerance
// is skipped, never filled at the old price.
//
// Bet-lock (BE-A): the same three points also enforce the per-market
// lock (409 MARKET_LOCKED) — and runMatching checks the lock for EACH
// resting candidate individually before filling it. A market that
// locks after a resting offer was placed leaves that offer OPEN (its
// escrow untouched, logged here) — it simply cannot fill until the
// market unlocks and its price is fresh again.
//
// Rounding: stakes and escrow are integer credits. Liabilities and pots
// use Math.round() at the moment they are computed; the small rounding
// residue stays inside the pot (winner takes the rounded pot).
// ===========================================================================
const crypto = require('node:crypto');
const verifyService = require('./verifyService');
const {
  getUserById, getUserByEmail, getDoc, queryRows, runTx, txGet, txGetQuery,
  txCreate, txUpdate, txApplyBalance, txApplyBalanceKnown, newId, nowIso,
  createdDateFor,
} = require('./firestore');
// Exchange Engine Modules 11–13 (ledger / commission / settlement
// hardening): settlement functions below charge commission, record
// settlements for idempotency/correction, and resolve fancy outcomes
// through the per-market contracts. createOffer / runMatching /
// positionsForUser are NOT touched here (worker A owns them).
const commission = require('./commission');
const settlementRecords = require('./settlementRecords');
const fancyContracts = require('./fancyContracts');

const id = (p) => newId(p);

const HttpError = verifyService.HttpError;
const {
  SCRAPED_FRESH_MAX_AGE_SEC, scrapedPriceTolerance,
  normaliseTeamName, matchKeyFor, teamsEqual,
  findScrapedRowForEvent, scrapedSnapshotForEvent, isFreshSnapshot,
  scrapedMatchOddsPrice, scrapedFancyRow, matchWinnerMarket,
  restingPriceIsFresh,
} = verifyService;

const liabilityFor = (stake, odds) => Math.round(stake * (odds - 1));
const escrowFor = (side, stake, odds) => (side === 'back' ? stake : liabilityFor(stake, odds));
const remainingOf = (o) => o.stake - o.matched_stake;
const statusFor = (o) => (o.matched_stake >= o.stake ? 'matched'
  : o.matched_stake > 0 ? 'partially_matched' : 'open');

const offerRow = (r) => ({
  id: r.id, eventId: r.event_id, market: r.market || 'Match Winner',
  selection: r.selection, side: r.side,
  odds: r.odds, stake: r.stake,
  matchedStake: r.matched_stake, unmatchedStake: r.stake - r.matched_stake,
  sizeMatched: r.matched_stake, sizeRemaining: r.stake - r.matched_stake,
  escrowLocked: r.escrow_locked, escrowHeld: r.escrow_held,
  status: r.status, createdAt: r.created_at,
  verifiedSnapshotAt: r.verified_snapshot_at || null,
  verifiedAt: r.verified_at || null,
  ...(r.home !== undefined ? { eventHome: r.home, eventAway: r.away, eventStatus: r.event_status } : {}),
  currency: 'DEMO', virtual: true,
});

const freshUser = (userId) => getUserById(userId);

// Admin settings read through the shared cache (server/settings.js).
const { getSetting: cachedGetSetting } = require('./settings');
async function adminSetting(key, def) {
  try {
    const v = await cachedGetSetting(key);
    return (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string' ? v : def;
  } catch { return def; }
}

async function enforceStakeLimits(user, stake) {
  if ((await adminSetting('maintenance_mode', 0)) === 1) {
    throw new HttpError(503, 'Site is in maintenance mode');
  }
  const min = await adminSetting('min_stake', 10);
  const max = await adminSetting('max_stake', 100000);
  if (stake < min) throw new HttpError(400, `stake must be at least ${min} credits`);
  if (stake > max) throw new HttpError(400, `stake must be at most ${max} credits`);
  if (user && user.max_stake != null && stake > user.max_stake) {
    throw new HttpError(400, `stake exceeds your per-account limit of ${user.max_stake} credits`);
  }
}

// ------------------------------------------------------------ matching plan
// Pure computation (no DB): match a taker offer against resting
// candidates and return { pairs, takerFinal, restUpdates, refunds }.
// `taker` and each candidate are snake_case rows (the taker may be a
// not-yet-created offer object). Candidates must already be the
// opposite-side, open/partially_matched rows for this event/market/
// selection, ordered best-price-first then oldest (the query order).
// Fail-closed re-validation: the taker's price was re-verified by the
// caller; each resting candidate is re-validated here against the
// FRESH scraped snapshot (restingPriceIsFresh) — a stale/suspended/
// ball-running price is SKIPPED, never filled at the old price.
// Fancy: price-level matching within one tick, at the resting price.
// Bots never fill each other. Max 100 pairs per placement (txn cap).
const MAX_PAIRS_PER_PLACEMENT = 100;

function planMatches({ taker, takerIsBot, candidates, liveStore, ev }) {
  const pairs = [];
  const restUpdates = new Map(); // offerId -> { matched_stake, escrow_held, status }
  const refunds = new Map(); // userId -> { amount, offerId, matchOdds, requestedOdds }
  const isFancy = (taker.market || 'Match Winner') === 'Fancy';
  const takerState = {
    matched_stake: taker.matched_stake || 0,
    escrow_held: taker.escrow_held,
  };
  const restState = new Map(); // offerId -> { matched_stake, escrow_held }

  for (const rest of candidates) {
    if (pairs.length >= MAX_PAIRS_PER_PLACEMENT) break;
    if (taker.stake - takerState.matched_stake <= 0) break;
    if (takerIsBot && rest.owner_is_bot) continue;
    if (isFancy && Math.abs(rest.odds - taker.odds) > scrapedPriceTolerance(rest.odds)) continue;
    // Bet-lock (BE-A): the RESTING side's market must be unlocked at
    // match time, not just at placement. A lock that landed after the
    // resting offer was placed (or between the taker's verification
    // and this candidate) leaves the offer OPEN — no fill, no escrow
    // movement — and is logged so a stuck book is visible in the
    // server log. restingPriceIsFresh applies the same lock as
    // defence-in-depth; this explicit check is the one that logs.
    const restLock = verifyService.marketLockFor(liveStore, ev, rest.market || 'Match Winner');
    if (restLock) {
      console.warn(`[exchange] runMatching: market locked (${restLock.matchKey} / ${rest.market || 'Match Winner'}`
        + `${restLock.reason ? ` — ${restLock.reason}` : ''}) — resting offer ${rest.id} NOT matched, left open.`);
      continue;
    }
    // Fail-closed: the RESTING price must still match the live scraped
    // rate, or this candidate is skipped (never filled at a stale price).
    if (!restingPriceIsFresh(liveStore, ev, rest)) continue;
    const rState = restState.get(rest.id) || {
      matched_stake: rest.matched_stake || 0,
      escrow_held: rest.escrow_held,
    };
    const restRemaining = rest.stake - rState.matched_stake;
    if (restRemaining <= 0) continue;
    const m = Math.min(taker.stake - takerState.matched_stake, restRemaining);
    const matchOdds = rest.odds;
    const takerIsBacker = taker.side === 'back' || taker.side === 'yes';
    const backerIsTaker = takerIsBacker;
    const backerOffer = backerIsTaker ? taker : rest;
    const layerOffer = backerIsTaker ? rest : taker;
    const pairLiability = isFancy ? m : liabilityFor(m, matchOdds);

    const layerReserve = isFancy ? m : liabilityFor(m, layerOffer.odds);
    const improvement = layerReserve - pairLiability;
    const layerState = layerOffer === taker ? takerState : rState;
    layerState.escrow_held -= layerReserve;
    layerState.matched_stake += m;
    if (improvement > 0) {
      const cur = refunds.get(layerOffer.user_id) || { amount: 0, offerId: layerOffer.id, matchOdds, requestedOdds: layerOffer.odds };
      cur.amount += improvement;
      refunds.set(layerOffer.user_id, cur);
    }
    const backerState = backerOffer === taker ? takerState : rState;
    backerState.escrow_held -= m;
    backerState.matched_stake += m;

    const createdAt = nowIso();
    const pair = {
      id: id('pair'), event_id: taker.event_id, market: taker.market || 'Match Winner',
      selection: taker.selection,
      backer_offer_id: backerOffer.id, layer_offer_id: layerOffer.id,
      backer_id: backerOffer.user_id, layer_id: layerOffer.user_id,
      odds: matchOdds, stake: m, liability: pairLiability,
      status: 'open', created_at: createdAt, created_date: createdDateFor(createdAt),
      settled_at: null,
    };
    pairs.push(pair);
    if (rest.id !== taker.id) {
      restState.set(rest.id, rState);
      restUpdates.set(rest.id, {
        matched_stake: rState.matched_stake,
        escrow_held: rState.escrow_held,
        status: statusFor({ matched_stake: rState.matched_stake, stake: rest.stake }),
      });
    }
  }

  const takerFinal = {
    matched_stake: takerState.matched_stake,
    escrow_held: takerState.escrow_held,
    status: statusFor({ matched_stake: takerState.matched_stake, stake: taker.stake }),
  };
  return {
    pairs,
    takerFinal,
    restUpdates: [...restUpdates.entries()].map(([offerId, upd]) => ({ offerId, ...upd })),
    refunds: [...refunds.entries()].map(([userId, r]) => ({ userId, ...r })),
  };
}

// Candidate query for matching (read phase). Ordered best-price-first
// then oldest: back takers want the highest lay odds, lay takers the
// lowest back odds; fancy is oldest-first at price level.
function candidateOrderFor(taker) {
  const isFancy = (taker.market || 'Match Winner') === 'Fancy';
  if (isFancy) return [['createdAt', 'asc']];
  return taker.side === 'back' ? [['odds', 'desc'], ['createdAt', 'asc']] : [['odds', 'asc'], ['createdAt', 'asc']];
}

async function fetchCandidates(getter, taker) {
  const isFancy = (taker.market || 'Match Winner') === 'Fancy';
  const oppositeSide = isFancy
    ? (taker.side === 'yes' ? 'no' : 'yes')
    : (taker.side === 'back' ? 'lay' : 'back');
  const [order1, order2] = candidateOrderFor(taker);
  const rows = await getter('exchange_offers', {
    filters: [
      ['eventId', '==', taker.event_id],
      ['market', '==', taker.market || 'Match Winner'],
      ['selection', '==', taker.selection],
      ['side', '==', oppositeSide],
      ['status', 'in', ['open', 'partially_matched']],
    ],
    orderBy: order1,
    limit: 200,
  });
  // Second ordering key (createdAt) is applied in JS: Firestore sorts
  // by one field per index here; ties on odds are rare and the JS sort
  // is stable on the fetched (already odds-ordered) list.
  if (order2) {
    rows.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || 0);
    // Re-apply the primary odds ordering after the stable createdAt sort:
    // sort by odds first, then createdAt (stable sort keeps createdAt order within equal odds).
    const dir = order1[1] === 'desc' ? -1 : 1;
    rows.sort((a, b) => dir * (a.odds - b.odds));
  }
  return rows.filter((o) => o.user_id !== taker.user_id
    && (!taker.onlyOfferId || o.id === taker.onlyOfferId));
}

// ------------------------------------------------------------ offers
async function validateOfferInput(_db, liveStore, user, input) {
  const { eventId, selection, side } = input || {};
  const market = (input && input.market) || 'Match Winner';
  const odds = Number(input && input.odds);
  const stake = Math.floor(Number(input && input.stake));
  if (market !== 'Match Winner' && market !== 'Fancy') {
    throw new HttpError(400, 'market must be "Match Winner" or "Fancy"');
  }
  const isFancy = market === 'Fancy';
  if (isFancy) {
    if (side !== 'no' && side !== 'yes') throw new HttpError(400, 'side must be "no" or "yes" for a fancy offer');
    if (!Number.isFinite(odds) || odds < 1 || odds > 1000) {
      throw new HttpError(400, 'odds must be between 1 and 1000 for a fancy offer');
    }
    if (typeof selection !== 'string' || !selection.trim()) {
      throw new HttpError(400, 'selection (fancy row name) is required');
    }
  } else {
    if (side !== 'back' && side !== 'lay') throw new HttpError(400, 'side must be "back" or "lay"');
    if (!Number.isFinite(odds) || odds < 1.01 || odds > 1000) {
      throw new HttpError(400, 'odds must be between 1.01 and 1000');
    }
  }
  if (!stake || stake <= 0) throw new HttpError(400, 'stake must be a positive number of play credits');
  await enforceStakeLimits(user, stake);
  const ev = liveStore.getEvent(eventId || '');
  if (!ev) throw new HttpError(404, 'event not found');
  if (!ev.id.startsWith('cbz-')) throw new HttpError(400, 'exchange is open for real matches only');
  if (ev.status !== 'upcoming' && ev.status !== 'live') {
    throw new HttpError(400, 'event is not open for exchange offers');
  }
  if (!isFancy) {
    const mw = matchWinnerMarket(ev);
    if (!mw) throw new HttpError(400, 'Match Winner market is not available for this event');
    if (!mw.selections.some((s) => s.name === selection)) {
      throw new HttpError(400, 'selection is not a Match Winner selection for this event');
    }
  }
  const escrow = isFancy ? stake : escrowFor(side, stake, odds);
  if (escrow <= 0) throw new HttpError(400, 'escrow for this offer rounds to zero credits');
  if (escrow > user.balance) {
    throw new HttpError(400, isFancy
      ? 'Insufficient balance — top up credits first'
      : side === 'lay'
        ? `Insufficient balance — laying ${stake} @ ${odds} locks ${escrow} credits of liability`
        : 'Insufficient balance — top up credits first');
  }
  const potentialWin = isFancy ? stake
    : side === 'back' ? Math.round(stake * (odds - 1)) : stake;
  if (user.max_win != null && potentialWin > user.max_win) {
    throw new HttpError(400, `potential win exceeds your per-account max win of ${user.max_win} credits`);
  }
  return { eventId, selection, side, odds, stake, ev, escrow, market };
}

// ------------------------------------------------------------ house (instant fill)
// INSTANT BET PLACEMENT (owner 2 Dec 2026, 07:22): a route-placed
// offer must place instantly and never rest unmatched. The PLATFORM
// (house account, seeded in db.js) takes the opposite side of any
// remainder the book cannot fill, so the user's offer ends fully
// 'matched'. The house posts through the SAME createOffer path as any
// other offer — validateOfferInput + verifyOffer + runMatching — so
// it is verified against the CURRENT snapshot by the same CBVS, and
// a moved snapshot fails the placement closed (see createOffer).
//
// HOUSE PRICE — the one deliberate deviation from the task brief's
// wording ("house posts at the SAME odds"): that is impossible under
// CBVS exact verification. A user's BACK @ the scraped back price
// (e.g. 3.75) has a scraped LAY price one tick away (e.g. 3.85); a
// house LAY @ 3.75 would be refused 409 RATE_MISMATCH, because
// verifyOffer checks a lay against the scraped LAY price, and the
// same holds for Fancy (No 156 / Yes 157 — the sides are quoted one
// apart by design). So the house posts the opposite side at THAT
// side's scraped price (houseOppositePrice below). The USER still
// gets exactly the price they asked: runMatching matches at the
// RESTING offer's odds, so the pair settles at the user's odds and
// the house absorbs the one-tick spread (its liability is computed
// at the pair odds, with the over-reserved difference refunded as
// price improvement — the existing mechanism).
async function getHouseUser() {
  const house = await getUserByEmail('house@sahara.local');
  if (!house) {
    console.error('[exchange] INSTANT FILL FAILED: house account (house@sahara.local) is missing — refusing the bet rather than leaving it unmatched');
    throw new HttpError(500, 'Instant fill unavailable — house account is missing');
  }
  return house;
}

// Opposite side + its scraped price for a house fill of `side` on
// `selection`. Throws RATE_UNAVAILABLE (409) when there is no fresh
// scraped price for the opposite side — the caller fails closed.
function houseOppositePrice(liveStore, ev, market, selection, side) {
  const isFancy = market === 'Fancy';
  const oppositeSide = isFancy
    ? (side === 'yes' ? 'no' : 'yes')
    : (side === 'back' ? 'lay' : 'back');
  let price = null;
  if (isFancy) {
    const found = scrapedFancyRow(liveStore, ev, selection, oppositeSide);
    if (found && !found.settled && !found.ballRunning) price = found.price;
  } else {
    price = scrapedMatchOddsPrice(liveStore, ev, selection, oppositeSide);
  }
  if (price === null) throw verifyService.rateUnavailable();
  return { side: oppositeSide, odds: price };
}

// CBVS: every offer is verified immediately before escrow moves —
// route callers AND direct callers (liquidity bots). `opts`:
//   - skipAudit: the HTTP route already logs this attempt once (it
//     owns the audit row + the idempotency claim); direct callers
//     leave it false so createOffer logs the attempt itself.
//   - idempotencyKey / requestFingerprint: carried onto the audit row.
//   - instantFill: when true, any remainder left after runMatching is
//     filled immediately by the house (opposite side, at that side's
//     scraped price — see houseOppositePrice). A house-fill failure
//     is FAIL-CLOSED: the user's still-held escrow is refunded in
//     full, the offer is cancelled, and the error is rethrown — a
//     remainder NEVER rests after a failed instant fill. Route-placed
//     offers pass this; the liquidity bots do NOT (their offers keep
//     resting exactly as today).
//   - onlyOfferId: passed through to the candidate fetch — the taker
//     may only match the offer with this id. Used by the house leg
//     (below) so the house fills the USER's offer and never an older
//     resting offer at the same price. All matching gates still apply
//     to that one candidate.
// Returns { offer, pairs, verification, balance, instantMatched } where
// `verification` is the CBVS receipt (verifiedAt + snapshot identity)
// stamped on the offer, and `instantMatched` is true when the house
// filled any remainder.
async function createOffer(_db, liveStore, changeBalance, user, input, opts = {}) {
  const started = process.hrtime.bigint();
  const latencyMs = () => Number(process.hrtime.bigint() - started) / 1e6;
  const { eventId, selection, side, odds, stake, ev, escrow, market } = await validateOfferInput(_db, liveStore, user, input);
  const auditBase = {
    idempotencyKey: opts.idempotencyKey || null,
    userId: user.id, eventId: ev.id, market, selection, side, odds,
    requestFingerprint: opts.requestFingerprint || null,
  };
  const audit = async (result, reasonCode, receipt, responseStatus, responseJson) => {
    if (opts.skipAudit) return;
    await verifyService.recordVerification(_db, {
      ...auditBase,
      snapshotMatchKey: receipt ? receipt.snapshotMatchKey : null,
      snapshotReceivedAt: receipt ? receipt.snapshotReceivedAt : null,
      result, reasonCode, latencyMs: latencyMs(), responseStatus,
      // verification_log has no columns for snapshot seq / instanceId /
      // version (db.js is outside this workstream), so the extended
      // receipt — {verifiedAt, snapshotMatchKey, snapshotReceivedAt,
      // snapshotSeq, snapshotInstanceId, snapshotVersion, price} — is
      // stored as JSON in response_json on VERIFIED rows. That is the
      // durable record of WHICH snapshot authorised the bet. The route
      // path stores the same receipt in response_json via finishAudit
      // (index.js) once it surfaces the new receipt fields in the 201
      // body; until then the route rows carry the 3 legacy fields.
      responseJson: responseJson != null ? responseJson
        : (result === 'VERIFIED' && receipt ? JSON.stringify(receipt) : null),
    });
    verifyService.noteOutcome(result, latencyMs(), result === 'VERIFIED'
      ? { eventId: ev.id, market, selection, side, odds }
      : { reasonCode, eventId: ev.id, market, selection });
  };
  // Authoritative verification, immediately before the escrow debit
  // (route check + TOCTOU guard + bot path).
  let receipt;
  try {
    receipt = await verifyService.verifyOffer(_db, liveStore, ev, market, selection, side, odds);
  } catch (err) {
    if (err instanceof HttpError && verifyService.isVerificationCode(err.code)) {
      await audit('REJECTED', err.code, null);
    }
    throw err;
  }

  // ONE transaction: escrow + offer + matching (reads first, writes last).
  let out;
  try {
    out = await runTx(async (tx) => {
      // ---- T1: reads
      const freshUserRow = await txGet(tx, 'users', user.id);
      if (!freshUserRow) throw new HttpError(404, 'user not found');
      if (escrow > (freshUserRow.balance || 0)) {
        throw new HttpError(400, 'Insufficient balance — top up credits first');
      }
      const paused = await verifyService.verifyPausedTx(tx);
      const takerReceipt = verifyService.verifyOfferCore(liveStore, ev, market, selection, side, odds, paused);
      const candidates = await fetchCandidates((c, o) => txGetQuery(tx, c, o), {
        event_id: ev.id, market, selection, side, odds, stake, user_id: user.id,
        onlyOfferId: opts.onlyOfferId || null,
      });
      const ownerIds = [...new Set(candidates.map((c) => c.user_id))];
      const ownerRows = new Map();
      for (const oid of ownerIds) {
        const r = await txGet(tx, 'users', oid);
        if (r) ownerRows.set(oid, r);
      }
      // The taker can be the layer too (price improvement on the
      // taker's side): include the taker's row so a taker-layer refund
      // lands. fetchCandidates excludes the taker's own offers, so the
      // taker is never among the candidates' owners otherwise.
      ownerRows.set(user.id, freshUserRow);
      // ---- T2: compute
      const offerId = id('offer');
      const createdAt = nowIso();
      const initialOffer = {
        id: offerId, user_id: user.id, event_id: ev.id, market, selection, side,
        odds, stake, escrow_locked: escrow, escrow_held: escrow, matched_stake: 0,
        status: 'open', created_at: createdAt, created_date: createdDateFor(createdAt),
        updated_at: nowIso(),
        verified_snapshot_at: takerReceipt.snapshotReceivedAt,
        verified_at: takerReceipt.verifiedAt,
        owner_is_bot: !!freshUserRow.is_bot,
      };
      const plan = planMatches({
        taker: initialOffer,
        takerIsBot: !!freshUserRow.is_bot,
        candidates,
        liveStore,
        ev,
      });
      // ---- T3: writes (no reads after this point)
      // LOW-LOAD: keep the taker's post-debit balance (and any taker
      // improvement refund) so the route can answer with it instead of
      // re-reading the user doc it has just written (1 read/offer).
      let takerBalance = null;
      takerBalance = await txApplyBalanceKnown(tx, freshUserRow, -escrow, 'exchange_lock',
        `Exchange ${side} offer locked: ${selection} @ ${odds} on ${ev.home} vs ${ev.away} (stake ${stake})`);
      txCreate(tx, 'exchange_offers', offerId, {
        ...initialOffer,
        matched_stake: plan.takerFinal.matched_stake,
        escrow_held: plan.takerFinal.escrow_held,
        status: plan.takerFinal.status,
      });
      for (const pair of plan.pairs) {
        txCreate(tx, 'exchange_pairs', pair.id, {
          ...pair,
          verified_snapshot_at: takerReceipt.snapshotReceivedAt,
          verified_at: takerReceipt.verifiedAt,
        });
      }
      for (const upd of plan.restUpdates) {
        txUpdate(tx, 'exchange_offers', upd.offerId, {
          matched_stake: upd.matched_stake,
          escrow_held: upd.escrow_held,
          status: upd.status,
          updated_at: nowIso(),
        });
      }
      for (const refund of plan.refunds) {
        const layerRow = ownerRows.get(refund.userId);
        if (layerRow && refund.amount > 0) {
          // The taker's escrow debit above already wrote balance -
          // escrow from this same row. Base a taker refund on the
          // post-debit balance, or this second update to the same
          // doc would clobber the debit (last write wins).
          const refundRow = refund.userId === user.id
            ? { ...layerRow, balance: (layerRow.balance || 0) - escrow }
            : layerRow;
          const afterRefund = await txApplyBalanceKnown(tx, refundRow, refund.amount, 'exchange_refund',
            `Exchange price improvement on offer ${refund.offerId} (matched @ ${refund.matchOdds} below requested ${refund.requestedOdds})`);
          if (refund.userId === user.id) takerBalance = afterRefund;
        }
      }
      const finalOffer = {
        ...initialOffer,
        matched_stake: plan.takerFinal.matched_stake,
        escrow_held: plan.takerFinal.escrow_held,
        status: plan.takerFinal.status,
      };
      return { offer: finalOffer, pairs: plan.pairs, verification: takerReceipt, balance: takerBalance };
    });
  } catch (err) {
    // A verification 409 from the in-transaction re-check aborts with
    // zero writes — nothing to refund. Audit it as REJECTED.
    if (err instanceof HttpError && verifyService.isVerificationCode(err.code)) {
      await audit('REJECTED', err.code, receipt);
    }
    throw err;
  }
  // INSTANT FILL (opts.instantFill — route-placed offers only): any
  // remainder the book could not fill is taken by the house at once,
  // so the user's offer ends fully 'matched' and never rests in My
  // Offers waiting. The house posts the OPPOSITE side at that side's
  // scraped price (houseOppositePrice — NOT the user's odds, which
  // CBVS would refuse; see the note above getHouseUser) via a
  // recursive createOffer with instantFill OFF, so the house offer is
  // verified against the CURRENT snapshot by the same CBVS and, as
  // taker against the user's resting remainder, matches at the user's
  // (resting) odds. Fancy is 1:1 both sides; lay/user-back maths reuse
  // escrowFor/liabilityFor.
  let instantMatched = false;
  if (opts.instantFill) {
    const remainder = out.offer.stake - out.offer.matched_stake;
    if (remainder > 0) {
      try {
        const house = await getHouseUser();
        const { side: houseSide, odds: houseOdds } = houseOppositePrice(
          liveStore, ev, market, selection, side);
        // onlyOfferId: the house taker matches ONLY this user's offer.
        // Without it, price-then-oldest ordering fills an older
        // same-price resting offer first (e.g. another user's back
        // resting at 3.75) and the user's bet fails with a remainder.
        // The lock check, restingPriceIsFresh, fancy tick check and
        // bot rule inside planMatches still apply to this candidate.
        const houseResult = await createOffer(_db, liveStore, changeBalance, house, {
          eventId: ev.id, selection, side: houseSide, odds: houseOdds,
          stake: remainder, market,
        }, { skipAudit: true, onlyOfferId: out.offer.id });
        // Only pairs against THIS user's offer count as the fill (the
        // house leg is restricted to this offer, so there cannot be
        // any other pair — this filter is defence-in-depth).
        const userPairs = houseResult.pairs.filter((pr) =>
          pr.backer_offer_id === out.offer.id || pr.layer_offer_id === out.offer.id);
        out.pairs.push(...userPairs);
        const after = await getDoc('exchange_offers', out.offer.id);
        if (after.stake - after.matched_stake > 0) {
          // The house leg could not fill the user (its only candidate
          // failed a gate — price moved or market locked between the
          // user's verification and the house leg). The house offer
          // itself must NOT leak as resting liquidity: cancel it so
          // its still-held escrow is refunded in full, then fail
          // closed below like any fill failure.
          if (houseResult.offer.status === 'open'
            || houseResult.offer.status === 'partially_matched') {
            await cancelOffer(_db, changeBalance, house, houseResult.offer.id);
          }
          throw new HttpError(500, 'Instant fill failed — house could not fill the remaining stake');
        }
        instantMatched = userPairs.length > 0;
      } catch (err) {
        // FAIL-CLOSED, whether or not pairs already exist from a
        // partial book match: refund ONLY the still-held remainder
        // (matched pairs stay settled normally), cancel the offer,
        // audit REJECTED with the error code, and rethrow. A remainder
        // NEVER rests after a failed instant fill.
        try {
          await cancelOffer(_db, changeBalance, user, out.offer.id);
        } catch { /* the offer may already be matched/cancelled — keep the original error */ }
        await audit('REJECTED',
          (err instanceof HttpError && verifyService.isVerificationCode(err.code)) ? err.code : null,
          out.verification);
        throw err;
      }
    }
  }
  // The house leg moved the offer (matched_stake) and possibly the
  // balance (price-improvement refund) — answer from fresh reads.
  let finalOffer = out.offer;
  let finalBalance = out.balance;
  if (opts.instantFill) {
    const freshOffer = await getDoc('exchange_offers', out.offer.id);
    if (freshOffer) finalOffer = freshOffer;
    const freshUserRow = await getUserById(user.id);
    if (freshUserRow) finalBalance = freshUserRow.balance;
  }
  await audit('VERIFIED', null, out.verification);
  return { offer: offerRow(finalOffer), pairs: out.pairs, verification: out.verification, balance: finalBalance, instantMatched };
}

// Match a freshly placed (already persisted) offer against the resting
// book. Kept for the CBVS TOCTOU tests: reads the taker + candidates,
// then applies the match inside ONE transaction (same planMatches core
// as createOffer). Returns the pairs created.
async function runMatching(_db, liveStore, changeBalance, taker) {
  const takerRow = await getDoc('exchange_offers', taker.id);
  if (!takerRow) throw new HttpError(404, 'offer not found');
  const takerUser = await freshUser(takerRow.user_id);
  const takerIsBot = !!(takerUser && takerUser.is_bot);
  const takerMarket = takerRow.market || 'Match Winner';
  const ev = liveStore.getEvent(takerRow.event_id);
  // TOCTOU close: re-verify the taker against the CURRENT snapshot
  // before any pair is created.
  await verifyService.verifyOffer(_db, liveStore, ev, takerMarket, takerRow.selection, takerRow.side, takerRow.odds);
  const pairs = await runTx(async (tx) => {
    // Re-read the taker INSIDE the transaction: the outer row may be
    // stale (matched/cancelled concurrently) and planMatches must use
    // the fresh matched_stake/escrow_held. All reads happen before
    // any write below.
    const freshTaker = await txGet(tx, 'exchange_offers', takerRow.id);
    if (!freshTaker) throw new HttpError(404, 'offer not found');
    // Re-verify the taker inside the transaction too (paused flag read
    // before any write) — a snapshot that moved after the pre-check
    // still aborts with zero writes.
    const paused = await verifyService.verifyPausedTx(tx);
    verifyService.verifyOfferCore(liveStore, ev, takerMarket, freshTaker.selection, freshTaker.side, freshTaker.odds, paused);
    const candidates = await fetchCandidates((c, o) => txGetQuery(tx, c, o), freshTaker);
    const ownerIds = [...new Set(candidates.map((c) => c.user_id))];
    const ownerRows = new Map();
    for (const oid of ownerIds) {
      const r = await txGet(tx, 'users', oid);
      if (r) ownerRows.set(oid, r);
    }
    // Same taker-layer case as createOffer: the taker is never among
    // the candidates' owners, so read the taker row INSIDE this
    // transaction (reads before writes) and include it for refunds.
    // (No escrow debit runs in this transaction, so no post-debit
    // adjustment is needed here, unlike createOffer.)
    const takerUserRow = await txGet(tx, 'users', freshTaker.user_id);
    if (takerUserRow) ownerRows.set(freshTaker.user_id, takerUserRow);
    const plan = planMatches({ taker: freshTaker, takerIsBot, candidates, liveStore, ev });
    for (const pair of plan.pairs) {
      txCreate(tx, 'exchange_pairs', pair.id, {
        ...pair,
        verified_snapshot_at: freshTaker.verified_snapshot_at || null,
        verified_at: freshTaker.verified_at || null,
      });
    }
    txUpdate(tx, 'exchange_offers', freshTaker.id, {
      matched_stake: plan.takerFinal.matched_stake,
      escrow_held: plan.takerFinal.escrow_held,
      status: plan.takerFinal.status,
      updated_at: nowIso(),
    });
    for (const upd of plan.restUpdates) {
      txUpdate(tx, 'exchange_offers', upd.offerId, {
        matched_stake: upd.matched_stake,
        escrow_held: upd.escrow_held,
        status: upd.status,
        updated_at: nowIso(),
      });
    }
    for (const refund of plan.refunds) {
      const layerRow = ownerRows.get(refund.userId);
      if (layerRow && refund.amount > 0) {
        await txApplyBalanceKnown(tx, layerRow, refund.amount, 'exchange_refund',
          `Exchange price improvement on offer ${refund.offerId} (matched @ ${refund.matchOdds} below requested ${refund.requestedOdds})`);
      }
    }
    return plan.pairs;
  });
  return pairs;
}

async function cancelOffer(_db, changeBalance, user, offerId, opts = {}) {
  const offer = await getDoc('exchange_offers', offerId || '');
  if (!offer) throw new HttpError(404, 'offer not found');
  if (offer.user_id !== user.id) throw new HttpError(403, 'you can only cancel your own offers');
  // Status + escrow are re-read INSIDE the transaction: the outer row
  // may be stale (matched/cancelled concurrently), and the refund must
  // be the fresh escrow_held, not the stale one. All reads happen
  // before any write below.
  let refund = 0;
  await runTx(async (tx) => {
    const fresh = await txGet(tx, 'exchange_offers', offer.id);
    if (!fresh) throw new HttpError(404, 'offer not found');
    if (fresh.status !== 'open' && fresh.status !== 'partially_matched') {
      throw new HttpError(400, `offer is ${fresh.status} and cannot be cancelled`);
    }
    refund = fresh.escrow_held;
    const owner = await txGet(tx, 'users', user.id);
    if (refund > 0 && owner) {
      await txApplyBalanceKnown(tx, owner, refund, 'exchange_refund',
        `Exchange offer ${fresh.id} cancelled — unmatched escrow refunded`);
    }
    txUpdate(tx, 'exchange_offers', fresh.id, {
      escrow_held: 0, status: 'cancelled', updated_at: nowIso(),
    });
  });
  // skipFinalRead (bot refresh only): the caller ignores the returned
  // row, so skip the extra read and report the cancelled state from
  // the values the transaction just wrote. Route callers keep the
  // default re-read.
  if (opts.skipFinalRead) {
    return { offer: offerRow({ ...offer, escrow_held: 0, status: 'cancelled' }), refunded: refund };
  }
  const final = await getDoc('exchange_offers', offer.id);
  return { offer: offerRow(final), refunded: refund };
}

async function listMyOffers(_db, userId, liveStore) {
  const rows = await queryRows('exchange_offers', {
    filters: [['userId', '==', userId]], orderBy: ['createdAt', 'desc'],
  });
  return rows.map((o) => {
    const ev = liveStore ? liveStore.getEvent(o.event_id) : null;
    return offerRow({
      ...o,
      home: ev ? ev.home : undefined,
      away: ev ? ev.away : undefined,
      event_status: ev ? ev.status : undefined,
    });
  });
}

// ------------------------------------------------------------ book view
async function bookForEvent(_db, ev) {
  const mw = matchWinnerMarket(ev);
  const resting = await queryRows('exchange_offers', {
    filters: [
      ['eventId', '==', ev.id],
      ['market', '==', 'Match Winner'],
      ['status', 'in', ['open', 'partially_matched']],
    ],
  });
  const levels = (offers, dir) => {
    const byOdds = new Map();
    for (const o of offers) {
      byOdds.set(o.odds, (byOdds.get(o.odds) || 0) + remainingOf(o));
    }
    return [...byOdds.entries()]
      .map(([odds, amount]) => ({ odds, amount }))
      .sort((a, b) => (dir === 'desc' ? b.odds - a.odds : a.odds - b.odds))
      .slice(0, 3);
  };
  const pairRows = await queryRows('exchange_pairs', {
    filters: [['eventId', '==', ev.id]],
  });
  const matchedBySelection = {};
  let totalMatched = 0;
  for (const p of pairRows) {
    matchedBySelection[p.selection] = (matchedBySelection[p.selection] || 0) + p.stake;
    totalMatched += p.stake;
  }
  const book = {};
  const modelOdds = {};
  for (const sel of mw ? mw.selections : []) {
    const mine = resting.filter((o) => o.selection === sel.name);
    book[sel.name] = {
      availableToBack: levels(mine.filter((o) => o.side === 'lay'), 'desc'),
      availableToLay: levels(mine.filter((o) => o.side === 'back'), 'asc'),
      totalMatched: matchedBySelection[sel.name] || 0,
    };
    modelOdds[sel.name] = sel.odds;
  }
  return {
    eventId: ev.id, home: ev.home, away: ev.away, status: ev.status,
    market: 'Match Winner', modelOdds, book,
    totalMatched,
    currency: 'DEMO', virtual: true,
    note: 'All amounts are play credits.',
  };
}

// ------------------------------------------------------------ settlement
// Settlement is a multi-user fan-out: each pair/offer settles in its
// OWN transaction, guarded by the status transition (only an `open`
// doc pays). A second settle run over the same event finds no open
// docs and pays 0 — settlement is idempotent, which the old code was
// NOT (it relied on single-threaded execution + the RAM finished
// marker). Per-user transactions run SEQUENTIALLY (never Promise.all
// on the same user doc — concurrent txns on one doc contend and retry).
async function closeOutOffers(_db, changeBalance, ev) {
  const offers = await queryRows('exchange_offers', {
    filters: [
      ['eventId', '==', ev.id],
      ['status', 'in', ['open', 'partially_matched', 'matched']],
    ],
  });
  let closed = 0;
  for (const o of offers) {
    const done = await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_offers', o.id);
      if (!fresh || fresh.status === 'settled' || fresh.status === 'cancelled') return 0;
      if (fresh.escrow_held > 0) {
        const owner = await txGet(tx, 'users', fresh.user_id);
        if (owner) {
          await txApplyBalanceKnown(tx, owner, fresh.escrow_held, 'exchange_refund',
            `Exchange offer ${fresh.id} — unmatched escrow refunded at settlement (${ev.home} vs ${ev.away})`);
        }
      }
      txUpdate(tx, 'exchange_offers', fresh.id, {
        escrow_held: 0, status: 'settled', updated_at: nowIso(),
      });
      return 1;
    });
    closed += done;
  }
  return closed;
}

async function settleExchange(_db, changeBalance, ev, winner) {
  // Match Winner pairs only — fancy pairs settle from the scraped
  // fancy row's result (settleFancyFromSnapshot), never from the
  // match winner, so they are excluded here.
  // COMMISSION (Module 12): the winner pays the configured % on NET
  // POSITIVE winnings only — gross = pot minus the winner's own
  // escrow (backer: stake; layer: liability). The winner is credited
  // (pot - commission), the house is credited the commission, and
  // gross / commission / net stay separate (commission_charges +
  // ledger). Default rate 0 preserves the old behaviour exactly.
  const pairs = await queryRows('exchange_pairs', {
    filters: [
      ['eventId', '==', ev.id],
      ['market', '==', 'Match Winner'],
      ['status', '==', 'open'],
    ],
  });
  let settled = 0;
  for (const pair of pairs) {
    const pot = pair.stake + pair.liability;
    const winnerId = pair.selection === winner ? pair.backer_id : pair.layer_id;
    const winnerSide = pair.selection === winner ? 'backer' : 'layer';
    const winnerEscrow = winnerSide === 'backer' ? pair.stake : pair.liability;
    const gross = pot - winnerEscrow;
    // Rate is resolved BEFORE the transaction (user override > market
    // override > base) so no non-transactional read happens inside it.
    const rate = await commission.getExchangeCommissionRate(_db, { market: 'Match Winner', userId: winnerId });
    const done = await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_pairs', pair.id);
      if (!fresh || fresh.status !== 'open') return 0;
      const owner = await txGet(tx, 'users', winnerId);
      if (owner) {
        const charge = await commission.chargeCommissionTx(tx, {
          settlementId: `pair:${pair.id}`, userId: winnerId,
          eventId: ev.id, market: 'Match Winner', rowName: '',
          grossProfit: gross, rate, refType: 'commission',
        });
        const net = pot - charge.commission;
        if (net > 0) {
          await txApplyBalanceKnown(tx, owner, net, 'exchange_win',
            `Exchange pair ${fresh.id} won: ${fresh.selection} @ ${fresh.odds} on ${ev.home} vs ${ev.away} (pot ${pot})`
            + (charge.commission > 0 ? ` — gross ${gross}, commission ${charge.commission} (${charge.rate}%), net ${net}` : ''));
        }
      }
      txUpdate(tx, 'exchange_pairs', fresh.id, {
        status: 'settled', winner: winnerSide, settled_at: nowIso(),
      });
      return 1;
    });
    settled += done;
  }
  await closeOutOffers(_db, changeBalance, ev);
  return settled;
}

// Reverse settled exchange pairs for one event+market (corrected
// result): each settled pair's winner gives back exactly what they
// received (pot MINUS the commission they were charged — the house
// returns the commission separately via reverseCommissionForEvent),
// and the pair reopens for the re-settle. The two sides' escrow is
// NOT refunded here: it is still locked inside the reopened pair
// (the stake/liability left the users' available balances at
// placement and is only paid out — or refunded on void — by the
// settlement itself). Refunding it as well would pay the stake twice
// (once as a refund, once inside the re-settled pot).
// Pre-checks every debit FIRST: if any winner already spent the
// payout, the correction is refused with an Error before anything is
// mutated (a balance can never go below zero).
// rowName: '' for Match Winner, the fancy row name for Fancy.
async function reverseExchangeSettlement(_db, changeBalance, ev, market, rowName) {
  const filters = [
    ['eventId', '==', ev.id],
    ['market', '==', market],
    ['status', '==', 'settled'],
  ];
  if (market === 'Fancy') filters.push(['selection', '==', rowName]);
  const pairs = await queryRows('exchange_pairs', { filters });
  const debits = [];
  for (const pair of pairs) {
    const pot = pair.stake + pair.liability;
    const winnerId = pair.winner === 'backer' ? pair.backer_id : pair.layer_id;
    const winner = await getDoc('users', winnerId);
    if (!winner) continue;
    const charge = await getDoc('commission_charges', `pair:${pair.id}`);
    const received = pot - (charge ? charge.amount : 0);
    if (received > (winner.balance || 0)) {
      throw new Error(
        `correction blocked: ${winner.email || winner.id} already spent the winnings of pair ${pair.id} `
        + `(needs ${received}, has ${winner.balance}) — deduct them first`);
    }
    debits.push({ pair, received });
  }
  for (const { pair, received } of debits) {
    await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_pairs', pair.id);
      if (!fresh || fresh.status !== 'settled') return;
      const winnerId = fresh.winner === 'backer' ? fresh.backer_id : fresh.layer_id;
      const winnerRow = await txGet(tx, 'users', winnerId);
      if (winnerRow && received > 0) {
        await txApplyBalanceKnown(tx, winnerRow, -received, 'settlement_reversal',
          `Exchange pair ${fresh.id} payout reversed — corrected result (${ev.home} vs ${ev.away})`);
      }
      txUpdate(tx, 'exchange_pairs', fresh.id, { status: 'open', winner: null, settled_at: null });
    });
  }
  return pairs.length;
}

async function settleExchangeVoid(_db, changeBalance, ev) {
  const pairs = await queryRows('exchange_pairs', {
    filters: [['eventId', '==', ev.id], ['status', '==', 'open']],
  });
  let settled = 0;
  for (const pair of pairs) {
    const done = await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_pairs', pair.id);
      if (!fresh || fresh.status !== 'open') return 0;
      // Both user docs are pre-read BEFORE the first balance write:
      // Firestore forbids reads after writes in a transaction.
      const backer = await txGet(tx, 'users', fresh.backer_id);
      const layer = await txGet(tx, 'users', fresh.layer_id);
      if (backer) {
        await txApplyBalanceKnown(tx, backer, fresh.stake, 'exchange_refund',
          `Exchange pair ${fresh.id} refunded — match void (${ev.home} vs ${ev.away})`);
      }
      if (layer) {
        await txApplyBalanceKnown(tx, layer, fresh.liability, 'exchange_refund',
          `Exchange pair ${fresh.id} liability refunded — match void (${ev.home} vs ${ev.away})`);
      }
      txUpdate(tx, 'exchange_pairs', fresh.id, {
        status: 'refunded', winner: 'void', settled_at: nowIso(),
      });
      return 1;
    });
    settled += done;
  }
  await closeOutOffers(_db, changeBalance, ev);
  return settled;
}

// ------------------------------------------------------------ fancy settlement
// A scraped fancy row's `result` is free text from the reference page
// (whatever follows "Result:" on the market page). The winner is read
// from it ONLY when it states one clearly:
//   * "Yes" / "No" (or "Yes won" / "No won") -> that side wins
//   * "void" / "cancelled" / "abandoned"    -> refund both sides
//   * a bare number (the actual runs, e.g. "163") -> the side whose
//     line the actual reached wins: Yes wins when actual >= pair odds,
//     No wins when actual < pair odds (the pair's odds ARE the agreed
//     runs line — see runMatching).
// Anything else is unparseable: parseFancyResult returns null and
// settleFancyFromSnapshot now VOIDS the row (full refund, ledger
// entries) instead of leaving the bets open and stranding the money
// (the pre-existing hole, fixed in the Exchange Engine hardening).
// A row whose result is null is not settled at all and is skipped here.
function parseFancyResult(result) {
  if (result === null || result === undefined) return null;
  const s = String(result).trim();
  if (!s) return null;
  if (/void|cancel|abandon/i.test(s)) return { type: 'void' };
  if (/^\s*yes\b/i.test(s) || /\byes\s+(won|wins|win)\b/i.test(s)) return { type: 'yes' };
  if (/^\s*no\b/i.test(s) || /\bno\s+(won|wins|win)\b/i.test(s)) return { type: 'no' };
  const num = /^([\d.]+)$/.exec(s);
  if (num) return { type: 'numeric', value: Number(num[1]) };
  return null;
}

async function settleFancyRow(_db, changeBalance, ev, rowName, outcome) {
  const resultKey = outcome.type === 'numeric' ? `numeric:${outcome.value}` : outcome.type;
  const decision = await settlementRecords.settlementDecision(_db,
    { eventId: ev.id, market: 'Fancy', rowName, result: resultKey });
  const openPairs = () => queryRows('exchange_pairs', {
    filters: [
      ['eventId', '==', ev.id],
      ['market', '==', 'Fancy'],
      ['selection', '==', rowName],
      ['status', '==', 'open'],
    ],
  });
  if (decision.action === 'duplicate' && (await openPairs()).length === 0) return 0;
  // 'duplicate' WITH open pairs: the pairs were placed AFTER the row
  // was already settled once (the snapshot flapped back to null and
  // re-settled) — they are new money and settle under the same
  // outcome. No reversal, no record change; the pairs' own 'open'
  // status is what prevents a double credit.
  if (decision.action === 'correct') {
    await reverseExchangeSettlement(_db, changeBalance, ev, 'Fancy', rowName);
    await commission.reverseCommissionForEvent(_db, changeBalance, ev.id, 'Fancy', rowName);
  }
  // Re-read AFTER a reversal: reversed pairs are 'open' again and
  // must be re-settled under the new result.
  const pairs = await openPairs();
  let settled = 0;
  for (const pair of pairs) {
    // Winner + rate are resolved BEFORE the transaction: the contract
    // resolution is pure (row name + outcome + the already-fetched
    // pair row), so the commission rate is known before any write.
    let isVoid = outcome.type === 'void';
    let winnerSide = null;
    let rate = 0;
    if (!isVoid) {
      const resolved = fancyContracts.resolveFancyOutcome(rowName, outcome, pair);
      if (resolved.winner === 'void') {
        // The contract voids this outcome (e.g. an Over/Under push, or
        // a rule no side satisfies): refund both sides, never guess.
        isVoid = true;
      } else {
        winnerSide = resolved.winner; // 'backer' | 'layer'
        const winnerId = winnerSide === 'backer' ? pair.backer_id : pair.layer_id;
        rate = await commission.getExchangeCommissionRate(_db, { market: 'Fancy', userId: winnerId });
      }
    }
    const done = await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_pairs', pair.id);
      if (!fresh || fresh.status !== 'open') return 0;
      if (isVoid) {
        // Both user docs are pre-read BEFORE the first balance write:
        // Firestore forbids reads after writes in a transaction.
        const backer = await txGet(tx, 'users', fresh.backer_id);
        const layer = await txGet(tx, 'users', fresh.layer_id);
        if (backer) {
          await txApplyBalanceKnown(tx, backer, fresh.stake, 'exchange_refund',
            `Fancy pair ${fresh.id} refunded — row "${rowName}" void (${ev.home} vs ${ev.away})`);
        }
        if (layer) {
          await txApplyBalanceKnown(tx, layer, fresh.liability, 'exchange_refund',
            `Fancy pair ${fresh.id} liability refunded — row "${rowName}" void (${ev.home} vs ${ev.away})`);
        }
        txUpdate(tx, 'exchange_pairs', fresh.id, {
          status: 'refunded', winner: 'void', settled_at: nowIso(),
        });
        return 1;
      }
      const yesWins = winnerSide === 'backer';
      const winnerId = yesWins ? fresh.backer_id : fresh.layer_id;
      const pot = fresh.stake + fresh.liability;
      const gross = pot - fresh.stake; // 1:1 fancy: winner's own escrow is the stake
      const owner = await txGet(tx, 'users', winnerId);
      if (owner) {
        const charge = await commission.chargeCommissionTx(tx, {
          settlementId: `pair:${pair.id}`, userId: winnerId,
          eventId: ev.id, market: 'Fancy', rowName,
          grossProfit: gross, rate, refType: 'commission',
        });
        const net = pot - charge.commission;
        if (net > 0) {
          await txApplyBalanceKnown(tx, owner, net, 'exchange_win',
            `Fancy pair ${fresh.id} won: "${rowName}" ${yesWins ? 'Yes' : 'No'} @ ${fresh.odds} on ${ev.home} vs ${ev.away} (pot ${pot})`
            + (charge.commission > 0 ? ` — gross ${gross}, commission ${charge.commission} (${charge.rate}%), net ${net}` : ''));
        }
      }
      txUpdate(tx, 'exchange_pairs', fresh.id, {
        status: 'settled', winner: winnerSide, settled_at: nowIso(),
      });
      return 1;
    });
    settled += done;
  }
  const offers = await queryRows('exchange_offers', {
    filters: [
      ['eventId', '==', ev.id],
      ['market', '==', 'Fancy'],
      ['selection', '==', rowName],
      ['status', 'in', ['open', 'partially_matched']],
    ],
  });
  for (const o of offers) {
    await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_offers', o.id);
      if (!fresh || (fresh.status !== 'open' && fresh.status !== 'partially_matched')) return;
      if (fresh.escrow_held > 0) {
        const owner = await txGet(tx, 'users', fresh.user_id);
        if (owner) {
          await txApplyBalanceKnown(tx, owner, fresh.escrow_held, 'exchange_refund',
            `Fancy offer ${fresh.id} — unmatched escrow refunded, row "${rowName}" settled (${ev.home} vs ${ev.away})`);
        }
      }
      txUpdate(tx, 'exchange_offers', fresh.id, {
        escrow_held: 0, status: 'settled', updated_at: nowIso(),
      });
    });
  }
  if (decision.action === 'correct') {
    // The result changed: the record must follow even if zero pairs
    // re-settled (the reversal already happened above).
    await settlementRecords.updateSettlement(_db,
      { eventId: ev.id, market: 'Fancy', rowName, result: resultKey, resultType: 'corrected' });
  } else if (decision.action === 'settle' && settled > 0) {
    // Record only when something actually settled — an empty sweep
    // (no open pairs) must not poison a later first settlement of
    // this row.
    await settlementRecords.recordSettlement(_db,
      { eventId: ev.id, market: 'Fancy', rowName, result: resultKey, resultType: 'settled' });
  }
  // 'duplicate' with open pairs: the record already says this result.
  return settled;
}

async function settleFancyFromSnapshot(_db, liveStore, changeBalance, snapshot) {
  const fancy = snapshot && Array.isArray(snapshot.fancy) ? snapshot.fancy : [];
  if (!fancy.length) return { settled: 0, rows: 0 };
  const events = liveStore.allEvents()
    .filter((ev) => ev.id.startsWith('cbz-') && (ev.status === 'upcoming' || ev.status === 'live'));
  const matched = events.filter((ev) =>
    (teamsEqual(ev.home, snapshot.home) && teamsEqual(ev.away, snapshot.away))
    || (teamsEqual(ev.home, snapshot.away) && teamsEqual(ev.away, snapshot.home)));
  if (!matched.length) return { settled: 0, rows: 0 };
  let settled = 0;
  let rows = 0;
  for (const ev of matched) {
    for (const row of fancy) {
      if (!row || typeof row.name !== 'string' || row.result === null || row.result === undefined) continue;
      const outcome = parseFancyResult(row.result);
      if (!outcome) {
        // UNPARSEABLE RESULT — the old code left the bets open and the
        // money stranded (known pre-existing hole). Fail closed to
        // VOID instead: both sides are refunded in full, with ledger
        // entries, and the row is recorded as void. Never guess.
        console.warn(`[exchange] fancy row "${row.name}" on ${ev.id} settled with unparseable result `
          + `"${row.result}" — voiding and refunding both sides instead of stranding the money.`);
        settled += await settleFancyRow(_db, changeBalance, ev, row.name, { type: 'void' });
        rows += 1;
        continue;
      }
      settled += await settleFancyRow(_db, changeBalance, ev, row.name, outcome);
      rows += 1;
    }
  }
  return { settled, rows };
}

// ------------------------------------------------------------ positions (P/L)
async function positionsForUser(_db, userId, eventIdFilter, liveStore) {
  const round2 = (n) => Math.round(n * 100) / 100;
  const bets = await queryRows('bets', {
    filters: [['userId', '==', userId], ['status', '==', 'open']],
    orderBy: ['createdAt', 'asc'],
  });
  const pairsBacker = await queryRows('exchange_pairs', {
    filters: [['backerId', '==', userId], ['status', '==', 'open']],
    orderBy: ['createdAt', 'asc'],
  });
  const pairsLayer = await queryRows('exchange_pairs', {
    filters: [['layerId', '==', userId], ['status', '==', 'open']],
    orderBy: ['createdAt', 'asc'],
  });
  const pairMap = new Map();
  for (const p of [...pairsBacker, ...pairsLayer]) pairMap.set(p.id, p);
  const pairs = [...pairMap.values()];
  const offers = await queryRows('exchange_offers', {
    filters: [['userId', '==', userId], ['status', 'in', ['open', 'partially_matched']]],
  });
  const eventIds = [...new Set([
    ...bets.map((b) => b.event_id),
    ...pairs.map((p) => p.event_id),
    ...offers.map((o) => o.event_id),
  ])];
  const events = {};
  if (eventIds.length && liveStore) {
    for (const eventId of eventIds) {
      const ev = liveStore.getEvent(eventId);
      if (ev) events[eventId] = ev;
    }
  }
  const groups = new Map();
  const groupFor = (eventId, market, selection) => {
    const key = [eventId, market, selection || ''].join('\0');
    if (!groups.has(key)) {
      const ev = events[eventId];
      let names = [];
      if (market === 'Fancy') names = ['Yes', 'No'];
      else if (market === 'Match Winner' && ev) {
        try {
          const markets = Array.isArray(ev.markets) ? ev.markets : JSON.parse(ev.markets);
          const mw = markets.find((m) => m.name === 'Match Winner');
          if (mw) names = mw.selections.map((s) => s.name);
        } catch { names = []; }
      }
      groups.set(key, {
        eventId, eventHome: ev ? ev.home : null, eventAway: ev ? ev.away : null,
        eventStatus: ev ? ev.status : null, market,
        ...(market === 'Fancy' ? { selection } : {}),
        ifWins: {}, names, unmatchedEscrow: 0, openBets: 0, openPairs: 0, openOffers: 0,
        // Multi-position tracking (exchange-A): every matched pair leg
        // is kept as its own row (never netted away) so the frontend
        // can show each entry separately while the group still carries
        // the combined net exposure. Totals are sums over the legs.
        legs: [], totalBackStake: 0, totalLayStake: 0, totalLiability: 0,
      });
    }
    return groups.get(key);
  };
  const addTo = (g, name, amount) => {
    g.ifWins[name] = round2((g.ifWins[name] || 0) + amount);
    if (!g.names.includes(name)) g.names.push(name);
  };
  for (const bet of bets) {
    if (eventIdFilter && bet.event_id !== eventIdFilter) continue;
    const g = groupFor(bet.event_id, bet.market, null);
    g.openBets += 1;
    const profit = round2(bet.potential_return - bet.stake);
    addTo(g, bet.selection, profit);
    for (const name of g.names) {
      if (name !== bet.selection) addTo(g, name, -bet.stake);
    }
  }
  for (const pair of pairs) {
    if (eventIdFilter && pair.event_id !== eventIdFilter) continue;
    const market = pair.market || 'Match Winner';
    const g = groupFor(pair.event_id, market, market === 'Fancy' ? pair.selection : null);
    g.openPairs += 1;
    const isBacker = pair.backer_id === userId;
    const isFancy = market === 'Fancy';
    // Multi-position leg (exchange-A): one row per matched pair leg —
    // the user keeps each entry separate (its own odds/stake/time)
    // while the group below carries the combined net exposure.
    // `side` is the user's side on the leg: 'back'/'lay' for Match
    // Winner, 'yes'/'no' for Fancy ('yes' is the backer, 'no' the
    // layer — same 1:1 maths as the pair itself).
    const legSide = isFancy ? (isBacker ? 'yes' : 'no') : (isBacker ? 'back' : 'lay');
    g.legs.push({
      pairId: pair.id, eventId: pair.event_id, market,
      selection: pair.selection, side: legSide,
      stake: pair.stake, entryOdds: pair.odds, liability: pair.liability,
      matchedAt: pair.created_at, isBacker,
    });
    if (isBacker) g.totalBackStake += pair.stake;
    else { g.totalLayStake += pair.stake; g.totalLiability += pair.liability; }
    if (isFancy) {
      addTo(g, 'Yes', isBacker ? pair.liability : -pair.liability);
      addTo(g, 'No', isBacker ? -pair.stake : pair.stake);
    } else {
      addTo(g, pair.selection, isBacker ? pair.liability : -pair.liability);
      for (const name of g.names) {
        if (name !== pair.selection) addTo(g, name, isBacker ? -pair.stake : pair.stake);
      }
    }
  }
  for (const offer of offers) {
    if (eventIdFilter && offer.event_id !== eventIdFilter) continue;
    const market = offer.market || 'Match Winner';
    const g = groupFor(offer.event_id, market, market === 'Fancy' ? offer.selection : null);
    g.openOffers += 1;
    g.unmatchedEscrow += offer.escrow_held;
  }
  const positions = [...groups.values()]
    .filter((g) => g.openBets > 0 || g.openPairs > 0 || g.openOffers > 0)
    .map((g) => {
      // Stake-weighted average entry price over the group's legs
      // (for Fancy the "price" is the runs line — same weighting).
      // Null when the group has no matched legs (bets/offers only).
      const legStake = g.legs.reduce((s, l) => s + l.stake, 0);
      const averageEntryPrice = g.legs.length
        ? round2(g.legs.reduce((s, l) => s + l.entryOdds * l.stake, 0) / legStake)
        : null;
      // Combined net exposure per outcome: ifWins is the profit if
      // that outcome wins; ifLoses is the WORST profit if it does not
      // win (the minimum ifWins across the other outcomes — exact for
      // a 2-outcome market, the worst case for 3-way). The per-leg
      // rows above stay separate; this is the combined view.
      const combined = {};
      for (const name of g.names) {
        const ifW = round2(g.ifWins[name] || 0);
        const others = g.names.filter((n) => n !== name)
          .map((n) => round2(g.ifWins[n] || 0));
        combined[name] = { ifWins: ifW, ifLoses: others.length ? Math.min(...others) : 0 };
      }
      return {
        eventId: g.eventId, eventHome: g.eventHome, eventAway: g.eventAway,
        eventStatus: g.eventStatus, market: g.market,
        ...(g.market === 'Fancy' ? { selection: g.selection } : {}),
        selections: g.names.map((name) => ({ name, ifWins: round2(g.ifWins[name] || 0) })),
        unmatchedEscrow: g.unmatchedEscrow,
        openBets: g.openBets, openPairs: g.openPairs, openOffers: g.openOffers,
        legs: g.legs,
        averageEntryPrice,
        totalBackStake: g.totalBackStake,
        totalLayStake: g.totalLayStake,
        totalLiability: g.totalLiability,
        combined,
      };
    })
    .sort((a, b) => `${a.eventId}${a.market}`.localeCompare(`${b.eventId}${b.market}`));
  const settledBets = await queryRows('bets', {
    filters: [['userId', '==', userId]],
    orderBy: ['createdAt', 'desc'],
    limit: 50,
  });
  const settledPairsBacker = await queryRows('exchange_pairs', {
    filters: [['backerId', '==', userId]],
    orderBy: ['createdAt', 'desc'],
    limit: 50,
  });
  const settledPairsLayer = await queryRows('exchange_pairs', {
    filters: [['layerId', '==', userId]],
    orderBy: ['createdAt', 'desc'],
    limit: 50,
  });
  const settledPairMap = new Map();
  for (const p of [...settledPairsBacker, ...settledPairsLayer]) settledPairMap.set(p.id, p);
  const settled = [];
  for (const bet of settledBets) {
    if (bet.status === 'open') continue;
    if (eventIdFilter && bet.event_id !== eventIdFilter) continue;
    const realised = bet.status === 'won' ? round2(bet.potential_return - bet.stake)
      : bet.status === 'lost' ? -bet.stake : 0;
    settled.push({
      kind: 'bet', eventId: bet.event_id, market: bet.market, selection: bet.selection,
      odds: bet.odds, stake: bet.stake, status: bet.status,
      realised, settledAt: bet.settled_at,
    });
  }
  for (const pair of settledPairMap.values()) {
    if (pair.status === 'open') continue;
    if (eventIdFilter && pair.event_id !== eventIdFilter) continue;
    const isBacker = pair.backer_id === userId;
    let realised = null;
    if (pair.winner === 'backer') realised = isBacker ? pair.liability : -pair.liability;
    else if (pair.winner === 'layer') realised = isBacker ? -pair.stake : pair.stake;
    else if (pair.winner === 'void') realised = 0;
    settled.push({
      kind: 'pair', eventId: pair.event_id, market: pair.market || 'Match Winner',
      selection: pair.selection, odds: pair.odds, stake: pair.stake,
      status: pair.status, realised, settledAt: pair.settled_at,
    });
  }
  settled.sort((a, b) => String(b.settledAt || '').localeCompare(String(a.settledAt || '')));
  return {
    userId,
    positions,
    settled: settled.slice(0, 50),
    totalUnmatchedEscrow: positions.reduce((sum, p) => sum + p.unmatchedEscrow, 0),
    currency: 'DEMO', virtual: true,
  };
}

// ------------------------------------------------------------ liquidity bots
const botStake = () => 200 + Math.floor(Math.random() * 1801); // 200..2000

let botRefreshRunning = false;

// Cap on concurrent drain tasks in refreshBotLiquidityChunked. The
// eligibility rule (one task per bot / per event+market+selection at a
// time) is what avoids Firestore transaction retries; this cap bounds
// total load when many bots/events refresh at once.
const BOT_REFRESH_MAX_CONCURRENT = 4;

async function planBotRefresh(_db, liveStore) {
  const bots = (await queryRows('users', { filters: [['isBot', '==', true]], orderBy: ['email', 'asc'] }));
  if (bots.length < 2) return { cancels: [], creates: [] };
  const [layerBot, backerBot] = bots;
  const freshPriceFor = (ev, selectionName, side) => {
    const mw = matchWinnerMarket(ev);
    if (!mw) return null;
    const snap = scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
    if (!isFreshSnapshot(snap)) return null;
    const sels = snap.data && snap.data.matchOdds && Array.isArray(snap.data.matchOdds.selections)
      ? snap.data.matchOdds.selections : null;
    if (!sels) return null;
    const scraped = sels.find((s) => s && typeof s.team === 'string'
      && normaliseTeamName(s.team) === normaliseTeamName(selectionName));
    if (!scraped || scraped.suspended || scraped.ballRunning) return null;
    const price = side === 'lay' ? (scraped.lay && scraped.lay.price) : (scraped.back && scraped.back.price);
    return (typeof price === 'number' && Number.isFinite(price)) ? price : null;
  };
  const pricesEqual = (a, b) => Math.abs(a - b) < 1e-9;
  const keptByKey = new Map();
  const cancels = [];
  for (const bot of bots) {
    const resting = await queryRows('exchange_offers', {
      filters: [['userId', '==', bot.id], ['status', 'in', ['open', 'partially_matched']]],
    });
    for (const o of resting) {
      const ev = liveStore.getEvent(o.event_id);
      if (ev && ev.status !== 'upcoming' && ev.status !== 'live') continue;
      if (ev && (o.market === 'Match Winner' || !o.market)) {
        const price = freshPriceFor(ev, o.selection, o.side);
        if (price !== null && pricesEqual(price, o.odds)) {
          keptByKey.set(`${o.event_id}|${o.selection}|${o.side}`, o.odds);
          continue;
        }
      }
      cancels.push({ bot, offer: o });
    }
  }
  const events = liveStore.allEvents()
    .filter((ev) => ev.id.startsWith('cbz-') && (ev.status === 'upcoming' || ev.status === 'live'));
  const creates = [];
  for (const ev of events) {
    const mw = matchWinnerMarket(ev);
    if (!mw) continue;
    const snap = scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
    if (!isFreshSnapshot(snap)) continue;
    const sels = snap.data && snap.data.matchOdds && Array.isArray(snap.data.matchOdds.selections)
      ? snap.data.matchOdds.selections : null;
    if (!sels) continue;
    for (const sel of mw.selections) {
      const scraped = sels.find((s) => s && typeof s.team === 'string'
        && normaliseTeamName(s.team) === normaliseTeamName(sel.name));
      if (!scraped || scraped.suspended || scraped.ballRunning) continue;
      const layPrice = scraped.lay && scraped.lay.price;
      const backPrice = scraped.back && scraped.back.price;
      const tries = [];
      if (typeof layPrice === 'number' && Number.isFinite(layPrice)) {
        tries.push({ bot: layerBot, side: 'lay', odds: layPrice });
      }
      if (typeof backPrice === 'number' && Number.isFinite(backPrice)) {
        tries.push({ bot: backerBot, side: 'back', odds: backPrice });
      }
      for (const t of tries) {
        const kept = keptByKey.get(`${ev.id}|${sel.name}|${t.side}`);
        if (kept !== undefined && Math.abs(kept - t.odds) < 1e-9) continue;
        creates.push({
          bot: t.bot, event: ev, selection: sel.name,
          side: t.side, odds: t.odds, stake: botStake(),
        });
      }
    }
  }
  return { cancels, creates };
}

async function executeBotRefreshTask(_db, liveStore, changeBalance, task) {
  const dbg = process.env.SAHARA_DEBUG_BOT_REFRESH === '1';
  const t0 = dbg ? Date.now() : 0;
  try {
    if (task.kind === 'cancel') {
      // No freshUser re-read: cancelOffer only needs user.id (ownership
      // check + in-transaction re-read); the planned bot row carries it.
      // Saves one ~330ms Firestore read per cancel. (Creates keep the
      // freshUser read: createOffer's validateOfferInput checks
      // user.balance, which must not come from a possibly stale plan row.)
      await cancelOffer(_db, changeBalance, task.bot, task.offer.id, { skipFinalRead: true });
      if (dbg) console.log(`[exchange] bot task cancel ${task.offer.id} ${Date.now() - t0}ms`);
      return 'cancelled';
    }
    await createOffer(_db, liveStore, changeBalance, await freshUser(task.bot.id), {
      eventId: task.event.id, selection: task.selection, side: task.side,
      odds: task.odds, stake: task.stake,
    });
    if (dbg) console.log(`[exchange] bot task create ${task.event.id} ${task.selection} ${task.side}@${task.odds} ${Date.now() - t0}ms`);
    return 'posted';
  } catch { return null; }
}

async function refreshBotLiquidity(_db, liveStore, changeBalance) {
  const plan = await planBotRefresh(_db, liveStore);
  let cancelled = 0;
  let posted = 0;
  for (const c of plan.cancels) {
    if ((await executeBotRefreshTask(_db, liveStore, changeBalance, { kind: 'cancel', ...c })) === 'cancelled') cancelled += 1;
  }
  for (const c of plan.creates) {
    if ((await executeBotRefreshTask(_db, liveStore, changeBalance, { kind: 'create', ...c })) === 'posted') posted += 1;
  }
  return { refreshed: cancelled, posted };
}

// Batched cancel for the chunked bot refresh: all planned cancels in
// ONE transaction instead of one transaction per offer. Same per-offer
// semantics as cancelOffer (re-read inside the tx, only
// open/partially_matched, refund the FRESH escrow_held, balance +
// ledger + status change atomic), so the end state is identical —
// only the round trips change. Measured 2 Dec 2026 on real Firestore:
// one cancel transaction costs ~1.5s of round trips, so 4 cancels in
// 2 waves cost ~4.8s while the batch costs ~2.5s. Per-user balances
// are CHAINED (same rule as the taker-refund note in createOffer): a
// second update to the same user doc inside one tx must build on the
// first update's balanceAfter, or it clobbers it. Offers that fail
// (missing, wrong owner, wrong status) are skipped individually — one
// bad offer never blocks the rest, matching executeBotRefreshTask's
// per-task null-on-error behaviour. The count is assigned from the
// committed run only: runTx re-runs this function on ABORTED, so
// counting inside it would double-count on retry.
async function cancelBotOffersBatch(cancels) {
  if (!cancels.length) return 0;
  let cancelledIds = [];
  await runTx(async (tx) => {
    // All reads first, in parallel (concurrent reads inside one
    // transaction are allowed); no reads after the first write.
    const offerRows = await Promise.all(
      cancels.map((c) => txGet(tx, 'exchange_offers', c.offer.id).catch(() => null)));
    const ownerIds = [...new Set(cancels.map((c) => c.bot.id))];
    const ownerRows = new Map();
    await Promise.all(ownerIds.map(async (id) => {
      const r = await txGet(tx, 'users', id).catch(() => null);
      if (r) ownerRows.set(id, r);
    }));
    const done = [];
    const runningBalance = new Map(); // userId -> balanceAfter so far
    for (const [i, c] of cancels.entries()) {
      const fresh = offerRows[i];
      if (!fresh) continue;
      if (fresh.user_id !== c.bot.id) continue;
      if (fresh.status !== 'open' && fresh.status !== 'partially_matched') continue;
      const refund = fresh.escrow_held || 0;
      const owner = ownerRows.get(c.bot.id);
      if (refund > 0 && owner) {
        const base = runningBalance.has(c.bot.id)
          ? { ...owner, balance: runningBalance.get(c.bot.id) }
          : owner;
        const after = await txApplyBalanceKnown(tx, base, refund, 'exchange_refund',
          `Exchange offer ${fresh.id} cancelled — unmatched escrow refunded`);
        runningBalance.set(c.bot.id, after);
      }
      txUpdate(tx, 'exchange_offers', fresh.id, {
        escrow_held: 0, status: 'cancelled', updated_at: nowIso(),
      });
      done.push(fresh.id);
    }
    cancelledIds = done;
  });
  return cancelledIds.length;
}

async function refreshBotLiquidityChunked(_db, liveStore, changeBalance) {
  if (botRefreshRunning) return { refreshed: 0, posted: 0, skipped: true };
  const plan = await planBotRefresh(_db, liveStore);
  if (!plan.cancels.length && !plan.creates.length) return { refreshed: 0, posted: 0 };
  botRefreshRunning = true;
  const started = Date.now();
  let cancelled = 0;
  let posted = 0;
  // Drain scheduling (reworked 2 Dec 2026): the drain used to run one
  // task per setImmediate tick, fully sequential. On real Firestore
  // (asia-south1, ~320ms per RPC from this VM) each cancel costs
  // ~1.65s and each create ~2.3s, so 4+4 sequential tasks took 23.5s —
  // past the 15s window — even though the tasks are independent.
  // Measured 2 Dec 2026 on real Firestore:
  //   - 4 cancels in parallel: 3.8s (vs 6.6s sequential), all OK;
  //   - 2 creates, different bots, non-crossing: 2.4s total (parallel);
  //   - 2 creates, same bot: 4.4s (Firestore tx retries serialise
  //     them — same user doc); cross-matching pair: 5.1s (same, via
  //     the matched offer + refund).
  // So tasks now run concurrently, but never two at once that touch the
  // same user doc (same bot) or could match each other (same
  // event+market+selection) — those cases cost a full transaction
  // retry each and gain nothing (see taskKeys for the measurements).
  // Cancels still fully drain before any create starts: a new offer
  // must never match a stale offer that is about to be cancelled. Each
  // task stays fully transactional (cancelOffer/createOffer unchanged)
  // — scheduling only, no money-safety change. The event loop still
  // never blocks: every task awaits Firestore, and dispatch yields
  // via setImmediate.
  const taskKeys = (task) => {
    // Two keys: the bot AND the event+market+selection. Same-selection
    // tasks must never run together — the second would match the
    // first's fresh offer inside its transaction and retry (measured:
    // cross-matching pair 5.1s vs 2.4s non-crossing). Same-bot tasks
    // must not run together either: in the live test (unlike the
    // clean probe) same-bot concurrent transactions retry-cascade —
    // selection-only keys were tried 2 Dec 2026 and the drain took
    // 16.6s and FAILED, vs 15.1-15.5s with both keys (a 6.7s single
    // create task from repeated aborts). The retry cost beats any
    // parallelism gain on one user doc.
    if (task.kind === 'cancel') {
      return [
        `bot:${task.bot.id}`,
        `sel:${task.offer.event_id}|${task.offer.market || 'Match Winner'}|${task.offer.selection}`,
      ];
    }
    return [
      `bot:${task.bot.id}`,
      `sel:${task.event.id}|Match Winner|${task.selection}`,
    ];
  };
  const runPhase = (phaseTasks) => new Promise((resolve) => {
    const queue = [...phaseTasks];
    const held = new Set();
    let inFlight = 0;
    const dispatch = () => {
      for (let i = 0; i < queue.length && inFlight < BOT_REFRESH_MAX_CONCURRENT;) {
        const task = queue[i];
        const keys = taskKeys(task);
        if (keys.some((k) => held.has(k))) { i += 1; continue; }
        queue.splice(i, 1);
        for (const k of keys) held.add(k);
        inFlight += 1;
        executeBotRefreshTask(_db, liveStore, changeBalance, task).then((outcome) => {
          if (outcome === 'cancelled') cancelled += 1;
          else if (outcome === 'posted') posted += 1;
        }).catch(() => {}).finally(() => {
          for (const k of keys) held.delete(k);
          inFlight -= 1;
          if (queue.length === 0 && inFlight === 0) resolve();
          else setImmediate(dispatch);
        });
      }
      if (queue.length === 0 && inFlight === 0) resolve();
    };
    setImmediate(dispatch);
  });
  (async () => {
    try {
      // Cancels go as one batch transaction (cancelBotOffersBatch);
      // on any batch failure fall back to the phased per-offer
      // cancels — a transaction is atomic, so a failed batch leaves
      // nothing half-cancelled and the fallback is safe to re-run.
      try {
        cancelled = await cancelBotOffersBatch(plan.cancels);
      } catch (err) {
        console.log(`[exchange] bot refresh (chunked) batch cancel failed, falling back to per-offer cancels: ${err && err.message}`);
        await runPhase(plan.cancels.map((c) => ({ kind: 'cancel', ...c })));
      }
      await runPhase(plan.creates.map((c) => ({ kind: 'create', ...c })));
    } finally {
      botRefreshRunning = false;
      console.log(`[exchange] bot refresh (chunked) done: ${cancelled} cancelled, ${posted} posted in ${Date.now() - started}ms`);
    }
  })();
  return { refreshed: plan.cancels.length, posted: plan.creates.length, chunked: true };
}

module.exports = {
  HttpError, liabilityFor, escrowFor, offerRow, matchWinnerMarket,
  validateOfferInput, createOffer, cancelOffer, listMyOffers, bookForEvent,
  runMatching, // exported for the CBVS TOCTOU tests (Slice 1)
  settleExchange, settleExchangeVoid, reverseExchangeSettlement, refreshBotLiquidity, refreshBotLiquidityChunked,
  cancelBotOffersBatch,
  // Scraped-rate helpers (shared with the HTTP route layer) — owned by
  // server/verifyService.js (CBVS Slice 1), re-exported here so
  // existing callers keep working unchanged.
  SCRAPED_FRESH_MAX_AGE_SEC, scrapedPriceTolerance,
  normaliseTeamName, matchKeyFor, findScrapedRowForEvent,
  scrapedSnapshotForEvent, isFreshSnapshot,
  scrapedMatchOddsPrice, scrapedFancyRow, restingPriceIsFresh,
  parseFancyResult, settleFancyRow, settleFancyFromSnapshot, positionsForUser,
  planMatches, planBotRefresh,
  // Instant bet placement (house counterparty).
  getHouseUser, houseOppositePrice,
};
