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
