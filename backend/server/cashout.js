'use strict';
// ===========================================================================
// CASH OUT — server/cashout.js (exchange-A), Firestore port (merge, 2 Dec 2026).
//
// A cash-out closes (part of) an open matched pair leg by placing the
// OPPOSITE-side offer through the NORMAL createOffer path with
// instantFill:true — the same CBVS verification, market lock, escrow
// and matching rules as any other offer. No money is invented and no
// original stake is auto-refunded: the original leg stays open until
// the event settles (or is voided) and the offsetting pair settles
// against it, which is what locks the P/L in.
//
// *** VIRTUAL PLAY CREDITS ONLY — DEMO MONEY, ADMIN-ISSUED ONLY ***
// (owner 2 Dec 2026, 07:50 PKT): demo money is issued ONLY by the
// master admin. There is NO deposit endpoint, NO payment gateway, NO
// self-top-up and agents cannot issue money either. Cash-out uses
// ONLY the user's already admin-issued balance: the opposite offer's
// escrow comes out of that balance (validateOfferInput refuses it
// with 400 when the balance is short) and the locked amount is paid
// out of the two pairs at settlement — never credited up front, never
// from a new issuance. This module creates no deposit/top-up path.
//
// What "cash out" means here, exactly:
//   * the quote re-reads the CURRENT scraped price for the opposite
//     side (CBVS-style freshness: stale snapshot / locked market /
//     suspended / ball-running -> 409, never a quote from cached
//     odds) and sizes the opposite trade so the cashed-out portion
//     ends (near-)equal on every outcome (see hedging.js);
//   * `estimatedAmount` is the P/L locked in on the cashed-out
//     portion IF the event settles normally. It is NOT a guaranteed
//     profit: a voided event refunds both sides instead, and integer
//     stakes leave up to a 2-credit spread between outcomes — the
//     exact per-outcome values are in `resultingExposure`;
//   * execution is atomic in the only sense this codebase has: the
//     sync facade serialises requests, createOffer refunds the full
//     escrow and cancels the offer on any failure, and a failed
//     cash-out leaves no partial state (no opposite offer rests, no
//     escrow stranded). A concurrent duplicate with the same
//     Idempotency-Key replays the single stored response; a second
//     full cash-out of the same leg (different key) is refused —
//     the leg's remaining cashable amount is re-read from the
//     cash-out audit rows before any escrow moves.
//   * the cash-out is recorded in the existing audit trail: one
//     verification_log row (the idempotency claim, updated to
//     VERIFIED with the full response JSON — this is also how the
//     already-cashed-out amount of a leg is derived, so no new
//     collection is needed) plus a zero-amount `exchange_cashout`
//     memo row in the transactions ledger (no money moves on that
//     row — the escrow movement is the opposite offer's own
//     `exchange_lock` rows, written by createOffer).
//
// Firestore notes: all functions are async and take `_db` first
// (ignored — Firestore access goes through server/firestore.js).
// cashedOutAmount scans the user's verification_log rows (bounded to
// the newest 1000) — the cash-out audit rows are the record, exactly
// as in the Turso version.
// ===========================================================================
const crypto = require('node:crypto');
const verifyService = require('./verifyService');
const exchange = require('./exchange');
const hedging = require('./hedging');
const { getDoc, getUserById, queryRows, addDoc } = require('./firestore');

const HttpError = verifyService.HttpError;
const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

const CASHOUT_NOTE = 'Cash out locks the P/L on the cashed-out portion only if the event settles normally — '
  + 'a voided event refunds both sides instead, so this is not a guaranteed profit. '
  + 'Integer stakes can leave up to a 2-credit spread between outcomes; see resultingExposure.';

// ------------------------------------------------------------ leg lookup
// The user's open pair leg, in positions-leg shape, or null. A pair
// counts only while it is open and the user is one of its sides.
async function openLegForUser(_db, userId, pairId) {
  if (typeof pairId !== 'string' || !pairId) return null;
  const pair = await getDoc('exchange_pairs', pairId);
  if (!pair || pair.status !== 'open') return null;
  const isBacker = pair.backer_id === userId;
  const isLayer = pair.layer_id === userId;
  if (!isBacker && !isLayer) return null;
  const market = pair.market || 'Match Winner';
  const isFancy = market === 'Fancy';
  return {
    pairId: pair.id, eventId: pair.event_id, market,
    selection: pair.selection,
    side: isFancy ? (isBacker ? 'yes' : 'no') : (isBacker ? 'back' : 'lay'),
    stake: pair.stake, entryOdds: pair.odds, liability: pair.liability,
    matchedAt: pair.created_at, isBacker,
  };
}

// Resolve a leg by (event, market, selection, side) — the shape the
// trading UI sends (worker E's CashoutQuoteRequest has no pairId).
// Exactly one open leg must match: none -> null (caller 404s),
// several -> 400 (ambiguous: the caller must pass pairId). `side` is
// the USER's side on the leg: back/lay (Match Winner/Bookmaker) or
// yes/no (Fancy, where `selection` is the ROW name and yes=backer).
// Coordinator integration fix, 2 Dec 2026: the UI is per-selection,
// the cash-out API was pairId-only, so a selection-shaped quote
// always 400'd. This fallback keeps pairId as the precise path.
async function openLegForSelection(_db, userId, q) {
  const eventId = q && typeof q.eventId === 'string' ? q.eventId : '';
  const market = q && typeof q.market === 'string' ? q.market : '';
  const selection = q && typeof q.selection === 'string' ? q.selection : '';
  const side = q && typeof q.side === 'string' ? q.side : '';
  if (!eventId || !market || !selection || !side) return null;
  const isFancy = market === 'Fancy';
  const wantBacker = isFancy ? side === 'yes' : side === 'back';
  const wantLayer = isFancy ? side === 'no' : side === 'lay';
  if (!wantBacker && !wantLayer) return null;
  const rows = (await queryRows('exchange_pairs', {
    filters: [['eventId', '==', eventId]],
  })).filter((p) => p.market === market && p.selection === selection && p.status === 'open');
  const mine = rows.filter((p) => (wantBacker && p.backer_id === userId)
    || (wantLayer && p.layer_id === userId));
  if (mine.length === 0) return null;
  if (mine.length > 1) {
    throw new HttpError(400,
      'several open legs match this selection — cash out one leg by pairId', 'CASHOUT_AMBIGUOUS');
  }
  return openLegForUser(_db, userId, mine[0].id);
}

// How much of a leg has already been cashed out (successful cash-outs
// only): the sum of `cashOutStake` over the user's VERIFIED cash-out
// audit rows for this pair. No new collection — the verification_log
// rows written by executeCashout are the record.
async function cashedOutAmount(_db, userId, pairId) {
  let total = 0;
  try {
    const rows = await queryRows('verification_log', {
      filters: [['userId', '==', userId]],
      orderBy: ['createdAt', 'desc'], limit: 1000,
    });
    for (const row of rows) {
      if (row.result !== 'VERIFIED' || typeof row.response_json !== 'string') continue;
      if (!row.response_json.includes('"kind":"cashout"')) continue;
      try {
        const body = JSON.parse(row.response_json);
        if (body && body.pairId === pairId && Number.isFinite(body.cashOutStake)) {
          total += body.cashOutStake;
        }
      } catch { /* a non-JSON audit row is not a cash-out */ }
    }
  } catch { /* audit read failure -> treat as zero; execution still validates */ }
  return total;
}

// ------------------------------------------------------------ fresh price
// The CURRENT scraped price for the opposite side, fail-closed:
// verification paused, market locked, snapshot flags, stale/missing
// snapshot or a missing price for the opposite side are all 409s.
// Never quotes from a cached price — the snapshot is re-read here,
// and createOffer re-verifies it again before any escrow moves.
async function freshOppositePrice(_db, liveStore, ev, leg) {
  if (await verifyService.verifyPaused()) throw verifyService.verificationPausedError();
  const market = leg.market || 'Match Winner';
  const isFancy = market === 'Fancy';
  const oppositeSide = isFancy
    ? (leg.side === 'yes' ? 'no' : 'yes')
    : (leg.side === 'back' ? 'lay' : 'back');
  const snap = verifyService.scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
  const lock = verifyService.marketLockFor(liveStore, ev, market, snap);
  if (lock) throw verifyService.marketLockedError(lock);
  if (snap && snap.data && (snap.data.suspended === true || snap.data.ballRunning === true
    || snap.data.marketClosed === true)) throw verifyService.rateUnavailable();
  if (!verifyService.isFreshSnapshot(snap)) throw verifyService.rateUnavailable();
  let price = null;
  if (isFancy) {
    const found = verifyService.scrapedFancyRow(liveStore, ev, leg.selection, oppositeSide);
    if (!found) throw verifyService.rateUnavailable();
    if (found.settled) {
      throw new HttpError(409, 'This fancy market is settled — cash out is closed', 'FANCY_SETTLED');
    }
    if (found.ballRunning) throw verifyService.rateUnavailable();
    price = found.price;
  } else {
    price = verifyService.scrapedMatchOddsPrice(liveStore, ev, leg.selection, oppositeSide);
  }
  if (price === null) throw verifyService.rateUnavailable();
  return {
    side: oppositeSide, odds: price,
    snapshotAgeSec: snap.ageSec,
    snapshotSeq: snap.row && typeof snap.row.seq === 'number' ? snap.row.seq
      : (snap.data && typeof snap.data.seq === 'number' ? snap.data.seq : null),
    snapshotInstanceId: snap.row && typeof snap.row.instanceId === 'string' ? snap.row.instanceId : null,
    snapshotVersion: snap.row && typeof snap.row.version === 'string' ? snap.row.version : null,
  };
}

// ------------------------------------------------------------ quote
// Validate the leg + amount, re-read the fresh opposite price, size
// the opposite trade and simulate the resulting group exposure.
// Throws HttpError (400/404/409) on any failure — no quote is ever
// built on a stale price. Pure read path: no escrow moves, no writes.
async function quoteCashout(_db, liveStore, user, body) {
  const pairId = body && typeof body.pairId === 'string' ? body.pairId : '';
  let leg = null;
  if (pairId) {
    leg = await openLegForUser(_db, user.id, pairId);
    if (!leg) {
      // Distinguish "no such pair / not yours" (404) from "already
      // settled" (409) so the caller knows whether to retry.
      const pair = await getDoc('exchange_pairs', pairId);
      if (pair && pair.status !== 'open') {
        throw new HttpError(409, 'this position is already settled — nothing to cash out', 'CASHOUT_NOT_OPEN');
      }
      throw new HttpError(404, 'open position not found');
    }
  } else {
    // Selection lookup (trading UI shape): resolve the unique open leg.
    // A body with neither pairId nor a complete selection lookup is a
    // 400 — the old "pairId is required" behaviour is kept for it.
    const hasLookup = body && typeof body.eventId === 'string' && typeof body.market === 'string'
      && typeof body.selection === 'string' && typeof body.side === 'string';
    if (!hasLookup) throw new HttpError(400, 'pairId or eventId+market+selection+side is required');
    leg = await openLegForSelection(_db, user.id, body);
    if (!leg) throw new HttpError(404, 'open position not found');
  }
  const ev = liveStore.getEvent(leg.eventId);
  if (!ev) throw new HttpError(404, 'event not found');
  if (ev.status !== 'upcoming' && ev.status !== 'live') {
    throw new HttpError(409, 'event is not open for cash out', 'CASHOUT_NOT_OPEN');
  }
  const already = await cashedOutAmount(_db, user.id, pairId);
  const remaining = leg.stake - already;
  if (remaining <= 0) {
    throw new HttpError(409, 'this position has already been fully cashed out', 'CASHOUT_EXCEEDS_POSITION');
  }
  const requested = body && body.stake !== undefined && body.stake !== null
    ? Math.floor(Number(body.stake)) : remaining;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new HttpError(400, 'stake must be a positive number of credits');
  }
  if (requested > remaining) {
    throw new HttpError(409,
      `only ${remaining} credits of this position are left to cash out`, 'CASHOUT_EXCEEDS_POSITION');
  }
  const fresh = await freshOppositePrice(_db, liveStore, ev, leg);
  const trade = hedging.oppositeTradeForLeg(leg, fresh.odds, requested);
  if (!trade) throw verifyService.rateUnavailable();
  // The opposite offer's escrow comes out of the user's ALREADY
  // admin-issued balance (demo money only — no deposit, no top-up):
  // refuse the quote now when the balance is short, instead of
  // failing inside createOffer after the price was already read.
  const freshUser = await getUserById(user.id);
  // Fancy escrow is 1:1 (stake on both sides — the price is a runs
  // line, not an odd, so there is no liability multiplier); Match
  // Winner escrow is back-stake / lay-liability (exchange.escrowFor).
  const oppositeEscrow = leg.market === 'Fancy'
    ? trade.stake : exchange.escrowFor(trade.side, trade.stake, trade.odds);
  if (oppositeEscrow > freshUser.balance) {
    throw new HttpError(400,
      `Insufficient balance — cashing out ${requested} credits needs ${oppositeEscrow} credits of escrow for the opposite offer`);
  }
  // Resulting group exposure after the trade (from the same
  // positionsForUser numbers the frontend shows).
  const positions = await exchange.positionsForUser(_db, user.id, leg.eventId, liveStore);
  const group = positions.positions.find((g) => g.eventId === leg.eventId
    && g.market === leg.market
    && (leg.market !== 'Fancy' || g.selection === leg.selection));
  const simulation = group
    ? hedging.hedgeGroup(group, trade)
    : hedging.simulateHedge(
      hedging.exposureForLegs([leg], leg.market === 'Fancy' ? ['Yes', 'No'] : [leg.selection]),
      leg.market === 'Fancy' ? ['Yes', 'No'] : [leg.selection], trade);
  return {
    kind: 'cashout-quote',
    pairId: leg.pairId, eventId: leg.eventId, market: leg.market, selection: leg.selection,
    legSide: leg.side, legStake: leg.stake, legEntryOdds: leg.entryOdds,
    alreadyCashedOut: already, remainingStake: remaining,
    cashOutStake: requested,
    oppositeSide: trade.side, oppositeOdds: trade.odds, oppositeStake: trade.stake,
    oppositeEscrow,
    // P/L locked in on the cashed-out portion if the event settles
    // normally — see the module header: NOT a guaranteed profit.
    estimatedAmount: hedging.lockedAmountForLeg(leg, trade, requested),
    resultingExposure: simulation.after,
    classification: simulation.classification,
    closed: simulation.closed,
    spreadBefore: simulation.spreadBefore, spreadAfter: simulation.spreadAfter,
    snapshotAgeSec: fresh.snapshotAgeSec,
    snapshotSeq: fresh.snapshotSeq,
    snapshotInstanceId: fresh.snapshotInstanceId,
    snapshotVersion: fresh.snapshotVersion,
    // Fresh BY CONSTRUCTION: the opposite price above was just re-read
    // from a verified fresh snapshot (stale/locked -> 409 above), so
    // this quote is fresh at quoteAt. The UI gates Confirm on
    // fresh:true — without it no quote could ever be confirmed
    // (coordinator integration fix, 2 Dec 2026).
    fresh: true,
    quoteAt: nowIso(),
    guarantee: 'none',
    note: CASHOUT_NOTE,
    settlesAtEventEnd: true,
    currency: 'DEMO', virtual: true,
  };
}

// Idempotency fingerprint for a cash-out: the pair and the amount the
// CLIENT asked for (raw body — `stake` as sent, or 'full' when absent).
// It deliberately does NOT include the server-computed opposite price:
// a retry of the same request after a price move must replay the
// original response, not re-execute at the new price. A different
// pair/amount under the same key is a conflict (409
// IDEMPOTENCY_CONFLICT), exactly like the offer route.
function cashoutFingerprint(userId, body) {
  const pairId = body && typeof body.pairId === 'string' ? body.pairId : '';
  // Selection-lookup requests carry no pairId: fingerprint the
  // selection tuple instead, so two different selections under one key
  // still conflict while an identical retry still replays.
  const key = pairId || [
    body && body.eventId, body && body.market, body && body.selection, body && body.side,
  ].filter((x) => typeof x === 'string' && x).join('~');
  const stake = body && body.stake !== undefined && body.stake !== null
    ? Math.floor(Number(body.stake)) : 'full';
  const raw = ['cashout', userId, key, stake].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

// ------------------------------------------------------------ execute
// Atomic cash-out: quote (fresh price, fail-closed) -> claim the
// idempotency key -> place the opposite offer with instantFill:true
// through createOffer -> audit. On ANY failure createOffer refunds the
// full escrow and cancels the offer (no partial state), the claim is
// released so the key stays reusable, and the error is rethrown.
// `idemKey` is REQUIRED (the route enforces it); without it there is
// no replay protection and the cash-out is refused before any work.
async function executeCashout(_db, liveStore, changeBalance, user, body, idemKey) {
  const started = process.hrtime.bigint();
  const latencyMs = () => Number(process.hrtime.bigint() - started) / 1e6;
  // Replay / in-flight FIRST (same semantics as POST /exchange/offer):
  // the fingerprint comes from the raw request, so a duplicate of an
  // already-executed cash-out replays its stored response even though
  // the leg's remaining cashable amount is now zero — the quote below
  // must never run before this check, or a full cash-out could never
  // be replayed.
  const fingerprint = cashoutFingerprint(user.id, body);
  const prior = await verifyService.findReplay(_db, user.id, idemKey);
  if (prior) {
    if (prior.request_fingerprint && prior.request_fingerprint !== fingerprint) {
      throw new HttpError(409,
        'Idempotency-Key already used with a different request', 'IDEMPOTENCY_CONFLICT');
    }
    if (prior.response_json) {
      try { return JSON.parse(prior.response_json); }
      catch { /* corrupt stored response — fall through and re-place */ }
    }
    throw new HttpError(409, 'Duplicate request already in progress', 'IDEMPOTENCY_IN_FLIGHT');
  }
  // The quote is recomputed HERE (never trusted from the client): the
  // price is re-read from the live snapshot at execution time, so a
  // quote that went stale between quote and execute still fails closed.
  // A failed quote never claims the key, so the user can retry after
  // the feed recovers.
  const quote = await quoteCashout(_db, liveStore, user, body);
  const claim = await verifyService.claimIdempotencyKey(_db, user.id, idemKey, fingerprint, {
    eventId: quote.eventId, market: quote.market, selection: quote.selection,
    side: quote.oppositeSide, odds: quote.oppositeOdds,
  });
  if (claim && claim.conflict) {
    throw new HttpError(409, 'Duplicate request already in progress', 'IDEMPOTENCY_IN_FLIGHT');
  }
  const claimRowId = typeof claim === 'string' ? claim : null;
  const releaseClaim = async () => {
    if (!claimRowId) return;
    try { await verifyService.deleteVerificationRow(_db, claimRowId); } catch { /* best-effort */ }
  };
  // Defence-in-depth against simultaneous cash-outs of the same leg:
  // re-read the already-cashed-out amount AFTER the claim, immediately
  // before any escrow moves. The sync facade runs this whole section
  // without yielding, so a concurrent duplicate (different key) that
  // quoted while the first was still in flight is refused here — the
  // first request's audit row is already committed and visible.
  try {
    const alreadyNow = await cashedOutAmount(_db, user.id, quote.pairId);
    if (alreadyNow + quote.cashOutStake > quote.legStake) {
      throw new HttpError(409,
        `only ${quote.legStake - alreadyNow} credits of this position are left to cash out`,
        'CASHOUT_EXCEEDS_POSITION');
    }
  } catch (err) {
    await releaseClaim();
    throw err;
  }
  let result;
  try {
    // The opposite-side offer through the NORMAL path: CBVS exact
    // verification, market lock, escrow, instant-fill house. A moved
    // snapshot fails here with the same 409 the route would return,
    // and createOffer refunds any escrow it took.
    result = await exchange.createOffer(_db, liveStore, changeBalance, user, {
      eventId: quote.eventId, selection: quote.selection,
      side: quote.oppositeSide, odds: quote.oppositeOdds,
      stake: quote.oppositeStake, market: quote.market,
    }, { skipAudit: true, instantFill: true });
  } catch (err) {
    await releaseClaim();
    throw err;
  }
  // Actual exposure after the trade, read back from the positions the
  // frontend shows (the book may have filled the opposite offer at a
  // better price than quoted, so the realised exposure — not the
  // quoted one — is what is reported).
  const positions = await exchange.positionsForUser(_db, user.id, quote.eventId, liveStore);
  const group = positions.positions.find((g) => g.eventId === quote.eventId
    && g.market === quote.market
    && (quote.market !== 'Fancy' || g.selection === quote.selection));
  const freshUser = await getUserById(user.id);
  const response = {
    kind: 'cashout',
    pairId: quote.pairId, eventId: quote.eventId, market: quote.market, selection: quote.selection,
    legSide: quote.legSide, legStake: quote.legStake,
    cashOutStake: quote.cashOutStake,
    oppositeOfferId: result.offer.id,
    oppositeSide: quote.oppositeSide, oppositeOdds: quote.oppositeOdds,
    oppositeStake: quote.oppositeStake, oppositeEscrow: quote.oppositeEscrow,
    pairs: result.pairs, instantMatched: !!result.instantMatched,
    estimatedAmount: quote.estimatedAmount,
    resultingExposure: group
      ? Object.fromEntries(group.selections.map((s) => [s.name, s.ifWins]))
      : quote.resultingExposure,
    classification: quote.classification, closed: quote.closed,
    balance: freshUser.balance,
    guarantee: 'none',
    note: CASHOUT_NOTE,
    settlesAtEventEnd: true,
    currency: 'DEMO', virtual: true,
  };
  // Audit (best-effort — a logging failure must never break the
  // cash-out itself): the verification_log claim becomes the durable
  // VERIFIED cash-out record (this is what cashedOutAmount reads),
  // and a zero-amount memo row in the transactions ledger records it
  // for the wallet history. No money moves on the memo row — the
  // escrow movement is the opposite offer's own exchange_lock rows.
  if (claimRowId) {
    await verifyService.updateVerificationOutcome(_db, claimRowId, 'VERIFIED', null,
      latencyMs(), 200, JSON.stringify(response));
  } else {
    await verifyService.recordVerification(_db, {
      idempotencyKey: idemKey, userId: user.id,
      eventId: quote.eventId, market: quote.market, selection: quote.selection,
      side: quote.oppositeSide, odds: quote.oppositeOdds,
      snapshotMatchKey: null, snapshotReceivedAt: null,
      result: 'VERIFIED', reasonCode: null, latencyMs: latencyMs(),
      requestFingerprint: fingerprint, responseStatus: 200,
      responseJson: JSON.stringify(response),
    });
  }
  try {
    await addDoc('transactions', {
      id: id('txn'), user_id: user.id, type: 'exchange_cashout', amount: 0,
      balance_after: freshUser.balance,
      note: `Cash out ${quote.cashOutStake} of pair ${quote.pairId} (${quote.market} ${quote.selection}): `
        + `opposite ${quote.oppositeSide} ${quote.oppositeStake} @ ${quote.oppositeOdds} (offer ${result.offer.id}), `
        + `locked amount ${quote.estimatedAmount} credits if the event settles normally`,
      created_at: nowIso(),
    });
  } catch { /* memo row is audit-only; the cash-out already happened */ }
  return response;
}

module.exports = {
  openLegForUser, cashedOutAmount, freshOppositePrice,
  quoteCashout, executeCashout, cashoutFingerprint,
};
