'use strict';
// Tests for the admin reporting module (server/adminReports.js) —
// owner's spec, 1 Dec 2026: per MATCH admin profit/loss, which users
// bet, who WON and who LOST; per BET the user, the RATE, TIME + DATE.
// Fancy bets get the same full record. All from the durable Turso
// tables (bets / exchange_offers / exchange_pairs); the mirror only
// supplies match labels. Virtual credits only.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-test-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');
const adminReports = require('../server/adminReports');
const { createOffer } = require('../server/exchange');
// Direct (non-route) offers bypass instant fill — the bot path — so a
// test that needs one player to REST for another player to match posts
// it directly here. Route posts are house-filled at once (owner 2 Dec
// 2026) and never meet each other.
const userRow = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const directOffer = (userId, body) => createOffer(db, liveStore, changeBalance, userRow(userId), body, {});

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets });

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

let base; let adminToken; let p1; let p2;
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, p, body, auth, key) => {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${auth}`;
  if (key) headers['X-Scraper-Key'] = key;
  const res = await fetch(base + p, {
    method, headers, body: (body === undefined || body === null) ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

const seedScraped = async () => {
  const r = await call('POST', '/api/scraped-rates', {
    source: 'wbhbhks5x3.xyz',
    matchKey: 'real-alpha-vs-real-beta',
    home: 'Real Alpha', away: 'Real Beta',
    matchOdds: {
      matched: 'PTE1,000,000', matchedValue: 1000000,
      selections: [
        { team: 'Real Alpha', back: { price: 2.0, amount: 5000 }, lay: { price: 2.0, amount: 5000 }, suspended: false },
        { team: 'Real Beta', back: { price: 2.0, amount: 5000 }, lay: { price: 2.0, amount: 5000 }, suspended: false },
      ],
    },
    fancy: [
      { name: '20 Over Real Alpha', no: { price: 156, amount: 100 }, yes: { price: 157, amount: 100 } },
    ],
  }, null, 'sahara-demo-scraper-key');
  assert.equal(r.status, 200, `seed scraped: ${JSON.stringify(r.data)}`);
};

const makePlayer = async (email) => {
  const created = await call('POST', '/admin/users',
    { email, password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const login = await call('POST', '/auth/login', { email, password: 'secret123' });
  assert.equal(login.status, 200);
  return { id: created.data.user.id, email, token: login.data.accessToken };
};

const offer = async (token, body) => call('POST', '/exchange/offer', body, token);

test('setup: admin login + two players + live match + fresh scraped rates', async () => {
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  p1 = await makePlayer('report-p1@example.com');
  p2 = await makePlayer('report-p2@example.com');
  ingest(fakeRealPayload({ matchId: 770001, state: 'In Progress', status: 'Real Alpha innings in progress' }));
  await seedScraped();
});

test('match report: two players match each other — admin nets 0, winner/loser listed, bet has rate + time', async () => {
  // p1's back rests (direct offer) so p2's lay fills it player-vs-
  // player; a route post would be house-filled at once instead.
  const b1 = directOffer(p1.id, { eventId: 'cbz-770001', selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 1000 });
  assert.equal(b1.offer.status, 'open');
  const b2 = await offer(p2.token, { eventId: 'cbz-770001', selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 1000 });
  assert.equal(b2.status, 201, JSON.stringify(b2.data));
  assert.equal(b2.data.matchedPairs, 1, 'the lay must fill the resting back');
  // A fancy offer (now house-matched, not resting) must also appear in the report.
  const f1 = await offer(p1.token, { eventId: 'cbz-770001', market: 'Fancy', selection: '20 Over Real Alpha', side: 'yes', odds: 157, stake: 500 });
  assert.equal(f1.status, 201, JSON.stringify(f1.data));
  assert.equal(f1.data.instantMatched, true);
  // Settle: Real Alpha wins.
  ingest(fakeRealPayload({ matchId: 770001, state: 'Complete', status: 'Real Alpha won by 5 wickets' }));
  const rep = adminReports.matchReport(db, liveStore, 'cbz-770001', null);
  assert.equal(rep.label, 'Real Alpha vs Real Beta');
  // Players matched each other: the house nets zero (commission-free).
  assert.equal(rep.adminNet, 0);
  assert.equal(rep.adminProfit, 0);
  assert.equal(rep.adminLoss, 0);
  assert.equal(rep.bettorCount, 2);
  assert.equal(rep.winners.length, 1);
  assert.equal(rep.winners[0].email, 'report-p1@example.com');
  assert.equal(rep.winners[0].net, 1000, 'backer wins the liability (1000 @ 2.0)');
  assert.equal(rep.losers.length, 1);
  assert.equal(rep.losers[0].email, 'report-p2@example.com');
  assert.equal(rep.losers[0].net, -1000, 'layer loses the stake');
  // Every bet carries user + RATE + time/date; fancy included.
  // (The fancy pair is also in the report now — it was house-matched
  // — so pick the Match Winner pair explicitly.)
  const pair = rep.bets.find((b) => b.kind === 'pair' && b.market === 'Match Winner');
  assert.ok(pair, 'matched pair missing from the report');
  assert.equal(pair.odds, 2.0);
  assert.equal(pair.stake, 1000);
  assert.equal(pair.winner, 'backer');
  assert.ok(pair.createdAt && pair.settledAt, 'pair needs time + date');
  // The house's own fancy offer (No @ 156) is in the report too — pick p1's.
  const fancy = rep.bets.find((b) => b.kind === 'offer' && b.market === 'Fancy' && b.userEmail === 'report-p1@example.com');
  assert.ok(fancy, 'fancy offer missing from the report');
  assert.equal(fancy.selection, '20 Over Real Alpha');
  assert.equal(fancy.odds, 157);
  assert.equal(fancy.stake, 500);
});

test('legacy house bet: a lost legacy bet is admin profit, a won one is admin loss', async () => {
  // Direct legacy bet (house book): p2 stakes 1000 @ 2.0 on Real Beta.
  // The match is already finished (Alpha won) — settle it via the
  // shared path by re-ingesting the Complete payload is a no-op
  // (locked), so settle the bet directly through settleEvent on a
  // fresh event instead.
  ingest(fakeRealPayload({ matchId: 770002, state: 'In Progress', status: 'Real Alpha innings in progress', t1: 'Real Alpha', t2: 'Real Beta' }));
  const betId = `bet-${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(betId, p2.id, 'cbz-770002', 'Match Winner', 'Real Beta', 2.0, 1000, 2000, 'open', new Date().toISOString());
  ingest(fakeRealPayload({ matchId: 770002, state: 'Complete', status: 'Real Alpha won by 5 wickets' }));
  const rep = adminReports.matchReport(db, liveStore, 'cbz-770002', null);
  // Real Beta lost: the house keeps the 1000 stake.
  assert.equal(rep.adminProfit, 1000);
  assert.equal(rep.adminLoss, 0);
  assert.equal(rep.losers[0].email, 'report-p2@example.com');
  assert.equal(rep.losers[0].net, -1000);
});

test('per-user per-match P/L + unified history (user detail)', async () => {
  const pl = adminReports.userMatchPL(db, liveStore, p1.id);
  const row = pl.matches.find((m) => m.eventId === 'cbz-770001');
  assert.ok(row, 'p1 match row missing');
  assert.equal(row.net, 1000);
  // Staked is now 1500: the Match Winner pair (1000) + the fancy pair
  // (500) — the fancy offer is house-matched, not resting, so it is
  // staked, not openStake.
  assert.equal(row.staked, 1500, 'MW pair stake + fancy pair stake');
  // The fancy pair stays OPEN (its row never settled), so its 500
  // stake is still open — the old 0 only held when the fancy offer
  // was a resting offer whose escrow was refunded at settlement.
  assert.equal(row.openStake, 500, 'open fancy pair stake');
  assert.equal(pl.totals.net, 1000);
  const hist = adminReports.unifiedHistoryForUser(db, liveStore, p1.id);
  assert.ok(hist.some((h) => h.kind === 'pair' && h.odds === 2.0 && h.realised === 1000));
  assert.ok(hist.some((h) => h.kind === 'offer' && h.market === 'Fancy' && h.odds === 157));
  assert.ok(hist.every((h) => h.createdAt), 'every history row needs time + date');
});

test('HTTP: GET /admin/matches + /admin/matches/:id + user detail carry the same data', async () => {
  const list = await call('GET', '/admin/matches', null, adminToken);
  assert.equal(list.status, 200);
  const mine = list.data.find((m) => m.eventId === 'cbz-770001');
  assert.ok(mine, 'match summary missing');
  assert.equal(mine.bettorCount, 2);
  assert.equal(mine.winnersCount, 1);
  assert.equal(mine.losersCount, 1);
  const one = await call('GET', '/admin/matches/cbz-770001', null, adminToken);
  assert.equal(one.status, 200);
  assert.equal(one.data.adminProfit, 0);
  assert.equal(one.data.winners[0].email, 'report-p1@example.com');
  const detail = await call('GET', `/admin/users/${p1.id}`, null, adminToken);
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.data.betHistory), 'user detail needs betHistory');
  assert.ok(detail.data.betHistory.some((h) => h.kind === 'pair'));
  assert.ok(detail.data.matchPL && detail.data.matchPL.matches.some((m) => m.eventId === 'cbz-770001'));
  const bets = await call('GET', '/admin/bets', null, adminToken);
  assert.equal(bets.status, 200);
  assert.ok(bets.data.some((b) => b.kind === 'pair' && b.eventId === 'cbz-770001'));
});

// ---- Slice 0 (CBVS, 1 Dec 2026) -----------------------------------------
// 0a: POST /demo/events/:eventId/result is master-only — it settles a
// real match and pays out exchange pairs. 0b: agent match reports show
// ONLY the agent's own downline P/L — no house adminProfit/adminLoss/
// adminNet, no house-bot rows, no bot stakes in totals, no
// bot-counterparty pair rows (owner decision 1 Dec ~06:47).
let agentToken; let agentId; let ap1;
const loginAs = async (email, password) => {
  const r = await call('POST', '/auth/login', { email, password });
  assert.equal(r.status, 200, `login failed for ${email}: ${JSON.stringify(r.data)}`);
  return r.data.accessToken;
};

test('Slice 0a: demo result route requires master admin', async () => {
  ingest(fakeRealPayload({ matchId: 770003, state: 'In Progress', status: 'Real Alpha innings in progress' }));
  const body = { homeScore: 150, awayScore: 120 };
  const noAuth = await call('POST', '/demo/events/cbz-770003/result', body, null);
  assert.equal(noAuth.status, 401, 'unauthenticated demo settle must be refused');
  const asPlayer = await call('POST', '/demo/events/cbz-770003/result', body, p1.token);
  assert.equal(asPlayer.status, 403, 'a player must not settle a match');
  // Agent (created here for the 0b test below).
  const agent = await call('POST', '/admin/agents',
    { email: 'report-agent@example.com', password: 'agent1234', commissionPct: 30, creditLimit: 100000, initialBalance: 20000 }, adminToken);
  assert.equal(agent.status, 201, JSON.stringify(agent.data));
  agentId = agent.data.user.id;
  agentToken = await loginAs('report-agent@example.com', 'agent1234');
  const asAgent = await call('POST', '/demo/events/cbz-770003/result', body, agentToken);
  assert.equal(asAgent.status, 403, 'an agent must not settle a match');
  const asAdmin = await call('POST', '/demo/events/cbz-770003/result', body, adminToken);
  assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.data));
  assert.equal(asAdmin.data.winner, 'Real Alpha');
  // Player under the agent (for the 0b test).
  const created = await call('POST', '/admin/users',
    { email: 'report-ap1@example.com', password: 'secret123', parentId: agentId, initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  ap1 = { id: created.data.user.id, email: 'report-ap1@example.com', token: await loginAs('report-ap1@example.com', 'secret123') };
});

test('Slice 0b: agent match report hides house figures + bot rows, keeps own downline P/L', async () => {
  // Fresh snapshot (the suite may have run past the 60 s freshness
  // window since setup) + a fresh live event for this test.
  await seedScraped();
  ingest(fakeRealPayload({ matchId: 770004, state: 'In Progress', status: 'Real Alpha innings in progress' }));
  // ap1 (agent's player) backs Real Alpha; p2 (outside the downline)
  // lays — a matched player-vs-player pair. ap1's back rests (direct
  // offer) so p2's lay fills it; a route post would be house-filled.
  const b1 = directOffer(ap1.id, { eventId: 'cbz-770004', selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 1000 });
  assert.equal(b1.offer.status, 'open');
  const b2 = await offer(p2.token, { eventId: 'cbz-770004', selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 1000 });
  assert.equal(b2.status, 201, JSON.stringify(b2.data));
  assert.equal(b2.data.matchedPairs, 1, 'the lay must fill the resting back');
  // Settle: Real Alpha wins → ap1 +1000, p2 −1000 on the player pair.
  ingest(fakeRealPayload({ matchId: 770004, state: 'Complete', status: 'Real Alpha won by 5 wickets' }));
  // House-bot pairs, inserted directly (bots never log in): bot-1
  // backs vs ap1 (bot wins the 500 liability), bot-2 lays vs p2
  // (bot wins the 700 stake). House net on this match: +1200.
  const now = new Date().toISOString();
  const insertPair = (id, backerId, layerId, odds, stake, liability, winner) => {
    db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id,
      backer_id, layer_id, odds, stake, liability, status, winner, created_at, settled_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'cbz-770004', 'Match Winner', 'Real Alpha', `off-${id}-b`, `off-${id}-l`,
        backerId, layerId, odds, stake, liability, 'settled', winner, now, now);
  };
  insertPair(`pair-${crypto.randomUUID().slice(0, 8)}`, 'user-bot-1', ap1.id, 2.0, 500, 500, 'backer');
  insertPair(`pair-${crypto.randomUUID().slice(0, 8)}`, p2.id, 'user-bot-2', 2.0, 700, 700, 'layer');

  // ---- Agent view (HTTP, the real path) ----
  const rep = await call('GET', '/admin/matches/cbz-770004', null, agentToken);
  assert.equal(rep.status, 200);
  assert.equal('adminProfit' in rep.data, false, 'agent must never see adminProfit');
  assert.equal('adminLoss' in rep.data, false, 'agent must never see adminLoss');
  assert.equal('adminNet' in rep.data, false, 'agent must never see adminNet');
  // Only the agent's own player is listed; no house-bot row.
  assert.equal(rep.data.bettorCount, 1);
  assert.ok(!rep.data.users.some((u) => u.isBot), 'no house-bot user row for agents');
  assert.equal(rep.data.users[0].email, 'report-ap1@example.com');
  // ap1's own P/L is intact: +1000 (player pair) − 500 (bot pair) = +500.
  assert.equal(rep.data.winners.length, 1);
  assert.equal(rep.data.winners[0].email, 'report-ap1@example.com');
  assert.equal(rep.data.winners[0].net, 500);
  assert.equal(rep.data.losers.length, 0, 'p2 is outside the downline');
  // Totals exclude bot stakes: ap1 staked 1000 (pair) + 500 (bot-pair
  // liability) = 1500; matched volume counts only pairs touching the
  // downline (1000 + 500), not the p2-vs-bot pair (700).
  assert.equal(rep.data.totalStaked, 1500);
  assert.equal(rep.data.totalMatched, 1500);
  // No pair row with a house-bot counterparty; the player pair stays.
  assert.ok(!rep.data.bets.some((b) => b.kind === 'pair'
    && (/bot-market-/.test(String(b.backerEmail || '')) || /bot-market-/.test(String(b.layerEmail || '')))),
  'no bot-counterparty pair row for agents');
  assert.ok(rep.data.bets.some((b) => b.kind === 'pair' && b.backerEmail === 'report-ap1@example.com'),
    'the player-vs-player pair must still show');
  assert.ok(rep.data.bets.some((b) => b.kind === 'offer' && b.userEmail === 'report-ap1@example.com'),
    'the player offer row must still show');

  const list = await call('GET', '/admin/matches', null, agentToken);
  assert.equal(list.status, 200);
  const mine = list.data.find((m) => m.eventId === 'cbz-770004');
  assert.ok(mine, 'agent must still see the match summary');
  assert.equal('adminProfit' in mine, false, 'summary must not leak adminProfit to agents');
  assert.equal('adminLoss' in mine, false);
  assert.equal('adminNet' in mine, false);
  assert.equal(mine.bettorCount, 1);
  // Matches with no downline activity stay hidden from the agent.
  assert.ok(!list.data.some((m) => m.eventId === 'cbz-770001'), 'p1/p2-only match must not list for the agent');

  // ---- Master view is unchanged (house figures + bot rows intact) ----
  const master = await call('GET', '/admin/matches/cbz-770004', null, adminToken);
  assert.equal(master.status, 200);
  assert.equal(master.data.adminProfit, 1200, 'bots net +500 +700 on this match');
  assert.equal(master.data.adminLoss, 0);
  assert.equal(master.data.adminNet, 1200);
  assert.ok(master.data.users.some((u) => u.email === 'report-ap1@example.com'), 'master sees the agent player');
  assert.ok(master.data.users.some((u) => u.email === 'report-p2@example.com'), 'master sees the out-of-downline player');
  assert.equal(master.data.totalMatched, 2200, 'all three pairs for the master');
  assert.equal(master.data.totalStaked, 4400, 'ap1 1500 + p2 1700 + bots 1200');
  assert.ok(master.data.bets.some((b) => b.kind === 'pair' && /bot-market-/.test(String(b.backerEmail || ''))),
    'master still sees bot-counterparty pairs');
});
