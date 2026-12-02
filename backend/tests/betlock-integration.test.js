'use strict';
// Bet-lock INTEGRATION tests (coordinator, merged tree) — prove the four
// agents' pieces work together through the REAL paths, not stubs:
//   * real liveStore lock (BE-B) -> verifyOffer (BE-A) -> HTTP 409
//   * ingest lock transitions -> livePush.broadcastMarketLock (BE-A) ->
//     a real WS client receives {type:'market-lock'}
//   * admin suspend/resume (BE-B) -> lock flag + WS + audit
//   * fresh snapshot reactivation -> bet lands with receipt identity
//     (seq/instanceId/version in the 201 body)
//   * new admin endpoints (BE-B) serve the FE-B contracts
// Run, don't trust reports. Nothing here is mocked except the scraper
// (HTTP posts stand in for it) and Crex (ingestPayload fixture).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-betlock-int-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore, livePush } = require('../server/index');
const { db } = require('../server/db');
const { ingestPayload } = require('../server/realdata');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');

let base;
let wsBase;
let adminToken;
let token;
const EV = 'cbz-990401';
const MATCH_KEY = 'abu-dhabi-knight-riders-vs-mi-emirates';
const INSTANCE = 'test-instance-1';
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
const offer = (body) => call('POST', '/exchange/offer', body, token);
const balanceOf = (email) => db.prepare('SELECT balance FROM users WHERE email = ?').get(email).balance;

const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: MATCH_KEY,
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
function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${require('node:crypto').randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}

let ws;
let messages;
const waitFor = (pred, label) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 5000;
  const check = () => {
    const found = messages.find(pred);
    if (found) return resolve(found);
    if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${label}; got: ${JSON.stringify(messages.map((m) => m.type))}`));
    setTimeout(check, 25);
  };
  check();
});

before(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
  ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload: fakeRealPayload({ matchId: 990401, state: 'Preview', status: 'Match starts soon' }), settleLineBets });
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const created = await call('POST', '/admin/users',
    { email: 'bettor-int@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201);
  const login = await call('POST', '/auth/login', { email: 'bettor-int@example.com', password: 'secret123' });
  assert.equal(login.status, 200);
  token = login.data.accessToken;
  ws = new WebSocket(wsBase);
  messages = [];
  ws.on('message', (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore */ } });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  await waitFor((m) => m.type === 'rates', 'welcome rates');
  await postSnapshot(sampleSnapshot());
});
after(() => {
  try { ws.close(); } catch { /* ignore */ }
  livePush.close();
  server.close();
});

// --- ball-running snapshot -> WS lock + admin endpoint + HTTP 409 --------
test('integration: ball-running snapshot locks the market end to end', async () => {
  await postSnapshot(sampleSnapshot({ ballRunning: true }));
  const lockMsg = await waitFor(
    (m) => m.type === 'market-lock' && m.matchKey === MATCH_KEY && m.market === 'Match Winner' && m.locked === true,
    'WS market-lock (ball running)');
  assert.equal(lockMsg.reason, 'BALL_RUNNING');
  const locks = await call('GET', '/admin/verify/market-locks', null, adminToken);
  assert.equal(locks.status, 200);
  const mw = (locks.data.locks || []).find((l) => l.market === 'Match Winner');
  assert.ok(mw, 'admin endpoint shows the Match Winner lock');
  assert.equal(mw.reason, 'BALL_RUNNING');
  assert.equal(mw.source, 'source-loss');
  const before = balanceOf('bettor-int@example.com');
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'MARKET_LOCKED');
  assert.equal(balanceOf('bettor-int@example.com'), before, 'no escrow taken on a locked market');
});

// --- fresh snapshot reactivates; bet lands with receipt identity ----------
test('integration: fresh snapshot unlocks and the bet lands with receipt identity', async () => {
  const freshSeq = seq + 1;
  await postSnapshot(sampleSnapshot());
  const unlock = await waitFor(
    (m) => m.type === 'market-lock' && m.matchKey === MATCH_KEY && m.market === 'Match Winner' && m.locked === false,
    'WS market-unlock');
  assert.ok(unlock, 'unlock broadcast received');
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.verification.state, 'VERIFIED');
  assert.equal(r.data.verification.snapshotSeq, freshSeq, 'receipt carries the snapshot seq');
  assert.equal(r.data.verification.snapshotInstanceId, INSTANCE, 'receipt carries the instance id');
  assert.equal(r.data.verification.snapshotVersion, '1.2.14', 'receipt carries the parser version');
  assert.equal(balanceOf('bettor-int@example.com'), 4900, 'escrow taken exactly once');
});

// --- admin suspend: MW blocked, Fancy NOT blocked (documented gap) --------
test('integration: admin suspend blocks Match Winner but not Fancy (per-market suspend)', async () => {
  const susp = await call('POST', `/admin/events/${EV}/markets/Match Winner/suspend`, {}, adminToken);
  assert.equal(susp.status, 200, JSON.stringify(susp.data));
  assert.equal(susp.data.status, 'suspended');
  const lockMsg = await waitFor(
    (m) => m.type === 'market-lock' && m.market === 'Match Winner' && m.locked === true && m.reason === 'ADMIN_SUSPEND',
    'WS market-lock (admin suspend)');
  assert.ok(lockMsg, 'admin suspend broadcast received');
  const locks = await call('GET', '/admin/verify/market-locks', null, adminToken);
  const mw = (locks.data.locks || []).find((l) => l.market === 'Match Winner');
  assert.ok(mw && mw.source === 'admin', 'admin lock visible with source=admin');
  // Match Winner itself is refused (mirror suspend -> 400, pre-existing).
  const mwOffer = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(mwOffer.status, 400, JSON.stringify(mwOffer.data));
  // DOCUMENTED GAP (owner decision pending): suspending Match Winner
  // does NOT suspend Fancy — the lock is per-market, and the mirror
  // carries no Fancy entry. The Fancy bet lands here; if the owner
  // wants "suspend MW => whole event stops", the suspend path must
  // lock all markets. This test pins the current behaviour so a
  // future change is a deliberate decision, not an accident.
  const fancy = await offer({ eventId: EV, market: 'Fancy', selection: '20 Over ADKR', side: 'yes', odds: 157, stake: 100 });
  assert.equal(fancy.status, 201, JSON.stringify(fancy.data));
});

// --- admin resume re-opens Match Winner ------------------------------------
test('integration: admin resume re-opens Match Winner', async () => {
  const res = await call('POST', `/admin/events/${EV}/markets/Match Winner/resume`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.status, 'open');
  await waitFor(
    (m) => m.type === 'market-lock' && m.market === 'Match Winner' && m.locked === false,
    'WS market-unlock (admin resume)');
  const r = await offer({ eventId: EV, selection: 'Abu Dhabi Knight Riders', side: 'back', odds: 3.75, stake: 100 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
});

// --- source-health endpoint: shape + role gating ---------------------------
test('integration: source-health endpoint shape and role gating', async () => {
  const unauth = await call('GET', '/admin/verify/source-health');
  assert.equal(unauth.status, 401);
  const asUser = await call('GET', '/admin/verify/source-health', null, token);
  assert.equal(asUser.status, 403);
  const health = await call('GET', '/admin/verify/source-health', null, adminToken);
  assert.equal(health.status, 200, JSON.stringify(health.data));
  assert.equal(health.data.status, 'live');
  assert.ok(health.data.matchesFresh >= 1, 'at least one fresh match');
  assert.equal(health.data.instanceId, INSTANCE);
  assert.equal(typeof health.data.uptimeSec, 'number');
  assert.ok(health.data.reconnects && typeof health.data.reconnects.count === 'number');
});
