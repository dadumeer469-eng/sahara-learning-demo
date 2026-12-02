'use strict';
// Bet-lock source side (BE-B) tests — source sync + market lock state
// + admin monitoring data (§4, §7-backend, §8-backend of the bet-lock
// prompt; CBVS Slices 0–5 are integrated, not rebuilt).
//
//   * lock API (liveStore): set/clear/isLocked/get/history/status,
//     source-scoped clear (admin resume never lifts a source-loss
//     lock, source recovery never lifts an admin lock), history cap.
//   * stale snapshot auto-locks ONLY that match's markets.
//   * fresh snapshot re-activates ONLY after verification (selections
//     present + market OPEN + fresh) — never on reconnect alone.
//   * per-market granularity: one fancy row ball-running locks only
//     that row; a settled row locks only that row.
//   * new instanceId without fresh data keeps markets locked.
//   * source-health endpoint returns the contract shape + statuses.
//   * market-locks endpoint: current locks + history; master-only.
//   * lock/unlock transitions are written to market_lock_history.
//   * admin market suspend/resume flips the lock flag + stays
//     audit-logged, and never changes odds/verification.
//
// Harness: same style as tests/cbvs-slice2.test.js — temp SAHARA_DB,
// server on an ephemeral port, real HTTP. NOTE: tests in this file
// share one server/liveStore/sourceHealth module, so every HTTP test
// uses its own matchKey and filters assertions by matchKey (the
// ingest-triggered staleness sweep can lock other tests' backdated
// matches). The 10s production sweep interval does NOT run under
// tests (it starts only when the server is the main module); sweeps
// here happen via the ingest path and the admin endpoints.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-betlock-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { createLiveStore } = require('../server/liveStore');
const sourceHealth = require('../server/sourceHealth');

let base;
let adminToken;
let agentToken;
const KEY = 'test-scraper-key';
const INST_A = 'aaaaaaaa-1111-1111-1111-111111111111';
const INST_B = 'bbbbbbbb-2222-2222-2222-222222222222';
const INST_C = 'cccccccc-3333-3333-3333-333333333333';

const call = async (method, p, body, auth, extraHeaders) => {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: auth } : {}),
      ...(extraHeaders || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
const postSnap = (snap, key = KEY) => call('POST', '/api/scraped-rates', snap, null,
  key ? { 'X-Scraper-Key': key } : {});
const postFlags = (flags, key = KEY) => call('POST', '/api/scraped-flags', flags, null,
  key ? { 'X-Scraper-Key': key } : {});
const getLocks = async (auth = adminToken) => call('GET', '/admin/verify/market-locks', null, auth);
const getHealth = async (auth = adminToken) => call('GET', '/admin/verify/source-health', null, auth);
const locksFor = (locksRes, matchKey) => locksRes.data.locks
  .filter((l) => l.matchKey === matchKey);
const statusFor = (locksRes, matchKey) => (locksRes.data.markets || [])
  .find((m) => m.matchKey === matchKey) || null;

// One snapshot factory. `seq` is per-match; instanceId defaults to A.
let seqNo = 0;
const snap = (matchKey, home, away, overrides = {}) => {
  seqNo += 1;
  return {
    source: 'wbhbhks5x3.xyz',
    matchKey, home, away,
    seq: seqNo,
    instanceId: INST_A,
    version: '1.2.14',
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: home, back: { price: 2.0, amount: '100' }, lay: { price: 2.1, amount: '100' }, suspended: false },
        { team: away, back: { price: 1.8, amount: '100' }, lay: { price: 1.9, amount: '100' }, suspended: false },
      ],
    },
    fancy: [
      { name: '20 Over Runs', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null, ballRunning: false, minMax: null },
      { name: '10 Over Runs', no: { price: 82, amount: '100' }, yes: { price: 83, amount: '100' }, result: null, ballRunning: false, minMax: null },
    ],
    ...overrides,
  };
};
const backdate = (matchKey, secAgo) => liveStore._setReceivedAt(matchKey,
  new Date(Date.now() - secAgo * 1000).toISOString());

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const agent = await call('POST', '/admin/agents',
    { email: 'betlock-agent@example.com', password: 'agent1234', commissionPct: 10, creditLimit: 10000, initialBalance: 1000 },
    adminToken);
  assert.equal(agent.status, 201, `create test agent: ${JSON.stringify(agent.data)}`);
  const agentLogin = await call('POST', '/auth/login', { email: 'betlock-agent@example.com', password: 'agent1234' });
  assert.equal(agentLogin.status, 200);
  agentToken = agentLogin.data.accessToken;
});
after(() => server.close());

// --- lock API (pure store) ---------------------------------------------
test('lock API: set/isLocked/get/clear + history newest-first', () => {
  const store = createLiveStore();
  assert.equal(store.isMarketLocked('m-vs-n', 'Match Winner'), false);
  assert.equal(store.getMarketLock('m-vs-n', 'Match Winner'), null);
  const set = store.setMarketLock('m-vs-n', 'Match Winner', { reason: 'ADMIN_SUSPEND', source: 'admin' });
  assert.equal(set.changed, true);
  assert.equal(set.lock.locked, true);
  assert.equal(set.lock.reason, 'ADMIN_SUSPEND');
  assert.equal(set.lock.source, 'admin');
  assert.ok(set.lock.lockedAt);
  assert.equal(store.isMarketLocked('m-vs-n', 'Match Winner'), true);
  assert.equal(store.getMarketLock('m-vs-n', 'Match Winner').reason, 'ADMIN_SUSPEND');
  assert.equal(store.isMarketLocked('m-vs-n', 'Some Fancy Row'), false);
  const hist = store.getLockHistory(10);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].action, 'lock');
  assert.equal(hist[0].matchKey, 'm-vs-n');
  assert.equal(hist[0].market, 'Match Winner');
  const cleared = store.clearMarketLock('m-vs-n', 'Match Winner', { source: 'admin' });
  assert.equal(cleared.changed, true);
  assert.equal(store.isMarketLocked('m-vs-n', 'Match Winner'), false);
  assert.equal(store.getLockHistory(10)[0].action, 'unlock');
  assert.equal(store.getLockHistory(10).length, 2);
});

test('lock API: source-scoped clear — admin resume never lifts a source-loss lock', () => {
  const store = createLiveStore();
  store.setMarketLock('m-vs-n', 'Match Winner', { reason: 'SOURCE_STALE', source: 'source-loss' });
  const adminClear = store.clearMarketLock('m-vs-n', 'Match Winner', { source: 'admin' });
  assert.equal(adminClear.changed, false, 'admin clear must not lift a source-loss lock');
  assert.equal(store.isMarketLocked('m-vs-n', 'Match Winner'), true);
  const srcClear = store.clearMarketLock('m-vs-n', 'Match Winner', { source: 'source-loss' });
  assert.equal(srcClear.changed, true);
  assert.equal(store.isMarketLocked('m-vs-n', 'Match Winner'), false);
});

test('lock API: source-loss set never overwrites an admin lock', () => {
  const store = createLiveStore();
  store.setMarketLock('m-vs-n', 'Match Winner', { reason: 'ADMIN_SUSPEND', source: 'admin' });
  const r = store.setMarketLock('m-vs-n', 'Match Winner', { reason: 'SOURCE_STALE', source: 'source-loss' });
  assert.equal(r.changed, false);
  assert.equal(store.getMarketLock('m-vs-n', 'Match Winner').reason, 'ADMIN_SUSPEND');
  assert.equal(store.getMarketLock('m-vs-n', 'Match Winner').source, 'admin');
  // Admin re-asserting the identical lock is a no-op (idempotent —
  // the 10s sweep must not spam history/broadcasts); a different
  // reason from the same source IS a change.
  const r2 = store.setMarketLock('m-vs-n', 'Match Winner', { reason: 'ADMIN_SUSPEND', source: 'admin' });
  assert.equal(r2.changed, false);
  assert.equal(store.getLockHistory(10).filter((e) => e.action === 'lock').length, 1);
  const r3 = store.setMarketLock('m-vs-n', 'Match Winner', { reason: 'ADMIN_SUSPEND_MANUAL', source: 'admin' });
  assert.equal(r3.changed, true);
  assert.equal(store.getMarketLock('m-vs-n', 'Match Winner').reason, 'ADMIN_SUSPEND_MANUAL');
});

test('lock API: clearLocksForMatch clears only the requested source for that match', () => {
  const store = createLiveStore();
  store.setMarketLock('a-vs-b', 'Match Winner', { reason: 'ADMIN_SUSPEND', source: 'admin' });
  store.setMarketLock('a-vs-b', 'Fancy', { reason: 'ADMIN_SUSPEND', source: 'admin' });
  store.setMarketLock('a-vs-b', '20 Over Runs', { reason: 'ADMIN_SUSPEND', source: 'admin' });
  store.setMarketLock('a-vs-b', '10 Over Runs', { reason: 'BALL_RUNNING', source: 'source-loss' });
  store.setMarketLock('c-vs-d', 'Match Winner', { reason: 'ADMIN_SUSPEND', source: 'admin' });
  const transitions = store.clearLocksForMatch('a-vs-b', { source: 'admin' });
  assert.equal(transitions.length, 3, 'only the three admin locks on a-vs-b clear');
  assert.ok(transitions.every((t) => t.locked === false && t.source === 'admin'));
  assert.deepEqual(transitions.map((t) => t.market).sort(),
    ['20 Over Runs', 'Fancy', 'Match Winner']);
  assert.equal(store.isMarketLocked('a-vs-b', 'Match Winner'), false);
  assert.equal(store.isMarketLocked('a-vs-b', 'Fancy'), false);
  assert.equal(store.isMarketLocked('a-vs-b', '20 Over Runs'), false);
  assert.equal(store.isMarketLocked('a-vs-b', '10 Over Runs'), true,
    'source-loss lock on the same match survives an admin clear');
  assert.equal(store.isMarketLocked('c-vs-d', 'Match Winner'), true,
    'admin lock on another match survives');
  assert.equal(store.clearLocksForMatch('no-such-match', { source: 'admin' }).length, 0);
});

test('lock API: history capped at 200 entries', () => {
  const store = createLiveStore();
  for (let i = 0; i < 210; i += 1) {
    store.setMarketLock(`cap-${i}-vs-team`, 'Match Winner', { reason: 'SOURCE_STALE', source: 'source-loss' });
  }
  const hist = store.getLockHistory(1000);
  assert.equal(hist.length, 200);
  assert.equal(hist[0].matchKey, 'cap-209-vs-team', 'newest first');
});

test('lock API: getMarketStatus lists markets with lock state', () => {
  const store = createLiveStore();
  store.ingestSnapshot(snap('st-a-vs-st-b', 'St A', 'St B'));
  store.setMarketLock('st-a-vs-st-b', '20 Over Runs', { reason: 'BALL_RUNNING', source: 'source-loss' });
  const status = store.getMarketStatus();
  assert.equal(status.length, 1);
  assert.equal(status[0].matchKey, 'st-a-vs-st-b');
  const mw = status[0].markets.find((m) => m.market === 'Match Winner');
  const fancy = status[0].markets.find((m) => m.market === '20 Over Runs');
  assert.equal(mw.locked, false);
  assert.equal(mw.reason, null);
  assert.equal(fancy.locked, true);
  assert.equal(fancy.reason, 'BALL_RUNNING');
  assert.equal(fancy.source, 'source-loss');
});

test('lock API: sweepStaleLocks locks only the stale match', () => {
  const store = createLiveStore();
  store.ingestSnapshot(snap('fresh-one-vs-x', 'Fresh One', 'X'));
  store.ingestSnapshot(snap('stale-one-vs-y', 'Stale One', 'Y'));
  store._setReceivedAt('stale-one-vs-y', new Date(Date.now() - 61 * 1000).toISOString());
  const transitions = store.sweepStaleLocks();
  const staleKeys = [...new Set(transitions.map((t) => t.matchKey))];
  assert.deepEqual(staleKeys, ['stale-one-vs-y']);
  assert.ok(transitions.every((t) => t.reason === 'SOURCE_STALE' && t.source === 'source-loss'));
  assert.equal(store.isMarketLocked('stale-one-vs-y', 'Match Winner'), true);
  assert.equal(store.isMarketLocked('stale-one-vs-y', '20 Over Runs'), true);
  assert.equal(store.isMarketLocked('fresh-one-vs-x', 'Match Winner'), false);
  // Second sweep is a no-op (already locked) — no duplicate history.
  const again = store.sweepStaleLocks();
  assert.equal(again.length, 0);
});

// --- sourceHealth (pure module) ----------------------------------------
test('sourceHealth: down with no pushes; live with a fresh push; degraded when stale or seq gap', () => {
  const empty = createLiveStore();
  const down = sourceHealth.getSourceHealth(empty);
  assert.equal(down.status, 'down');
  assert.equal(down.lastPushAt, null);
  assert.equal(down.lastPushOk, null);
  assert.equal(down.matchesTotal, 0);
  assert.equal(down.matchesFresh, 0);
  assert.equal(down.matchesStale, 0);
  assert.equal(typeof down.uptimeSec, 'number');

  const store = createLiveStore();
  store.ingestSnapshot(snap('h-a-vs-h-b', 'H A', 'H B'));
  const live = sourceHealth.getSourceHealth(store);
  assert.equal(live.status, 'live');
  assert.ok(live.lastPushAt);
  assert.equal(live.lastPushOk, true);
  assert.equal(live.matchesTotal, 1);
  assert.equal(live.matchesFresh, 1);
  assert.equal(live.matchesStale, 0);
  assert.equal(live.instanceId, INST_A);
  assert.equal(live.version, '1.2.14');
  assert.equal(live.seqGaps, 0);
  assert.ok(live.reconnects && typeof live.reconnects.count === 'number');

  store.ingestSnapshot(snap('h-c-vs-h-d', 'H C', 'H D'));
  store._setReceivedAt('h-c-vs-h-d', new Date(Date.now() - 61 * 1000).toISOString());
  const degraded = sourceHealth.getSourceHealth(store);
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.matchesFresh, 1);
  assert.equal(degraded.matchesStale, 1);
});

test('sourceHealth: blocked only when a snapshot explicitly reports blocked', () => {
  const store = createLiveStore();
  store.ingestSnapshot(snap('b-a-vs-b-b', 'B A', 'B B', { blocked: true }));
  assert.equal(sourceHealth.getSourceHealth(store).status, 'blocked');
  const store2 = createLiveStore();
  store2.ingestSnapshot(snap('b-c-vs-b-d', 'B C', 'B D'));
  assert.notEqual(sourceHealth.getSourceHealth(store2).status, 'blocked');
});

test('sourceHealth: recordScraperReconnect counts + history (cap 50)', () => {
  const beforeCount = sourceHealth.getSourceHealth(createLiveStore()).reconnects.count;
  sourceHealth.recordScraperReconnect('reconnect-test-instance');
  const afterHealth = sourceHealth.getSourceHealth(createLiveStore());
  assert.equal(afterHealth.reconnects.count, beforeCount + 1);
  assert.ok(afterHealth.reconnects.lastAt);
  const hist = sourceHealth.getReconnectHistory();
  assert.equal(hist[0].instanceId, 'reconnect-test-instance');
  assert.ok(hist.length <= 50);
  assert.deepEqual(sourceHealth.getMarketStatus(createLiveStore()), []);
});

// --- HTTP: stale auto-lock ----------------------------------------------
test('HTTP: stale snapshot auto-locks ONLY that match (source-health + market-locks endpoints)', async () => {
  const fresh = await postSnap(snap('http-fresh-vs-a', 'Http Fresh', 'A'));
  assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
  const stale = await postSnap(snap('http-stale-vs-b', 'Http Stale', 'B'));
  assert.equal(stale.status, 200, JSON.stringify(stale.data));
  assert.ok(backdate('http-stale-vs-b', 61));

  const locks = await getLocks();
  assert.equal(locks.status, 200, JSON.stringify(locks.data));
  assert.equal(locksFor(locks, 'http-stale-vs-b').length, 3, 'Match Winner + 2 fancy rows locked');
  assert.ok(locksFor(locks, 'http-stale-vs-b').every((l) => l.reason === 'SOURCE_STALE' && l.source === 'source-loss'));
  assert.equal(locksFor(locks, 'http-fresh-vs-a').length, 0, 'fresh match untouched');

  const st = statusFor(locks, 'http-stale-vs-b');
  assert.ok(st, 'stale match present in market status');
  assert.ok(st.markets.find((m) => m.market === 'Match Winner').locked);
  assert.equal(statusFor(locks, 'http-fresh-vs-a').markets.find((m) => m.market === 'Match Winner').locked, false);

  const health = await getHealth();
  assert.equal(health.status, 200);
  assert.equal(health.data.status, 'degraded', 'one stale match => degraded');
  assert.equal(health.data.matchesStale, 1);
  assert.ok(health.data.matchesFresh >= 1);
  assert.equal(typeof health.data.lastPushAt, 'string');
  assert.equal(health.data.lastPushOk, true);
  assert.equal(health.data.instanceId, INST_A);
  assert.equal(health.data.version, '1.2.14');
  assert.equal(typeof health.data.seqGaps, 'number');
  assert.ok(health.data.reconnects && typeof health.data.reconnects.count === 'number');
  assert.equal(typeof health.data.uptimeSec, 'number');

  // History recorded in memory and in the DB audit table.
  const hist = locks.data.history.filter((e) => e.matchKey === 'http-stale-vs-b' && e.action === 'lock');
  assert.ok(hist.length >= 3);
  const rows = db.prepare("SELECT COUNT(*) c FROM market_lock_history WHERE match_key = ? AND action = 'lock'")
    .get('http-stale-vs-b').c;
  assert.ok(rows >= 3, `expected >=3 DB history rows, got ${rows}`);
});

// --- HTTP: reactivation only after verification --------------------------
test('HTTP: fresh snapshot re-activates only after verification, not on a suspended snapshot', async () => {
  const r1 = await postSnap(snap('react-vs-a', 'React', 'A'));
  assert.equal(r1.status, 200);
  assert.ok(backdate('react-vs-a', 61));
  let locks = await getLocks();
  assert.equal(locksFor(locks, 'react-vs-a').length, 3, 'stale-locked first');

  // Fresh push, but the market is ball-running: verification (status
  // OPEN) fails, so the source-loss lock stays.
  const r2 = await postSnap(snap('react-vs-a', 'React', 'A', { ballRunning: true }));
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  locks = await getLocks();
  const mwStill = locksFor(locks, 'react-vs-a').find((l) => l.market === 'Match Winner');
  assert.ok(mwStill, 'Match Winner still locked while ball-running');
  assert.equal(mwStill.reason, 'BALL_RUNNING', 'flag reason replaces the stale reason');

  // Fresh push, market open, selections present: reactivation clears.
  const r3 = await postSnap(snap('react-vs-a', 'React', 'A'));
  assert.equal(r3.status, 200, JSON.stringify(r3.data));
  locks = await getLocks();
  assert.equal(locksFor(locks, 'react-vs-a').length, 0, 'all source-loss locks cleared after verified fresh push');
  const hist = locks.data.history.filter((e) => e.matchKey === 'react-vs-a' && e.action === 'unlock');
  assert.ok(hist.length >= 3, 'unlocks recorded in history');
});

// --- HTTP: reconnect keeps markets locked without fresh data ------------
test('HTTP: new instanceId without fresh data keeps markets locked; only their own fresh push unlocks', async () => {
  // Two matches live on instance A.
  assert.equal((await postSnap(snap('recon-a-vs-x', 'Recon A', 'X'))).status, 200);
  assert.equal((await postSnap(snap('recon-b-vs-y', 'Recon B', 'Y'))).status, 200);
  let locks = await getLocks();
  assert.equal(locksFor(locks, 'recon-a-vs-x').length, 0);
  assert.equal(locksFor(locks, 'recon-b-vs-y').length, 0);

  // Instance B appears (scraper restarted) with a push for match B
  // only. Match A still serves instance A's snapshot => locked.
  const beforeReconnects = (await getHealth()).data.reconnects.count;
  const rb = await postSnap(snap('recon-b-vs-y', 'Recon B', 'Y', { instanceId: INST_B }));
  assert.equal(rb.status, 200, JSON.stringify(rb.data));
  const afterReconnects = (await getHealth()).data.reconnects.count;
  assert.equal(afterReconnects, beforeReconnects + 1, 'reconnect recorded');
  locks = await getLocks();
  const lockedA = locksFor(locks, 'recon-a-vs-x');
  assert.equal(lockedA.length, 3, 'match A locked on reconnect');
  assert.ok(lockedA.every((l) => l.reason === 'SOURCE_RECONNECT' && l.source === 'source-loss'));
  assert.equal(locksFor(locks, 'recon-b-vs-y').length, 0, 'match B (fresh push from new instance) stays open');

  // A push from instance B for a THIRD match does NOT unlock A.
  assert.equal((await postSnap(snap('recon-c-vs-z', 'Recon C', 'Z', { instanceId: INST_B }))).status, 200);
  locks = await getLocks();
  assert.equal(locksFor(locks, 'recon-a-vs-x').length, 3, 'still locked: no fresh data for A');

  // Only A's own fresh verified push from instance B unlocks it.
  assert.equal((await postSnap(snap('recon-a-vs-x', 'Recon A', 'X', { instanceId: INST_B }))).status, 200);
  locks = await getLocks();
  assert.equal(locksFor(locks, 'recon-a-vs-x').length, 0, 'A unlocked by its own fresh push');
});

// --- HTTP: per-market granularity from snapshot flags --------------------
test('HTTP: per-market granularity — one fancy row ball-running locks only that row', async () => {
  const r1 = await postSnap(snap('gran-vs-a', 'Gran', 'A'));
  assert.equal(r1.status, 200);
  let locks = await getLocks();
  assert.equal(locksFor(locks, 'gran-vs-a').length, 0);

  // Only the '20 Over Runs' row is ball-running now.
  const fancy = [
    { name: '20 Over Runs', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null, ballRunning: true, minMax: null },
    { name: '10 Over Runs', no: { price: 82, amount: '100' }, yes: { price: 83, amount: '100' }, result: null, ballRunning: false, minMax: null },
  ];
  const r2 = await postSnap(snap('gran-vs-a', 'Gran', 'A', { fancy }));
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  locks = await getLocks();
  const locked = locksFor(locks, 'gran-vs-a');
  assert.equal(locked.length, 1, 'only the ball-running row locks');
  assert.equal(locked[0].market, '20 Over Runs');
  assert.equal(locked[0].reason, 'BALL_RUNNING');
  const st = statusFor(locks, 'gran-vs-a');
  assert.equal(st.markets.find((m) => m.market === 'Match Winner').locked, false);
  assert.equal(st.markets.find((m) => m.market === '10 Over Runs').locked, false);
  assert.equal(st.markets.find((m) => m.market === '20 Over Runs').locked, true);

  // Row settles (result set): still locked, reason becomes FANCY_SETTLED.
  const fancySettled = [
    { name: '20 Over Runs', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: 'Over 156 (actual 160)', ballRunning: false, minMax: null },
    { name: '10 Over Runs', no: { price: 82, amount: '100' }, yes: { price: 83, amount: '100' }, result: null, ballRunning: false, minMax: null },
  ];
  const r3 = await postSnap(snap('gran-vs-a', 'Gran', 'A', { fancy: fancySettled }));
  assert.equal(r3.status, 200, JSON.stringify(r3.data));
  locks = await getLocks();
  const locked2 = locksFor(locks, 'gran-vs-a');
  assert.equal(locked2.length, 1);
  assert.equal(locked2[0].market, '20 Over Runs');
  assert.equal(locked2[0].reason, 'FANCY_SETTLED');

  // Row clears again: lock lifts for that row only.
  const r4 = await postSnap(snap('gran-vs-a', 'Gran', 'A'));
  assert.equal(r4.status, 200, JSON.stringify(r4.data));
  locks = await getLocks();
  assert.equal(locksFor(locks, 'gran-vs-a').length, 0);
});

// --- HTTP: marketClosed flag locks Match Winner only ----------------------
test('HTTP: marketClosed flag locks Match Winner, leaves fancy rows open', async () => {
  assert.equal((await postSnap(snap('closed-vs-a', 'Closed', 'A'))).status, 200);
  const r = await postSnap(snap('closed-vs-a', 'Closed', 'A', { marketClosed: true }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const locks = await getLocks();
  const locked = locksFor(locks, 'closed-vs-a');
  assert.equal(locked.length, 1);
  assert.equal(locked[0].market, 'Match Winner');
  assert.equal(locked[0].reason, 'MARKET_CLOSED');
});

// --- HTTP: admin suspend/resume + endpoint auth --------------------------
test('HTTP: admin market suspend/resume flips the lock flag, stays audit-logged, never touches odds', async () => {
  // Mirror event (live) so /admin/events/:id/markets/... resolves.
  liveStore.upsertEvent({
    id: 'cbz-990777', home: 'Toggle Home', away: 'Toggle Away',
    status: 'live', live: true, startTime: new Date().toISOString(),
    markets: [{ name: 'Match Winner', status: 'open' }],
  });
  assert.equal((await postSnap(snap('toggle-home-vs-toggle-away', 'Toggle Home', 'Toggle Away'))).status, 200);

  const susp = await call('POST', '/admin/events/cbz-990777/markets/Match Winner/suspend', {}, adminToken);
  assert.equal(susp.status, 200, JSON.stringify(susp.data));
  assert.equal(susp.data.status, 'suspended');
  let locks = await getLocks();
  const adminLock = locksFor(locks, 'toggle-home-vs-toggle-away')
    .find((l) => l.market === 'Match Winner');
  assert.ok(adminLock, 'admin suspend sets the lock flag');
  assert.equal(adminLock.reason, 'ADMIN_SUSPEND');
  assert.equal(adminLock.source, 'admin');
  // EVENT-WIDE suspend (owner 2 Dec 07:16): the suspend also locks
  // Fancy and every fancy row the snapshot names — the whole event.
  const eventLocks = locksFor(locks, 'toggle-home-vs-toggle-away');
  const fancyLock = eventLocks.find((l) => l.market === 'Fancy');
  assert.ok(fancyLock, 'admin suspend sets the event-wide Fancy lock');
  assert.equal(fancyLock.reason, 'ADMIN_SUSPEND');
  assert.equal(fancyLock.source, 'admin');
  for (const row of ['20 Over Runs', '10 Over Runs']) {
    const rowLock = eventLocks.find((l) => l.market === row);
    assert.ok(rowLock, `admin suspend locks fancy row ${row}`);
    assert.equal(rowLock.reason, 'ADMIN_SUSPEND');
    assert.equal(rowLock.source, 'admin');
  }

  // A fresh verified snapshot must NOT lift the admin lock.
  assert.equal((await postSnap(snap('toggle-home-vs-toggle-away', 'Toggle Home', 'Toggle Away'))).status, 200);
  locks = await getLocks();
  assert.ok(locksFor(locks, 'toggle-home-vs-toggle-away')
    .find((l) => l.market === 'Match Winner'), 'admin lock survives a fresh push');
  assert.ok(locksFor(locks, 'toggle-home-vs-toggle-away')
    .find((l) => l.market === 'Fancy'), 'event-wide Fancy lock survives a fresh push');

  const audit = db.prepare("SELECT COUNT(*) c FROM admin_audit_log WHERE action = 'market.suspend' AND detail LIKE '%cbz-990777%'").get().c;
  assert.ok(audit >= 1, 'suspend audit-logged');

  const res = await call('POST', '/admin/events/cbz-990777/markets/Match Winner/resume', {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.status, 'open');
  locks = await getLocks();
  assert.equal(locksFor(locks, 'toggle-home-vs-toggle-away').length, 0, 'admin resume clears the flag');
});

test('HTTP: verify endpoints are master-only (401 unauth, 403 agent)', async () => {
  for (const p of ['/admin/verify/source-health', '/admin/verify/market-locks']) {
    const unauth = await call('GET', p);
    assert.equal(unauth.status, 401, `${p} unauth`);
    const agent = await call('GET', p, null, agentToken);
    assert.equal(agent.status, 403, `${p} agent`);
    const admin = await call('GET', p, null, adminToken);
    assert.equal(admin.status, 200, `${p} admin`);
    assert.equal(admin.data.ok, true);
  }
});

test('HTTP: source-health seqGaps counts skipped sequences', async () => {
  // Two sequenced pushes for one match with a gap (seq 1 -> seq 4).
  const mk = 'gap-vs-a';
  const s1 = snap(mk, 'Gap', 'A', { seq: 1, instanceId: INST_C });
  assert.equal((await postSnap(s1)).status, 200);
  const s2 = snap(mk, 'Gap', 'A', { seq: 4, instanceId: INST_C });
  assert.equal((await postSnap(s2)).status, 200);
  const health = await getHealth();
  assert.equal(health.status, 200);
  assert.ok(health.data.seqGaps >= 2, `expected seqGaps >= 2, got ${health.data.seqGaps}`);
  assert.equal(health.data.status, 'degraded', 'seq gap => degraded');
});
