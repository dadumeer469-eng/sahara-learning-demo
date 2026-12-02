'use strict';
// Tests for the betting exchange (server/exchange.js) — back/lay offers,
// escrow, matching (incl. partial fills + price improvement), cancel
// refunds, settlement (win / lose / void) and the liquidity bots.
// Everything is virtual play credits; events enter via the same Crex
// ingest path as production, driven with fabricated payloads.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-exch-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');
const { refreshBotLiquidity, createOffer } = require('../server/exchange');
// Direct (non-route) offers bypass instant fill — the bot path — so a
// test that needs an offer to REST in the book posts it directly here
// (instantFill defaults false). Route posts are house-filled at once.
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

let base;
const tokens = {};
let adminToken;
const call = async (method, p, body, auth, key) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}), ...(key ? { 'X-Scraper-Key': key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
// POST /exchange/offer is fail-closed against the scraped reference
// rates (route-layer check in server/index.js): an offer is accepted
// only while a FRESH scraped snapshot exists for the match and the
// price matches it. These tests therefore seed a fresh snapshot for
// Real Alpha vs Real Beta before placing offers, and re-seed it
// whenever a test needs different prices.
const scrapedSnapshot = (alphaBack, alphaLay, betaBack, betaLay) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: 'real-alpha-vs-real-beta',
  home: 'Real Alpha',
  away: 'Real Beta',
  matchOdds: {
    matched: null,
    matchedValue: null,
    selections: [
      { team: 'Real Alpha', back: { price: alphaBack, amount: null }, lay: { price: alphaLay, amount: null }, suspended: false },
      { team: 'Real Beta', back: { price: betaBack, amount: null }, lay: { price: betaLay, amount: null }, suspended: false },
    ],
  },
});
const seedScraped = async (aBack, aLay, bBack, bLay) => {
  const r = await call('POST', '/api/scraped-rates', scrapedSnapshot(aBack, aLay, bBack, bLay), null, 'sahara-demo-scraper-key');
  assert.equal(r.status, 200, `seed scraped snapshot: ${JSON.stringify(r.data)}`);
};
// Public registration is disabled — test users are created by the admin
// with 5,000 initial play credits, then logged in.
const adminCreateToken = async (email) => {
  if (!adminToken) {
    const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
    assert.equal(adminLogin.status, 200);
    adminToken = adminLogin.data.accessToken;
  }
  const created = await call('POST', '/admin/users',
    { email, password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201);
  const login = await call('POST', '/auth/login', { email, password: 'secret123' });
  assert.equal(login.status, 200);
  return login.data.accessToken;
};
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  ingest(fakeRealPayload({ matchId: 990001, state: 'Preview', status: 'Match starts soon' }));
  await seedScraped(2.0, 2.0, 2.0, 2.0);
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
    tokens[name] = await adminCreateToken(`${name}@example.com`);
  }
});
after(() => server.close());

const wallet = async (t) => (await call('GET', '/wallet', null, t)).data.balance;
const EV = 'cbz-990001';

test('back offer locks stake as escrow and is instantly matched by the house', async () => {
  // Instant bet placement (owner 2 Dec 2026): a route offer with no
  // counterparty is filled at once by the house — it never rests open.
  const r = await call('POST', '/exchange/offer',
    { eventId: EV, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 500 }, tokens.a);
  assert.equal(r.status, 201);
  assert.equal(r.data.balance, 4500);
  assert.equal(r.data.offer.escrowLocked, 500);
  assert.equal(r.data.offer.escrowHeld, 0, 'fully matched — no escrow held');
  assert.equal(r.data.offer.sizeMatched, 500);
  assert.equal(r.data.offer.sizeRemaining, 0);
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.instantMatched, true);
  assert.equal(r.data.matchedPairs, 1);
  assert.equal(r.data.pairs[0].layer_id, 'user-house', 'house is the counterparty');
  assert.equal(r.data.pairs[0].odds, 2.0);
  const book = await call('GET', `/exchange/book/${EV}`);
  assert.equal(book.data.totalMatched, 500);
  assert.deepEqual(book.data.book['Real Alpha'].availableToLay, [], 'nothing rests');
  assert.deepEqual(book.data.book['Real Alpha'].availableToBack, []);
});

test('lay offer locks liability and is instantly matched by the house', async () => {
  const r = await call('POST', '/exchange/offer',
    { eventId: EV, selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 500 }, tokens.b);
  assert.equal(r.status, 201);
  // liability = round(500 * (2.0 - 1)) = 500
  assert.equal(r.data.offer.escrowLocked, 500);
  assert.equal(r.data.balance, 4500);
  assert.equal(r.data.matchedPairs, 1);
  assert.equal(r.data.instantMatched, true);
  assert.equal(r.data.offer.status, 'matched');
  assert.equal(r.data.offer.sizeMatched, 500);
  assert.equal(r.data.pairs[0].backer_id, 'user-house', 'house backs the lay');
  const pair = db.prepare('SELECT * FROM exchange_pairs WHERE event_id = ?').get(EV);
  assert.equal(pair.odds, 2.0);
  assert.equal(pair.stake, 500);
  assert.equal(pair.liability, 500);
  const book = await call('GET', `/exchange/book/${EV}`);
  // Two house pairs now (A's back + B's lay), 500 each.
  assert.equal(book.data.totalMatched, 1000);
  assert.equal(book.data.book['Real Alpha'].totalMatched, 1000);
});

test('price improvement: taker lay matched at resting back odds, excess liability refunded', async () => {
  // The resting back is at 1.8 this time, so the snapshot must show
  // 1.8 as the scraped back price for Real Alpha or the offer is 409.
  await seedScraped(1.8, 2.0, 2.0, 2.0);
  // C rests a back at 1.8 (direct offer — a route post would be
  // house-filled at once and never rest); D lays at 2.0 and is
  // matched at 1.8.
  const c = directOffer('c@example.com',
    { eventId: EV, selection: 'Real Alpha', side: 'back', odds: 1.8, stake: 300 });
  assert.equal(c.offer.status, 'open');
  assert.equal(await wallet(tokens.c), 4700);
  const d = await call('POST', '/exchange/offer',
    { eventId: EV, selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 300 }, tokens.d);
  assert.equal(d.data.matchedPairs, 1);
  // D reserved round(300*1.0)=300 liability, pair needs round(300*0.8)=240 -> 60 refunded.
  assert.equal(d.data.balance, 5000 - 300 + 60);
  const pair = db.prepare(
    "SELECT * FROM exchange_pairs WHERE event_id = ? AND backer_id = (SELECT id FROM users WHERE email = 'c@example.com')",
  ).get(EV);
  assert.equal(pair.odds, 1.8);
  assert.equal(pair.liability, 240);
});

test('partial fill, then cancel refunds only the unmatched remainder', async () => {
  // Partial fills still exist on the direct (bot) path: E's back rests
  // there, F's lay fills 400 of it, the 600 remainder is cancelled.
  // (A route post would be house-filled in full and never partial.)
  const e = directOffer('e@example.com',
    { eventId: EV, selection: 'Real Beta', side: 'back', odds: 2.0, stake: 1000 });
  assert.equal(e.offer.status, 'open');
  assert.equal(await wallet(tokens.e), 4000);
  const f = directOffer('f@example.com',
    { eventId: EV, selection: 'Real Beta', side: 'lay', odds: 2.0, stake: 400 });
  assert.equal(f.offer.status, 'matched');
  assert.equal(await wallet(tokens.f), 4600); // liability round(400*1) = 400
  const mine = await call('GET', '/exchange/my-offers', null, tokens.e);
  const offer = mine.data.find((o) => o.id === e.offer.id);
  assert.equal(offer.status, 'partially_matched');
  assert.equal(offer.sizeMatched, 400);
  assert.equal(offer.sizeRemaining, 600);
  const cancel = await call('POST', `/exchange/cancel/${offer.id}`, {}, tokens.e);
  assert.equal(cancel.status, 200);
  assert.equal(cancel.data.refunded, 600);
  assert.equal(cancel.data.balance, 4600);
  assert.equal(cancel.data.offer.status, 'cancelled');
});

test('offer validation rejects bad prices, stakes, selections and strangers', async () => {
  const bad = [
    { eventId: EV, selection: 'Real Alpha', side: 'back', odds: 1.0, stake: 100 },
    { eventId: EV, selection: 'Real Alpha', side: 'back', odds: 1001, stake: 100 },
    { eventId: EV, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 0 },
    { eventId: EV, selection: 'Nobody', side: 'back', odds: 2.0, stake: 100 },
    { eventId: EV, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 999999 },
    { eventId: EV, selection: 'Real Alpha', side: 'lay', odds: 100, stake: 5000 }, // liability 495,000
    { eventId: EV, selection: 'Real Alpha', side: 'middle', odds: 2.0, stake: 100 },
  ];
  for (const body of bad) {
    const r = await call('POST', '/exchange/offer', body, tokens.a);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  const noAuth = await call('POST', '/exchange/offer', bad[0]);
  assert.equal(noAuth.status, 401);
  // B cannot cancel A's (matched) offer — ownership is checked first.
  const aOffers = await call('GET', '/exchange/my-offers', null, tokens.a);
  const foreign = await call('POST', `/exchange/cancel/${aOffers.data[0].id}`, {}, tokens.b);
  assert.equal(foreign.status, 403);
});

test('settlement: matched pairs pay the pot to the winning side', async () => {
  ingest(fakeRealPayload({ matchId: 990001, state: 'Complete', status: 'Real Alpha won by 30 runs' }));
  // Pair 1: A backed Alpha (won) -> pot 500 + 500 = 1000 on top of 4500.
  assert.equal(await wallet(tokens.a), 5500);
  // B laid Alpha (lost) -> nothing back.
  assert.equal(await wallet(tokens.b), 4500);
  // Pair 2: C backed Alpha @1.8 -> pot 300 + 240 = 540 on top of 4700.
  assert.equal(await wallet(tokens.c), 5240);
  // D laid (lost) -> stays at post-improvement balance.
  assert.equal(await wallet(tokens.d), 4760);
  // Pair 3: E backed Beta (lost) -> nothing; F laid Beta (won) -> pot 400 + 400 = 800.
  assert.equal(await wallet(tokens.e), 4600);
  assert.equal(await wallet(tokens.f), 5400);
  const open = db.prepare("SELECT COUNT(*) AS n FROM exchange_pairs WHERE status = 'open'").get();
  assert.equal(open.n, 0);
  const book = await call('GET', `/exchange/book/${EV}`);
  // Volume is history — survives settlement. 1700, not the old 1200:
  // each route offer now has its own house pair (A 500 + B 500) on top
  // of the shared C/D pair (300) and E/F pair (400).
  assert.equal(book.data.totalMatched, 1700);
});

test('void match refunds both sides of a matched pair in full', async () => {
  ingest(fakeRealPayload({ matchId: 990002, state: 'Preview', status: 'Match starts soon' }));
  // The price-improvement test left the snapshot at Alpha back 1.8;
  // this test offers at 2.0, so re-seed the 2.0 prices first.
  await seedScraped(2.0, 2.0, 2.0, 2.0);
  const ev2 = 'cbz-990002';
  const g = await call('POST', '/exchange/offer',
    { eventId: ev2, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 200 }, tokens.g);
  assert.equal(g.data.balance, 4800);
  const h = await call('POST', '/exchange/offer',
    { eventId: ev2, selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 200 }, tokens.h);
  assert.equal(h.data.balance, 4800);
  assert.equal(h.data.matchedPairs, 1);
  ingest(fakeRealPayload({ matchId: 990002, state: 'Complete', status: 'Match abandoned due to rain' }));
  assert.equal(await wallet(tokens.g), 5000); // stake refunded
  assert.equal(await wallet(tokens.h), 5000); // liability refunded
  const pair = db.prepare('SELECT * FROM exchange_pairs WHERE event_id = ?').get(ev2);
  assert.equal(pair.status, 'refunded');
});

test('liquidity bots price from the scraped snapshot and never match each other', async () => {
  ingest(fakeRealPayload({ matchId: 990003, state: 'Preview', status: 'Match starts soon' }));
  const ev3 = 'cbz-990003';
  await seedScraped(2.0, 2.0, 2.0, 2.0);
  const bots = db.prepare("SELECT * FROM users WHERE is_bot = 1 AND email LIKE 'bot-market-%'").all();
  assert.equal(bots.length, 2, 'two liquidity bots (the house is also is_bot, but not a market bot)');
  const r1 = refreshBotLiquidity(db, liveStore, changeBalance);
  assert.ok(r1.posted >= 4, `expected >= 4 bot offers, got ${r1.posted}`);
  const book = await call('GET', `/exchange/book/${ev3}`);
  for (const sel of ['Real Alpha', 'Real Beta']) {
    assert.ok(book.data.book[sel].availableToBack.length >= 1, `${sel} has a back price`);
    assert.ok(book.data.book[sel].availableToLay.length >= 1, `${sel} has a lay price`);
    // Bots price AT the scraped rates (B-3), never at model odds.
    assert.equal(book.data.book[sel].availableToBack[0].odds, 2.0);
    assert.equal(book.data.book[sel].availableToLay[0].odds, 2.0);
  }
  // The two bots' prices straddle the model odds, so without the
  // bot-vs-bot exclusion they would have filled each other instantly.
  const botPairs = db.prepare(`
    SELECT COUNT(*) AS n FROM exchange_pairs p
    JOIN users bu ON bu.id = p.backer_id JOIN users lu ON lu.id = p.layer_id
    WHERE bu.is_bot = 1 AND lu.is_bot = 1
  `).get();
  assert.equal(botPairs.n, 0);
  // A second refresh replaces the resting offers instead of piling up.
  const restingBefore = db.prepare(
    "SELECT COUNT(*) AS n FROM exchange_offers WHERE event_id = ? AND status IN ('open','partially_matched')",
  ).get(ev3).n;
  refreshBotLiquidity(db, liveStore, changeBalance);
  const restingAfter = db.prepare(
    "SELECT COUNT(*) AS n FROM exchange_offers WHERE event_id = ? AND status IN ('open','partially_matched')",
  ).get(ev3).n;
  assert.equal(restingAfter, restingBefore);
  for (const bot of bots) {
    const fresh = db.prepare('SELECT balance FROM users WHERE id = ?').get(bot.id);
    assert.ok(fresh.balance >= 0, 'bot balance never negative');
  }
});

// SPEED FIX (1 Dec 2026): a refresh at UNCHANGED prices must do no
// work at all — no cancels, no re-posts — instead of cancelling and
// re-posting every bot offer every 30s (each cancel/create is ~10
// sequential Turso round-trips that froze the whole server). A price
// move must still re-price the affected selections.
test('bot refresh at unchanged prices posts/cancels nothing; a price move re-prices', async () => {
  ingest(fakeRealPayload({ matchId: 990006, state: 'Preview', status: 'Match starts soon' }));
  const ev6 = 'cbz-990006';
  await seedScraped(2.0, 2.0, 2.0, 2.0);
  const first = refreshBotLiquidity(db, liveStore, changeBalance);
  assert.ok(first.posted >= 4, `expected >= 4 bot offers, got ${first.posted}`);
  const resting = () => db.prepare(
    "SELECT COUNT(*) AS n FROM exchange_offers WHERE event_id = ? AND status IN ('open','partially_matched')",
  ).get(ev6).n;
  const balances = () => db.prepare('SELECT COALESCE(SUM(balance), 0) s FROM users WHERE is_bot = 1').get().s;
  const restingBefore = resting();
  const balancesBefore = balances();
  const second = refreshBotLiquidity(db, liveStore, changeBalance);
  assert.equal(second.posted, 0, 'unchanged prices: no re-posts');
  assert.equal(second.refreshed, 0, 'unchanged prices: no cancels');
  assert.equal(resting(), restingBefore, 'resting offers untouched');
  assert.equal(balances(), balancesBefore, 'no escrow moved');
  // The scraped price moves: the bots must re-price to the new price.
  await seedScraped(2.5, 2.5, 2.5, 2.5);
  const third = refreshBotLiquidity(db, liveStore, changeBalance);
  assert.ok(third.posted >= 4, `expected re-posts after a price move, got ${third.posted}`);
  const book = await call('GET', `/exchange/book/${ev6}`);
  assert.equal(book.data.book['Real Alpha'].availableToBack[0].odds, 2.5);
  assert.equal(book.data.book['Real Alpha'].availableToLay[0].odds, 2.5);
});

test('bots post nothing without a fresh snapshot (no scraped rate = no show)', async () => {
  ingest(fakeRealPayload({ matchId: 990005, state: 'Preview', status: 'Match starts soon' }));
  liveStore.clearSnapshots();
  const r = refreshBotLiquidity(db, liveStore, changeBalance);
  assert.equal(r.posted, 0);
});

test('matching re-validates the resting price — a stale resting offer never fills', async () => {
  ingest(fakeRealPayload({ matchId: 990004, state: 'Preview', status: 'Match starts soon' }));
  const ev4 = 'cbz-990004';
  // A backs Real Alpha @2.0 while the scraped price is 2.0 -> rests
  // (direct offer — a route post would be house-filled at once).
  await seedScraped(2.0, 2.0, 2.0, 2.0);
  const a = directOffer('a@example.com',
    { eventId: ev4, selection: 'Real Alpha', side: 'back', odds: 2.0, stake: 500 });
  assert.equal(a.offer.status, 'open');
  // The scraped price moves to 2.5. B lays at the new price: the lay is
  // accepted (it matches the fresh scraped rate) and is house-filled,
  // but A's resting back is now stale, so NO pair forms with A — a bet
  // must never execute at a price that no longer matches the live
  // scraped rate (B-3).
  await seedScraped(2.5, 2.5, 2.0, 2.0);
  const b = await call('POST', '/exchange/offer',
    { eventId: ev4, selection: 'Real Alpha', side: 'lay', odds: 2.5, stake: 500 }, tokens.b);
  assert.equal(b.status, 201);
  assert.equal(b.data.matchedPairs, 1, 'B is house-filled; the pair is with the house, not A');
  assert.equal(b.data.pairs[0].backer_id, 'user-house');
  const aPairs = db.prepare(
    'SELECT COUNT(*) c FROM exchange_pairs WHERE backer_offer_id = ? OR layer_offer_id = ?',
  ).get(a.offer.id, a.offer.id).c;
  assert.equal(aPairs, 0, 'no pair ever formed with the stale resting offer');
  const aOffers = (await call('GET', '/exchange/my-offers', null, tokens.a)).data;
  assert.equal(aOffers.find((o) => o.id === a.offer.id).status, 'open');
  // The price comes back to 2.0: C lays at 2.0 and fills A's back.
  await seedScraped(2.0, 2.0, 2.0, 2.0);
  const c = await call('POST', '/exchange/offer',
    { eventId: ev4, selection: 'Real Alpha', side: 'lay', odds: 2.0, stake: 500 }, tokens.c);
  assert.equal(c.status, 201);
  assert.equal(c.data.matchedPairs, 1);
  const aOffers2 = (await call('GET', '/exchange/my-offers', null, tokens.a)).data;
  assert.equal(aOffers2.find((o) => o.id === a.offer.id).status, 'matched');
});
