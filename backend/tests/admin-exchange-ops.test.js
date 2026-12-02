'use strict';
// Admin Exchange Ops tests (worker D) — GET /admin/exchange/overview,
// /admin/exchange/exposure, /admin/exchange/settlements (master-only),
// plus the AGENT GUARDS: agents can never modify source odds, bypass
// market locks, manipulate settlements, or ISSUE demo credits.
// OWNER RULE (2 Dec 2026, 07:50 PKT): demo money is issued ONLY by the
// master admin — no user self-deposit, no payment gateway, no agent
// deposits (overrides Module 14's "agent deposits" line).
// OWNER RULE (2 Dec 2026, 08:32 PKT — supersedes the 08:29
// withdraw-only rule): an agent may ADD to and WITHDRAW from a player
// in its own downline ONLY — an add is funded from the agent's OWN
// balance (the agent never creates money), a withdrawal returns the
// money to the agent's balance. Both are transfers, never issuance.
// The pure-add endpoint POST /admin/topup stays master-only, and
// creating a player with initial credits stays master-only. See
// tests/agent-money.test.js for the full matrix. Same harness as
// tests/betlock-integration.test.js: temp SAHARA_DB, server on an
// ephemeral port, real HTTP (no stubs except the scraper push + Crex
// ingestPayload fixture).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-exchange-ops-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const ledger = require('../server/ledger');
const { ingestPayload } = require('../server/realdata');

let base;
let adminToken;
let agentToken;
let agentId;
let userAId; let userBId; let playerPId;
const EV = 'cbz-990401';
const MATCH_KEY = 'abu-dhabi-knight-riders-vs-mi-emirates';
const INSTANCE = 'test-instance-1';
let seq = 0;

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
const loginAs = async (email, password) => {
  const r = await call('POST', '/auth/login', { email, password });
  assert.equal(r.status, 200, `login failed for ${email}: ${JSON.stringify(r.data)}`);
  return r.data.accessToken;
};
const balanceOf = (id) => db.prepare('SELECT balance FROM users WHERE id = ?').get(id).balance;
const txnCount = () => db.prepare('SELECT COUNT(*) c FROM transactions').get().c;
const openPairsCount = () => db.prepare("SELECT COUNT(*) c FROM exchange_pairs WHERE status = 'open'").get().c;
const uid = (p) => `${p}-${require('node:crypto').randomUUID().slice(0, 8)}`;
const T = (n) => `2026-12-02T00:00:${String(n).padStart(2, '0')}.000Z`;

// ---------------------------------------------------------------------------
// Hand-computed fixtures (inserted directly so every expected figure is
// derived here, not from the code under test).
//
// Users: A (balance 9200), B (4500), P (agent's player, 1000). Ledger:
//   A: +10000 topup -> 10000; -1000 bet_stake -> 9000; +200 bet_win -> 9200
//   B: +5000 topup -> 5000; -500 bet_stake -> 4500
//   P: +1000 topup -> 1000
// Plus the 3 seeded bot/house rows (+1,000,000 x2, +10,000,000).
//   => creditTotal = 12,000,000 + 10,200 + 5,000 + 1,000 = 12,016,200
//   => debitTotal  = 1,000 + 500 = 1,500; txn count = 3 + 3 + 2 + 1 = 9
//
// Pairs (backer/layer, odds, stake, liability, status, winner):
//   P1 ev-1 MW 'Team A': A backer / bot-1 layer, 2.0, 1000/1000, open
//   P2 ev-1 MW 'Team B': bot-2 backer / B layer, 3.0, 500/1000, open
//   P3 ev-2 Fancy '10 Over': A backer / bot-1 layer, 150, 200/200, settled backer
//   P4 ev-2 MW 'Team A': bot-2 backer / A layer, 2.5, 400/600, settled layer
//   => matchedVolume = 1000+500+200+400 = 2100; openPositions = 2
//   => backExposure = 1000+500 = 1500; layLiability = 1000+1000 = 2000
// Offers (unmatched escrow): O1 A ev-1 back 300 held; O2 B ev-1 lay 300 held
//   => unmatchedEscrow = 600; outstanding = 1500+2000+600 = 4100
// House floating (bots only; open pairs + open legacy bets):
//   P1 bot-1 layer: backer-wins -1000 / layer-wins +1000
//   P2 bot-2 backer: backer-wins +1000 / layer-wins -500
//   B1 open legacy bet (A, ev-1, odds 2.0, stake 500, return 1000):
//     house best max(500, -500) = +500, worst min(500, -500) = -500
//   => bestCase = 1000+1000+500 = 2500; worstCase = -1000-500-500 = -2000
// House settled P/L: P3 bot-1 layer -200; P4 bot-2 backer -400;
//   B2 legacy lost (B, stake 1000) house +1000; B3 legacy won (A, 600-200)
//   house -400  => total = -200-400+1000-400 = 0
// Commission: +150 commission, -50 reversal => revenue 100
// ---------------------------------------------------------------------------
function seedFixtures() {
  const insertTxn = (userId, type, amount, after, n) => {
    const txnId = uid('txn');
    db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(txnId, userId, type, amount, after, 'exchange-ops fixture', T(n));
    // Coordinator merge: every seeded transaction gets its matching
    // double-entry ledger row (refId = txn id), exactly as the wrapped
    // changeBalance would write it — otherwise the unified
    // reconciliation flags these rows as unledgered pre-ledger history.
    const mapped = ledger.accountsForType(type, amount, 'exchange-ops fixture');
    ledger.recordLedgerEntry(db, {
      userId, type,
      debitAccount: mapped.debitAccount, creditAccount: mapped.creditAccount,
      amount: Math.abs(amount), refType: 'transaction', refId: txnId,
      actorId: type === 'topup' ? 'user-admin' : null,
      actorEmail: type === 'topup' ? 'admin@sahara.local' : null,
      note: 'exchange-ops fixture',
    });
  };
  insertTxn(userAId, 'topup', 10000, 10000, 1);
  insertTxn(userAId, 'bet_stake', -1000, 9000, 2);
  insertTxn(userAId, 'bet_win', 200, 9200, 3);
  insertTxn(userBId, 'topup', 5000, 5000, 4);
  insertTxn(userBId, 'bet_stake', -500, 4500, 5);
  insertTxn(playerPId, 'topup', 1000, 1000, 6);
  db.prepare('UPDATE users SET balance = 9200 WHERE id = ?').run(userAId);
  db.prepare('UPDATE users SET balance = 4500 WHERE id = ?').run(userBId);
  db.prepare('UPDATE users SET balance = 1000 WHERE id = ?').run(playerPId);

  const insertPair = (id, ev, market, sel, backer, layer, odds, stake, liab, status, winner, n) => {
    db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id,
      backer_id, layer_id, odds, stake, liability, status, winner, created_at, settled_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, ev, market, sel, `${id}-bo`, `${id}-lo`, backer, layer, odds, stake, liab, status, winner,
        T(n), status === 'open' ? null : T(n));
  };
  insertPair('pair-p1', 'ev-1', 'Match Winner', 'Team A', userAId, 'user-bot-1', 2.0, 1000, 1000, 'open', null, 10);
  insertPair('pair-p2', 'ev-1', 'Match Winner', 'Team B', 'user-bot-2', userBId, 3.0, 500, 1000, 'open', null, 11);
  insertPair('pair-p3', 'ev-2', 'Fancy', '10 Over', userAId, 'user-bot-1', 150, 200, 200, 'settled', 'backer', 12);
  insertPair('pair-p4', 'ev-2', 'Match Winner', 'Team A', 'user-bot-2', userAId, 2.5, 400, 600, 'settled', 'layer', 13);

  const insertOffer = (id, userId, ev, market, sel, side, odds, stake, held, status, n) => {
    db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
      escrow_locked, escrow_held, matched_stake, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, userId, ev, market, sel, side, odds, stake, held, held, 0, status, T(n), T(n));
  };
  insertOffer('offer-o1', userAId, 'ev-1', 'Match Winner', 'Team A', 'back', 2.0, 300, 300, 'open', 14);
  insertOffer('offer-o2', userBId, 'ev-1', 'Match Winner', 'Team B', 'lay', 4.0, 100, 300, 'partially_matched', 15);

  const insertBet = (id, userId, ev, sel, odds, stake, ret, status, n) => {
    db.prepare(`INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at, settled_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, userId, ev, 'Match Winner', sel, odds, stake, ret, status, T(n), status === 'open' ? null : T(n));
  };
  insertBet('bet-b1', userAId, 'ev-1', 'Team A', 2.0, 500, 1000, 'open', 16);
  insertBet('bet-b2', userBId, 'ev-2', 'Team B', 1.5, 1000, 1500, 'lost', 17);
  insertBet('bet-b3', userAId, 'ev-2', 'Team A', 3.0, 200, 600, 'won', 18);

  db.prepare(`INSERT INTO commission_entries (id, agent_id, period, source_bet_id, ggr, rate, amount, kind, note, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('ce-1', agentId, '2026-W48', null, 1000, 20, 150, 'commission', 'fixture', T(20));
  db.prepare(`INSERT INTO commission_entries (id, agent_id, period, source_bet_id, ggr, rate, amount, kind, note, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('ce-2', agentId, '2026-W48', null, 500, 20, -50, 'reversal', 'fixture', T(21));
}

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
function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid('txn'), user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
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
  ],
  seq: ++seq,
  instanceId: INSTANCE,
  version: '1.2.14',
  ...overrides,
});
const postSnapshot = async (snap) => {
  const r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200, `post snapshot: ${JSON.stringify(r.data)}`);
  return r;
};

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = await loginAs('admin@sahara.local', 'admin1234');
  const mkUser = async (email, extra) => {
    const r = await call('POST', '/admin/users', { email, password: 'secret123', initialBalance: 0, ...(extra || {}) }, adminToken);
    assert.equal(r.status, 201, `create ${email}: ${JSON.stringify(r.data)}`);
    return r.data.user;
  };
  const agent = await mkUser('ops-agent@example.com', { role: 'agent' });
  agentId = agent.id;
  agentToken = await loginAs('ops-agent@example.com', 'secret123');
  userAId = (await mkUser('ops-a@example.com')).id;
  userBId = (await mkUser('ops-b@example.com')).id;
  playerPId = (await mkUser('ops-p@example.com', { parentId: agentId })).id;
  seedFixtures();
});
after(() => server.close());

// --- overview: every figure hand-computed from the fixtures ---------------
test('exchange overview: figures match the hand-computed fixtures', async () => {
  const r = await call('GET', '/admin/exchange/overview', null, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const d = r.data;
  assert.equal(d.totalMatchedVolume, 2100, 'matched volume = 1000+500+200+400');
  assert.equal(d.totalOpenPositions, 2);
  assert.equal(d.totalBackExposure, 1500, 'open backer stakes 1000+500');
  assert.equal(d.totalLayLiability, 2000, 'open layer liabilities 1000+1000');
  assert.equal(d.totalOutstandingExposure, 4100, '1500+2000+600 unmatched escrow');
  assert.deepEqual(
    { bestCase: d.totalFloatingPl.bestCase, worstCase: d.totalFloatingPl.worstCase },
    { bestCase: 2500, worstCase: -2000 },
    'house floating range over open bot pairs + open legacy bet',
  );
  assert.equal(d.totalSettledPl, 0, 'house settled: -200-400+1000-400');
  assert.equal(d.commissionRevenue, 100, '150 commission - 50 reversal');
  assert.deepEqual(d.suspendedMarkets, [], 'no locks yet');
  assert.equal(d.pendingSettlements.length, 1, 'only ev-1 has open pairs');
  assert.equal(d.pendingSettlements[0].eventId, 'ev-1');
  assert.equal(d.pendingSettlements[0].openPairs, 2);
  assert.equal(d.pendingSettlements[0].totalStake, 1500);
  assert.equal(d.pendingSettlements[0].totalLiability, 2000);
  assert.equal(d.sourceHealth.status, 'down', 'no scraper push yet');
  assert.equal(d.sourceHealth.matchesTotal, 0);
  assert.deepEqual(d.reconciliation, {
    ledgerBalanced: true,
    debitTotal: 1500,
    creditTotal: 12016200,
    balanceMismatch: 0,
    transactionCount: 9,
  });
  assert.deepEqual(d.recentCreditIssuance, [], 'no credit issued yet in this DB');
  assert.equal(d.currency, 'DEMO');
  assert.equal(d.virtual, true);
});

// --- exposure ---------------------------------------------------------------
test('exchange exposure by=market: one row per event+market, hand-computed', async () => {
  const r = await call('GET', '/admin/exchange/exposure?by=market', null, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.by, 'market');
  assert.equal(r.data.rows.length, 1, 'only ev-1 has open pairs/offers');
  const row = r.data.rows[0];
  assert.equal(row.eventId, 'ev-1');
  assert.equal(row.market, 'Match Winner');
  assert.equal(row.openPairs, 2);
  assert.equal(row.totalBackExposure, 1500);
  assert.equal(row.totalLayLiability, 2000);
  assert.equal(row.unmatchedEscrow, 600);
  assert.equal(row.openOffers, 2);
  assert.equal(row.totalOutstandingExposure, 4100);
});

test('exchange exposure by=user: per-user locked money, hand-computed', async () => {
  const r = await call('GET', '/admin/exchange/exposure?by=user', null, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.by, 'user');
  const byId = Object.fromEntries(r.data.rows.map((x) => [x.userId, x]));
  assert.deepEqual(
    { openPairs: byId[userAId].openPairs, backStake: byId[userAId].backStake, layLiability: byId[userAId].layLiability, unmatchedEscrow: byId[userAId].unmatchedEscrow, totalLocked: byId[userAId].totalLocked },
    { openPairs: 1, backStake: 1000, layLiability: 0, unmatchedEscrow: 300, totalLocked: 1300 },
  );
  assert.deepEqual(
    { openPairs: byId[userBId].openPairs, backStake: byId[userBId].backStake, layLiability: byId[userBId].layLiability, unmatchedEscrow: byId[userBId].unmatchedEscrow, totalLocked: byId[userBId].totalLocked },
    { openPairs: 1, backStake: 0, layLiability: 1000, unmatchedEscrow: 300, totalLocked: 1300 },
  );
  assert.equal(byId['user-bot-1'].layLiability, 1000);
  assert.equal(byId['user-bot-1'].totalLocked, 1000);
  assert.equal(byId['user-bot-2'].backStake, 500);
  assert.equal(byId['user-bot-2'].totalLocked, 500);
  assert.ok(byId['user-bot-1'].isBot, 'bot rows are flagged');
  assert.equal(byId[userAId].isBot, false);
});

test('exchange exposure: invalid by is a 400', async () => {
  const r = await call('GET', '/admin/exchange/exposure?by=team', null, adminToken);
  assert.equal(r.status, 400);
});

// --- settlements -------------------------------------------------------------
test('exchange settlements: pending / settled / void lists with realised P/L', async () => {
  const pending = await call('GET', '/admin/exchange/settlements?status=pending', null, adminToken);
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.status, 'pending');
  assert.equal(pending.data.rows.length, 2);
  assert.deepEqual(pending.data.rows.map((x) => x.id).sort(), ['pair-p1', 'pair-p2']);
  assert.equal(pending.data.rows.find((x) => x.id === 'pair-p1').backerEmail, 'ops-a@example.com');
  assert.equal(pending.data.rows.find((x) => x.id === 'pair-p1').layerEmail, 'bot-market-1@sahara.local');

  const settled = await call('GET', '/admin/exchange/settlements?status=settled', null, adminToken);
  assert.equal(settled.status, 200);
  assert.equal(settled.data.rows.length, 2);
  const p3 = settled.data.rows.find((x) => x.id === 'pair-p3');
  assert.equal(p3.winner, 'backer');
  assert.equal(p3.realisedBacker, 200, 'winning backer gains the liability');
  assert.equal(p3.realisedLayer, -200, 'losing layer loses the liability');
  const p4 = settled.data.rows.find((x) => x.id === 'pair-p4');
  assert.equal(p4.winner, 'layer');
  assert.equal(p4.realisedBacker, -400, 'losing backer loses the stake');
  assert.equal(p4.realisedLayer, 400, 'winning layer gains the stake');

  const voided = await call('GET', '/admin/exchange/settlements?status=void', null, adminToken);
  assert.equal(voided.status, 200);
  assert.equal(voided.data.rows.length, 0, 'no voided/refunded pairs in the fixtures');

  const bad = await call('GET', '/admin/exchange/settlements?status=bogus', null, adminToken);
  assert.equal(bad.status, 400);
});

// --- role gating --------------------------------------------------------------
test('exchange endpoints are master-only: 401 unauth, 403 agent and player', async () => {
  const userToken = await loginAs('ops-a@example.com', 'secret123');
  for (const p of ['/admin/exchange/overview', '/admin/exchange/exposure', '/admin/exchange/settlements']) {
    assert.equal((await call('GET', p)).status, 401, `${p} unauth`);
    assert.equal((await call('GET', p, null, agentToken)).status, 403, `${p} agent`);
    assert.equal((await call('GET', p, null, userToken)).status, 403, `${p} player`);
  }
});

// --- admin reads are audit-logged ---------------------------------------------
test('exchange reads are audit-logged in admin_audit_log', async () => {
  await call('GET', '/admin/exchange/overview', null, adminToken);
  await call('GET', '/admin/exchange/exposure?by=user', null, adminToken);
  await call('GET', '/admin/exchange/settlements?status=pending', null, adminToken);
  const log = await call('GET', '/admin/audit-log?limit=200', null, adminToken);
  assert.equal(log.status, 200);
  const actions = log.data.map((a) => a.action);
  assert.ok(actions.includes('exchange.overview'), 'overview read logged');
  assert.ok(actions.includes('exchange.exposure'), 'exposure read logged');
  assert.ok(actions.includes('exchange.settlements'), 'settlements read logged');
  const entry = log.data.find((a) => a.action === 'exchange.overview');
  assert.equal(entry.adminEmail, 'admin@sahara.local');
});

// --- admin-issued credit audit (owner rule 2 Dec 2026, 07:50) ---------------
test('overview shows the admin-issued credit audit: who, to whom, how much, when', async () => {
  const add = await call('POST', `/admin/users/${userAId}/credit`, { amount: 500, reason: 'ops test' }, adminToken);
  assert.equal(add.status, 200);
  assert.equal(add.data.balance, 9700);
  const top = await call('POST', '/admin/topup', { userId: userBId, amount: 300 }, adminToken);
  assert.equal(top.status, 200);
  assert.equal(top.data.balance, 4800);
  const r = await call('GET', '/admin/exchange/overview', null, adminToken);
  assert.equal(r.status, 200);
  const rows = r.data.recentCreditIssuance;
  const creditRow = rows.find((x) => x.action === 'user.credit.add' && x.targetEmail === 'ops-a@example.com');
  assert.ok(creditRow, `credit add row expected in ${JSON.stringify(rows)}`);
  assert.equal(creditRow.adminEmail, 'admin@sahara.local');
  assert.equal(creditRow.amount, 500);
  assert.ok(creditRow.createdAt, 'audit carries the timestamp');
  const topupRow = rows.find((x) => x.action === 'topup' && x.targetEmail === 'ops-b@example.com');
  assert.ok(topupRow, 'topup row expected');
  assert.equal(topupRow.adminEmail, 'admin@sahara.local');
  assert.equal(topupRow.amount, 300);
});

// --- agent guard: issuing demo credits is master-only -------------------------
test('agent guard: agent cannot issue demo credits (403, no state change)', async () => {
  // (a) POST /admin/topup — the pure add endpoint.
  const txnsBefore = txnCount();
  const balBefore = balanceOf(playerPId);
  const top = await call('POST', '/admin/topup', { userId: playerPId, amount: 500 }, agentToken);
  assert.equal(top.status, 403, JSON.stringify(top.data));
  assert.match(top.data.error, /admin access required/i, 'master-only endpoint denies the agent');
  assert.equal(balanceOf(playerPId), balBefore, 'no money moved');
  assert.equal(txnCount(), txnsBefore, 'no wallet row written');

  // (b) POST /admin/users/:id/credit with a positive amount — the
  // agent has a ZERO balance in this fixture, so the add is refused
  // with 400 (an agent cannot create demo money; its adds are funded
  // from its own balance). An add to a player OUTSIDE the downline is
  // 403 instead (see (b2)).
  const add = await call('POST', `/admin/users/${playerPId}/credit`, { amount: 500 }, agentToken);
  assert.equal(add.status, 400, JSON.stringify(add.data));
  assert.match(add.data.error, /exceeds your balance|cannot create/i);
  assert.equal(balanceOf(playerPId), balBefore, 'no money moved');
  assert.equal(txnCount(), txnsBefore, 'no wallet row written');
  // (b2) An add to a player outside the agent's downline is 403.
  const userABefore = balanceOf(userAId);
  const addOther = await call('POST', `/admin/users/${userAId}/credit`, { amount: 100 }, agentToken);
  assert.equal(addOther.status, 403, JSON.stringify(addOther.data));
  assert.equal(balanceOf(userAId), userABefore, 'no money moved');
  assert.equal(txnCount(), txnsBefore, 'no wallet row written');

  // (c) Creating a player with initial credits is issuing money too.
  // Coordinator merge: the merged rule refuses with 400 (worker B's
  // "only the master admin can set an initial balance"), not 403.
  const created = await call('POST', '/admin/users',
    { email: 'agent-funded@example.com', password: 'secret123', initialBalance: 500 }, agentToken);
  assert.equal(created.status, 400, JSON.stringify(created.data));
  assert.match(created.data.error, /only the master admin can set an initial balance/i);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM users WHERE email = ?').get('agent-funded@example.com').c, 0,
    'no account created');

  // (d) Withdrawals from the agent's OWN downline player are ALLOWED
  // (owner rule 2 Dec 2026, 08:32 PKT — a transfer to the agent's own
  // balance, not issuance). The balance drops by exactly the
  // withdrawn amount.
  const down = await call('POST', `/admin/users/${playerPId}/credit`, { amount: -200 }, agentToken);
  assert.equal(down.status, 200, JSON.stringify(down.data));
  assert.equal(balanceOf(playerPId), balBefore - 200, 'allowed withdrawal moves the balance');

  // (e) Control: the master admin can still issue on the same endpoints.
  // (d) withdrew 200 first, so the master adds land on balBefore - 200.
  const masterTop = await call('POST', '/admin/topup', { userId: playerPId, amount: 100 }, adminToken);
  assert.equal(masterTop.status, 200);
  assert.equal(masterTop.data.balance, balBefore - 100);
  const masterAdd = await call('POST', `/admin/users/${playerPId}/credit`, { amount: 50 }, adminToken);
  assert.equal(masterAdd.status, 200);
  assert.equal(masterAdd.data.balance, balBefore - 50);
});

// --- agent guard: market locks cannot be bypassed ------------------------------
test('agent guard: agent offer on a locked market is refused with 409 MARKET_LOCKED', async () => {
  const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
  ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload: fakeRealPayload({ matchId: 990401, state: 'Preview', status: 'Match starts soon' }), settleLineBets });
  await postSnapshot(sampleSnapshot({ ballRunning: true }));
  const locks = await call('GET', '/admin/verify/market-locks', null, adminToken);
  assert.equal(locks.status, 200);
  assert.ok((locks.data.locks || []).some((l) => l.market === 'Match Winner' && l.reason === 'BALL_RUNNING'));
  const balBefore = balanceOf(playerPId);
  // The agent's own player places the offer (agent token cannot bet —
  // only players bet; the guard is that the LOCK refuses regardless
  // of who calls, and the agent cannot lift it).
  const playerToken = await loginAs('ops-p@example.com', 'secret123');
  const r = await call('POST', '/exchange/offer',
    { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 }, playerToken);
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'MARKET_LOCKED');
  assert.equal(balanceOf(playerPId), balBefore, 'no escrow taken on a locked market');
  // The agent cannot lift the lock: suspend/resume are master-only.
  assert.equal((await call('POST', `/admin/events/${EV}/markets/Match Winner/resume`, {}, agentToken)).status, 403);
  const locksAfter = await call('GET', '/admin/verify/market-locks', null, adminToken);
  assert.ok((locksAfter.data.locks || []).some((l) => l.market === 'Match Winner'),
    'lock still in place after the agent resume attempt');
  await postSnapshot(sampleSnapshot());
});

// --- agent guard: settlements cannot be manipulated ----------------------------
test('agent guard: agent settle attempt is 403 and changes nothing', async () => {
  const openBefore = openPairsCount();
  const p1Before = db.prepare('SELECT status FROM exchange_pairs WHERE id = ?').get('pair-p1').status;
  const r = await call('POST', `/admin/events/${EV}/settle`, { winner: 'Abu Dhabi Knight Riders' }, agentToken);
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.equal(openPairsCount(), openBefore, 'no pair settled by the agent attempt');
  assert.equal(db.prepare('SELECT status FROM exchange_pairs WHERE id = ?').get('pair-p1').status, p1Before);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM admin_audit_log WHERE action = ? AND admin_email = ?')
    .get('event.settle', 'ops-agent@example.com').c, 0, 'no settle audit row from the agent');
});

// --- agent guard: no endpoint can modify source odds ---------------------------
test('agent guard: no endpoint lets an agent (or anyone) modify source odds', async () => {
  // The only odds ingest is POST /api/scraped-rates, which needs the
  // X-Scraper-Key — a user JWT (agent or admin) is not enough.
  const snap = sampleSnapshot();
  const asAgent = await call('POST', '/api/scraped-rates', snap, agentToken);
  assert.equal(asAgent.status, 401, `agent JWT must not authenticate the scraper ingest: ${JSON.stringify(asAgent.data)}`);
  const asAdmin = await call('POST', '/api/scraped-rates', snap, adminToken);
  assert.equal(asAdmin.status, 401, 'even the master admin JWT must not authenticate the scraper ingest');
  // Plausible odds-editing admin paths do not exist at all.
  assert.equal((await call('POST', '/admin/odds', { price: 1.01 }, adminToken)).status, 404);
  assert.equal((await call('POST', '/admin/rates', { price: 1.01 }, adminToken)).status, 404);
  assert.equal((await call('POST', '/admin/scraped-rates', { price: 1.01 }, adminToken)).status, 404);
  // Static proof: no POST route in server/index.js targets an admin
  // odds/rates path (the only rates POST is the key-authenticated
  // scraper ingest).
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const postRoutes = src.split('\n').filter((l) => l.includes("route('POST'"));
  const adminOdds = postRoutes.filter((l) => /\/admin\/[^']*(odds|rates)/i.test(l));
  assert.deepEqual(adminOdds, [], `no admin odds POST route may exist, found: ${adminOdds.join(' | ')}`);
  const ratesPosts = postRoutes.filter((l) => l.includes('/scraped-rates'));
  assert.equal(ratesPosts.length, 1, 'exactly one scraped-rates POST (the scraper ingest)');
});

// --- reconciliation: a deliberately unbalanced ledger is flagged ---------------
// Runs LAST: it corrupts the ledger on purpose, so no later test may
// assert a balanced reconciliation.
test('reconciliation: deliberately unbalanced fixture is flagged, not hidden', async () => {
  const bad = await call('POST', '/admin/users', { email: 'ops-c@example.com', password: 'secret123', initialBalance: 0 }, adminToken);
  assert.equal(bad.status, 201);
  const userCId = bad.data.user.id;
  // Consistent first row, then a row whose balance_after is wrong by 50
  // (expected 900, written 950). The user's live balance is set to the
  // written 950 so ONLY the chain break counts, not the balance check.
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid('txn'), userCId, 'topup', 1000, 1000, 'fixture', T(30));
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(uid('txn'), userCId, 'bet_stake', -100, 950, 'fixture — deliberately wrong balance_after', T(31));
  db.prepare('UPDATE users SET balance = 950 WHERE id = ?').run(userCId);
  const r = await call('GET', '/admin/exchange/overview', null, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.reconciliation.ledgerBalanced, false);
  assert.equal(r.data.reconciliation.balanceMismatch, 50, 'exactly the planted 50-credit break');
});
