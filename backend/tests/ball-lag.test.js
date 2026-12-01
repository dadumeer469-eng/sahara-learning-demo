'use strict';
// Ball-by-ball lag fix (1 Dec 2026): the Crex poller runs every 10 s (was
// 30 s) and broadcasts live-score changes over the WebSocket the moment a
// poll sees them, so the market page re-renders in ~1 s instead of waiting
// for its 30 s poll. No network: the poller is fed stubbed Crex payloads
// through its fetchImpl hook.
//   - poll 1 (1/0, 1.3 ov, over 2 = 1,0,0) -> onLiveScore fires once.
//   - poll 2 (2/0, 2.1 ov, over 2 = 1,0,0,0) -> fires again, new balls.
//   - poll 3 (unchanged) -> does NOT fire (no spurious broadcast).
//   - pollMs default is 10000 (floor 5000).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-ball-')), 'test.db');
process.env.SAHARA_BALL_MS = '60000';
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const {
  createRealDataPoller, TOP_MATCHES_URL, MAPPING_URL, SV3_URL,
} = require('../server/realdata');

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}

before(async () => {
  await new Promise((r) => server.listen(0, r));
});
after(() => server.close());

// One live T20 match, key 990051. `headline` is the Crex j-string
// ("runs/wkts(overs"), `balls` the SV3 ball-by-ball for over 2.
function makeFetch(headline, balls) {
  const top = {
    990051: {
      b: 'T1', c: 'T2', d: 2, e: '1', f: 0, fo: 'T20', g: '', h: '', i: '',
      j: headline, k: null, l: null, m: null, n: 4, n1: 0, oi: '1', or: 0, q: 'S1',
      res: null, a: '^0', t: 'T20', ti: Date.now(), v: 'V1',
    },
  };
  const mapping = {
    t: [
      { f_key: 'T1', n: 'Alpha XI', sn: 'ALP' },
      { f_key: 'T2', n: 'Beta XI', sn: 'BET' },
    ],
    s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
    v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
    p: [
      { f_key: 'P1', n: 'Alice Opener' },
      { f_key: 'P2', n: 'Bob Runner' },
      { f_key: 'B1', n: 'Carl Bowler' },
    ],
    u: [],
  };
  const sv3 = {
    p: 'P1.P2', q: '1.9', s: '0.4', b: 'B1', c: '1.9.0',
    rb: [
      { o: 1, i: 0, b: [{ u: '0' }, { u: '0' }, { u: '0' }, { u: '0' }, { u: '0' }, { u: '0' }], r: 0, ts: '0/0' },
      { o: 2, i: 0, b: balls.map((u) => ({ u })), r: 1, ts: headline.split('(')[0] },
    ],
  };
  return async (url) => {
    if (String(url).startsWith(TOP_MATCHES_URL)) return { ok: true, json: async () => top };
    if (String(url).startsWith(MAPPING_URL)) return { ok: true, json: async () => mapping };
    if (String(url).startsWith(SV3_URL)) return { ok: true, json: async () => sv3 };
    throw new Error(`unexpected fetch: ${url}`);
  };
}

test('ball lag: live-score changes broadcast on change, silent when unchanged', async () => {
  const calls = [];
  const poller = createRealDataPoller({
    db, liveStore, changeBalance, settleEvent, settleEventVoid, settleLineBets,
    fetchImpl: makeFetch('1/0(1.3', ['1', '0', '0']),
    onLiveScore: (updates) => calls.push(...updates),
  });
  // 10 s poll by default (was 30 s).
  assert.equal(poller.status().pollMs, 10000);

  // Poll 1 — new live match: fires once, with the new balls.
  const r1 = await poller.pollOnce();
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 1, `expected 1 score broadcast, got ${calls.length}`);
  assert.equal(calls[0].eventId, 'cbz-990051');
  assert.equal(calls[0].status, 'live');
  assert.equal(calls[0].score.team1[0].runs, 1);
  assert.equal(calls[0].score.team1[0].overs, 1.3);
  const over2 = calls[0].liveDetail.balls.find((o) => o.over === 2);
  assert.deepEqual(over2.balls, ['1', '0', '0']);

  // Poll 2 — one more ball bowled (2/0, 2.1 ov): fires again, new balls.
  // (The poller captures its fetch at build time, so a second poller
  // instance carries the new stub.)
  const poller2 = createRealDataPoller({
    db, liveStore, changeBalance, settleEvent, settleEventVoid, settleLineBets,
    fetchImpl: makeFetch('2/0(2.1', ['1', '0', '0', '0']),
    onLiveScore: (updates) => calls.push(...updates),
  });
  const r2 = await poller2.pollOnce();
  assert.equal(r2.ok, true);
  assert.equal(calls.length, 2, `expected 2 score broadcasts, got ${calls.length}`);
  assert.equal(calls[1].score.team1[0].runs, 2);
  assert.equal(calls[1].score.team1[0].overs, 2.1);
  const over2b = calls[1].liveDetail.balls.find((o) => o.over === 2);
  assert.deepEqual(over2b.balls, ['1', '0', '0', '0']);

  // Poll 3 — nothing changed: silent, no spurious broadcast.
  const r3 = await poller2.pollOnce();
  assert.equal(r3.ok, true);
  assert.equal(calls.length, 2, `expected still 2 broadcasts, got ${calls.length}`);

  // The mirror itself carries the new score (the REST shape agrees).
  const ev = liveStore.getEvent('cbz-990051');
  assert.equal(ev.score.team1[0].runs, 2);
  assert.equal(ev.liveDetail.balls.find((o) => o.over === 2).balls.length, 4);
});

// Finished matches must NOT re-broadcast on later unchanged polls
// (regression, found live 1 Dec ~10:30: the before-map held live
// matches only, so every already-finished match re-broadcast its stale
// score on every 10 s poll — the WS log showed the same 8 finished
// events every poll with identical server timestamps).
test('ball lag: finished match broadcasts once on finishing, then stays silent', async () => {
  const calls = [];
  const finFetch = (headline, balls, finished) => {
    const f = makeFetch(headline, balls);
    if (!finished) return f;
    // Same match, finished: n 8 + result text (mirrors the Complete
    // payloads the admin tests use).
    return async (url) => {
      const res = await f(url);
      if (String(url).startsWith(TOP_MATCHES_URL)) {
        const top = await res.json();
        top['990051'] = {
          ...top['990051'], n: 8, res: 'Match Drawn', a: '',
        };
        return { ok: true, json: async () => top };
      }
      return res;
    };
  };
  const poller = createRealDataPoller({
    db, liveStore, changeBalance, settleEvent, settleEventVoid, settleLineBets,
    fetchImpl: finFetch('2/0(2.1', ['1', '0', '0', '0'], false),
    onLiveScore: (updates) => calls.push(...updates),
  });
  // Live tick first (the match is already in the mirror from the
  // previous test at 2/0, 2.1 ov — an unchanged live poll stays silent).
  const r1 = await poller.pollOnce();
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 0, `unchanged live poll must stay silent, got ${calls.length}`);

  // The match finishes (same score, result set): exactly one broadcast.
  const pollerFin = createRealDataPoller({
    db, liveStore, changeBalance, settleEvent, settleEventVoid, settleLineBets,
    fetchImpl: finFetch('2/0(2.1', ['1', '0', '0', '0'], true),
    onLiveScore: (updates) => calls.push(...updates),
  });
  const r2 = await pollerFin.pollOnce();
  assert.equal(r2.ok, true);
  assert.equal(calls.length, 1, `finishing must broadcast once, got ${calls.length}`);
  assert.equal(calls[0].status, 'finished');

  // Two more unchanged finished polls: silent both times (the regression).
  const r3 = await pollerFin.pollOnce();
  assert.equal(r3.ok, true);
  assert.equal(calls.length, 1, `unchanged finished poll must stay silent, got ${calls.length}`);
  const r4 = await pollerFin.pollOnce();
  assert.equal(r4.ok, true);
  assert.equal(calls.length, 1, `second unchanged finished poll must stay silent, got ${calls.length}`);
});
