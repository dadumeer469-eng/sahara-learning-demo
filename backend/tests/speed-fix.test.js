'use strict';
// Tests for the 1 Dec 2026 speed fixes — the admin panel stuck on
// "loading" because every request paid many synchronous Turso
// round-trips through the event-loop-blocking DB facade:
//   * settings cache (server/settings.js): one bulk SELECT per 30s
//     instead of 10 sequential queries per getSettings() call.
//   * adminReports bulk load: 4 queries per report response instead
//     of ~10 per event (N+1). The bundled path must return EXACTLY the
//     same figures as the per-event path.
//   * bot refresh skip (covered in tests/exchange.test.js): a second
//     refresh at unchanged prices posts/cancels nothing.
// Everything is virtual play credits; no real money anywhere.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-speed-')), 'test.db');
const { liveStore } = require('../server/index');
const { db } = require('../server/db');
const adminReports = require('../server/adminReports');
const { getSetting, getSettings, invalidateSettingsCache } = require('../server/settings');

test('settings cache: one bulk load serves repeated reads; invalidate reloads', () => {
  let loads = 0;
  const fakeDb = {
    prepare: () => ({
      all: () => {
        loads += 1;
        return [{ key: 'min_stake', value: '25' }, { key: 'announcement', value: 'hi' }];
      },
    }),
  };
  invalidateSettingsCache();
  assert.equal(getSetting(fakeDb, 'min_stake'), 25);
  assert.equal(getSetting(fakeDb, 'min_stake'), 25);
  assert.equal(getSetting(fakeDb, 'announcement'), 'hi');
  assert.equal(getSettings(fakeDb).minStake, 25);
  assert.equal(getSettings(fakeDb).maxStake, 100000); // default for a missing key
  assert.equal(loads, 1, 'all reads above must share one bulk SELECT');
  invalidateSettingsCache();
  assert.equal(getSetting(fakeDb, 'min_stake'), 25);
  assert.equal(loads, 2, 'invalidate forces a fresh bulk load');
  invalidateSettingsCache();
});

// Seed one event with a settled legacy bet, an open offer and a
// settled pair, then prove the bulk-loaded reports are identical to
// the per-call path.
function seedReportData() {
  const now = new Date().toISOString();
  const user = (id, email, isBot) => db.prepare(
    `INSERT INTO users (id, email, username, password_hash, balance, role, is_bot, created_at)
     VALUES (?, ?, ?, 'x:y', 5000, 'user', ?, ?)`,
  ).run(id, email, email, isBot ? 1 : 0, now);
  user('u-p1', 'speed-p1@example.com', false);
  user('u-p2', 'speed-p2@example.com', false);
  user('u-bot1', 'speed-bot1@example.com', true);
  user('u-bot2', 'speed-bot2@example.com', true);
  db.prepare(
    `INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at, settled_at)
     VALUES ('bet-1', 'u-p1', 'cbz-speed1', 'Match Winner', 'Real Alpha', 2.0, 1000, 2000, 'won', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake, escrow_locked, escrow_held, matched_stake, status, created_at, updated_at)
     VALUES ('off-1', 'u-p1', 'cbz-speed1', 'Match Winner', 'Real Alpha', 'back', 2.0, 500, 500, 500, 0, 'open', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO exchange_pairs (id, backer_id, layer_id, backer_offer_id, layer_offer_id, event_id, market, selection, odds, stake, liability, status, winner, created_at, settled_at)
     VALUES ('pair-1', 'u-p1', 'u-p2', 'off-1', 'off-2', 'cbz-speed1', 'Match Winner', 'Real Alpha', 2.0, 1000, 1000, 'settled', 'backer', ?, ?)`,
  ).run(now, now);
}

test('adminReports: bulk-loaded bundle returns exactly the same reports', () => {
  seedReportData();
  const data = adminReports.loadReportData(db);
  assert.equal(data.bets.length, 1);
  assert.equal(data.offers.length, 1);
  assert.equal(data.pairs.length, 1);
  // 4 seeded (admin + 2 bots + house) + 4 seeded here.
  assert.equal(data.users.size, 8);
  for (const id of ['u-p1', 'u-p2', 'u-bot1', 'u-bot2']) assert.ok(data.users.has(id));
  assert.deepEqual(
    adminReports.matchSummaries(db, liveStore, null, data),
    adminReports.matchSummaries(db, liveStore, null),
    'matchSummaries with bundle must equal the per-call path',
  );
  assert.deepEqual(
    adminReports.matchReport(db, liveStore, 'cbz-speed1', null, data),
    adminReports.matchReport(db, liveStore, 'cbz-speed1', null),
    'matchReport with bundle must equal the per-call path',
  );
  assert.deepEqual(
    adminReports.listBetsForEvent(db, liveStore, 'cbz-speed1', null, data),
    adminReports.listBetsForEvent(db, liveStore, 'cbz-speed1', null),
    'listBetsForEvent with bundle must equal the per-call path',
  );
  assert.deepEqual(
    adminReports.perUserForEvent(db, 'cbz-speed1', null, data),
    adminReports.perUserForEvent(db, 'cbz-speed1', null),
    'perUserForEvent with bundle must equal the per-call path',
  );
  // The user-detail helpers use the bundle internally too.
  const pl = adminReports.userMatchPL(db, liveStore, 'u-p1');
  assert.equal(pl.matches.length, 1);
  assert.equal(pl.matches[0].eventId, 'cbz-speed1');
  const hist = adminReports.unifiedHistoryForUser(db, liveStore, 'u-p1');
  assert.ok(hist.length >= 2, 'bet + offer + pair rows for the user');
});
