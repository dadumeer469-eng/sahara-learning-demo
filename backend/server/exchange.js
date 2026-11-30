'use strict';
// ===========================================================================
// BETTING EXCHANGE (back / lay) — Sahara LEARNING DEMO.
//
// A Betfair-style exchange for the Match Winner market of REAL matches
// only (the Crex-fed events, ids "cbz-*"). Fancy/session markets stay
// bookmaker-style (POST /bets) — the exchange never touches them.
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
//     when the event settles. No commission (demo).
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
//   * Partial fills are normal: matched_stake tracks the filled part and
//     the remainder keeps resting until matched, cancelled or settled.
//   * A user never matches their own offer, and the two liquidity bots
//     never match EACH OTHER (deliberate demo simplification — their
//     standing prices straddle the model odds, so without this rule they
//     would cross and fill each other every refresh and the book would
//     be empty again; users can always match bots and each other).
//
// Rounding: stakes and escrow are integer credits. Liabilities and pots
// use Math.round() at the moment they are computed; the small rounding
// residue stays inside the pot (winner takes the rounded pot).
// ===========================================================================
const crypto = require('node:crypto');

const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

class HttpError extends Error {
  // `code` is an optional machine-readable error code (e.g. the
  // fail-closed scraped-rate codes RATE_MISMATCH / RATE_UNAVAILABLE);
  // the HTTP layer includes it in the JSON response when present.
  constructor(status, message, code) { super(message); this.status = status; if (code) this.code = code; }
}

const liabilityFor = (stake, odds) => Math.round(stake * (odds - 1));
const escrowFor = (side, stake, odds) => (side === 'back' ? stake : liabilityFor(stake, odds));
const remainingOf = (o) => o.stake - o.matched_stake;
const statusFor = (o) => (o.matched_stake >= o.stake ? 'matched'
  : o.matched_stake > 0 ? 'partially_matched' : 'open');

const offerRow = (r) => ({
  id: r.id, eventId: r.event_id, selection: r.selection, side: r.side,
  odds: r.odds, stake: r.stake,
  matchedStake: r.matched_stake, unmatchedStake: r.stake - r.matched_stake,
  // Betfair API-NG order-field names for the same two quantities
  // (Order.sizeMatched / Order.sizeRemaining) — Meer asked for a
  // Betfair-faithful surface, so both spellings are exposed.
  sizeMatched: r.matched_stake, sizeRemaining: r.stake - r.matched_stake,
  escrowLocked: r.escrow_locked, escrowHeld: r.escrow_held,
  status: r.status, createdAt: r.created_at,
  ...(r.home !== undefined ? { eventHome: r.home, eventAway: r.away, eventStatus: r.event_status } : {}),
  currency: 'DEMO', virtual: true,
});

const freshUser = (db, userId) => db.prepare('SELECT * FROM users WHERE id = ?').get(userId);

function matchWinnerMarket(ev) {
  let markets;
  try { markets = JSON.parse(ev.markets); } catch { return null; }
  // Only an exactly-'open' market takes new offers: a 'suspended' (or
  // 'settled') Match Winner blocks offers and bot liquidity.
  return markets.find((m) => m.name === 'Match Winner' && m.status === 'open') || null;
}

// Admin settings read straight from the admin_settings table (same
// defaults as server/db.js seeds). The exchange module has no access to
// the HTTP layer's helpers, so this small reader lives here.
function adminSetting(db, key, def) {
  try {
    const row = db.prepare('SELECT value FROM admin_settings WHERE key = ?').get(key);
    if (!row) return def;
    const n = Number(row.value);
    return Number.isFinite(n) ? n : def;
  } catch { return def; }
}

// Stake/maintenance enforcement shared by createOffer (users and the
// liquidity bots — bots are caught by refreshBotLiquidity, so a
// maintenance window simply leaves the book as it is).
function enforceStakeLimits(db, user, stake) {
  if (adminSetting(db, 'maintenance_mode', 0) === 1) {
    throw new HttpError(503, 'Site is in maintenance mode (demo)');
  }
  const min = adminSetting(db, 'min_stake', 10);
  const max = adminSetting(db, 'max_stake', 100000);
  if (stake < min) throw new HttpError(400, `stake must be at least ${min} virtual credits`);
  if (stake > max) throw new HttpError(400, `stake must be at most ${max} virtual credits`);
  if (user && user.max_stake != null && stake > user.max_stake) {
    throw new HttpError(400, `stake exceeds your per-account limit of ${user.max_stake} virtual credits`);
  }
}

// ------------------------------------------------------------ matching
// Match a freshly placed (or freshly updated) offer against the resting
// book. Mutates DB rows for both sides and returns the pairs created.
function runMatching(db, changeBalance, taker) {
  const pairs = [];
  const takerUser = freshUser(db, taker.user_id);
  const takerIsBot = !!(takerUser && takerUser.is_bot);
  // Opposite side, price-compatible, best price first, then oldest.
  // (A back wants the HIGHEST lay odds; a lay wants the LOWEST back odds.)
  const priceClause = taker.side === 'back' ? 'o.odds >= ?' : 'o.odds <= ?';
  const order = taker.side === 'back' ? 'o.odds DESC' : 'o.odds ASC';
  const candidates = db.prepare(`
    SELECT o.*, u.is_bot AS owner_is_bot FROM exchange_offers o
    JOIN users u ON u.id = o.user_id
    WHERE o.event_id = ? AND o.selection = ? AND o.side != ?
      AND o.status IN ('open', 'partially_matched')
      AND o.user_id != ? AND ${priceClause}
    ORDER BY ${order}, o.created_at ASC, o.rowid ASC
  `).all(taker.event_id, taker.selection, taker.side, taker.user_id, taker.odds);

  for (const rest of candidates) {
    if (remainingOf(taker) <= 0) break;
    if (takerIsBot && rest.owner_is_bot) continue; // bots never fill each other (see header)
    const restRemaining = remainingOf(rest);
    if (restRemaining <= 0) continue;
    const m = Math.min(remainingOf(taker), restRemaining);
    const matchOdds = rest.odds; // resting price — taker gets the improvement
    const backerOffer = taker.side === 'back' ? taker : rest;
    const layerOffer = taker.side === 'lay' ? taker : rest;
    const pairLiability = liabilityFor(m, matchOdds);

    // Layer escrow: reserve is consumed at the LAYER's own requested
    // odds; if the match price is lower, the over-reserved difference is
    // refunded to the layer immediately (price improvement).
    const layerReserve = liabilityFor(m, layerOffer.odds);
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
      id: id('pair'), event_id: taker.event_id, selection: taker.selection,
      backer_offer_id: backerOffer.id, layer_offer_id: layerOffer.id,
      backer_id: backerOffer.user_id, layer_id: layerOffer.user_id,
      odds: matchOdds, stake: m, liability: pairLiability,
      status: 'open', created_at: nowIso(), settled_at: null,
    };
    db.prepare(`INSERT INTO exchange_pairs
        (id, event_id, selection, backer_offer_id, layer_offer_id, backer_id, layer_id, odds, stake, liability, status, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(pair.id, pair.event_id, pair.selection, pair.backer_offer_id, pair.layer_offer_id,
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
// event + Match Winner market + selection. Exported so the HTTP route
// can run exactly these checks BEFORE the fail-closed scraped-rate
// check (a bad price/stake/selection is still a 400, never a 409), and
// createOffer itself keeps the same checks for its direct callers
// (the liquidity bots — see refreshBotLiquidity below).
function validateOfferInput(db, user, input) {
  const { eventId, selection, side } = input || {};
  const odds = Number(input && input.odds);
  const stake = Math.floor(Number(input && input.stake));
  if (side !== 'back' && side !== 'lay') throw new HttpError(400, 'side must be "back" or "lay"');
  if (!Number.isFinite(odds) || odds < 1.01 || odds > 1000) {
    throw new HttpError(400, 'odds must be between 1.01 and 1000');
  }
  if (!stake || stake <= 0) throw new HttpError(400, 'stake must be a positive number of play credits');
  enforceStakeLimits(db, user, stake);
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId || '');
  if (!ev) throw new HttpError(404, 'event not found');
  // REAL matches only — same rule as the bookmaker flow.
  if (!ev.id.startsWith('cbz-')) throw new HttpError(400, 'exchange is open for real matches only (demo)');
  if (ev.status !== 'upcoming' && ev.status !== 'live') {
    throw new HttpError(400, 'event is not open for exchange offers (demo)');
  }
  const mw = matchWinnerMarket(ev);
  if (!mw) throw new HttpError(400, 'Match Winner market is not available for this event');
  if (!mw.selections.some((s) => s.name === selection)) {
    throw new HttpError(400, 'selection is not a Match Winner selection for this event');
  }
  const escrow = escrowFor(side, stake, odds);
  if (escrow <= 0) throw new HttpError(400, 'escrow for this offer rounds to zero credits');
  if (escrow > user.balance) {
    throw new HttpError(400, side === 'lay'
      ? `Insufficient virtual balance — laying ${stake} @ ${odds} locks ${escrow} credits of liability`
      : 'Insufficient virtual balance — top up demo credits first');
  }
  return { eventId, selection, side, odds, stake, ev, escrow };
}

function createOffer(db, changeBalance, user, input) {
  const { eventId, selection, side, odds, stake, ev, escrow } = validateOfferInput(db, user, input);
  changeBalance(user, -escrow, 'exchange_lock',
    `Exchange ${side} offer locked: ${selection} @ ${odds} on ${ev.home} vs ${ev.away} (stake ${stake})`);
  const offer = {
    id: id('offer'), user_id: user.id, event_id: ev.id, selection, side,
    odds, stake, escrow_locked: escrow, escrow_held: escrow, matched_stake: 0,
    status: 'open', created_at: nowIso(), updated_at: nowIso(),
  };
  db.prepare(`INSERT INTO exchange_offers
      (id, user_id, event_id, selection, side, odds, stake, escrow_locked, escrow_held, matched_stake, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(offer.id, offer.user_id, offer.event_id, offer.selection, offer.side, offer.odds,
      offer.stake, offer.escrow_locked, offer.escrow_held, offer.matched_stake,
      offer.status, offer.created_at, offer.updated_at);
  const pairs = runMatching(db, changeBalance, offer);
  const fresh = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(offer.id);
  return { offer: offerRow(fresh), pairs };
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

function listMyOffers(db, userId) {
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
    WHERE event_id = ? AND status IN ('open', 'partially_matched')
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
    note: 'Demo exchange — all amounts are virtual play credits.',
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
  const pairs = db.prepare("SELECT * FROM exchange_pairs WHERE event_id = ? AND status = 'open'").all(ev.id);
  for (const pair of pairs) {
    const pot = pair.stake + pair.liability;
    const winnerId = pair.selection === winner ? pair.backer_id : pair.layer_id;
    const owner = freshUser(db, winnerId);
    if (owner) {
      changeBalance(owner, pot, 'exchange_win',
        `Exchange pair ${pair.id} won: ${pair.selection} @ ${pair.odds} on ${ev.home} vs ${ev.away} (pot ${pot})`);
    }
    db.prepare("UPDATE exchange_pairs SET status = 'settled', settled_at = ? WHERE id = ?")
      .run(nowIso(), pair.id);
  }
  closeOutOffers(db, changeBalance, ev);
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
    db.prepare("UPDATE exchange_pairs SET status = 'refunded', settled_at = ? WHERE id = ?")
      .run(nowIso(), pair.id);
  }
  closeOutOffers(db, changeBalance, ev);
  return pairs.length;
}

// ------------------------------------------------------------ liquidity bots
// DEMO LIQUIDITY — disclosed, not hidden. A fresh exchange has no other
// users, so without these two internal accounts the book would be empty
// and there would be nothing to learn from. They are seeded in db.js
// (is_bot = 1, random unrecorded password — they can never log in) and
// are excluded from rankings and user lists. On every real-data poll
// cycle their resting offers are cancelled (unmatched escrow refunded;
// matched pairs are untouched) and re-posted around the CURRENT model
// odds: bot 1 lays slightly ABOVE model odds, bot 2 backs slightly
// BELOW — so a learner's offer on either side usually finds a fill.
const BOT_SPREAD = 1.03;
const botOdds = (model, dir) => {
  const raw = dir === 'lay' ? model * BOT_SPREAD : model / BOT_SPREAD;
  return Math.min(1000, Math.max(1.02, Math.round(raw * 100) / 100));
};
const botStake = () => 200 + Math.floor(Math.random() * 1801); // 200..2000

function refreshBotLiquidity(db, changeBalance) {
  const bots = db.prepare('SELECT * FROM users WHERE is_bot = 1 ORDER BY email').all();
  if (bots.length < 2) return { refreshed: 0, posted: 0 };
  const [layerBot, backerBot] = bots;
  // 1) Cancel every resting bot offer on still-open events.
  let cancelled = 0;
  for (const bot of bots) {
    const resting = db.prepare(`
      SELECT o.* FROM exchange_offers o JOIN events e ON e.id = o.event_id
      WHERE o.user_id = ? AND o.status IN ('open', 'partially_matched')
        AND e.status IN ('upcoming', 'live')
    `).all(bot.id);
    for (const o of resting) {
      try { cancelOffer(db, changeBalance, freshUser(db, bot.id), o.id); cancelled += 1; } catch { /* already moved on */ }
    }
  }
  // 2) Re-post around the current model odds on every open real match.
  const events = db.prepare(
    "SELECT * FROM events WHERE id LIKE 'cbz-%' AND status IN ('upcoming', 'live') ORDER BY start_time",
  ).all();
  let posted = 0;
  for (const ev of events) {
    const mw = matchWinnerMarket(ev);
    if (!mw) continue;
    for (const sel of mw.selections) {
      const tries = [
        { bot: layerBot, side: 'lay', odds: botOdds(sel.odds, 'lay') },
        { bot: backerBot, side: 'back', odds: botOdds(sel.odds, 'back') },
      ];
      for (const t of tries) {
        try {
          createOffer(db, changeBalance, freshUser(db, t.bot.id), {
            eventId: ev.id, selection: sel.name, side: t.side, odds: t.odds, stake: botStake(),
          });
          posted += 1;
        } catch { /* insufficient float / market moved on — skip quietly */ }
      }
    }
  }
  return { refreshed: cancelled, posted };
}

module.exports = {
  HttpError, liabilityFor, escrowFor, offerRow, matchWinnerMarket,
  validateOfferInput, createOffer, cancelOffer, listMyOffers, bookForEvent,
  settleExchange, settleExchangeVoid, refreshBotLiquidity,
};
