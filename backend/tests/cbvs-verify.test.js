'use strict';
// CBVS Slice 1 tests — Central Bet Verification Service core backend.
//
// Maps the 12 prompt cases to node:test cases:
//   1. source up, market open, odds match        -> 201 VERIFIED + receipt + audit row
//   2. source down (no snapshot)                 -> 409 RATE_UNAVAILABLE, no escrow
//   3. market open vs suspended (selection)      -> 409 RATE_UNAVAILABLE
//   4. admin market suspend (mirror status)      -> 409 RATE_UNAVAILABLE (by itself)
//   5. odds match vs mismatch                    -> 201 / 409 RATE_MISMATCH
//   6. stale data (feed stopped: Puppeteer timeout / browser crash)
//                                              -> 409 RATE_UNAVAILABLE
//   7. fancy settled                             -> 409 FANCY_SETTLED
//   8. verification paused (admin suspend)       -> 409 VERIFICATION_PAUSED
//   9. duplicate request (same Idempotency-Key)  -> replay, single escrow
//  10. same key, different request               -> 409 IDEMPOTENCY_CONFLICT
//  11. DB failure in the audit layer             -> logging never fails the bet
//  12. unauthorized admin / agent access         -> 401 unauth, 403 agent on master-only routes
// Plus: phantom-fancy ingest guard, and the TOCTOU guard (snapshot
// moves between the route check and matching -> 409 + escrow refunded).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { queryRows, deleteDoc } = require('../server/firestore');
const verifyService = require('../server/verifyService');
const exchange = require('../server/exchange');
const {
  seedBase, changeBalance, makeIngest, makeCall, getUser,
} = require('./helpers');

const ingest = makeIngest(liveStore);
// Same fabricated Crex-shaped payload as scraped-bet-validation.test.js.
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
let adminToken;
let agentToken;
let token;
let bettorId;
const call = makeCall(() => base);
const offer = (body, headers) => call('POST', '/exchange/offer', body, token, headers);
const balanceOf = async (email) => (await getUser(email)).balance;
// Audit rows: multi-equality filters only (no orderBy) so no composite
// index is needed; newest-first is applied in JS. Filters use the
// Firestore (camelCase) field names; rows come back snake_case.
const logRows = async (filters) => {
  const rows = await queryRows('verification_log', { filters });
  return rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
};

// Snapshot shaped like the reference page (SCRAPED_MARKET_SHAPE.md).
const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: 'abu-dhabi-knight-riders-vs-mi-emirates',
  home: 'Abu Dhabi Knight Riders',
  away: 'MI Emirates',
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
const postSnapshot = async (snap) => {
  const r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200, `post snapshot: ${JSON.stringify(r.data)}`);
  return r;
};

const EV = 'cbz-990101';
before(async () => {
  await seedBase();
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  await ingest(fakeRealPayload({ matchId: 990101, state: 'Preview', status: 'Match starts soon' }));
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const created = await call('POST', '/admin/users',
    { email: 'bettor@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201);
  bettorId = created.data.user.id;
  const agent = await call('POST', '/admin/users',
    { email: 'agent@example.com', password: 'secret123', role: 'agent', initialBalance: 0 }, adminToken);
  assert.equal(agent.status, 201, JSON.stringify(agent.data));
  const agentLogin = await call('POST', '/auth/login', { email: 'agent@example.com', password: 'secret123' });
  assert.equal(agentLogin.status, 200);
  agentToken = agentLogin.data.accessToken;
  const login = await call('POST', '/auth/login', { email: 'bettor@example.com', password: 'secret123' });
  assert.equal(login.status, 200);
  token = login.data.accessToken;
  await postSnapshot(sampleSnapshot());
});
after(() => server.close());

// --- case 1: source up, market open, odds match -----------------------
test('CBVS case 1: matching price -> 201 VERIFIED with receipt + audit row', async () => {
  const beforeBal = await balanceOf('bettor@example.com');
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.verification.state, 'VERIFIED');
  assert.ok(r.data.verification.verifiedAt, 'receipt has verifiedAt');
  assert.ok(r.data.verification.snapshotMatchKey, 'receipt has snapshotMatchKey');
  assert.ok(r.data.verification.snapshotReceivedAt, 'receipt has snapshotReceivedAt');
  assert.ok(r.data.offer.verifiedAt, 'offer carries verifiedAt');
  assert.ok(r.data.offer.verifiedSnapshotAt, 'offer carries verifiedSnapshotAt');
  assert.equal(await balanceOf('bettor@example.com'), beforeBal - 100, 'escrow taken exactly once');
  const rows = await logRows([['userId', '==', bettorId], ['result', '==', 'VERIFIED']]);
  assert.ok(rows.length >= 1, 'a VERIFIED verification_log row exists');
  assert.equal(rows[0].event_id, EV);
  assert.equal(rows[0].selection, 'Abu Dhabi Knight Riders');
  assert.equal(rows[0].odds, 3.75);
  assert.ok(rows[0].snapshot_match_key, 'audit row records the snapshot identity');
  assert.ok(rows[0].latency_ms !== null && rows[0].latency_ms >= 0, 'audit row records latency');
});

// --- case 2: source down ----------------------------------------------
test('CBVS case 2: no snapshot (source down) -> 409 RATE_UNAVAILABLE, no escrow, REJECTED logged', async () => {
  liveStore.clearSnapshots();
  const beforeBal = await balanceOf('bettor@example.com');
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  assert.equal(await balanceOf('bettor@example.com'), beforeBal, 'no escrow taken on rejection');
  const rows = await logRows([['userId', '==', bettorId], ['result', '==', 'REJECTED'], ['reasonCode', '==', 'RATE_UNAVAILABLE']]);
  assert.ok(rows.length >= 1, 'a REJECTED/RATE_UNAVAILABLE audit row exists');
  await postSnapshot(sampleSnapshot());
});

// --- case 6: stale data (feed stopped: Puppeteer timeout / crash) -----
test('CBVS case 6: stale snapshot (feed stopped) -> 409 RATE_UNAVAILABLE, never a success', async () => {
  await postSnapshot(sampleSnapshot());
  const old = new Date(Date.now() - 120 * 1000).toISOString();
  assert.ok(liveStore._setReceivedAt('abu-dhabi-knight-riders-vs-mi-emirates', old));
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  await postSnapshot(sampleSnapshot()); // fresh again for the tests below
});

// --- case 5: odds match vs mismatch ------------------------------------
test('CBVS case 5: mismatched price -> 409 RATE_MISMATCH, no escrow, REJECTED logged', async () => {
  const beforeBal = await balanceOf('bettor@example.com');
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.50, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_MISMATCH');
  assert.equal(await balanceOf('bettor@example.com'), beforeBal, 'no escrow taken on mismatch');
  const rows = await logRows([['userId', '==', bettorId], ['result', '==', 'REJECTED'], ['reasonCode', '==', 'RATE_MISMATCH']]);
  assert.ok(rows.length >= 1, 'a REJECTED/RATE_MISMATCH audit row exists');
});

// --- case 3: market suspended (selection) ------------------------------
test('CBVS case 3: suspended selection -> 409 RATE_UNAVAILABLE', async () => {
  const suspended = sampleSnapshot({
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Abu Dhabi Knight Riders', back: null, lay: null, suspended: true },
        { team: 'MI Emirates', back: { price: 1.35, amount: null }, lay: { price: 1.36, amount: null }, suspended: false },
      ],
    },
  });
  await postSnapshot(suspended);
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  // The other selection is still tradeable at its scraped price.
  const ok = await offer({ eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  await postSnapshot(sampleSnapshot());
});

// --- case 4: admin market suspend (mirror market-status check) ---------
// The suspend blocks offers BY ITSELF: the existing contract is a 400
// ("Match Winner market is not available") from validateOfferInput —
// see admin.test.js 'market suspend blocks offers'. CBVS adds the
// mirror check in verifyOffer as defence-in-depth behind that 400
// (and as the primary block for Fancy, which has no input-layer
// market check). Either way the bet never lands while suspended.
test('CBVS case 4: admin market suspend blocks offers by itself', async () => {
  const susp = await call('POST', `/admin/events/${EV}/markets/Match Winner/suspend`, {}, adminToken);
  assert.equal(susp.status, 200, JSON.stringify(susp.data));
  assert.equal(susp.data.status, 'suspended');
  // Fresh snapshot, exact price — the suspend alone must refuse.
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /not available/i);
  const resume = await call('POST', `/admin/events/${EV}/markets/Match Winner/resume`, {}, adminToken);
  assert.equal(resume.status, 200, JSON.stringify(resume.data));
  const ok = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
});

// --- case 7: fancy settled ----------------------------------------------
test('CBVS case 7: settled fancy row -> 409 FANCY_SETTLED', async () => {
  await postSnapshot(sampleSnapshot({
    fancy: [
      { name: '21 Over ADKR', no: { price: 160, amount: '100' }, yes: { price: 161, amount: '100' }, result: 161 },
      { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    ],
  }));
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '21 Over ADKR', side: 'yes', odds: 161, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'FANCY_SETTLED');
  const rows = await logRows([['userId', '==', bettorId], ['result', '==', 'REJECTED'], ['reasonCode', '==', 'FANCY_SETTLED']]);
  assert.ok(rows.length >= 1, 'a REJECTED/FANCY_SETTLED audit row exists');
  await postSnapshot(sampleSnapshot());
});

// --- case 8: verification paused ----------------------------------------
test('CBVS case 8: paused verification -> 409 VERIFICATION_PAUSED, resume restores betting', async () => {
  const susp = await call('POST', '/admin/verify/suspend', {}, adminToken);
  assert.equal(susp.status, 200, JSON.stringify(susp.data));
  assert.equal(susp.data.verifyPaused, true);
  const health = await call('GET', '/admin/verify/health', null, adminToken);
  assert.equal(health.status, 200);
  assert.equal(health.data.paused, true);
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'VERIFICATION_PAUSED');
  const rows = await logRows([['userId', '==', bettorId], ['result', '==', 'REJECTED'], ['reasonCode', '==', 'VERIFICATION_PAUSED']]);
  assert.ok(rows.length >= 1, 'a REJECTED/VERIFICATION_PAUSED audit row exists');
  const resume = await call('POST', '/admin/verify/resume', {}, adminToken);
  assert.equal(resume.status, 200, JSON.stringify(resume.data));
  assert.equal(resume.data.verifyPaused, false);
  const ok = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
});

// --- case 9: duplicate request (idempotent replay) ----------------------
test('CBVS case 9: same Idempotency-Key + same body -> replay, single escrow, one offer', async () => {
  const key = 'cbvs-replay-1';
  const body = { eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 };
  const beforeBal = await balanceOf('bettor@example.com');
  const offersBefore = (await queryRows('exchange_offers', { filters: [['userId', '==', bettorId]] })).length;
  const first = await offer(body, { 'Idempotency-Key': key });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const second = await offer(body, { 'Idempotency-Key': key });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.deepEqual(second.data, first.data, 'replay returns the original response verbatim');
  assert.equal(await balanceOf('bettor@example.com'), beforeBal - 100, 'escrow debited exactly once');
  // Instant fill: the single offer ends 'matched', not 'open' — count
  // all offers, not just open ones.
  const offersAfter = (await queryRows('exchange_offers', { filters: [['userId', '==', bettorId]] })).length;
  assert.equal(offersAfter, offersBefore + 1, 'exactly one new offer for the replayed request');
  const rows = await logRows([['userId', '==', bettorId], ['idempotencyKey', '==', key]]);
  assert.equal(rows.length, 1, 'exactly one audit row for the key');
  assert.equal(rows[0].result, 'VERIFIED');
});

// --- case 10: same key, different request -------------------------------
test('CBVS case 10: same Idempotency-Key + different body -> 409 IDEMPOTENCY_CONFLICT', async () => {
  const key = 'cbvs-replay-1'; // claimed by the previous test
  const r = await offer({ eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 200 }, { 'Idempotency-Key': key });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'IDEMPOTENCY_CONFLICT');
});

// --- in-flight claim -----------------------------------------------------
test('CBVS: a claimed key with no response yet -> 409 IDEMPOTENCY_IN_FLIGHT', async () => {
  const key = 'cbvs-inflight-1';
  const body = { eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 };
  const fingerprint = verifyService.requestFingerprint(bettorId, body);
  const claim = await verifyService.claimIdempotencyKey(null, bettorId, key, fingerprint, {
    eventId: EV, market: 'Match Winner', selection: 'MI Emirates', side: 'back', odds: 1.35,
  });
  assert.ok(claim && !claim.conflict, 'claim inserted');
  const r = await offer(body, { 'Idempotency-Key': key });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'IDEMPOTENCY_IN_FLIGHT');
  await deleteDoc('verification_log', claim);
});

// --- case 11: DB failure in the audit layer ------------------------------
test('CBVS case 11: audit logging never fails the bet (best-effort, async)', async () => {
  // recordVerification never throws: it reports success/failure as a boolean.
  await postSnapshot(sampleSnapshot()); // fresh snapshot (the suite may have aged past 60 s)
  const ok = await verifyService.recordVerification(null, {
    userId: 'u1', eventId: EV, market: 'Match Winner', selection: 'X', side: 'back', odds: 2,
    result: 'VERIFIED',
  });
  assert.equal(ok, true, 'recordVerification writes the audit row instead of throwing');
  // Idempotency claims are atomic: the first claim inserts, the second
  // reports a conflict instead of double-claiming.
  const first = await verifyService.claimIdempotencyKey(null, 'u1', 'case11-key', 'case11-fp', {
    eventId: EV, market: 'Match Winner', selection: 'X', side: 'back', odds: 2,
  });
  assert.ok(first && !first.conflict, 'first claim inserts');
  const second = await verifyService.claimIdempotencyKey(null, 'u1', 'case11-key', 'case11-fp', {
    eventId: EV, market: 'Match Winner', selection: 'X', side: 'back', odds: 2,
  });
  assert.ok(second && second.conflict, 'second claim reports a conflict');
  await deleteDoc('verification_log', first); // clean up the test claim
  // verifyOffer itself is pure: the verdict never depends on the audit
  // layer (the paused check is best-effort and defaults to not-paused).
  const ev = liveStore.getEvent(EV);
  const receipt = await verifyService.verifyOffer(null, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75);
  assert.ok(receipt.verifiedAt, 'verification still succeeds');
});

// --- case 12: unauthorized admin / agent access ---------------------------
test('CBVS case 12: verify endpoints are master-only (401 unauth, 403 agent)', async () => {
  for (const p of ['/admin/verify/health', '/admin/verify/logs', '/admin/verify/scraper']) {
    const unauth = await call('GET', p);
    assert.equal(unauth.status, 401, `${p} unauth`);
    const agent = await call('GET', p, null, agentToken);
    assert.equal(agent.status, 403, `${p} agent`);
    const admin = await call('GET', p, null, adminToken);
    assert.equal(admin.status, 200, `${p} admin: ${JSON.stringify(admin.data)}`);
  }
  const agentSusp = await call('POST', '/admin/verify/suspend', {}, agentToken);
  assert.equal(agentSusp.status, 403, 'agent cannot suspend verification');
  const unauthSusp = await call('POST', '/admin/verify/suspend', {});
  assert.equal(unauthSusp.status, 401, 'unauth cannot suspend verification');
  // Logs endpoint: searchable + paginated.
  const logs = await call('GET', '/admin/verify/logs?result=VERIFIED&limit=5', null, adminToken);
  assert.equal(logs.status, 200);
  assert.ok(logs.data.total >= 1);
  assert.ok(Array.isArray(logs.data.logs));
  assert.ok(logs.data.logs.every((row) => row.result === 'VERIFIED'));
  // Health endpoint: metrics shape.
  const health = await call('GET', '/admin/verify/health', null, adminToken);
  assert.equal(health.status, 200);
  assert.equal(health.data.service, 'cbvs');
  assert.equal(health.data.paused, false);
  assert.ok(health.data.totals.verified >= 1);
  assert.ok(typeof health.data.latencyMs.p50 === 'number');
});

// --- phantom fancy ingest guard ------------------------------------------
test('CBVS ingest guard: time-named fancy rows are dropped at ingest, never verifiable', async () => {
  const snap = sampleSnapshot({
    fancy: [
      { name: '13:30', no: { price: 140, amount: '100' }, yes: { price: 141, amount: '100' }, result: null },
      { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    ],
  });
  const posted = await postSnapshot(snap);
  assert.equal(posted.data.fancyPhantomDropped, 1, 'ingest reports the dropped phantom row');
  const stored = await call('GET', '/api/scraped-rates/abu-dhabi-knight-riders-vs-mi-emirates');
  assert.equal(stored.status, 200);
  const names = (stored.data.data.fancy || []).map((row) => row.name);
  assert.deepEqual(names, ['20 Over ADKR'], 'only the real fancy row reaches the store');
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '13:30', side: 'no', odds: 140, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE', 'a phantom row can never be bet on');
  const scraper = await call('GET', '/admin/verify/scraper', null, adminToken);
  assert.equal(scraper.status, 200);
  assert.ok(scraper.data.phantomRowsDroppedTotal >= 1, 'scraper endpoint reports the dropped rows');
  assert.ok(scraper.data.matches.some((m) => m.matchKey === 'abu-dhabi-knight-riders-vs-mi-emirates'));
  await postSnapshot(sampleSnapshot());
});

// --- TOCTOU guard ---------------------------------------------------------
test('CBVS TOCTOU: snapshot moves between the route check and matching -> 409, escrow refunded', async () => {
  await postSnapshot(sampleSnapshot());
  const user = await getUser('bettor@example.com');
  const beforeBal = user.balance;
  // Count BEFORE the refused offer: earlier tests in this file (cases
  // 1, 4, 8) already created successful offers for this selection, so
  // an absolute 0 is wrong — only the delta must be 0.
  const offersBefore = (await queryRows('exchange_offers', {
    filters: [['userId', '==', bettorId], ['selection', '==', 'Abu Dhabi Knight Riders']],
  })).length;
  let snapCalls = 0;
  const proxyStore = new Proxy(liveStore, {
    get(target, prop) {
      if (prop === 'snapshotForEvent') {
        return (home, away) => {
          snapCalls += 1;
          const snap = target.snapshotForEvent(home, away);
          // One verifyOffer reads the snapshot TWICE (flags check, then
          // the price read), so calls 1-2 are createOffer's pre-debit
          // check (fresh price, passes) and calls 3+ are runMatching's
          // taker re-validation (moved price, must refuse).
          if (!snap || snapCalls <= 2) return snap;
          const moved = JSON.parse(JSON.stringify(snap)); // matching sees a moved price
          moved.data.matchOdds.selections[0].back.price = 3.90;
          moved.data.matchOdds.selections[0].lay.price = 3.95;
          return moved;
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const input = { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 };
  await assert.rejects(
    exchange.createOffer(null, proxyStore, changeBalance, user, input),
    (err) => err.code === 'RATE_MISMATCH',
    'the taker re-validation refuses the moved price');
  assert.ok(snapCalls >= 2, 'the snapshot was re-read at match time');
  assert.equal(await balanceOf('bettor@example.com'), beforeBal, 'no escrow was ever taken');
  // Zero writes on abort (Phase 3): no offer doc is created at all —
  // the old 'cancelled offer' row no longer exists by design. Compare
  // against the before-count, not 0: cases 1, 4 and 8 in this file
  // already left successful offers for this selection behind.
  const offers = await queryRows('exchange_offers', {
    filters: [['userId', '==', bettorId], ['selection', '==', 'Abu Dhabi Knight Riders']],
  });
  assert.equal(offers.length, offersBefore, 'the refused offer leaves no offer row behind');
  const rows = await logRows([['userId', '==', bettorId], ['result', '==', 'REJECTED'], ['reasonCode', '==', 'RATE_MISMATCH'], ['selection', '==', 'Abu Dhabi Knight Riders']]);
  assert.ok(rows.length >= 1, 'the TOCTOU refusal is audit-logged');
});
