'use strict';
// ===========================================================================
// liveStore.js — IN-MEMORY live data store.
//
// OWNER'S RULE (1 Dec 2026, voice call — Turso/live split): live match
// data goes STRAIGHT from the live feeds to the site, NEVER through
// Turso/DB. A Turso round-trip is too slow, and (1 Dec 2026 outage) a
// slow or hung remote DB turns every live endpoint into a ~30s hang:
// the sync DB facade blocks the whole Node event loop while it waits
// for the worker, so one slow query freezes the entire server.
//
// What lives HERE (memory only, rebuilt from the live feeds on boot):
//   * scraped snapshots — full-market snapshots POSTed by the owner's PC
//     scraper (reference site wbhbhks5x3.xyz: ALL rates A to Z — match
//     rates, fancy rates, ball-by-ball betting data). Never persisted.
//   * events mirror — Crex fixtures/scores/live detail (score, which
//     country's match, ball-by-ball SCORE data — NEVER rates; Crex has
//     no odds and its own `R` field is never read). Rebuilt by the Crex
//     poller every 30 s; a failed poll keeps serving the last-known
//     mirror instead of hanging or wiping the lists.
//
// What stays in TURSO (durable, see server/db.js): users (incl. scrypt
// password hashes, never plaintext), bets / exchange_offers /
// exchange_pairs, transactions (deposits, withdrawals, balance
// history), commission_entries, settlements, admin_settings,
// admin_audit_log. Turso writes happen ONLY as part of the bet /
// account / admin lifecycle — place a bet, settle a match, top up,
// correct a bet. NO background polling writes, NO live-data writes.
//
// The mirror also carries per-event admin market overrides
// (suspend/resume): the poller rebuilds the market list every tick,
// and the override is re-applied on top, so an admin suspension is
// never silently overwritten by the next poll (the old DB code had
// exactly that bug — marketsForReal() rebuilds every market 'open').
// ===========================================================================
const { normaliseTeamName, matchKeyFor, teamsEqual, normaliseMarketFlags } = require('./verifyService');

const SNAPSHOT_PRUNE_MS = 2 * 3600 * 1000; // same 2h window as the old lazy DB prune
const EVENT_PRUNE_MS = 24 * 3600 * 1000; // live/upcoming not refreshed for a day
const FINISHED_PRUNE_MS = 7 * 24 * 3600 * 1000; // finished matches kept a week

// Bet-lock (BE-B, 2 Dec 2026) — market lock state. Live lock state is
// IN MEMORY ONLY (this store); the DB table market_lock_history
// (server/db.js) is audit/history only, never read by the bet path.
//   * lock key: `${matchKey}\0${market}` — market is 'Match Winner'
//     or a fancy row's verbatim name.
//   * source: 'admin' | 'source-loss' | 'manual'.
//   * FAIL-CLOSED precedence: an 'admin' lock always wins (an admin
//     suspension is never silently replaced by a source-loss lock, and
//     a source-loss recovery never clears an admin lock). A
//     non-admin set only places/refreshes a lock when no lock exists
//     or the existing lock has the same source. A clear only clears a
//     lock whose source matches the requested source — an admin resume
//     must NOT re-enable a market whose feed is still down, and a
//     feed recovery must NOT lift an admin suspension.
//   * setMarketLock / clearMarketLock return { changed, lock }:
//     `changed` is true only when the lock map actually changed (so
//     the caller — server/index.js — broadcasts + writes history
//     only on real transitions); `lock` is the lock record now in
//     effect (set) or the removed record (clear), or null.
const STALE_LOCK_AGE_SEC = 60; // same 60s freshness bound as CBVS
const LOCK_HISTORY_CAP = 200;

// Public snapshot shape — identical to the old scrapedRow() in
// server/index.js (GET /api/scraped-rates contract, see
// SCRAPED_MARKET_SHAPE.md): matchKey, home, away, receivedAt,
// ageSec (from received_at), data (the parsed snapshot body).
// Slice 2 adds top-level seq / instanceId / version / marketFlags so
// readers need not dig into `data` for them (they are also present
// inside `data`, since the scraper sends them top-level in the body).
function publicSnapshot(row) {
  const receivedMs = new Date(row.received_at).getTime();
  return {
    matchKey: row.match_key, home: row.home, away: row.away,
    receivedAt: row.received_at,
    ageSec: Math.max(0, Math.floor((Date.now() - receivedMs) / 1000)),
    seq: typeof row.seq === 'number' ? row.seq : null,
    instanceId: typeof row.instanceId === 'string' ? row.instanceId : null,
    version: typeof row.version === 'string' ? row.version : null,
    marketFlags: row.marketFlags || null,
    data: row.data,
  };
}

// Public flags-heartbeat entry shape (POST /api/scraped-flags).
function publicFlagsEntry(entry) {
  return {
    matchKey: entry.matchKey, home: entry.home, away: entry.away,
    marketFlags: entry.marketFlags,
    startMs: entry.startMs ?? null,
    instanceId: entry.instanceId ?? null,
    version: entry.version ?? null,
    receivedAt: entry.receivedAt,
  };
}

// Served event shape — identical to eventRow() in server/index.js.
// Internal fields are `_`-prefixed and stripped by publicEvent().
function publicEvent(ev) {
  if (!ev) return null;
  const out = {};
  for (const [k, v] of Object.entries(ev)) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

function createLiveStore() {
  // matchKey (slug) -> { match_key, home, away, snapshot, data,
  //   received_at, updated_at, seq, instanceId, version, marketFlags }
  const snapshots = new Map();
  // Slice 2 — per-match scraper ordering state:
  // matchKey -> { instanceId, lastSeq, prevSeq, updatedAt }.
  // A push with seq <= lastSeq from the SAME instanceId is stale and
  // must never overwrite a newer snapshot; a different instanceId
  // resets the baseline. Pruned with the snapshot (~2h).
  const seqState = new Map();
  // Slice 2 — market flags (F/B/P gate) per match:
  // matchKey -> { matchKey, home, away, marketFlags, startMs,
  //   instanceId, version, receivedAt }. Fed by snapshot pushes that
  // carry marketFlags AND by the POST /api/scraped-flags heartbeat.
  // Pruned after ~2h without refresh, same window as snapshots.
  const flags = new Map();
  // eventId (cbz-*) -> served-shape event + _fancy, _marketOverrides,
  //   _updatedAt internals.
  const events = new Map();
  // Bet-lock (BE-B) — market locks, in memory only:
  //   locks: `${matchKey}\0${market}` -> { matchKey, eventId, market,
  //     locked: true, reason, source, lockedAt }
  //   lockHistory: newest-first [{ matchKey, eventId, market,
  //     action: 'lock'|'unlock', reason, source, at }], capped at 200.
  const locks = new Map();
  const lockHistory = [];

  function lockKeyFor(matchKey, market) {
    return `${String(matchKey || '').toLowerCase()}\u0000${String(market || '')}`;
  }

  function resolveEventIdForLock(matchKey, eventId) {
    if (eventId) return eventId;
    const row = snapshots.get(String(matchKey || '').toLowerCase());
    if (!row) return null;
    // Same team-name match as eventForScrapedRow below (mirror live
    // events only — scraped-only rows get no event).
    for (const ev of events.values()) {
      if (ev.status !== 'live') continue;
      if ((teamsEqual(ev.home, row.home) && teamsEqual(ev.away, row.away))
        || (teamsEqual(ev.home, row.away) && teamsEqual(ev.away, row.home))) return ev.id;
    }
    return null;
  }

  function recordLockHistory(entry) {
    lockHistory.unshift(entry);
    if (lockHistory.length > LOCK_HISTORY_CAP) lockHistory.length = LOCK_HISTORY_CAP;
  }

  function pruneSnapshots() {
    const cutoff = Date.now() - SNAPSHOT_PRUNE_MS;
    for (const [key, row] of snapshots) {
      if (new Date(row.updated_at).getTime() < cutoff) {
        snapshots.delete(key);
        seqState.delete(key); // ordering baseline dies with the snapshot
      }
    }
    for (const [key, entry] of flags) {
      if (new Date(entry.receivedAt).getTime() < cutoff) flags.delete(key);
    }
  }

  // Public snapshot for one row, with flags merged in: a heartbeat-only
  // flags record still shows on the snapshot entry (and vice versa —
  // a snapshot-carried flags object is also the flags record).
  function toPublic(row) {
    const out = publicSnapshot(row);
    const entry = flags.get(row.match_key);
    if (!out.marketFlags && entry) out.marketFlags = entry.marketFlags;
    if (!out.version && entry && entry.version) out.version = entry.version;
    if (!out.instanceId && entry && entry.instanceId) out.instanceId = entry.instanceId;
    return out;
  }

  function pruneEvents() {
    const now = Date.now();
    for (const [id, ev] of events) {
      const age = now - new Date(ev._updatedAt || 0).getTime();
      if (ev.status === 'finished' ? age > FINISHED_PRUNE_MS : age > EVENT_PRUNE_MS) {
        events.delete(id);
      }
    }
  }

  return {
    // ---------------------------------------------------------- snapshots
    // Store a validated snapshot body (POST /api/scraped-rates). Returns
    // the stored row in PUBLIC shape (for the WebSocket broadcast).
    // Memory only — no DB write anywhere in this path.
    // Slice 2: records the push's seq ordering state and its
    // marketFlags/version alongside the snapshot. Callers MUST run
    // checkSeq() first and refuse stale pushes (409) before calling
    // this — ingest itself never overwrites with a stale push.
    ingestSnapshot(body) {
      const matchKey = String(body.matchKey || '').trim().toLowerCase();
      const now = new Date().toISOString();
      const seq = typeof body.seq === 'number' ? body.seq : null;
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId : null;
      const version = typeof body.version === 'string' ? body.version : null;
      const marketFlags = normaliseMarketFlags(body.marketFlags);
      if (seq !== null) {
        const prev = seqState.get(matchKey);
        seqState.set(matchKey, {
          instanceId: instanceId ?? (prev ? prev.instanceId : null),
          lastSeq: seq,
          prevSeq: prev ? prev.lastSeq : null,
          updatedAt: now,
        });
      }
      const row = {
        match_key: matchKey,
        home: String(body.home).trim(),
        away: String(body.away).trim(),
        snapshot: JSON.stringify(body),
        data: body,
        received_at: now,
        updated_at: now,
        seq, instanceId, version, marketFlags,
      };
      snapshots.set(matchKey, row);
      if (marketFlags) {
        flags.set(matchKey, {
          matchKey, home: row.home, away: row.away, marketFlags,
          startMs: typeof body.startMs === 'number' ? body.startMs : null,
          instanceId, version, receivedAt: now,
        });
      }
      // NO SYNTHETIC EVENT (owner 1 Dec 06:05/06:06 — LIVE badge/listing
      // only on Crex-live; scraped-only rows never earn a listing or a
      // live mark). An earlier version created a minimal live event here
      // (scraped-<matchKey>, status 'live') as outage recovery when the
      // Crex poll was failing; that made non-Crex matches show up in
      // "Live Now" with a LIVE badge. Removed: a snapshot whose teams
      // match no mirror event stays a snapshot only — it is served by
      // GET /api/scraped-rates and the WebSocket broadcast, but it
      // never becomes an event, never passes the live-all gate
      // (eventForScrapedRow matches mirror events only), and never
      // earns a LIVE badge anywhere.
      return toPublic(row);
    },

    // Slice 2 — seq ordering gate. Returns { ok: true } when the push
    // may proceed, or { ok: false, lastSeq } when it is stale/duplicate
    // (seq <= lastSeq from the SAME instanceId). A push with no seq is
    // unordered (pre-Slice-2 scraper) and always accepted. A different
    // instanceId resets the baseline. Missing instanceId on either side
    // counts as the same instance (cannot prove a restart happened).
    checkSeq(matchKey, seq, instanceId) {
      if (seq === undefined || seq === null) return { ok: true, lastSeq: null };
      const state = seqState.get(String(matchKey || '').toLowerCase());
      if (!state) return { ok: true, lastSeq: null };
      const bothKnown = state.instanceId != null && instanceId != null;
      const sameInstance = !bothKnown || state.instanceId === instanceId;
      if (sameInstance && seq <= state.lastSeq) {
        return { ok: false, lastSeq: state.lastSeq };
      }
      return { ok: true, lastSeq: state.lastSeq };
    },

    // Slice 2 — ordering state for one match (GET /admin/verify/scraper
    // display), or null when no sequenced push has been recorded.
    seqStateFor(matchKey) {
      pruneSnapshots();
      const state = seqState.get(String(matchKey || '').toLowerCase());
      return state ? { ...state } : null;
    },

    // Slice 2 — store a flags heartbeat (POST /api/scraped-flags).
    // Returns the stored entry in public shape. No WS broadcast: flags
    // change rarely and the next /sports/events poll picks them up.
    ingestFlags(body) {
      const matchKey = String(body.matchKey || '').trim().toLowerCase();
      const now = new Date().toISOString();
      const entry = {
        matchKey,
        home: String(body.home).trim(),
        away: String(body.away).trim(),
        marketFlags: normaliseMarketFlags(body.marketFlags),
        startMs: typeof body.startMs === 'number' ? body.startMs : null,
        instanceId: typeof body.instanceId === 'string' ? body.instanceId : null,
        version: typeof body.version === 'string' ? body.version : null,
        receivedAt: now,
      };
      flags.set(matchKey, entry);
      return publicFlagsEntry(entry);
    },

    // Slice 2 — flags record for one match, or null when unobserved.
    flagsForMatchKey(matchKey) {
      pruneSnapshots();
      const entry = flags.get(String(matchKey || '').toLowerCase());
      return entry ? publicFlagsEntry(entry) : null;
    },

    // Slice 2 — the stored flags object for a Crex event's teams, or
    // null when unobserved. Joins with the EXISTING slug logic: the
    // matchKey derived from the team names first, then the snapshot
    // row's matchKey (same two rules as findRowForEvent), then a
    // snapshot-carried flags object as a last resort. A heartbeat-only
    // match (no snapshot yet) still resolves via its matchKey.
    // 1 Dec 2026 — third rule: scan the flags entries themselves and
    // compare team names canonically (teamsEqual). The reference site
    // and Crex spell teams differently ("Renegades W" vs "Renegades
    // Women", "Warriors" vs "Warriorz", "England Lions" vs "England
    // A"), so the slug rule misses real matches and their flags never
    // land on the event. Never invents flags: an entry only matches
    // when its stored teams canonically equal the event's teams.
    flagsForEvent(home, away) {
      pruneSnapshots();
      const key = matchKeyFor(home, away);
      let entry = flags.get(key) || null;
      let row = null;
      if (!entry) {
        row = this.findRowForEvent(home, away);
        if (row) entry = flags.get(row.match_key) || null;
      }
      if (entry) return entry.marketFlags;
      if (!row) row = this.findRowForEvent(home, away);
      if (row) return row.marketFlags || null;
      for (const cand of flags.values()) {
        if (!cand || !cand.home || !cand.away) continue;
        if ((teamsEqual(cand.home, home) && teamsEqual(cand.away, away))
          || (teamsEqual(cand.home, away) && teamsEqual(cand.away, home))) {
          return cand.marketFlags;
        }
      }
      return null;
    },

    // Latest snapshot per match, newest first (GET /api/scraped-rates
    // shape). Prunes >2h rows lazily, like the old DB prune.
    latestSnapshots() {
      pruneSnapshots();
      return [...snapshots.values()]
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
        .map(toPublic);
    },

    getSnapshot(matchKey) {
      pruneSnapshots();
      const row = snapshots.get(String(matchKey || '').toLowerCase());
      return row ? toPublic(row) : null;
    },

    // Freshest-first matching (same two rules as the old
    // exchange.findScrapedRowForEvent: matchKey slug, then team names in
    // either order). Returns the stored ROW (not the public shape).
    findRowForEvent(home, away) {
      pruneSnapshots();
      const rows = [...snapshots.values()]
        .sort((a, b) => {
          const byReceived = new Date(b.received_at) - new Date(a.received_at);
          return byReceived !== 0 ? byReceived : 0;
        });
      const key = matchKeyFor(home, away);
      for (const row of rows) {
        if (row.match_key === key) return row;
      }
      for (const row of rows) {
        // Canonical team comparison (1 Dec 2026): "Renegades W" =
        // "Renegades Women", "Warriors" = "Warriorz", "England Lions"
        // = "England A" — exact normalised equality misses these.
        if (teamsEqual(row.home, home) && teamsEqual(row.away, away)) return row;
        if (teamsEqual(row.home, away) && teamsEqual(row.away, home)) return row;
      }
      return null;
    },

    // Parsed snapshot for an event, or null (same semantics as the old
    // exchange.scrapedSnapshotForEvent: { row, data, ageSec }).
    snapshotForEvent(home, away) {
      const row = this.findRowForEvent(home, away);
      if (!row) return null;
      const ageSec = (Date.now() - new Date(row.received_at).getTime()) / 1000;
      return { row, data: row.data, ageSec };
    },

    // Test helper (replaces `DELETE FROM scraped_rates` in tests).
    clearSnapshots() {
      snapshots.clear();
      seqState.clear();
      flags.clear();
    },

    // TEST-ONLY hook: backdate a stored snapshot's received/updated
    // timestamps (lets tests exercise the freshness/prune rules
    // without waiting hours). No production path uses it.
    _setReceivedAt(matchKey, iso) {
      const row = snapshots.get(String(matchKey || '').toLowerCase());
      if (!row) return false;
      row.received_at = iso;
      row.updated_at = iso;
      return true;
    },

    // TEST-ONLY hook: backdate a stored flags entry's receivedAt
    // (lets tests exercise the ~2h flags prune without waiting).
    _setFlagsReceivedAt(matchKey, iso) {
      const entry = flags.get(String(matchKey || '').toLowerCase());
      if (!entry) return false;
      entry.receivedAt = iso;
      return true;
    },

    // ------------------------------------------------------- market locks
    // Bet-lock (BE-B, 2 Dec 2026) — exact API the bet-path agent
    // (BE-A) codes against. Live state only; history is audit-only.
    //
    // setMarketLock(matchKey, market, { reason, source, eventId }):
    //   places (or refreshes, same source) the lock. An 'admin' lock
    //   always wins; a non-admin set never overwrites an 'admin' lock
    //   (returns { changed: false, lock: <existing> }). Returns
    //   { changed, lock } where lock is the record now in effect.
    setMarketLock(matchKey, market, opts = {}) {
      const key = String(matchKey || '').trim().toLowerCase();
      const mkt = String(market || '');
      if (!key || !mkt) return { changed: false, lock: null };
      const source = opts.source || 'manual';
      const reason = typeof opts.reason === 'string' ? opts.reason : null;
      const lk = lockKeyFor(key, mkt);
      const existing = locks.get(lk) || null;
      if (existing && existing.source === 'admin' && source !== 'admin') {
        return { changed: false, lock: { ...existing } };
      }
      // Idempotency: the same lock (same source, same reason) is a
      // no-op — otherwise every 10s staleness sweep would re-record
      // and re-broadcast a lock that never changed. A different reason
      // from the same source IS a change (e.g. SOURCE_STALE ->
      // BALL_RUNNING when the fresh snapshot reports the flag).
      if (existing && existing.source === source && existing.reason === reason) {
        return { changed: false, lock: { ...existing } };
      }
      const at = new Date().toISOString();
      const lock = {
        matchKey: key, eventId: resolveEventIdForLock(key, opts.eventId || null),
        market: mkt, locked: true, reason, source, lockedAt: at,
      };
      locks.set(lk, lock);
      recordLockHistory({
        matchKey: key, eventId: lock.eventId, market: mkt,
        action: 'lock', reason, source, at,
      });
      return { changed: true, lock: { ...lock } };
    },

    // clearMarketLock(matchKey, market, { source }): clears the lock
    // ONLY when its source matches the requested source (an admin
    // resume never lifts a source-loss lock and vice versa). When no
    // source is given, any lock is cleared. Returns { changed, lock }
    // where lock is the removed record (or the still-present record
    // when the clear was refused, or null when nothing was locked).
    clearMarketLock(matchKey, market, opts = {}) {
      const lk = lockKeyFor(matchKey, market);
      const existing = locks.get(lk) || null;
      if (!existing) return { changed: false, lock: null };
      if (opts.source && existing.source !== opts.source) {
        return { changed: false, lock: { ...existing } };
      }
      locks.delete(lk);
      const at = new Date().toISOString();
      recordLockHistory({
        matchKey: existing.matchKey, eventId: existing.eventId,
        market: existing.market, action: 'unlock',
        reason: existing.reason, source: opts.source || existing.source, at,
      });
      return { changed: true, lock: { ...existing } };
    },

    isMarketLocked(matchKey, market) {
      return locks.has(lockKeyFor(matchKey, market));
    },

    getMarketLock(matchKey, market) {
      const lock = locks.get(lockKeyFor(matchKey, market));
      return lock ? { ...lock } : null;
    },

    // Newest-first lock/unlock history (cap 200, see LOCK_HISTORY_CAP).
    getLockHistory(limit) {
      const n = limit === undefined || limit === null
        ? LOCK_HISTORY_CAP : Math.max(0, Math.floor(limit));
      return lockHistory.slice(0, n).map((e) => ({ ...e }));
    },

    // All currently-locked markets (newest lock first), for the admin
    // /admin/verify/market-locks endpoint.
    getCurrentLocks() {
      return [...locks.values()]
        .sort((a, b) => (a.lockedAt < b.lockedAt ? 1 : -1))
        .map((l) => ({ ...l }));
    },

    // Markets a match can carry, from its latest snapshot: 'Match
    // Winner' plus every fancy row name. A match with no snapshot
    // still has 'Match Winner' (admin locks pre-date the first push).
    marketsForMatch(matchKey) {
      const row = snapshots.get(String(matchKey || '').toLowerCase());
      const out = ['Match Winner'];
      const fancy = row && row.data && Array.isArray(row.data.fancy) ? row.data.fancy : [];
      for (const r of fancy) {
        if (r && typeof r.name === 'string' && r.name && !out.includes(r.name)) out.push(r.name);
      }
      return out;
    },

    // Lock every market of one match with the same reason/source
    // (stale feed / reconnect: the whole match is unverified).
    // Returns the transitions that actually changed, each
    // { matchKey, eventId, market, locked: true, reason, source, at }
    // (the caller broadcasts them + writes the DB history row).
    lockAllMarkets(matchKey, opts = {}) {
      const key = String(matchKey || '').trim().toLowerCase();
      const transitions = [];
      for (const market of this.marketsForMatch(key)) {
        const r = this.setMarketLock(key, market, opts);
        if (r.changed && r.lock) {
          transitions.push({
            matchKey: key, eventId: r.lock.eventId, market,
            locked: true, reason: r.lock.reason, source: r.lock.source,
            at: r.lock.lockedAt,
          });
        }
      }
      return transitions;
    },

    // Clear every lock for one match whose source matches (admin
    // resume of an EVENT-WIDE suspend, owner 2 Dec 07:16: suspending
    // Match Winner locks the whole event, so resuming it must clear
    // the Fancy lock and every fancy-row lock the suspend set — not
    // just 'Match Winner'. Locks the current snapshot no longer names
    // (a fancy row the scraper dropped while suspended) are cleared
    // too — the loop walks the lock map, not the snapshot. A
    // non-matching source is never cleared (an admin resume never
    // lifts a source-loss lock). Returns the transitions that actually
    // changed, each { matchKey, eventId, market, locked: false,
    // reason, source, at } (the caller broadcasts them + writes the
    // DB history row).
    clearLocksForMatch(matchKey, opts = {}) {
      const key = String(matchKey || '').trim().toLowerCase();
      if (!key) return [];
      const transitions = [];
      for (const lock of [...locks.values()]) {
        if (lock.matchKey !== key) continue;
        if (opts.source && lock.source !== opts.source) continue;
        const r = this.clearMarketLock(key, lock.market, opts);
        if (r.changed && r.lock) {
          transitions.push({
            matchKey: key, eventId: r.lock.eventId, market: lock.market,
            locked: false, reason: r.lock.reason,
            source: opts.source || r.lock.source, at: new Date().toISOString(),
          });
        }
      }
      return transitions;
    },

    // Per-match market status for admin / WS use: one entry per match
    // that has a snapshot OR a lock, with every market's lock state.
    // { matchKey, eventId, markets: [{ market, locked, reason,
    //   source, lockedAt }] } — `reason`/`source`/`lockedAt` are null
    // when the market is open.
    getMarketStatus() {
      pruneSnapshots();
      const keys = new Set([...snapshots.keys()]);
      for (const lock of locks.values()) keys.add(lock.matchKey);
      const out = [];
      for (const key of [...keys].sort()) {
        const row = snapshots.get(key) || null;
        let eventId = null;
        if (row) {
          const ev = this.eventForScrapedRow(row);
          eventId = ev ? ev.id : null;
        }
        const markets = [];
        const seen = new Set();
        for (const market of this.marketsForMatch(key)) {
          seen.add(market);
          const lock = locks.get(lockKeyFor(key, market)) || null;
          if (lock && !eventId) eventId = lock.eventId;
          markets.push({
            market, locked: Boolean(lock),
            reason: lock ? lock.reason : null,
            source: lock ? lock.source : null,
            lockedAt: lock ? lock.lockedAt : null,
          });
        }
        // Locks for markets the snapshot no longer names (e.g. a fancy
        // row the scraper dropped while suspended) still report.
        for (const lock of locks.values()) {
          if (lock.matchKey !== key || seen.has(lock.market)) continue;
          seen.add(lock.market);
          if (!eventId) eventId = lock.eventId;
          markets.push({
            market: lock.market, locked: true,
            reason: lock.reason, source: lock.source, lockedAt: lock.lockedAt,
          });
        }
        out.push({ matchKey: key, eventId, markets });
      }
      return out;
    },

    // Staleness sweep (§4 fail-closed): every match whose snapshot is
    // older than STALE_LOCK_AGE_SEC (60s) gets ALL its markets locked
    // with reason SOURCE_STALE, source 'source-loss'. Only the
    // affected match is suspended, never the whole feed. Returns the
    // transitions that actually changed (caller broadcasts + writes
    // history). Pure store op — no broadcast / DB write in here.
    sweepStaleLocks(nowMs) {
      pruneSnapshots();
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      const transitions = [];
      for (const row of snapshots.values()) {
        const ageSec = (now - new Date(row.received_at).getTime()) / 1000;
        if (ageSec <= STALE_LOCK_AGE_SEC) continue;
        transitions.push(...this.lockAllMarkets(row.match_key, {
          reason: 'SOURCE_STALE', source: 'source-loss',
        }));
      }
      return transitions;
    },

    // Test helper: drop all lock state (lets HTTP tests start clean
    // without rebuilding the store).
    clearLocks() {
      locks.clear();
      lockHistory.length = 0;
    },

    // ------------------------------------------------------------- events
    // Insert/replace one event (served shape) from the Crex poller.
    // `fancy` is the poller's per-event fancy-market state (kept
    // between polls, never served). Admin market overrides survive the
    // rebuild and are re-applied to the new markets list.
    upsertEvent(ev, fancy) {
      const prev = events.get(ev.id);
      const overrides = prev ? (prev._marketOverrides || {}) : {};
      const markets = Array.isArray(ev.markets) ? ev.markets.map((m) => {
        if (!m || typeof m.name !== 'string') return m;
        const override = overrides[m.name];
        // An override only ever suspends/resumes an OPEN market — a
        // settled market stays settled, never resurrected by the poller.
        if (override && (m.status === 'open' || m.status === 'suspended')) {
          return { ...m, status: override };
        }
        return m;
      }) : ev.markets;
      const stored = {
        ...ev, markets,
        _fancy: fancy !== undefined ? fancy : (prev ? prev._fancy : null),
        _marketOverrides: overrides,
        _updatedAt: new Date().toISOString(),
      };
      events.set(ev.id, stored);
      return stored;
    },

    getEvent(id) {
      return events.get(id) || null;
    },

    // All events, oldest start first (GET /sports/events shape, before
    // the listing gate). Finished matches are included — the caller
    // applies the gate.
    allEvents() {
      pruneEvents();
      return [...events.values()].sort((a, b) =>
        String(a.startTime || '').localeCompare(String(b.startTime || '')));
    },

    liveEvents() {
      return this.allEvents().filter((ev) => ev.status === 'live');
    },

    // The live Crex match for a scraped snapshot row (by team names,
    // either order). Scraped-only rows get no live match. Canonical
    // team comparison (1 Dec 2026): "Renegades W" = "Renegades Women",
    // "Warriors" = "Warriorz", "England Lions" = "England A".
    eventForScrapedRow(row) {
      const h = normaliseTeamName(row.home);
      const a = normaliseTeamName(row.away);
      if (!h || !a) return null;
      for (const ev of this.liveEvents()) {
        if ((teamsEqual(ev.home, row.home) && teamsEqual(ev.away, row.away))
          || (teamsEqual(ev.home, row.away) && teamsEqual(ev.away, row.home))) return ev;
      }
      return null;
    },

    // Admin suspend/resume of one market on one event. The override is
    // stored on the mirror entry and re-applied on every poll rebuild.
    // Returns the updated market, or null when the event/market is
    // missing or the market is settled (a settled market can never be
    // resumed).
    setMarketStatus(eventId, marketName, status) {
      const ev = events.get(eventId);
      if (!ev) return null;
      const markets = Array.isArray(ev.markets) ? ev.markets : [];
      const mkt = markets.find((m) => m && m.name === marketName);
      if (!mkt) return null;
      if (status === 'open' && mkt.status === 'settled') return null;
      mkt.status = status;
      ev._marketOverrides[marketName] = status;
      ev._updatedAt = new Date().toISOString();
      return { eventId, market: mkt.name, status: mkt.status };
    },

    // Mark an event finished with its result (settlement path). The
    // entry stays in the mirror (reports + history need it).
    markFinished(eventId, result) {
      const ev = events.get(eventId);
      if (!ev) return null;
      ev.status = 'finished';
      ev.live = false;
      if (result !== undefined) ev.result = result;
      ev._updatedAt = new Date().toISOString();
      return ev;
    },

    // Served shape for one stored event (internals stripped), or null.
    publicEvent,

    // Test/introspection helpers.
    _snapshotCount() { return snapshots.size; },
    _eventCount() { return events.size; },
    _fancyFor(eventId) {
      const ev = events.get(eventId);
      return ev ? ev._fancy : null;
    },
  };
}

module.exports = { createLiveStore, publicSnapshot, publicFlagsEntry, publicEvent };
