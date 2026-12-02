'use strict';
// ===========================================================================
// CENTRAL BET VERIFICATION SERVICE (CBVS) — server/verifyService.js
//
// ONE controlled verification service for every bet the exchange accepts.
// Every offer — user, agent or liquidity bot — is verified here, against
// the FRESH scraped snapshot from the reference site, before any escrow
// moves. Verification is SYNCHRONOUS and memory-only: the snapshot
// comes from the in-memory live store, never from a DB round-trip, so
// verification adds no latency to the 1-second placement rule and can
// never be widened into a TOCTOU hole by an async fetch.
//
// What CBVS guarantees (owner 1 Dec 2026 — loss protection):
//   * a bet is accepted ONLY when the reference site is accepting bets
//     (mirror market open AND snapshot flags clear);
//   * a bet is accepted ONLY while its market is unlocked — a
//     per-market lock (liveStore.isMarketLocked, owned by the bet-lock
//     engine) is a 409 MARKET_LOCKED, checked at the route, in
//     createOffer before escrow, AND again for both sides at match
//     time, so a lock landing between quote and submit still refuses;
//   * the offered price matches the fresh scraped rate EXACTLY
//     (float noise 1e-9 only — the old one-tick tolerance is gone);
//   * a stale, missing, suspended, ball-running or market-closed
//     snapshot is a REJECTION (409), never a success;
//   * a settled fancy row is a rejection with its own code;
//   * when the master suspends verification, ALL offers are rejected
//     with VERIFICATION_PAUSED (fail-closed maintenance);
//   * a verification result is an audit record (verification_log), and
//     the offer/pair rows carry the receipt (verified_snapshot_at /
//     verified_at) so any bet can be traced to the snapshot that
//     authorised it.
//
// States (prompt §4): PENDING_VERIFICATION -> VERIFIED / REJECTED ->
// PROCESSING -> COMPLETED. The transient PENDING state is the
// verification call itself; VERIFIED is the receipt on the offer row;
// REJECTED is a 409 with no escrow taken; PROCESSING is escrow locked
// + matching; COMPLETED is matched/settled. A verification result alone
// never implies an external wager was executed — virtual credits only, no real-money wagering anywhere.
//
// This module has NO local requires (it is required BY exchange.js,
// liveStore.js and index.js) so there is no import cycle. The scraped
// read helpers moved here from exchange.js so the route layer, the
// matching layer and the live store all read snapshots through exactly
// one implementation.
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

// ------------------------------------------------------- scraped-rate reads
// Freshness: ageSec <= 60 (seconds since received_at) — the same value
// as the frontend display rule SCRAPED_FRESH_MAX_AGE_SEC in
// src/scraped.ts. The scraper pushes on change (<= every 2s), so a
// healthy snapshot is a few seconds old; anything older means the feed
// is dead and betting on that match must pause.
const SCRAPED_FRESH_MAX_AGE_SEC = 60;
const scrapedPriceTolerance = (scraped) => Math.max(0.02, 0.01 * scraped);

// Port of the frontend's matching logic (src/scraped.ts:
// normaliseTeamName / matchKeyFor / findSnapshotForEvent) — same
// normalisation, same two match rules (matchKey slug, or team names in
// either order), so backend and frontend agree on which snapshot
// belongs to an event.
const normaliseTeamName = (name) => String(name || '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
const slugTeam = (name) => normaliseTeamName(name).replace(/ /g, '-');
const matchKeyFor = (home, away) => `${slugTeam(home)}-vs-${slugTeam(away)}`;

// Team-name canonicalisation (1 Dec 2026 — F/B/P flag join + snapshot
// lookup): the reference site and Crex spell the SAME team differently,
// so exact normalised equality misses real matches and the flags never
// land on the event:
//   * a lone "w" is "women" ("Renegades W" = "Renegades Women",
//     "U19-W" = "U19-Women"); "warriorz" is "warriors" (Crex spells
//     Sharjah "Warriorz", the reference site "Warriors");
//   * full-name aliases for teams whose names genuinely differ:
//     "england lions" IS England A (reference "South Africa A v
//     England Lions" = Crex "South Africa A v England A");
//   * token order does not matter ("england w u19" = "england u19
//     women") — comparison is on the sorted canonical token list.
// "South Africa A" still differs from "South Africa" (the lone "a"
// token is kept), so no false joins. Only team names go through this
// — fancy row / market names keep exact normalised equality.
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

// Scraped snapshots live ONLY in the in-memory live store
// (server/liveStore.js) — NEVER in Turso (owner's rule, 1 Dec 2026:
// live data goes straight to the site, a Turso round-trip is too
// slow). Every helper below takes the live store, not `db`.
function findScrapedRowForEvent(liveStore, home, away) {
  return liveStore.findRowForEvent(home, away);
}

// The parsed snapshot for an event, or null when there is no row or the
// stored JSON is unparseable. `ageSec` is measured from received_at.
function scrapedSnapshotForEvent(liveStore, home, away) {
  return liveStore.snapshotForEvent(home, away);
}
const isFreshSnapshot = (snap) => !!snap
  && Number.isFinite(snap.ageSec) && snap.ageSec >= 0
  && snap.ageSec <= SCRAPED_FRESH_MAX_AGE_SEC;

// Match Odds price for one selection from a FRESH snapshot: null when
// there is no fresh snapshot, the selection is missing, suspended or
// ball-running, or the side's price is null. `side` is 'back' | 'lay'.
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

// One fancy row from a FRESH snapshot, or null when there is no fresh
// snapshot / no fancy array / no such row. The caller checks `settled`
// (result !== null) and `ballRunning` itself so it can report the right
// reason. `side` is 'no' | 'yes'; `price` is that side's scraped price
// (null when the row shows "—" for that side).
//
// A row whose NAME is an overlay/state text ("Ball Running", "Suspend",
// "Suspended") is NOT a market — the scraper mis-read the reference
// site's overlay as the row name (live NZ vs India: all 9 rows were
// named exactly "Ball Running" while carrying distinct live No/Yes
// prices). Such a row can never be bet on: it returns null here, so
// both the taker validator and the resting re-validation refuse it as
// unavailable. The prices stay in the snapshot for display; only
// verification treats the row as absent.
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

// The Match Winner market of an event, or null unless it is exactly
// 'open'. Markets arrive as an array from the in-memory live store, or
// as a JSON string from a legacy DB row — both shapes are accepted.
// Only an exactly-'open' market takes new offers: a 'suspended' (or
// 'settled') Match Winner blocks offers and bot liquidity.
function matchWinnerMarket(ev) {
  if (!ev) return null;
  let markets;
  if (Array.isArray(ev.markets)) markets = ev.markets;
  else { try { markets = JSON.parse(ev.markets); } catch { return null; } }
  if (!Array.isArray(markets)) return null;
  return markets.find((m) => m.name === 'Match Winner' && m.status === 'open') || null;
}

// ------------------------------------------------------- market flags (Slice 2)
// F/B/P gate (owner, FINAL 1 Dec 2026): a match runs on the site ONLY
// when the reference site's Highlights list shows BOTH the Fancy (F)
// and Bookmaker (B) icons for it. Premium (P) is optional. A match
// with no observed flags is unflagged, never assumed qualified.
//
// The scraper reports flags two ways (same shape both times):
//   * on the snapshot push (POST /api/scraped-rates, top-level
//     `marketFlags`), and
//   * on the lightweight heartbeat (POST /api/scraped-flags).
// `observed` is true only when the scraper actually saw the
// Highlights list for this match; false/absent means "not observed".
const MARKET_FLAG_KEYS = ['fancy', 'bookmaker', 'premium', 'observed'];

// Normalise a flags object to {fancy, bookmaker, premium, observed}
// booleans (missing keys default false). Returns null for a non-object
// (no flags recorded at all) — callers expose that as marketFlags null.
function normaliseMarketFlags(flags) {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return null;
  const out = {};
  for (const k of MARKET_FLAG_KEYS) out[k] = flags[k] === true;
  return out;
}

// Validation error for a marketFlags value, or null when it is usable.
// Known keys must be booleans when present; unknown keys are ignored.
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

// THE qualification rule: observed AND fancy AND bookmaker. P optional.
function fbpQualified(flags) {
  const f = normaliseMarketFlags(flags);
  return !!f && f.observed && f.fancy && f.bookmaker;
}

// ------------------------------------------------------- phantom fancy names
// Mirror of the frontend guard (src/scraped.ts isTimeOrDateName,
// commit 1bfd1e6): a fancy "name" that is really a time, a date, or a
// fixture label is never a market. The parser bug (v1.2.8 fixes it at
// the source) let "13:30" pass every name check and become a row
// carrying the next real row's prices — a phantom market that could
// take real escrow. CBVS drops such rows at ingest (defence in depth);
// the frontend guard stays as the display layer.
function isPhantomFancyName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  // Pure time, with optional seconds / am-pm: "13:30", "13:30:00", "1:30 pm".
  if (/^\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?m\.?)?$/.test(n)) return true;
  // Day word first: "tomorrow 13:45", "today 09:30", "yesterday".
  if (/^(today|tomorrow|yesterday)\b/.test(n)) return true;
  // Time first: "13:30 Karachi Region Blues" is a fixture label, not a market.
  if (/^\d{1,2}:\d{2}\b/.test(n)) return true;
  // Dates: "01 dec", "dec 1", "01/12/2026", "2026-12-01".
  if (/^\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/.test(n)) return true;
  if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2}\b/.test(n)) return true;
  if (/^\d{1,2}\/\d{1,2}(\/\d{2,4})?$/.test(n)) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(n)) return true;
  return false;
}

// Overlay/state text mis-parsed as a row name (see scrapedFancyRow).
function isOverlayFancyName(name) {
  const n = String(name || '').trim().toLowerCase();
  return n === 'ball running' || n === 'suspend' || n === 'suspended';
}

// Drop phantom-named fancy rows from an ingested snapshot body.
// Returns { rows, dropped } — the caller stores `rows` and reports
// `dropped` in the ingest response + the health counters.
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

// Maintenance switch (admin_settings.verify_paused, 1 = paused).
// A settings-read failure defaults to NOT paused — verification itself
// still runs; a dead DB fails the offer later at the escrow debit,
// never as a false verification success.
function verifyPaused(db) {
  try {
    const row = db.prepare('SELECT value FROM admin_settings WHERE key = ?').get('verify_paused');
    return !!row && Number(row.value) === 1;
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

// THE verification entry point. Throws HttpError 409 (VERIFICATION_PAUSED /
// RATE_UNAVAILABLE / RATE_MISMATCH / FANCY_SETTLED) unless the requested
// price EXACTLY matches the fresh scraped rate for this selection —
// back offers against the scraped BACK price, lay against LAY, fancy
// 'no'/'yes' against the row's No/Yes price. On success returns the
// verification receipt: the snapshot identity that authorised the bet
// (stored on the offer/pair rows as verified_snapshot_at / verified_at).
//
// Checks, in order (each fail-closed):
//   1. verification not paused by the master admin;
//   2. event is live/upcoming and, for Match Winner, the mirror market
//      is exactly 'open' (admin suspend blocks offers by itself —
//      finding #11 of the audit);
//   2b. per-market lock (bet-lock engine): a locked market is a 409
//      MARKET_LOCKED. Checked for BOTH markets — Fancy has no mirror
//      market entry, so the lock is its only mirror-side gate. Since
//      the owner decision of 2 Dec 07:16 (event-wide suspend),
//      suspending Match Winner also sets the 'Fancy' lock (plus every
//      fancy-row lock) in the admin suspend path, so a Fancy offer on
//      an event whose Match Winner is admin-suspended is refused
//      here. The lock is re-checked at every enforcement point
//      (route, createOffer, runMatching taker + resting), so a lock
//      landing between quote and submit still refuses the bet.
//   3. snapshot market flags clear (suspended / ballRunning /
//      marketClosed — rain/dimmed overlay on the reference site);
//   4. a FRESH snapshot exists and the selection/row exists with a
//      non-null price for the requested side;
//   5. fancy: row not settled, row not ball-running;
//   6. exact price equality.
//
// A bet must never be accepted on an OLD verification result: this
// function re-reads the snapshot from the live store on EVERY call
// (the snapshot is fetched fresh below, and the price helpers re-read
// it again) — there is no cached receipt, no passed-in snapshot, and
// no way to verify against anything but the current snapshot.
//
// Synchronous and memory-only: no DB read except the paused flag (one
// indexed settings lookup, same as the maintenance_mode check the bet
// path already does) and no async work — nothing can move between
// this check and the escrow debit that follows it in createOffer.
function verifyOffer(db, liveStore, ev, market, selection, side, odds) {
  if (verifyPaused(db)) throw verificationPausedError();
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

// Resting-offer re-validation (moved from exchange.js, same rule): a
// resting offer fills only while its price still matches the fresh
// scraped rate EXACTLY. A stale, suspended, ball-running, settled or
// missing price is skipped, never filled at the old price.
//
// Bet-lock (BE-A): two extra fail-closed gates live here, so a resting
// offer can never fill after its market stops accepting bets:
//   * per-market lock — marketLockFor (same helper verifyOffer uses);
//     a locked market makes the resting offer unfillable.
//   * market-level snapshot flags — the price helpers only check
//     PER-SELECTION suspended/ballRunning, so a whole-market suspend
//     (data.suspended / ballRunning / marketClosed with the selections
//     still priced) would otherwise let a resting offer fill. The
//     taker path already checks these flags in verifyOffer; this is
//     the same check for the resting side.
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
// In-memory counters (since boot) for GET /admin/verify/health. The
// durable record is verification_log (below); the counters are the
// live view and cost no DB read on the health endpoint.
const metrics = {
  totalRequests: 0,
  totalVerified: 0,
  totalRejected: 0,
  byReason: {}, // reason_code -> count (REJECTED only)
  lastVerifiedAt: null,
  lastVerified: null,
  lastRejection: null,
  lastRejectedAt: null,
  recentRejections: [], // ring buffer, last 10 rejections
  latencies: [], // ring buffer, last 500 verification latencies (ms)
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
    // Short names are the ones the admin health endpoint serves.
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

// Durable audit record. BEST-EFFORT by design: a logging failure must
// never fail (or fake) a verification — it returns false and the caller
// carries on. The verification decision itself never depends on this
// write. `entry.result` is 'VERIFIED' | 'REJECTED' | 'PENDING'
// (PENDING = idempotency claim, updated to the final result).
function recordVerification(db, entry) {
  try {
    db.prepare(`INSERT INTO verification_log
      (id, idempotency_key, user_id, event_id, market, selection, side, odds,
       snapshot_match_key, snapshot_received_at, result, reason_code, latency_ms,
       request_fingerprint, response_status, response_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        entry.id || id('ver'),
        entry.idempotencyKey || null,
        entry.userId, entry.eventId, entry.market, entry.selection, entry.side,
        entry.odds, entry.snapshotMatchKey || null, entry.snapshotReceivedAt || null,
        entry.result, entry.reasonCode || null,
        typeof entry.latencyMs === 'number' ? entry.latencyMs : null,
        entry.requestFingerprint || null,
        entry.responseStatus != null ? entry.responseStatus : null,
        entry.responseJson != null ? entry.responseJson : null,
        entry.createdAt || nowIso(),
      );
    return true;
  } catch { return false; }
}

function updateVerificationOutcome(db, rowId, result, reasonCode, latencyMs, responseStatus, responseJson) {
  try {
    db.prepare(`UPDATE verification_log
      SET result = ?, reason_code = ?, latency_ms = ?, response_status = ?, response_json = ?
      WHERE id = ?`)
      .run(result, reasonCode || null,
        typeof latencyMs === 'number' ? latencyMs : null,
        responseStatus != null ? responseStatus : null,
        responseJson != null ? responseJson : null, rowId);
    return true;
  } catch { return false; }
}

// Idempotency: one key per user. The claim row is inserted BEFORE the
// offer is placed (result 'PENDING'); the outcome update fills it in.
// A second request with the same key replays the stored response
// (same key + same request fingerprint) or is refused as a conflict
// (same key, different request). A claim with no response yet means a
// duplicate is in flight.
function claimIdempotencyKey(db, userId, key, fingerprint, entry) {
  if (!key) return null;
  try {
    const rowId = id('ver');
    db.prepare(`INSERT INTO verification_log
      (id, idempotency_key, user_id, event_id, market, selection, side, odds,
       snapshot_match_key, snapshot_received_at, result, reason_code, latency_ms,
       request_fingerprint, response_status, response_json, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(rowId, key, userId, entry.eventId, entry.market, entry.selection,
        entry.side, entry.odds, null, null, 'PENDING', null, null,
        fingerprint, null, null, nowIso());
    return rowId;
  } catch (err) {
    // UNIQUE(user_id, idempotency_key) violated: a row already exists
    // for this key — the caller must replay / report in-flight.
    // Any OTHER failure (DB down, etc.) is NOT a conflict: return null
    // so the caller proceeds without a claim (the audit still logs
    // best-effort); a broken DB must never block a bet.
    const msg = String((err && err.message) || '');
    const code = String((err && err.code) || '');
    if (code.includes('CONSTRAINT') || msg.includes('UNIQUE constraint')) {
      return { conflict: true };
    }
    return null;
  }
}

function findReplay(db, userId, key) {
  if (!key) return null;
  try {
    return db.prepare(`SELECT * FROM verification_log
      WHERE user_id = ? AND idempotency_key = ?
      ORDER BY created_at DESC LIMIT 1`).get(userId, key) || null;
  } catch { return null; }
}

// Stable fingerprint of an offer request, so a reused idempotency key
// with a DIFFERENT request is a conflict, not a replay.
function requestFingerprint(userId, body) {
  const b = body || {};
  const raw = [
    userId, b.eventId || '', b.market || 'Match Winner', b.selection || '',
    b.side || '', Number(b.odds), Math.floor(Number(b.stake)),
  ].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32);
}

// Per-match feed status for GET /admin/verify/scraper: snapshot
// freshness, last push, parser version and seq when the scraper sends
// them (Slice 2 adds version/seq to pushes; until then they are null,
// never invented). Seq state is tracked by the live store (per
// matchKey {instanceId, lastSeq, prevSeq}); the snapshot body is only
// a fallback for pushes that predate Slice 2.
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
  isVerificationCode, verifyPaused, marketLockFor,
  verifyOffer, restingPriceIsFresh,
  noteOutcome, notePhantomRowsDropped, getMetrics,
  recordVerification, updateVerificationOutcome,
  claimIdempotencyKey, findReplay, requestFingerprint,
  verifyScraperFeed,
};
