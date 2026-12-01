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
const { normaliseTeamName, matchKeyFor } = require('./exchange');

const SNAPSHOT_PRUNE_MS = 2 * 3600 * 1000; // same 2h window as the old lazy DB prune
const EVENT_PRUNE_MS = 24 * 3600 * 1000; // live/upcoming not refreshed for a day
const FINISHED_PRUNE_MS = 7 * 24 * 3600 * 1000; // finished matches kept a week
// A synthetic (scraper-derived) live event is only as alive as its
// feed: if the scraper stops pushing it for 10 minutes, it drops out
// of the lists instead of lingering as a stale "live" match.
const SYNTHETIC_PRUNE_MS = 10 * 60 * 1000;

// Public snapshot shape — identical to the old scrapedRow() in
// server/index.js (GET /api/scraped-rates contract, see
// SCRAPED_MARKET_SHAPE.md): matchKey, home, away, receivedAt,
// ageSec (from received_at), data (the parsed snapshot body).
function publicSnapshot(row) {
  const receivedMs = new Date(row.received_at).getTime();
  return {
    matchKey: row.match_key, home: row.home, away: row.away,
    receivedAt: row.received_at,
    ageSec: Math.max(0, Math.floor((Date.now() - receivedMs) / 1000)),
    data: row.data,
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
  //   received_at, updated_at }
  const snapshots = new Map();
  // eventId (cbz-*) -> served-shape event + _fancy, _marketOverrides,
  //   _updatedAt internals.
  const events = new Map();

  function pruneSnapshots() {
    const cutoff = Date.now() - SNAPSHOT_PRUNE_MS;
    for (const [key, row] of snapshots) {
      if (new Date(row.updated_at).getTime() < cutoff) snapshots.delete(key);
    }
  }

  function pruneEvents() {
    const now = Date.now();
    for (const [id, ev] of events) {
      const age = now - new Date(ev._updatedAt || 0).getTime();
      if (ev.synthetic && age > SYNTHETIC_PRUNE_MS) { events.delete(id); continue; }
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
    ingestSnapshot(body) {
      const matchKey = String(body.matchKey || '').trim().toLowerCase();
      const now = new Date().toISOString();
      const row = {
        match_key: matchKey,
        home: String(body.home).trim(),
        away: String(body.away).trim(),
        snapshot: JSON.stringify(body),
        data: body,
        received_at: now,
        updated_at: now,
      };
      snapshots.set(matchKey, row);
      // SYNTHETIC LIVE EVENT (1 Dec 2026 outage recovery): a fresh
      // scraped snapshot is itself proof the match is live on the
      // reference site. When the Crex feed is down (Railway egress
      // blocked, poll failing) the mirror would otherwise be empty and
      // the site would show NO matches at all. So a snapshot whose
      // teams match NO mirror event at all (any status) creates a
      // minimal live event — listed with its live rates, never
      // invented: teams + league/venue come from the snapshot itself.
      // It is LISTING-ONLY: betting stays gated to cbz-* events
      // (validateOfferInput), because a match Crex never reports can
      // only be settled by an admin. The moment the Crex poller
      // reports the real event, upsertEvent() deletes the synthetic
      // (same teams). The synthetic expires 10 min after its last
      // snapshot (see pruneEvents).
      const hasMirrorEvent = [...events.values()].some((ev) => {
        const eh = normaliseTeamName(ev.home);
        const ea = normaliseTeamName(ev.away);
        const h = normaliseTeamName(row.home);
        const a = normaliseTeamName(row.away);
        return (eh === h && ea === a) || (eh === a && ea === h);
      });
      if (!hasMirrorEvent) {
        const synthetic = {
          id: `scraped-${matchKey}`,
          sport: 'cricket',
          league: (typeof body.league === 'string' && body.league) ? body.league : null,
          home: row.home, away: row.away,
          startTime: now,
          status: 'live',
          result: null,
          markets: [],
          real: true, simulated: false, live: true,
          synthetic: true, source: 'scraper',
          score: null, statusText: null, matchFormat: null, matchDesc: null,
          venue: (typeof body.venue === 'string' && body.venue) ? body.venue : null,
          crr: null, target: null, needsRuns: null, dayNumber: null,
          inningsLabel: null, overNumber: null,
          innings: null, liveDetail: null,
          homeFlagKey: null, awayFlagKey: null,
        };
        this.upsertEvent(synthetic, null);
      } else {
        // Refresh the synthetic's heartbeat when its snapshot re-pushes.
        const existing = events.get(`scraped-${matchKey}`);
        if (existing) existing._updatedAt = now;
      }
      return publicSnapshot(row);
    },

    // Latest snapshot per match, newest first (GET /api/scraped-rates
    // shape). Prunes >2h rows lazily, like the old DB prune.
    latestSnapshots() {
      pruneSnapshots();
      return [...snapshots.values()]
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
        .map(publicSnapshot);
    },

    getSnapshot(matchKey) {
      pruneSnapshots();
      const row = snapshots.get(String(matchKey || '').toLowerCase());
      return row ? publicSnapshot(row) : null;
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
      const h = normaliseTeamName(home);
      const a = normaliseTeamName(away);
      const key = matchKeyFor(home, away);
      for (const row of rows) {
        if (row.match_key === key) return row;
      }
      for (const row of rows) {
        const sh = normaliseTeamName(row.home);
        const sa = normaliseTeamName(row.away);
        if (!sh || !sa) continue;
        if ((sh === h && sa === a) || (sh === a && sa === h)) return row;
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
    // Synthetic live events are derived from snapshots, so they go
    // away with the snapshots that created them.
    clearSnapshots() {
      snapshots.clear();
      for (const [id, ev] of events) {
        if (ev.synthetic) events.delete(id);
      }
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

    // ------------------------------------------------------------- events
    // Insert/replace one event (served shape) from the Crex poller.
    // `fancy` is the poller's per-event fancy-market state (kept
    // between polls, never served). Admin market overrides survive the
    // rebuild and are re-applied to the new markets list.
    upsertEvent(ev, fancy) {
      const prev = events.get(ev.id);
      const overrides = prev ? (prev._marketOverrides || {}) : {};
      // DEDUP (synthetic fallback): when the Crex poller reports the
      // REAL event for a match we were listing synthetically, the
      // synthetic drops out — one listing per match, the real one.
      if (ev.id.startsWith('cbz-')) {
        const h = normaliseTeamName(ev.home);
        const a = normaliseTeamName(ev.away);
        for (const [id, other] of events) {
          if (!other.synthetic) continue;
          const oh = normaliseTeamName(other.home);
          const oa = normaliseTeamName(other.away);
          if ((oh === h && oa === a) || (oh === a && oa === h)) events.delete(id);
        }
      }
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
    // either order). Scraped-only rows get no live match.
    eventForScrapedRow(row) {
      const h = normaliseTeamName(row.home);
      const a = normaliseTeamName(row.away);
      if (!h || !a) return null;
      for (const ev of this.liveEvents()) {
        const eh = normaliseTeamName(ev.home);
        const ea = normaliseTeamName(ev.away);
        if ((eh === h && ea === a) || (eh === a && ea === h)) return ev;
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

module.exports = { createLiveStore, publicSnapshot, publicEvent };
