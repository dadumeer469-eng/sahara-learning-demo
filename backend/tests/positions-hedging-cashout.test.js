'use strict';
// Multi-position tracking + hedging engine + cash out (exchange-A).
// Real server over HTTP, real DB rows, no mocks of the bet path
// (same harness shape as tests/instant-bet.test.js and
// tests/positions.test.js — scraper via HTTP posts, Crex via
// ingestPayload). Everything is virtual play credits; cash-out and
// hedging use ONLY the user's already admin-issued balance — no
// deposit/top-up path exists or is tested here.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-positions-hedging-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { ingestPayload } = require('../server/realdata');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { createOffer } = require('../server/exchange');
const hedging = require('../server/hedging');

let base;
let adminToken;
const INSTANCE = 'test-instance-hedge';
let seq = 0;
let plSeq = 990800;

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
const balanceOf = (email) => db.prepare('SELECT balance FROM users WHERE email = ?').get(email).balance;
const userIdOf = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
const pairsFor = (eventId) => db.prepare('SELECT * FROM exchange_pairs WHERE event_id = ?').all(eventId);
const offer = (body, tok) => call('POST', '/exchange/offer', body, tok);
const positions = (tok, eventId) => call('GET', `/exchange/positions?eventId=${eventId}`, null, tok);
const groupFor = (pos, eventId, market = 'Match Winner') =>
  pos.data.positions.find((p) => p.eventId === eventId && p.market === market);
const ifWins = (group, name) => group.selections.find((s) => s.name === name).ifWins;
const quote = (body, tok) => call('POST', '/exchange/cashout/quote', body, tok);
const cashout = (body, tok, key) =>
  call('POST', '/exchange/cashout', body, tok, key ? { 'Idempotency-Key': key } : {});
const settle = (eventId, winner) => call('POST', `/admin/events/${eventId}/settle`, { winner }, adminToken);
const makeUser = async (email) => {
  const created = await call('POST', '/admin/users',
    { email, password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201, `create ${email}: ${JSON.stringify(created.data)}`);
  const login = await call('POST', '/auth/login', { email, password: 'secret123' });
  assert.equal(login.status, 200);
  return login.data.accessToken;
};

const fakeRealPayload = ({ matchId, state, status, t1, t2 }) => ({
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
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
// Prices: home back/lay, away back/lay, fancy No/Yes. `null` prices are
// allowed (a side showing "—" on the reference site).
const snapshotFor = (home, away, prices = {}) => {
  const {
    homeBack = 3.75, homeLay = 3.85, awayBack = 1.35, awayLay = 1.36,
    fancyNo = 156, fancyYes = 157,
  } = prices;
  return {
    source: 'wbhbhks5x3.xyz',
    matchKey: `${home.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-vs-${away.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    home, away,
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: home, back: { price: homeBack, amount: null }, lay: { price: homeLay, amount: null }, suspended: false },
        { team: away, back: { price: awayBack, amount: null }, lay: { price: awayLay, amount: null }, suspended: false },
      ],
    },
    fancy: [
      { name: '20 Over PHC', no: { price: fancyNo, amount: '100' }, yes: { price: fancyYes, amount: '100' }, result: null },
    ],
    seq: ++seq, instanceId: INSTANCE, version: '1.2.14',
  };
};
const postSnapshot = async (snap) => {
  const r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200, `post snapshot: ${JSON.stringify(r.data)}`);
  return r;
};
const openFixture = async (home, away, prices) => {
  plSeq += 1;
  const eventId = `cbz-${plSeq}`;
  ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload: fakeRealPayload({ matchId: plSeq, state: 'Preview', status: 'Match starts soon', t1: home, t2: away }), settleLineBets });
  await postSnapshot(snapshotFor(home, away, prices));
  return { eventId, home, away };
};
// Direct (non-route) offers bypass instant fill, so a test that needs
// an offer to REST in the book posts it directly here.
const directOffer = (email, body) => createOffer(db, liveStore, changeBalance,
  db.prepare('SELECT * FROM users WHERE email = ?').get(email), body, {});

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
});
after(() => server.close());

// ===========================================================================
// 1. Multi-position tracking (positionsForUser extension)
// ===========================================================================
test('positions: one matched leg — leg row, average entry, totals, combined ifWins/ifLoses', async () => {
  const { eventId, home, away } = await openFixture('Leg A', 'Leg B');
  const tok = await makeUser('legs-one@example.com');
  const r = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const pos = await positions(tok, eventId);
  assert.equal(pos.status, 200);
  const g = groupFor(pos, eventId);
  // Existing aggregate shape is untouched.
  assert.equal(g.market, 'Match Winner');
  assert.equal(ifWins(g, home), 275);
  assert.equal(ifWins(g, away), -100);
  assert.equal(g.openPairs, 1);
  assert.equal(g.unmatchedEscrow, 0);
  assert.equal(g.openBets, 0);
  assert.equal(g.openOffers, 0);
  // New: one leg per matched pair.
  assert.equal(g.legs.length, 1);
  const leg = g.legs[0];
  assert.equal(leg.pairId, r.data.pairs[0].id);
  assert.equal(leg.eventId, eventId);
  assert.equal(leg.market, 'Match Winner');
  assert.equal(leg.selection, home);
  assert.equal(leg.side, 'back');
  assert.equal(leg.stake, 100);
  assert.equal(leg.entryOdds, 3.75);
  assert.equal(leg.liability, 275);
  assert.ok(typeof leg.matchedAt === 'string' && leg.matchedAt.length > 0);
  assert.equal(leg.isBacker, true);
  // New: group totals.
  assert.equal(g.averageEntryPrice, 3.75);
  assert.equal(g.totalBackStake, 100);
  assert.equal(g.totalLayStake, 0);
  assert.equal(g.totalLiability, 0);
  // New: combined ifWins/ifLoses per outcome (2-way: ifLoses is exact).
  assert.deepEqual(g.combined[home], { ifWins: 275, ifLoses: -100 });
  assert.deepEqual(g.combined[away], { ifWins: -100, ifLoses: 275 });
});

test('positions: multiple legs at different odds — stake-weighted average entry + totals', async () => {
  const { eventId, home, away } = await openFixture('Multi A', 'Multi B');
  const tok = await makeUser('legs-multi@example.com');
  const back1 = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back1.status, 201, JSON.stringify(back1.data));
  // Price moves: home back 3.50 / lay 3.60, away unchanged.
  await postSnapshot(snapshotFor(home, away, { homeBack: 3.5, homeLay: 3.6 }));
  const back2 = await offer({ eventId, selection: home, side: 'back', odds: 3.5, stake: 100 }, tok);
  assert.equal(back2.status, 201, JSON.stringify(back2.data));
  const lay = await offer({ eventId, selection: away, side: 'lay', odds: 1.36, stake: 100 }, tok);
  assert.equal(lay.status, 201, JSON.stringify(lay.data));
  const pos = await positions(tok, eventId);
  const g = groupFor(pos, eventId);
  assert.equal(g.legs.length, 3, 'each matched pair is its own leg');
  assert.deepEqual(g.legs.map((l) => [l.side, l.stake, l.entryOdds]), [
    ['back', 100, 3.75], ['back', 100, 3.5], ['lay', 100, 1.36],
  ]);
  // Stake-weighted: (3.75*100 + 3.5*100 + 1.36*100) / 300 = 2.87.
  assert.equal(g.averageEntryPrice, 2.87);
  assert.equal(g.totalBackStake, 200);
  assert.equal(g.totalLayStake, 100);
  assert.equal(g.totalLiability, 36, 'layer liability only: round(100 * 0.36)');
  // Combined net exposure still nets across legs: home 275+250+100=625,
  // away -100-100-36=-236.
  assert.equal(ifWins(g, home), 625);
  assert.equal(ifWins(g, away), -236);
  assert.deepEqual(g.combined[home], { ifWins: 625, ifLoses: -236 });
  assert.deepEqual(g.combined[away], { ifWins: -236, ifLoses: 625 });
});

test('positions: fancy legs are 1:1 — liability == stake, side yes/no', async () => {
  const { eventId } = await openFixture('FancyLeg A', 'FancyLeg B');
  const tok = await makeUser('legs-fancy@example.com');
  const yes = await offer({ eventId, market: 'Fancy', selection: '20 Over PHC', side: 'yes', odds: 157, stake: 100 }, tok);
  assert.equal(yes.status, 201, JSON.stringify(yes.data));
  const pos = await positions(tok, eventId);
  const g = pos.data.positions.find((p) => p.market === 'Fancy');
  assert.ok(g, 'fancy group present');
  assert.equal(g.selection, '20 Over PHC');
  assert.equal(g.legs.length, 1);
  assert.equal(g.legs[0].side, 'yes');
  assert.equal(g.legs[0].stake, 100);
  assert.equal(g.legs[0].entryOdds, 157);
  assert.equal(g.legs[0].liability, 100, 'fancy is 1:1 — NEVER stake*(line-1)');
  assert.equal(g.averageEntryPrice, 157);
  assert.equal(g.totalBackStake, 100);
  assert.equal(g.totalLayStake, 0);
  assert.equal(g.totalLiability, 0);
  assert.deepEqual(g.combined.Yes, { ifWins: 100, ifLoses: -100 });
  assert.deepEqual(g.combined.No, { ifWins: -100, ifLoses: 100 });
});

test('positions: unmatched offer has no legs and a null average entry price', async () => {
  const { eventId, home, away } = await openFixture('NoLeg A', 'NoLeg B');
  const tok = await makeUser('legs-none@example.com');
  const seeded = directOffer('legs-none@example.com',
    { eventId, selection: home, side: 'back', odds: 3.75, stake: 500 });
  assert.equal(seeded.offer.status, 'open', 'direct offer rests unmatched in the book');
  const pos = await positions(tok, eventId);
  const g = groupFor(pos, eventId);
  assert.equal(g.legs.length, 0, 'no matched pair, no legs');
  assert.equal(g.averageEntryPrice, null);
  assert.equal(g.totalBackStake, 0);
  assert.equal(g.totalLayStake, 0);
  assert.equal(g.totalLiability, 0);
  assert.equal(g.unmatchedEscrow, 500);
  assert.equal(g.openOffers, 1);
  assert.equal(g.openPairs, 0);
  assert.deepEqual(g.combined[home], { ifWins: 0, ifLoses: 0 });
  assert.deepEqual(g.combined[away], { ifWins: 0, ifLoses: 0 });
});

// ===========================================================================
// 2. Hedging engine (pure maths — server/hedging.js)
// ===========================================================================
test('hedging: full hedge at equal odds closes the position at zero', () => {
  const before = { A: 100, B: -100 }; // back 100 @ 2.0
  const sim = hedging.simulateHedge(before, ['A', 'B'],
    { market: 'Match Winner', selection: 'A', side: 'lay', stake: 100, odds: 2.0 });
  assert.deepEqual(sim.after, { A: 0, B: 0 });
  assert.equal(sim.classification, 'full-hedge');
  assert.equal(sim.closed, true);
  assert.equal(sim.lockedAmount, 0);
  assert.equal(sim.exposureReduction, 200);
});

test('hedging: partial hedge shrinks the spread, does not close', () => {
  const before = { A: 100, B: -100 };
  const sim = hedging.simulateHedge(before, ['A', 'B'],
    { market: 'Match Winner', selection: 'A', side: 'lay', stake: 50, odds: 2.0 });
  assert.deepEqual(sim.after, { A: 50, B: -50 });
  assert.equal(sim.classification, 'partial-hedge');
  assert.equal(sim.closed, false);
  assert.equal(sim.lockedAmount, null);
  assert.equal(sim.exposureReduction, 100);
});

test('hedging: same-side trade adds risk', () => {
  const before = { A: 100, B: -100 };
  const sim = hedging.simulateHedge(before, ['A', 'B'],
    { market: 'Match Winner', selection: 'A', side: 'back', stake: 100, odds: 2.0 });
  assert.deepEqual(sim.after, { A: 200, B: -200 });
  assert.equal(sim.classification, 'additional-risk');
  assert.equal(sim.closed, false);
  assert.equal(sim.worstCaseAfter, -200);
  assert.equal(sim.worstCaseBefore, -100);
});

test('hedging: multiple partial hedges close the position step by step', () => {
  const before = { A: 100, B: -100 };
  const first = hedging.simulateHedge(before, ['A', 'B'],
    { market: 'Match Winner', selection: 'A', side: 'lay', stake: 50, odds: 2.0 });
  assert.equal(first.classification, 'partial-hedge');
  const second = hedging.simulateHedge(first.after, ['A', 'B'],
    { market: 'Match Winner', selection: 'A', side: 'lay', stake: 50, odds: 2.0 });
  assert.deepEqual(second.after, { A: 0, B: 0 });
  assert.equal(second.classification, 'full-hedge');
  assert.equal(second.closed, true);
});

test('hedging: oppositeTradeForLeg sizes the flattening trade (MW + fancy)', () => {
  const backLeg = { market: 'Match Winner', selection: 'A', side: 'back', stake: 100, entryOdds: 3.75, liability: 275 };
  // Lay K = round(100 * 3.75 / 3.85) = 97 @ the current lay price.
  assert.deepEqual(hedging.oppositeTradeForLeg(backLeg, 3.85, 100),
    { market: 'Match Winner', selection: 'A', side: 'lay', stake: 97, odds: 3.85 });
  const layLeg = { market: 'Match Winner', selection: 'A', side: 'lay', stake: 100, entryOdds: 1.36, liability: 36 };
  // Back K = round(100 * 1.36 / 1.35) = 101 @ the current back price.
  assert.deepEqual(hedging.oppositeTradeForLeg(layLeg, 1.35, 100),
    { market: 'Match Winner', selection: 'A', side: 'back', stake: 101, odds: 1.35 });
  const fancyLeg = { market: 'Fancy', selection: '20 Over PHC', side: 'yes', stake: 100, entryOdds: 157, liability: 100 };
  // Fancy is 1:1 — the opposite stake is the amount itself.
  assert.deepEqual(hedging.oppositeTradeForLeg(fancyLeg, 156, 100),
    { market: 'Fancy', selection: '20 Over PHC', side: 'no', stake: 100, odds: 156 });
  assert.equal(hedging.oppositeTradeForLeg(backLeg, 3.85, 101), null, 'cannot hedge more than the leg stake');
  assert.equal(hedging.oppositeTradeForLeg(backLeg, null, 100), null, 'no price, no trade');
});

test('hedging: P/L under every outcome after a hedge, settled for real', async () => {
  // Home wins after the hedge.
  const winFx = await openFixture('HedgeWin A', 'HedgeWin B');
  const tokWin = await makeUser('hedge-win@example.com');
  const backWin = await offer({ eventId: winFx.eventId, selection: winFx.home, side: 'back', odds: 3.75, stake: 100 }, tokWin);
  assert.equal(backWin.status, 201);
  const layWin = await offer({ eventId: winFx.eventId, selection: winFx.home, side: 'lay', odds: 3.85, stake: 97 }, tokWin);
  assert.equal(layWin.status, 201, JSON.stringify(layWin.data));
  const posWin = await positions(tokWin, winFx.eventId);
  const gWin = groupFor(posWin, winFx.eventId);
  // Back +275/-100, lay -276/+97 -> home -1, away -3 (2-credit rounding residue).
  assert.equal(ifWins(gWin, winFx.home), -1);
  assert.equal(ifWins(gWin, winFx.away), -3);
  const sWin = await settle(winFx.eventId, winFx.home);
  assert.equal(sWin.status, 200, JSON.stringify(sWin.data));
  assert.equal(balanceOf('hedge-win@example.com'), 4999, '5000 - 100 - 276 + 375 pot');
  // Away wins after the same hedge shape.
  const loseFx = await openFixture('HedgeLose A', 'HedgeLose B');
  const tokLose = await makeUser('hedge-lose@example.com');
  assert.equal((await offer({ eventId: loseFx.eventId, selection: loseFx.home, side: 'back', odds: 3.75, stake: 100 }, tokLose)).status, 201);
  assert.equal((await offer({ eventId: loseFx.eventId, selection: loseFx.home, side: 'lay', odds: 3.85, stake: 97 }, tokLose)).status, 201);
  const sLose = await settle(loseFx.eventId, loseFx.away);
  assert.equal(sLose.status, 200, JSON.stringify(sLose.data));
  assert.equal(balanceOf('hedge-lose@example.com'), 4997, '5000 - 100 - 276 + 373 pot');
});

// ===========================================================================
// 3. Cash out — quote
// ===========================================================================
test('cashout quote: fresh snapshot — exact amount + resulting exposure, never a guaranteed profit', async () => {
  const { eventId, home, away } = await openFixture('Quote A', 'Quote B');
  const tok = await makeUser('quote-user@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  const q = await quote({ pairId }, tok);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.equal(q.data.kind, 'cashout-quote');
  assert.equal(q.data.pairId, pairId);
  assert.equal(q.data.cashOutStake, 100, 'full by default');
  assert.equal(q.data.oppositeSide, 'lay');
  assert.equal(q.data.oppositeOdds, 3.85, 'current scraped lay price');
  assert.equal(q.data.oppositeStake, 97, 'round(100 * 3.75 / 3.85)');
  assert.equal(q.data.oppositeEscrow, 276);
  // Locked amount is the rounded mean of the after-exposure (-1 / -3).
  assert.equal(q.data.estimatedAmount, -2);
  assert.deepEqual(q.data.resultingExposure, { [home]: -1, [away]: -3 });
  assert.equal(q.data.classification, 'full-hedge');
  assert.equal(q.data.closed, false, 'locked at -2, not closed at zero');
  assert.equal(q.data.guarantee, 'none', 'never promises a guaranteed profit');
  assert.ok(typeof q.data.note === 'string' && q.data.note.length > 0);
  assert.equal(q.data.currency, 'DEMO');
  assert.equal(q.data.virtual, true);
  assert.ok(Number.isFinite(q.data.snapshotAgeSec) && q.data.snapshotAgeSec <= 60);
});

test('cashout quote: stale snapshot -> 409, never a quote from cached odds', async () => {
  const { eventId, home } = await openFixture('StaleQ A', 'StaleQ B');
  const tok = await makeUser('quote-stale@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  const matchKey = 'staleq-a-vs-staleq-b';
  assert.ok(liveStore._setReceivedAt(matchKey, new Date(Date.now() - 61 * 1000).toISOString()),
    'snapshot backdated 61s');
  const q = await quote({ pairId }, tok);
  assert.equal(q.status, 409, JSON.stringify(q.data));
  assert.equal(q.data.code, 'RATE_UNAVAILABLE');
  await postSnapshot(snapshotFor(home, 'StaleQ B')); // fresh snapshot restores the market
});

test('cashout quote: selection lookup — unique leg resolves, fresh + quoteAt present', async () => {
  const { eventId, home, away } = await openFixture('SelQ A', 'SelQ B');
  const tok = await makeUser('selq-user@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  const q = await quote({ eventId, market: 'Match Winner', selection: home, side: 'back', stake: 100 }, tok);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.equal(q.data.pairId, pairId, 'selection lookup resolves the same leg as pairId');
  assert.equal(q.data.estimatedAmount, -2);
  assert.equal(q.data.fresh, true, 'quote is fresh by construction (verified snapshot)');
  assert.ok(typeof q.data.quoteAt === 'string' && q.data.quoteAt.length > 0, 'quoteAt present');
  assert.ok(!Number.isNaN(Date.parse(q.data.quoteAt)), 'quoteAt is an ISO timestamp');
});

test('cashout quote: selection lookup — several legs on one selection -> 400 CASHOUT_AMBIGUOUS', async () => {
  const { eventId, home } = await openFixture('AmbQ A', 'AmbQ B');
  const tok = await makeUser('ambq-user@example.com');
  const first = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(first.status, 201);
  const second = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 50 }, tok);
  assert.equal(second.status, 201, 'second leg on the same selection matches too');
  const q = await quote({ eventId, market: 'Match Winner', selection: home, side: 'back', stake: 50 }, tok);
  assert.equal(q.status, 400, JSON.stringify(q.data));
  assert.equal(q.data.code, 'CASHOUT_AMBIGUOUS');
  // The precise path still works: pairId addresses one leg exactly.
  const byId = await quote({ pairId: first.data.pairs[0].id, stake: 50 }, tok);
  assert.equal(byId.status, 200, JSON.stringify(byId.data));
  assert.equal(byId.data.pairId, first.data.pairs[0].id);
});

test('cashout quote: selection lookup — no leg -> 404, incomplete lookup -> 400', async () => {
  const { eventId, home, away } = await openFixture('NoLegQ A', 'NoLegQ B');
  const tok = await makeUser('nolegq-user@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const noLeg = await quote({ eventId, market: 'Match Winner', selection: away, side: 'back', stake: 100 }, tok);
  assert.equal(noLeg.status, 404, 'no open leg on the other selection');
  const wrongSide = await quote({ eventId, market: 'Match Winner', selection: home, side: 'lay', stake: 100 }, tok);
  assert.equal(wrongSide.status, 404, 'user is the backer, not the layer');
  const partial = await quote({ eventId, market: 'Match Winner', selection: home }, tok);
  assert.equal(partial.status, 400, 'side missing from the lookup');
});

test('cashout execute: selection lookup — full cash-out without pairId locks the P/L', async () => {
  const { eventId, home } = await openFixture('SelX A', 'SelX B');
  const tok = await makeUser('selx-user@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  const before = balanceOf('selx-user@example.com');
  const ex = await cashout(
    { eventId, market: 'Match Winner', selection: home, side: 'back', stake: 100 },
    tok, 'selx-key-001-unique-abcde',
  );
  assert.equal(ex.status, 200, JSON.stringify(ex.data));
  assert.equal(ex.data.pairId, pairId, 'execute resolved the same leg as the quote');
  assert.equal(ex.data.cashOutStake, 100);
  assert.equal(ex.data.oppositeSide, 'lay');
  assert.equal(balanceOf('selx-user@example.com'), before - 276,
    'only the opposite leg escrow leaves the balance — the original 100 stake is NOT refunded');
  assert.equal(pairsFor(eventId).filter((p) => p.status === 'open').length, 2,
    'original pair + opposite hedge pair both stay open until settlement');
});

test('cashout quote: 404 for another user pair, 400 for a missing pairId', async () => {
  const { eventId, home } = await openFixture('QuoteAuth A', 'QuoteAuth B');
  const tokA = await makeUser('quote-a@example.com');
  const tokB = await makeUser('quote-b@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tokA);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  assert.equal((await quote({ pairId }, tokB)).status, 404, 'another user pair is not visible');
  assert.equal((await quote({}, tokA)).status, 400, 'pairId is required');
  assert.equal((await quote({ pairId: 'pair-does-not-exist' }, tokA)).status, 404);
});

// ===========================================================================
// 4. Cash out — execute (full + partial)
// ===========================================================================
test('cashout execute: full cash-out places the opposite offer, locks the P/L, original stake is NOT refunded', async () => {
  const { eventId, home, away } = await openFixture('CashFull A', 'CashFull B');
  const tok = await makeUser('cash-full@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  assert.equal(balanceOf('cash-full@example.com'), 4900, 'back escrow locked');
  const r = await cashout({ pairId }, tok, 'cashout-full-key-001');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.kind, 'cashout');
  assert.equal(r.data.cashOutStake, 100);
  assert.equal(r.data.oppositeSide, 'lay');
  assert.equal(r.data.oppositeStake, 97);
  assert.ok(r.data.oppositeOfferId, 'opposite offer id recorded');
  assert.equal(r.data.pairs.length, 1, 'one opposite pair formed');
  assert.equal(r.data.estimatedAmount, -2);
  assert.deepEqual(r.data.resultingExposure, { [home]: -1, [away]: -3 });
  assert.equal(r.data.guarantee, 'none');
  // Original stake is NOT refunded: balance is 5000 - 100 (back) - 276 (lay escrow).
  assert.equal(balanceOf('cash-full@example.com'), 4624);
  assert.equal(r.data.balance, 4624);
  // Positions now show both legs; the group stays open until settlement.
  const pos = await positions(tok, eventId);
  const g = groupFor(pos, eventId);
  assert.equal(g.legs.length, 2);
  assert.deepEqual(g.legs.map((l) => l.side), ['back', 'lay']);
  assert.equal(g.openPairs, 2);
  // Ledger + audit: one zero-amount memo row + one VERIFIED audit row.
  const memo = db.prepare(
    "SELECT * FROM transactions WHERE user_id = ? AND type = 'exchange_cashout'",
  ).all(userIdOf('cash-full@example.com'));
  assert.equal(memo.length, 1);
  assert.equal(memo[0].amount, 0, 'memo row moves no money — the escrow is the opposite offer rows');
  assert.ok(memo[0].note.includes(pairId));
  const audit = db.prepare(
    "SELECT * FROM verification_log WHERE user_id = ? AND idempotency_key = ?",
  ).get(userIdOf('cash-full@example.com'), 'cashout-full-key-001');
  assert.ok(audit, 'cash-out audit row exists');
  assert.equal(audit.result, 'VERIFIED');
  assert.equal(JSON.parse(audit.response_json).kind, 'cashout');
});

test('cashout execute: partial cash-out twice, third attempt refused', async () => {
  const { eventId, home } = await openFixture('CashPart A', 'CashPart B');
  const tok = await makeUser('cash-part@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 200 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  const first = await cashout({ pairId, stake: 100 }, tok, 'cashout-part-key-001');
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.cashOutStake, 100);
  assert.equal(first.data.oppositeStake, 97);
  const second = await cashout({ pairId, stake: 100 }, tok, 'cashout-part-key-002');
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.cashOutStake, 100);
  // Nothing left: the leg is fully cashed out.
  const third = await cashout({ pairId, stake: 100 }, tok, 'cashout-part-key-003');
  assert.equal(third.status, 409, JSON.stringify(third.data));
  assert.equal(third.data.code, 'CASHOUT_EXCEEDS_POSITION');
  const over = await cashout({ pairId, stake: 1 }, tok, 'cashout-part-key-004');
  assert.equal(over.status, 409);
  assert.equal(over.data.code, 'CASHOUT_EXCEEDS_POSITION');
  const pos = await positions(tok, eventId);
  const g = groupFor(pos, eventId);
  assert.equal(g.legs.length, 3, 'one back leg + two lay legs');
  assert.equal(g.totalBackStake, 200);
  assert.equal(g.totalLayStake, 194);
});

test('cashout execute: lay leg cash-out backs at the current back price', async () => {
  const { eventId, home, away } = await openFixture('CashLay A', 'CashLay B');
  const tok = await makeUser('cash-lay@example.com');
  const lay = await offer({ eventId, selection: away, side: 'lay', odds: 1.36, stake: 100 }, tok);
  assert.equal(lay.status, 201);
  const pairId = lay.data.pairs[0].id;
  const q = await quote({ pairId }, tok);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.equal(q.data.oppositeSide, 'back');
  assert.equal(q.data.oppositeOdds, 1.35);
  assert.equal(q.data.oppositeStake, 101, 'round(100 * 1.36 / 1.35)');
  const r = await cashout({ pairId }, tok, 'cashout-lay-key-001');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.oppositeSide, 'back');
  assert.equal(r.data.oppositeStake, 101);
  // Back leg +101/-101... lay leg -36/+100, back leg +round(101*0.35)=+35/-101:
  // home: 100 - 101 = -1; away: -36 + 35 = -1.
  assert.deepEqual(r.data.resultingExposure, { [home]: -1, [away]: -1 });
  assert.equal(r.data.classification, 'full-hedge');
  assert.equal(r.data.estimatedAmount, -1);
});

test('cashout execute: fancy cash-out is 1:1 and locks zero', async () => {
  const { eventId } = await openFixture('CashFancy A', 'CashFancy B');
  const tok = await makeUser('cash-fancy@example.com');
  const yes = await offer({ eventId, market: 'Fancy', selection: '20 Over PHC', side: 'yes', odds: 157, stake: 100 }, tok);
  assert.equal(yes.status, 201);
  const pairId = yes.data.pairs[0].id;
  const q = await quote({ pairId }, tok);
  assert.equal(q.status, 200, JSON.stringify(q.data));
  assert.equal(q.data.oppositeSide, 'no');
  assert.equal(q.data.oppositeOdds, 156);
  assert.equal(q.data.oppositeStake, 100, 'fancy 1:1 — opposite stake is the amount itself');
  assert.equal(q.data.estimatedAmount, 0, 'fancy flattening locks zero — NEVER stake*(line-1)');
  const r = await cashout({ pairId }, tok, 'cashout-fancy-key-001');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.estimatedAmount, 0);
  assert.deepEqual(r.data.resultingExposure, { Yes: 0, No: 0 });
  assert.equal(r.data.closed, true);
});

// ===========================================================================
// 5. Cash out — idempotency + concurrency + failure
// ===========================================================================
test('cashout execute: duplicate idempotency key executes exactly once', async () => {
  const { eventId, home } = await openFixture('CashDup A', 'CashDup B');
  const tok = await makeUser('cash-dup@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  const first = await cashout({ pairId }, tok, 'cashout-dup-key-001');
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const balanceAfterFirst = balanceOf('cash-dup@example.com');
  const second = await cashout({ pairId }, tok, 'cashout-dup-key-001');
  assert.equal(second.status, 200, 'replay returns the stored 200');
  assert.deepEqual(second.data, first.data, 'replayed response is identical');
  assert.equal(balanceOf('cash-dup@example.com'), balanceAfterFirst, 'no second escrow taken');
  assert.equal(pairsFor(eventId).length, 2, 'still exactly the back pair + one lay pair');
  assert.equal(db.prepare(
    "SELECT COUNT(*) c FROM transactions WHERE user_id = ? AND type = 'exchange_cashout'",
  ).get(userIdOf('cash-dup@example.com')).c, 1, 'one ledger memo row');
  // Same key, different request -> conflict.
  const conflict = await cashout({ pairId, stake: 50 }, tok, 'cashout-dup-key-001');
  assert.equal(conflict.status, 409, JSON.stringify(conflict.data));
  assert.equal(conflict.data.code, 'IDEMPOTENCY_CONFLICT');
});

test('cashout execute: no idempotency key -> 400, short key -> 400', async () => {
  const { eventId, home } = await openFixture('CashKey A', 'CashKey B');
  const tok = await makeUser('cash-key@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  assert.equal((await cashout({ pairId }, tok, null)).status, 400, 'key is required');
  assert.equal((await cashout({ pairId }, tok, 'short')).status, 400, 'key must be 8-128 chars');
  assert.equal(balanceOf('cash-key@example.com'), 4900, 'no escrow moved by refused requests');
});

test('cashout execute: simultaneous cash-outs do not double-spend', async () => {
  const { eventId, home } = await openFixture('CashSim A', 'CashSim B');
  const tok = await makeUser('cash-sim@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  // Two DIFFERENT keys, fired at the same time: exactly one may execute.
  const [a, b] = await Promise.all([
    cashout({ pairId }, tok, 'cashout-sim-key-001'),
    cashout({ pairId }, tok, 'cashout-sim-key-002'),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], `one executes, one refuses: ${a.status}/${b.status}`);
  const loser = a.status === 409 ? a : b;
  assert.equal(loser.data.code, 'CASHOUT_EXCEEDS_POSITION');
  assert.equal(pairsFor(eventId).length, 2, 'exactly one opposite pair exists');
  assert.equal(balanceOf('cash-sim@example.com'), 4624, 'exactly one opposite escrow taken');
  // Same key fired twice at the same time: ONE execution — the second
  // request finds the completed audit row and replays the stored 200
  // (the sync facade runs each request's section without yielding, so
  // the second can only start after the first has committed).
  const fx = await openFixture('CashSim2 A', 'CashSim2 B');
  const tok2 = await makeUser('cash-sim2@example.com');
  const back2 = await offer({ eventId: fx.eventId, selection: fx.home, side: 'back', odds: 3.75, stake: 100 }, tok2);
  assert.equal(back2.status, 201);
  const pairId2 = back2.data.pairs[0].id;
  const [c, d] = await Promise.all([
    cashout({ pairId: pairId2 }, tok2, 'cashout-sim-same-key-001'),
    cashout({ pairId: pairId2 }, tok2, 'cashout-sim-same-key-001'),
  ]);
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal(d.status, 200, JSON.stringify(d.data));
  assert.deepEqual(d.data, c.data, 'second response is the replay of the first');
  assert.equal(pairsFor(fx.eventId).length, 2, 'exactly one opposite pair exists');
  assert.equal(balanceOf('cash-sim2@example.com'), 4624, 'exactly one opposite escrow taken');
});

test('cashout execute: failure refunds in full — no stranded escrow, no resting offer', async () => {
  const { eventId, home } = await openFixture('CashFail A', 'CashFail B');
  const tok = await makeUser('cash-fail@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  // The opposite side stops being priced (lay shows "—"): the quote
  // and the execution both fail closed with no money moved.
  await postSnapshot(snapshotFor(home, 'CashFail B', { homeLay: null }));
  const q = await quote({ pairId }, tok);
  assert.equal(q.status, 409, JSON.stringify(q.data));
  assert.equal(q.data.code, 'RATE_UNAVAILABLE');
  const before = balanceOf('cash-fail@example.com');
  const r = await cashout({ pairId }, tok, 'cashout-fail-key-001');
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  assert.equal(balanceOf('cash-fail@example.com'), before, 'balance untouched');
  assert.equal(pairsFor(eventId).length, 1, 'no opposite pair created');
  const resting = db.prepare(
    "SELECT COUNT(*) c FROM exchange_offers WHERE user_id = ? AND event_id = ? AND status IN ('open', 'partially_matched')",
  ).get(userIdOf('cash-fail@example.com'), eventId).c;
  assert.equal(resting, 0, 'no opposite offer rests in the book');
  const memos = db.prepare(
    "SELECT COUNT(*) c FROM transactions WHERE user_id = ? AND type = 'exchange_cashout'",
  ).get(userIdOf('cash-fail@example.com')).c;
  assert.equal(memos, 0, 'no cash-out ledger row for a failed cash-out');
  // The key was never claimed (the quote failed first), so a retry
  // after the feed recovers executes normally.
  await postSnapshot(snapshotFor(home, 'CashFail B'));
  const retry = await cashout({ pairId }, tok, 'cashout-fail-key-001');
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
});

test('cashout execute: settled pair cannot be cashed out', async () => {
  const { eventId, home } = await openFixture('CashSettled A', 'CashSettled B');
  const tok = await makeUser('cash-settled@example.com');
  const back = await offer({ eventId, selection: home, side: 'back', odds: 3.75, stake: 100 }, tok);
  assert.equal(back.status, 201);
  const pairId = back.data.pairs[0].id;
  const s = await settle(eventId, home);
  assert.equal(s.status, 200, JSON.stringify(s.data));
  const r = await cashout({ pairId }, tok, 'cashout-settled-key-001');
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'CASHOUT_NOT_OPEN');
});
