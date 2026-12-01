'use strict';
// Tests for the in-memory live store (server/liveStore.js) — the
// Turso/live split (1 Dec 2026): live snapshots + the events mirror
// live here, never in Turso. Pure unit tests, no HTTP, no DB.
const { test } = require('node:test');
const assert = require('node:assert');
const { createLiveStore } = require('../server/liveStore');

const snap = (matchKey, home, away, extra = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey, home, away,
  matchOdds: {
    matched: 'PTE1,000,000', matchedValue: 1000000,
    selections: [
      { team: home, back: { price: 2.0, amount: 100 }, lay: { price: 2.02, amount: 50 }, suspended: false },
      { team: away, back: { price: 1.9, amount: 80 }, lay: { price: 1.92, amount: 40 }, suspended: false },
    ],
  },
  ...extra,
});

const realEvent = (id, home, away, status = 'live') => ({
  id, sport: 'cricket', league: 'Test League', home, away,
  startTime: new Date().toISOString(), status, result: null,
  markets: [{ name: 'Match Winner', status: 'open', selections: [{ name: home }, { name: away }] }],
  real: true, simulated: false, live: status === 'live',
  score: null, statusText: null, matchFormat: null, matchDesc: null, venue: null,
  crr: null, target: null, needsRuns: null, dayNumber: null,
  inningsLabel: null, overNumber: null, innings: null, liveDetail: null,
  homeFlagKey: null, awayFlagKey: null,
});

test('ingest + latestSnapshots shape (GET /api/scraped-rates contract)', () => {
  const store = createLiveStore();
  const row = store.ingestSnapshot(snap('alpha-vs-beta', 'Alpha', 'Beta'));
  assert.equal(row.matchKey, 'alpha-vs-beta');
  assert.equal(row.home, 'Alpha');
  assert.equal(row.ageSec, 0);
  assert.equal(row.data.matchOdds.matchedValue, 1000000);
  const list = store.latestSnapshots();
  assert.equal(list.length, 1);
  assert.equal(list[0].matchKey, 'alpha-vs-beta');
  assert.equal(store.getSnapshot('alpha-vs-beta').home, 'Alpha');
  assert.equal(store.getSnapshot('nope-vs-team'), null);
});

test('findRowForEvent: matchKey slug, then team names either way round', () => {
  const store = createLiveStore();
  store.ingestSnapshot(snap('alpha-vs-beta', 'Alpha', 'Beta'));
  assert.ok(store.findRowForEvent('Alpha', 'Beta'));
  assert.ok(store.findRowForEvent('Beta', 'Alpha'));
  assert.equal(store.findRowForEvent('Alpha', 'Gamma'), null);
  const s = store.snapshotForEvent('Alpha', 'Beta');
  assert.ok(s && s.ageSec < 60 && s.data.matchOdds);
});

test('snapshots older than ~2h prune lazily', () => {
  const store = createLiveStore();
  store.ingestSnapshot(snap('old-vs-team', 'Old', 'Team'));
  store.ingestSnapshot(snap('fresh-vs-team', 'Fresh', 'Team'));
  assert.ok(store._setReceivedAt('old-vs-team', new Date(Date.now() - 3 * 3600 * 1000).toISOString()));
  const list = store.latestSnapshots();
  assert.equal(list.find((r) => r.matchKey === 'old-vs-team'), undefined);
  assert.ok(list.find((r) => r.matchKey === 'fresh-vs-team'));
});

test('scraped-only snapshot creates NO event (owner 1 Dec 06:05/06:06 — no listing, no live mark)', () => {
  const store = createLiveStore();
  store.ingestSnapshot(snap('mumbai-vs-warriorz-women', 'Mumbai', 'Warriorz Women'));
  // No mirror event is created: the match is not on Crex, so it must
  // never appear in /sports/events, in live-all, or with a LIVE badge.
  assert.equal(store.allEvents().length, 0);
  assert.equal(store.eventForScrapedRow({ home: 'Mumbai', away: 'Warriorz Women' }), null);
  // The snapshot itself is still stored (rates API + WS broadcast).
  assert.equal(store.latestSnapshots().length, 1);
  assert.equal(store.latestSnapshots()[0].matchKey, 'mumbai-vs-warriorz-women');
});

test('snapshot for a mirrored match creates no extra event', () => {
  const store = createLiveStore();
  store.upsertEvent(realEvent('cbz-1', 'Alpha', 'Beta', 'upcoming'), null);
  store.ingestSnapshot(snap('alpha-vs-beta', 'Alpha', 'Beta'));
  assert.equal(store.allEvents().length, 1);
  assert.equal(store.allEvents()[0].id, 'cbz-1');
});

test('a later Crex event for a previously scraped-only match lists the real event', () => {
  const store = createLiveStore();
  store.ingestSnapshot(snap('alpha-vs-beta', 'Alpha', 'Beta'));
  assert.equal(store.allEvents().length, 0);
  store.upsertEvent(realEvent('cbz-9', 'Alpha', 'Beta', 'live'), null);
  const evs = store.allEvents();
  assert.equal(evs.length, 1);
  assert.equal(evs[0].id, 'cbz-9');
  // The snapshot now resolves to the live Crex event (live-all gate).
  assert.ok(store.eventForScrapedRow({ home: 'Alpha', away: 'Beta' }));
});

test('market overrides survive a poll rebuild; settled markets never resurrect', () => {
  const store = createLiveStore();
  store.upsertEvent(realEvent('cbz-1', 'Alpha', 'Beta', 'live'), null);
  const upd = store.setMarketStatus('cbz-1', 'Match Winner', 'suspended');
  assert.equal(upd.status, 'suspended');
  // Next poll rebuilds the market as open — the override re-applies.
  store.upsertEvent(realEvent('cbz-1', 'Alpha', 'Beta', 'live'), null);
  assert.equal(store.getEvent('cbz-1').markets[0].status, 'suspended');
  assert.equal(store.setMarketStatus('cbz-1', 'No Such Market', 'suspended'), null);
});

test('markFinished locks the event; clearSnapshots drops snapshots only, never events', () => {
  const store = createLiveStore();
  store.upsertEvent(realEvent('cbz-1', 'Alpha', 'Beta', 'live'), null);
  store.ingestSnapshot(snap('mumbai-vs-warriorz-women', 'Mumbai', 'Warriorz Women'));
  assert.equal(store.allEvents().length, 1);
  store.markFinished('cbz-1', { winner: 'Alpha' });
  assert.equal(store.getEvent('cbz-1').status, 'finished');
  assert.equal(store.getEvent('cbz-1').result.winner, 'Alpha');
  store.clearSnapshots();
  assert.equal(store.latestSnapshots().length, 0);
  assert.equal(store.allEvents().length, 1);
  assert.equal(store.allEvents()[0].id, 'cbz-1');
});
