'use strict';
// Tests for the Puppeteer scraper ingest: POST /api/scraped-rates (keyed,
// upsert latest snapshot per match) + GET list / GET one match.
// See SCRAPED_MARKET_SHAPE.md for the exact JSON shape.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-scraped-test-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server } = require('../server/index');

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

// Full-market snapshot shaped like the ADKR vs MI Emirates reference page
// (see SCRAPED_MARKET_SHAPE.md for the field-by-field contract).
const sampleSnapshot = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: 'abu-dhabi-knight-riders-vs-mi-emirates',
  home: 'Abu Dhabi Knight Riders',
  away: 'MI Emirates',
  title: 'Abu Dhabi Knight Riders vs MI Emirates',
  league: 'International League T20 2026',
  venue: 'Zayed Cricket Stadium',
  score: {
    home: { team: 'Abu Dhabi Knight Riders', short: 'ADKR', runs: 112, wickets: 5, overs: '16.0', oversTotal: 20 },
    away: { team: 'MI Emirates', short: 'MIE', runs: 0, wickets: 0, overs: '0.0', oversTotal: 20 },
    statusText: 'Abu Dhabi Knight Riders are 112 for 5, from 16.0 overs',
  },
  winProbability: [
    { team: 'MI Emirates', pct: 73 },
    { team: 'Abu Dhabi Knight Riders', pct: 27 },
  ],
  ballByBall: [
    { over: 16, balls: ['4', '1', '0', '6', '1', '1'] },
    { over: 15, balls: ['6', '0'] },
  ],
  matchOdds: {
    matched: 'PTE45,454,309.56',
    matchedValue: 45454309.56,
    selections: [
      { team: 'Abu Dhabi Knight Riders', back: { price: 3.75, amount: '18,633' }, lay: { price: 3.85, amount: '650' }, suspended: false },
      { team: 'MI Emirates', back: { price: 1.35, amount: '3.15M' }, lay: { price: 1.36, amount: '50,955' }, suspended: false },
    ],
  },
  bookmaker: {
    title: 'Bookmaker Market | Zero Commission',
    selections: [
      { team: 'Abu Dhabi Knight Riders', back: null, lay: null, suspended: true },
      { team: 'MI Emirates', back: { price: 32.5, amount: null }, lay: { price: 34, amount: null }, suspended: false },
    ],
  },
  fancy: [
    { name: '20 Over ADKR', no: { price: 156, amount: '100' }, yes: { price: 157, amount: '100' }, result: null },
    { name: 'LAMBI TOTAL ODD ADKR', no: { price: 1, amount: '102' }, yes: { price: 1, amount: '98' }, result: null },
  ],
  sectionsFound: { score: true, winProbability: true, ballByBall: true, matchOdds: true, bookmaker: true, fancy: true },
  notes: [],
  match: { teams: ['Abu Dhabi Knight Riders', 'MI Emirates'], back: [3.75, 1.35], lay: [3.85, 1.36] },
  matched: 'PTE45,454,309.56',
  updatedAt: new Date().toISOString(),
  ...overrides,
});

test('POST without the scraper key is refused (401)', async () => {
  const r = await call('POST', '/api/scraped-rates', sampleSnapshot());
  assert.equal(r.status, 401);
  const wrong = await call('POST', '/api/scraped-rates', sampleSnapshot(), 'not-the-key');
  assert.equal(wrong.status, 401);
});

test('POST rejects a bad matchKey and missing team names (400)', async () => {
  const badKey = await call('POST', '/api/scraped-rates', sampleSnapshot({ matchKey: 'not a slug!!' }), 'test-scraper-key');
  assert.equal(badKey.status, 400);
  const noTeams = await call('POST', '/api/scraped-rates', sampleSnapshot({ home: '', away: '' }), 'test-scraper-key');
  assert.equal(noTeams.status, 400);
});

test('POST stores the snapshot; GET list and GET one return it with ageSec', async () => {
  const posted = await call('POST', '/api/scraped-rates', sampleSnapshot(), 'test-scraper-key');
  assert.equal(posted.status, 200);
  assert.equal(posted.data.ok, true);
  assert.equal(posted.data.matchKey, 'abu-dhabi-knight-riders-vs-mi-emirates');
  assert.ok(posted.data.receivedAt);

  const list = await call('GET', '/api/scraped-rates');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.data) && list.data.length >= 1);
  const mine = list.data.find((s) => s.matchKey === 'abu-dhabi-knight-riders-vs-mi-emirates');
  assert.ok(mine);
  assert.equal(typeof mine.ageSec, 'number');
  assert.ok(mine.ageSec >= 0 && mine.ageSec < 60);
  // Full market content is stored intact.
  assert.equal(mine.data.matchOdds.matched, 'PTE45,454,309.56');
  assert.equal(mine.data.matchOdds.selections[0].back.price, 3.75);
  assert.equal(mine.data.matchOdds.selections[1].back.amount, '3.15M');
  assert.equal(mine.data.bookmaker.selections[0].suspended, true);
  assert.equal(mine.data.bookmaker.selections[1].back.price, 32.5);
  assert.equal(mine.data.fancy.length, 2);
  assert.equal(mine.data.fancy[0].name, '20 Over ADKR');
  assert.deepEqual(mine.data.ballByBall[0], { over: 16, balls: ['4', '1', '0', '6', '1', '1'] });
  assert.deepEqual(mine.data.winProbability[0], { team: 'MI Emirates', pct: 73 });

  const one = await call('GET', '/api/scraped-rates/abu-dhabi-knight-riders-vs-mi-emirates');
  assert.equal(one.status, 200);
  assert.equal(one.data.matchKey, 'abu-dhabi-knight-riders-vs-mi-emirates');
  assert.equal(one.data.data.score.home.runs, 112);
});

test('POST again upserts (latest snapshot only, no duplicates)', async () => {
  const newer = sampleSnapshot();
  newer.score.home.runs = 118;
  newer.matchOdds.selections[0].back.price = 3.9;
  const posted = await call('POST', '/api/scraped-rates', newer, 'test-scraper-key');
  assert.equal(posted.status, 200);
  const list = await call('GET', '/api/scraped-rates');
  const mine = list.data.filter((s) => s.matchKey === 'abu-dhabi-knight-riders-vs-mi-emirates');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].data.score.home.runs, 118);
  assert.equal(mine[0].data.matchOdds.selections[0].back.price, 3.9);
});

test('GET an unknown match key is 404', async () => {
  const r = await call('GET', '/api/scraped-rates/nonexistent-vs-team');
  assert.equal(r.status, 404);
});

test('GET list prunes snapshots older than ~2h (finished matches drop off)', async () => {
  const { db } = require('../server/db');
  const stale = sampleSnapshot({
    matchKey: 'stale-match-vs-team', home: 'Stale Match', away: 'Team',
    title: 'Stale Match vs Team',
  });
  const posted = await call('POST', '/api/scraped-rates', stale, 'test-scraper-key');
  assert.equal(posted.status, 200);
  // Backdate the row 3 hours so the lazy prune treats it as finished.
  const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  db.prepare('UPDATE scraped_rates SET received_at = ?, updated_at = ? WHERE match_key = ?')
    .run(old, old, 'stale-match-vs-team');
  const list = await call('GET', '/api/scraped-rates');
  assert.equal(list.status, 200);
  assert.equal(list.data.find((s) => s.matchKey === 'stale-match-vs-team'), undefined);
  const one = await call('GET', '/api/scraped-rates/stale-match-vs-team');
  assert.equal(one.status, 404);
  // A fresh row survives the same GET (prune only drops old rows).
  const fresh = await call('GET', '/api/scraped-rates/abu-dhabi-knight-riders-vs-mi-emirates');
  assert.equal(fresh.status, 200);
});
