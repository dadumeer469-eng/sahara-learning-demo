'use strict';
// Chunked bot refresh (speed fix 2, 1 Dec 2026): the old synchronous burst
// did ~210 sequential Turso round-trips and froze the event loop for
// 8-22 s (measured live). The chunked variant plans the same work but
// executes one offer per setImmediate tick, so HTTP/WS keep flowing.
//   - the chunked call returns at once (planning only), before any
//     escrow moves — it never blocks the caller for the whole refresh;
//   - after the background work drains, the end state is IDENTICAL to
//     the synchronous refresh (same offers at the same new prices);
//   - a second chunked call while one is running is skipped.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-chunk-')), 'test.db');
process.env.SAHARA_BALL_MS = '60000';
const { server } = require('../server/index');
const { db } = require('../server/db');
const { createLiveStore } = require('../server/liveStore');
const exchange = require('../server/exchange');

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}

before(async () => {
  await new Promise((r) => server.listen(0, r));
});
after(() => server.close());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('chunked bot refresh: returns at once, same end state as sync', async () => {
  const liveStore = createLiveStore();
  const now = new Date().toISOString();
  for (const [id, email] of [['bot-layer', 'layer@sahara.local'], ['bot-backer', 'backer@sahara.local']]) {
    db.prepare(`INSERT INTO users (id, email, username, password_hash, balance, is_bot, created_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, email, email.split('@')[0], 'x', 1000000, 1, now);
  }
  const ev = { id: 'cbz-991001', home: 'Alpha XI', away: 'Beta XI' };
  liveStore.upsertEvent({
    id: ev.id, sport: 'cricket', league: 'Test League', home: ev.home, away: ev.away,
    startTime: now, status: 'live', real: true, simulated: false, live: true,
    markets: [{ name: 'Match Winner', kind: 'match_winner', status: 'open',
      selections: [{ name: ev.home }, { name: ev.away }] }],
    score: null, statusText: 'live',
  }, null);
  // Fresh snapshot at NEW prices (1.80/2.10); resting offers at OLD prices.
  liveStore.ingestSnapshot({
    matchKey: 'alpha-xi-vs-beta-xi', home: ev.home, away: ev.away,
    receivedAt: now, ageSec: 5, version: '9.9.9',
    matchOdds: { selections: [
      { team: ev.home, back: { price: 1.80 }, lay: { price: 1.82 } },
      { team: ev.away, back: { price: 2.10 }, lay: { price: 2.12 } },
    ] },
    fancy: [],
  });
  for (const [botId, side, price, sel] of [
    ['bot-layer', 'lay', 1.72, ev.home], ['bot-backer', 'back', 1.70, ev.home],
    ['bot-layer', 'lay', 2.02, ev.away], ['bot-backer', 'back', 2.00, ev.away],
  ]) {
    db.prepare(`INSERT INTO exchange_offers
      (id, user_id, event_id, market, selection, side, odds, stake, escrow_locked, escrow_held, matched_stake, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      `offer-${ev.id}-${botId}-${side}-${sel.replace(/ /g, '')}`, botId, ev.id, 'Match Winner', sel, side, price, 100, 100, 100, 0, 'open', now, now);
  }
  const resting = () => db.prepare(
    "SELECT * FROM exchange_offers WHERE event_id = ? AND status IN ('open','partially_matched') ORDER BY selection, side",
  ).all(ev.id);

  // The chunked call returns at once (planning only — a few SELECTs).
  const t0 = Date.now();
  const planned = exchange.refreshBotLiquidityChunked(db, liveStore, changeBalance);
  const returnMs = Date.now() - t0;
  assert.equal(planned.chunked, true);
  assert.equal(planned.refreshed, 4, '4 cancels planned');
  assert.equal(planned.posted, 4, '4 creates planned');
  assert.ok(returnMs < 2000, `chunked call should return fast, took ${returnMs}ms`);
  // Nothing has moved yet at return time — the work drains in the background.
  assert.equal(resting().filter((o) => o.odds === 1.70 || o.odds === 1.72).length, 2,
    'old-price offers still resting at return time');

  // A second call while the first drains is skipped, not queued.
  const skipped = exchange.refreshBotLiquidityChunked(db, liveStore, changeBalance);
  assert.equal(skipped.skipped, true);

  // Wait for the background work (generous timeout for slow CI).
  const deadline = Date.now() + 15000;
  let done = false;
  while (Date.now() < deadline) {
    const rows = resting();
    if (rows.length === 4 && rows.every((o) => [1.8, 1.82, 2.1, 2.12].includes(o.odds))) { done = true; break; }
    await sleep(100);
  }
  assert.ok(done, 'chunked refresh did not finish with the new prices in 15s');
  const rows = resting();
  assert.deepEqual(rows.map((o) => o.odds).sort(), [1.8, 1.82, 2.1, 2.12]);
  // Same end state as the synchronous refresh: one more sync refresh at
  // unchanged prices does nothing (all offers already at the fresh price).
  const again = exchange.refreshBotLiquidity(db, liveStore, changeBalance);
  assert.equal(again.posted, 0, 'sync refresh after chunked: no re-posts');
  assert.equal(again.refreshed, 0, 'sync refresh after chunked: no cancels');
});
