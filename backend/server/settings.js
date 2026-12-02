'use strict';
// ===========================================================================
// settings.js — cached admin_settings reads (Firestore port, Phase 3).
//
// Same contract as the SQLite version: one config document
// (admin_settings/config, 10 known keys), cached in RAM for 5 s, every
// app write path invalidates the cache immediately. verifyPaused() in
// server/verifyService.js deliberately does NOT use this cache: it is
// the fail-closed bet gate and reads the config doc directly on every
// verification (a test writes verify_paused directly and expects the
// next offer to refuse at once).
// ===========================================================================
const { getConfigDoc, setConfigFields } = require('./firestore');

const SETTING_DEFAULTS = {
  commission_pct: 0, min_stake: 10, max_stake: 100000,
  site_max_stake: 100000, maintenance_mode: 0, announcement: '',
  commission_ceiling: 50, liability_ceiling: 500000, site_max_win: 500000,
  verify_paused: 0, exchange_commission_pct: 0,
};

// Firestore field name for each legacy snake_case setting key.
const FIELD_FOR_KEY = {
  commission_pct: 'commissionPct',
  min_stake: 'minStake',
  max_stake: 'maxStake',
  site_max_stake: 'siteMaxStake',
  maintenance_mode: 'maintenanceMode',
  announcement: 'announcement',
  commission_ceiling: 'commissionCeiling',
  liability_ceiling: 'liabilityCeiling',
  site_max_win: 'siteMaxWin',
  verify_paused: 'verifyPaused',
};

const TTL_MS = 5000;
let cache = null; // { values: {key: rawValue}, loadedAt: number }

function valuesFromDoc(doc) {
  // getConfigDoc returns a snake_case row (same keys as SETTING_DEFAULTS).
  const values = { ...SETTING_DEFAULTS };
  if (!doc) return values;
  for (const key of Object.keys(SETTING_DEFAULTS)) {
    if (doc[key] !== undefined && doc[key] !== null) values[key] = doc[key];
  }
  return values;
}

async function loadAll() {
  let values;
  try {
    values = valuesFromDoc(await getConfigDoc());
  } catch {
    // A dead Firestore falls back to defaults, exactly like the old
    // per-key reads did (they caught and returned the default).
    values = { ...SETTING_DEFAULTS };
  }
  cache = { values, loadedAt: Date.now() };
  return values;
}

async function ensureCache() {
  if (!cache || Date.now() - cache.loadedAt > TTL_MS) await loadAll();
  return cache.values;
}

// Same semantics as the old getSetting(): numeric keys return a number
// (or the default when missing/non-numeric); 'announcement' returns the
// raw string. Booleans stored in Firestore are normalised to 0/1 here
// so callers keep comparing against 1.
async function getSetting(key) {
  const values = await ensureCache();
  const raw = values[key];
  if (raw === undefined) return SETTING_DEFAULTS[key];
  if (key === 'announcement') return raw;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : SETTING_DEFAULTS[key];
}

async function getSettings() {
  return {
    commissionPct: await getSetting('commission_pct'),
    minStake: await getSetting('min_stake'),
    maxStake: await getSetting('max_stake'),
    siteMaxStake: await getSetting('site_max_stake'),
    maintenanceMode: (await getSetting('maintenance_mode')) === 1,
    announcement: (await getSetting('announcement')) || '',
    commissionCeiling: await getSetting('commission_ceiling'),
    liabilityCeiling: await getSetting('liability_ceiling'),
    siteMaxWin: await getSetting('site_max_win'),
    verifyPaused: (await getSetting('verify_paused')) === 1,
  };
}

// Write one setting key (Firestore field) + invalidate the cache, so the
// next read sees the new value immediately. `stored` is the Firestore
// value (boolean for maintenance_mode/verify_paused, number/string else).
async function writeSetting(key, stored) {
  const field = FIELD_FOR_KEY[key];
  if (!field) throw new Error(`unknown setting key: ${key}`);
  await setConfigFields({ [field]: stored, updated_at: new Date().toISOString() });
  invalidateSettingsCache();
}

function invalidateSettingsCache() {
  cache = null;
}

module.exports = { SETTING_DEFAULTS, FIELD_FOR_KEY, getSetting, getSettings, writeSetting, invalidateSettingsCache };
