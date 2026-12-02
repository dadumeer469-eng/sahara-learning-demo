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
// ===========================================================================
const crypto = require('node:crypto');
const verifyService = require('./verifyService');
const {
  getUserById, getDoc, queryRows, runTx, txGet, txGetQuery,
  txCreate, txUpdate, txApplyBalance, txApplyBalanceKnown, newId, nowIso,
  createdDateFor,
} = require('./firestore');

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
  return rows.filter((o) => o.user_id !== taker.user_id);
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

// CBVS: every offer is verified immediately before escrow moves —
// route callers AND direct callers (liquidity bots). `opts`:
//   - skipAudit: the HTTP route already logs this attempt once (it
//     owns the audit row + the idempotency claim); direct callers
//     leave it false so createOffer logs the attempt itself.
//   - idempotencyKey / requestFingerprint: carried onto the audit row.
// Returns { offer, pairs, verification }.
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
      result, reasonCode, latencyMs: latencyMs(), responseStatus, responseJson,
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
  await audit('VERIFIED', null, out.verification);
  return { offer: offerRow(out.offer), pairs: out.pairs, verification: out.verification, balance: out.balance };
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
  const pairs = await queryRows('exchange_pairs', {
    filters: [
      ['eventId', '==', ev.id],
      ['market', '==', 'Match Winner'],
      ['status', '==', 'open'],
    ],
  });
  let settled = 0;
  for (const pair of pairs) {
    const done = await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_pairs', pair.id);
      if (!fresh || fresh.status !== 'open') return 0;
      const pot = fresh.stake + fresh.liability;
      const winnerId = fresh.selection === winner ? fresh.backer_id : fresh.layer_id;
      const winnerSide = fresh.selection === winner ? 'backer' : 'layer';
      const owner = await txGet(tx, 'users', winnerId);
      if (owner) {
        await txApplyBalanceKnown(tx, owner, pot, 'exchange_win',
          `Exchange pair ${fresh.id} won: ${fresh.selection} @ ${fresh.odds} on ${ev.home} vs ${ev.away} (pot ${pot})`);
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
  let settled = 0;
  const pairs = await queryRows('exchange_pairs', {
    filters: [
      ['eventId', '==', ev.id],
      ['market', '==', 'Fancy'],
      ['selection', '==', rowName],
      ['status', '==', 'open'],
    ],
  });
  for (const pair of pairs) {
    const done = await runTx(async (tx) => {
      const fresh = await txGet(tx, 'exchange_pairs', pair.id);
      if (!fresh || fresh.status !== 'open') return 0;
      if (outcome.type === 'void') {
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
      const yesWins = outcome.type === 'yes'
        || (outcome.type === 'numeric' && outcome.value >= fresh.odds);
      const winnerId = yesWins ? fresh.backer_id : fresh.layer_id;
      const winnerSide = yesWins ? 'backer' : 'layer';
      const pot = fresh.stake + fresh.liability;
      const owner = await txGet(tx, 'users', winnerId);
      if (owner) {
        await txApplyBalanceKnown(tx, owner, pot, 'exchange_win',
          `Fancy pair ${fresh.id} won: "${rowName}" ${yesWins ? 'Yes' : 'No'} @ ${fresh.odds} on ${ev.home} vs ${ev.away} (pot ${pot})`);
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
        console.warn(`[exchange] fancy row "${row.name}" on ${ev.id} settled with unparseable result `
          + `"${row.result}" — open fancy bets left unsettled.`);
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
    .map((g) => ({
      eventId: g.eventId, eventHome: g.eventHome, eventAway: g.eventAway,
      eventStatus: g.eventStatus, market: g.market,
      ...(g.market === 'Fancy' ? { selection: g.selection } : {}),
      selections: g.names.map((name) => ({ name, ifWins: round2(g.ifWins[name] || 0) })),
      unmatchedEscrow: g.unmatchedEscrow,
      openBets: g.openBets, openPairs: g.openPairs, openOffers: g.openOffers,
    }))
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
  runMatching,
  settleExchange, settleExchangeVoid, refreshBotLiquidity, refreshBotLiquidityChunked,
  cancelBotOffersBatch,
  SCRAPED_FRESH_MAX_AGE_SEC, scrapedPriceTolerance,
  normaliseTeamName, matchKeyFor, findScrapedRowForEvent,
  scrapedSnapshotForEvent, isFreshSnapshot,
  scrapedMatchOddsPrice, scrapedFancyRow, restingPriceIsFresh,
  parseFancyResult, settleFancyRow, settleFancyFromSnapshot, positionsForUser,
  planMatches, planBotRefresh,
};
