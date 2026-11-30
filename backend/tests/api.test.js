'use strict';
// End-to-end smoke tests for the learning demo backend (virtual credits only).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-test-')), 'test.db');
const { server } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');
const crypto = require('node:crypto');

// Real matches enter the system ONLY through the Cricbuzz ingest path.
// Tests drive that path with fabricated payloads (no network).
function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload(db, changeBalance, settleEvent, settleEventVoid, payload);
const fakeRealPayload = ({ matchId, state, status, t1 = 'Real Alpha', t2 = 'Real Beta' }) => ({
  matches: [{
    match: {
      matchInfo: {
        matchId, seriesId: 1, seriesName: 'Fabricated Series (test)',
        matchDesc: '1st Match', matchFormat: 'T20',
        startDate: Date.now() + 3600e3, state, status,
        team1: { teamId: 11, teamName: t1, teamSName: 'RAL' },
        team2: { teamId: 22, teamName: t2, teamSName: 'RBE' },
        venueInfo: { ground: 'Test Oval', city: 'Testville' },
        currBatTeamId: 11,
      },
    },
  }],
});

let base; let token;
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, p, body, auth) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

test('register creates an account with welcome play credits', async () => {
  const r = await call('POST', '/auth/register', {
    email: 'learner@example.com', password: 'secret123', firstname: 'Learn', lastname: 'Er',
    username: 'learner', country: 'PK', currency: 'DEMO',
  });
  assert.equal(r.status, 201);
  assert.ok(r.data.accessToken);
  assert.equal(r.data.user.balance, 5000);
  token = r.data.accessToken;
});

test('login + /auth/me round-trip', async () => {
  const r = await call('POST', '/auth/login', { email: 'learner@example.com', password: 'secret123' });
  assert.equal(r.status, 200);
  const me = await call('GET', '/auth/me', null, r.data.accessToken);
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'learner@example.com');
});

test('wallet top-up adds virtual credits and records a transaction', async () => {
  const r = await call('POST', '/wallet/topup', { amount: 1000 }, token);
  assert.equal(r.status, 200);
  assert.equal(r.data.balance, 6000);
  const tx = await call('POST', '/users/getTransaction', {}, token);
  assert.ok(Array.isArray(tx.data) && tx.data.length >= 2);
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

test('place bet debits stake; a real Complete result settles the win', async () => {
  const events = (await call('GET', '/sports/events')).data;
  const ev = events.find((e) => e.id === 'cbz-880001');
  const sel = ev.markets[0].selections[0]; // 'Real Alpha' @ 1.90
  const bet = await call('POST', '/bets', { eventId: ev.id, market: ev.markets[0].name, selection: sel.name, stake: 500 }, token);
  assert.equal(bet.status, 201);
  assert.equal(bet.data.balance, 5500);
  // The feed reports the match Complete with Alpha the winner -> settle.
  ingest(fakeRealPayload({ matchId: 880001, state: 'Complete', status: 'Real Alpha won by 30 runs' }));
  const bets = await call('GET', '/bets', null, token);
  const mine = bets.data.find((b) => b.id === bet.data.bet.id);
  assert.equal(mine.status, 'won');
  const wallet = await call('GET', '/wallet', null, token);
  assert.equal(wallet.data.balance, 5500 + Math.round(500 * sel.odds));
});

test('bet above balance is rejected', async () => {
  ingest(fakeRealPayload({ matchId: 880002, state: 'Preview', status: 'Match starts soon' }));
  const events = (await call('GET', '/sports/events')).data;
  const ev = events.find((e) => e.status === 'upcoming');
  const r = await call('POST', '/bets', {
    eventId: ev.id, market: ev.markets[0].name, selection: ev.markets[0].selections[0].name, stake: 99999999,
  }, token);
  assert.equal(r.status, 400);
});

test('casino catalog + providers respond in frontend shapes', async () => {
  const providers = await call('POST', '/casino/provider', { name: 'casino' });
  assert.ok(Array.isArray(providers.data) && providers.data[0].gameCount >= 1);
  const games = await call('POST', '/casino/gamelist', { title: 'casino' });
  assert.ok(games.data.length >= 5 && games.data[0].gameid);
});

test('seeded demo user can log in', async () => {
  const r = await call('POST', '/auth/login', { email: 'demo@sahara.local', password: 'demo1234' });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.balance, 10000);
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
