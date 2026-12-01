'use strict';
// End-to-end smoke tests for the learning demo backend (virtual credits only).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-test-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');
const crypto = require('node:crypto');

// Real matches enter the system ONLY through the Crex ingest path.
// Tests drive that path with fabricated payloads (no network).
function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload });
// Fabricated Crex-shaped payload (same `state`/`status` options as before:
// Preview / Complete, with `status` the result text for finished matches).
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

let base; let token; let adminToken;
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, p, body, auth, key) => {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: auth } : {}),
      ...(key ? { 'X-Scraper-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
// POST /bets is deleted (rebuild B-1): tests that need a bets-table row
// insert it directly (the row + the stake debit), which is what the old
// route did before returning. Exchange offers are placed over HTTP.
const insertBet = (userId, eventId, market, selection, odds, stake) => {
  const betId = `bet-${crypto.randomUUID().slice(0, 8)}`;
  const potentialReturn = Math.round(stake * odds * 100) / 100;
  db.prepare(`INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(betId, userId, eventId, market, selection, odds, stake, potentialReturn, 'open', new Date().toISOString());
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  changeBalance(user, -stake, 'bet_stake', `Bet ${betId} on ${eventId} (${selection})`);
  return betId;
};
const seedScraped = async (aBack, aLay, bBack, bLay) => {
  const r = await call('POST', '/api/scraped-rates', {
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
  }, null, 'sahara-demo-scraper-key');
  assert.equal(r.status, 200, `seed scraped: ${JSON.stringify(r.data)}`);
};

test('public self-registration is disabled (403)', async () => {
  const r = await call('POST', '/auth/register', {
    email: 'learner@example.com', password: 'secret123', firstname: 'Learn', lastname: 'Er',
    username: 'learner', country: 'PK', currency: 'DEMO',
  });
  assert.equal(r.status, 403);
  assert.match(r.data.error, /Registration is disabled/i);
});

// Accounts are created by the admin only. The learner account used by
// the tests below is created here (6,000 initial play credits).
test('admin creates a user; the new user can log in with it', async () => {
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const created = await call('POST', '/admin/users', {
    email: 'learner@example.com', password: 'secret123', name: 'learner', initialBalance: 6000,
  }, adminToken);
  assert.equal(created.status, 201);
  assert.equal(created.data.user.email, 'learner@example.com');
  assert.equal(created.data.user.balance, 6000);
  assert.equal(created.data.user.role, 'user');
  assert.equal(created.data.user.blocked, false);
  const r = await call('POST', '/auth/login', { email: 'learner@example.com', password: 'secret123' });
  assert.equal(r.status, 200);
  token = r.data.accessToken;
});

test('login + /auth/me round-trip', async () => {
  const r = await call('POST', '/auth/login', { email: 'learner@example.com', password: 'secret123' });
  assert.equal(r.status, 200);
  const me = await call('GET', '/auth/me', null, r.data.accessToken);
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'learner@example.com');
});

// User self top-up is REMOVED (2026-12-01): money moves ONLY through
// the admin panel. Both user money endpoints are gone (404), as is the
// admin approve endpoint. EXCEPTION (1 Dec 2026): GET /admin/topup-requests
// (list only, master-only) was restored for the redesigned panel's
// Payments section — it returns 200 with [] when the table is empty.
test('user self top-up endpoints are removed', async () => {
  assert.equal((await call('POST', '/wallet/topup', { amount: 1000 }, token)).status, 404);
  assert.equal((await call('POST', '/wallet/topup-request', { amount: 1000 }, token)).status, 404);
  const list = await call('GET', '/admin/topup-requests', null, adminToken);
  assert.equal(list.status, 200);
  assert.deepEqual(list.data, []);
  assert.equal((await call('POST', '/admin/topup-requests/x/approve', {}, adminToken)).status, 404);
});

test('events list exposes only REAL matches (ingested via the feed path)', async () => {
  ingest(fakeRealPayload({ matchId: 880001, state: 'Preview', status: 'Match starts soon' }));
  const r = await call('GET', '/sports/events');
  assert.equal(r.status, 200);
  assert.ok(r.data.length >= 1);
  assert.ok(r.data.every((e) => e.real === true && e.id.startsWith('cbz-')),
    'every listed event is a real (cbz-*) match');
  assert.ok(r.data[0].markets[0].selections.length >= 2);
});

// POST /bets is deleted (rebuild B-1): betting is exchange-only now.
// The old bookmaker path placed bets at model odds with no scraped-rate
// validation. This test covers the same end-to-end shape on the new
// path: an exchange back offer, matched by a layer, settles the win on
// a real Complete result.
test('exchange offer locks escrow; a matched pair settles the win on a real Complete result', async () => {
  await seedScraped(1.9, 1.9, 1.9, 1.9);
  const events = (await call('GET', '/sports/events')).data;
  const ev = events.find((e) => e.id === 'cbz-880001');
  const back = await call('POST', '/exchange/offer',
    { eventId: ev.id, selection: 'Real Alpha', side: 'back', odds: 1.9, stake: 500 }, token);
  assert.equal(back.status, 201);
  assert.equal(back.data.balance, 5500);
  assert.equal(back.data.offer.escrowLocked, 500);
  // A counterparty lays at the same price -> matched pair, pot 500 + 450 = 950.
  const other = await call('POST', '/admin/users',
    { email: 'layer@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(other.status, 201);
  const layerLogin = await call('POST', '/auth/login', { email: 'layer@example.com', password: 'secret123' });
  const lay = await call('POST', '/exchange/offer',
    { eventId: ev.id, selection: 'Real Alpha', side: 'lay', odds: 1.9, stake: 500 }, layerLogin.data.accessToken);
  assert.equal(lay.status, 201);
  assert.equal(lay.data.matchedPairs, 1);
  // The feed reports the match Complete with Alpha the winner -> settle.
  ingest(fakeRealPayload({ matchId: 880001, state: 'Complete', status: 'Real Alpha won by 30 runs' }));
  const mine = (await call('GET', '/exchange/my-offers', null, token)).data;
  assert.equal(mine[0].status, 'settled');
  const wallet = await call('GET', '/wallet', null, token);
  assert.equal(wallet.data.balance, 5500 + 950); // 5500 after the stake, +950 pot
  const layerWallet = await call('GET', '/wallet', null, layerLogin.data.accessToken);
  assert.equal(layerWallet.data.balance, 4550); // 5000 - 450 liability, lost the pair
});

// POST /bets is gone: any attempt returns 404, while GET /bets (read-only
// history) still works.
test('POST /bets is removed (404); GET /bets history still works', async () => {
  const gone = await call('POST', '/bets',
    { eventId: 'cbz-880001', market: 'Match Winner', selection: 'Real Alpha', stake: 10 }, token);
  assert.equal(gone.status, 404);
  const learner = db.prepare('SELECT id FROM users WHERE email = ?').get('learner@example.com');
  const betId = insertBet(learner.id, 'cbz-880001', 'Match Winner', 'Real Alpha', 1.9, 100);
  const bets = await call('GET', '/bets', null, token);
  assert.ok(bets.data.some((b) => b.id === betId && b.status === 'open'));
});

test('offer above balance is rejected', async () => {
  ingest(fakeRealPayload({ matchId: 880002, state: 'Preview', status: 'Match starts soon' }));
  const events = (await call('GET', '/sports/events')).data;
  const ev = events.find((e) => e.status === 'upcoming');
  const r = await call('POST', '/exchange/offer', {
    eventId: ev.id, selection: ev.markets[0].selections[0].name, side: 'back', odds: 1.9, stake: 99999999,
  }, token);
  assert.equal(r.status, 400);
});

test('casino routes are gone (cricket only, rebuild B-10)', async () => {
  assert.equal((await call('POST', '/casino/provider', { name: 'casino' })).status, 404);
  assert.equal((await call('POST', '/casino/gamelist', { title: 'casino' })).status, 404);
  assert.equal((await call('POST', '/casino/allgameget', {})).status, 404);
  assert.equal((await call('GET', '/casino/getJackpot')).status, 404);
});

// The seeded demo logins are REMOVED (2026-12-01): demo@, agent@ and
// player@sahara.local must all fail to log in, while the master admin
// still works.
test('seeded demo logins are removed; master admin still logs in', async () => {
  for (const [email, password] of [
    ['demo@sahara.local', 'demo1234'],
    ['agent@sahara.local', 'agent1234'],
    ['player@sahara.local', 'player1234'],
  ]) {
    const r = await call('POST', '/auth/login', { email, password });
    assert.equal(r.status, 401, `${email} must not log in any more`);
  }
  const admin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(admin.status, 200);
  assert.equal(admin.data.user.role, 'admin');
});

// ------------------------------------------- real-only exposure (2026-11-30)
// Meer's order: only real matches may be served — no simulated matches,
// no hand-seeded fake fixtures, anywhere in the API.
test('no simulated or seeded-fake events are exposed anywhere', async () => {
  const r = await call('GET', '/sports/events');
  assert.ok(r.data.every((e) => e.real === true && e.simulated === false));
  // Nothing is live in this test DB, so /sports/live must be empty — and
  // when it is not empty it may only ever be a real match.
  const live = await call('GET', '/sports/live');
  assert.ok(live.data.live === null || live.data.real === true);
  // A seeded-fake id from the old system is not served and cannot take bets.
  const ghost = await call('GET', '/sports/events/evt-005');
  assert.equal(ghost.status, 404);
  const ghostBet = await call('POST', '/bets',
    { eventId: 'evt-005', market: 'Match Winner', selection: 'X', stake: 10 }, token);
  assert.equal(ghostBet.status, 404);
});

// ------------------------------------------- admin-only user management
// Public registration is disabled; the admin creates, blocks, deducts
// from and deletes users. (WORK 3 — backend half.)
test('admin user creation validates input; non-admins are refused', async () => {
  const dup = await call('POST', '/admin/users',
    { email: 'learner@example.com', password: 'secret123' }, adminToken);
  assert.equal(dup.status, 400);
  const short = await call('POST', '/admin/users',
    { email: 'short@example.com', password: '123' }, adminToken);
  assert.equal(short.status, 400);
  const missing = await call('POST', '/admin/users', { email: 'x@example.com' }, adminToken);
  assert.equal(missing.status, 400);
  const badBalance = await call('POST', '/admin/users',
    { email: 'rich@example.com', password: 'secret123', initialBalance: 100001 }, adminToken);
  assert.equal(badBalance.status, 400);
  // A regular user token cannot create users, and a role:'admin' in the
  // body must not escalate the new account.
  const forbidden = await call('POST', '/admin/users',
    { email: 'sneaky@example.com', password: 'secret123' }, token);
  assert.equal(forbidden.status, 403);
  const created = await call('POST', '/admin/users',
    { email: 'plain@example.com', password: 'secret123', role: 'admin' }, adminToken);
  assert.equal(created.status, 201);
  assert.equal(created.data.user.role, 'user');
  assert.equal(created.data.user.balance, 0);
});

test('GET /admin/users includes the blocked flag and role per user', async () => {
  const r = await call('GET', '/admin/users', null, adminToken);
  assert.equal(r.status, 200);
  const learner = r.data.find((u) => u.email === 'learner@example.com');
  assert.ok(learner);
  assert.equal(learner.role, 'user');
  assert.equal(learner.blocked, false);
  // Internal bots stay excluded from the list.
  assert.ok(r.data.every((u) => !u.email.startsWith('bot-market-')));
});

test('blocked user cannot log in, and an existing token stops working', async () => {
  const created = await call('POST', '/admin/users',
    { email: 'blockme@example.com', password: 'secret123', initialBalance: 100 }, adminToken);
  assert.equal(created.status, 201);
  const uid = created.data.user.id;
  const login = await call('POST', '/auth/login', { email: 'blockme@example.com', password: 'secret123' });
  assert.equal(login.status, 200);
  const userToken = login.data.accessToken;
  const blocked = await call('PATCH', `/admin/users/${uid}/block`, { blocked: true }, adminToken);
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.user.blocked, true);
  const denied = await call('POST', '/auth/login', { email: 'blockme@example.com', password: 'secret123' });
  assert.equal(denied.status, 403);
  assert.match(denied.data.error, /blocked/i);
  const me = await call('GET', '/auth/me', null, userToken);
  assert.equal(me.status, 403);
  // Unblocking restores login.
  const unblocked = await call('PATCH', `/admin/users/${uid}/block`, { blocked: false }, adminToken);
  assert.equal(unblocked.status, 200);
  assert.equal(unblocked.data.user.blocked, false);
  const back = await call('POST', '/auth/login', { email: 'blockme@example.com', password: 'secret123' });
  assert.equal(back.status, 200);
});

test('block toggle refuses the admin account and bot accounts', async () => {
  const adminBlock = await call('PATCH', '/admin/users/user-admin/block', { blocked: true }, adminToken);
  assert.equal(adminBlock.status, 403);
  const botBlock = await call('PATCH', '/admin/users/user-bot-1/block', { blocked: true }, adminToken);
  assert.equal(botBlock.status, 403);
  const badBody = await call('PATCH', '/admin/users/user-nope/block', { blocked: 'yes' }, adminToken);
  assert.equal(badBody.status, 400);
});

test('admin deduct subtracts credits and refuses overdrafts, admin and bots', async () => {
  const created = await call('POST', '/admin/users',
    { email: 'spend@example.com', password: 'secret123', initialBalance: 500 }, adminToken);
  const uid = created.data.user.id;
  const ok = await call('POST', '/admin/deduct', { userId: uid, amount: 200 }, adminToken);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.balance, 300);
  const overdraft = await call('POST', '/admin/deduct', { userId: uid, amount: 301 }, adminToken);
  assert.equal(overdraft.status, 400);
  const invalid = await call('POST', '/admin/deduct', { userId: uid, amount: 0 }, adminToken);
  assert.equal(invalid.status, 400);
  const missing = await call('POST', '/admin/deduct', { userId: 'user-nope', amount: 10 }, adminToken);
  assert.equal(missing.status, 400);
  const adminDeduct = await call('POST', '/admin/deduct', { userId: 'user-admin', amount: 10 }, adminToken);
  assert.equal(adminDeduct.status, 400);
  const botDeduct = await call('POST', '/admin/deduct', { userId: 'user-bot-1', amount: 10 }, adminToken);
  assert.equal(botDeduct.status, 400);
  // Balance is unchanged after the refused deducts.
  const users = await call('GET', '/admin/users', null, adminToken);
  assert.equal(users.data.find((u) => u.id === uid).balance, 300);
});

test('delete refuses a user with open bets, and deletes a clean user', async () => {
  ingest(fakeRealPayload({ matchId: 880003, state: 'Preview', status: 'Match starts soon' }));
  const created = await call('POST', '/admin/users',
    { email: 'bettor@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  const uid = created.data.user.id;
  const login = await call('POST', '/auth/login', { email: 'bettor@example.com', password: 'secret123' });
  const ev = (await call('GET', '/sports/events')).data.find((e) => e.id === 'cbz-880003');
  const betId = insertBet(uid, ev.id, ev.markets[0].name,
    ev.markets[0].selections[0].name, ev.markets[0].selections[0].odds, 100);
  const refused = await call('DELETE', `/admin/users/${uid}`, null, adminToken);
  assert.equal(refused.status, 400);
  // Settle the bet by reporting the match Complete, then deletion works.
  ingest(fakeRealPayload({ matchId: 880003, state: 'Complete', status: 'Real Alpha won by 10 runs' }));
  // Hierarchy rule: delete needs a zero balance too — deduct the
  // remaining credits first (the bettor still holds 5000 - 100 + winnings).
  const detail = await call('GET', `/admin/users/${uid}`, null, adminToken);
  assert.equal(detail.status, 200);
  const bal = detail.data.user.balance;
  assert.ok(bal > 0);
  const deducted = await call('POST', '/admin/deduct', { userId: uid, amount: bal }, adminToken);
  assert.equal(deducted.status, 200);
  const deleted = await call('DELETE', `/admin/users/${uid}`, null, adminToken);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.success, true);
  const gone = await call('POST', '/auth/login', { email: 'bettor@example.com', password: 'secret123' });
  assert.equal(gone.status, 401);
  // A clean user with no bets deletes straight away.
  const clean = await call('POST', '/admin/users',
    { email: 'clean@example.com', password: 'secret123' }, adminToken);
  const cleanDel = await call('DELETE', `/admin/users/${clean.data.user.id}`, null, adminToken);
  assert.equal(cleanDel.status, 200);
});

test('delete refuses the admin account and bot accounts', async () => {
  const adminDel = await call('DELETE', '/admin/users/user-admin', null, adminToken);
  assert.equal(adminDel.status, 403);
  const botDel = await call('DELETE', '/admin/users/user-bot-1', null, adminToken);
  assert.equal(botDel.status, 403);
});
