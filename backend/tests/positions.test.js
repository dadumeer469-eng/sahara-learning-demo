'use strict';
// Tests for GET /exchange/positions (rebuild B-8): per-event+market+
// selection P/L computed server-side from open bookmaker bets (locked
// odds) + matched exchange pairs (at PAIR odds — the resting offer's
// odds, not the taker's) + unmatched escrow reported separately.
// Settled history is separate. A user never sees another user's data.
// Everything is virtual play credits.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-positions-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');
const { createOffer } = require('../server/exchange');
// Direct (non-route) offers bypass instant fill — the bot path — so a
// test that needs an offer to REST in the book posts it directly here.
// Route posts are house-filled at once (owner 2 Dec 2026).
const userRow = (email) => db.prepare('SELECT * FROM users WHERE email = ?').get(email);
const directOffer = (email, body) => createOffer(db, liveStore, changeBalance, userRow(email), body, {});

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets });
// Fabricated Crex payload (same shape as tests/realdata.test.js).
const fakePayload = ({ matchId, state, status, format = 'T20', t1 = 'Real Alpha', t2 = 'Real Beta' }) => {
  const nBase = format === 'ODI' ? 1 : format === 'TEST' ? 2 : 0;
  const nCode = state === 'Preview' ? nBase : state === 'In Progress' ? nBase + 4 : nBase + 8;
  return {
    topMatches: {
      [String(matchId)]: {
        b: 'T1', c: 'T2', d: state === 'Complete' ? 2 : 1, e: '1', f: 0, fo: format,
        g: '', h: '', i: '', j: null, k: null, l: null, m: null,
        n: nCode, n1: 0, oi: '1', or: 0, q: 'S1',
        res: state === 'Complete' ? status : null,
        a: state === 'Complete' ? '' : '&21test',
        t: format, ti: Date.now(), v: 'V1',
      },
    },
    mapping: {
      t: [
        { f_key: 'T1', n: t1, sn: t1.slice(0, 3).toUpperCase() },
        { f_key: 'T2', n: t2, sn: t2.slice(0, 3).toUpperCase() },
      ],
      s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
      v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
      p: [], u: [],
    },
  };
};

let base;
let adminToken;
const tokens = {};
let eventSeq = 992000;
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
const seedScraped = async (home, away, aBack, aLay, bBack, bLay, fancy) => {
  const r = await call('POST', '/api/scraped-rates', {
    source: 'wbhbhks5x3.xyz',
    matchKey: `${home.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-vs-${away.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    home, away,
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: home, back: { price: aBack, amount: null }, lay: { price: aLay, amount: null }, suspended: false },
        { team: away, back: { price: bBack, amount: null }, lay: { price: bLay, amount: null }, suspended: false },
      ],
    },
    ...(fancy ? { fancy } : {}),
  }, null, 'sahara-demo-scraper-key');
  assert.equal(r.status, 200, `seed scraped: ${JSON.stringify(r.data)}`);
};
const openEvent = async (format, t1, t2, prices = [2.0, 2.0, 2.0, 2.0], fancy) => {
  eventSeq += 1;
  ingest(fakePayload({ matchId: eventSeq, state: 'Preview', status: 'Match starts soon', format, t1, t2 }));
  await seedScraped(t1, t2, ...prices, fancy);
  const events = (await call('GET', '/sports/events')).data;
  return events.find((e) => e.id === `cbz-${eventSeq}`);
};
const offer = (tok, body) => call('POST', '/exchange/offer', body, tok);
const positions = (tok, eventId) =>
  call('GET', `/exchange/positions${eventId ? `?eventId=${eventId}` : ''}`, null, tok);
const groupFor = (pos, eventId, market = 'Match Winner') =>
  pos.data.positions.find((p) => p.eventId === eventId && p.market === market);
const ifWins = (group, name) => group.selections.find((s) => s.name === name).ifWins;
// POST /bets is deleted (B-1): a bookmaker bet fixture is inserted
// directly (the row + the stake debit), which is what the old route did.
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
const userIdOf = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  for (const name of ['a', 'b', 'c']) {
    const created = await call('POST', '/admin/users',
      { email: `${name}@example.com`, password: 'secret123', initialBalance: 5000 }, adminToken);
    assert.equal(created.status, 201);
    const login = await call('POST', '/auth/login', { email: `${name}@example.com`, password: 'secret123' });
    assert.equal(login.status, 200);
    tokens[name] = login.data.accessToken;
  }
});
after(() => server.close());

test('unmatched back offer: all ifWins zero, escrow reported separately', async () => {
  const ev = await openEvent('T20', 'Real Alpha', 'Real Beta');
  // Direct offer so it rests unmatched (a route post would be
  // house-filled at once and have no unmatched escrow).
  const r = directOffer('a@example.com',
    { eventId: ev.id, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 500 });
  assert.equal(r.offer.status, 'open');
  const pos = await positions(tokens.a, ev.id);
  assert.equal(pos.status, 200);
  assert.equal(pos.data.userId, userIdOf('a@example.com'));
  assert.equal(pos.data.currency, 'DEMO');
  assert.equal(pos.data.virtual, true);
  assert.equal(pos.data.positions.length, 1);
  const g = groupFor(pos, ev.id);
  assert.equal(g.market, 'Match Winner');
  assert.equal(ifWins(g, 'Real Alpha'), 0);
  assert.equal(ifWins(g, 'Real Beta'), 0);
  assert.equal(g.unmatchedEscrow, 500);
  assert.equal(g.openOffers, 1);
  assert.equal(g.openPairs, 0);
  assert.equal(g.openBets, 0);
  assert.equal(pos.data.totalUnmatchedEscrow, 500);
});

test('matched back+lay at the same price mirrors P/L exactly', async () => {
  const ev = await openEvent('T20', 'Real Alpha', 'Real Beta');
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  const lay = await offer(tokens.b,
    { eventId: ev.id, selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 500 });
  assert.equal(lay.status, 201);
  assert.equal(lay.data.matchedPairs, 1);
  const posA = await positions(tokens.a, ev.id);
  const gA = groupFor(posA, ev.id);
  assert.equal(ifWins(gA, 'Real Alpha'), 500);
  assert.equal(ifWins(gA, 'Real Beta'), -500);
  assert.equal(gA.unmatchedEscrow, 0);
  assert.equal(gA.openPairs, 1);
  const posB = await positions(tokens.b, ev.id);
  const gB = groupFor(posB, ev.id);
  assert.equal(ifWins(gB, 'Real Alpha'), -500);
  assert.equal(ifWins(gB, 'Real Beta'), 500);
});

test('matched at improved odds uses the PAIR odds, not the taker odds', async () => {
  const ev = await openEvent('T20', 'Real Alpha', 'Real Beta', [1.8, 2.0, 2.0, 2.0]);
  // A backs at 1.8 (resting, direct — a route post would be
  // house-filled at once); B lays at 2.0 and is matched at 1.8:
  // pair odds 1.8, liability round(300 * 0.8) = 240 on a 300 stake.
  const back = directOffer('a@example.com',
    { eventId: ev.id, selection: 'Real Alpha', side: 'back', odds: 1.8, stake: 300 });
  assert.equal(back.offer.status, 'open');
  const lay = await offer(tokens.b,
    { eventId: ev.id, selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 300 });
  assert.equal(lay.status, 201);
  assert.equal(lay.data.matchedPairs, 1);
  const pair = db.prepare('SELECT * FROM exchange_pairs WHERE event_id = ?').get(ev.id);
  assert.equal(pair.odds, 1.8);
  assert.equal(pair.liability, 240);
  const posA = await positions(tokens.a, ev.id);
  const gA = groupFor(posA, ev.id);
  assert.equal(ifWins(gA, 'Real Alpha'), 240); // NOT 300
  assert.equal(ifWins(gA, 'Real Beta'), -300);
  const posB = await positions(tokens.b, ev.id);
  const gB = groupFor(posB, ev.id);
  assert.equal(ifWins(gB, 'Real Alpha'), -240);
  assert.equal(ifWins(gB, 'Real Beta'), 300);
});

test('Draw pair on a Test match: all three selections priced', async () => {
  const ev = await openEvent('TEST', 'Test Alpha', 'Test Beta', [3.0, 3.0, 3.0, 3.0]);
  assert.deepEqual(ev.markets[0].selections.map((s) => s.name), ['Test Alpha', 'Draw', 'Test Beta']);
  // NOTE: a Draw offer cannot be placed over HTTP yet — the scraped
  // snapshot carries no Draw price, so fail-closed validation 409s it.
  // The pair is seeded directly to prove the 3-way P/L maths.
  const now = new Date().toISOString();
  const backId = `off-${crypto.randomUUID().slice(0, 8)}`;
  const layId = `off-${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(backId, userIdOf('a@example.com'), ev.id, 'Match Winner', 'Draw', 'back', 3.0, 100, 100, 0, 100, 'matched', now);
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
              escrow_locked, escrow_held, matched_stake, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(layId, userIdOf('b@example.com'), ev.id, 'Match Winner', 'Draw', 'lay', 3.0, 100, 200, 0, 100, 'matched', now);
  db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id,
              backer_id, layer_id, odds, stake, liability, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`pair-${crypto.randomUUID().slice(0, 8)}`, ev.id, 'Match Winner', 'Draw', backId, layId,
      userIdOf('a@example.com'), userIdOf('b@example.com'), 3.0, 100, 200, 'open', now);
  const posA = await positions(tokens.a, ev.id);
  const gA = groupFor(posA, ev.id);
  assert.equal(ifWins(gA, 'Draw'), 200);
  assert.equal(ifWins(gA, 'Test Alpha'), -100);
  assert.equal(ifWins(gA, 'Test Beta'), -100);
  const posB = await positions(tokens.b, ev.id);
  const gB = groupFor(posB, ev.id);
  assert.equal(ifWins(gB, 'Draw'), -200);
  assert.equal(ifWins(gB, 'Test Alpha'), 100);
  assert.equal(ifWins(gB, 'Test Beta'), 100);
});

test('open bookmaker bet prices every selection from locked odds', async () => {
  const ev = await openEvent('T20', 'Real Alpha', 'Real Beta');
  insertBet(userIdOf('c@example.com'), ev.id, 'Match Winner', 'Real Alpha', 1.9, 200);
  const pos = await positions(tokens.c, ev.id);
  const g = groupFor(pos, ev.id);
  assert.equal(ifWins(g, 'Real Alpha'), 180); // 200 * 1.9 - 200
  assert.equal(ifWins(g, 'Real Beta'), -200);
  assert.equal(g.openBets, 1);
  assert.equal(g.openPairs, 0);
});

test('fancy pair: Yes/No priced 1:1 at the line', async () => {
  const ev = await openEvent('T20', 'Real Alpha', 'Real Beta', [2.0, 2.0, 2.0, 2.0], [
    { name: '20 Over RAL', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
  ]);
  const yes = await offer(tokens.a,
    { eventId: ev.id, market: 'Fancy', selection: '20 Over RAL', side: 'yes', odds: 157, stake: 100 });
  assert.equal(yes.status, 201);
  const no = await offer(tokens.b,
    { eventId: ev.id, market: 'Fancy', selection: '20 Over RAL', side: 'no', odds: 156, stake: 100 });
  assert.equal(no.status, 201);
  assert.equal(no.data.matchedPairs, 1);
  const posA = await positions(tokens.a, ev.id);
  const gA = posA.data.positions.find((p) => p.market === 'Fancy');
  assert.ok(gA, 'fancy group present');
  assert.equal(gA.selection, '20 Over RAL');
  assert.equal(ifWins(gA, 'Yes'), 100);
  assert.equal(ifWins(gA, 'No'), -100);
  assert.equal(gA.openPairs, 1);
  const posB = await positions(tokens.b, ev.id);
  const gB = posB.data.positions.find((p) => p.market === 'Fancy');
  assert.equal(ifWins(gB, 'Yes'), -100);
  assert.equal(ifWins(gB, 'No'), 100);
});

test('auth required, and a user never sees another user positions', async () => {
  const ev = await openEvent('T20', 'Real Alpha', 'Real Beta');
  const onlyB = await offer(tokens.b,
    { eventId: ev.id, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 100 });
  assert.equal(onlyB.status, 201);
  assert.equal((await call('GET', '/exchange/positions')).status, 401);
  const posA = await positions(tokens.a, ev.id);
  assert.equal(posA.status, 200);
  assert.equal(posA.data.positions.length, 0, 'A has nothing on this event');
  const posB = await positions(tokens.b, ev.id);
  assert.equal(posB.data.positions.length, 1);
});

test('settled history: a finished match moves the pair out of open positions', async () => {
  const ev = await openEvent('T20', 'Real Alpha', 'Real Beta');
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  const lay = await offer(tokens.b,
    { eventId: ev.id, selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 500 });
  assert.equal(lay.status, 201);
  ingest(fakePayload({ matchId: eventSeq, state: 'Complete', status: 'Real Alpha won by 30 runs' }));
  const posA = await positions(tokens.a, ev.id);
  assert.equal(posA.data.positions.length, 0, 'no open position after settlement');
  const settledA = posA.data.settled.find((s) => s.kind === 'pair' && s.eventId === ev.id);
  assert.ok(settledA, 'settled pair in history');
  assert.equal(settledA.realised, 500); // backer won: +liability
  assert.equal(settledA.status, 'settled');
  const posB = await positions(tokens.b, ev.id);
  const settledB = posB.data.settled.find((s) => s.kind === 'pair' && s.eventId === ev.id);
  assert.equal(settledB.realised, -500); // layer lost: -stake
  // ?eventId= filter: another event's positions stay out.
  const other = await openEvent('T20', 'Real Alpha', 'Real Beta');
  await offer(tokens.a,
    { eventId: other.id, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 100 });
  const filtered = await positions(tokens.a, other.id);
  assert.equal(filtered.data.positions.length, 1);
  assert.equal(filtered.data.positions[0].eventId, other.id);
});
