'use strict';
// Master-admin hierarchy backend tests (virtual credits only) — agent
// creation caps, visibility scoping, credit limits, agent freeze
// (kill-switch), differential commission, weekly settlements + CSV,
// manual settle / correction with reversing commission entries, risk
// dashboard and per-agent reports. Same harness style as
// tests/admin.test.js: temp SAHARA_DB, server on an ephemeral port,
// real matches enter via the Crex ingest path with fabricated payloads
// (no network).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-agent-')), 'test.db');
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

let base; let adminToken; let agentToken; let agentId; let agentEmail;
let playerId; let playerEmail;
let eventSeq = 991000;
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
// POST /bets is deleted (rebuild B-1): tests that need a bets-table row
// insert it directly (the row + the stake debit), which is what the old
// route did before returning. HTTP placement is tested through the
// exchange (POST /exchange/offer), which needs a fresh scraped snapshot.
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
const placeOffer = async (ev, token, stake) => call('POST', '/exchange/offer',
  { eventId: ev.id, selection: ev.markets[0].selections[0].name, side: 'back', odds: 2.0, stake }, token);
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
const makePlayer = async (email, balance, auth) => {
  const r = await call('POST', '/admin/users',
    { email, password: 'secret123', initialBalance: balance }, auth);
  assert.equal(r.status, 201, `create player ${email}: ${JSON.stringify(r.data)}`);
  return r.data.user;
};

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = await loginAs('admin@sahara.local', 'admin1234');
  // No demo accounts are seeded any more (2026-12-01): the agent and
  // its downline player these tests use are created here, through the
  // same admin endpoints the panel uses (agent: 30% commission, 100,000
  // credit limit, 20,000 float; player: 5,000 credits under it).
  const agent = await call('POST', '/admin/agents',
    { email: 'seedagent@example.com', password: 'agent1234', commissionPct: 30, creditLimit: 100000, initialBalance: 20000 }, adminToken);
  assert.equal(agent.status, 201, `create test agent: ${JSON.stringify(agent.data)}`);
  agentId = agent.data.user.id;
  agentEmail = agent.data.user.email;
  const player = await call('POST', '/admin/users',
    { email: 'seedplayer@example.com', password: 'player1234', parentId: agentId, initialBalance: 5000 }, adminToken);
  assert.equal(player.status, 201, `create test player: ${JSON.stringify(player.data)}`);
  playerId = player.data.user.id;
  playerEmail = player.data.user.email;
  agentToken = await loginAs(agentEmail, 'agent1234');
});
after(() => server.close());

test('created test agent: /admin/me shows the agent tree position', async () => {
  const me = await call('GET', '/admin/me', null, agentToken);
  assert.equal(me.status, 200);
  assert.equal(me.data.role, 'agent');
  assert.equal(me.data.email, agentEmail);
  assert.equal(me.data.parentEmail, 'admin@sahara.local');
  assert.equal(me.data.creditLimit, 100000);
  assert.equal(me.data.commissionPct, 30);
  assert.ok(me.data.remainingCredit > 0);
  const master = await call('GET', '/admin/me', null, adminToken);
  assert.equal(master.data.role, 'admin');
  assert.equal(master.data.parentId, null);
});

test('master creates agents; commission above the ceiling is refused', async () => {
  const tooHigh = await call('POST', '/admin/agents',
    { email: 'rich@example.com', password: 'secret123', commissionPct: 60, creditLimit: 10000 }, adminToken);
  assert.equal(tooHigh.status, 400);
  const ok = await call('POST', '/admin/agents',
    { email: 'agent2@example.com', password: 'secret123', commissionPct: 20, creditLimit: 50000 }, adminToken);
  assert.equal(ok.status, 201);
  assert.equal(ok.data.user.role, 'agent');
  assert.equal(ok.data.user.parentId, 'user-admin');
  assert.equal(ok.data.user.commissionPct, 20);
  assert.equal(ok.data.user.creditLimit, 50000);
  // An agent cannot create another agent — the role is forced to player.
  const forced = await call('POST', '/admin/users',
    { email: 'notagent@example.com', password: 'secret123', role: 'agent' }, agentToken);
  assert.equal(forced.status, 201);
  assert.equal(forced.data.user.role, 'user');
  assert.equal(forced.data.user.parentId, agentId);
});

test('agent creates players under itself; agents cannot fund initial credits (owner rule 2 Dec 2026)', async () => {
  // OWNER RULE (2 Dec 2026, 07:50 PKT): demo money is issued ONLY by
  // the master admin. An agent creating a player with initial credits
  // would be issuing money, so ANY positive initialBalance from an
  // agent is 403 — even within remaining credit. Zero-balance creation
  // still works; the master funds the player afterwards.
  const over = await call('POST', '/admin/users',
    { email: 'whale@example.com', password: 'secret123', initialBalance: 99999 }, agentToken);
  assert.equal(over.status, 403);
  assert.match(over.data.error, /only the master admin can issue/i);
  const funded = await call('POST', '/admin/users',
    { email: 'funded@example.com', password: 'secret123', initialBalance: 5000 }, agentToken);
  assert.equal(funded.status, 403);
  const player = await makePlayer('agentplayer@example.com', 0, agentToken);
  assert.equal(player.role, 'user');
  assert.equal(player.parentId, agentId);
  assert.equal(player.balance, 0);
  // Master assigning a player to a named agent (master-issued money).
  const assigned = await call('POST', '/admin/users',
    { email: 'assigned@example.com', password: 'secret123', parentId: agentId, initialBalance: 1000 }, adminToken);
  assert.equal(assigned.status, 201);
  assert.equal(assigned.data.user.parentId, agentId);
  assert.equal((await call('POST', '/admin/users',
    { email: 'badparent@example.com', password: 'secret123', parentId: 'user-admin' }, adminToken)).status, 400);
});

test('visibility scoping: agent sees only its downline; master settings stay master-only', async () => {
  const list = await call('GET', '/admin/users', null, agentToken);
  assert.equal(list.status, 200);
  const emails = list.data.map((u) => u.email);
  assert.ok(emails.includes(agentEmail));
  assert.ok(emails.includes(playerEmail));
  assert.ok(emails.includes('agentplayer@example.com'));
  assert.ok(!emails.includes('admin@sahara.local'), 'agent must not see the master admin row');
  // A player created by the master with no agent parent is not in the downline.
  const outsider = await call('POST', '/admin/users',
    { email: 'outsider@example.com', password: 'secret123', initialBalance: 100 }, adminToken);
  assert.equal(outsider.status, 201);
  const list2 = await call('GET', '/admin/users', null, agentToken);
  assert.ok(!list2.data.some((u) => u.email === 'outsider@example.com'));
  assert.equal((await call('GET', '/admin/settings', null, agentToken)).status, 403);
  assert.equal((await call('GET', '/admin/audit-log', null, agentToken)).status, 403);
  // Agent cannot fetch the outsider's detail.
  assert.equal((await call('GET', `/admin/users/${outsider.data.user.id}`, null, agentToken)).status, 403);
  const own = await call('GET', `/admin/users/${playerId}`, null, agentToken);
  assert.equal(own.status, 200);
  assert.equal(own.data.user.parentId, agentId);
});

test('agents list + detail carry downline stats (master view)', async () => {
  const list = await call('GET', '/admin/agents', null, adminToken);
  assert.equal(list.status, 200);
  const demo = list.data.find((a) => a.email === agentEmail);
  assert.ok(demo);
  assert.equal(demo.commissionPct, 30);
  assert.equal(demo.creditLimit, 100000);
  assert.ok(demo.playersCount >= 3); // test player + 2 created above
  assert.ok(demo.creditUsed >= 6000); // 5000 + 1000 (+0-balance players)
  assert.equal(demo.remainingCredit, 100000 - demo.creditUsed);
  const detail = await call('GET', `/admin/agents/${agentId}`, null, adminToken);
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.data.players) && detail.data.players.length >= 3);
  assert.ok(Array.isArray(detail.data.bets));
  assert.ok(Array.isArray(detail.data.exposurePerEvent));
  assert.ok(detail.data.settlement && 'commission' in detail.data.settlement);
  // An agent can view its own detail but not another agent's.
  assert.equal((await call('GET', `/admin/agents/${agentId}`, null, agentToken)).status, 200);
  const other = list.data.find((a) => a.email === 'agent2@example.com');
  assert.equal((await call('GET', `/admin/agents/${other.id}`, null, agentToken)).status, 403);
});

test('agent credit top-up / top-down respects the credit limit', async () => {
  const other = (await call('GET', '/admin/agents', null, adminToken)).data
    .find((a) => a.email === 'agent2@example.com');
  // agent2 limit 50000, balance 0 -> +60000 is refused.
  assert.equal((await call('POST', `/admin/agents/${other.id}/credit`,
    { direction: 'topup', amount: 60000 }, adminToken)).status, 400);
  const up = await call('POST', `/admin/agents/${other.id}/credit`,
    { direction: 'topup', amount: 10000, reason: 'test float' }, adminToken);
  assert.equal(up.status, 200);
  assert.equal(up.data.balance, 10000);
  const down = await call('POST', `/admin/agents/${other.id}/credit`,
    { direction: 'topdown', amount: 4000 }, adminToken);
  assert.equal(down.status, 200);
  assert.equal(down.data.balance, 6000);
  assert.equal((await call('POST', `/admin/agents/${other.id}/credit`,
    { direction: 'topdown', amount: 99999 }, adminToken)).status, 400);
  // Agents cannot move agent credit themselves.
  assert.equal((await call('POST', `/admin/agents/${other.id}/credit`,
    { direction: 'topup', amount: 100 }, agentToken)).status, 403);
});

test('agent top-up is denied (owner rule 2 Dec 2026); master tops up, other branches stay 403', async () => {
  const players = (await call('GET', '/admin/players', null, agentToken)).data;
  const own = players.find((p) => p.email === 'agentplayer@example.com');
  assert.ok(own);
  assert.equal(own.agentEmail, agentEmail);
  // OWNER RULE (2 Dec 2026, 07:50 PKT): demo money is issued ONLY by
  // the master admin. An agent topping up its own player — any amount
  // — is 403 with no state change (the old "capped by remaining
  // credit" add is gone).
  assert.equal((await call('POST', '/admin/topup', { userId: own.id, amount: 500 }, agentToken)).status, 403);
  assert.equal((await call('POST', '/admin/topup', { userId: own.id, amount: 999999 }, agentToken)).status, 403);
  // The master admin can still top the player up.
  const up = await call('POST', '/admin/topup', { userId: own.id, amount: 500 }, adminToken);
  assert.equal(up.status, 200);
  assert.equal(up.data.balance, 500);
  const outsider = (await call('GET', '/admin/users', null, adminToken)).data
    .find((u) => u.email === 'outsider@example.com');
  assert.equal((await call('POST', '/admin/topup', { userId: outsider.id, amount: 100 }, agentToken)).status, 403);
  // Master sees every player with the owning agent shown.
  const all = await call('GET', '/admin/players', null, adminToken);
  assert.ok(all.data.some((p) => p.email === 'outsider@example.com' && p.agentEmail === 'admin@sahara.local'));
});

test('blocking an agent freezes its whole downline instantly', async () => {
  const other = (await call('GET', '/admin/agents', null, adminToken)).data
    .find((a) => a.email === 'agent2@example.com');
  const player = await makePlayer('frozenplayer@example.com', 5000, adminToken);
  // Move the player under agent2 via direct parent assignment in the
  // test DB (the API assigns the parent at creation; here we re-point
  // the fixture to the frozen branch).
  db.prepare('UPDATE users SET parent_id = ? WHERE id = ?').run(other.id, player.id);
  const token = await loginAs('frozenplayer@example.com', 'secret123');
  const ev = await openEvent();
  await seedScraped();
  const offer = await placeOffer(ev, token, 100);
  assert.equal(offer.status, 201);
  const blocked = await call('PATCH', `/admin/users/${other.id}/block`, { blocked: true }, adminToken);
  assert.equal(blocked.status, 200);
  // The player's token now stops working for betting (kill-switch).
  const frozen = await placeOffer(ev, token, 100);
  assert.equal(frozen.status, 403);
  assert.match(frozen.data.error, /frozen/i);
  const unblocked = await call('PATCH', `/admin/users/${other.id}/block`, { blocked: false }, adminToken);
  assert.equal(unblocked.status, 200);
  const again = await placeOffer(ev, token, 100);
  assert.equal(again.status, 201);
  await call('POST', `/exchange/cancel/${offer.data.offer.id}`, {}, token);
  await call('POST', `/exchange/cancel/${again.data.offer.id}`, {}, token);
});

test('differential commission: settled GGR x agent rate; settlement + CSV', async () => {
  const agent3 = await call('POST', '/admin/agents',
    { email: 'agent3@example.com', password: 'secret123', commissionPct: 25, creditLimit: 100000 }, adminToken);
  assert.equal(agent3.status, 201);
  const player = await makePlayer('commplayer@example.com', 5000, adminToken);
  db.prepare('UPDATE users SET parent_id = ? WHERE id = ?').run(agent3.data.user.id, player.id);
  const token = await loginAs('commplayer@example.com', 'secret123');
  const ev = await openEvent();
  const sel = ev.markets[0].selections[0];
  const loser = ev.markets[0].selections[1];
  const betId = insertBet(player.id, ev.id, ev.markets[0].name, sel.name, sel.odds, 1000);
  // Settle against the OTHER selection: the player loses, GGR = 1000.
  const settled = await call('POST', `/admin/events/${ev.id}/settle`, { winner: loser.name }, adminToken);
  assert.equal(settled.status, 200);
  const detail = await call('GET', `/admin/agents/${agent3.data.user.id}`, null, adminToken);
  assert.equal(detail.data.agent.ggr, 1000);
  assert.equal(detail.data.agent.commissionEarned, 250); // 25% of 1000
  assert.equal(detail.data.agent.settledTurnover, 1000);
  const gen = await call('POST', `/admin/settlements/${agent3.data.user.id}/generate`, {}, adminToken);
  assert.equal(gen.status, 200);
  assert.equal(gen.data.commission, 250);
  assert.equal(gen.data.balanceCarriedForward, 250);
  assert.equal(gen.data.generated, true);
  const stmt = await call('GET', `/admin/settlements/${agent3.data.user.id}`, null, adminToken);
  assert.equal(stmt.data.generated, true);
  assert.equal(stmt.data.turnover, 1000);
  assert.equal(stmt.data.ggr, 1000);
  const csv = await call('GET', `/admin/settlements/${agent3.data.user.id}/export`, null, adminToken, true);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.text, /commplayer|agent3@example\.com/);
  assert.match(csv.text, /250/);
  // Agent can read its own settlement but the CSV/master override maths holds.
  const ownStmt = await call('GET', `/admin/settlements/${agent3.data.user.id}`, null, await loginAs('agent3@example.com', 'secret123'));
  assert.equal(ownStmt.status, 200);
  assert.equal(ownStmt.data.masterOverride, 250); // (50-25)% of 1000
  // Keep the settled bet id for the correction test below.
  globalThis.__commBetId = betId;
  globalThis.__commAgentId = agent3.data.user.id;
});

test('manual settle of a single open bet pays the winner', async () => {
  const player = await makePlayer('manualplayer@example.com', 5000, adminToken);
  const token = await loginAs('manualplayer@example.com', 'secret123');
  const ev = await openEvent();
  const before = (await call('GET', '/wallet', null, token)).data.balance;
  const odds = ev.markets[0].selections[0].odds;
  const betId = insertBet(player.id, ev.id, ev.markets[0].name,
    ev.markets[0].selections[0].name, odds, 100);
  const settled = await call('POST', `/admin/bets/${betId}/settle`, { result: 'won' }, adminToken);
  assert.equal(settled.status, 200);
  assert.equal(settled.data.bet.status, 'won');
  assert.equal(settled.data.paid, Math.round(100 * odds));
  assert.equal((await call('GET', '/wallet', null, token)).data.balance, before - 100 + Math.round(100 * odds));
  assert.equal((await call('POST', `/admin/bets/${betId}/settle`, { result: 'won' }, adminToken)).status, 400);
});

test('correcting a settled bet posts a reversing commission entry', async () => {
  const betId = globalThis.__commBetId;
  const agentId3 = globalThis.__commAgentId;
  assert.ok(betId && agentId3);
  const player = db.prepare('SELECT * FROM users WHERE email = ?').get('commplayer@example.com');
  const before = player.balance; // 5000 - 1000 lost = 4000
  assert.equal(before, 4000);
  const betRow = db.prepare('SELECT * FROM bets WHERE id = ?').get(betId);
  const corrected = await call('POST', `/admin/bets/${betId}/correct`,
    { result: 'won', reason: 'result corrected (test)' }, adminToken);
  assert.equal(corrected.status, 200);
  assert.equal(corrected.data.bet.status, 'won');
  assert.equal(corrected.data.delta, Math.round(betRow.potential_return));
  const after = db.prepare('SELECT balance FROM users WHERE id = ?').get(player.id).balance;
  assert.equal(after, before + Math.round(betRow.potential_return));
  // The settlement for this week was generated, so a reversal entry exists.
  const stmt = await call('GET', `/admin/settlements/${agentId3}`, null, adminToken);
  const reversal = stmt.data.entries.find((e) => e.kind === 'reversal' && e.sourceBetId === betId);
  assert.ok(reversal, 'reversal entry expected');
  assert.equal(reversal.rate, 25);
  assert.ok(reversal.amount !== 0);
  // Correcting to the same result is refused.
  assert.equal((await call('POST', `/admin/bets/${betId}/correct`,
    { result: 'won', reason: 'again' }, adminToken)).status, 400);
});

test('per-player max_win is enforced at placement', async () => {
  const player = await makePlayer('maxwinplayer@example.com', 5000, adminToken);
  const token = await loginAs('maxwinplayer@example.com', 'secret123');
  const ev = await openEvent();
  await seedScraped();
  await call('PATCH', `/admin/users/${player.id}/limits`, { maxWin: 10 }, adminToken);
  const over = await placeOffer(ev, token, 100);
  assert.equal(over.status, 400);
  assert.match(over.data.error, /max win/i);
  await call('PATCH', `/admin/users/${player.id}/limits`, { maxWin: null }, adminToken);
  const ok = await placeOffer(ev, token, 100);
  assert.equal(ok.status, 201);
  await call('POST', `/exchange/cancel/${ok.data.offer.id}`, {}, token);
});

test('risk endpoint: top selections, per-agent exposure, liability ceiling', async () => {
  const player = await makePlayer('riskplayer@example.com', 5000, adminToken);
  const token = await loginAs('riskplayer@example.com', 'secret123');
  const ev = await openEvent();
  const betId = insertBet(player.id, ev.id, ev.markets[0].name,
    ev.markets[0].selections[0].name, ev.markets[0].selections[0].odds, 250);
  const risk = await call('GET', '/admin/risk', null, adminToken);
  assert.equal(risk.status, 200);
  assert.ok(typeof risk.data.totalExposure === 'number');
  assert.equal(risk.data.liabilityCeiling, 500000);
  assert.equal(risk.data.liabilityWarning, false);
  assert.ok(Array.isArray(risk.data.perAgent));
  assert.ok(Array.isArray(risk.data.topSelections));
  const sel = risk.data.topSelections.find((s) => s.eventId === ev.id);
  assert.ok(sel, 'open bet selection should appear in top selections');
  assert.equal(sel.stake, 250);
  assert.equal(sel.bets, 1);
  assert.ok(Array.isArray(risk.data.unsettledFinished));
  // Agent's risk view is scoped to its own downline only.
  const agentRisk = await call('GET', '/admin/risk', null, agentToken);
  assert.equal(agentRisk.status, 200);
  assert.ok(!agentRisk.data.topSelections.some((s) => s.eventId === ev.id),
    'another branch open bet must not leak into the agent risk view');
  await call('POST', `/admin/bets/${betId}/void`, { reason: 'test cleanup' }, adminToken);
});

test('dashboard + per-agent reports (master)', async () => {
  const dash = await call('GET', '/admin/dashboard', null, adminToken);
  assert.equal(dash.status, 200);
  for (const k of ['turnoverToday', 'betsPlaced', 'potentialPayout', 'openLiability',
    'liabilityLive', 'liabilityPreMatch', 'ggrToday', 'trend', 'topMarkets',
    'topPlayers', 'unsettledFinished', 'leaderboard']) {
    assert.ok(k in dash.data, `dashboard missing ${k}`);
  }
  assert.equal(dash.data.trend.length, 7);
  assert.ok(dash.data.leaderboard.some((a) => a.agentEmail === agentEmail));
  const agentDash = await call('GET', '/admin/dashboard', null, agentToken);
  assert.equal(agentDash.status, 200);
  assert.ok(agentDash.data.leaderboard.length === 1, 'agent sees only its own leaderboard row');
  const rep = await call('GET', '/admin/reports/agents', null, adminToken);
  assert.equal(rep.status, 200);
  assert.ok(rep.data.length >= 1);
  const row = rep.data.find((a) => a.agentEmail === agentEmail);
  assert.ok(row && 'ggr' in row && 'commissionEarned' in row && 'masterOverride' in row);
  assert.equal((await call('GET', '/admin/reports/agents', null, agentToken)).status, 403);
});

test('agent limits: commission above ceiling and credit below used are refused', async () => {
  const list = (await call('GET', '/admin/agents', null, adminToken)).data;
  const a2 = list.find((a) => a.email === 'agent2@example.com');
  assert.equal((await call('PATCH', `/admin/agents/${a2.id}/limits`, { commissionPct: 99 }, adminToken)).status, 400);
  // agent2 extended credit to frozenplayer (5000 balance) -> limit below that is refused.
  assert.equal((await call('PATCH', `/admin/agents/${a2.id}/limits`, { creditLimit: 100 }, adminToken)).status, 400);
  const ok = await call('PATCH', `/admin/agents/${a2.id}/limits`, { commissionPct: 15 }, adminToken);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.agent.commissionPct, 15);
});

test('delete rules: balance must be zero; agent with players cannot be deleted', async () => {
  const player = await makePlayer('delplayer@example.com', 100, adminToken);
  assert.equal((await call('DELETE', `/admin/users/${player.id}`, null, adminToken)).status, 400);
  await call('POST', '/admin/deduct', { userId: player.id, amount: 100 }, adminToken);
  assert.equal((await call('DELETE', `/admin/users/${player.id}`, null, adminToken)).status, 200);
  const list = (await call('GET', '/admin/agents', null, adminToken)).data;
  const demo = list.find((a) => a.email === agentEmail);
  assert.equal((await call('DELETE', `/admin/users/${demo.id}`, null, adminToken)).status, 400);
});
