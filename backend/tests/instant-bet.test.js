'use strict';
// INSTANT BET PLACEMENT tests (owner 2 Dec 2026, 07:22) + P/L tests
// (owner 2 Dec 2026, 07:26) — real server over HTTP, real DB rows,
// no stubs except the scraper (HTTP posts) and Crex (ingestPayload).
//
// Instant placement: a route-placed offer that the book cannot fill
// is filled at once by the HOUSE account (house@sahara.local), so the
// user's offer ends fully 'matched' and never rests in My Offers
// waiting. The house posts the opposite side at THAT side's scraped
// price (lay 3.85 against a back 3.75, No 156 against a Yes 157) —
// CBVS exact verification would refuse the user's own odds on the
// opposite side — and the pair still settles at the USER's (resting)
// odds, so the user gets exactly the price they asked.
//
// P/L maths comes ONLY from the existing server logic
// (positionsForUser + settleExchange / settleFancyRow in
// server/exchange.js) — no formula is invented here: positions are
// read from GET /exchange/positions and realised P/L from the settled
// history the same endpoint returns after settlement.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-instant-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { ingestPayload } = require('../server/realdata');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { createOffer, settleFancyRow } = require('../server/exchange');

let base;
let adminToken;
let token;       // main bettor (instant tests)
let counterToken; // counterparty whose offer rests in the book (partial test)
const EV = 'cbz-990401';
const MATCH_KEY = 'abu-dhabi-knight-riders-vs-mi-emirates';
const INSTANCE = 'test-instance-1';
const HOME = 'Abu Dhabi Knight Riders';
const AWAY = 'MI Emirates';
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
const offer = (body, tok = token) => call('POST', '/exchange/offer', body, tok);
const balanceOf = (email) => db.prepare('SELECT balance FROM users WHERE email = ?').get(email).balance;
const pairsFor = (eventId) => db.prepare('SELECT * FROM exchange_pairs WHERE event_id = ?').all(eventId);
const positions = (tok, eventId) => call('GET', `/exchange/positions?eventId=${eventId}`, null, tok);
const groupFor = (pos, eventId, market = 'Match Winner') =>
  pos.data.positions.find((p) => p.eventId === eventId && p.market === market);
const ifWins = (group, name) => group.selections.find((s) => s.name === name).ifWins;
const settle = (eventId, winner) => call('POST', `/admin/events/${eventId}/settle`, { winner }, adminToken);

const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: MATCH_KEY,
  home: HOME,
  away: AWAY,
  matchOdds: {
    matched: 'PTE45,454,309.56',
    matchedValue: 45454309.56,
    selections: [
      { team: HOME, back: { price: 3.75, amount: '18,633' }, lay: { price: 3.85, amount: '650' }, suspended: false },
      { team: AWAY, back: { price: 1.35, amount: '3.15M' }, lay: { price: 1.36, amount: '50,955' }, suspended: false },
    ],
  },
  fancy: [
    { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    { name: '17 Over ADKR', no: { price: 118, amount: '100' }, yes: { price: 119, amount: '100' }, result: null },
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

const fakeRealPayload = ({ matchId, state, status, t1 = HOME, t2 = AWAY }) => ({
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
      { f_key: 'T1', n: t1, sn: t1.slice(0, 3).toUpperCase() },
      { f_key: 'T2', n: t2, sn: t2.slice(0, 3).toUpperCase() },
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
    .run(`txn-${require('node:crypto').randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const makeUser = async (email) => {
  const created = await call('POST', '/admin/users',
    { email, password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201, `create ${email}: ${JSON.stringify(created.data)}`);
  const login = await call('POST', '/auth/login', { email, password: 'secret123' });
  assert.equal(login.status, 200);
  return login.data.accessToken;
};

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload: fakeRealPayload({ matchId: 990401, state: 'Preview', status: 'Match starts soon' }), settleLineBets });
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  token = await makeUser('bettor-instant@example.com');
  counterToken = await makeUser('counter-instant@example.com');
  await postSnapshot(sampleSnapshot());
});
after(() => server.close());

// --- house seed ------------------------------------------------------------
test('instant: house account is seeded with the 10,000,000 float and is a bot', () => {
  const house = db.prepare('SELECT * FROM users WHERE email = ?').get('house@sahara.local');
  assert.ok(house, 'house@sahara.local seeded');
  assert.equal(house.id, 'user-house');
  assert.equal(house.is_bot, 1, 'house excluded from rankings/user lists like the bots');
  assert.equal(house.balance, 10000000);
  const txn = db.prepare("SELECT * FROM transactions WHERE id = 'txn-seed-house'").get();
  assert.ok(txn, 'house float has a transactions bonus row');
  assert.equal(txn.amount, 10000000);
});

// --- suspended market -> 409, no pair, no house escrow moved --------------
test('instant: suspended snapshot -> 409 MARKET_LOCKED, no pair, house untouched', async () => {
  await postSnapshot(sampleSnapshot({ suspended: true }));
  const before = balanceOf('bettor-instant@example.com');
  const houseBefore = balanceOf('house@sahara.local');
  const r = await offer({ eventId: EV, selection: HOME, side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'MARKET_LOCKED');
  assert.equal(pairsFor(EV).length, 0, 'no pair created on a locked market');
  assert.equal(balanceOf('bettor-instant@example.com'), before, 'no escrow taken');
  assert.equal(balanceOf('house@sahara.local'), houseBefore, 'no house escrow moved');
  await postSnapshot(sampleSnapshot()); // fresh snapshot re-opens the market
});

// --- ball-running snapshot -> 409, no pair, no house fill -----------------
test('instant: ball-running snapshot -> 409, no pair, no house fill', async () => {
  await postSnapshot(sampleSnapshot({ ballRunning: true }));
  const before = balanceOf('bettor-instant@example.com');
  const houseBefore = balanceOf('house@sahara.local');
  const r = await offer({ eventId: EV, selection: HOME, side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.ok(r.data.code === 'MARKET_LOCKED' || r.data.code === 'RATE_UNAVAILABLE',
    `ball-running refusal code: ${r.data.code}`);
  assert.equal(pairsFor(EV).length, 0, 'no pair created while ball-running');
  assert.equal(balanceOf('bettor-instant@example.com'), before, 'no escrow taken');
  assert.equal(balanceOf('house@sahara.local'), houseBefore, 'no house escrow moved');
  await postSnapshot(sampleSnapshot()); // fresh snapshot re-opens the market
});

// --- open + exact rate -> 201, fully matched by the house ------------------
test('instant: open + exact rate -> 201, offer matched, house is counterparty, My Offers shows matched', async () => {
  const houseBefore = balanceOf('house@sahara.local');
  const r = await offer({ eventId: EV, selection: HOME, side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true, 'house filled the remainder');
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.offer.matchedStake, 100);
  assert.equal(r.data.offer.sizeMatched, 100);
  assert.equal(r.data.offer.sizeRemaining, 0);
  assert.equal(r.data.matchedPairs, 1);
  assert.equal(r.data.pairs.length, 1);
  const pair = r.data.pairs[0];
  assert.equal(pair.backer_id, db.prepare('SELECT id FROM users WHERE email = ?').get('bettor-instant@example.com').id);
  assert.equal(pair.layer_id, 'user-house', 'house is the counterparty');
  assert.equal(pair.odds, 3.75, 'pair settles at the user\'s (resting) odds, not the house lay price 3.85');
  assert.equal(pair.stake, 100);
  assert.equal(pair.liability, 275, 'round(100 * (3.75 - 1))');
  assert.equal(balanceOf('bettor-instant@example.com'), 4900, 'user escrow taken exactly once');
  // House laid at the scraped lay price 3.85 (escrow 285) and got the
  // 10-credit price-improvement refund (pair liability 275).
  assert.equal(balanceOf('house@sahara.local'), houseBefore - 275);
  const mine = await call('GET', '/exchange/my-offers', null, token);
  const mineOffer = mine.data.find((o) => o.id === r.data.offer.id);
  assert.ok(mineOffer, 'offer listed in My Offers');
  assert.equal(mineOffer.status, 'matched', 'NOT open/partially_matched');
  assert.equal(mineOffer.unmatchedStake, 0);
});

// --- rate mismatch -> 409, no pair ------------------------------------------
test('instant: rate 1 tick off the live rate -> 409 RATE_MISMATCH, no pair', async () => {
  const before = balanceOf('bettor-instant@example.com');
  const houseBefore = balanceOf('house@sahara.local');
  const pairsBefore = pairsFor(EV).length;
  const r = await offer({ eventId: EV, selection: HOME, side: 'back', odds: 3.76, stake: 100 });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'RATE_MISMATCH');
  assert.equal(pairsFor(EV).length, pairsBefore, 'no pair created on a moved price');
  assert.equal(balanceOf('bettor-instant@example.com'), before, 'no escrow taken');
  assert.equal(balanceOf('house@sahara.local'), houseBefore, 'no house escrow moved');
});

// --- stale snapshot -> 409, no pair -----------------------------------------
test('instant: stale snapshot (>60s) -> 409 RATE_UNAVAILABLE, no pair', async () => {
  await postSnapshot(sampleSnapshot());
  assert.ok(liveStore._setReceivedAt(MATCH_KEY, new Date(Date.now() - 61 * 1000).toISOString()),
    'snapshot backdated 61s');
  const before = balanceOf('bettor-instant@example.com');
  const houseBefore = balanceOf('house@sahara.local');
  const pairsBefore = pairsFor(EV).length;
  const r = await offer({ eventId: EV, selection: HOME, side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  assert.equal(pairsFor(EV).length, pairsBefore, 'no pair created on a stale snapshot');
  assert.equal(balanceOf('bettor-instant@example.com'), before, 'no escrow taken');
  assert.equal(balanceOf('house@sahara.local'), houseBefore, 'no house escrow moved');
  await postSnapshot(sampleSnapshot()); // fresh snapshot restores the market
});

// --- partial book match + house fills the remainder -------------------------
test('instant: partial book match + house fills remainder (2 pairs, fully matched)', async () => {
  // Seed a RESTING lay directly (instantFill OFF — a route post would
  // itself be house-filled and never rest). Counterparty lays 40 of
  // the backer's stake at the scraped lay price 3.85.
  const counterUser = db.prepare('SELECT * FROM users WHERE email = ?').get('counter-instant@example.com');
  const seeded = createOffer(db, liveStore, changeBalance, counterUser, {
    eventId: EV, selection: HOME, side: 'lay', odds: 3.85, stake: 40,
  }, {});
  assert.equal(seeded.offer.status, 'open', 'seeded lay rests in the book');
  assert.equal(seeded.offer.matchedStake, 0);
  const houseBefore = balanceOf('house@sahara.local');
  const userBefore = balanceOf('bettor-instant@example.com');
  const r = await offer({ eventId: EV, selection: HOME, side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true, 'house filled the remainder');
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.offer.matchedStake, 100);
  assert.equal(r.data.matchedPairs, 2, '1 book pair + 1 house pair');
  const counterparties = r.data.pairs.map((p) => p.layer_id).sort();
  assert.ok(counterparties.includes(counterUser.id), 'one pair is with the resting counterparty');
  assert.ok(counterparties.includes('user-house'), 'one pair is with the house');
  const bookPair = r.data.pairs.find((p) => p.layer_id === counterUser.id);
  assert.equal(bookPair.odds, 3.85, 'book pair at the resting lay odds');
  assert.equal(bookPair.stake, 40);
  const housePair = r.data.pairs.find((p) => p.layer_id === 'user-house');
  assert.equal(housePair.odds, 3.75, 'house pair at the user\'s resting odds');
  assert.equal(housePair.stake, 60);
  assert.equal(balanceOf('bettor-instant@example.com'), userBefore - 100);
  // House laid 60 @ 3.85 (escrow 171) vs pair liability 165 -> 6 refunded.
  assert.equal(balanceOf('house@sahara.local'), houseBefore - 165);
});

// --- fancy instant match -----------------------------------------------------
test('instant: fancy yes at the scraped line -> 201, matched 1:1, house is counterparty', async () => {
  const houseBefore = balanceOf('house@sahara.local');
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'yes', odds: 157, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true);
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.offer.matchedStake, 100);
  assert.equal(r.data.matchedPairs, 1);
  const pair = r.data.pairs[0];
  assert.equal(pair.backer_id, db.prepare('SELECT id FROM users WHERE email = ?').get('bettor-instant@example.com').id);
  assert.equal(pair.layer_id, 'user-house', 'house (no side) is the counterparty');
  assert.equal(pair.odds, 157, 'pair at the user\'s resting line');
  assert.equal(pair.stake, 100);
  assert.equal(pair.liability, 100, 'fancy is 1:1 — liability == stake, not stake*(line-1)');
  assert.equal(balanceOf('house@sahara.local'), houseBefore - 100, 'house locked exactly the 1:1 stake');
});

// --- lay instant match ---------------------------------------------------------
test('instant: lay at the scraped lay price -> 201, matched, house backs, pair at user odds', async () => {
  const houseBefore = balanceOf('house@sahara.local');
  const r = await offer({ eventId: EV, selection: AWAY, side: 'lay', odds: 1.36, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true);
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.offer.matchedStake, 100);
  assert.equal(r.data.offer.escrowLocked, 36, 'lay escrow is the liability round(100 * 0.36)');
  assert.equal(r.data.matchedPairs, 1);
  const pair = r.data.pairs[0];
  assert.equal(pair.layer_id, db.prepare('SELECT id FROM users WHERE email = ?').get('bettor-instant@example.com').id);
  assert.equal(pair.backer_id, 'user-house', 'house (back side) is the counterparty');
  assert.equal(pair.odds, 1.36, 'pair settles at the user\'s lay odds');
  assert.equal(pair.stake, 100);
  assert.equal(pair.liability, 36);
  assert.equal(balanceOf('house@sahara.local'), houseBefore - 100, 'house backed with exactly the stake');
});

// ===========================================================================
// P/L — each case gets its own event + fresh user so positions and
// settled history are never polluted by another case. Prices are the
// same shape everywhere: home back 3.75 / lay 3.85, away back 1.35 /
// lay 1.36, fancy No 156 / Yes 157.
// ===========================================================================
let plSeq = 990500;
const openPLFixture = async (home, away) => {
  plSeq += 1;
  const eventId = `cbz-${plSeq}`;
  ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload: fakeRealPayload({ matchId: plSeq, state: 'Preview', status: 'Match starts soon', t1: home, t2: away }), settleLineBets });
  const matchKey = `${home.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-vs-${away.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const snap = {
    source: 'wbhbhks5x3.xyz', matchKey, home, away,
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: home, back: { price: 3.75, amount: null }, lay: { price: 3.85, amount: null }, suspended: false },
        { team: away, back: { price: 1.35, amount: null }, lay: { price: 1.36, amount: null }, suspended: false },
      ],
    },
    fancy: [
      { name: '20 Over PLF', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    ],
    seq: ++seq, instanceId: INSTANCE, version: '1.2.14',
  };
  const r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200, `PL snapshot: ${JSON.stringify(r.data)}`);
  return { eventId, home, away };
};

test('P/L: back win — ifWins +liability / -stake, settle pays the pot, realised +liability', async () => {
  const { eventId, home, away } = await openPLFixture('PL Win A', 'PL Win B');
  const tok = await makeUser('pl-back-win@example.com');
  const r = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true);
  const pos = await positions(tok, eventId);
  const g = groupFor(pos, eventId);
  assert.ok(g, 'Match Winner position group present');
  assert.equal(g.openPairs, 1);
  assert.equal(g.unmatchedEscrow, 0);
  assert.equal(ifWins(g, home), 275, 'back wins round(100 * (3.75 - 1))');
  assert.equal(ifWins(g, away), -100, 'back loses the stake if the other side wins');
  const s = await settle(eventId, home);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(balanceOf('pl-back-win@example.com'), 5275, '5000 - 100 escrow + 375 pot');
  const after = await positions(tok, eventId);
  assert.equal(after.data.positions.length, 0, 'no open position after settlement');
  const settled = after.data.settled.find((x) => x.kind === 'pair' && x.eventId === eventId);
  assert.ok(settled, 'settled history has the pair');
  assert.equal(settled.realised, 275, 'realised P/L == +liability');
});

test('P/L: back loss — settle with the other selection winning, realised -stake', async () => {
  const { eventId, home, away } = await openPLFixture('PL Lose A', 'PL Lose B');
  const tok = await makeUser('pl-back-loss@example.com');
  const r = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const s = await settle(eventId, away);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(balanceOf('pl-back-loss@example.com'), 4900, 'escrow lost, nothing back');
  const after = await positions(tok, eventId);
  const settled = after.data.settled.find((x) => x.kind === 'pair' && x.eventId === eventId);
  assert.ok(settled, 'settled history has the pair');
  assert.equal(settled.realised, -100, 'realised P/L == -stake');
});

test('P/L: lay win — ifWins -liability / +stake, other side winning pays +stake', async () => {
  const { eventId, home, away } = await openPLFixture('PL LayWin A', 'PL LayWin B');
  const tok = await makeUser('pl-lay-win@example.com');
  const r = await offer({ eventId, selection: away, side: 'lay', odds: 1.36, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.offer.escrowLocked, 36);
  const pos = await positions(tok, eventId);
  const g = groupFor(pos, eventId);
  assert.equal(ifWins(g, away), -36, 'layer loses round(100 * (1.36 - 1)) if the selection wins');
  assert.equal(ifWins(g, home), 100, 'layer gains the backer stake if the other side wins');
  const s = await settle(eventId, home);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(balanceOf('pl-lay-win@example.com'), 5100, '5000 - 36 liability + 136 pot');
  const after = await positions(tok, eventId);
  const settled = after.data.settled.find((x) => x.kind === 'pair' && x.eventId === eventId);
  assert.ok(settled, 'settled history has the pair');
  assert.equal(settled.realised, 100, 'realised P/L == +stake');
});

test('P/L: lay loss — selection winning costs the layer the liability', async () => {
  const { eventId, home, away } = await openPLFixture('PL LayLose A', 'PL LayLose B');
  const tok = await makeUser('pl-lay-loss@example.com');
  const r = await offer({ eventId, selection: away, side: 'lay', odds: 1.36, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const s = await settle(eventId, away);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(balanceOf('pl-lay-loss@example.com'), 4964, 'liability lost, nothing back');
  const after = await positions(tok, eventId);
  const settled = after.data.settled.find((x) => x.kind === 'pair' && x.eventId === eventId);
  assert.ok(settled, 'settled history has the pair');
  assert.equal(settled.realised, -36, 'realised P/L == -liability round(100 * 0.36)');
});

test('P/L: fancy 1:1 — Yes/No ifWins are +stake/-stake, settleFancyRow pays the 2*stake pot', async () => {
  const { eventId, home, away } = await openPLFixture('PL Fancy A', 'PL Fancy B');
  const tokYes = await makeUser('pl-fancy-yes@example.com');
  const tokNo = await makeUser('pl-fancy-no@example.com');
  const yes = await offer({ eventId, market: 'Fancy', selection: '20 Over PLF', side: 'yes', odds: 157, stake: 100 }, tokYes);
  assert.equal(yes.status, 201, JSON.stringify(yes.data));
  const no = await offer({ eventId, market: 'Fancy', selection: '20 Over PLF', side: 'no', odds: 156, stake: 100 }, tokNo);
  assert.equal(no.status, 201, JSON.stringify(no.data));
  // Both were house-filled (no resting counterparty when each placed),
  // so each has its own 1:1 pair against the house.
  const posYes = await positions(tokYes, eventId);
  const gYes = posYes.data.positions.find((p) => p.market === 'Fancy');
  assert.ok(gYes, 'fancy group present for the yes backer');
  assert.equal(ifWins(gYes, 'Yes'), 100, 'fancy Yes wins the stake — 1:1, NOT stake*(157-1)');
  assert.equal(ifWins(gYes, 'No'), -100);
  const posNo = await positions(tokNo, eventId);
  const gNo = posNo.data.positions.find((p) => p.market === 'Fancy');
  assert.equal(ifWins(gNo, 'Yes'), -100);
  assert.equal(ifWins(gNo, 'No'), 100, 'fancy No wins the stake — 1:1');
  const ev = liveStore.getEvent(eventId);
  const settledCount = settleFancyRow(db, changeBalance, ev, '20 Over PLF', { type: 'yes' });
  assert.equal(settledCount, 2, 'both open fancy pairs on the row settle');
  assert.equal(balanceOf('pl-fancy-yes@example.com'), 5100, 'yes backer: 5000 - 100 + 200 pot');
  assert.equal(balanceOf('pl-fancy-no@example.com'), 4900, 'no layer: stake lost');
  const after = await positions(tokYes, eventId);
  const settled = after.data.settled.find((x) => x.kind === 'pair' && x.eventId === eventId);
  assert.ok(settled, 'settled history has the fancy pair');
  assert.equal(settled.realised, 100, 'fancy realised P/L == +stake (1:1)');
  const afterNo = await positions(tokNo, eventId);
  const settledNo = afterNo.data.settled.find((x) => x.kind === 'pair' && x.eventId === eventId);
  assert.equal(settledNo.realised, -100, 'fancy loser realised P/L == -stake (1:1)');
});

// ===========================================================================
// REGRESSION (integration verifier, 2 Dec 2026): a liquidity bot resting
// at the SAME price as the user must NOT steal the house fill. The house
// taker matches price-then-oldest, so a bot offer older than the user's
// at the same price was filled first and the user's bet FAILED (500)
// instead of placing. The house leg must match ONLY the user's offer.
// Each case gets its own event (openPLFixture) so the resting bot
// offer cannot pollute any other case.
// ===========================================================================
const restBotOffer = (email, body) => {
  const bot = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const seeded = createOffer(db, liveStore, changeBalance, bot, body, {});
  assert.equal(seeded.offer.status, 'open', 'bot offer rests in the book');
  return seeded.offer;
};
const pairsWithOffer = (offerId) => db.prepare(
  'SELECT COUNT(*) c FROM exchange_pairs WHERE backer_offer_id = ? OR layer_offer_id = ?',
).get(offerId, offerId).c;

test('instant regression: bot back resting at the same price does NOT steal the house fill', async () => {
  const { eventId, home } = await openPLFixture('BotGap Back A', 'BotGap Back B');
  const botOffer = restBotOffer('bot-market-1@sahara.local',
    { eventId, selection: home, side: 'back', odds: 3.75, stake: 100 });
  const tok = await makeUser('pl-botgap-back@example.com');
  const r = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true, 'house filled the user, not the bot');
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.matchedPairs, 1);
  assert.equal(r.data.pairs[0].layer_id, 'user-house', 'house is the counterparty');
  assert.equal(pairsWithOffer(botOffer.id), 0, 'no pair ever formed with the resting bot offer');
  const botAfter = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(botOffer.id);
  assert.equal(botAfter.status, 'open', 'bot offer still rests, untouched');
  assert.equal(botAfter.matched_stake, 0);
});

test('instant regression: bot lay resting at the same price does NOT steal the house fill', async () => {
  const { eventId, home } = await openPLFixture('BotGap Lay A', 'BotGap Lay B');
  const botOffer = restBotOffer('bot-market-2@sahara.local',
    { eventId, selection: home, side: 'lay', odds: 3.85, stake: 100 });
  const tok = await makeUser('pl-botgap-lay@example.com');
  const r = await offer({ eventId, selection: home, side: 'lay', odds: 3.85, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true, 'house filled the user, not the bot');
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.matchedPairs, 1);
  assert.equal(r.data.pairs[0].backer_id, 'user-house', 'house backs the lay');
  assert.equal(pairsWithOffer(botOffer.id), 0, 'no pair ever formed with the resting bot offer');
  const botAfter = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(botOffer.id);
  assert.equal(botAfter.status, 'open', 'bot offer still rests, untouched');
  assert.equal(botAfter.matched_stake, 0);
});

test('instant regression: bot fancy yes resting at the same line does NOT steal the house fill', async () => {
  const { eventId } = await openPLFixture('BotGap Fancy A', 'BotGap Fancy B');
  const botOffer = restBotOffer('bot-market-1@sahara.local',
    { eventId, market: 'Fancy', selection: '20 Over PLF', side: 'yes', odds: 157, stake: 100 });
  const tok = await makeUser('pl-botgap-fancy@example.com');
  const r = await offer({ eventId, market: 'Fancy', selection: '20 Over PLF', side: 'yes', odds: 157, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true, 'house filled the user, not the bot');
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.matchedPairs, 1);
  assert.equal(r.data.pairs[0].layer_id, 'user-house', 'house (no side) is the counterparty');
  assert.equal(pairsWithOffer(botOffer.id), 0, 'no pair ever formed with the resting bot offer');
  const botAfter = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(botOffer.id);
  assert.equal(botAfter.status, 'open', 'bot offer still rests, untouched');
  assert.equal(botAfter.matched_stake, 0);
});

test('instant regression: another USER resting at the same price does NOT steal the house fill', async () => {
  const { eventId, home } = await openPLFixture('BotGap User A', 'BotGap User B');
  await makeUser('pl-botgap-other@example.com');
  const otherUser = db.prepare('SELECT * FROM users WHERE email = ?').get('pl-botgap-other@example.com');
  const seeded = createOffer(db, liveStore, changeBalance, otherUser, {
    eventId, selection: home, side: 'back', odds: 3.75, stake: 100,
  }, {});
  assert.equal(seeded.offer.status, 'open', 'other user back rests in the book');
  const tok = await makeUser('pl-botgap-user@example.com');
  const r = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.instantMatched, true, 'house filled the user, not the other resting user');
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.matchedPairs, 1);
  assert.equal(r.data.pairs[0].layer_id, 'user-house', 'house is the counterparty');
  assert.equal(pairsWithOffer(seeded.offer.id), 0, 'no pair ever formed with the other resting user offer');
  const otherAfter = db.prepare('SELECT * FROM exchange_offers WHERE id = ?').get(seeded.offer.id);
  assert.equal(otherAfter.status, 'open', 'other user offer still rests, untouched');
  assert.equal(otherAfter.matched_stake, 0);
  // No house offer is left resting on the event (a failed/partial
  // house fill must be cancelled + refunded, never leaked as liquidity).
  const houseResting = db.prepare(
    "SELECT COUNT(*) c FROM exchange_offers WHERE user_id = 'user-house' AND event_id = ? AND status IN ('open', 'partially_matched')",
  ).get(eventId).c;
  assert.equal(houseResting, 0, 'no house offer rests on the event after the fill');
});
