'use strict';
// ===========================================================================
// settings.js — cached admin_settings reads.
//
// SPEED FIX (1 Dec 2026): every admin_settings read was a synchronous
// Turso round-trip through the sync DB facade, and the facade BLOCKS the
// whole Node event loop while it waits (Atomics.wait). getSettings()
// alone issued 10 sequential queries, so one admin-panel load or one
// offer validation paid ~10 round-trips (~100-300ms each to Turso) and
// every other request — including the pure in-memory /sports/events —
// queued behind those blocks for seconds (30s when a query stalled).
// Local reproduction proved it: same code against a local SQLite file
// answers /sports/events in ~1ms and /admin/matches in ~100ms, while
// live (Turso) they took 1.7-30s and 5.2s.
//
// Settings change rarely (admin writes), so they are cached in memory:
// one bulk SELECT loads all of them, then reads are free for 5s.
// Every app write path invalidates the cache immediately, so an admin
// change (incl. verify suspend/resume) takes effect on the very next
// read — never a stale window in production.
//
// DELIBERATE EXCEPTION — verifyPaused() in server/verifyService.js
// does NOT use this cache: it is the fail-closed bet gate, and a test
// (tests/cbvs-slice4.test.js) writes verify_paused directly to the DB
// and expects the next offer to refuse at once. One direct read per
// verification is cheap and always correct; everything else goes
// through this cache.
// ===========================================================================

const SETTING_DEFAULTS = {
  commission_pct: 0, min_stake: 10, max_stake: 100000,
  site_max_stake: 100000, maintenance_mode: 0, announcement: '',
  commission_ceiling: 50, liability_ceiling: 500000, site_max_win: 500000,
  verify_paused: 0, exchange_commission_pct: 0,
};

const TTL_MS = 5000;
let cache = null; // { values: {key: rawString}, loadedAt: number }

function loadAll(db) {
  const values = { ...SETTING_DEFAULTS };
  try {
    for (const row of db.prepare('SELECT key, value FROM admin_settings').all()) {
      if (row && typeof row.key === 'string') values[row.key] = row.value;
    }
  } catch {
    // A dead DB falls back to defaults, exactly like the old per-key
    // reads did (they caught and returned the default).
  }
  cache = { values, loadedAt: Date.now() };
  return values;
}

function ensureCache(db) {
  if (!cache || Date.now() - cache.loadedAt > TTL_MS) loadAll(db);
  return cache.values;
}

// Same semantics as the old getSetting(): numeric keys return a number
// (or the default when missing/non-numeric); 'announcement' returns the
// raw string.
function getSetting(db, key) {
  const values = ensureCache(db);
  const raw = values[key];
  if (raw === undefined) return SETTING_DEFAULTS[key];
  if (key === 'announcement') return raw;
  const n = Number(raw);
  return Number.isFinite(n) ? n : SETTING_DEFAULTS[key];
}

function getSettings(db) {
  return {
    commissionPct: getSetting(db, 'commission_pct'),
    minStake: getSetting(db, 'min_stake'),
    maxStake: getSetting(db, 'max_stake'),
    siteMaxStake: getSetting(db, 'site_max_stake'),
    maintenanceMode: getSetting(db, 'maintenance_mode') === 1,
    announcement: getSetting(db, 'announcement') || '',
    commissionCeiling: getSetting(db, 'commission_ceiling'),
    liabilityCeiling: getSetting(db, 'liability_ceiling'),
    siteMaxWin: getSetting(db, 'site_max_win'),
    verifyPaused: getSetting(db, 'verify_paused') === 1,
  };
}

// Call from every app write path (settings update, verify
// suspend/resume) so the next read sees the new value immediately.
function invalidateSettingsCache() {
  cache = null;
}

module.exports = { SETTING_DEFAULTS, getSetting, getSettings, invalidateSettingsCache };
