'use strict';
// ===========================================================================
// BETTING EXCHANGE (back / lay) — Sahara.
//
// A Betfair-style exchange for the Match Winner market of REAL matches
// only (the Crex-fed events, ids "cbz-*"), plus FANCY markets (B-5):
// a fancy offer names a scraped fancy row (`market: 'Fancy'`,
// `selection: <row name>`, `side: 'no' | 'yes'`) at the scraped No/Yes
// price. Fancy prices are RUNS LINES, not decimal odds, so fancy pairs
// settle 1:1 (liability = stake) from the row's `result` — see
// settleFancyFromSnapshot below.
//
// *** VIRTUAL PLAY CREDITS ONLY. NO REAL MONEY. ***
// Credits are locked in escrow, matched between users, and paid out of
// the matched pots. Nothing here can create, move or withdraw real value.
//
// How an exchange differs from the bookmaker flow: there is no "house"
// price you bet against. A BACKER offers to bet ON a selection at odds
// they choose; a LAYER offers to bet AGAINST it (the layer is the one
// who pays out if the selection wins). The engine matches opposite
// offers; matched bets are between the two users, not with the site.
//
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
// CBVS (Slice 1): the Central Bet Verification Service owns HttpError
// and every scraped-rate read helper — this module re-exports them
// below so existing callers (index.js, liveStore.js, tests) keep
// working unchanged. verifyService has no local requires, so there is
// no import cycle.
const verifyService = require('./verifyService');
// Exchange Engine Modules 11–13 (ledger / commission / settlement
// hardening): settlement functions below charge commission, record
// settlements for idempotency/correction, and resolve fancy outcomes
// through the per-market contracts. createOffer / runMatching /
// positionsForUser are NOT touched here (worker A owns them).
const commission = require('./commission');
const settlementRecords = require('./settlementRecords');
const fancyContracts = require('./fancyContracts');

const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

const HttpError = verifyService.HttpError;
const {
  SCRAPED_FRESH_MAX_AGE_SEC, scrapedPriceTolerance,
  normaliseTeamName, matchKeyFor, teamsEqual,
  findScrapedRowForEvent, scrapedSnapshotForEvent, isFreshSnapshot,
  scrapedMatchOddsPrice, scrapedFancyRow, matchWinnerMarket,
  restingPriceIsFresh,
} = verifyService;

// ------------------------------------------------------- scraped-rate reads
// MOVED to server/verifyService.js (CBVS Slice 1): HttpError, the
// scraped-rate read helpers (normaliseTeamName, matchKeyFor,
// scrapedSnapshotForEvent, scrapedMatchOddsPrice, scrapedFancyRow,
// matchWinnerMarket, restingPriceIsFresh) and the fail-closed rule
// itself live there now, so the route layer, the matching layer and
// the live store all read snapshots through exactly one
// implementation. This module destructures them from verifyService at
// the top and re-exports them below for existing callers.
//
// RETIRED ACCEPTANCE RULE (owner 1 Dec 2026, 05:45 — loss protection):
// bet acceptance used to tolerate one odds tick
// (|requested - scraped| <= max(0.02, 1% of scraped)) because the
// scraper refreshes every ~1s and a tick could move between the user
// tapping a price and the POST landing. That tolerance is GONE: a taker
// offering one tick better than the live rate extracts that tick from
// the counterparty. Acceptance is now EXACT (see verifyService.
// verifyOffer and restingPriceIsFresh) — a moved price is refused
// (409) and the user re-taps the new price. scrapedPriceTolerance is
// kept exported for the unit tests that pin its arithmetic; nothing in
// the bet path uses it any more.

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
  // Betfair API-NG order-field names for the same two quantities
  // (Order.sizeMatched / Order.sizeRemaining) — Meer asked for a
  // Betfair-faithful surface, so both spellings are exposed.
  sizeMatched: r.matched_stake, sizeRemaining: r.stake - r.matched_stake,
  escrowLocked: r.escrow_locked, escrowHeld: r.escrow_held,
  status: r.status, createdAt: r.created_at,
  // CBVS verification receipt (Slice 1): the snapshot that authorised
  // this offer, so any bet traces to the live rate it was verified
  // against. Null for offers placed before CBVS.
  verifiedSnapshotAt: r.verified_snapshot_at || null,
  verifiedAt: r.verified_at || null,
  ...(r.home !== undefined ? { eventHome: r.home, eventAway: r.away, eventStatus: r.event_status } : {}),
  currency: 'DEMO', virtual: true,
});

const freshUser = (db, userId) => db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

// (matchWinnerMarket moved to server/verifyService.js — imported at
// the top; see the scraped-rate reads note above.)

// Admin settings read through the shared cache (server/settings.js) —
// one bulk SELECT per 5s instead of a Turso round-trip per offer.
// Same defaults as before when a key is missing/non-numeric.
const { getSetting: cachedGetSetting } = require('./settings');
function adminSetting(db, key, def) {
  try {
    const v = cachedGetSetting(db, key);
    return (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string' ? v : def;
  } catch { return def; }
}

// Stake/maintenance enforcement shared by createOffer (users and the
// liquidity bots — bots are caught by refreshBotLiquidity, so a
// maintenance window simply leaves the book as it is).
function enforceStakeLimits(db, user, stake) {
  if (adminSetting(db, 'maintenance_mode', 0) === 1) {
    throw new HttpError(503, 'Site is in maintenance mode');
  }
  const min = adminSetting(db, 'min_stake', 10);
  const max = adminSetting(db, 'max_stake', 100000);
  if (stake < min) throw new HttpError(400, `stake must be at least ${min} credits`);
  if (stake > max) throw new HttpError(400, `stake must be at most ${max} credits`);
  if (user && user.max_stake != null && stake > user.max_stake) {
    throw new HttpError(400, `stake exceeds your per-account limit of ${user.max_stake} credits`);
  }
}

// ------------------------------------------------------------ matching
// Match a freshly placed (or freshly updated) offer against the resting
// book. Mutates DB rows for both sides and returns the pairs created.
//
// Fail-closed re-validation (B-3): before a resting offer is allowed to
// fill, its price is re-checked against the FRESH scraped snapshot —
// Match Winner resting offers against the scraped back/lay price for
// their side, fancy resting offers against the scraped No/Yes price.
// A resting offer whose price no longer matches EXACTLY (market moved,
// selection suspended/ball-running, row settled, snapshot stale or
// gone) is SKIPPED, never filled at the old price. The implementation
// lives in server/verifyService.js as restingPriceIsFresh (imported at
// the top); the taker's own price is re-validated at the top of
// runMatching below (CBVS Slice 1 — TOCTOU close).

function runMatching(db, liveStore, changeBalance, taker, opts = {}) {
  const pairs = [];
  const takerUser = freshUser(db, taker.user_id);
  const takerIsBot = !!(takerUser && takerUser.is_bot);
  const takerMarket = taker.market || 'Match Winner';
  // The event comes from the in-memory live store (live data never
  // waits on Turso); a missing event means the match is not listed.
  const ev = liveStore.getEvent(taker.event_id);
  // CBVS (Slice 1) — TOCTOU close: the taker was verified at placement,
  // but the snapshot can move between that check and this match. The
  // taker is re-verified HERE, immediately before any pair is created,
  // against the CURRENT snapshot. A moved/stale/suspended price throws
  // the same 409 the route would have returned; createOffer catches it,
  // refunds the escrow and cancels the offer (no pairs exist yet at
  // this point, so the refund is exact). The resting side is still
  // re-validated per candidate below (restingPriceIsFresh).
  verifyService.verifyOffer(db, liveStore, ev, takerMarket, taker.selection, taker.side, taker.odds);
  // Fancy matching is price-level matching (see header): opposite side
  // within one tick, oldest first. Match Winner keeps the directional
  // price clauses (back wants the highest lay, lay the lowest back).
  const isFancy = takerMarket === 'Fancy';
  const priceClause = isFancy ? '1 = 1'
    : taker.side === 'back' ? 'o.odds >= ?' : 'o.odds <= ?';
  const order = isFancy ? 'o.created_at ASC'
    : taker.side === 'back' ? 'o.odds DESC' : 'o.odds ASC';
  const oppositeSide = isFancy
    ? (taker.side === 'yes' ? 'no' : 'yes')
    : (taker.side === 'back' ? 'lay' : 'back');
  // INSTANT FILL (opts.onlyOfferId — house leg only): the house taker
  // must match ONLY the user's offer, never any other resting offer.
  // Without this, price-then-oldest ordering lets the house fill an
  // older same-price resting offer first (a bot is already skipped by
  // the bot rule below, but a regular user's resting offer is not) and
  // the user's bet then FAILS with a remainder instead of placing.
  // Every gate below still applies to that one candidate: the lock
  // check, restingPriceIsFresh, the fancy tick check and the bot rule.
  const onlyOfferId = opts.onlyOfferId || null;
  const onlyClause = onlyOfferId ? ' AND o.id = ?' : '';
  const queryParams = [taker.event_id, takerMarket, taker.selection, oppositeSide,
    taker.user_id, ...(isFancy ? [] : [taker.odds])];
  if (onlyOfferId) queryParams.push(onlyOfferId);
  const candidates = db.prepare(`
    SELECT o.*, u.is_bot AS owner_is_bot FROM exchange_offers o
    JOIN users u ON u.id = o.user_id
    WHERE o.event_id = ? AND o.market = ? AND o.selection = ? AND o.side = ?
      AND o.status IN ('open', 'partially_matched')
      AND o.user_id != ? AND ${priceClause}${onlyClause}
    ORDER BY ${order}, o.created_at ASC, o.rowid ASC
  `).all(...queryParams);

  for (const rest of candidates) {
    if (remainingOf(taker) <= 0) break;
    if (takerIsBot && rest.owner_is_bot) continue; // bots never fill each other (see header)
    // Fancy: the resting price must be within one tick of the taker's.
    // The two sides of a fancy row are QUOTED one apart by design
    // (No 156 / Yes 157 is the spread, not a stale price) — requiring
    // exact equality here would mean fancy pairs can never form. This
    // is NOT a loss hole: both sides were already validated EXACTLY
    // against the live scraped rate for their own side (route layer),
    // and the resting side is re-validated exactly below; the pair
    // settles at the resting price (the line both sides agreed).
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
    const restRemaining = remainingOf(rest);
    if (restRemaining <= 0) continue;
    const m = Math.min(remainingOf(taker), restRemaining);
    const matchOdds = rest.odds; // resting price — taker gets the improvement
    // In a pair the backer is the 'back'/'yes' side, the layer the
    // 'lay'/'no' side — so a fancy 'yes' is the backer, 'no' the layer.
    const takerIsBacker = taker.side === 'back' || taker.side === 'yes';
    const backerOffer = takerIsBacker ? taker : rest;
    const layerOffer = takerIsBacker ? rest : taker;
    // Fancy pairs settle 1:1 (the price is a runs line, not an odd);
    // Match Winner pairs use the standard liability.
    const pairLiability = isFancy ? m : liabilityFor(m, matchOdds);

    // Layer escrow: reserve is consumed at the LAYER's own requested
    // odds; if the match price is lower, the over-reserved difference is
    // refunded to the layer immediately (price improvement). Fancy
    // layers reserve exactly m, so the improvement is always zero.
    const layerReserve = isFancy ? m : liabilityFor(m, layerOffer.odds);
    const improvement = layerReserve - pairLiability;
    layerOffer.escrow_held -= layerReserve;
    layerOffer.matched_stake += m;
    if (improvement > 0) {
      const layer = freshUser(db, layerOffer.user_id);
      if (layer) {
        changeBalance(layer, improvement, 'exchange_refund',
          `Exchange price improvement on offer ${layerOffer.id} (matched @ ${matchOdds} below requested ${layerOffer.odds})`);
      }
    }
    // Backer escrow: stake is consumed 1:1 whatever the match odds.
    backerOffer.escrow_held -= m;
    backerOffer.matched_stake += m;

    const pair = {
      id: id('pair'), event_id: taker.event_id, market: takerMarket,
      selection: taker.selection,
      backer_offer_id: backerOffer.id, layer_offer_id: layerOffer.id,
      backer_id: backerOffer.user_id, layer_id: layerOffer.user_id,
      odds: matchOdds, stake: m, liability: pairLiability,
      status: 'open', created_at: nowIso(), settled_at: null,
    };
    db.prepare(`INSERT INTO exchange_pairs
        (id, event_id, market, selection, backer_offer_id, layer_offer_id, backer_id, layer_id, odds, stake, liability, status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(pair.id, pair.event_id, pair.market, pair.selection, pair.backer_offer_id, pair.layer_offer_id,
        pair.backer_id, pair.layer_id, pair.odds, pair.stake, pair.liability, pair.status, pair.created_at);
    pairs.push(pair);

    for (const o of [taker, rest]) {
      db.prepare('UPDATE exchange_offers SET matched_stake = ?, escrow_held = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(o.matched_stake, o.escrow_held, statusFor(o), nowIso(), o.id);
    }
  }
  return pairs;
}

// ------------------------------------------------------------ offers
// All pre-escrow validation for an offer: input shape, stake limits,
// event + market + selection. Exported so the HTTP route
// can run exactly these checks BEFORE the fail-closed scraped-rate
// check (a bad price/stake/selection is still a 400, never a 409), and
// createOffer itself keeps the same checks for its direct callers
// (the liquidity bots — see refreshBotLiquidity below).
//
// `market` is 'Match Winner' (default) or 'Fancy':
//   * Match Winner: side 'back' | 'lay', odds 1.01..1000, the selection
//     must be a Match Winner selection of the event, escrow is the
//     standard back-stake / lay-liability.
//   * Fancy: side 'no' | 'yes', `odds` is the scraped No/Yes RUNS price
//     (1..1000 — fancy lines like 1 exist), the row itself is checked
//     against the fresh scraped snapshot by the CBVS (verifyOffer in
//     server/verifyService.js — route layer + createOffer), escrow is
//     exactly the stake on both sides (1:1 — the price is a line, not
//     an odd). The per-account max_win applies to both markets.
function validateOfferInput(db, liveStore, user, input) {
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
  enforceStakeLimits(db, user, stake);
  // The event comes from the in-memory live store — offer validation
  // must never wait on a Turso round-trip (live path, owner 1 Dec 2026).
  const ev = liveStore.getEvent(eventId || '');
  if (!ev) throw new HttpError(404, 'event not found');
  // REAL matches only — same rule as the bookmaker flow.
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
  // Fancy escrow is 1:1 (stake on both sides); Match Winner escrow is
  // back-stake / lay-liability (see header).
  const escrow = isFancy ? stake : escrowFor(side, stake, odds);
  if (escrow <= 0) throw new HttpError(400, 'escrow for this offer rounds to zero credits');
  if (escrow > user.balance) {
    throw new HttpError(400, isFancy
      ? 'Insufficient balance — top up credits first'
      : side === 'lay'
        ? `Insufficient balance — laying ${stake} @ ${odds} locks ${escrow} credits of liability`
        : 'Insufficient balance — top up credits first');
  }
  // Per-account max win (was enforced on POST /bets before that route
  // was deleted, B-1): back wins stake*(odds-1), a layer wins the
  // backer's stake, a fancy side wins its stake (1:1).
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
function getHouseUser(db) {
  const house = db.prepare('SELECT * FROM users WHERE email = ?').get('house@sahara.local');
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

// CBVS (Slice 1): every offer is verified by the Central Bet
// Verification Service immediately before escrow moves — this covers
// the route callers AND the direct callers (liquidity bots via
// refreshBotLiquidity, which never pass through the HTTP route).
// `opts`:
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
//   - onlyOfferId: passed through to runMatching — the taker may only
//     match the offer with this id. Used by the house leg (below) so
//     the house fills the USER's offer and never an older resting
//     offer at the same price. All matching gates still apply to
//     that one candidate.
// Returns { offer, pairs, verification, instantMatched } where
// `verification` is the CBVS receipt (verifiedAt + snapshot identity)
// stamped on the offer, and `instantMatched` is true when the house
// filled any remainder.
function createOffer(db, liveStore, changeBalance, user, input, opts = {}) {
  const started = process.hrtime.bigint();
  const latencyMs = () => Number(process.hrtime.bigint() - started) / 1e6;
  const { eventId, selection, side, odds, stake, ev, escrow, market } = validateOfferInput(db, liveStore, user, input);
  const auditBase = {
    idempotencyKey: opts.idempotencyKey || null,
    userId: user.id, eventId: ev.id, market, selection, side, odds,
    requestFingerprint: opts.requestFingerprint || null,
  };
  const audit = (result, reasonCode, receipt, responseStatus, responseJson) => {
    if (opts.skipAudit) return;
    verifyService.recordVerification(db, {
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
  // Authoritative verification, immediately before the escrow debit.
  // The route already ran the same check (user-facing 409); this is
  // the TOCTOU guard + the bot path — a snapshot that moved between
  // the route check and here is still refused, with no escrow taken.
  let receipt;
  try {
    receipt = verifyService.verifyOffer(db, liveStore, ev, market, selection, side, odds);
  } catch (err) {
    if (err instanceof HttpError && verifyService.isVerificationCode(err.code)) {
      audit('REJECTED', err.code, null);
    }
    throw err;
  }
  changeBalance(user, -escrow, 'exchange_lock',
    `Exchange ${side} offer locked: ${selection} @ ${odds} on ${ev.home} vs ${ev.away} (stake ${stake})`);
  const offer = {
    id: id('offer'), user_id: user.id, event_id: ev.id, market, selection, side,
    odds, stake, escrow_locked: escrow, escrow_held: escrow, matched_stake: 0,
    status: 'open', created_at: nowIso(), updated_at: nowIso(),
    verified_snapshot_at: receipt.snapshotReceivedAt,
    verified_at: receipt.verifiedAt,
  };
  db.prepare(`INSERT INTO exchange_offers
      (id, user_id, event_id, market, selection, side, odds, stake, escrow_locked, escrow_held, matched_stake, status, created_at, updated_at, verified_snapshot_at, verified_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(offer.id, offer.user_id, offer.event_id, offer.market, offer.selection, offer.side, offer.odds,
      offer.stake, offer.escrow_locked, offer.escrow_held, offer.matched_stake,
      offer.status, offer.created_at, offer.updated_at,
      offer.verified_snapshot_at, offer.verified_at);
  let pairs;
  try {
    pairs = runMatching(db, liveStore, changeBalance, offer, { onlyOfferId: opts.onlyOfferId || null });
  } catch (err) {
    // Taker re-validation failed inside runMatching (snapshot moved
    // after the escrow debit). No pairs exist yet — the check is the
    // first thing runMatching does — so refund the full escrow and
    // cancel the offer, then surface the same 409. The money is never
    // stranded and the failed attempt is audit-logged as REJECTED.
    if (err instanceof HttpError && verifyService.isVerificationCode(err.code)) {
      const created = db.prepare(
        'SELECT COUNT(*) c FROM exchange_pairs WHERE backer_offer_id = ? OR layer_offer_id = ?'
      ).get(offer.id, offer.id).c;
      if (created === 0) {
        const held = db.prepare('SELECT escrow_held FROM exchange_offers WHERE id = ?').get(offer.id);
        if (held && held.escrow_held > 0) {
          changeBalance(freshUser(db, user.id), held.escrow_held, 'exchange_refund',
            `Exchange offer ${offer.id} refused after escrow lock (${err.code}) — unmatched escrow refunded`);
        }
        db.prepare("UPDATE exchange_offers SET escrow_held = 0, status = 'cancelled', updated_at = ? WHERE id = ?")
          .run(nowIso(), offer.id);
        audit('REJECTED', err.code, receipt);
        throw err;
      }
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
  // (resting) odds. Fancy is 1:1 both sides (existing convention);
  // lay/user-back maths reuse escrowFor/liabilityFor.
  let instantMatched = false;
  if (opts.instantFill) {
    const current = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(offer.id);
    const remainder = current.stake - current.matched_stake;
    if (remainder > 0) {
      try {
        const house = getHouseUser(db);
        const { side: houseSide, odds: houseOdds } = houseOppositePrice(
          liveStore, ev, market, selection, side);
        // onlyOfferId: the house taker matches ONLY this user's offer.
        // Without it, price-then-oldest ordering fills an older
        // same-price resting offer first (e.g. another user's back
        // resting at 3.75) and the user's bet fails with a remainder.
        // The lock check, restingPriceIsFresh, fancy tick check and
        // bot rule inside runMatching still apply to this candidate.
        const houseResult = createOffer(db, liveStore, changeBalance, house, {
          eventId: ev.id, selection, side: houseSide, odds: houseOdds,
          stake: remainder, market,
        }, { skipAudit: true, onlyOfferId: offer.id });
        // Only pairs against THIS user's offer count as the fill (the
        // house leg is restricted to this offer, so there cannot be
        // any other pair — this filter is defence-in-depth).
        const userPairs = houseResult.pairs.filter((p) =>
          p.backer_offer_id === offer.id || p.layer_offer_id === offer.id);
        pairs.push(...userPairs);
        const after = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(offer.id);
        if (after.stake - after.matched_stake > 0) {
          // The house leg could not fill the user (its only candidate
          // failed a gate — price moved or market locked between the
          // user's verification and the house leg). The house offer
          // itself must NOT leak as resting liquidity: cancel it so
          // its still-held escrow is refunded in full, then fail
          // closed below like any fill failure.
          const houseOfferRow = db.prepare('SELECT * FROM exchange_offers WHERE id = ?')
            .get(houseResult.offer.id);
          if (houseOfferRow && (houseOfferRow.status === 'open'
            || houseOfferRow.status === 'partially_matched')) {
            cancelOffer(db, changeBalance, house, houseResult.offer.id);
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
        const held = db.prepare('SELECT escrow_held FROM exchange_offers WHERE id = ?').get(offer.id);
        if (held && held.escrow_held > 0) {
          changeBalance(freshUser(db, user.id), held.escrow_held, 'exchange_refund',
            `Exchange offer ${offer.id} instant fill failed (${(err && err.code) || (err && err.message)}) — unmatched escrow refunded`);
        }
        db.prepare("UPDATE exchange_offers SET escrow_held = 0, status = 'cancelled', updated_at = ? WHERE id = ?")
          .run(nowIso(), offer.id);
        audit('REJECTED',
          (err instanceof HttpError && verifyService.isVerificationCode(err.code)) ? err.code : null,
          receipt);
        throw err;
      }
    }
  }
  const fresh = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(offer.id);
  audit('VERIFIED', null, receipt);
  return { offer: offerRow(fresh), pairs, verification: receipt, instantMatched };
}

function cancelOffer(db, changeBalance, user, offerId) {
  const offer = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(offerId || '');
  if (!offer) throw new HttpError(404, 'offer not found');
  if (offer.user_id !== user.id) throw new HttpError(403, 'you can only cancel your own offers');
  if (offer.status !== 'open' && offer.status !== 'partially_matched') {
    throw new HttpError(400, `offer is ${offer.status} and cannot be cancelled`);
  }
  // Only the still-resting remainder is refunded; matched portions stay
  // in their pairs until settlement.
  const refund = offer.escrow_held;
  if (refund > 0) {
    const fresh = freshUser(db, user.id);
    changeBalance(fresh, refund, 'exchange_refund',
      `Exchange offer ${offer.id} cancelled — unmatched escrow refunded`);
  }
  db.prepare("UPDATE exchange_offers SET escrow_held = 0, status = 'cancelled', updated_at = ? WHERE id = ?")
    .run(nowIso(), offer.id);
  return { offer: offerRow(db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(offer.id)), refunded: refund };
}

function listMyOffers(db, userId, liveStore) {
  // Event labels come from the in-memory mirror when one is passed
  // (production); without it the legacy events-table join is used
  // (older tests that seed events directly into the DB).
  if (liveStore) {
    const rows = db.prepare(`
      SELECT * FROM exchange_offers
      WHERE user_id = ? ORDER BY created_at DESC
    `).all(userId);
    return rows.map((o) => {
      const ev = liveStore.getEvent(o.event_id);
      return offerRow({
        ...o,
        home: ev ? ev.home : undefined,
        away: ev ? ev.away : undefined,
        event_status: ev ? ev.status : undefined,
      });
    });
  }
  const rows = db.prepare(`
    SELECT o.*, e.home AS home, e.away AS away, e.status AS event_status
    FROM exchange_offers o LEFT JOIN events e ON e.id = o.event_id
    WHERE o.user_id = ? ORDER BY o.created_at DESC
  `).all(userId);
  return rows.map(offerRow);
}

// ------------------------------------------------------------ book view
// Betfair-style ladder per Match Winner selection:
//   availableToBack = resting LAY offers (what a backer can take now),
//     best (highest) odds first;
//   availableToLay  = resting BACK offers (what a layer can take now),
//     best (lowest) odds first.
// Amounts are unmatched backer stake available at each price level.
function bookForEvent(db, ev) {
  const mw = matchWinnerMarket(ev);
  const resting = db.prepare(`
    SELECT * FROM exchange_offers
    WHERE event_id = ? AND market = 'Match Winner' AND status IN ('open', 'partially_matched')
  `).all(ev.id);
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
  // Matched volume, Betfair API-NG style (MarketBook.totalMatched):
  // the cumulative backer stake matched on this market, all pairs ever
  // matched (open, settled or refunded — volume is history, it does not
  // shrink when a market settles). Also broken down per selection.
  const pairRows = db.prepare(
    'SELECT selection, COALESCE(SUM(stake), 0) AS matched FROM exchange_pairs WHERE event_id = ? GROUP BY selection',
  ).all(ev.id);
  const matchedBySelection = {};
  let totalMatched = 0;
  for (const p of pairRows) {
    matchedBySelection[p.selection] = p.matched;
    totalMatched += p.matched;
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
// Called from settle.js with the SAME winner the bookmaker bets used, so
// exchange and bookmaker positions on a match always agree.
function closeOutOffers(db, changeBalance, ev) {
  const offers = db.prepare(`
    SELECT * FROM exchange_offers
    WHERE event_id = ? AND status IN ('open', 'partially_matched', 'matched')
  `).all(ev.id);
  for (const o of offers) {
    if (o.escrow_held > 0) {
      const owner = freshUser(db, o.user_id);
      if (owner) {
        changeBalance(owner, o.escrow_held, 'exchange_refund',
          `Exchange offer ${o.id} — unmatched escrow refunded at settlement (${ev.home} vs ${ev.away})`);
      }
    }
    db.prepare("UPDATE exchange_offers SET escrow_held = 0, status = 'settled', updated_at = ? WHERE id = ?")
      .run(nowIso(), o.id);
  }
  return offers.length;
}

function settleExchange(db, changeBalance, ev, winner) {
  // Match Winner pairs only — fancy pairs settle from the scraped
  // fancy row's result (settleFancyFromSnapshot), never from the
  // match winner, so they are excluded here.
  // COMMISSION (Module 12): the winner pays the configured % on NET
  // POSITIVE winnings only — gross = pot minus the winner's own
  // escrow (backer: liability; layer: stake). The winner is credited
  // (pot - commission), the house is credited the commission, and
  // gross / commission / net stay separate (commission_charges +
  // ledger). Default rate 0 preserves the old behaviour exactly.
  const pairs = db.prepare("SELECT * FROM exchange_pairs WHERE event_id = ? AND market = 'Match Winner' AND status = 'open'").all(ev.id);
  for (const pair of pairs) {
    const pot = pair.stake + pair.liability;
    const winnerId = pair.selection === winner ? pair.backer_id : pair.layer_id;
    const winnerSide = pair.selection === winner ? 'backer' : 'layer';
    const winnerEscrow = winnerSide === 'backer' ? pair.stake : pair.liability;
    const gross = pot - winnerEscrow;
    const owner = freshUser(db, winnerId);
    if (owner) {
      const charge = commission.chargeCommission(db, changeBalance, {
        settlementId: `pair:${pair.id}`, userId: owner.id,
        eventId: ev.id, market: 'Match Winner', rowName: '', grossProfit: gross,
        refType: 'commission',
      });
      const net = pot - charge.commission;
      if (net > 0) {
        changeBalance(owner, net, 'exchange_win',
          `Exchange pair ${pair.id} won: ${pair.selection} @ ${pair.odds} on ${ev.home} vs ${ev.away} (pot ${pot})`
          + (charge.commission > 0 ? ` — gross ${gross}, commission ${charge.commission} (${charge.rate}%), net ${net}` : ''),
          { market: 'Match Winner', eventId: ev.id });
      }
    }
    db.prepare("UPDATE exchange_pairs SET status = 'settled', winner = ?, settled_at = ? WHERE id = ?")
      .run(winnerSide, nowIso(), pair.id);
  }
  closeOutOffers(db, changeBalance, ev);
  return pairs.length;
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
function reverseExchangeSettlement(db, changeBalance, ev, market, rowName) {
  const pairs = market === 'Fancy'
    ? db.prepare("SELECT * FROM exchange_pairs WHERE event_id = ? AND market = 'Fancy' AND selection = ? AND status = 'settled'").all(ev.id, rowName)
    : db.prepare("SELECT * FROM exchange_pairs WHERE event_id = ? AND market = 'Match Winner' AND status = 'settled'").all(ev.id);
  for (const pair of pairs) {
    const pot = pair.stake + pair.liability;
    const winnerId = pair.winner === 'backer' ? pair.backer_id : pair.layer_id;
    const winner = freshUser(db, winnerId);
    if (!winner) continue;
    const charge = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?')
      .get(`pair:${pair.id}`);
    const received = pot - (charge ? charge.amount : 0);
    if (received > winner.balance) {
      throw new Error(
        `correction blocked: ${winner.email || winner.id} already spent the winnings of pair ${pair.id} `
        + `(needs ${received}, has ${winner.balance}) — deduct them first`);
    }
  }
  for (const pair of pairs) {
    const pot = pair.stake + pair.liability;
    const winnerId = pair.winner === 'backer' ? pair.backer_id : pair.layer_id;
    const winner = freshUser(db, winnerId);
    if (winner) {
      const charge = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?')
        .get(`pair:${pair.id}`);
      const received = pot - (charge ? charge.amount : 0);
      if (received > 0) {
        changeBalance(winner, -received, 'settlement_reversal',
          `Exchange pair ${pair.id} payout reversed — corrected result (${ev.home} vs ${ev.away})`,
          { market, eventId: ev.id });
      }
    }
    db.prepare("UPDATE exchange_pairs SET status = 'open', winner = NULL, settled_at = NULL WHERE id = ?")
      .run(pair.id);
  }
  return pairs.length;
}

function settleExchangeVoid(db, changeBalance, ev) {
  const pairs = db.prepare("SELECT * FROM exchange_pairs WHERE event_id = ? AND status = 'open'").all(ev.id);
  for (const pair of pairs) {
    const backer = freshUser(db, pair.backer_id);
    if (backer) {
      changeBalance(backer, pair.stake, 'exchange_refund',
        `Exchange pair ${pair.id} refunded — match void (${ev.home} vs ${ev.away})`);
    }
    const layer = freshUser(db, pair.layer_id);
    if (layer) {
      changeBalance(layer, pair.liability, 'exchange_refund',
        `Exchange pair ${pair.id} liability refunded — match void (${ev.home} vs ${ev.away})`);
    }
    db.prepare("UPDATE exchange_pairs SET status = 'refunded', winner = 'void', settled_at = ? WHERE id = ?")
      .run(nowIso(), pair.id);
  }
  closeOutOffers(db, changeBalance, ev);
  return pairs.length;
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
  return null; // unparseable — leave the bets open
}

// Settle one settled fancy row on one event: every open fancy pair on
// that row pays its 2*stake pot to the winning side ('yes' = the
// backer, 'no' = the layer), then unmatched fancy offers on the row
// are refunded and closed (the market is over).
//   * CONTRACT (Module 5): the winner is resolved through
//     server/fancyContracts.js — YES/NOT are opposite outcomes per
//     the row's ACTUAL market contract (Runs / Overs / Wickets / Team
//     Performance / Player Runs / Over/Under), never assumed
//     identical. Payout stays 1:1 (pot = 2 * stake) — NEVER
//     stake*(line-1).
//   * IDEMPOTENCY + CORRECTION (Module 13): the row's settlement is
//     recorded; the same result twice is a no-op, a different result
//     reverses the old settlement (reversal ledger entries, escrow
//     refunded, commission reversed) and re-settles.
//   * COMMISSION (Module 12): the winner pays the configured % on the
//     net positive winnings (gross = stake on a 1:1 pair); the winner
//     is credited (pot - commission).
// Idempotent: a second sweep over the same snapshot finds no open
// pairs/offers AND the record proves the duplicate.
function settleFancyRow(db, changeBalance, ev, rowName, outcome) {
  const resultKey = outcome.type === 'numeric' ? `numeric:${outcome.value}` : outcome.type;
  const openPairs = () => db.prepare(`
    SELECT * FROM exchange_pairs
    WHERE event_id = ? AND market = 'Fancy' AND selection = ? AND status = 'open'
  `).all(ev.id, rowName);
  const decision = settlementRecords.settlementDecision(db,
    { eventId: ev.id, market: 'Fancy', rowName, result: resultKey });
  if (decision.action === 'duplicate' && openPairs().length === 0) return 0;
  // 'duplicate' WITH open pairs: the pairs were placed AFTER the row
  // was already settled once (the snapshot flapped back to null and
  // re-settled) — they are new money and settle under the same
  // outcome. No reversal, no record change; the pairs' own 'open'
  // status is what prevents a double credit.
  if (decision.action === 'correct') {
    reverseExchangeSettlement(db, changeBalance, ev, 'Fancy', rowName);
    commission.reverseCommissionForEvent(db, changeBalance, ev.id, 'Fancy', rowName);
  }
  // Re-read AFTER a reversal: reversed pairs are 'open' again and
  // must be re-settled under the new result.
  const pairs = openPairs();
  let settled = 0;
  for (const pair of pairs) {
    if (outcome.type === 'void') {
      const backer = freshUser(db, pair.backer_id);
      if (backer) {
        changeBalance(backer, pair.stake, 'exchange_refund',
          `Fancy pair ${pair.id} refunded — row "${rowName}" void (${ev.home} vs ${ev.away})`,
          { market: 'Fancy', eventId: ev.id });
      }
      const layer = freshUser(db, pair.layer_id);
      if (layer) {
        changeBalance(layer, pair.liability, 'exchange_refund',
          `Fancy pair ${pair.id} liability refunded — row "${rowName}" void (${ev.home} vs ${ev.away})`,
          { market: 'Fancy', eventId: ev.id });
      }
      db.prepare("UPDATE exchange_pairs SET status = 'refunded', winner = 'void', settled_at = ? WHERE id = ?")
        .run(nowIso(), pair.id);
      settled += 1;
      continue;
    }
    const resolved = fancyContracts.resolveFancyOutcome(rowName, outcome, pair);
    if (resolved.winner === 'void') {
      // The contract voids this outcome (e.g. an Over/Under push, or
      // a rule no side satisfies): refund both sides, never guess.
      const backer = freshUser(db, pair.backer_id);
      if (backer) {
        changeBalance(backer, pair.stake, 'exchange_refund',
          `Fancy pair ${pair.id} refunded — row "${rowName}" void per contract (${resolved.reason})`,
          { market: 'Fancy', eventId: ev.id });
      }
      const layer = freshUser(db, pair.layer_id);
      if (layer) {
        changeBalance(layer, pair.liability, 'exchange_refund',
          `Fancy pair ${pair.id} liability refunded — row "${rowName}" void per contract (${resolved.reason})`,
          { market: 'Fancy', eventId: ev.id });
      }
      db.prepare("UPDATE exchange_pairs SET status = 'refunded', winner = 'void', settled_at = ? WHERE id = ?")
        .run(nowIso(), pair.id);
      settled += 1;
      continue;
    }
    const yesWins = resolved.winner === 'backer';
    const winnerId = yesWins ? pair.backer_id : pair.layer_id;
    const winnerSide = yesWins ? 'backer' : 'layer';
    const pot = pair.stake + pair.liability; // 1:1 fancy pot = 2 * stake
    const gross = pot - pair.stake; // winner's own escrow is the stake on both sides
    const owner = freshUser(db, winnerId);
    if (owner) {
      const charge = commission.chargeCommission(db, changeBalance, {
        settlementId: `pair:${pair.id}`, userId: owner.id,
        eventId: ev.id, market: 'Fancy', rowName, grossProfit: gross,
        refType: 'commission',
      });
      const net = pot - charge.commission;
      if (net > 0) {
        changeBalance(owner, net, 'exchange_win',
          `Fancy pair ${pair.id} won: "${rowName}" ${yesWins ? 'Yes' : 'No'} @ ${pair.odds} on ${ev.home} vs ${ev.away} (pot ${pot})`
          + (charge.commission > 0 ? ` — gross ${gross}, commission ${charge.commission} (${charge.rate}%), net ${net}` : ''),
          { market: 'Fancy', eventId: ev.id });
      }
    }
    db.prepare("UPDATE exchange_pairs SET status = 'settled', winner = ?, settled_at = ? WHERE id = ?")
      .run(winnerSide, nowIso(), pair.id);
    settled += 1;
  }
  // Unmatched offers on a settled row can never fill: refund + close.
  const offers = db.prepare(`
    SELECT * FROM exchange_offers
    WHERE event_id = ? AND market = 'Fancy' AND selection = ? AND status IN ('open', 'partially_matched')
  `).all(ev.id, rowName);
  for (const o of offers) {
    if (o.escrow_held > 0) {
      const owner = freshUser(db, o.user_id);
      if (owner) {
        changeBalance(owner, o.escrow_held, 'exchange_refund',
          `Fancy offer ${o.id} — unmatched escrow refunded, row "${rowName}" settled (${ev.home} vs ${ev.away})`,
          { market: 'Fancy', eventId: ev.id });
      }
    }
    db.prepare("UPDATE exchange_offers SET escrow_held = 0, status = 'settled', updated_at = ? WHERE id = ?")
      .run(nowIso(), o.id);
  }
  if (decision.action === 'correct') {
    // The result changed: the record must follow even if zero pairs
    // re-settled (the reversal already happened above).
    settlementRecords.updateSettlement(db,
      { eventId: ev.id, market: 'Fancy', rowName, result: resultKey, resultType: 'corrected' });
  } else if (decision.action === 'settle' && settled > 0) {
    // Record only when something actually settled — an empty sweep
    // (no open pairs) must not poison a later first settlement of
    // this row.
    settlementRecords.recordSettlement(db,
      { eventId: ev.id, market: 'Fancy', rowName, result: resultKey, resultType: 'settled' });
  }
  // 'duplicate' with open pairs: the record already says this result.
  return settled;
}

// Settle sweep on snapshot ingest (B-5): called from POST
// /api/scraped-rates with the just-received snapshot body. For every
// fancy row the snapshot marks settled (result !== null), find the
// matching open real event(s) by team names and settle that row.
// The snapshot that triggers the sweep is fresh by definition. Never
// throws — a sweep failure must never break snapshot ingest. The sweep
// runs ASYNC after the HTTP response (see server/index.js) so a slow
// Turso write can never delay the live broadcast.
function settleFancyFromSnapshot(db, liveStore, changeBalance, snapshot) {
  const fancy = snapshot && Array.isArray(snapshot.fancy) ? snapshot.fancy : [];
  if (!fancy.length) return { settled: 0, rows: 0 };
  const events = liveStore.allEvents()
    .filter((ev) => ev.id.startsWith('cbz-') && (ev.status === 'upcoming' || ev.status === 'live'));
  // Canonical team comparison (1 Dec 2026): the reference site and
  // Crex spell teams differently ("Renegades W" / "Renegades Women",
  // "Warriors" / "Warriorz", "England Lions" / "England A").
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
        settled += settleFancyRow(db, changeBalance, ev, row.name, { type: 'void' });
        rows += 1;
        continue;
      }
      settled += settleFancyRow(db, changeBalance, ev, row.name, outcome);
      rows += 1;
    }
  }
  return { settled, rows };
}

// ------------------------------------------------------------ positions (P/L)
// Per-selection profit/loss for the LOGGED-IN user only (B-8) — what a
// professional exchange shows under each selection (green = profit,
// red = loss if that selection wins). Computed server-side from:
//   * open bookmaker bets (locked odds): a bet on S pays
//     stake*(odds-1) if S wins and loses the stake if any other
//     selection wins;
//   * open matched exchange pairs AT PAIR ODDS (the resting offer's
//     odds — NOT the user's own offer odds): a backer on S wins the
//     pair liability if S wins and loses the stake otherwise; a layer
//     is the mirror image. For a 3-way market (Test Draw), every other
//     selection's win is "S loses" for the pair;
//   * fancy pairs (1:1): 'yes' is the backer, 'no' the layer, so
//     ifWins.Yes / ifWins.No are the two outcomes of the row.
// Matched portions of offers are already represented by their pairs
// and are NOT double-counted. Unmatched escrow is reported separately
// per group (and as a total) — it is money locked, not a position.
// Settled history is returned separately with exact realised P/L
// (pairs settled before B-8 have winner NULL and report realised null).
function positionsForUser(db, userId, eventIdFilter, liveStore) {
  const round2 = (n) => Math.round(n * 100) / 100;
  const bets = db.prepare(
    "SELECT * FROM bets WHERE user_id = ? AND status = 'open' ORDER BY created_at",
  ).all(userId);
  const pairs = db.prepare(
    "SELECT * FROM exchange_pairs WHERE status = 'open' AND (backer_id = ? OR layer_id = ?) ORDER BY created_at",
  ).all(userId, userId);
  const offers = db.prepare(
    "SELECT * FROM exchange_offers WHERE user_id = ? AND status IN ('open', 'partially_matched')",
  ).all(userId);
  const eventIds = [...new Set([
    ...bets.map((b) => b.event_id),
    ...pairs.map((p) => p.event_id),
    ...offers.map((o) => o.event_id),
  ])];
  const events = {};
  if (eventIds.length) {
    if (liveStore) {
      // Event labels from the in-memory mirror (production — the
      // events table is no longer written by the live path).
      for (const eventId of eventIds) {
        const ev = liveStore.getEvent(eventId);
        if (ev) events[eventId] = ev;
      }
    } else {
      const placeholders = eventIds.map(() => '?').join(',');
      for (const ev of db.prepare(`SELECT * FROM events WHERE id IN (${placeholders})`).all(...eventIds)) {
        events[ev.id] = ev;
      }
    }
  }
  // Group key: event + market (+ fancy row name). Match Winner groups
  // list every selection of the event's market; fancy groups list
  // Yes/No; other bookmaker markets list the selections the user bet on.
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
      // 'yes' is the backer, 'no' the layer; liability = stake (1:1).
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
  // Settled history (most recent first): exact realised P/L per row.
  const settledBets = db.prepare(
    "SELECT * FROM bets WHERE user_id = ? AND status != 'open' ORDER BY settled_at DESC LIMIT 50",
  ).all(userId);
  const settledPairs = db.prepare(
    "SELECT * FROM exchange_pairs WHERE status != 'open' AND (backer_id = ? OR layer_id = ?) ORDER BY settled_at DESC LIMIT 50",
  ).all(userId, userId);
  const settled = [];
  for (const bet of settledBets) {
    if (eventIdFilter && bet.event_id !== eventIdFilter) continue;
    const realised = bet.status === 'won' ? round2(bet.potential_return - bet.stake)
      : bet.status === 'lost' ? -bet.stake : 0;
    settled.push({
      kind: 'bet', eventId: bet.event_id, market: bet.market, selection: bet.selection,
      odds: bet.odds, stake: bet.stake, status: bet.status,
      realised, settledAt: bet.settled_at,
    });
  }
  for (const pair of settledPairs) {
    if (eventIdFilter && pair.event_id !== eventIdFilter) continue;
    const isBacker = pair.backer_id === userId;
    let realised = null;
    // Realised P/L from the actual money movement (see settleExchange:
    // the winner receives the whole pot, stake + liability; the loser
    // keeps nothing). The backer locked `stake`, the layer locked
    // `liability` — so a winning backer gains the liability, a losing
    // backer loses the stake; a winning layer gains the stake, a losing
    // layer loses the liability. (The previous code had the layer's
    // stake/liability swapped — caught while building the admin
    // per-match P/L report, 1 Dec 2026. Fancy pairs are unaffected:
    // liability == stake there, 1:1.)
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
// LIQUIDITY BOTS — disclosed, not hidden. A fresh exchange has no other
// users, so without these two internal accounts the book would be empty
// and there would be nothing to learn from. They are seeded in db.js
// (is_bot = 1, random unrecorded password — they can never log in) and
// are excluded from rankings and user lists. On every real-data poll
// cycle their resting offers are cancelled (unmatched escrow refunded;
// matched pairs are untouched) and re-posted around the CURRENT SCRAPED
// prices (B-3): bot 1 lays AT the scraped lay price, bot 2 backs AT the
// scraped back price. When there is no FRESH scraped snapshot for an
// event (stale, suspended, ball-running or missing), the bots post
// NOTHING on it — the book never shows a model price, and a user offer
// can only ever fill against a scraped-validated price.
const botStake = () => 200 + Math.floor(Math.random() * 1801); // 200..2000

// Chunked bot refresh — SPEED FIX 2 (1 Dec 2026, owner: admin panel still
// stuck on "loading").
//
// ROOT CAUSE (measured live 1 Dec 09:51-09:55 + proven by local repro):
// one refreshBotLiquidity at MOVED prices does ~210 sequential Turso
// round-trips (12 offers churned: 12 cancels + 11 creates, ~17 trips
// each — cancelOffer/createOffer/changeBalance/audit/runMatching). At the
// live per-trip cost that freezes the whole Node event loop for 8-22 s
// (measured: /sports/events 7.9s, 13.1s, 22.3s, 11.7s, 16.2s in one
// cluster; the admin login returned EMPTY once during a freeze). The
// 03926c8 "keep at unchanged price" optimisation only helps when prices
// DON'T move — during live play they move every poll, so it never helped.
// The scraper push path is innocent (memory-only, verified).
//
// FIX: plan synchronously (cheap — a few SELECTs + in-memory price math)
// and execute ONE offer per setImmediate tick, so the loop is never
// blocked more than a single offer's queries at a time and HTTP/WS keep
// flowing. End state is IDENTICAL to the old burst (same offers at the
// same prices, same cancel/create code paths, same verification audit —
// CBVS audit trail untouched). A poll that arrives while a refresh is
// still running is skipped; the running one finishes the work.
//
// The synchronous refreshBotLiquidity keeps its exact old contract (plan
// + execute immediately, return {refreshed, posted}) — the exchange tests
// assert on it synchronously. Production (index.js onPoll) uses the
// chunked variant.
let botRefreshRunning = false;

// Pure planning: which resting bot offers to cancel, which fresh offers
// to post. Reads only (bots + resting offers) + in-memory price math —
// no escrow moves, no writes. Same decisions as the old burst refresh.
function planBotRefresh(db, liveStore) {
  const bots = db.prepare('SELECT * FROM users WHERE is_bot = 1 ORDER BY email').all();
  if (bots.length < 2) return { cancels: [], creates: [] };
  const [layerBot, backerBot] = bots;
  // Fresh scraped price for one Match Winner selection/side, or null
  // when there is no fresh snapshot, no such selection, or the
  // selection is suspended / ball-running (no bot price then, ever).
  // In-memory only — no DB call, so planning never pays a
  // Turso round-trip just to decide a price.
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
  // keptByKey: `${eventId}|${selection}|${side}` -> odds of a kept offer.
  const keptByKey = new Map();
  // 1) Cancel resting bot offers whose price no longer matches the
  // fresh scraped price (or whose event is gone / has no fresh
  // snapshot). An offer at the current price stays — it IS the
  // liquidity the refresh would have re-posted. (The old code joined
  // exchange_offers to the events TABLE for this; events no longer
  // live in the DB, so the open/closed check reads the in-memory
  // mirror instead. An offer whose event has left the mirror is
  // cancelled too — the match is over or unlisted.)
  const cancels = [];
  for (const bot of bots) {
    const resting = db.prepare(`
      SELECT * FROM exchange_offers
      WHERE user_id = ? AND status IN ('open', 'partially_matched')
    `).all(bot.id);
    for (const o of resting) {
      const ev = liveStore.getEvent(o.event_id);
      if (ev && ev.status !== 'upcoming' && ev.status !== 'live') continue;
      // Keep a Match Winner offer that already rests at the fresh price.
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
  // 2) Re-post AT the fresh scraped prices on every open real match.
  // No fresh snapshot (or a suspended / ball-running selection) means
  // no bot offers on that event/selection — never a model price.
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
        // Skip: a bot offer already rests at this exact fresh price
        // (kept in step 1) — re-posting it would be pure churn.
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

// Execute ONE planned task (a cancel or a create). Errors are swallowed
// per task, exactly as the old burst refresh did (already moved on /
// insufficient float / market moved — skip quietly).
function executeBotRefreshTask(db, liveStore, changeBalance, task) {
  try {
    if (task.kind === 'cancel') {
      cancelOffer(db, changeBalance, freshUser(db, task.bot.id), task.offer.id);
      return 'cancelled';
    }
    createOffer(db, liveStore, changeBalance, freshUser(db, task.bot.id), {
      eventId: task.event.id, selection: task.selection, side: task.side,
      odds: task.odds, stake: task.stake,
    });
    return 'posted';
  } catch { return null; }
}

function refreshBotLiquidity(db, liveStore, changeBalance) {
  const plan = planBotRefresh(db, liveStore);
  let cancelled = 0;
  let posted = 0;
  for (const c of plan.cancels) {
    if (executeBotRefreshTask(db, liveStore, changeBalance, { kind: 'cancel', ...c }) === 'cancelled') cancelled += 1;
  }
  for (const c of plan.creates) {
    if (executeBotRefreshTask(db, liveStore, changeBalance, { kind: 'create', ...c }) === 'posted') posted += 1;
  }
  return { refreshed: cancelled, posted };
}

// Chunked production variant: same plan, same tasks, but one task per
// setImmediate tick, so HTTP/WS interleave and the event loop is never
// frozen for more than a single offer's queries. Returns the PLANNED
// counts immediately (the work finishes in the background); completion
// is logged with its wall time for the Railway logs.
function refreshBotLiquidityChunked(db, liveStore, changeBalance) {
  if (botRefreshRunning) return { refreshed: 0, posted: 0, skipped: true };
  const plan = planBotRefresh(db, liveStore);
  if (!plan.cancels.length && !plan.creates.length) return { refreshed: 0, posted: 0 };
  botRefreshRunning = true;
  const started = Date.now();
  const tasks = [
    ...plan.cancels.map((c) => ({ kind: 'cancel', ...c })),
    ...plan.creates.map((c) => ({ kind: 'create', ...c })),
  ];
  let cancelled = 0;
  let posted = 0;
  const step = () => {
    const task = tasks.shift();
    if (!task) {
      botRefreshRunning = false;
      console.log(`[exchange] bot refresh (chunked) done: ${cancelled} cancelled, ${posted} posted in ${Date.now() - started}ms`);
      return;
    }
    const outcome = executeBotRefreshTask(db, liveStore, changeBalance, task);
    if (outcome === 'cancelled') cancelled += 1;
    else if (outcome === 'posted') posted += 1;
    setImmediate(step);
  };
  setImmediate(step);
  return { refreshed: plan.cancels.length, posted: plan.creates.length, chunked: true };
}

module.exports = {
  HttpError, liabilityFor, escrowFor, offerRow, matchWinnerMarket,
  validateOfferInput, createOffer, cancelOffer, listMyOffers, bookForEvent,
  runMatching, // exported for the CBVS TOCTOU tests (Slice 1)
  settleExchange, settleExchangeVoid, reverseExchangeSettlement, refreshBotLiquidity, refreshBotLiquidityChunked,
  // Scraped-rate helpers (shared with the HTTP route layer) — owned by
  // server/verifyService.js (CBVS Slice 1), re-exported here so
  // existing callers keep working unchanged.
  SCRAPED_FRESH_MAX_AGE_SEC, scrapedPriceTolerance,
  normaliseTeamName, matchKeyFor, findScrapedRowForEvent,
  scrapedSnapshotForEvent, isFreshSnapshot,
  scrapedMatchOddsPrice, scrapedFancyRow, restingPriceIsFresh,
  // Fancy settlement + positions (B-5 / B-8).
  parseFancyResult, settleFancyRow, settleFancyFromSnapshot, positionsForUser,
  // Instant bet placement (house counterparty).
  getHouseUser, houseOppositePrice,
};
