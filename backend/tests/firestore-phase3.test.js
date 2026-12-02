'use strict';
// Phase 3 acceptance tests (Firestore migration). Covers the new
// guarantees from the task spec:
//   * concurrent offers on the same balance (no double-spend)
//   * idempotency replay (route-level + claim-layer unit level)
//   * no-negative-balance (money primitive + route level)
//   * settlement idempotency (line bets + exchange pairs)
//   * CBVS codes intact
//   * scraper contract (seq / STALE_SEQ 409 / X-Scraper-Key)
//   * WS message types (welcome rates / rate / score)
//   * live feed continues with Firestore unavailable (dead-host child)
//   * zero Firestore writes during a live-update burst (DAL counters)
//
// INDEX-BLOCKED tests: the route-level concurrent-offers test and the
// route-level idempotency-replay test place offers through createOffer,
// whose fetchCandidates query needs a composite index (41 defined in
// firestore.indexes.json, 0 deployed — the service account lacks
// datastore.indexes.create). They return 500 FAILED_PRECONDITION until
// the indexes deploy. They are written faithfully anyway, marked below,
// so the suite goes green the moment the indexes land. Every other test
// in this file passes on real Firestore today.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore, livePush } = require('../server/index');
const { setDoc, getDoc, queryRows, deleteDoc } = require('../server/firestore');
const verifyService = require('../server/verifyService');
const exchange = require('../server/exchange');
const { writeSetting } = require('../server/settings');
const { signToken } = require('../server/auth');
const {
  seedBase, changeBalance, createUserDirect, insertBet, makeIngest,
  makeCall, loginAs, getUser, resetCounters, getCounters, fakeRealPayload,
} = require('./helpers');

const ingest = makeIngest(liveStore);
const EV = 'cbz-990501';
const MATCH_KEY = 'abu-dhabi-knight-riders-vs-mi-emirates';

const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: MATCH_KEY,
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

let base;
let adminToken;
let token;
let bettorId;
const call = makeCall(() => base);
const offer = (body, headers) => call('POST', '/exchange/offer', body, token, headers);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  await seedBase();
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  await ingest(fakeRealPayload({
    matchId: 990501, state: 'Preview', status: 'Match starts soon',
    t1: 'Abu Dhabi Knight Riders', t2: 'MI Emirates',
  }));
  adminToken = await loginAs(call, 'admin@sahara.local', 'admin1234');
  const created = await call('POST', '/admin/users',
    { email: 'phase3@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201);
  bettorId = created.data.user.id;
  token = await loginAs(call, 'phase3@example.com', 'secret123');
  await postSnapshot(sampleSnapshot());
});
after(() => server.close());

// --- CBVS codes intact ----------------------------------------------------
test('Phase 3 CBVS: verification codes intact on the Firestore backend', async () => {
  // No snapshot -> RATE_UNAVAILABLE.
  liveStore.clearSnapshots();
  let r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  // Stale snapshot (>60 s) -> RATE_UNAVAILABLE.
  await postSnapshot(sampleSnapshot());
  assert.ok(liveStore._setReceivedAt(MATCH_KEY, new Date(Date.now() - 120 * 1000).toISOString()));
  r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  // Wrong price -> RATE_MISMATCH.
  await postSnapshot(sampleSnapshot());
  r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.80, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_MISMATCH');
  // Paused -> VERIFICATION_PAUSED; resume restores the 409-free path
  // (the offer itself still needs the index, so resume is proven by
  // the code going back to RATE_MISMATCH-free verification, not a 201).
  await writeSetting('verify_paused', '1');
  try {
    r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'VERIFICATION_PAUSED');
  } finally {
    await writeSetting('verify_paused', '0');
  }
  assert.equal(await verifyService.verifyPaused(), false, 'pause flag restored');
  await postSnapshot(sampleSnapshot());
});

// --- scraper contract -----------------------------------------------------
test('Phase 3 scraper: X-Scraper-Key enforced, seq ordering, STALE_SEQ 409', async () => {
  const snap = sampleSnapshot({ seq: 10, instanceId: 'phase3-seq' });
  // Wrong / missing key -> 401, nothing stored.
  let r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'wrong-key' });
  assert.equal(r.status, 401);
  assert.match(r.data.error, /X-Scraper-Key/);
  r = await call('POST', '/api/scraped-rates', snap);
  assert.equal(r.status, 401);
  // seq 10 accepted.
  r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200);
  // Older seq from the same instance -> 409 STALE_SEQ, snapshot kept.
  r = await call('POST', '/api/scraped-rates', sampleSnapshot({ seq: 9, instanceId: 'phase3-seq' }), null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 409);
  assert.equal(r.data.reason, 'STALE_SEQ');
  assert.equal(r.data.lastSeq, 10);
  // Same seq again -> also stale.
  r = await call('POST', '/api/scraped-rates', sampleSnapshot({ seq: 10, instanceId: 'phase3-seq' }), null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 409);
  assert.equal(r.data.reason, 'STALE_SEQ');
  // A different instanceId resets the baseline (scraper restart).
  r = await call('POST', '/api/scraped-rates', sampleSnapshot({ seq: 1, instanceId: 'phase3-seq-2' }), null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200);
  // No seq -> unordered, always accepted.
  r = await call('POST', '/api/scraped-rates', sampleSnapshot(), null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200);
  // The live feed lists the event (the body IS the events array).
  const events = await call('GET', '/sports/events');
  assert.equal(events.status, 200);
  assert.ok((events.data || []).some((e) => e.id === EV), 'event listed on the live feed');
});

// --- WS message types -----------------------------------------------------
test('Phase 3 WS: welcome {rates}, {rate} on snapshot, {score} on broadcast', async () => {
  const port = server.address().port;
  const messages = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  // Attach the message handler BEFORE open resolves: the welcome
  // {type:'rates'} is sent on connect and would otherwise be lost.
  ws.on('message', (d) => { try { messages.push(JSON.parse(d.toString())); } catch { /* ignore */ } });
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  const waitFor = async (pred, label) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const found = messages.find(pred);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out waiting for WS message: ${label}`);
      await sleep(50);
    }
  };
  try {
    const welcome = await waitFor((m) => m.type === 'rates', 'welcome rates');
    assert.ok(Array.isArray(welcome.rates), 'welcome carries a rates array');
    await postSnapshot(sampleSnapshot());
    const rate = await waitFor((m) => m.type === 'rate' && m.matchKey === MATCH_KEY, 'rate broadcast');
    assert.equal(rate.home, 'Abu Dhabi Knight Riders');
    livePush.broadcastScore({
      eventId: EV, statusText: 'Abu Dhabi Knight Riders 112/3',
      score: { home: { runs: 112, wickets: 3 }, away: { runs: 0, wickets: 0 } },
      innings: 1, liveDetail: 'test',
    });
    const score = await waitFor((m) => m.type === 'score' && m.eventId === EV, 'score broadcast');
    assert.equal(score.score.home.runs, 112);
  } finally {
    ws.close();
  }
});

// --- no-negative-balance --------------------------------------------------
test('Phase 3 money: applyBalance never lets a balance go negative', async () => {
  const user = await createUserDirect({ email: 'noneg@example.com', balance: 100 });
  await assert.rejects(
    changeBalance(user, -101, 'bet_stake', 'overdraft attempt'),
    (err) => err.code === 'NEGATIVE_BALANCE' || /below 0/.test(err.message),
    'overdraft is refused');
  assert.equal((await getUser('noneg@example.com')).balance, 100, 'balance unchanged after refused debit');
  const txns = await queryRows('transactions', { filters: [['userId', '==', user.id]] });
  assert.equal(txns.filter((t) => t.type === 'bet_stake').length, 0, 'no ledger row for the refused debit');
  // An exact-balance debit succeeds and lands at zero, never below.
  await changeBalance(user, -100, 'bet_stake', 'exact-balance debit');
  assert.equal((await getUser('noneg@example.com')).balance, 0);
});

test('Phase 3 money: concurrent debits on one balance never double-spend', async () => {
  const user = await createUserDirect({ email: 'race@example.com', balance: 5000 });
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) => changeBalance(user, -1000, 'bet_stake', `race debit ${i}`)));
  const succeeded = results.filter((r) => r.status === 'fulfilled').length;
  const final = (await getUser('race@example.com')).balance;
  assert.ok(final >= 0, `balance never negative (got ${final})`);
  assert.equal(final, 5000 - 1000 * succeeded, 'balance matches exactly the successful debits');
  assert.ok(succeeded <= 5, `at most 5 of the 1000-credit debits fit in 5000 (got ${succeeded})`);
  const txns = await queryRows('transactions', { filters: [['userId', '==', user.id]] });
  const debited = txns.filter((t) => t.type === 'bet_stake').reduce((sum, t) => sum + Math.abs(t.amount), 0);
  assert.equal(debited, 1000 * succeeded, 'ledger matches the successful debits exactly');
});

test('Phase 3 money: route refuses an offer above the balance (400, before any index)', async () => {
  await postSnapshot(sampleSnapshot());
  const beforeBal = (await getUser('phase3@example.com')).balance;
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: beforeBal + 1000 });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(r.data.error || '', /Insufficient balance/);
  assert.equal((await getUser('phase3@example.com')).balance, beforeBal, 'balance unchanged');
  const offers = await queryRows('exchange_offers', { filters: [['userId', '==', bettorId]] });
  assert.equal(offers.length, 0, 'no offer doc created');
});

// --- concurrent offers (INDEX-BLOCKED) ------------------------------------
test('Phase 3 offers [INDEX-BLOCKED]: 5 concurrent offers, balance fits 2 — exactly 2 succeed', async () => {
  await postSnapshot(sampleSnapshot());
  const beforeBal = (await getUser('phase3@example.com')).balance;
  assert.equal(beforeBal, 5000, 'bettor starts at 5000');
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 2000 })));
  const succeeded = results.filter((r) => r.status === 201);
  const refused = results.filter((r) => r.status === 400);
  assert.equal(succeeded.length, 2, `exactly the affordable offers succeed (got ${succeeded.length} x 201, statuses: ${results.map((r) => r.status).join(',')})`);
  assert.equal(refused.length, 3, 'the rest are refused with 400 Insufficient balance');
  assert.equal((await getUser('phase3@example.com')).balance, 1000, 'balance is 5000 - 2x2000');
  const offers = await queryRows('exchange_offers', { filters: [['userId', '==', bettorId]] });
  assert.equal(offers.length, 2, 'exactly two offer docs exist');
});

// --- idempotency ----------------------------------------------------------
test('Phase 3 idempotency: claim layer stores + replays a response, second claim conflicts', async () => {
  const key = 'phase3-unit-replay';
  const fp = 'phase3-unit-fp';
  const entry = {
    eventId: EV, market: 'Match Winner', selection: 'MI Emirates', side: 'back', odds: 1.35,
  };
  const claim = await verifyService.claimIdempotencyKey(null, 'u-phase3', key, fp, entry);
  assert.ok(claim && !claim.conflict, 'first claim inserts');
  const stored = { ok: true, offer: { id: 'offer-x' } };
  assert.equal(await verifyService.updateVerificationOutcome(null, claim, 'VERIFIED', null, 5, 201, JSON.stringify(stored)), true);
  const prior = await verifyService.findReplay(null, 'u-phase3', key);
  assert.ok(prior, 'replay row found');
  assert.equal(prior.response_status, 201);
  assert.deepEqual(JSON.parse(prior.response_json), stored, 'stored response replays byte-identical');
  const second = await verifyService.claimIdempotencyKey(null, 'u-phase3', key, fp, entry);
  assert.ok(second && second.conflict, 'second claim reports a conflict');
  await deleteDoc('verification_log', claim);
});

test('Phase 3 idempotency [INDEX-BLOCKED]: same key + body replays the stored 201, one offer, one debit', async () => {
  await postSnapshot(sampleSnapshot());
  const key = 'phase3-replay-1';
  const body = { eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 };
  const beforeBal = (await getUser('phase3@example.com')).balance;
  const first = await offer(body, { 'Idempotency-Key': key });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  const offerId = first.data.offer.id;
  const second = await offer(body, { 'Idempotency-Key': key });
  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.deepEqual(second.data, first.data, 'replay returns the identical stored response');
  assert.equal((await getUser('phase3@example.com')).balance, beforeBal - 100, 'debited exactly once');
  const offers = await queryRows('exchange_offers', {
    filters: [['userId', '==', bettorId], ['selection', '==', 'MI Emirates']],
  });
  assert.equal(offers.length, 1, 'exactly one offer doc exists');
  assert.equal(offers[0].id, offerId);
});

// --- settlement idempotency -----------------------------------------------
test('Phase 3 settlement: line bets settle once — re-ingest is a no-op', async () => {
  const user = await createUserDirect({ email: 'settle@example.com', balance: 5000 });
  const betId = await insertBet(user.id, 'cbz-990502', 'Match Winner', 'Real Alpha', 1.9, 200);
  assert.equal((await getUser('settle@example.com')).balance, 4800, 'stake debited');
  const score = {
    team1Score: { inngs1: { inningsId: 1, runs: 180, wickets: 6, overs: 20 } },
    team2Score: { inngs1: { inningsId: 2, runs: 150, wickets: 9, overs: 20 } },
  };
  const out = await ingest(fakeRealPayload({
    matchId: 990502, state: 'Complete', status: 'Real Alpha won by 30 runs', score,
  }));
  assert.equal(out.settled, 1, 'one bet settled');
  assert.equal((await getDoc('bets', betId)).status, 'won');
  assert.equal((await getUser('settle@example.com')).balance, 5180, '4800 + 200 x 1.9');
  const again = await ingest(fakeRealPayload({
    matchId: 990502, state: 'Complete', status: 'Real Alpha won by 30 runs', score,
  }));
  assert.equal(again.settled, 0, 're-ingest settles nothing');
  assert.equal((await getUser('settle@example.com')).balance, 5180, 'balance unchanged on re-ingest');
  const wins = await queryRows('transactions', {
    filters: [['userId', '==', user.id], ['type', '==', 'bet_win']],
  });
  assert.equal(wins.length, 1, 'exactly one bet_win ledger row');
});

test('Phase 3 settlement: exchange pairs settle once — second call settles 0, balances frozen', async () => {
  const backer = await createUserDirect({ email: 'exbacker@example.com', balance: 1000 });
  const layer = await createUserDirect({ email: 'exlayer@example.com', balance: 1000 });
  const ev = { id: 'cbz-990503', home: 'Abu Dhabi Knight Riders', away: 'MI Emirates' };
  await setDoc('exchange_pairs', 'test-pair-1', {
    id: 'test-pair-1', event_id: ev.id, market: 'Match Winner',
    selection: 'Abu Dhabi Knight Riders', backer_id: backer.id, layer_id: layer.id,
    stake: 100, liability: 190, odds: 2.9, status: 'open', created_at: new Date().toISOString(),
  });
  await setDoc('exchange_offers', 'test-offer-1', {
    id: 'test-offer-1', event_id: ev.id, market: 'Match Winner',
    selection: 'Abu Dhabi Knight Riders', side: 'back', user_id: backer.id,
    odds: 2.9, stake: 50, escrow_locked: 50, escrow_held: 50, matched_stake: 0,
    status: 'open', created_at: new Date().toISOString(),
  });
  const settled = await exchange.settleExchange(null, changeBalance, ev, 'Abu Dhabi Knight Riders');
  assert.equal(settled, 1, 'one pair settled');
  const pair = await getDoc('exchange_pairs', 'test-pair-1');
  assert.equal(pair.status, 'settled');
  assert.equal(pair.winner, 'backer');
  // Backer: 1000 + 290 pot + 50 unmatched-escrow refund = 1340. Layer untouched.
  assert.equal((await getUser('exbacker@example.com')).balance, 1340);
  assert.equal((await getUser('exlayer@example.com')).balance, 1000);
  const offerRow = await getDoc('exchange_offers', 'test-offer-1');
  assert.equal(offerRow.status, 'settled');
  assert.equal(offerRow.escrow_held, 0);
  const again = await exchange.settleExchange(null, changeBalance, ev, 'Abu Dhabi Knight Riders');
  assert.equal(again, 0, 'second settle settles nothing');
  assert.equal((await getUser('exbacker@example.com')).balance, 1340, 'balances frozen on re-settle');
  assert.equal((await getUser('exlayer@example.com')).balance, 1000);
  const wins = await queryRows('transactions', {
    filters: [['userId', '==', backer.id], ['type', '==', 'exchange_win']],
  });
  assert.equal(wins.length, 1, 'exactly one exchange_win ledger row');
});

// --- live feed survives a Firestore outage --------------------------------
// Same dead-host child pattern as cbvs-slice4.test.js (duplicated: test
// files must not import each other).
async function startChildServer(extraEnv) {
  const childEnv = { ...process.env, ...extraEnv };
  if (!extraEnv.FIRESTORE_EMULATOR_HOST) delete childEnv.FIRESTORE_EMULATOR_HOST;
  else delete childEnv.GOOGLE_APPLICATION_CREDENTIALS;
  const child = spawn(process.execPath, ['-e',
    `const { server } = require(${JSON.stringify(require.resolve('../server/index'))});` +
    `server.listen(0, () => console.log('READY ' + server.address().port));`,
  ], { cwd: __dirname, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child never became ready; stderr: ${stderr.slice(-2000)}`)), 30000);
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/READY (\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited (${code}) before ready; stderr: ${stderr.slice(-2000)}`));
    });
  });
  return { child, base: `http://127.0.0.1:${port}` };
}
const childCall = (childBase) => async (method, p, body, auth, extraHeaders) => {
  const res = await fetch(childBase + p, {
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

test('Phase 3 outage: live feed + scraper ingest keep working with Firestore down; offers fail closed', async () => {
  const childToken = signToken({ id: bettorId, email: 'phase3@example.com', role: 'user' });
  const down = await startChildServer({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:9' });
  try {
    const downCall = childCall(down.base);
    const live = await downCall('GET', '/sports/events');
    assert.equal(live.status, 200, `live feed during outage: ${JSON.stringify(live.data)}`);
    // Scraper ingest is memory-only: it still lands + broadcasts.
    const pushed = await downCall('POST', '/api/scraped-rates', sampleSnapshot(), null, { 'X-Scraper-Key': 'test-scraper-key' });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.data));
    const after = await downCall('GET', '/sports/events');
    assert.equal(after.status, 200);
    // But an offer fails closed — 500, never a false 201.
    const r = await downCall('POST', '/exchange/offer',
      { eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 }, childToken);
    assert.equal(r.status, 500, JSON.stringify(r.data));
    assert.match(r.data.error || '', /Server error/);
  } finally {
    down.child.kill();
  }
});

// --- zero Firestore writes during a live burst ----------------------------
test('Phase 3 live burst: 10 snapshots + 5 ingests cause zero Firestore reads/writes', async () => {
  resetCounters();
  for (let i = 0; i < 10; i++) await postSnapshot(sampleSnapshot());
  for (let m = 990510; m <= 990514; m++) {
    await ingest(fakeRealPayload({ matchId: m, state: 'Preview', status: 'Match starts soon' }));
  }
  await sleep(800); // let the setImmediate fancy sweeps finish
  const c = getCounters();
  assert.equal(c.writes, 0, `live burst must not write to Firestore (writes=${c.writes})`);
  assert.equal(c.reads, 0, `live burst must not read Firestore (reads=${c.reads})`);
  assert.equal(c.deletes, 0, `live burst must not delete in Firestore (deletes=${c.deletes})`);
});
