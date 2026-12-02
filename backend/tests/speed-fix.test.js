'use strict';
// Tests for the 1 Dec 2026 speed fixes — the admin panel stuck on
// "loading" because every request paid many synchronous Turso
// round-trips through the event-loop-blocking DB facade:
//   * settings cache (server/settings.js): one bulk load per 5 s
//     instead of 10 sequential queries per getSettings() call.
//   * adminReports bulk load: 4 queries per report response instead
//     of ~10 per event (N+1). The bundled path must return EXACTLY the
//     same figures as the per-event path.
//   * bot refresh skip (covered in tests/exchange.test.js): a second
//     refresh at unchanged prices posts/cancels nothing.
// Everything is virtual play credits; no real money anywhere.
const { test, before } = require('node:test');
const assert = require('node:assert');

const { liveStore } = require('../server/index');
const { setDoc } = require('../server/firestore');
const adminReports = require('../server/adminReports');
const { getSetting, getSettings, invalidateSettingsCache } = require('../server/settings');
const { seedBase, getCounters, resetCounters } = require('./helpers');

before(async () => { await seedBase(); });

test('settings cache: one bulk load serves repeated reads; invalidate reloads', async () => {
  invalidateSettingsCache();
  resetCounters();
  assert.equal(await getSetting('min_stake'), 10); // seeded default
  assert.equal(await getSetting('min_stake'), 10);
  assert.equal(await getSetting('announcement'), '');
  assert.equal((await getSettings()).minStake, 10);
  assert.equal((await getSettings()).maxStake, 100000); // default for a missing key
  assert.equal(getCounters().reads, 1, 'all reads above must share one bulk load');
  invalidateSettingsCache();
  assert.equal(await getSetting('min_stake'), 10);
  assert.equal(getCounters().reads, 2, 'invalidate forces a fresh bulk load');
  invalidateSettingsCache();
});

// Seed one event with a settled legacy bet, an open offer and a
// settled pair, then prove the bulk-loaded reports are identical to
// the per-call path.
async function seedReportData() {
  const now = new Date().toISOString();
  const user = (id, email, isBot) => setDoc('users', id, {
    email, username: email, password_hash: 'x:y', balance: 5000,
    role: 'user', is_bot: isBot, created_at: now,
  });
  await user('u-p1', 'speed-p1@example.com', false);
  await user('u-p2', 'speed-p2@example.com', false);
  await user('u-bot1', 'speed-bot1@example.com', true);
  await user('u-bot2', 'speed-bot2@example.com', true);
  await setDoc('bets', 'bet-1', {
    user_id: 'u-p1', event_id: 'cbz-speed1', market: 'Match Winner',
    selection: 'Real Alpha', odds: 2.0, stake: 1000, potential_return: 2000,
    status: 'won', created_at: now, settled_at: now,
  });
  await setDoc('exchange_offers', 'off-1', {
    user_id: 'u-p1', event_id: 'cbz-speed1', market: 'Match Winner',
    selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 500,
    escrow_locked: 500, escrow_held: 500, matched_stake: 0, status: 'open',
    created_at: now, updated_at: now,
  });
  await setDoc('exchange_pairs', 'pair-1', {
    backer_id: 'u-p1', layer_id: 'u-p2', backer_offer_id: 'off-1', layer_offer_id: 'off-2',
    event_id: 'cbz-speed1', market: 'Match Winner', selection: 'Real Alpha',
    odds: 2.0, stake: 1000, liability: 1000, status: 'settled', winner: 'backer',
    created_at: now, settled_at: now,
  });
}

test('adminReports: bulk-loaded bundle returns exactly the same reports', async () => {
  await seedReportData();
  const data = await adminReports.loadReportData();
  assert.equal(data.bets.length, 1);
  assert.equal(data.offers.length, 1);
  assert.equal(data.pairs.length, 1);
  // 4 seeded (admin + 2 bots + house) + 4 seeded here.
  assert.equal(data.users.size, 8);
  for (const id of ['u-p1', 'u-p2', 'u-bot1', 'u-bot2']) assert.ok(data.users.has(id));
  assert.deepEqual(
    await adminReports.matchSummaries(liveStore, null, data),
    await adminReports.matchSummaries(liveStore, null),
    'matchSummaries with bundle must equal the per-call path',
  );
  assert.deepEqual(
    await adminReports.matchReport(liveStore, 'cbz-speed1', null, data),
    await adminReports.matchReport(liveStore, 'cbz-speed1', null),
    'matchReport with bundle must equal the per-call path',
  );
  assert.deepEqual(
    await adminReports.listBetsForEvent(liveStore, 'cbz-speed1', null, data),
    await adminReports.listBetsForEvent(liveStore, 'cbz-speed1', null),
    'listBetsForEvent with bundle must equal the per-call path',
  );
  assert.deepEqual(
    await adminReports.perUserForEvent('cbz-speed1', null, data),
    await adminReports.perUserForEvent('cbz-speed1', null),
    'perUserForEvent with bundle must equal the per-call path',
  );
  // The user-detail helpers use the bundle internally too.
  const pl = await adminReports.userMatchPL(liveStore, 'u-p1');
  assert.equal(pl.matches.length, 1);
  assert.equal(pl.matches[0].eventId, 'cbz-speed1');
  const hist = await adminReports.unifiedHistoryForUser(liveStore, 'u-p1');
  assert.ok(hist.length >= 2, 'bet + offer + pair rows for the user');
});
