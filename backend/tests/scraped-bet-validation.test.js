'use strict';
// Tests for the fail-closed scraped-rate validation on POST
// /exchange/offer (route layer in server/index.js). The liquidity bots
// price from the same scraped snapshot or post nothing (rebuild B-3;
// see the bots test in exchange.test.js).
//
// Owner's rule: a user offer is accepted ONLY while a FRESH scraped
// snapshot exists for the match AND the requested price matches the
// scraped Match Odds price (back offers vs scraped BACK, lay offers vs
// scraped LAY, within max(0.02, 1%)). Otherwise 409:
//   RATE_UNAVAILABLE — "Live rates unavailable — betting paused for this match"
//   RATE_MISMATCH    — "Live rate changed — please try again"
// The same fail-closed rule applies to fancy offers (market 'Fancy',
// side 'no'/'yes' against the scraped No/Yes price) and to a ball
// running selection/row, which is treated exactly like suspended.
// (Rebuild B-3/B-4/B-5: the liquidity bots now price from the scraped
// snapshot too, or post nothing — see the bots test in exchange.test.js.)
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-scraped-bet-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets });
// Same fabricated Crex-shaped payload as exchange.test.js.
const fakeRealPayload = ({ matchId, state, status, t1 = 'Abu Dhabi Knight Riders', t2 = 'MI Emirates' }) => ({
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
      { f_key: 'T1', n: t1, sn: 'ADKR' },
      { f_key: 'T2', n: t2, sn: 'MIE' },
    ],
    s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
    v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
    p: [], u: [],
  },
});

let base;
let token;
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
const offer = (body) => call('POST', '/exchange/offer', body, token);

// Snapshot shaped like the reference page (SCRAPED_MARKET_SHAPE.md):
// ADKR back 3.75 / lay 3.85, MI Emirates back 1.35 / lay 1.36, plus
// two fancy rows (runs lines — No/Yes prices, NOT decimal odds).
const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: 'abu-dhabi-knight-riders-vs-mi-emirates',
  home: 'Abu Dhabi Knight Riders',
  away: 'MI Emirates',
  matchOdds: {
    matched: 'PTE45,454,309.56',
    matchedValue: 45454309.56,
    selections: [
      { team: 'Abu Dhabi Knight Riders', back: { price: 3.75, amount: '18,633' }, lay: { price: 3.85, amount: '650' }, suspended: false },
      { team: 'MI Emirates', back: { price: 1.35, amount: '3.15M' }, lay: { price: 1.36, amount: '50,955' }, suspended: false },
    ],
  },
  fancy: [
    { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    { name: '17 Over ADKR', no: { price: 118, amount: '100' }, yes: { price: 119, amount: '100' }, result: null },
  ],
  ...overrides,
});
const postSnapshot = async (snap) => {
  const r = await call('POST', '/api/scraped-rates', snap, null, 'test-scraper-key');
  assert.equal(r.status, 200, `post snapshot: ${JSON.stringify(r.data)}`);
  return r;
};

const EV = 'cbz-990101';
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  ingest(fakeRealPayload({ matchId: 990101, state: 'Preview', status: 'Match starts soon' }));
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  const created = await call('POST', '/admin/users',
    { email: 'bettor@example.com', password: 'secret123', initialBalance: 5000 }, adminLogin.data.accessToken);
  assert.equal(created.status, 201);
  const login = await call('POST', '/auth/login', { email: 'bettor@example.com', password: 'secret123' });
  assert.equal(login.status, 200);
  token = login.data.accessToken;
  await postSnapshot(sampleSnapshot());
});
after(() => server.close());

test('fresh snapshot + matching back price -> 201', async () => {
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.offer.side, 'back');
  assert.equal(r.data.offer.odds, 3.75);
});

test('fresh snapshot + matching lay price -> 201', async () => {
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'lay', odds: 3.85, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.offer.side, 'lay');
  assert.equal(r.data.offer.odds, 3.85);
});

test('price one tick off the live rate is REFUSED (exact match, owner 1 Dec 2026)', async () => {
  // 3.76 vs scraped 3.75: the old one-tick tolerance is GONE — a taker
  // offering one tick better than the live rate extracts that tick from
  // the counterparty (loss protection). Exact match only.
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.76, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_MISMATCH');
});

test('price exactly at the live rate is accepted', async () => {
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
});

test('mismatched price -> 409 RATE_MISMATCH', async () => {
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.50, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_MISMATCH');
  assert.equal(r.data.error, 'Live rate changed — please try again');
});

test('stale snapshot (>60s old) -> 409 RATE_UNAVAILABLE', async () => {
  await postSnapshot(sampleSnapshot());
  const old = new Date(Date.now() - 120 * 1000).toISOString();
  assert.ok(liveStore._setReceivedAt('abu-dhabi-knight-riders-vs-mi-emirates', old));
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  assert.equal(r.data.error, 'Live rates unavailable — betting paused for this match');
  await postSnapshot(sampleSnapshot()); // fresh again for the tests below
});

test('no snapshot at all -> 409 RATE_UNAVAILABLE', async () => {
  liveStore.clearSnapshots();
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  assert.equal(r.data.error, 'Live rates unavailable — betting paused for this match');
  await postSnapshot(sampleSnapshot());
});

test('lay compares against the LAY price, not the back price', async () => {
  // 3.75 is the scraped BACK price for ADKR; the scraped LAY is 3.85,
  // so a lay at 3.75 must be rejected as a mismatch.
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'lay', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_MISMATCH');
  assert.equal(r.data.error, 'Live rate changed — please try again');
});

test('suspended selection -> 409 RATE_UNAVAILABLE', async () => {
  const suspended = sampleSnapshot({
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Abu Dhabi Knight Riders', back: null, lay: null, suspended: true },
        { team: 'MI Emirates', back: { price: 1.35, amount: null }, lay: { price: 1.36, amount: null }, suspended: false },
      ],
    },
  });
  await postSnapshot(suspended);
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  assert.equal(r.data.error, 'Live rates unavailable — betting paused for this match');
  // The other selection is still tradeable at its scraped price.
  const ok = await offer({ eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
});

test('snapshot matched by team names when matchKey differs', async () => {
  // Same teams, different slug order in matchKey: the backend must
  // still find it via the team-name rule (port of findSnapshotForEvent).
  // Delete the same-key row first so only the team-name rule can match.
  liveStore.clearSnapshots();
  await postSnapshot(sampleSnapshot({ matchKey: 'mi-emirates-vs-abu-dhabi-knight-riders' }));
  const r = await offer({ eventId: EV, selection: 'MI Emirates', side: 'lay', odds: 1.36, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
});

test('freshest snapshot wins when two rows exist for the same teams', async () => {
  // The reversed-key row above is still in the table. Posting a newer
  // snapshot under the canonical key with a moved price must win:
  // the fresh price is accepted, the stale one is rejected.
  await postSnapshot(sampleSnapshot({
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Abu Dhabi Knight Riders', back: { price: 3.9, amount: null }, lay: { price: 3.95, amount: null }, suspended: false },
        { team: 'MI Emirates', back: { price: 1.35, amount: null }, lay: { price: 1.36, amount: null }, suspended: false },
      ],
    },
  }));
  const fresh = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.9, stake: 100 });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
  const stale = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'RATE_MISMATCH');
  await postSnapshot(sampleSnapshot()); // restore the default prices
});

// ------------------------------------------------- fancy (B-5) + ball running (B-4)
test('fancy no offer at the scraped No price -> 201', async () => {
  await postSnapshot(sampleSnapshot());
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'no', odds: 156, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.offer.market, 'Fancy');
  assert.equal(r.data.offer.side, 'no');
  assert.equal(r.data.offer.escrowLocked, 100); // 1:1 escrow, not liability
});

test('fancy yes offer at the scraped Yes price -> 201', async () => {
  await postSnapshot(sampleSnapshot());
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'yes', odds: 157, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.offer.side, 'yes');
});

test('fancy mismatched price -> 409 RATE_MISMATCH', async () => {
  await postSnapshot(sampleSnapshot());
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'no', odds: 150, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_MISMATCH');
});

test('fancy settled row (result present) -> 409 FANCY_SETTLED', async () => {
  await postSnapshot(sampleSnapshot({
    fancy: [
      { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: 'Yes' },
      { name: '17 Over ADKR', no: { price: 118, amount: '100' }, yes: { price: 119, amount: '100' }, result: null },
    ],
  }));
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'no', odds: 156, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'FANCY_SETTLED');
  await postSnapshot(sampleSnapshot()); // fresh again for the tests below
});

test('fancy ball-running row -> 409 RATE_UNAVAILABLE', async () => {
  await postSnapshot(sampleSnapshot({
    fancy: [
      { name: '20 Over ADKR', no: { price: null, amount: null }, yes: { price: null, amount: null }, result: null, ballRunning: true },
      { name: '17 Over ADKR', no: { price: 118, amount: '100' }, yes: { price: 119, amount: '100' }, result: null },
    ],
  }));
  const r = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'yes', odds: 157, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  await postSnapshot(sampleSnapshot());
});

test('Match Winner ball-running selection -> 409 RATE_UNAVAILABLE', async () => {
  await postSnapshot(sampleSnapshot({
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Abu Dhabi Knight Riders', back: { price: 3.75, amount: null }, lay: { price: 3.85, amount: null }, suspended: false, ballRunning: true },
        { team: 'MI Emirates', back: { price: 1.35, amount: null }, lay: { price: 1.36, amount: null }, suspended: false },
      ],
    },
  }));
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'RATE_UNAVAILABLE');
  // The other selection is still tradeable at its scraped price.
  const ok = await offer({ eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  await postSnapshot(sampleSnapshot());
});

test('fancy full loop: yes/no matched at the line, settled by the row result', async () => {
  // Fresh users (5000 each) so the wallets are exact.
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  const adminTok = adminLogin.data.accessToken;
  const makeUser = async (email) => {
    const created = await call('POST', '/admin/users',
      { email, password: 'secret123', initialBalance: 5000 }, adminTok);
    assert.equal(created.status, 201);
    const login = await call('POST', '/auth/login', { email, password: 'secret123' });
    assert.equal(login.status, 200);
    return login.data.accessToken;
  };
  const yesTok = await makeUser('fancy-yes@example.com');
  const noTok = await makeUser('fancy-no@example.com');
  const fancyOffer = (tok, body) => call('POST', '/exchange/offer', body, tok);
  await postSnapshot(sampleSnapshot());
  const yes = await fancyOffer(yesTok, { eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'yes', odds: 157, stake: 100 });
  assert.equal(yes.status, 201, JSON.stringify(yes.data));
  // Instant fill: the yes is house-filled at once (house No @ 156),
  // so it is matched, not resting for the No to fill.
  assert.equal(yes.data.matchedPairs, 1);
  assert.equal(yes.data.pairs[0].layer_id, 'user-house');
  // No at 156 vs resting Yes at 157: |157-156| = 1 <= 1% of 156 = 1.56.
  const no = await fancyOffer(noTok, { eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'no', odds: 156, stake: 100 });
  assert.equal(no.status, 201, JSON.stringify(no.data));
  assert.equal(no.data.matchedPairs, 1);
  // The row settles "Yes": the yes backer takes the 200 pot.
  await postSnapshot(sampleSnapshot({
    fancy: [
      { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: 'Yes' },
      { name: '17 Over ADKR', no: { price: 118, amount: '100' }, yes: { price: 119, amount: '100' }, result: null },
    ],
  }));
  assert.equal((await call('GET', '/wallet', null, yesTok)).data.balance, 5100); // 5000 - 100 + 200
  assert.equal((await call('GET', '/wallet', null, noTok)).data.balance, 4900); // 5000 - 100, lost
  const pos = await call('GET', '/exchange/positions', null, yesTok);
  assert.equal(pos.status, 200);
  assert.ok(!pos.data.positions.some((p) => p.market === 'Fancy'), 'no open fancy position left');
  const settled = pos.data.settled.find((s) => s.kind === 'pair' && s.market === 'Fancy' && s.selection === '20 Over ADKR');
  assert.ok(settled, 'settled fancy pair in history');
  assert.equal(settled.realised, 100);
});
