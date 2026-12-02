'use strict';
// Role-routing backend tests (virtual credits only) — guard matrix
// enforcement for every /admin/* route: master-only endpoints 403 for
// agents, staff endpoints 200 with correctly scoped data for agents,
// 403 for players on ALL /admin/* routes, kill-switch (blocked agent
// freezes its downline's betting), credit caps on agent-created
// players, agent callers restricted to players, and GET /admin/tree.
// Same harness style as tests/agent.test.js: temp SAHARA_DB, server on
// an ephemeral port, real matches enter via the Crex ingest path with
// fabricated payloads (no network).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-role-routing-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload });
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

let base; let adminToken; let agentAToken; let agentBToken; let agentDToken; let playerAToken;
let agentAId; let agentBId; let agentDId; let playerAId; let playerBId; let masterPlayerId;
let promoId; let betVoidId; let betSettleId; let betCorrectId; let betOwnId; let betOtherId;
let ev; let eventSeq = 992000;
const agentAEmail = 'roleagent@example.com';
const agentBEmail = 'roleagent2@example.com';
const playerAEmail = 'roleplayer@example.com';
const playerBEmail = 'roleplayerB@example.com';
const masterPlayerEmail = 'rolemasterplayer@example.com';

const call = async (method, p, body, auth, raw, key) => {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: auth } : {}),
      ...(key ? { 'X-Scraper-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, text: await res.text(), headers: res.headers };
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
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
const seedScraped = async () => {
  const r = await call('POST', '/api/scraped-rates', {
    source: 'wbhbhks5x3.xyz',
    matchKey: 'real-alpha-vs-real-beta',
    home: 'Real Alpha',
    away: 'Real Beta',
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Real Alpha', back: { price: 2.0, amount: null }, lay: { price: 2.0, amount: null }, suspended: false },
        { team: 'Real Beta', back: { price: 2.0, amount: null }, lay: { price: 2.0, amount: null }, suspended: false },
      ],
    },
  }, null, false, 'sahara-demo-scraper-key');
  assert.equal(r.status, 200, `seed scraped: ${JSON.stringify(r.data)}`);
};
const placeOffer = async (eventId, token, stake) => call('POST', '/exchange/offer',
  { eventId, selection: 'Real Alpha', side: 'back', odds: 2.0, stake }, token);
const openEvent = async () => {
  eventSeq += 1;
  ingest(fakeRealPayload({ matchId: eventSeq, state: 'Preview', status: 'Match starts soon' }));
  const events = (await call('GET', '/sports/events')).data;
  return events.find((e) => e.id === `cbz-${eventSeq}`);
};
const loginAs = async (email, password) => {
  const r = await call('POST', '/auth/login', { email, password });
  assert.equal(r.status, 200, `login failed for ${email}: ${JSON.stringify(r.data)}`);
  return r.data.accessToken;
};

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = await loginAs('admin@sahara.local', 'admin1234');
  const mkAgent = async (email, commissionPct, creditLimit, initialBalance) => {
    const r = await call('POST', '/admin/agents',
      { email, password: 'agent1234', commissionPct, creditLimit, initialBalance }, adminToken);
    assert.equal(r.status, 201, `create agent ${email}: ${JSON.stringify(r.data)}`);
    return r.data.user.id;
  };
  agentAId = await mkAgent(agentAEmail, 30, 100000, 20000);
  agentBId = await mkAgent(agentBEmail, 20, 50000, 0);
  agentDId = await mkAgent('roleagentD@example.com', 10, 10000, 0);
  const mkPlayer = async (email, parentId, initialBalance) => {
    const r = await call('POST', '/admin/users',
      { email, password: 'player1234', parentId, initialBalance }, adminToken);
    assert.equal(r.status, 201, `create player ${email}: ${JSON.stringify(r.data)}`);
    return r.data.user.id;
  };
  playerAId = await mkPlayer(playerAEmail, agentAId, 5000);
  playerBId = await mkPlayer(playerBEmail, agentBId, 1000);
  masterPlayerId = await mkPlayer(masterPlayerEmail, undefined, 100);
  agentAToken = await loginAs(agentAEmail, 'agent1234');
  agentBToken = await loginAs(agentBEmail, 'agent1234');
  agentDToken = await loginAs('roleagentD@example.com', 'agent1234');
  playerAToken = await loginAs(playerAEmail, 'player1234');
  const promo = await call('POST', '/admin/promotions',
    { title: 'Role Test Promo', bonusAmount: 100 }, adminToken);
  assert.equal(promo.status, 201, `create promo: ${JSON.stringify(promo.data)}`);
  promoId = promo.data.promotion.id;
  ev = await openEvent();
  assert.ok(ev, 'openEvent must return an event');
  const market = ev.markets[0].name;
  const sel = ev.markets[0].selections[0].name;
  betVoidId = insertBet(playerAId, ev.id, market, sel, 2.0, 100);
  betSettleId = insertBet(playerAId, ev.id, market, sel, 2.0, 100);
  betCorrectId = insertBet(playerAId, ev.id, market, sel, 2.0, 100);
  const settled = await call('POST', `/admin/bets/${betCorrectId}/settle`, { result: 'won' }, adminToken);
  assert.equal(settled.status, 200, `settle fixture bet: ${JSON.stringify(settled.data)}`);
  // Scoping fixtures: one bet on an event for agent A's player, one on
  // a different event for agent B's player — same market shape, distinct
  // selection names so a leak is unambiguous.
  betOwnId = insertBet(playerAId, 'evt-own-branch', 'Match Winner', 'OwnSelection', 2.0, 100);
  betOtherId = insertBet(playerBId, 'evt-other-branch', 'Match Winner', 'OtherSelection', 2.0, 100);
});
after(() => server.close());

test('(a) agent gets 403 on every master-only endpoint', async () => {
  const market = encodeURIComponent(ev.markets[0].name);
  const cases = [
    ['GET', '/admin/settings'], ['GET', '/admin/audit-log'],
    ['GET', '/admin/promotions'], ['GET', '/admin/events'],
    ['GET', '/admin/reports/agents'],
    ['POST', '/admin/settings', { key: 'min_stake', value: 10 }],
    ['POST', '/admin/promotions', { title: 'Nope', bonusAmount: 10 }],
    ['PATCH', `/admin/promotions/${promoId}`, { active: false }],
    ['POST', `/admin/promotions/${promoId}/grant`, { userId: playerAId }],
    ['POST', `/admin/events/${ev.id}/markets/${market}/suspend`, {}],
    ['POST', `/admin/events/${ev.id}/markets/${market}/resume`, {}],
    ['POST', `/admin/events/${ev.id}/settle`, { winner: ev.markets[0].selections[0].name }],
    ['POST', `/admin/bets/${betVoidId}/void`, { reason: 'test' }],
    ['POST', `/admin/bets/${betSettleId}/settle`, { result: 'won' }],
    ['POST', `/admin/bets/${betCorrectId}/correct`, { result: 'lost', reason: 'test' }],
    ['POST', `/admin/users/${playerAId}/role`, { role: 'agent' }],
    ['POST', '/admin/agents', { email: 'nope@example.com', password: 'secret123' }],
    ['POST', `/admin/agents/${agentBId}/credit`, { direction: 'topup', amount: 100 }],
    ['PATCH', `/admin/agents/${agentBId}/limits`, { commissionPct: 10 }],
    ['POST', `/admin/settlements/${agentAId}/generate`, {}],
  ];
  for (const [method, p, body] of cases) {
    const r = await call(method, p, body, agentAToken);
    assert.equal(r.status, 403, `${method} ${p} as agent: expected 403, got ${r.status} ${JSON.stringify(r.data)}`);
  }
});

test('(a) agent creating an AGENT is forced to a player; DELETE outside the downline is 403', async () => {
  const forced = await call('POST', '/admin/users',
    { email: 'roleforced@example.com', password: 'secret123', role: 'agent' }, agentAToken);
  assert.equal(forced.status, 201, `forced player: ${JSON.stringify(forced.data)}`);
  assert.equal(forced.data.user.role, 'user');
  assert.equal(forced.data.user.parentId, agentAId);
  assert.equal((await call('DELETE', `/admin/users/${playerBId}`, null, agentAToken)).status, 403);
  assert.equal((await call('DELETE', `/admin/users/${masterPlayerId}`, null, agentAToken)).status, 403);
});

test('(b) agent scoped 200s: me / overview / stats / users / players', async () => {
  const me = await call('GET', '/admin/me', null, agentAToken);
  assert.equal(me.status, 200);
  assert.equal(me.data.role, 'agent');
  assert.equal(me.data.email, agentAEmail);
  const users = await call('GET', '/admin/users', null, agentAToken);
  assert.equal(users.status, 200);
  const emails = users.data.map((u) => u.email);
  assert.ok(emails.includes(agentAEmail));
  assert.ok(emails.includes(playerAEmail));
  assert.ok(!emails.includes('admin@sahara.local'));
  assert.ok(!emails.includes(playerBEmail));
  assert.ok(!emails.includes(masterPlayerEmail));
  const stats = await call('GET', '/admin/stats', null, agentAToken);
  assert.equal(stats.status, 200);
  assert.equal(stats.data.users, users.data.length, 'stats users must equal the scoped users list');
  const overview = await call('GET', '/admin/overview', null, agentAToken);
  assert.equal(overview.status, 200);
  assert.equal(overview.data.totalUsers, users.data.length);
  assert.ok(!JSON.stringify(overview.data).includes(playerBEmail), 'overview must not leak another branch');
  assert.ok(!JSON.stringify(overview.data).includes(masterPlayerEmail));
  const players = await call('GET', '/admin/players', null, agentAToken);
  assert.equal(players.status, 200);
  assert.ok(players.data.length >= 1);
  assert.ok(players.data.every((p) => p.agentEmail === agentAEmail), 'players list must be own branch only');
  assert.ok(!players.data.some((p) => p.email === playerBEmail));
});

test('(b) agent scoped 200s: bets / matches / transactions', async () => {
  const bets = await call('GET', '/admin/bets', null, agentAToken);
  assert.equal(bets.status, 200);
  const betIds = bets.data.map((b) => b.id);
  assert.ok(betIds.includes(betOwnId), 'own branch bet must be visible');
  assert.ok(betIds.includes(betVoidId));
  assert.ok(!betIds.includes(betOtherId), 'other branch bet must not leak');
  const matches = await call('GET', '/admin/matches', null, agentAToken);
  assert.equal(matches.status, 200);
  const matchIds = matches.data.map((m) => m.eventId);
  assert.ok(matchIds.includes('evt-own-branch'), 'own-branch match must be listed');
  assert.ok(!matchIds.includes('evt-other-branch'), 'other-branch match must not be listed');
  const txns = await call('GET', '/admin/transactions', null, agentAToken);
  assert.equal(txns.status, 200);
  assert.ok(txns.data.some((t) => t.userEmail === playerAEmail));
  assert.ok(!txns.data.some((t) => t.userEmail === playerBEmail), 'other branch transactions must not leak');
  assert.ok(!txns.data.some((t) => t.userEmail === masterPlayerEmail));
});

test('(b) agent scoped 200s: agents list is own branch only; detail own 200, other 403', async () => {
  const list = await call('GET', '/admin/agents', null, agentAToken);
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 1, 'agent must see exactly one agents row: itself');
  assert.equal(list.data[0].email, agentAEmail);
  assert.equal(list.data[0].commissionPct, 30);
  assert.equal((await call('GET', `/admin/agents/${agentAId}`, null, agentAToken)).status, 200);
  assert.equal((await call('GET', `/admin/agents/${agentBId}`, null, agentAToken)).status, 403);
  // Master still sees every agent.
  const masterList = await call('GET', '/admin/agents', null, adminToken);
  assert.ok(masterList.data.length >= 3);
  assert.ok(masterList.data.some((a) => a.email === agentBEmail));
});

test('(b) agent scoped 200s: settlements list own only; detail own 200, other 403', async () => {
  const list = await call('GET', '/admin/settlements', null, agentAToken);
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 1, 'agent must see exactly one settlement: its own');
  assert.equal(list.data[0].agentEmail, agentAEmail);
  assert.equal((await call('GET', `/admin/settlements/${agentAId}`, null, agentAToken)).status, 200);
  assert.equal((await call('GET', `/admin/settlements/${agentBId}`, null, agentAToken)).status, 403);
  assert.equal((await call('GET', `/admin/settlements/${agentAId}/export`, null, agentAToken, true)).status, 200);
  assert.equal((await call('GET', `/admin/settlements/${agentBId}/export`, null, agentAToken, true)).status, 403);
  // Master still sees every agent's settlement.
  const masterList = await call('GET', '/admin/settlements', null, adminToken);
  assert.ok(masterList.data.length >= 3);
});

test('(b) agent scoped 200s: risk / dashboard / users/:id', async () => {
  const risk = await call('GET', '/admin/risk', null, agentAToken);
  assert.equal(risk.status, 200);
  assert.equal(risk.data.perAgent.length, 1);
  assert.equal(risk.data.perAgent[0].agentEmail, agentAEmail);
  assert.ok(!risk.data.topSelections.some((s) => s.selection === 'OtherSelection'),
    'other branch selection must not leak into agent risk view');
  const dash = await call('GET', '/admin/dashboard', null, agentAToken);
  assert.equal(dash.status, 200);
  assert.equal(dash.data.leaderboard.length, 1);
  assert.equal(dash.data.leaderboard[0].agentEmail, agentAEmail);
  assert.equal((await call('GET', `/admin/users/${playerAId}`, null, agentAToken)).status, 200);
  assert.equal((await call('GET', `/admin/users/${playerBId}`, null, agentAToken)).status, 403);
  assert.equal((await call('GET', `/admin/users/${masterPlayerId}`, null, agentAToken)).status, 403);
});

test('(c) player gets 403 on ALL /admin/* routes', async () => {
  const market = encodeURIComponent(ev.markets[0].name);
  const cases = [
    ['GET', '/admin/stats'], ['GET', '/admin/users'], ['GET', '/admin/bets'],
    ['GET', '/admin/matches'], ['GET', '/admin/matches/evt-own-branch'],
    ['GET', '/admin/transactions'], ['GET', '/admin/overview'],
    ['GET', `/admin/users/${playerAId}`], ['GET', '/admin/events'],
    ['GET', '/admin/exposure'], ['GET', '/admin/promotions'],
    ['GET', '/admin/reports'], ['GET', '/admin/settings'],
    ['GET', '/admin/audit-log'], ['GET', '/admin/me'],
    ['GET', '/admin/agents'], ['GET', `/admin/agents/${agentAId}`],
    ['GET', '/admin/players'], ['GET', '/admin/settlements'],
    ['GET', `/admin/settlements/${agentAId}`],
    ['GET', `/admin/settlements/${agentAId}/export`],
    ['GET', '/admin/risk'], ['GET', '/admin/dashboard'],
    ['GET', '/admin/reports/agents'], ['GET', '/admin/tree'],
    ['POST', '/admin/topup', { userId: playerAId, amount: 1 }],
    ['POST', '/admin/users', { email: 'p@example.com', password: 'secret123' }],
    ['POST', '/admin/deduct', { userId: playerAId, amount: 1 }],
    ['POST', `/admin/users/${playerAId}/credit`, { amount: 1 }],
    ['POST', `/admin/users/${playerAId}/role`, { role: 'agent' }],
    ['POST', `/admin/bets/${betVoidId}/void`, { reason: 'x' }],
    ['POST', `/admin/events/${ev.id}/markets/${market}/suspend`, {}],
    ['POST', `/admin/events/${ev.id}/markets/${market}/resume`, {}],
    ['POST', `/admin/events/${ev.id}/settle`, { winner: 'Real Alpha' }],
    ['POST', '/admin/promotions', { title: 't', bonusAmount: 1 }],
    ['POST', `/admin/promotions/${promoId}/grant`, { userId: playerAId }],
    ['POST', '/admin/settings', { key: 'min_stake', value: 10 }],
    ['POST', '/admin/agents', { email: 'p2@example.com', password: 'secret123' }],
    ['POST', `/admin/agents/${agentAId}/credit`, { direction: 'topup', amount: 1 }],
    ['POST', `/admin/settlements/${agentAId}/generate`, {}],
    ['POST', `/admin/bets/${betSettleId}/settle`, { result: 'won' }],
    ['POST', `/admin/bets/${betCorrectId}/correct`, { result: 'lost', reason: 'x' }],
    ['PATCH', `/admin/users/${playerAId}/block`, { blocked: true }],
    ['PATCH', `/admin/users/${playerAId}/limits`, { maxWin: 10 }],
    ['PATCH', `/admin/promotions/${promoId}`, { active: false }],
    ['PATCH', `/admin/agents/${agentAId}/limits`, { commissionPct: 10 }],
    ['DELETE', `/admin/users/${playerAId}`, null],
  ];
  for (const [method, p, body] of cases) {
    const r = await call(method, p, body, playerAToken);
    assert.equal(r.status, 403, `${method} ${p} as player: expected 403, got ${r.status} ${JSON.stringify(r.data)}`);
  }
});

test('(d) kill-switch: a player under a BLOCKED agent gets 403 on betting endpoints', async () => {
  await seedScraped();
  const before = await placeOffer(ev.id, playerAToken, 100);
  assert.equal(before.status, 201, `offer before block: ${JSON.stringify(before.data)}`);
  const blocked = await call('PATCH', `/admin/users/${agentAId}/block`, { blocked: true }, adminToken);
  assert.equal(blocked.status, 200);
  const frozen = await placeOffer(ev.id, playerAToken, 100);
  assert.equal(frozen.status, 403);
  assert.match(frozen.data.error, /frozen/i);
  const unblocked = await call('PATCH', `/admin/users/${agentAId}/block`, { blocked: false }, adminToken);
  assert.equal(unblocked.status, 200);
  const again = await placeOffer(ev.id, playerAToken, 100);
  assert.equal(again.status, 201, `offer after unblock: ${JSON.stringify(again.data)}`);
  await call('POST', `/exchange/cancel/${before.data.offer.id}`, {}, playerAToken);
  await call('POST', `/exchange/cancel/${again.data.offer.id}`, {}, playerAToken);
});

test('(e) caps: only the master admin can fund an initial balance', async () => {
  // ADMIN-ONLY ISSUANCE (owner rule, 2 Dec 2026 07:50 PKT): an agent
  // creating a player with ANY initial balance is refused — the old
  // remaining-credit cap is gone with agent issuance.
  const over = await call('POST', '/admin/users',
    { email: 'rolewhale@example.com', password: 'secret123', initialBalance: 100000 }, agentAToken);
  assert.equal(over.status, 400);
  assert.match(over.data.error, /only the master admin can set an initial balance/i);
  const small = await call('POST', '/admin/users',
    { email: 'rolesmall@example.com', password: 'secret123', initialBalance: 100 }, agentAToken);
  assert.equal(small.status, 400);
  assert.match(small.data.error, /only the master admin can set an initial balance/i);
  const zero = await call('POST', '/admin/users',
    { email: 'rolezero@example.com', password: 'secret123' }, agentAToken);
  assert.equal(zero.status, 201);
  assert.equal(zero.data.user.parentId, agentAId);
  assert.equal(zero.data.user.balance, 0);
  // The master admin can still fund an initial balance.
  const funded = await call('POST', '/admin/users',
    { email: 'rolefunded@example.com', password: 'secret123', parentId: agentAId, initialBalance: 100 }, adminToken);
  assert.equal(funded.status, 201);
  assert.equal(funded.data.user.balance, 100);
});

test('agent callers cannot act on agents: deduct / limits / delete / block', async () => {
  // Deduct from self: the downline check alone would pass (self is in
  // its own downline) — the target must be a player.
  assert.equal((await call('POST', '/admin/deduct', { userId: agentAId, amount: 100 }, agentAToken)).status, 403);
  assert.equal((await call('POST', '/admin/deduct', { userId: agentBId, amount: 100 }, agentAToken)).status, 403);
  // Limits on self / another agent.
  assert.equal((await call('PATCH', `/admin/users/${agentAId}/limits`, { maxWin: 10 }, agentAToken)).status, 403);
  assert.equal((await call('PATCH', `/admin/users/${agentBId}/limits`, { maxWin: 10 }, agentAToken)).status, 403);
  // Delete self: agent D is empty (0 balance, no players), so without
  // the role check the delete would succeed.
  assert.equal((await call('DELETE', `/admin/users/${agentDId}`, null, agentDToken)).status, 403);
  assert.equal((await call('DELETE', `/admin/users/${agentBId}`, null, agentAToken)).status, 403);
  // Block another agent (already refused by the role check — pin it).
  assert.equal((await call('PATCH', `/admin/users/${agentBId}/block`, { blocked: true }, agentAToken)).status, 403);
  // Sanity: an agent CAN deduct from its own player (owner rule 2 Dec
  // 2026, 08:32 PKT) — the amount is a transfer to the agent's own
  // balance — but CAN still set limits on its own player (limits are
  // not money movement).
  const balBefore = db.prepare('SELECT balance FROM users WHERE id = ?').get(playerAId).balance;
  const agentBalBefore = db.prepare('SELECT balance FROM users WHERE id = ?').get(agentAId).balance;
  assert.equal((await call('POST', '/admin/deduct', { userId: playerAId, amount: 1 }, agentAToken)).status, 200);
  assert.equal(db.prepare('SELECT balance FROM users WHERE id = ?').get(playerAId).balance, balBefore - 1);
  assert.equal(db.prepare('SELECT balance FROM users WHERE id = ?').get(agentAId).balance, agentBalBefore + 1);
  assert.equal((await call('PATCH', `/admin/users/${playerAId}/limits`, { maxWin: null }, agentAToken)).status, 200);
});

test('GET /admin/tree: master sees the whole tree, agent sees only its own subtree, player is 403', async () => {
  const shapeOk = (n) => {
    for (const k of ['id', 'email', 'username', 'role', 'balance', 'creditLimit', 'commissionPct', 'blocked', 'children']) {
      assert.ok(k in n, `tree node missing ${k}: ${JSON.stringify(n)}`);
    }
    assert.ok(Array.isArray(n.children));
  };
  const walk = (nodes, fn) => {
    for (const n of nodes) { fn(n); walk(n.children, fn); }
  };
  // Master: one root (the master admin), agents + direct players below it.
  const master = await call('GET', '/admin/tree', null, adminToken);
  assert.equal(master.status, 200);
  assert.equal(master.data.tree.length, 1);
  const root = master.data.tree[0];
  assert.equal(root.email, 'admin@sahara.local');
  assert.equal(root.role, 'admin');
  assert.equal(root.commissionPct, 50);
  shapeOk(root);
  walk(master.data.tree, shapeOk);
  const find = (nodes, email) => {
    for (const n of nodes) {
      if (n.email === email) return n;
      const hit = find(n.children, email);
      if (hit) return hit;
    }
    return null;
  };
  const aNode = find(master.data.tree, agentAEmail);
  assert.ok(aNode);
  assert.equal(aNode.role, 'agent');
  assert.equal(aNode.creditLimit, 100000);
  assert.equal(aNode.commissionPct, 30);
  assert.ok(aNode.children.some((c) => c.email === playerAEmail));
  assert.ok(find(master.data.tree, agentBEmail));
  assert.ok(find(master.data.tree, playerBEmail));
  assert.ok(find(master.data.tree, masterPlayerEmail));
  // Agent A: only its own subtree, rooted at itself.
  const agentTree = await call('GET', '/admin/tree', null, agentAToken);
  assert.equal(agentTree.status, 200);
  assert.equal(agentTree.data.tree.length, 1);
  assert.equal(agentTree.data.tree[0].email, agentAEmail);
  assert.equal(agentTree.data.tree[0].role, 'agent');
  walk(agentTree.data.tree, shapeOk);
  assert.ok(!JSON.stringify(agentTree.data).includes(agentBEmail), 'agent tree must not leak a sibling branch');
  assert.ok(!JSON.stringify(agentTree.data).includes('admin@sahara.local'));
  assert.ok(!JSON.stringify(agentTree.data).includes(playerBEmail));
  assert.ok(agentTree.data.tree[0].children.some((c) => c.email === playerAEmail));
  assert.ok(agentTree.data.tree[0].children.every((c) => c.role === 'user'));
  // Agent B sees only its own subtree too.
  const bTree = await call('GET', '/admin/tree', null, agentBToken);
  assert.equal(bTree.status, 200);
  assert.equal(bTree.data.tree.length, 1);
  assert.equal(bTree.data.tree[0].email, agentBEmail);
  assert.ok(bTree.data.tree[0].children.some((c) => c.email === playerBEmail));
  // Player: 403. No token: 401.
  assert.equal((await call('GET', '/admin/tree', null, playerAToken)).status, 403);
  assert.equal((await call('GET', '/admin/tree')).status, 401);
});
