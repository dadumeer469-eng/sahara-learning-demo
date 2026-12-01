'use strict';
// Tests for GET /sports/live-all (rebuild B-6/B-7/B-10): cricket only,
// latest scraped snapshot per match, freshest first. A row appears ONLY
// when a FRESH snapshot (ageSec <= 60) exists AND a matching Crex match
// is live — a live match is listed regardless of its start date (owner
// decision 2026-12-01: a running match keeps showing until it finishes).
// Scraped-only rows, non-live matches and stale snapshots are dropped.
// Same 2h lazy prune as GET /api/scraped-rates.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-live-all-test-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server } = require('../server/index');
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
const ingest = (payload) => ingestPayload(db, changeBalance, settleEvent, settleEventVoid, payload);
// Fabricated Crex payload (same shape as tests/realdata.test.js).
const fakePayload = ({ matchId, state, status, t1 = 'New Zealand', t2 = 'India', ti = Date.now() }) => ({
  topMatches: {
    [String(matchId)]: {
      b: 'T1', c: 'T2', d: state === 'Complete' ? 2 : 1, e: '1', f: 0, fo: 'T20',
      g: '', h: '', i: '', j: null, k: null, l: null, m: null,
      n: state === 'Preview' ? 0 : state === 'In Progress' ? 4 : 8,
      n1: 0, oi: '1', or: 0, q: 'S1',
      res: state === 'Complete' ? status : null,
      a: state === 'Complete' ? '' : '&21test',
      t: 'T20', ti, v: 'V1',
    },
  },
  mapping: {
    t: [
      { f_key: 'T1', n: t1, sn: 'NZ' },
      { f_key: 'T2', n: t2, sn: 'IND' },
    ],
    s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
    v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
    p: [], u: [],
  },
});

let base;
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, p, body, key) => {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { 'X-Scraper-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: 'new-zealand-vs-india',
  home: 'New Zealand',
  away: 'India',
  title: 'New Zealand vs India',
  league: 'India tour of New Zealand 2026',
  venue: 'Eden Park',
  sport: 'cricket',
  matchOdds: {
    matched: 'PTE1,000,000',
    matchedValue: 1000000,
    selections: [
      { team: 'New Zealand', back: { price: 2.1, amount: '5,000' }, lay: { price: 2.12, amount: '4,000' }, suspended: false },
      { team: 'India', back: { price: 1.8, amount: '6,000' }, lay: { price: 1.82, amount: '5,000' }, suspended: false },
    ],
  },
  updatedAt: new Date().toISOString(),
  ...overrides,
});

const post = async (snap) => {
  const r = await call('POST', '/api/scraped-rates', snap, 'test-scraper-key');
  assert.equal(r.status, 200, `POST failed for ${snap.matchKey}: ${JSON.stringify(r.data)}`);
  return r;
};

test('GET /sports/live-all returns rows with all required fields (cricket only)', async () => {
  // The row appears only because the matching Crex match is live.
  ingest(fakePayload({ matchId: 880001, state: 'In Progress', status: 'New Zealand innings in progress' }));
  await post(sampleSnapshot());
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data) && r.data.length >= 1);
  const mine = r.data.find((s) => s.matchKey === 'new-zealand-vs-india');
  assert.ok(mine, 'NZ vs India row missing');
  for (const f of ['matchKey', 'home', 'away', 'title', 'sport', 'league', 'venue', 'receivedAt', 'ageSec', 'matchOdds', 'data']) {
    assert.ok(f in mine, `missing field ${f}`);
  }
  assert.equal(mine.home, 'New Zealand');
  assert.equal(mine.away, 'India');
  assert.equal(mine.title, 'New Zealand vs India');
  assert.equal(mine.league, 'India tour of New Zealand 2026');
  assert.equal(mine.venue, 'Eden Park');
  assert.equal(mine.sport, 'cricket');
  assert.equal(typeof mine.receivedAt, 'string');
  assert.equal(typeof mine.ageSec, 'number');
  assert.ok(mine.ageSec >= 0 && mine.ageSec < 60);
  assert.equal(mine.matchOdds.matched, 'PTE1,000,000');
  assert.equal(mine.matchOdds.selections[0].back.price, 2.1);
  assert.equal(mine.matchOdds.selections[1].team, 'India');
  // Full snapshot is stored intact under `data`.
  assert.equal(mine.data.matchOdds.matchedValue, 1000000);
  assert.equal(mine.data.league, 'India tour of New Zealand 2026');
});

test('non-cricket snapshots are dropped (cricket only, B-10)', async () => {
  await post(sampleSnapshot({
    matchKey: 'cagliari-vs-ac-milan', home: 'Cagliari', away: 'AC Milan',
    title: 'Cagliari vs AC Milan', league: 'Serie A', venue: 'Unipol Domus',
    sport: 'football',
  }));
  await post(sampleSnapshot({
    matchKey: 'rencheli-vs-villarreal', home: 'Rencheli, A', away: 'Villarreal, Dulce Maria',
    title: 'Rencheli, A vs Villarreal, Dulce Maria', league: 'ITF W15', venue: null,
    sport: 'tennis',
  }));
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  assert.equal(r.data.find((s) => s.matchKey === 'cagliari-vs-ac-milan'), undefined);
  assert.equal(r.data.find((s) => s.matchKey === 'rencheli-vs-villarreal'), undefined);
  assert.ok(r.data.every((s) => s.sport === 'cricket'));
});

test('feed is sorted freshest first', async () => {
  // A second live cricket match, posted after NZ-India, must sort first.
  ingest(fakePayload({ matchId: 880002, state: 'In Progress', status: 'Real Alpha innings in progress',
    t1: 'Real Alpha', t2: 'Real Beta' }));
  await post(sampleSnapshot({
    matchKey: 'real-alpha-vs-real-beta', home: 'Real Alpha', away: 'Real Beta',
    title: 'Real Alpha vs Real Beta', league: 'Fabricated Series (test)', venue: 'Test Oval',
  }));
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  assert.ok(r.data.length >= 2);
  for (let i = 1; i < r.data.length; i++) {
    assert.ok(r.data[i].ageSec >= r.data[i - 1].ageSec, 'not freshest-first');
  }
});

test('drops rows whose Crex match is not live', async () => {
  ingest(fakePayload({ matchId: 880003, state: 'Preview', status: 'Match starts soon',
    t1: 'Preview Alpha', t2: 'Preview Beta' }));
  await post(sampleSnapshot({
    matchKey: 'preview-alpha-vs-preview-beta', home: 'Preview Alpha', away: 'Preview Beta',
    title: 'Preview Alpha vs Preview Beta', league: 'Fabricated Series (test)', venue: 'Test Oval',
  }));
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  assert.equal(r.data.find((s) => s.matchKey === 'preview-alpha-vs-preview-beta'), undefined);
});

test('keeps rows whose Crex match is live even when it started on an earlier date (owner 2026-12-01)', async () => {
  ingest(fakePayload({ matchId: 880004, state: 'In Progress', status: 'Old Alpha innings in progress',
    t1: 'Old Alpha', t2: 'Old Beta', ti: Date.now() - 86400000 }));
  await post(sampleSnapshot({
    matchKey: 'old-alpha-vs-old-beta', home: 'Old Alpha', away: 'Old Beta',
    title: 'Old Alpha vs Old Beta', league: 'Fabricated Series (test)', venue: 'Test Oval',
  }));
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  assert.ok(r.data.find((s) => s.matchKey === 'old-alpha-vs-old-beta'),
    'live match started yesterday must stay in the feed until it finishes');
});

test('GET /sports/events: live match listed regardless of start date, old upcoming dropped (owner 2026-12-01)', async () => {
  // Old Alpha vs Old Beta (live, started yesterday) must be listed.
  const r = await call('GET', '/sports/events');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data));
  const liveOld = r.data.find((e) => e.home === 'Old Alpha' && e.away === 'Old Beta');
  assert.ok(liveOld, 'live match started yesterday missing from /sports/events');
  assert.equal(liveOld.status, 'live');
  // An upcoming match that started yesterday must stay out.
  ingest(fakePayload({ matchId: 880005, state: 'Preview', status: 'Starts soon',
    t1: 'Old Preview Alpha', t2: 'Old Preview Beta', ti: Date.now() - 86400000 }));
  const r2 = await call('GET', '/sports/events');
  assert.equal(r2.status, 200);
  assert.equal(r2.data.find((e) => e.home === 'Old Preview Alpha'), undefined);
  // A today upcoming match is still listed.
  assert.ok(r2.data.some((e) => e.status === 'upcoming'));
});

test('drops stale snapshots (ageSec > 60)', async () => {
  await post(sampleSnapshot({
    matchKey: 'stale-fresh-vs-team', home: 'Stale Fresh', away: 'Team',
    title: 'Stale Fresh vs Team', league: 'Friendly',
  }));
  const old = new Date(Date.now() - 120 * 1000).toISOString();
  db.prepare('UPDATE scraped_rates SET received_at = ?, updated_at = ? WHERE match_key = ?')
    .run(old, old, 'stale-fresh-vs-team');
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  assert.equal(r.data.find((s) => s.matchKey === 'stale-fresh-vs-team'), undefined);
  // A fresh row survives the same GET.
  assert.ok(r.data.find((s) => s.matchKey === 'new-zealand-vs-india'));
});

test('GET /sports/live-all prunes snapshots older than ~2h', async () => {
  await post(sampleSnapshot({
    matchKey: 'stale-live-all-vs-team', home: 'Stale Live All', away: 'Team',
    title: 'Stale Live All vs Team', league: 'Friendly',
  }));
  const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  db.prepare('UPDATE scraped_rates SET received_at = ?, updated_at = ? WHERE match_key = ?')
    .run(old, old, 'stale-live-all-vs-team');
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  assert.equal(r.data.find((s) => s.matchKey === 'stale-live-all-vs-team'), undefined);
  // A fresh row survives the same GET.
  assert.ok(r.data.find((s) => s.matchKey === 'new-zealand-vs-india'));
});

test('GET /api/scraped-rates still works unchanged', async () => {
  const r = await call('GET', '/api/scraped-rates');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data) && r.data.length >= 1);
  const mine = r.data.find((s) => s.matchKey === 'new-zealand-vs-india');
  assert.ok(mine);
  assert.equal(typeof mine.ageSec, 'number');
  assert.equal(mine.data.matchOdds.selections[0].back.price, 2.1);
  // The old shape has no sport field on top-level rows.
  assert.ok(!('sport' in mine));
});
