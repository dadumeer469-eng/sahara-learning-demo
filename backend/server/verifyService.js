'use strict';
// ===========================================================================
// CENTRAL BET VERIFICATION SERVICE (CBVS) — server/verifyService.js
// Firestore port (Phase 3). The verification RULES are unchanged
// (exact price equality, 60 s freshness, F/B/P gate, phantom/overlay
// fancy rows dropped); only the durable parts moved:
//   * verifyPaused() reads admin_settings/config directly (uncached —
//     the fail-closed bet gate; a test writes verify_paused directly
//     and expects the next offer to refuse at once).
//   * verification_log is a Firestore collection; the idempotency claim
//     doc ID is `${userId}_${idempotencyKey}` (Firestore has no UNIQUE
//     constraints — tx.create enforces it atomically).
//   * verifyOffer() is async now (one Firestore read for the paused
//     flag); the pure check is verifyOfferCore() so the exchange
//     transaction can re-verify with a paused value read inside the
//     transaction (reads-before-writes).
// Everything else here is synchronous and memory-only, exactly as before.
// Bet-lock gates (engine BE-A/BE-B, merged from bet-lock): the
// per-market lock is enforced here — marketLockedError /
// marketLockFor; a locked market is a 409 MARKET_LOCKED at
// verifyOfferCore and at restingPriceIsFresh. The lock state
// itself lives in liveStore (memory-only), so nothing here
// touches Firestore.
// ===========================================================================
const crypto = require('node:crypto');
const {
  getConfigDoc, getDoc, addDoc, updateDoc, deleteDoc, runTx, txGet,
  newId, nowIso, createdDateFor, col, Timestamp,
} = require('./firestore');

const id = (p) => newId(p);
const SCRAPED_FRESH_MAX_AGE_SEC = 60;
const scrapedPriceTolerance = (scraped) => Math.max(0.02, 0.01 * scraped);

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; if (code) this.code = code; }
}

// ------------------------------------------------------- scraped-rate reads
// (unchanged — memory-only, from the in-memory live store)
const normaliseTeamName = (name) => String(name || '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
const slugTeam = (name) => normaliseTeamName(name).replace(/ /g, '-');
const matchKeyFor = (home, away) => `${slugTeam(home)}-vs-${slugTeam(away)}`;

const TEAM_TOKEN_ALIASES = { w: 'women', warriorz: 'warriors' };
const TEAM_NAME_ALIASES = { 'england lions': 'england a' };
function canonicalTeamTokens(name) {
  const norm = normaliseTeamName(name);
  const aliased = TEAM_NAME_ALIASES[norm] || norm;
  return aliased.split(' ').filter(Boolean)
    .map((t) => TEAM_TOKEN_ALIASES[t] || t)
    .sort();
}
const canonicalTeamName = (name) => canonicalTeamTokens(name).join(' ');
const teamsEqual = (a, b) => canonicalTeamName(a) === canonicalTeamName(b);

function findScrapedRowForEvent(liveStore, home, away) {
  return liveStore.findRowForEvent(home, away);
}

function scrapedSnapshotForEvent(liveStore, home, away) {
  return liveStore.snapshotForEvent(home, away);
}
const isFreshSnapshot = (snap) => !!snap
  && Number.isFinite(snap.ageSec) && snap.ageSec >= 0
  && snap.ageSec <= SCRAPED_FRESH_MAX_AGE_SEC;

function scrapedMatchOddsPrice(liveStore, ev, selection, side) {
  const snap = scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
  if (!isFreshSnapshot(snap)) return null;
  const sels = snap.data && snap.data.matchOdds && Array.isArray(snap.data.matchOdds.selections)
    ? snap.data.matchOdds.selections : null;
  if (!sels) return null;
  const sel = sels.find((s) => s && typeof s.team === 'string'
    && teamsEqual(s.team, selection));
  if (!sel || sel.suspended || sel.ballRunning) return null;
  const ref = side === 'back' ? (sel.back && sel.back.price) : (sel.lay && sel.lay.price);
  if (typeof ref !== 'number' || !Number.isFinite(ref)) return null;
  return ref;
}

function scrapedFancyRow(liveStore, ev, rowName, side) {
  const snap = scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
  if (!isFreshSnapshot(snap)) return null;
  const rows = snap.data && Array.isArray(snap.data.fancy) ? snap.data.fancy : null;
  if (!rows) return null;
  const row = rows.find((r) => r && typeof r.name === 'string'
    && normaliseTeamName(r.name) === normaliseTeamName(rowName));
  if (!row) return null;
  if (isOverlayFancyName(row.name)) return null;
  const price = side === 'no'
    ? (row.no && row.no.price) : (row.yes && row.yes.price);
  return {
    row,
    price: (typeof price === 'number' && Number.isFinite(price)) ? price : null,
    settled: row.result !== null && row.result !== undefined,
    ballRunning: !!row.ballRunning,
  };
}

function matchWinnerMarket(ev) {
  if (!ev) return null;
  let markets;
  if (Array.isArray(ev.markets)) markets = ev.markets;
  else { try { markets = JSON.parse(ev.markets); } catch { return null; } }
  if (!Array.isArray(markets)) return null;
  return markets.find((m) => m.name === 'Match Winner' && m.status === 'open') || null;
}

// ------------------------------------------------------- market flags (Slice 2)
const MARKET_FLAG_KEYS = ['fancy', 'bookmaker', 'premium', 'observed'];

function normaliseMarketFlags(flags) {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return null;
  const out = {};
  for (const k of MARKET_FLAG_KEYS) out[k] = flags[k] === true;
  return out;
}

function marketFlagsError(flags) {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
    return 'marketFlags must be an object';
  }
  for (const k of MARKET_FLAG_KEYS) {
    if (flags[k] !== undefined && typeof flags[k] !== 'boolean') {
      return `marketFlags.${k} must be a boolean`;
    }
  }
  return null;
}

function fbpQualified(flags) {
  const f = normaliseMarketFlags(flags);
  return !!f && f.observed && f.fancy && f.bookmaker;
}

// ------------------------------------------------------- phantom fancy names
function isPhantomFancyName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  if (/^\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?m\.?)?$/.test(n)) return true;
  if (/^(today|tomorrow|yesterday)\b/.test(n)) return true;
  if (/^\d{1,2}:\d{2}\b/.test(n)) return true;
  if (/^\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/.test(n)) return true;
  if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2}\b/.test(n)) return true;
  if (/^\d{1,2}\/\d{1,2}(\/\d{2,4})?$/.test(n)) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(n)) return true;
  return false;
}

function isOverlayFancyName(name) {
  const n = String(name || '').trim().toLowerCase();
  return n === 'ball running' || n === 'suspend' || n === 'suspended';
}

function filterPhantomFancyRows(fancy) {
  if (!Array.isArray(fancy)) return { rows: fancy, dropped: 0 };
  let dropped = 0;
  const rows = fancy.filter((r) => {
    if (r && typeof r.name === 'string' && isPhantomFancyName(r.name)) {
      dropped += 1;
      return false;
    }
    return true;
  });
  return { rows, dropped };
}

// ------------------------------------------------------- verification core
const rateUnavailable = () => new HttpError(409,
  'Live rates unavailable — betting paused for this match', 'RATE_UNAVAILABLE');
const rateMismatch = () => new HttpError(409,
  'Live rate changed — please try again', 'RATE_MISMATCH');
const verificationPausedError = () => new HttpError(409,
  'Bet verification is paused for maintenance — no offers are being accepted',
  'VERIFICATION_PAUSED');

// Bet-lock engine (BE-B): a per-market lock is a 409 of its own, so the
// frontend can tell "suspended by the lock" apart from a stale rate or
// a moved price, and the market-lock WS event can disable the button.
const marketLockedError = (lock) => new HttpError(409,
  lock && lock.reason
    ? `This market is locked — betting is suspended for this market (${lock.reason})`
    : 'This market is locked — betting is suspended for this market',
  'MARKET_LOCKED');

// Exact price equality (float-noise only): a one-tick difference is a
// different price and must be refused, not tolerated (owner 1 Dec 2026,
// 05:45 — loss protection).
const pricesEqual = (a, b) => Math.abs(a - b) < 1e-9;

// Maintenance switch — DIRECT config-doc read, never the 5 s cache.
// A read failure defaults to NOT paused (verification still runs; a
// dead Firestore fails the offer later at the escrow debit, never as
// a false verification success).
async function verifyPaused() {
  try {
    const doc = await getConfigDoc();
    if (!doc) return false;
    const v = doc.verify_paused;
    return v === true || v === 1 || v === '1';
  } catch { return false; }
}

// Same, but reading through an open transaction (exchange txn path).
async function verifyPausedTx(tx) {
  try {
    const doc = await txGet(tx, 'admin_settings', 'config');
    if (!doc) return false;
    const v = doc.verify_paused;
    return v === true || v === 1 || v === '1';
  } catch { return false; }
}

function isVerificationCode(code) {
  return code === 'RATE_UNAVAILABLE' || code === 'RATE_MISMATCH'
    || code === 'FANCY_SETTLED' || code === 'VERIFICATION_PAUSED'
    || code === 'MARKET_LOCKED';
}

// ------------------------------------------------------- per-market lock
// Bet-lock engine contract (BE-B implements it in liveStore.js):
//   liveStore.isMarketLocked(matchKey, market) -> boolean
//   liveStore.getMarketLock(matchKey, market)  -> {locked, reason, source, lockedAt} | null
// This tree does NOT have that implementation yet, so this helper is
// DEFENSIVE: when isMarketLocked is absent the market is treated as
// not locked and verification proceeds exactly as before — it never
// throws, never blocks a bet, never crashes on a partial store. Once
// BE-B lands, the same call starts enforcing the lock with no change
// here.
//
// `snap` is the already-fetched snapshot for the event (pass it in so
// the lock check costs no extra store read). The lock is keyed by
// matchKey; the derived slug (matchKeyFor) is tried first, then the
// snapshot row's own match_key, which can differ when the reference
// site and Crex spell the teams differently (canonical aliases —
// "Warriors" vs "Warriorz" etc.). Returns the lock record or null.
function marketLockFor(liveStore, ev, market, snap) {
  if (!liveStore || !ev) return null;
  if (typeof liveStore.isMarketLocked !== 'function') return null;
  const keys = [];
  try {
    const derived = matchKeyFor(ev.home, ev.away);
    if (derived) keys.push(derived);
  } catch { /* malformed team names — no derived key */ }
  const rowKey = snap && snap.row && typeof snap.row.match_key === 'string'
    ? snap.row.match_key : null;
  if (rowKey && !keys.includes(rowKey)) keys.push(rowKey);
  for (const key of keys) {
    let locked = false;
    try { locked = liveStore.isMarketLocked(key, market) === true; }
    catch { locked = false; }
    if (!locked) continue;
    let record = null;
    try {
      if (typeof liveStore.getMarketLock === 'function') {
        record = liveStore.getMarketLock(key, market) || null;
      }
    } catch { record = null; }
    return {
      locked: true,
      matchKey: key,
      reason: (record && typeof record.reason === 'string') ? record.reason : null,
      source: (record && typeof record.source === 'string') ? record.source : null,
      lockedAt: (record && typeof record.lockedAt === 'string') ? record.lockedAt : null,
    };
  }
  return null;
}

// Pure verification core: `paused` is supplied by the caller (read
// outside or inside a transaction). Throws HttpError 409 unless the
// requested price EXACTLY matches the fresh scraped rate.
function verifyOfferCore(liveStore, ev, market, selection, side, odds, paused) {
  if (paused) throw verificationPausedError();
  if (!ev) throw new HttpError(404, 'event not found');
  if (ev.status !== 'upcoming' && ev.status !== 'live') throw rateUnavailable();
  const isFancy = market === 'Fancy';
  if (!isFancy && !matchWinnerMarket(ev)) throw rateUnavailable();
  // The snapshot is read ONCE here (lock check + flags check share it);
  // the price helpers below re-read it again at price-check time, so a
  // snapshot that moves mid-call is still caught by the exact-price
  // comparison — the receipt below is built from THIS read only after
  // the price has matched.
  const snap = scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
  const lock = marketLockFor(liveStore, ev, market, snap);
  if (lock) throw marketLockedError(lock);
  if (snap && snap.data && (snap.data.suspended === true || snap.data.ballRunning === true
    || snap.data.marketClosed === true)) throw rateUnavailable();
  let price;
  if (isFancy) {
    const found = scrapedFancyRow(liveStore, ev, selection, side);
    if (!found) throw rateUnavailable();
    if (found.settled) {
      throw new HttpError(409,
        'This fancy market is settled — betting is closed', 'FANCY_SETTLED');
    }
    if (found.ballRunning) throw rateUnavailable();
    if (found.price === null) throw rateUnavailable();
    if (!pricesEqual(odds, found.price)) throw rateMismatch();
    price = found.price;
  } else {
    const ref = scrapedMatchOddsPrice(liveStore, ev, selection, side);
    if (ref === null) throw rateUnavailable();
    if (!pricesEqual(odds, ref)) throw rateMismatch();
    price = ref;
  }
  const receivedAt = snap && snap.row ? snap.row.received_at : null;
  const matchKey = snap && snap.row ? snap.row.match_key : null;
  // Snapshot identity for the receipt: seq + instanceId + version come
  // from the stored row (Slice 2 push identity), falling back to the
  // snapshot body for pre-Slice-2 pushes that carry them inside `data`
  // (and to the flags heartbeat's version/instanceId via the row merge
  // in liveStore.toPublic — the stored row already carries those).
  // A receipt is only built AFTER the price matched, so it always
  // describes the snapshot that authorised THIS bet, never an older one.
  const seq = snap && snap.row && typeof snap.row.seq === 'number' ? snap.row.seq
    : (snap && snap.data && typeof snap.data.seq === 'number' ? snap.data.seq : null);
  const instanceId = snap && snap.row && typeof snap.row.instanceId === 'string' ? snap.row.instanceId
    : (snap && snap.data && typeof snap.data.instanceId === 'string' ? snap.data.instanceId : null);
  const version = snap && snap.row && typeof snap.row.version === 'string' ? snap.row.version
    : (snap && snap.data && typeof snap.data.version === 'string' ? snap.data.version
      : (snap && snap.data && typeof snap.data.parserVersion === 'string' ? snap.data.parserVersion : null));
  return {
    verifiedAt: nowIso(),
    snapshotMatchKey: matchKey,
    snapshotReceivedAt: receivedAt,
    snapshotSeq: seq,
    snapshotInstanceId: instanceId,
    snapshotVersion: version,
    price,
  };
}

// THE verification entry point (async: one direct config-doc read).
// The first argument is kept for call-site compatibility (old callers
// passed `db`); it is ignored — the paused flag comes from Firestore.
async function verifyOffer(_db, liveStore, ev, market, selection, side, odds) {
  const paused = await verifyPaused();
  return verifyOfferCore(liveStore, ev, market, selection, side, odds, paused);
}

// Resting-offer re-validation (memory-only, unchanged).
function restingPriceIsFresh(liveStore, ev, offer) {
  if (!ev) return false;
  const market = offer.market || 'Match Winner';
  const snap = scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
  if (marketLockFor(liveStore, ev, market, snap)) return false;
  if (snap && snap.data && (snap.data.suspended === true || snap.data.ballRunning === true
    || snap.data.marketClosed === true)) return false;
  if (market === 'Fancy') {
    const found = scrapedFancyRow(liveStore, ev, offer.selection, offer.side);
    if (!found || found.settled || found.ballRunning) return false;
    if (found.price === null) return false;
    return Math.abs(offer.odds - found.price) < 1e-9;
  }
  const ref = scrapedMatchOddsPrice(liveStore, ev, offer.selection, offer.side);
  if (ref === null) return false;
  return Math.abs(offer.odds - ref) < 1e-9;
}

// ------------------------------------------------------- audit + metrics
const metrics = {
  totalRequests: 0,
  totalVerified: 0,
  totalRejected: 0,
  byReason: {},
  lastVerifiedAt: null,
  lastVerified: null,
  lastRejection: null,
  lastRejectedAt: null,
  recentRejections: [],
  latencies: [],
  phantomRowsDropped: 0,
};

function noteOutcome(result, latencyMs, detail) {
  metrics.totalRequests += 1;
  if (result === 'VERIFIED') {
    metrics.totalVerified += 1;
    metrics.lastVerifiedAt = new Date().toISOString();
    metrics.lastVerified = detail || null;
  } else if (result === 'REJECTED') {
    metrics.totalRejected += 1;
    const reason = (detail && detail.reasonCode) || 'UNKNOWN';
    metrics.byReason[reason] = (metrics.byReason[reason] || 0) + 1;
    const at = new Date().toISOString();
    metrics.lastRejection = { at, ...(detail || {}) };
    metrics.lastRejectedAt = at;
    metrics.recentRejections.push({ at, ...(detail || {}) });
    if (metrics.recentRejections.length > 10) metrics.recentRejections.shift();
  }
  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
    metrics.latencies.push(latencyMs);
    if (metrics.latencies.length > 500) metrics.latencies.shift();
  }
}

function notePhantomRowsDropped(n) {
  if (n > 0) metrics.phantomRowsDropped += n;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function getMetrics() {
  const lat = [...metrics.latencies].sort((a, b) => a - b);
  return {
    totalRequests: metrics.totalRequests,
    verified: metrics.totalVerified,
    rejected: metrics.totalRejected,
    totalVerified: metrics.totalVerified,
    totalRejected: metrics.totalRejected,
    byReason: { ...metrics.byReason },
    lastVerifiedAt: metrics.lastVerifiedAt,
    lastVerified: metrics.lastVerified,
    lastRejection: metrics.lastRejection,
    lastRejectedAt: metrics.lastRejectedAt,
    recentRejections: [...metrics.recentRejections],
    latencyMs: lat.length
      ? { p50: percentile(lat, 50), p95: percentile(lat, 95), samples: lat.length }
      : { p50: null, p95: null, samples: 0 },
    phantomRowsDropped: metrics.phantomRowsDropped,
  };
}

// Durable audit record. BEST-EFFORT: a logging failure never fails (or
// fakes) a verification — returns false and the caller carries on.
async function recordVerification(_db, entry) {
  try {
    await addDoc('verification_log', {
      idempotency_key: entry.idempotencyKey || null,
      user_id: entry.userId,
      event_id: entry.eventId,
      market: entry.market,
      selection: entry.selection,
      side: entry.side,
      odds: entry.odds,
      snapshot_match_key: entry.snapshotMatchKey || null,
      snapshot_received_at: entry.snapshotReceivedAt || null,
      result: entry.result,
      reason_code: entry.reasonCode || null,
      latency_ms: typeof entry.latencyMs === 'number' ? entry.latencyMs : null,
      request_fingerprint: entry.requestFingerprint || null,
      response_status: entry.responseStatus != null ? entry.responseStatus : null,
      response_json: entry.responseJson != null ? entry.responseJson : null,
      created_at: entry.createdAt || nowIso(),
      // createdDate (PKT YYYY-MM-DD) — the admin log filters query on
      // this field. Stored as Firestore field `createdDate` (docFromRow
      // passes the camelCase key through unchanged).
      createdDate: createdDateFor(entry.createdAt || nowIso()),
    });
    return true;
  } catch { return false; }
}

async function updateVerificationOutcome(_db, rowId, result, reasonCode, latencyMs, responseStatus, responseJson) {
  try {
    await updateDoc('verification_log', rowId, {
      result,
      reason_code: reasonCode || null,
      latency_ms: typeof latencyMs === 'number' ? latencyMs : null,
      response_status: responseStatus != null ? responseStatus : null,
      response_json: responseJson != null ? responseJson : null,
    });
    return true;
  } catch { return false; }
}

// Idempotency: claim doc ID `${userId}_${key}` (key URL-encoded so a
// client-supplied `/` can never break the doc path). tx.create fails
// atomically if the doc already exists -> {conflict:true}. Any OTHER
// failure returns null (proceed without a claim — a broken Firestore
// must never block a bet).
function claimDocId(userId, key) {
  return `${userId}_${encodeURIComponent(key)}`;
}

async function claimIdempotencyKey(_db, userId, key, fingerprint, entry) {
  if (!key) return null;
  const docId = claimDocId(userId, key);
  try {
    await runTx(async (tx) => {
      tx.create(col('verification_log').doc(docId), {
        idempotencyKey: key,
        userId,
        eventId: entry.eventId,
        market: entry.market,
        selection: entry.selection,
        side: entry.side,
        odds: entry.odds,
        snapshotMatchKey: null,
        snapshotReceivedAt: null,
        result: 'PENDING',
        reasonCode: null,
        latencyMs: null,
        requestFingerprint: fingerprint,
        responseStatus: null,
        responseJson: null,
        createdAt: Timestamp.now(),
        // createdDate (PKT YYYY-MM-DD) — the admin log filters query on
        // this field; the raw tx.create below stores camelCase as-is.
        createdDate: createdDateFor(nowIso()),
      });
    });
    return docId;
  } catch (err) {
    const msg = String((err && err.message) || '');
    const code = String((err && err.code) || '');
    if (code === '6' || code.includes('ALREADY_EXISTS') || msg.includes('ALREADY_EXISTS') || msg.includes('already exists')) {
      return { conflict: true };
    }
    return null;
  }
}

async function findReplay(_db, userId, key) {
  if (!key) return null;
  try {
    return await getDoc('verification_log', claimDocId(userId, key));
  } catch { return null; }
}

// Delete a claim row (500 path — releases the key for a retry).
async function deleteVerificationRow(_db, rowId) {
  try { await deleteDoc('verification_log', rowId); return true; } catch { return false; }
}

function requestFingerprint(userId, body) {
  const b = body || {};
  const raw = [
    userId, b.eventId || '', b.market || 'Match Winner', b.selection || '',
    b.side || '', Number(b.odds), Math.floor(Number(b.stake)),
  ].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

function verifyScraperFeed(liveStore) {
  const snaps = liveStore.latestSnapshots();
  const matches = snaps.map((snap) => {
    const data = snap.data || {};
    const seqState = typeof liveStore.seqStateFor === 'function'
      ? liveStore.seqStateFor(snap.matchKey) : null;
    const lastSeq = seqState && typeof seqState.lastSeq === 'number'
      ? seqState.lastSeq
      : (typeof data.seq === 'number' ? data.seq : null);
    const prevSeq = seqState && typeof seqState.prevSeq === 'number'
      ? seqState.prevSeq : null;
    const seqGap = lastSeq !== null && prevSeq !== null
      ? lastSeq - prevSeq - 1 : null;
    const version = typeof snap.version === 'string' ? snap.version
      : (typeof data.version === 'string' ? data.version
        : (typeof data.parserVersion === 'string' ? data.parserVersion : null));
    const marketFlags = snap.marketFlags || null;
    return {
      matchKey: snap.matchKey,
      home: snap.home,
      away: snap.away,
      receivedAt: snap.receivedAt,
      ageSec: snap.ageSec,
      fresh: Number.isFinite(snap.ageSec) && snap.ageSec >= 0
        && snap.ageSec <= SCRAPED_FRESH_MAX_AGE_SEC,
      parserVersion: version,
      version,
      seq: lastSeq,
      lastSeq,
      prevSeq,
      seqGap,
      seqGapNote: seqGap !== null && seqGap > 0
        ? `seq jumped from ${prevSeq} to ${lastSeq} (gap ${seqGap})` : null,
      marketFlags,
      fbpQualified: fbpQualified(marketFlags),
      source: typeof data.source === 'string' ? data.source : null,
      fancyRows: Array.isArray(data.fancy) ? data.fancy.length : 0,
    };
  });
  return {
    matches,
    total: matches.length,
    freshCount: matches.filter((m) => m.fresh).length,
  };
}

module.exports = {
  HttpError,
  SCRAPED_FRESH_MAX_AGE_SEC, scrapedPriceTolerance,
  normaliseTeamName, slugTeam, matchKeyFor, canonicalTeamName, teamsEqual,
  findScrapedRowForEvent, scrapedSnapshotForEvent, isFreshSnapshot,
  scrapedMatchOddsPrice, scrapedFancyRow, matchWinnerMarket,
  pricesEqual, rateUnavailable, rateMismatch, verificationPausedError, marketLockedError,
  isPhantomFancyName, isOverlayFancyName, filterPhantomFancyRows,
  normaliseMarketFlags, marketFlagsError, fbpQualified,
  isVerificationCode, verifyPaused, verifyPausedTx, marketLockFor,
  verifyOffer, verifyOfferCore, restingPriceIsFresh,  noteOutcome, notePhantomRowsDropped, getMetrics,
  recordVerification, updateVerificationOutcome,
  claimIdempotencyKey, findReplay, deleteVerificationRow, claimDocId,
  requestFingerprint,
  verifyScraperFeed,
};
