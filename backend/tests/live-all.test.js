'use strict';
// Tests for GET /sports/live-all: latest scraped snapshot per match with
// an inferred sport, sorted cricket -> football -> tennis -> other,
// freshest first within a sport. Same 2h lazy prune as
// GET /api/scraped-rates. Seeded the same way as tests/scraped.test.js
// (POST /api/scraped-rates with the test scraper key).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-live-all-test-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, inferSport } = require('../server/index');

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

test('GET /sports/live-all returns rows with all required fields incl. sport + matchOdds + data', async () => {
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

test('sport inference: cricket, football, tennis, and trusted data.sport', async () => {
  await post(sampleSnapshot({
    matchKey: 'cagliari-vs-ac-milan', home: 'Cagliari', away: 'AC Milan',
    title: 'Cagliari vs AC Milan', league: 'Serie A', venue: 'Unipol Domus',
  }));
  await post(sampleSnapshot({
    matchKey: 'rencheli-vs-villarreal', home: 'Rencheli, A', away: 'Villarreal, Dulce Maria',
    title: 'Rencheli, A vs Villarreal, Dulce Maria', league: 'ITF W15', venue: null,
  }));
  // data.sport is trusted even when the names look nothing like tennis.
  await post(sampleSnapshot({
    matchKey: 'alpha-vs-beta', home: 'Team Alpha', away: 'Team Beta',
    title: 'Team Alpha vs Team Beta', league: 'Some League', venue: null,
    sport: 'tennis',
  }));

  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  const byKey = Object.fromEntries(r.data.map((s) => [s.matchKey, s]));
  assert.equal(byKey['new-zealand-vs-india'].sport, 'cricket');
  assert.equal(byKey['cagliari-vs-ac-milan'].sport, 'football');
  assert.equal(byKey['rencheli-vs-villarreal'].sport, 'tennis');
  assert.equal(byKey['alpha-vs-beta'].sport, 'tennis');

  // Same expectations directly on the exported pure function.
  assert.equal(inferSport({ home: 'New Zealand', away: 'India', league: 'India tour of New Zealand 2026' }), 'cricket');
  assert.equal(inferSport({ home: 'Cagliari', away: 'AC Milan', league: 'Serie A' }), 'football');
  assert.equal(inferSport({ home: 'Rencheli, A', away: 'Villarreal, Dulce Maria', league: 'ITF W15' }), 'tennis');
  assert.equal(inferSport({ home: 'Team Alpha', away: 'Team Beta', sport: 'tennis' }), 'tennis');
  assert.equal(inferSport({ home: 'Unknown FC', away: 'Mystery United', league: 'Friendly' }), 'other');
});

test('feed is sorted cricket first, then football, tennis, other; freshest first within a sport', async () => {
  const r = await call('GET', '/sports/live-all');
  assert.equal(r.status, 200);
  const order = { cricket: 0, football: 1, tennis: 2, other: 3 };
  const sports = r.data.map((s) => s.sport);
  const sorted = [...sports].sort((a, b) => order[a] - order[b]);
  assert.deepEqual(sports, sorted, `sports out of order: ${sports.join(',')}`);
  // Within one sport, ageSec never decreases going down the list.
  for (let i = 1; i < r.data.length; i++) {
    if (r.data[i].sport === r.data[i - 1].sport) {
      assert.ok(r.data[i].ageSec >= r.data[i - 1].ageSec, 'not freshest-first within a sport');
    }
  }
});

test('GET /sports/live-all prunes snapshots older than ~2h', async () => {
  const { db } = require('../server/db');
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
