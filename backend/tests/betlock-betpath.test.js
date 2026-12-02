'use strict';
// Bet-lock BE-A tests — backend bet path + CBVS + WebSocket lock events.
//
// Covers prompt §9 (backend side) for the bet-lock engine:
//   * bet on a locked market            -> 409 MARKET_LOCKED (Match Winner + Fancy)
//   * lock lands between quote & submit -> 409 MARKET_LOCKED, no escrow
//   * lock lands between createOffer's pre-debit verify and runMatching's
//     taker re-validation               -> 409 MARKET_LOCKED, escrow refunded,
//                                          offer cancelled
//   * resting offer whose market locks  -> NO match, both offers left open,
//                                          escrow held, lock logged
//   * market-level snapshot suspend (data.suspended) blocks resting fills
//   * double-submit, same Idempotency-Key -> single escrow, one offer
//   * direct API bet with a stale snapshot -> 409 RATE_UNAVAILABLE
//   * odds changed between quote and submission -> 409 RATE_MISMATCH
//   * verification receipt carries seq / instanceId / version (+ the
//     receipt JSON lands in verification_log.response_json)
//   * 400-before-409 ordering still holds on a locked market
//   * WS broadcastMarketLock / broadcastMarketUnlock deliver the exact
//     {type:'market-lock', ...} message; existing broadcast() untouched
//
// The per-market lock itself is implemented by agent BE-B in
// liveStore.js (liveStore.isMarketLocked / getMarketLock) and is NOT in
// this tree yet — these tests install a stub with exactly that contract
// on the shared liveStore instance, and one test proves the defensive
// path (no isMarketLocked at all -> bets work, nothing crashes).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const WebSocket = require('ws');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-betlock-betpath-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore, livePush } = require('../server/index');
const { db } = require('../server/db');
const verifyService = require('../server/verifyService');
const exchange = require('../server/exchange');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets });
// Same fabricated Crex-shaped payload as cbvs-verify.test.js.
const fakeRealPayload = ({ matchId, state, status, t1 = 'Abu Dhabi Knight Riders', t2 = 'MI Emirates' }) => ({
  topMatches: {
    [String(matchId)]: {
      b: 'T1', c: 'T2', d: state === 'Complete' ? 2 : 1, e: '1', f: 0, fo: 'T20',
      g: '', h: '', i: '', j: null, k: null, l: null, m: null,
      n: state === 'Preview' ? 0 : state === 'In Progress' ? 4 : 8,
      n1: 0, oi: '1', or: 0, q: 'S1',
      res: state === 'Complete' ? status : null,
      a: state === 'Complete' ? '' : '&21test',
      t: 'T20', ti: Date.now(), v: 'V1',
    },
  },
  mapping: {
    t: [
      { f_key: 'T1', n: t1, sn: 'ADKR' },
      { f_key: 'T2', n: t2, sn: 'MIE' },
    ],
    s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
    v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
    p: [], u: [],
  },
});

let base;
let wsBase;
let adminToken;
let token1;
let token2;
let bettor1Id;
let bettor2Id;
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
const offer1 = (body, headers) => call('POST', '/exchange/offer', body, token1, headers);
const balanceOf = (email) => db.prepare('SELECT balance FROM users WHERE email = ?').get(email).balance;
const logRows = (where, ...args) =>
  db.prepare(`SELECT * FROM verification_log ${where} ORDER BY created_at DESC`).all(...args);

const EV = 'cbz-990201';
const MATCH_KEY = 'abu-dhabi-knight-riders-vs-mi-emirates';

// Every posted snapshot carries a fresh monotonic seq (Slice 2 seq
// enforcement refuses a re-post with seq <= lastSeq from the same
// instanceId), a fixed instanceId and a parser version — the same
// identity the receipt test asserts on.
let seqCounter = 0;
const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: MATCH_KEY,
  home: 'Abu Dhabi Knight Riders',
  away: 'MI Emirates',
  seq: ++seqCounter,
  instanceId: 'betlock-test-instance',
  version: '1.2.9',
  matchOdds: {
    matched: 'PTE45,454,309.56',
    matchedValue: 45454309.56,
    selections: [
      { team: 'Abu Dhabi Knight Riders', back: { price: 3.75, amount: '18,633' }, lay: { price: 3.85, amount: '650' }, suspended: false },
      { team: 'MI Emirates', back: { price: 1.35, amount: '3.15M' }, lay: { price: 1.36, amount: '50,955' }, suspended: false },
    ],
  },
  fancy: [
    { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    { name: '17 Over ADKR', no: { price: 118, amount: '100' }, yes: { price: 119, amount: '100' }, result: null },
  ],
  ...overrides,
});
const postSnapshot = async (overrides) => {
  const snap = sampleSnapshot(overrides);
  const r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200, `post snapshot: ${JSON.stringify(r.data)}`);
  return snap.seq;
};

// --- lock stub (BE-B contract: liveStore.isMarketLocked / getMarketLock)
const locks = new Map(); // `${matchKey}|${market}` -> lock record
const installLockStub = () => {
  liveStore.isMarketLocked = (matchKey, market) => locks.has(`${matchKey}|${market}`);
  liveStore.getMarketLock = (matchKey, market) => locks.get(`${matchKey}|${market}`) || null;
};
const removeLockStub = () => {
  delete liveStore.isMarketLocked;
  delete liveStore.getMarketLock;
};
const lockMarket = (market, reason) => {
  locks.set(`${MATCH_KEY}|${market}`, {
    locked: true,
    reason: reason || 'Ball Running — reference site suspended',
    source: 'scraper',
    lockedAt: new Date().toISOString(),
  });
};
const unlockMarket = (market) => locks.delete(`${MATCH_KEY}|${market}`);
const unlockAll = () => locks.clear();

before(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
  ingest(fakeRealPayload({ matchId: 990201, state: 'Preview', status: 'Match starts soon' }));
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const c1 = await call('POST', '/admin/users',
    { email: 'bettor1@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(c1.status, 201);
  bettor1Id = c1.data.user.id;
  const c2 = await call('POST', '/admin/users',
    { email: 'bettor2@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(c2.status, 201);
  bettor2Id = c2.data.user.id;
  const l1 = await call('POST', '/auth/login', { email: 'bettor1@example.com', password: 'secret123' });
  assert.equal(l1.status, 200);
  token1 = l1.data.accessToken;
  const l2 = await call('POST', '/auth/login', { email: 'bettor2@example.com', password: 'secret123' });
  assert.equal(l2.status, 200);
  token2 = l2.data.accessToken;
  await postSnapshot();
});
after(() => {
  livePush.close();
  server.close();
});

// --- 0. defensive path: no lock implementation on the store ------------
test('betlock: no isMarketLocked on the store (BE-B not landed) -> bets work, no crash', async () => {
  removeLockStub();
  assert.equal(typeof liveStore.isMarketLocked, 'undefined');
  const beforeBal = balanceOf('bettor1@example.com');
  const r = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.verification.state, 'VERIFIED');
  assert.equal(balanceOf('bettor1@example.com'), beforeBal - 100, 'escrow taken exactly once');
});

// --- 1. bet on a locked market ------------------------------------------
test('betlock: bet on locked market -> 409 MARKET_LOCKED, no escrow, REJECTED logged', async () => {
  installLockStub();
  try {
    lockMarket('Match Winner');
    const beforeBal = balanceOf('bettor1@example.com');
    const r = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, 'MARKET_LOCKED');
    assert.match(r.data.error, /locked/i);
    assert.equal(balanceOf('bettor1@example.com'), beforeBal, 'no escrow taken on a locked market');
    const rows = logRows('WHERE user_id = ? AND result = ? AND reason_code = ?', bettor1Id, 'REJECTED', 'MARKET_LOCKED');
    assert.ok(rows.length >= 1, 'a REJECTED/MARKET_LOCKED audit row exists');
  } finally {
    unlockAll();
  }
});

// --- 1b. locked Fancy market ---------------------------------------------
test('betlock: bet on locked Fancy market -> 409 MARKET_LOCKED', async () => {
  installLockStub();
  try {
    lockMarket('Fancy', 'Fancy suspended on the reference site');
    const beforeBal = balanceOf('bettor1@example.com');
    const r = await offer1({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'yes', odds: 157, stake: 100 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, 'MARKET_LOCKED');
    assert.equal(balanceOf('bettor1@example.com'), beforeBal, 'no escrow taken on a locked fancy market');
    // The other market is unaffected: Match Winner still trades.
    const ok = await offer1({ eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
  } finally {
    unlockAll();
  }
});

// --- 1c. verifyOffer unit: lock reason surfaces, absent store is safe ---
test('betlock: verifyOffer throws MARKET_LOCKED with the lock reason; absent lock fn is a pass-through', () => {
  const ev = liveStore.getEvent(EV);
  installLockStub();
  try {
    lockMarket('Match Winner', 'Ball Running');
    assert.throws(
      () => verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75),
      (err) => err.code === 'MARKET_LOCKED' && /Ball Running/.test(err.message),
      'the lock reason is in the 409 message');
    unlockAll();
    const receipt = verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75);
    assert.ok(receipt.verifiedAt, 'unlocked market verifies normally with the stub installed');
  } finally {
    unlockAll();
  }
  removeLockStub();
  const receipt2 = verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75);
  assert.ok(receipt2.verifiedAt, 'no isMarketLocked at all -> verification proceeds, never crashes');
});

// --- 2. lock between quote and submit (HTTP) ------------------------------
test('betlock: lock lands between quote and submit -> 409 MARKET_LOCKED', async () => {
  installLockStub();
  try {
    await postSnapshot();
    // The "quote": the book shows the live price the user tapped.
    const book = await call('GET', `/exchange/book/${EV}`, null, token1);
    assert.equal(book.status, 200);
    // The market locks before the submit lands.
    lockMarket('Match Winner');
    const beforeBal = balanceOf('bettor1@example.com');
    const r = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, 'MARKET_LOCKED');
    assert.equal(balanceOf('bettor1@example.com'), beforeBal, 'no escrow taken');
  } finally {
    unlockAll();
  }
});

// --- 2b. lock lands between pre-debit verify and runMatching re-verify ---
// Proxy counts isMarketLocked calls: createOffer's pre-debit verify is
// call 1 (unlocked, passes, escrow debited); runMatching's taker
// re-validation is call 2 (locked -> 409, full refund, offer cancelled).
test('betlock: lock lands between verify and matching -> 409 MARKET_LOCKED, escrow refunded, offer cancelled', async () => {
  await postSnapshot();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get('bettor1@example.com');
  const beforeBal = user.balance;
  installLockStub();
  let lockCalls = 0;
  const proxyStore = new Proxy(liveStore, {
    get(target, prop) {
      if (prop === 'isMarketLocked') {
        return (matchKey, market) => {
          lockCalls += 1;
          return lockCalls >= 2; // locked from the 2nd check onwards
        };
      }
      if (prop === 'getMarketLock') {
        return () => ({ locked: true, reason: 'Ball Running', source: 'scraper', lockedAt: new Date().toISOString() });
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  try {
    const input = { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 70 };
    assert.throws(
      () => exchange.createOffer(db, proxyStore, changeBalance, user, input),
      (err) => err.code === 'MARKET_LOCKED',
      'the taker re-validation refuses the newly locked market');
    assert.ok(lockCalls >= 2, 'the lock was re-checked at match time');
    assert.equal(balanceOf('bettor1@example.com'), beforeBal, 'escrow fully refunded');
    const cancelled = db.prepare("SELECT * FROM exchange_offers WHERE user_id = ? AND selection = ? AND stake = 70 AND status = 'cancelled' ORDER BY created_at DESC LIMIT 1")
      .get(bettor1Id, 'Abu Dhabi Knight Riders');
    assert.ok(cancelled, 'the refused offer is recorded as cancelled');
    assert.equal(cancelled.escrow_held, 0, 'no escrow held on the cancelled offer');
    const rows = logRows('WHERE user_id = ? AND result = ? AND reason_code = ? AND selection = ?', bettor1Id, 'REJECTED', 'MARKET_LOCKED', 'Abu Dhabi Knight Riders');
    assert.ok(rows.length >= 1, 'the race refusal is audit-logged as MARKET_LOCKED');
  } finally {
    unlockAll();
    removeLockStub();
  }
});

// --- 3. resting offer whose market locks must not match -------------------
// Resting lay (bettor2) is placed while unlocked; the lock flips on
// AFTER the taker's pre-debit verify AND its runMatching re-validation
// (isMarketLocked calls 1-2 false) but BEFORE the resting candidate is
// checked (call 3+ true). Expect: no pair, BOTH offers left open with
// escrow held, and a lock warning in the server log.
test('betlock: resting offer does not match once its market locks -> no pair, both offers left open', async () => {
  await postSnapshot();
  const user2 = db.prepare('SELECT * FROM users WHERE email = ?').get('bettor2@example.com');
  const user1 = db.prepare('SELECT * FROM users WHERE email = ?').get('bettor1@example.com');
  // Clean book: earlier tests left resting back offers on this event
  // (bettor1 back @ 3.75), which the new resting lay would fill at
  // placement. Cancel them so the lay genuinely rests.
  for (const u of [user1, user2]) {
    const open = db.prepare("SELECT * FROM exchange_offers WHERE user_id = ? AND status IN ('open', 'partially_matched')").all(u.id);
    for (const o of open) exchange.cancelOffer(db, changeBalance, u, o.id);
  }
  // Re-fetch: the cancels refunded escrow, so the pre-cleanup user
  // rows carry stale balances — createOffer debits from user.balance.
  const fresh1 = db.prepare('SELECT * FROM users WHERE id = ?').get(user1.id);
  const fresh2 = db.prepare('SELECT * FROM users WHERE id = ?').get(user2.id);
  const bal2Before = fresh2.balance;
  const bal1Before = fresh1.balance;
  // Resting lay @ 3.85 (escrow round(50 * 2.85) = 143), placed unlocked.
  const resting = exchange.createOffer(db, liveStore, changeBalance, fresh2,
    { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'lay', odds: 3.85, stake: 50 });
  assert.equal(resting.pairs.length, 0, 'no counterparty yet — the lay rests');
  assert.equal(balanceOf('bettor2@example.com'), bal2Before - 143, 'lay escrow locked');
  installLockStub();
  let lockCalls = 0;
  const proxyStore = new Proxy(liveStore, {
    get(target, prop) {
      if (prop === 'isMarketLocked') {
        return (matchKey, market) => {
          lockCalls += 1;
          return lockCalls >= 3; // locked only when the resting side is checked
        };
      }
      if (prop === 'getMarketLock') {
        return () => ({ locked: true, reason: 'Ball Running', source: 'scraper', lockedAt: new Date().toISOString() });
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const warned = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warned.push(args.join(' ')); };
  try {
    // Taker back @ 3.75 would fill the resting lay @ 3.85 if unlocked.
    const taker = exchange.createOffer(db, proxyStore, changeBalance, fresh1,
      { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 60 });
    assert.equal(taker.pairs.length, 0, 'no pair formed on a locked market');
    assert.ok(lockCalls >= 3, 'the resting side lock was checked at match time');
    assert.ok(warned.some((w) => /market locked/i.test(w) && w.includes(resting.offer.id)),
      `the skipped resting offer is logged (got: ${JSON.stringify(warned)})`);
    const takerRow = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(taker.offer.id);
    assert.equal(takerRow.status, 'open', 'taker offer left open');
    assert.equal(takerRow.escrow_held, 60, 'taker escrow still held');
    const restRow = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(resting.offer.id);
    assert.equal(restRow.status, 'open', 'resting offer left open');
    assert.equal(restRow.escrow_held, 143, 'resting escrow still held');
    assert.equal(balanceOf('bettor1@example.com'), bal1Before - 60, 'taker escrow moved once, no fill');
    assert.equal(balanceOf('bettor2@example.com'), bal2Before - 143, 'resting escrow untouched');
    // Cleanup: cancel both so later tests start from a clean book.
    exchange.cancelOffer(db, changeBalance, user1, taker.offer.id);
    exchange.cancelOffer(db, changeBalance, user2, resting.offer.id);
  } finally {
    console.warn = origWarn;
    unlockAll();
    removeLockStub();
  }
});

// --- 3b. restingPriceIsFresh unit: lock + market-level suspend -----------
test('betlock: restingPriceIsFresh is false on a locked market and on a market-level suspend', async () => {
  installLockStub();
  try {
    const ev = liveStore.getEvent(EV);
    const offer = { market: 'Match Winner', selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75 };
    assert.equal(verifyService.restingPriceIsFresh(liveStore, ev, offer), true, 'fresh + unlocked resting price is fresh');
    lockMarket('Match Winner');
    assert.equal(verifyService.restingPriceIsFresh(liveStore, ev, offer), false, 'locked market -> resting price not fresh');
    unlockAll();
    assert.equal(verifyService.restingPriceIsFresh(liveStore, ev, offer), true, 'unlock restores freshness');
  } finally {
    unlockAll();
    removeLockStub();
  }
  // Whole-market suspend at the snapshot level (data.suspended, selections
  // still priced): the resting side must not fill even though its own
  // selection is not flagged suspended.
  await postSnapshot({ suspended: true });
  try {
    const ev = liveStore.getEvent(EV);
    const offer = { market: 'Match Winner', selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75 };
    assert.equal(verifyService.restingPriceIsFresh(liveStore, ev, offer), false,
      'data.suspended snapshot -> resting price not fresh');
    const beforeBal = balanceOf('bettor1@example.com');
    const r = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'RATE_UNAVAILABLE');
    assert.equal(balanceOf('bettor1@example.com'), beforeBal, 'no escrow taken on a suspended market');
  } finally {
    await postSnapshot(); // fresh, unsuspended again for the tests below
  }
});

// --- 4. double-submit, same Idempotency-Key -------------------------------
test('betlock: double-submit same Idempotency-Key -> single escrow, one offer', async () => {
  const key = 'betlock-replay-1';
  const body = { eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 };
  const beforeBal = balanceOf('bettor1@example.com');
  const offersBefore = db.prepare('SELECT COUNT(*) c FROM exchange_offers WHERE user_id = ?').get(bettor1Id).c;
  const first = await offer1(body, { 'Idempotency-Key': key });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const second = await offer1(body, { 'Idempotency-Key': key });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.deepEqual(second.data, first.data, 'replay returns the original response verbatim');
  assert.equal(balanceOf('bettor1@example.com'), beforeBal - 100, 'escrow debited exactly once');
  // Instant fill: the single offer ends 'matched', not 'open' — count
  // all offers, not just open ones.
  const offersAfter = db.prepare('SELECT COUNT(*) c FROM exchange_offers WHERE user_id = ?').get(bettor1Id).c;
  assert.equal(offersAfter, offersBefore + 1, 'exactly one new offer for the replayed request');
  const rows = logRows('WHERE user_id = ? AND idempotency_key = ?', bettor1Id, key);
  assert.equal(rows.length, 1, 'exactly one audit row for the key');
  assert.equal(rows[0].result, 'VERIFIED');
});

// --- 5. stale snapshot ------------------------------------------------------
test('betlock: direct API bet with stale snapshot -> 409 RATE_UNAVAILABLE', async () => {
  await postSnapshot();
  const old = new Date(Date.now() - 120 * 1000).toISOString();
  assert.ok(liveStore._setReceivedAt(MATCH_KEY, old));
  const beforeBal = balanceOf('bettor1@example.com');
  const r = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  assert.equal(balanceOf('bettor1@example.com'), beforeBal, 'no escrow taken on a stale snapshot');
  await postSnapshot(); // fresh again for the tests below
});

// --- 6. odds changed between quote and submission ---------------------------
test('betlock: odds changed between quote and submission -> 409 RATE_MISMATCH', async () => {
  await postSnapshot(); // quote: back 3.75
  await postSnapshot({
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Abu Dhabi Knight Riders', back: { price: 3.90, amount: '18,633' }, lay: { price: 3.95, amount: '650' }, suspended: false },
        { team: 'MI Emirates', back: { price: 1.30, amount: '3.15M' }, lay: { price: 1.31, amount: '50,955' }, suspended: false },
      ],
    },
  }); // price moved before the submit lands
  const beforeBal = balanceOf('bettor1@example.com');
  const r = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_MISMATCH');
  assert.equal(balanceOf('bettor1@example.com'), beforeBal, 'no escrow taken on a moved price');
  await postSnapshot(); // back to 3.75 for the tests below
});

// --- 7. verification receipt carries seq / instanceId / version ------------
test('betlock: verification receipt carries snapshot seq/instanceId/version, and the receipt JSON is in verification_log', async () => {
  const lastSeq = await postSnapshot();
  const ev = liveStore.getEvent(EV);
  const receipt = verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'MI Emirates', 'back', 1.35);
  assert.ok(receipt.verifiedAt, 'receipt has verifiedAt');
  assert.ok(receipt.snapshotMatchKey, 'receipt has snapshotMatchKey');
  assert.ok(receipt.snapshotReceivedAt, 'receipt has snapshotReceivedAt');
  assert.equal(receipt.price, 1.35, 'receipt has the verified price');
  assert.equal(receipt.snapshotSeq, lastSeq, 'receipt carries the snapshot seq');
  assert.equal(receipt.snapshotInstanceId, 'betlock-test-instance', 'receipt carries the snapshot instanceId');
  assert.equal(receipt.snapshotVersion, '1.2.9', 'receipt carries the snapshot version');
  // Direct createOffer path: the receipt is returned AND stored.
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get('bettor1@example.com');
  const created = exchange.createOffer(db, liveStore, changeBalance, user,
    { eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 });
  assert.equal(created.verification.snapshotSeq, lastSeq);
  assert.equal(created.verification.snapshotInstanceId, 'betlock-test-instance');
  assert.equal(created.verification.snapshotVersion, '1.2.9');
  assert.ok(created.offer.verifiedAt, 'offer carries verifiedAt');
  assert.ok(created.offer.verifiedSnapshotAt, 'offer carries verifiedSnapshotAt');
  const row = logRows('WHERE user_id = ? AND result = ?', bettor1Id, 'VERIFIED')[0];
  assert.ok(row, 'a VERIFIED audit row exists');
  assert.ok(row.snapshot_match_key, 'audit row records the snapshot match key');
  const storedReceipt = JSON.parse(row.response_json);
  assert.equal(storedReceipt.snapshotSeq, lastSeq, 'verification_log response_json carries the snapshot seq');
  assert.equal(storedReceipt.snapshotInstanceId, 'betlock-test-instance');
  assert.equal(storedReceipt.snapshotVersion, '1.2.9');
});

// --- 8. 400-before-409 ordering on a locked market --------------------------
test('betlock: bad input on a locked market -> 400, not MARKET_LOCKED', async () => {
  installLockStub();
  try {
    lockMarket('Match Winner');
    const badSide = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'bogus', odds: 3.75, stake: 100 });
    assert.equal(badSide.status, 400, JSON.stringify(badSide.data));
    assert.ok(!badSide.data.code || badSide.data.code !== 'MARKET_LOCKED', 'a 400 input error, never the lock code');
    const badStake = await offer1({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 1 });
    assert.equal(badStake.status, 400, JSON.stringify(badStake.data));
  } finally {
    unlockAll();
    removeLockStub();
  }
});

// --- 9. WebSocket market-lock broadcast --------------------------------------
const waitFor = (messages, pred, label) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 5000;
  const check = () => {
    const found = messages.find(pred);
    if (found) return resolve(found);
    if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${label}`));
    setTimeout(check, 25);
  };
  check();
});
const connectClient = () => new Promise((resolve, reject) => {
  const ws = new WebSocket(wsBase);
  const messages = [];
  ws.on('message', (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore non-JSON */ }
  });
  ws.on('open', () => resolve({ ws, messages }));
  ws.on('error', reject);
});

test('betlock: broadcastMarketLock delivers the exact market-lock message; unlock sends locked:false; broadcast() untouched', async () => {
  const { ws, messages } = await connectClient();
  try {
    await waitFor(messages, (m) => m.type === 'rates', 'welcome rates');
    const delivered = livePush.broadcastMarketLock({
      matchKey: MATCH_KEY, eventId: EV, market: 'Match Winner',
      locked: true, reason: 'Ball Running — reference site suspended',
    });
    assert.equal(delivered, 1, 'lock broadcast reaches the connected client');
    const lock = await waitFor(messages, (m) => m.type === 'market-lock' && m.locked === true, 'market-lock message');
    assert.equal(lock.matchKey, MATCH_KEY);
    assert.equal(lock.eventId, EV);
    assert.equal(lock.market, 'Match Winner');
    assert.equal(lock.locked, true);
    assert.equal(lock.reason, 'Ball Running — reference site suspended');
    assert.ok(lock.at, 'message has an at timestamp');
    assert.ok(!Number.isNaN(Date.parse(lock.at)), 'at is an ISO timestamp');
    assert.deepEqual(Object.keys(lock).sort(),
      ['at', 'eventId', 'locked', 'market', 'matchKey', 'reason', 'type'].sort(),
      'message shape is exactly the frontend contract (no extra fields)');

    const unlocked = livePush.broadcastMarketUnlock({
      matchKey: MATCH_KEY, eventId: EV, market: 'Match Winner', reason: 'Ball Running over',
    });
    assert.equal(unlocked, 1);
    const unlockMsg = await waitFor(messages, (m) => m.type === 'market-lock' && m.locked === false, 'market-unlock message');
    assert.equal(unlockMsg.market, 'Match Winner');
    assert.equal(unlockMsg.reason, 'Ball Running over');

    // Existing broadcast() behaviour is unchanged: a snapshot POST
    // still pushes a {type:'rate'} message to the same client.
    await postSnapshot();
    const push = await waitFor(messages, (m) => m.type === 'rate', 'rate push after lock messages');
    assert.equal(push.matchKey, MATCH_KEY);
  } finally {
    ws.close();
  }
});
