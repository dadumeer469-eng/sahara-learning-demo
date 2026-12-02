'use strict';
// Tests for GET /exchange/valuation (worker C): centralised real-time
// floating P/L valuation of open matched positions at the LATEST
// VERIFIED snapshot prices. Formulas (see server/valuation.js):
//   Back: unrealised = stake * (currentOdds - entryOdds); value = stake * currentOdds
//   Lay:  unrealised = stake * (entryOdds - currentOdds); value = -stake * currentOdds
//   Fancy 1:1: Yes unrealised = clamp(round(stake*(C-E)/E), -stake, +stake),
//     No mirrored; NEVER stake*(line-1). Floating P/L is kept strictly
//     separate from settled (realised) P/L. All amounts integer credits.
// Balances are admin-issued demo credits only (no deposits, no gateway,
// no self-top-up — owner 2 Dec 2026); this suite creates users with an
// admin-issued initial balance, exactly like the other suites.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-valuation-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');
const { createOffer } = require('../server/exchange');
// Direct (non-route) offers bypass instant fill — the bot path — so a
// test that needs an offer to REST in the book posts it directly here.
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
// Fabricated Crex payload (same shape as tests/positions.test.js).
const fakePayload = ({ matchId, state, status, format = 'T20', t1 = 'Val Alpha', t2 = 'Val Beta' }) => {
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
let eventSeq = 993000;
// Distinct team names per test: the scraped snapshot row is keyed by
// team slug, so sharing names across tests would share one snapshot.
let teamSeq = 0;
const nextTeams = () => {
  teamSeq += 1;
  return [`Val Alpha ${teamSeq}`, `Val Beta ${teamSeq}`];
};
const matchKeyOf = (home, away) =>
  `${home.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-vs-${away.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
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
    matchKey: matchKeyOf(home, away),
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
const valuation = (tok, eventId) =>
  call('GET', `/exchange/valuation${eventId ? `?eventId=${eventId}` : ''}`, null, tok);
const positions = (tok, eventId) =>
  call('GET', `/exchange/positions${eventId ? `?eventId=${eventId}` : ''}`, null, tok);
const userIdOf = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
// Seed a matched pair directly (same pattern as the Draw-pair test in
// tests/positions.test.js). Needed for low fancy lines: the matching
// tick check (|rest - taker| <= max(0.02, 1% of line)) means Yes@50 /
// No@49 can never meet in runMatching (tolerance 0.5 < 1), so the pair
// is the fixture and valuation — which only reads pairs — is what is
// under test. The pair line is the resting (Yes) line.
const seedPair = ({ eventId, market, selection, backerEmail, layerEmail, backerSide, layerSide, odds, stake, liability }) => {
  const now = new Date().toISOString();
  const backId = `off-${crypto.randomUUID().slice(0, 8)}`;
  const layId = `off-${crypto.randomUUID().slice(0, 8)}`;
  for (const [id, email, side] of [[backId, backerEmail, backerSide], [layId, layerEmail, layerSide]]) {
    db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake,
                escrow_locked, escrow_held, matched_stake, status, created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, userIdOf(email), eventId, market, selection, side, odds, stake, stake, 0, stake, 'matched', now);
  }
  db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id,
              backer_id, layer_id, odds, stake, liability, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`pair-${crypto.randomUUID().slice(0, 8)}`, eventId, market, selection, backId, layId,
      userIdOf(backerEmail), userIdOf(layerEmail), odds, stake, liability, 'open', now);
};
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

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  for (const name of ['a', 'b', 'c', 'd']) {
    const created = await call('POST', '/admin/users',
      { email: `${name}@example.com`, password: 'secret123', initialBalance: 5000 }, adminToken);
    assert.equal(created.status, 201);
    const login = await call('POST', '/auth/login', { email: `${name}@example.com`, password: 'secret123' });
    assert.equal(login.status, 200);
    tokens[name] = login.data.accessToken;
  }
});
after(() => server.close());

test('back position value rises and falls with price moves', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  const lay = await offer(tokens.b,
    { eventId: ev.id, selection: t1, side: 'lay', odds: 2.0, stake: 500 });
  assert.equal(lay.status, 201);
  assert.equal(lay.data.matchedPairs, 1);

  // At entry: value = stake * entry odds, unrealised 0.
  let v = await valuation(tokens.a, ev.id);
  assert.equal(v.status, 200);
  assert.equal(v.data.userId, userIdOf('a@example.com'));
  assert.equal(v.data.fresh, true);
  assert.ok(v.data.asOf, 'asOf present');
  assert.equal(v.data.positions.length, 1);
  const p0 = v.data.positions[0];
  assert.equal(p0.market, 'Match Winner');
  assert.equal(p0.selection, t1);
  assert.equal(p0.side, 'back');
  assert.equal(p0.stake, 500);
  assert.equal(p0.entryOdds, 2.0);
  assert.equal(p0.currentOdds, 2.0);
  assert.equal(p0.currentValue, 1000);
  assert.equal(p0.unrealisedPl, 0);
  assert.equal(p0.realisedPl, 0, 'open position has no realised P/L yet');
  assert.equal(p0.liability, 500);
  assert.equal(p0.status, 'open');
  assert.equal(v.data.totals.currentValue, 1000);
  assert.equal(v.data.totals.unrealisedPl, 0);
  assert.equal(v.data.totals.realisedPl, 0);
  assert.equal(v.data.totals.totalLiability, 500);
  assert.equal(v.data.totals.openPositionValue, 1000);

  // Price drifts out to 3.00: backer gains 500 * (3.00 - 2.00) = +500.
  await seedScraped(t1, t2, 3.0, 3.0, 2.0, 2.0);
  v = await valuation(tokens.a, ev.id);
  const pUp = v.data.positions[0];
  assert.equal(pUp.currentOdds, 3.0);
  assert.equal(pUp.currentValue, 1500);
  assert.equal(pUp.unrealisedPl, 500);
  assert.equal(pUp.liability, 500, 'backer liability is always the stake');
  assert.equal(v.data.totals.currentValue, 1500);
  assert.equal(v.data.totals.unrealisedPl, 500);

  // Price drifts in to 1.50: backer loses 500 * (2.00 - 1.50) = -250.
  await seedScraped(t1, t2, 1.5, 1.5, 2.0, 2.0);
  v = await valuation(tokens.a, ev.id);
  const pDown = v.data.positions[0];
  assert.equal(pDown.currentOdds, 1.5);
  assert.equal(pDown.currentValue, 750);
  assert.equal(pDown.unrealisedPl, -250);
  assert.equal(v.data.totals.unrealisedPl, -250);
});

test('contract example: Back 1000 @ 2.00, current 3.00 -> unrealised +1000', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 1000 });
  assert.equal(back.status, 201);
  await seedScraped(t1, t2, 3.0, 3.0, 2.0, 2.0);
  const v = await valuation(tokens.a, ev.id);
  const p = v.data.positions[0];
  assert.equal(p.currentOdds, 3.0);
  assert.equal(p.currentValue, 3000);
  assert.equal(p.unrealisedPl, 1000);
  assert.equal(p.liability, 1000);
  assert.equal(v.data.totals.unrealisedPl, 1000);
  assert.equal(v.data.totals.currentValue, 3000);
});

test('rounding exact: Back 333 @ 1.85, current 2.07 -> unrealised +73', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2, [1.85, 1.85, 2.0, 2.0]);
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 1.85, stake: 333 });
  assert.equal(back.status, 201);
  await seedScraped(t1, t2, 2.07, 2.07, 2.0, 2.0);
  const v = await valuation(tokens.a, ev.id);
  const p = v.data.positions[0];
  // entryValue round(333*1.85)=616; currentValue round(333*2.07)=689.
  assert.equal(p.currentValue, 689);
  assert.equal(p.unrealisedPl, 73);
  assert.ok(Number.isInteger(p.currentValue) && Number.isInteger(p.unrealisedPl),
    'amounts are integer credits');
});

test('lay liability valuation: layer loses as odds drift out', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  const lay = await offer(tokens.b,
    { eventId: ev.id, selection: t1, side: 'lay', odds: 2.0, stake: 500 });
  assert.equal(lay.status, 201);
  assert.equal(lay.data.matchedPairs, 1);
  await seedScraped(t1, t2, 3.0, 3.0, 2.0, 2.0);
  const v = await valuation(tokens.b, ev.id);
  const p = v.data.positions[0];
  assert.equal(p.side, 'lay');
  assert.equal(p.currentOdds, 3.0);
  assert.equal(p.currentValue, -1500, 'layer value is negative at current odds');
  assert.equal(p.unrealisedPl, -500, '500 * (2.00 - 3.00)');
  assert.equal(p.liability, 1000, 'current liability round(500 * (3.00 - 1))');
  assert.equal(v.data.totals.totalLiability, 1000);
  assert.equal(v.data.totals.unrealisedPl, -500);
  assert.equal(v.data.totals.openPositionValue, 1500, 'gross notional uses |value|');
  // Reserved funds are the ESCROW actually locked, not the live liability:
  // the layer locked pair.liability (500) at match time.
  assert.equal(v.data.totals.reservedLiability, 500);
  assert.equal(v.data.totals.reservedStake, 0);
  assert.equal(v.data.totals.netExposure, 500);
});

test('fancy 1:1 valuation: Yes at 50, current line 60 is ahead by +20, never stake*(line-1)', async () => {
  const [t1, t2] = nextTeams();
  const fancyRow = (yes, no) => [
    { name: '5 Over RAL', no: { price: no, amount: '100' }, yes: { price: yes, amount: '100' }, result: null },
  ];
  const ev = await openEvent('T20', t1, t2, [2.0, 2.0, 2.0, 2.0], fancyRow(50, 49));
  // Pair seeded directly (see seedPair note): A Yes @ 50, B No @ 50,
  // stake 100, liability 100 (1:1). Pair line is the resting Yes line.
  seedPair({
    eventId: ev.id, market: 'Fancy', selection: '5 Over RAL',
    backerEmail: 'a@example.com', layerEmail: 'b@example.com',
    backerSide: 'yes', layerSide: 'no', odds: 50, stake: 100, liability: 100,
  });
  const pair = db.prepare('SELECT * FROM exchange_pairs WHERE event_id = ?').get(ev.id);
  assert.equal(pair.odds, 50, 'pair line is the resting Yes line');

  // Line moves up to 60: Yes is ahead. EV = round(100 * (60-50)/50) = +20.
  // stake*(line-1) would be 100*49 = 4900 — never that.
  await seedScraped(t1, t2, 2.0, 2.0, 2.0, 2.0, fancyRow(60, 59));
  const vA = await valuation(tokens.a, ev.id);
  const pA = vA.data.positions[0];
  assert.equal(pA.market, 'Fancy');
  assert.equal(pA.selection, '5 Over RAL');
  assert.equal(pA.side, 'back', 'fancy Yes reports as back');
  assert.equal(pA.entryOdds, 50);
  assert.equal(pA.currentOdds, 60);
  assert.equal(pA.currentValue, 20);
  assert.equal(pA.unrealisedPl, 20);
  assert.equal(pA.liability, 100, 'fancy max loss is the stake, 1:1');
  assert.equal(pA.status, 'open');
  // The No side mirrors it at its own price: round(100*(50-59)/50) = -18.
  const vB = await valuation(tokens.b, ev.id);
  const pB = vB.data.positions[0];
  assert.equal(pB.side, 'lay', 'fancy No reports as lay');
  assert.equal(pB.entryOdds, 50);
  assert.equal(pB.currentOdds, 59, 'No side values at the No price');
  assert.equal(pB.unrealisedPl, -18);
  assert.equal(pB.currentValue, -18);
  assert.equal(pB.liability, 100);
});

test('fancy valuation caps at +/-stake: Yes at 50, line 150 -> +100 not +200', async () => {
  const [t1, t2] = nextTeams();
  const fancyRow = (yes, no) => [
    { name: '5 Over RAL', no: { price: no, amount: '100' }, yes: { price: yes, amount: '100' }, result: null },
  ];
  const ev = await openEvent('T20', t1, t2, [2.0, 2.0, 2.0, 2.0], fancyRow(50, 49));
  seedPair({
    eventId: ev.id, market: 'Fancy', selection: '5 Over RAL',
    backerEmail: 'a@example.com', layerEmail: 'b@example.com',
    backerSide: 'yes', layerSide: 'no', odds: 50, stake: 100, liability: 100,
  });
  await seedScraped(t1, t2, 2.0, 2.0, 2.0, 2.0, fancyRow(150, 149));
  const v = await valuation(tokens.a, ev.id);
  const p = v.data.positions[0];
  // Raw EV would be round(100 * (150-50)/50) = +200 — capped at the stake.
  assert.equal(p.unrealisedPl, 100);
  assert.equal(p.currentValue, 100);
  assert.equal(p.liability, 100);
});

test('stale snapshot -> stale:true, no fresh current value, entry-based liability', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  // Backdate the snapshot past the 60s CBVS bound (test hook).
  const old = new Date(Date.now() - 120000).toISOString();
  assert.equal(liveStore._setReceivedAt(matchKeyOf(t1, t2), old), true);
  const v = await valuation(tokens.a, ev.id);
  assert.equal(v.status, 200);
  assert.equal(v.data.fresh, false);
  const p = v.data.positions[0];
  assert.equal(p.status, 'stale');
  assert.equal(p.currentOdds, null, 'no current price is presented as live');
  assert.equal(p.currentValue, null);
  assert.equal(p.unrealisedPl, null);
  assert.equal(p.realisedPl, 0);
  assert.equal(p.liability, 500, 'liability from entry odds needs no live price');
  assert.equal(p.entryOdds, 2.0);
  assert.equal(p.stake, 500);
  // Totals exclude the stale position's value but keep its liability.
  assert.equal(v.data.totals.currentValue, 0);
  assert.equal(v.data.totals.unrealisedPl, 0);
  assert.equal(v.data.totals.totalLiability, 500);
  assert.equal(v.data.totals.openPositionValue, 0);
});

test('suspended market -> suspended flag, value frozen at last verified price', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  // One fresh valuation first, so the last verified price (2.00) is known.
  const before = await valuation(tokens.a, ev.id);
  assert.equal(before.data.positions[0].status, 'open');
  assert.equal(before.data.positions[0].currentOdds, 2.0);
  // Admin suspends Match Winner (event-wide: Fancy locks too).
  const susp = await call('POST', `/admin/events/${ev.id}/markets/Match Winner/suspend`, {}, adminToken);
  assert.equal(susp.status, 200);
  assert.equal(susp.data.status, 'suspended');
  const v = await valuation(tokens.a, ev.id);
  assert.equal(v.data.fresh, false);
  const p = v.data.positions[0];
  assert.equal(p.status, 'suspended');
  assert.equal(p.currentOdds, 2.0, 'frozen at last verified price');
  assert.equal(p.currentValue, 1000, 'frozen value, not re-valued');
  assert.equal(p.unrealisedPl, 0);
  assert.equal(p.liability, 500);
  assert.equal(v.data.totals.currentValue, 1000, 'suspended frozen value still totals');
  assert.equal(v.data.totals.unrealisedPl, 0);
  // Resume so the event is left clean (other tests use fresh events anyway).
  const res = await call('POST', `/admin/events/${ev.id}/markets/Match Winner/resume`, {}, adminToken);
  assert.equal(res.status, 200);
});

test('realised vs unrealised kept separate: settlement moves P/L to realised', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  const lay = await offer(tokens.b,
    { eventId: ev.id, selection: t1, side: 'lay', odds: 2.0, stake: 500 });
  assert.equal(lay.status, 201);
  // While open: unrealised 0, realised 0 — nothing settled yet.
  let vA = await valuation(tokens.a, ev.id);
  assert.equal(vA.data.totals.unrealisedPl, 0);
  assert.equal(vA.data.totals.realisedPl, 0);
  assert.equal(vA.data.positions[0].realisedPl, 0);
  // Settle: t1 wins. The pair leaves open positions; the backer banks +500.
  ingest(fakePayload({ matchId: eventSeq, state: 'Complete', status: `${t1} won by 30 runs`, format: 'T20', t1, t2 }));
  vA = await valuation(tokens.a, ev.id);
  assert.equal(vA.data.positions.length, 0, 'no open position after settlement');
  assert.equal(vA.data.totals.currentValue, 0);
  assert.equal(vA.data.totals.unrealisedPl, 0, 'floating P/L is gone, not carried over');
  assert.equal(vA.data.totals.realisedPl, 500, 'backer won: +liability');
  const vB = await valuation(tokens.b, ev.id);
  assert.equal(vB.data.totals.realisedPl, -500, 'layer lost: -stake');
  assert.equal(vB.data.totals.unrealisedPl, 0);
});

test('totals reconcile with the positions endpoint sums', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  // A: matched back 500 @ 2.0 (route, house-filled) + unmatched back
  // offer 200 @ 2.0 (direct, rests in the book).
  const back = await offer(tokens.a,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 500 });
  assert.equal(back.status, 201);
  const resting = directOffer('a@example.com',
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 200 });
  assert.equal(resting.offer.status, 'open');
  const pos = await positions(tokens.a, ev.id);
  assert.equal(pos.status, 200);
  assert.equal(pos.data.totalUnmatchedEscrow, 200);
  assert.equal(pos.data.positions.length, 1);
  assert.equal(pos.data.positions[0].openPairs, 1);
  assert.equal(pos.data.positions[0].openOffers, 1);

  const v = await valuation(tokens.a, ev.id);
  // Reserved = unmatched escrow (200) + matched backer stake (500).
  assert.equal(v.data.totals.reservedStake, 700);
  assert.equal(v.data.totals.reservedLiability, 0);
  assert.equal(v.data.totals.netExposure, 700);
  assert.equal(v.data.totals.reservedStake + v.data.totals.reservedLiability,
    pos.data.totalUnmatchedEscrow + 500,
    'reserved funds = unmatched escrow + matched pair stake');
  // Balance is the real admin-issued demo-credit balance (users share
  // balances across tests in this file, so compare against the DB row,
  // not a hardcoded starting figure).
  assert.equal(v.data.totals.availableBalance, userRow('a@example.com').balance);
  assert.equal(v.data.totals.totalLiability, 500, 'one open back position, liability = stake');
  assert.equal(v.data.totals.currentValue, 1000);
  assert.equal(v.data.totals.openPositionValue, 1000);
  // Only the matched pair is a position; the resting offer is not.
  assert.equal(v.data.positions.length, 1);
  assert.equal(v.data.positions[0].stake, 500);
});

test('open bookmaker bet is valued like a back at locked odds', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  insertBet(userIdOf('c@example.com'), ev.id, 'Match Winner', t1, 1.9, 200);
  await seedScraped(t1, t2, 2.4, 2.4, 2.0, 2.0);
  const v = await valuation(tokens.c, ev.id);
  const p = v.data.positions[0];
  assert.equal(p.side, 'back');
  assert.equal(p.entryOdds, 1.9);
  assert.equal(p.currentOdds, 2.4);
  assert.equal(p.currentValue, 480);
  assert.equal(p.unrealisedPl, 100, 'round(200 * (2.4 - 1.9))');
  assert.equal(p.liability, 200);
  assert.equal(v.data.totals.reservedStake, 200, 'open bet stake is locked');
  assert.equal(v.data.totals.currentValue, 480);
});

test('auth required, a user never sees another user valuation, eventId filter works', async () => {
  const [t1, t2] = nextTeams();
  const ev = await openEvent('T20', t1, t2);
  const back = await offer(tokens.b,
    { eventId: ev.id, selection: t1, side: 'back', odds: 2.0, stake: 100 });
  assert.equal(back.status, 201);
  assert.equal((await call('GET', '/exchange/valuation')).status, 401);
  const vA = await valuation(tokens.a, ev.id);
  assert.equal(vA.status, 200);
  assert.equal(vA.data.positions.length, 0, 'A has nothing on this event');
  const vB = await valuation(tokens.b, ev.id);
  assert.equal(vB.data.positions.length, 1);
  // Unfiltered: B sees this event's position among any others from
  // earlier tests; filtered to a different event: nothing.
  const vBAll = await valuation(tokens.b);
  assert.ok(vBAll.data.positions.some((p) => p.eventId === ev.id));
  const vBNone = await valuation(tokens.b, 'cbz-999999');
  assert.equal(vBNone.data.positions.length, 0);
  assert.equal(vBNone.data.totals.currentValue, 0);
});

test('empty user: no positions, zero totals, fresh true, balance shown', async () => {
  // User d never bets in this file, so the starting admin-issued
  // balance (5000) is exact here.
  const v = await valuation(tokens.d);
  assert.equal(v.status, 200);
  assert.equal(v.data.userId, userIdOf('d@example.com'));
  assert.equal(v.data.fresh, true, 'nothing open, nothing stale');
  assert.deepEqual(v.data.positions, []);
  assert.equal(v.data.totals.currentValue, 0);
  assert.equal(v.data.totals.unrealisedPl, 0);
  assert.equal(v.data.totals.realisedPl, 0);
  assert.equal(v.data.totals.totalLiability, 0);
  assert.equal(v.data.totals.netExposure, 0);
  assert.equal(v.data.totals.openPositionValue, 0);
  assert.equal(v.data.totals.availableBalance, 5000, 'untouched admin-issued balance');
});
