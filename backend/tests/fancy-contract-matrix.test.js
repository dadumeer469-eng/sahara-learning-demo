'use strict';
// FANCY CONTRACT MATRIX (Exchange Engine Module 5) — real server + real
// DB, no stubs except Crex (ingestPayload fixture).
//
// The scenario: YES on 50 runs, later NOT at 60 runs — two fancy pairs
// on the same row ("20 Over AB", an Overs contract: YES wins when
// actual >= line, NOT wins when actual < line), 100 credits a pair.
// Final result below 50, between 50 and 60, above 60, exactly 50,
// exactly 60, void/abandoned, and a corrected result — each applying
// the row's ACTUAL contract rules, with exact expected P/L asserted.
//
// PAIRS ARE SEEDED DIRECTLY IN THE DB (positions suite Draw-pair
// pattern): the matching tick check (|rest - taker| <= max(0.02, 1%
// of the line)) means a low-line fancy pair can never form via
// POST /exchange/offer — Yes@50 / No@49 differ by 1 but the tolerance
// is only 0.5 (only 157/156 passes, tolerance 1.57). The matching
// rule is NOT changed; settlement/math is tested from seeded pairs.
// Payout is always 1:1 (pot = 2 * stake) — NEVER stake*(line-1).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-fancy-matrix-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { ingestPayload } = require('../server/realdata');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { settleFancyRow, settleFancyFromSnapshot } = require('../server/exchange');
const ledger = require('../server/ledger');
const { classifyFancyRow, resolveFancyOutcome } = require('../server/fancyContracts');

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

const fakeRealPayload = ({ matchId, t1 = 'Real Alpha', t2 = 'Real Beta' }) => ({
  topMatches: {
    [String(matchId)]: {
      b: 'T1', c: 'T2', d: 1, e: '1', f: 0, fo: 'T20',
      g: '', h: '', i: '', j: null, k: null, l: null, m: null,
      n: 0, n1: 0, oi: '1', or: 0, q: 'S1', res: null,
      a: '&21test', t: 'T20', ti: Date.now(), v: 'V1',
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

let base;
let adminToken;
let evSeq = 990200;
const call = async (method, p, body, auth) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
// Each matrix case gets its OWN event with DISTINCT team names: the
// snapshot sweep (settleFancyFromSnapshot) matches events by team
// name, so shared names would let one case's sweep reverse-settle
// another case's pairs.
const openEvent = (suffix) => {
  evSeq += 1;
  ingestPayload({
    liveStore, db, changeBalance, settleEvent, settleEventVoid,
    payload: fakeRealPayload({ matchId: evSeq, t1: `Real Alpha ${suffix}`, t2: `Real Beta ${suffix}` }),
    settleLineBets,
  });
  return liveStore.getEvent(`cbz-${evSeq}`);
};

// Seed ONE fancy pair directly in the DB: yes-user locks `stake` as
// the backer (yes), no-user locks `stake` as the layer (no), at the
// agreed runs line. Escrow moves through the ledger-wrapped
// changeBalance, so balances and the ledger stay exact.
const ROW = '20 Over AB';
const seedFancyPair = (ev, line, stake = 100) => {
  const now = new Date().toISOString();
  const backId = `off-${crypto.randomUUID().slice(0, 8)}`;
  const layId = `off-${crypto.randomUUID().slice(0, 8)}`;
  changeBalance(userRow('yes@example.com'), -stake, 'exchange_lock',
    `Exchange yes offer locked: ${ROW} @ ${line} (stake ${stake})`);
  changeBalance(userRow('no@example.com'), -stake, 'exchange_lock',
    `Exchange no offer locked: ${ROW} @ ${line} (stake ${stake})`);
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(backId, userRow('yes@example.com').id, ev.id, 'Fancy', ROW, 'yes', line, stake, stake, 0, stake, 'matched', now);
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(layId, userRow('no@example.com').id, ev.id, 'Fancy', ROW, 'no', line, stake, stake, 0, stake, 'matched', now);
  const pairId = `pair-${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id,
              backer_id, layer_id, odds, stake, liability, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pairId, ev.id, 'Fancy', ROW, backId, layId,
      userRow('yes@example.com').id, userRow('no@example.com').id, line, stake, stake, 'open', now);
  return pairId;
};
// The matrix setup: YES on 50 runs, later NOT at 60 runs — one pair
// at each line. Returns { ev, home, away } (the snapshot sweep needs
// the event's own team names).
const seedMatrix = (suffix) => {
  const ev = openEvent(suffix);
  seedFancyPair(ev, 50);
  seedFancyPair(ev, 60);
  return { ev, home: `Real Alpha ${suffix}`, away: `Real Beta ${suffix}` };
};
const deltas = (beforeYes, beforeNo) => ({
  yes: balanceOf('yes@example.com') - beforeYes,
  no: balanceOf('no@example.com') - beforeNo,
});

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  for (const email of ['yes@example.com', 'no@example.com']) {
    const created = await call('POST', '/admin/users',
      { email, password: 'secret123', initialBalance: 5000 }, adminToken);
    assert.equal(created.status, 201, `create ${email}`);
  }
  // Commission stays 0 through the matrix so the P/L is pure 1:1.
  const rate = await call('POST', '/admin/settings', { key: 'exchange_commission_pct', value: 0 }, adminToken);
  assert.equal(rate.status, 200);
});
after(() => server.close());

test('matrix: final result below 50 (40 runs) — NOT wins both lines', () => {
  const { ev } = seedMatrix('m1');
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  const settled = settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 40 });
  assert.equal(settled, 2, 'both pairs settled');
  // Baselines are post-escrow (each side already locked 200), so a
  // lost pair shows 0 and a won pair shows +200 (the full pot).
  // Line 50: 40 < 50 -> NOT wins both pots. Line 60: 40 < 60 -> NOT wins.
  assert.deepEqual(deltas(bY, bN), { yes: 0, no: 400 });
});

test('matrix: final result between 50 and 60 (55 runs) — YES wins 50, NOT wins 60', () => {
  const { ev } = seedMatrix('m2');
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 55 });
  // Line 50: 55 >= 50 -> YES wins its pot (+200). Line 60: 55 < 60 -> NOT wins its pot (+200).
  assert.deepEqual(deltas(bY, bN), { yes: 200, no: 200 });
});

test('matrix: final result above 60 (70 runs) — YES wins both lines', () => {
  const { ev } = seedMatrix('m3');
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 70 });
  // Line 50: 70 >= 50 -> YES +200. Line 60: 70 >= 60 -> YES +200.
  assert.deepEqual(deltas(bY, bN), { yes: 400, no: 0 });
});

test('matrix: final result exactly 50 — YES wins the 50 line (>= rule), NOT wins the 60 line', () => {
  const { ev } = seedMatrix('m4');
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 50 });
  // Line 50: 50 >= 50 -> YES +200. Line 60: 50 < 60 -> NOT +200.
  assert.deepEqual(deltas(bY, bN), { yes: 200, no: 200 });
});

test('matrix: final result exactly 60 — YES wins both lines (>= rule)', () => {
  const { ev } = seedMatrix('m5');
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 60 });
  // Line 50: 60 >= 50 -> YES +200. Line 60: 60 >= 60 -> YES +200.
  assert.deepEqual(deltas(bY, bN), { yes: 400, no: 0 });
});

test('matrix: void / abandoned match — full refund, both sides flat', () => {
  const { ev, home, away } = seedMatrix('m6');
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  const out = settleFancyFromSnapshot(db, liveStore, changeBalance, {
    home, away,
    fancy: [{ name: ROW, result: 'abandoned — rain' }],
  });
  assert.equal(out.rows, 1);
  // Both escrows refunded in full: +200 each from the post-escrow baseline.
  assert.deepEqual(deltas(bY, bN), { yes: 200, no: 200 });
  const pairs = db.prepare("SELECT * FROM exchange_pairs WHERE event_id = ? AND market = 'Fancy'").all(ev.id);
  assert.equal(pairs.length, 2);
  assert.ok(pairs.every((p) => p.status === 'refunded' && p.winner === 'void'));
});

test('matrix: corrected result — 40 first, then 70: reversal + re-settle, exact final P/L', () => {
  const { ev } = seedMatrix('m7');
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 40 });
  assert.deepEqual(deltas(bY, bN), { yes: 0, no: 400 });
  // The reference site corrects the result to 70 runs.
  const settled = settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 70 });
  assert.equal(settled, 2, 'both pairs re-settled');
  // Final position from the post-escrow baseline: YES wins both pots
  // (+400); NOT is back to flat (0). Net vs the 5000 start: YES +200,
  // NOT -200 — the reversal only took the payout back (the escrow
  // stayed locked inside the reopened pairs; refunding it as well
  // would have paid the stake twice).
  assert.deepEqual(deltas(bY, bN), { yes: 400, no: 0 });
  const rec = db.prepare("SELECT * FROM settlement_records WHERE event_id = ? AND market = 'Fancy'").get(ev.id);
  assert.ok(rec && rec.result === 'numeric:70' && rec.result_type === 'corrected');
  const reversals = db.prepare("SELECT * FROM ledger_entries WHERE type = 'settlement_reversal' AND event_id = ?").all(ev.id);
  assert.ok(reversals.length >= 2, 'reversal ledger entries exist');
  assert.equal(ledger.reconcileLedger(db).ok, true);
});

test('matrix: 1:1 payout guard — Yes at line 157 wins exactly the stake, never stake*(line-1)', () => {
  const ev = openEvent('m8');
  seedFancyPair(ev, 157);
  const bY = balanceOf('yes@example.com'); const bN = balanceOf('no@example.com');
  settleFancyRow(db, changeBalance, ev, ROW, { type: 'numeric', value: 200 });
  // Old preview bug would show +15,600 (100 * (157 - 1)). Correct: the
  // full 200 pot from the post-escrow baseline = net +100 vs the start.
  assert.deepEqual(deltas(bY, bN), { yes: 200, no: 0 });
});

test('contracts: Over/Under pushes void; Runs/Wickets/Player Runs use >=; explicit Yes/No win', () => {
  const pair = { odds: 150 };
  // 'Over 150' is an Over/Under contract: strict > wins, == is a push.
  assert.equal(classifyFancyRow('Over 150'), 'Over/Under');
  assert.equal(resolveFancyOutcome('Over 150', { type: 'numeric', value: 151 }, pair).winner, 'backer');
  assert.equal(resolveFancyOutcome('Over 150', { type: 'numeric', value: 149 }, pair).winner, 'layer');
  assert.equal(resolveFancyOutcome('Over 150', { type: 'numeric', value: 150 }, pair).winner, 'void');
  // '.5 line — no push possible.
  assert.equal(resolveFancyOutcome('Over 145.5', { type: 'numeric', value: 146 }, { odds: 145.5 }).winner, 'backer');
  assert.equal(resolveFancyOutcome('Under 145.5', { type: 'numeric', value: 145 }, { odds: 145.5 }).winner, 'backer');
  // Runs / Overs / Wickets / Team Performance: >= wins for YES.
  assert.equal(classifyFancyRow('Total Runs'), 'Runs');
  assert.equal(classifyFancyRow('20 Over ADKR'), 'Overs');
  assert.equal(classifyFancyRow('Total Wickets'), 'Wickets');
  assert.equal(classifyFancyRow('Team Performance'), 'Team Performance');
  assert.equal(resolveFancyOutcome('Total Runs', { type: 'numeric', value: 150 }, pair).winner, 'backer');
  assert.equal(resolveFancyOutcome('Total Runs', { type: 'numeric', value: 149 }, pair).winner, 'layer');
  // Player Runs: DNB voids.
  assert.equal(classifyFancyRow('Player Runs - Babar Azam'), 'Player Runs');
  assert.equal(resolveFancyOutcome('Player Runs - Babar Azam', { type: 'numeric', value: 80 }, { odds: 50 }, { didNotBat: true }).winner, 'void');
  assert.equal(resolveFancyOutcome('Player Runs - Babar Azam', { type: 'numeric', value: 80 }, { odds: 50 }).winner, 'backer');
  // Unknown row names default to the Runs contract (the old >= rule).
  assert.equal(classifyFancyRow('Silly Mid On'), 'Runs');
  // Explicit Yes/No results name the side regardless of the line.
  assert.equal(resolveFancyOutcome('Total Runs', { type: 'yes' }, pair).winner, 'backer');
  assert.equal(resolveFancyOutcome('Total Runs', { type: 'no' }, pair).winner, 'layer');
  assert.equal(resolveFancyOutcome('Total Runs', { type: 'void' }, pair).winner, 'void');
});
