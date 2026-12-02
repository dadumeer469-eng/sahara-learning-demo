'use strict';
// LEDGER + COMMISSION + SETTLEMENT tests (Exchange Engine Modules
// 11–13) — real server over HTTP + real DB, no stubs except the
// scraper (HTTP posts) and Crex (ingestPayload fixture).
//
//   * double-entry ledger: every balance move writes a balanced
//     debit+credit entry; no balance change without a ledger entry;
//     reconciliation is clean; negative balance impossible.
//   * commission: % on NET POSITIVE winnings only (zero on loss /
//     breakeven), admin % respected, market/user overrides, no double
//     charge on re-settle, corrected results reverse the charge.
//   * settlement: duplicate settle -> single credit; void -> full
//     refund via ledger; corrected result -> reversal + re-settle,
//     exact amounts; unparseable fancy result -> void/refund.
//   * admin-only issuance (owner rule, 2 Dec 2026 07:50 PKT): agents
//     cannot issue demo money; every issuance is audited in the
//     ledger with the issuing admin.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-ledger-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { ingestPayload } = require('../server/realdata');
const { settleEvent, settleEventVoid } = require('../server/settle');
const { createOffer, settleFancyRow, settleFancyFromSnapshot } = require('../server/exchange');
const ledger = require('../server/ledger');
const commission = require('../server/commission');

// Local changeBalance (same shape as the other suites) wrapped by the
// ledger, exactly like the production one in server/index.js — so
// direct settle/createOffer calls in these tests are ledger-covered.
function rawChangeBalance(user, amount, type, note, txnId) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(txnId || `txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const changeBalance = ledger.wrapChangeBalance(db, rawChangeBalance);

const userRow = (email) => db.prepare('SELECT * FROM users WHERE email = ?').get(email);
const balanceOf = (email) => db.prepare('SELECT balance FROM users WHERE email = ?').get(email).balance;
const ledgerFor = (email) => db.prepare('SELECT * FROM ledger_entries WHERE user_id = ? ORDER BY created_at').all(userRow(email).id);
const reconcile = () => ledger.reconcileLedger(db);

const fakeRealPayload = ({ matchId, state, status, t1 = 'Real Alpha', t2 = 'Real Beta' }) => ({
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
      { f_key: 'T1', n: t1, sn: 'RAL' },
      { f_key: 'T2', n: t2, sn: 'RBE' },
    ],
    s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
    v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
    p: [], u: [],
  },
});
const ingest = (payload) => ingestPayload({
  liveStore, db, changeBalance,
  settleEvent, settleEventVoid, payload,
  settleLineBets: require('../server/settle').settleLineBets,
});

let base;
let adminToken;
let agentToken;
let evSeq = 990100;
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
const scrapedSnapshot = (aBack = 2.0, aLay = 2.0, bBack = 2.0, bLay = 2.0) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: 'real-alpha-vs-real-beta',
  home: 'Real Alpha',
  away: 'Real Beta',
  matchOdds: {
    matched: null, matchedValue: null,
    selections: [
      { team: 'Real Alpha', back: { price: aBack, amount: null }, lay: { price: aLay, amount: null }, suspended: false },
      { team: 'Real Beta', back: { price: bBack, amount: null }, lay: { price: bLay, amount: null }, suspended: false },
    ],
  },
});
const seedScraped = async () => {
  const r = await call('POST', '/api/scraped-rates', scrapedSnapshot(), null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200, `seed scraped: ${JSON.stringify(r.data)}`);
};
const makeUser = async (email, balance = 5000) => {
  const adminLogin = adminToken;
  const created = await call('POST', '/admin/users',
    { email, password: 'secret123', initialBalance: balance }, adminLogin);
  assert.equal(created.status, 201, `create ${email}: ${JSON.stringify(created.data)}`);
  const login = await call('POST', '/auth/login', { email, password: 'secret123' });
  assert.equal(login.status, 200);
  return login.data.accessToken;
};
const openEvent = (matchId, t1, t2) => {
  ingest(fakeRealPayload({ matchId, state: 'Preview', status: 'Match starts soon', t1: t1 || 'Real Alpha', t2: t2 || 'Real Beta' }));
  return liveStore.getEvent(`cbz-${matchId}`);
};
// One matched MW pair via direct createOffer (resting book, no house
// fill): backer stakes 100 @ 2.0, layer lays 100 @ 2.0 -> pot 200.
const seedMwPair = async (ev, backerEmail, layerEmail, stake = 100, odds = 2.0) => {
  await seedScraped();
  const back = createOffer(db, liveStore, changeBalance, userRow(backerEmail),
    { eventId: ev.id, selection: 'Real Alpha', side: 'back', odds, stake }, {});
  assert.ok(back.offer, `back offer: ${JSON.stringify(back)}`);
  const lay = createOffer(db, liveStore, changeBalance, userRow(layerEmail),
    { eventId: ev.id, selection: 'Real Alpha', side: 'lay', odds, stake }, {});
  assert.ok(lay.pairs.length >= 1, `lay matched: ${JSON.stringify(lay)}`);
  return lay.pairs[0];
};
const setCommissionRate = async (rate) => {
  const r = await call('POST', '/admin/settings', { key: 'exchange_commission_pct', value: rate }, adminToken);
  assert.equal(r.status, 200, `set rate ${rate}: ${JSON.stringify(r.data)}`);
};

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const agent = await call('POST', '/admin/agents',
    { email: 'ledgeragent@example.com', password: 'secret123', commissionPct: 20, creditLimit: 100000, initialBalance: 10000 }, adminToken);
  assert.equal(agent.status, 201);
  agentToken = (await call('POST', '/auth/login', { email: 'ledgeragent@example.com', password: 'secret123' })).data.accessToken;
  for (const n of ['a', 'b', 'c', 'd']) await makeUser(`${n}@example.com`);
});
after(() => server.close());

test('ledger: admin issuance is audited with the issuing admin; reconcile is clean', async () => {
  const before = balanceOf('a@example.com');
  const r = await call('POST', '/admin/topup', { userId: userRow('a@example.com').id, amount: 1000 }, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.balance, before + 1000);
  const entries = ledgerFor('a@example.com').filter((e) => e.type === 'topup' && e.amount === 1000);
  assert.equal(entries.length, 1, 'exactly one ledger entry for the top-up');
  assert.equal(entries[0].debit_account, 'deposit');
  assert.equal(entries[0].credit_account, 'available');
  assert.equal(entries[0].actor_email, 'admin@sahara.local');
  assert.equal(entries[0].actor_id, 'user-admin');
  const rec = reconcile();
  assert.equal(rec.ok, true, `reconcile clean: ${JSON.stringify(rec)}`);
  assert.equal(rec.totalDebited, rec.totalCredited);
  assert.deepEqual(rec.unledgeredTransactions, []);
  assert.deepEqual(rec.negativeBalances, []);
  assert.deepEqual(rec.balanceMismatches, []);
});

test('ledger: no balance change without a ledger entry (offer + settle path)', async () => {
  await setCommissionRate(0);
  const ev = openEvent(++evSeq);
  const beforeA = balanceOf('a@example.com');
  const beforeB = balanceOf('b@example.com');
  await seedMwPair(ev, 'a@example.com', 'b@example.com');
  assert.equal(balanceOf('a@example.com'), beforeA - 100); // escrow locked
  assert.equal(balanceOf('b@example.com'), beforeB - 100);
  // Both escrow locks have ledger entries (available -> reserve).
  const lockA = ledgerFor('a@example.com').filter((e) => e.type === 'exchange_lock');
  assert.ok(lockA.length >= 1 && lockA[lockA.length - 1].debit_account === 'available'
    && lockA[lockA.length - 1].credit_account === 'reserved-stake');
  const lockB = ledgerFor('b@example.com').filter((e) => e.type === 'exchange_lock');
  assert.ok(lockB.length >= 1 && lockB[lockB.length - 1].debit_account === 'available'
    && lockB[lockB.length - 1].credit_account === 'reserved-liability');
  const settled = settleEvent(db, changeBalance, ev, 'Real Alpha', { winner: 'Real Alpha' });
  assert.ok(settled >= 1);
  assert.equal(balanceOf('a@example.com'), beforeA - 100 + 200); // pot, rate 0
  assert.equal(balanceOf('b@example.com'), beforeB - 100);
  const winA = ledgerFor('a@example.com').filter((e) => e.type === 'exchange_win');
  assert.ok(winA.length >= 1 && winA[winA.length - 1].debit_account === 'settled');
  assert.equal(reconcile().ok, true, 'reconcile clean after settle');
});

test('ledger: negative available balance is impossible', async () => {
  const u = userRow('c@example.com');
  const before = u.balance;
  assert.throws(
    () => changeBalance(u, -(before + 1), 'deduct', 'overdraft attempt'),
    /below zero/i);
  assert.equal(balanceOf('c@example.com'), before, 'balance unchanged after refused move');
  // Route level: withdrawing more than the balance is a 400.
  const r = await call('POST', `/admin/users/${u.id}/credit`, { amount: -(before + 1) }, adminToken);
  assert.equal(r.status, 400);
  assert.equal(reconcile().ok, true);
});

test('commission: default rate 0 — winner takes the full pot, no charge row', async () => {
  await setCommissionRate(0);
  const ev = openEvent(++evSeq);
  const beforeA = balanceOf('a@example.com');
  const beforeHouse = balanceOf('house@sahara.local');
  const pair = await seedMwPair(ev, 'a@example.com', 'b@example.com');
  settleEvent(db, changeBalance, ev, 'Real Alpha', { winner: 'Real Alpha' });
  assert.equal(balanceOf('a@example.com'), beforeA - 100 + 200);
  assert.equal(balanceOf('house@sahara.local'), beforeHouse, 'house takes nothing at rate 0');
  assert.equal(
    db.prepare('SELECT COUNT(*) c FROM commission_charges WHERE settlement_id = ?').get(`pair:${pair.id}`).c,
    0, 'no charge row at rate 0');
});

test('commission: charged on net-positive winnings only — gross, commission, net kept separate', async () => {
  await setCommissionRate(5);
  const ev = openEvent(++evSeq);
  const beforeA = balanceOf('a@example.com');
  const beforeB = balanceOf('b@example.com');
  const beforeHouse = balanceOf('house@sahara.local');
  const pair = await seedMwPair(ev, 'a@example.com', 'b@example.com');
  settleEvent(db, changeBalance, ev, 'Real Alpha', { winner: 'Real Alpha' });
  // Backer wins: pot 200, gross = liability 100, commission 5% = 5, net 195.
  assert.equal(balanceOf('a@example.com'), beforeA - 100 + 195);
  assert.equal(balanceOf('b@example.com'), beforeB - 100, 'loser pays no commission');
  assert.equal(balanceOf('house@sahara.local'), beforeHouse + 5, 'house keeps the 5');
  const charge = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?').get(`pair:${pair.id}`);
  assert.ok(charge, 'charge row exists');
  assert.equal(charge.gross, 100);
  assert.equal(charge.rate, 5);
  assert.equal(charge.amount, 5);
  assert.equal(charge.status, 'charged');
  // Unit-level: loss and breakeven are never charged.
  assert.equal(commission.computeCommission(-50, 5), 0);
  assert.equal(commission.computeCommission(0, 5), 0);
  assert.equal(commission.computeCommission(100, 0), 0);
  assert.equal(commission.computeCommission(101, 5), 5); // Math.round per step
  await setCommissionRate(0);
});

test('commission: admin % change respected; market and user overrides', async () => {
  await setCommissionRate(10);
  assert.equal(commission.getExchangeCommissionRate(db, { market: 'Match Winner', userId: userRow('a@example.com').id }), 10);
  // Market override: Fancy 20% beats the 10% base.
  commission.setOverride(db, 'market', 'Fancy', 20, 'user-admin');
  assert.equal(commission.getExchangeCommissionRate(db, { market: 'Fancy', userId: userRow('a@example.com').id }), 20);
  assert.equal(commission.getExchangeCommissionRate(db, { market: 'Match Winner', userId: userRow('a@example.com').id }), 10);
  // User override beats both.
  commission.setOverride(db, 'user', userRow('a@example.com').id, 0, 'user-admin');
  assert.equal(commission.getExchangeCommissionRate(db, { market: 'Fancy', userId: userRow('a@example.com').id }), 0);
  assert.equal(commission.getExchangeCommissionRate(db, { market: 'Fancy', userId: userRow('b@example.com').id }), 20);
  // Fancy settle at the 20% market rate (user b has no override).
  const ev = openEvent(++evSeq);
  const beforeB = balanceOf('b@example.com');
  const beforeHouse = balanceOf('house@sahara.local');
  // Seed a fancy pair directly (low lines can never match via the
  // route — tick tolerance; see tests/fancy-contract-matrix.test.js).
  const now = new Date().toISOString();
  const backId = `off-${crypto.randomUUID().slice(0, 8)}`;
  const layId = `off-${crypto.randomUUID().slice(0, 8)}`;
  changeBalance(userRow('b@example.com'), -100, 'exchange_lock', 'Exchange yes offer locked: 20 Over AB @ 157 (stake 100)');
  changeBalance(userRow('c@example.com'), -100, 'exchange_lock', 'Exchange no offer locked: 20 Over AB @ 156 (stake 100)');
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(backId, userRow('b@example.com').id, ev.id, 'Fancy', '20 Over AB', 'yes', 157, 100, 100, 0, 100, 'matched', now);
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(layId, userRow('c@example.com').id, ev.id, 'Fancy', '20 Over AB', 'no', 156, 100, 100, 0, 100, 'matched', now);
  const pairId = `pair-${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id,
              backer_id, layer_id, odds, stake, liability, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pairId, ev.id, 'Fancy', '20 Over AB', backId, layId,
      userRow('b@example.com').id, userRow('c@example.com').id, 157, 100, 100, 'open', now);
  settleFancyRow(db, changeBalance, ev, '20 Over AB', { type: 'yes' });
  // Yes wins: pot 200, gross 100, commission 20% = 20, net 180.
  assert.equal(balanceOf('b@example.com'), beforeB - 100 + 180);
  assert.equal(balanceOf('house@sahara.local'), beforeHouse + 20);
  const charge = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?').get(`pair:${pairId}`);
  assert.ok(charge && charge.rate === 20 && charge.amount === 20);
  commission.clearOverride(db, 'market', 'Fancy');
  commission.clearOverride(db, 'user', userRow('a@example.com').id);
  await setCommissionRate(0);
});

test('settlement: duplicate settle -> single credit, no double commission', async () => {
  await setCommissionRate(5);
  const ev = openEvent(++evSeq);
  const beforeA = balanceOf('a@example.com');
  const beforeHouse = balanceOf('house@sahara.local');
  const pair = await seedMwPair(ev, 'a@example.com', 'b@example.com');
  const first = settleEvent(db, changeBalance, ev, 'Real Alpha', { winner: 'Real Alpha' });
  assert.ok(first >= 1);
  const afterFirstA = balanceOf('a@example.com');
  const afterFirstHouse = balanceOf('house@sahara.local');
  assert.equal(afterFirstA, beforeA - 100 + 195);
  assert.equal(afterFirstHouse, beforeHouse + 5);
  const second = settleEvent(db, changeBalance, ev, 'Real Alpha', { winner: 'Real Alpha' });
  assert.equal(second, 0, 'duplicate settle is a no-op');
  assert.equal(balanceOf('a@example.com'), afterFirstA, 'no second credit');
  assert.equal(balanceOf('house@sahara.local'), afterFirstHouse, 'no second commission');
  assert.equal(
    db.prepare('SELECT COUNT(*) c FROM commission_charges WHERE settlement_id = ?').get(`pair:${pair.id}`).c,
    1, 'exactly one charge row');
  assert.equal(reconcile().ok, true);
  await setCommissionRate(0);
});

test('settlement: void -> full refund via ledger', async () => {
  await setCommissionRate(0);
  const ev = openEvent(++evSeq);
  const beforeA = balanceOf('a@example.com');
  const beforeB = balanceOf('b@example.com');
  await seedMwPair(ev, 'a@example.com', 'b@example.com');
  assert.equal(balanceOf('a@example.com'), beforeA - 100);
  const refunded = settleEventVoid(db, changeBalance, ev, { reason: 'abandoned' });
  assert.ok(refunded >= 1);
  assert.equal(balanceOf('a@example.com'), beforeA, 'stake refunded in full');
  assert.equal(balanceOf('b@example.com'), beforeB, 'liability refunded in full');
  const refunds = ledgerFor('a@example.com').filter((e) => e.type === 'exchange_refund');
  assert.ok(refunds.length >= 1, 'refund ledger entry exists');
  // A second void is a no-op.
  assert.equal(settleEventVoid(db, changeBalance, ev, { reason: 'abandoned' }), 0);
  assert.equal(balanceOf('a@example.com'), beforeA);
  assert.equal(reconcile().ok, true);
});

test('settlement: corrected result -> reversal + re-settle, exact amounts', async () => {
  await setCommissionRate(0);
  const ev = openEvent(++evSeq);
  const beforeA = balanceOf('a@example.com');
  const beforeB = balanceOf('b@example.com');
  await seedMwPair(ev, 'a@example.com', 'b@example.com');
  settleEvent(db, changeBalance, ev, 'Real Alpha', { winner: 'Real Alpha' });
  assert.equal(balanceOf('a@example.com'), beforeA - 100 + 200); // A won
  assert.equal(balanceOf('b@example.com'), beforeB - 100);
  // Correct the result: Real Beta wins instead.
  const corrected = settleEvent(db, changeBalance, ev, 'Real Beta', { winner: 'Real Beta' });
  assert.ok(corrected >= 1);
  // Reversal takes ONLY the payout back (the escrow stays locked
  // inside the reopened pair); re-settle pays the pot to the new
  // winner. A: 5100 - 200 = 4900 (lost the stake). B: 4900 + 200 = 5100.
  assert.equal(balanceOf('a@example.com'), beforeA - 100);
  assert.equal(balanceOf('b@example.com'), beforeB + 100);
  const reversals = ledgerFor('a@example.com').filter((e) => e.type === 'settlement_reversal');
  assert.ok(reversals.length >= 1, 'reversal ledger entry exists');
  const rec = db.prepare("SELECT * FROM settlement_records WHERE event_id = ? AND market = 'Match Winner'").get(ev.id);
  assert.ok(rec && rec.result === 'Real Beta' && rec.result_type === 'corrected');
  assert.equal(reconcile().ok, true);
});

test('commission: corrected result reverses the charge (no double charge)', async () => {
  await setCommissionRate(5);
  const ev = openEvent(++evSeq);
  const beforeA = balanceOf('a@example.com');
  const beforeB = balanceOf('b@example.com');
  const beforeHouse = balanceOf('house@sahara.local');
  const pair = await seedMwPair(ev, 'a@example.com', 'b@example.com');
  settleEvent(db, changeBalance, ev, 'Real Alpha', { winner: 'Real Alpha' });
  assert.equal(balanceOf('a@example.com'), beforeA - 100 + 195);
  assert.equal(balanceOf('house@sahara.local'), beforeHouse + 5);
  // Correct to Real Beta: A's charge reverses, B is charged fresh.
  settleEvent(db, changeBalance, ev, 'Real Beta', { winner: 'Real Beta' });
  assert.equal(balanceOf('a@example.com'), beforeA - 100, 'A lost the stake');
  assert.equal(balanceOf('b@example.com'), beforeB + 95, 'B wins net of 5% commission (4900 + 195)');
  assert.equal(balanceOf('house@sahara.local'), beforeHouse + 5, 'house kept exactly one 5 commission');
  const charges = db.prepare('SELECT * FROM commission_charges WHERE settlement_id = ?').all(`pair:${pair.id}`);
  assert.equal(charges.length, 1, 'one charge row for the pair');
  assert.equal(charges[0].status, 'charged');
  assert.equal(charges[0].amount, 5);
  await setCommissionRate(0);
});

test('fancy: unparseable result voids and refunds instead of stranding money', async () => {
  await setCommissionRate(0);
  // Distinct team names: the snapshot sweep matches events by team
  // name, so this case must not touch the earlier cases' events.
  const ev = openEvent(++evSeq, 'Unparse Alpha', 'Unparse Beta');
  const beforeB = balanceOf('b@example.com');
  const beforeC = balanceOf('c@example.com');
  const now = new Date().toISOString();
  const backId = `off-${crypto.randomUUID().slice(0, 8)}`;
  const layId = `off-${crypto.randomUUID().slice(0, 8)}`;
  changeBalance(userRow('b@example.com'), -100, 'exchange_lock', 'Exchange yes offer locked: 20 Over AB @ 157 (stake 100)');
  changeBalance(userRow('c@example.com'), -100, 'exchange_lock', 'Exchange no offer locked: 20 Over AB @ 156 (stake 100)');
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(backId, userRow('b@example.com').id, ev.id, 'Fancy', '20 Over AB', 'yes', 157, 100, 100, 0, 100, 'matched', now);
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(layId, userRow('c@example.com').id, ev.id, 'Fancy', '20 Over AB', 'no', 156, 100, 100, 0, 100, 'matched', now);
  db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id,
              backer_id, layer_id, odds, stake, liability, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`pair-${crypto.randomUUID().slice(0, 8)}`, ev.id, 'Fancy', '20 Over AB', backId, layId,
      userRow('b@example.com').id, userRow('c@example.com').id, 157, 100, 100, 'open', now);
  const out = settleFancyFromSnapshot(db, liveStore, changeBalance, {
    home: 'Unparse Alpha', away: 'Unparse Beta',
    fancy: [{ name: '20 Over AB', result: '??? unclear ???' }],
  });
  assert.equal(out.rows, 1, 'unparseable row counted as settled (void)');
  assert.equal(balanceOf('b@example.com'), beforeB, 'yes side refunded in full');
  assert.equal(balanceOf('c@example.com'), beforeC, 'no side refunded in full');
  const pair = db.prepare("SELECT * FROM exchange_pairs WHERE event_id = ? AND market = 'Fancy'").get(ev.id);
  assert.equal(pair.status, 'refunded');
  assert.equal(pair.winner, 'void');
  assert.equal(reconcile().ok, true);
});

test('admin-only issuance: agents cannot issue demo money; no self-top-up path', async () => {
  const playerId = userRow('d@example.com').id;
  const before = balanceOf('d@example.com');
  // Agent top-up / credit / deduct: all 403, even for own downline.
  assert.equal((await call('POST', '/admin/topup', { userId: playerId, amount: 100 }, agentToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${playerId}/credit`, { amount: 100 }, agentToken)).status, 403);
  assert.equal((await call('POST', '/admin/deduct', { userId: playerId, amount: 100 }, agentToken)).status, 403);
  assert.equal(balanceOf('d@example.com'), before, 'no money moved');
  // Agent creating a player with an initial balance: refused.
  assert.equal((await call('POST', '/admin/users',
    { email: 'agentfunded@example.com', password: 'secret123', initialBalance: 100 }, agentToken)).status, 400);
  // The old user top-up request flow stays gone (reuse, not rebuilt):
  // no creation endpoint, approve/reject stay deleted, list is master-only.
  assert.equal((await call('POST', '/wallet/topup-request', { amount: 100 }, (await call('POST', '/auth/login', { email: 'd@example.com', password: 'secret123' })).data.accessToken)).status, 404);
  assert.equal((await call('GET', '/admin/topup-requests', null, agentToken)).status, 403);
  assert.equal((await call('GET', '/admin/topup-requests', null, adminToken)).status, 200);
  // Admin issuance works and is audited with the admin's name.
  const r = await call('POST', '/admin/topup', { userId: playerId, amount: 250 }, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.balance, before + 250);
  const entry = ledgerFor('d@example.com').find((e) => e.type === 'topup' && e.amount === 250);
  assert.ok(entry && entry.actor_email === 'admin@sahara.local');
  const audit = await call('GET', '/admin/ledger/issuance?limit=10', null, adminToken);
  assert.equal(audit.status, 200);
  assert.ok(audit.data.some((e) => e.user_id === playerId && e.amount === 250));
  assert.equal((await call('GET', '/admin/ledger/issuance', null, agentToken)).status, 403);
  assert.equal((await call('GET', '/admin/ledger/reconcile', null, agentToken)).status, 403);
  assert.equal(reconcile().ok, true);
});
