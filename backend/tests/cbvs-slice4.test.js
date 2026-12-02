'use strict';
// CBVS Slice 4 sweep — coverage for the 12 prompt cases + extras that
// Slices 0-2 left without a direct test. Run, don't trust reports.
//
// NEW coverage added here (everything else maps to an existing test):
//   * date-named phantom fancy rows dropped at ingest (Slice 1 only
//     tested the time-named '13:30'); isPhantomFancyName unit matrix.
//   * 400-before-409 ordering on POST /exchange/offer (invalid input
//     + no snapshot -> 400, never the 409 verification error).
//   * DB failure mid-offer -> 500 from the global handler, no escrow,
//     no offer, no false VERIFIED audit row; retry succeeds after restore.
//   * verifyService fail-closed paths at unit level (no snapshot /
//     stale / suspended -> 409), and the admin pause switch exercised
//     CODE-LEVEL ONLY (direct admin_settings write — the live
//     /admin/verify/suspend + /resume endpoints are never called here;
//     they are already covered by cbvs-verify.test.js case 8).
//   * Cases 8/9 (Puppeteer timeout / browser crash) have no distinct
//     server behaviour: both surface as "no fresh snapshot", covered
//     by the no-snapshot + stale-snapshot tests mapped in the report.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-cbvs4-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const verifyService = require('../server/verifyService');
const exchange = require('../server/exchange');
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
let adminToken;
let token;
let bettorId;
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
const offer = (body, headers) => call('POST', '/exchange/offer', body, token, headers);
const balanceOf = (email) => db.prepare('SELECT balance FROM users WHERE email = ?').get(email).balance;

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
  const r = await call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': 'test-scraper-key' });
  assert.equal(r.status, 200, `post snapshot: ${JSON.stringify(r.data)}`);
  return r;
};

const EV = 'cbz-990401';
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  ingest(fakeRealPayload({ matchId: 990401, state: 'Preview', status: 'Match starts soon' }));
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const created = await call('POST', '/admin/users',
    { email: 'bettor4@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201);
  bettorId = created.data.user.id;
  const login = await call('POST', '/auth/login', { email: 'bettor4@example.com', password: 'secret123' });
  assert.equal(login.status, 200);
  token = login.data.accessToken;
  await postSnapshot(sampleSnapshot());
});
after(() => server.close());

// --- phantom fancy names: unit matrix -------------------------------------
test('Slice 4 phantom: isPhantomFancyName matrix (time/date/fixture vs real markets)', () => {
  const phantom = [
    '13:30', '13:30:00', '1:30 pm', '9:05 AM',
    'tomorrow 13:45', 'today 09:30', 'yesterday',
    '13:30 Karachi Region Blues', '09:30 Lahore Qalandars vs Karachi Kings',
    '01 Dec', '1 Dec', 'Dec 1', 'dec 1', '01/12/2026', '1/12/26', '2026-12-01',
  ];
  for (const name of phantom) {
    assert.equal(verifyService.isPhantomFancyName(name), true, `${JSON.stringify(name)} is phantom`);
  }
  const legit = [
    '20 Over ADKR', '17 Over ADKR', '1st Innings Runs', 'Total Runs',
    'ADKR', 'Fall of 1st Wicket', '6 Over Session', '',
  ];
  for (const name of legit) {
    assert.equal(verifyService.isPhantomFancyName(name), false, `${JSON.stringify(name)} is a real market`);
  }
  // Overlay/state text is a separate guard, not a phantom name.
  assert.equal(verifyService.isOverlayFancyName('Ball Running'), true);
  assert.equal(verifyService.isOverlayFancyName('suspended'), true);
  assert.equal(verifyService.isOverlayFancyName('20 Over ADKR'), false);
});

// --- phantom fancy names: date-named rows dropped at ingest --------------
test('Slice 4 phantom: date-named fancy rows dropped at ingest, never bettable', async () => {
  const snap = sampleSnapshot({
    fancy: [
      { name: '01 Dec', no: { price: 140, amount: '100' }, yes: { price: 141, amount: '100' }, result: null },
      { name: 'Dec 1', no: { price: 142, amount: '100' }, yes: { price: 143, amount: '100' }, result: null },
      { name: '2026-12-01', no: { price: 144, amount: '100' }, yes: { price: 145, amount: '100' }, result: null },
      { name: '01/12/2026', no: { price: 146, amount: '100' }, yes: { price: 147, amount: '100' }, result: null },
      { name: 'tomorrow 13:45', no: { price: 148, amount: '100' }, yes: { price: 149, amount: '100' }, result: null },
      { name: '13:30 Karachi Region Blues', no: { price: 150, amount: '100' }, yes: { price: 151, amount: '100' }, result: null },
      { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    ],
  });
  const posted = await postSnapshot(snap);
  assert.equal(posted.data.fancyPhantomDropped, 6, 'all six phantom rows reported dropped');
  const stored = await call('GET', '/api/scraped-rates/abu-dhabi-knight-riders-vs-mi-emirates');
  assert.equal(stored.status, 200);
  assert.deepEqual(
    (stored.data.data.fancy || []).map((row) => row.name),
    ['20 Over ADKR'],
    'only the real fancy row reaches the store');
  for (const name of ['01 Dec', 'Dec 1', '2026-12-01', '01/12/2026', 'tomorrow 13:45', '13:30 Karachi Region Blues']) {
    const r = await offer({ eventId: EV, market: 'Fancy', selection: name, side: 'no', odds: 140, stake: 100 });
    assert.equal(r.status, 409, `${name}: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.code, 'RATE_UNAVAILABLE', `${name} can never be bet on`);
  }
  // The real row still works at its scraped price.
  const ok = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'yes', odds: 157, stake: 100 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  await postSnapshot(sampleSnapshot());
});

// --- 400-before-409 ordering on /exchange/offer ---------------------------
test('Slice 4 ordering: invalid input + no snapshot -> 400 (never the 409)', async () => {
  liveStore.clearSnapshots();
  // Control: a VALID offer with no snapshot is the 409.
  const control = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(control.status, 409);
  assert.equal(control.data.code, 'RATE_UNAVAILABLE');
  // Same missing-snapshot state, but the input itself is invalid: the
  // 400 from validateOfferInput must win over the 409 verification error.
  for (const bad of [
    { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 1.0, stake: 100 },
    { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 2.0, stake: 0 },
    { eventId: EV, selection: 'Nobody', side: 'back', odds: 2.0, stake: 100 },
    { eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'middle', odds: 2.0, stake: 100 },
  ]) {
    const r = await offer(bad);
    assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${JSON.stringify(r.data)}`);
    assert.ok(!r.data.code || !verifyService.isVerificationCode(r.data.code),
      'no verification code leaks on an input error');
  }
  await postSnapshot(sampleSnapshot());
});

// --- verifyService fail-closed paths (unit level) --------------------------
test('Slice 4 fail-closed: verifyOffer throws 409 for no/stale/suspended snapshot', async () => {
  const ev = liveStore.getEvent(EV);
  assert.ok(ev, 'event exists in the store');
  // No snapshot at all.
  liveStore.clearSnapshots();
  assert.throws(
    () => verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75),
    (err) => err.status === 409 && err.code === 'RATE_UNAVAILABLE',
    'no snapshot -> RATE_UNAVAILABLE');
  // Stale snapshot (>60s).
  await postSnapshot(sampleSnapshot());
  const old = new Date(Date.now() - 120 * 1000).toISOString();
  assert.ok(liveStore._setReceivedAt('abu-dhabi-knight-riders-vs-mi-emirates', old));
  assert.throws(
    () => verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75),
    (err) => err.status === 409 && err.code === 'RATE_UNAVAILABLE',
    'stale snapshot -> RATE_UNAVAILABLE');
  // Suspended selection.
  await postSnapshot(sampleSnapshot({
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Abu Dhabi Knight Riders', back: null, lay: null, suspended: true },
        { team: 'MI Emirates', back: { price: 1.35, amount: null }, lay: { price: 1.36, amount: null }, suspended: false },
      ],
    },
  }));
  assert.throws(
    () => verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75),
    (err) => err.status === 409 && err.code === 'RATE_UNAVAILABLE',
    'suspended selection -> RATE_UNAVAILABLE');
  // Snapshot-level ballRunning flag also fails closed. The bet-lock
  // engine locks the market on a ball-running snapshot, so the refusal
  // now carries the explicit MARKET_LOCKED code (still a 409 refusal —
  // the fail-closed property is unchanged, only the reason is more
  // specific). The fresh snapshot posted at the end of this test
  // clears the lock again (reactivation gate).
  await postSnapshot(sampleSnapshot({ ballRunning: true }));
  assert.throws(
    () => verifyService.verifyOffer(db, liveStore, ev, 'Match Winner', 'Abu Dhabi Knight Riders', 'back', 3.75),
    (err) => err.status === 409 && err.code === 'MARKET_LOCKED',
    'ball-running snapshot -> MARKET_LOCKED');
  await postSnapshot(sampleSnapshot());
});

// --- admin pause switch, code-level only (no endpoint calls) --------------
test('Slice 4 pause: admin_settings verify_paused=1 -> 409 VERIFICATION_PAUSED; 0 restores betting', async () => {
  const setPaused = (v) => db.prepare("UPDATE admin_settings SET value = ? WHERE key = 'verify_paused'").run(String(v));
  try {
    assert.equal(verifyService.verifyPaused(db), false, 'starts unpaused');
    setPaused(1);
    assert.equal(verifyService.verifyPaused(db), true, 'flag reads as paused');
    const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'VERIFICATION_PAUSED');
  } finally {
    setPaused(0);
  }
  assert.equal(verifyService.verifyPaused(db), false, 'flag restored to unpaused');
  const ok = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
});

// --- DB failure mid-offer -> 500, never a false success --------------------
test('Slice 4 DB failure: escrow write fails -> 500, no escrow, no offer, retry works', async () => {
  await postSnapshot(sampleSnapshot());
  const beforeBal = balanceOf('bettor4@example.com');
  const openBefore = db.prepare("SELECT COUNT(*) c FROM exchange_offers WHERE user_id = ? AND status = 'open'").get(bettorId).c;
  const originalPrepare = db.prepare.bind(db);
  const failingPrepare = (sql, ...rest) => {
    if (typeof sql === 'string' && /UPDATE users SET balance|INSERT INTO transactions|INSERT INTO exchange_offers/i.test(sql)) {
      throw new Error('simulated DB failure (slice 4 test)');
    }
    return originalPrepare(sql, ...rest);
  };
  const body = { eventId: EV, selection: 'MI Emirates', side: 'back', odds: 1.35, stake: 100 };
  let r;
  db.prepare = failingPrepare;
  try {
    r = await offer(body);
  } finally {
    db.prepare = originalPrepare;
  }
  assert.equal(r.status, 500, JSON.stringify(r.data));
  assert.match(r.data.error, /Server error/, 'global handler returns the 500');
  assert.equal(balanceOf('bettor4@example.com'), beforeBal, 'no escrow taken on DB failure');
  const openAfter = db.prepare("SELECT COUNT(*) c FROM exchange_offers WHERE user_id = ? AND status = 'open'").get(bettorId).c;
  assert.equal(openAfter, openBefore, 'no offer created on DB failure');
  const verifiedRows = db.prepare(
    "SELECT COUNT(*) c FROM verification_log WHERE user_id = ? AND result = 'VERIFIED' AND selection = ? AND odds = ? AND created_at >= datetime('now', '-5 minutes')"
  ).get(bettorId, 'MI Emirates', 1.35).c;
  assert.equal(verifiedRows, 0, 'no false VERIFIED audit row for the failed attempt');
  // The failure was transient: the same request succeeds once the DB is back.
  const retry = await offer(body);
  assert.equal(retry.status, 201, JSON.stringify(retry.data));
  assert.equal(balanceOf('bettor4@example.com'), beforeBal - 100, 'retry takes escrow exactly once');
});
