'use strict';
// Tests for the REAL cricket data wiring (server/realdata.js).
// No network: the parser is fed the saved real Crex sample plus
// fabricated payloads driven through the exact production ingest path.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-real-')), 'test.db');
process.env.SAHARA_BALL_MS = '60000'; // live engine is never started here
const { server } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const {
  parseCrexTopMatches, classifyOutcome, ingestPayload, oversToBalls, marketsForReal,
} = require('../server/realdata');

// Same ledger-writing balance helper the server uses (index.js keeps its
// own copy; settlement only depends on this behaviour).
function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload(db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets);
const { parseCrexTopMatches: parseHome, marketsForReal: mktsFor } = require('../server/realdata');
// POST /bets is deleted (rebuild B-1): tests that need a bets-table row
// insert it directly (the row + the stake debit), which is what the old
// route did before returning.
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
const userIdOf = (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;

let base; let token; let adminToken;
const call = async (method, p, body, auth) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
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
  token = await adminCreateToken('real@example.com'); // starts with 5000 play credits
});
after(() => server.close());

// Fabricated Crex-shaped payload builder (parser/settlement tests).
// `state` is Preview / In Progress / Complete; `status` is the feed's
// result/status text (used as `res` for finished matches). `score` uses
// the old per-team innings shape and is converted to Crex j/k/l/m strings.
const fakePayload = ({ matchId, state, status, format = 'T20', t1 = 'Alpha XI', t2 = 'Beta XI', score = null }) => {
  // Crex `n` code: l = floor(n/4) gives 0 upcoming / 1 live / 2 finished;
  // n%4 gives the format (0 T20, 1 ODI, 2 TEST).
  const nBase = format === 'ODI' ? 1 : format === 'TEST' ? 2 : 0;
  const nCode = state === 'Preview' ? nBase : state === 'In Progress' ? nBase + 4 : nBase + 8;
  const innStr = (inn) => (inn ? `${inn.runs}/${inn.wickets}(${inn.overs}` : null);
  const j = innStr(score && score.team1Score && score.team1Score.inngs1);
  const k = innStr(score && score.team2Score && score.team2Score.inngs1);
  const l = innStr(score && score.team1Score && score.team1Score.inngs2);
  const m = innStr(score && score.team2Score && score.team2Score.inngs2);
  const dCode = state === 'Complete' || k ? 2 : 1;
  return {
    topMatches: {
      [String(matchId)]: {
        b: 'T1', c: 'T2', d: dCode, e: '1', f: 0, fo: format, g: '', h: '', i: '',
        j, k, l, m, n: nCode, n1: 0, oi: '1', or: 0, q: 'S1',
        res: state === 'Complete' ? status : null,
        a: state === 'Complete' ? '' : state === 'In Progress' ? '^0' : '&21test',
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

// ------------------------------------------------------------- unit: parser
test('parser: saved real Crex sample parses into real matches', () => {
  const topMatches = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', '..', 'research', 'crex-topmatches-sample.json'), 'utf8'));
  const mapping = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', '..', 'research', 'crex-mapping-sample.json'), 'utf8'));
  const matches = parseCrexTopMatches({ topMatches, mapping });
  assert.ok(matches.length >= 10, `expected >=10 matches, got ${matches.length}`);
  const test_match = matches.find((m) => m.home === 'New Zealand' && m.away === 'India');
  assert.ok(test_match, 'NZ vs India present');
  assert.equal(test_match.matchFormat, 'TEST');
  assert.equal(test_match.status, 'live'); // "Stumps" maps to live
  assert.equal(test_match.score.team1.length, 2); // two NZ innings
  assert.equal(test_match.score.team1[0].runs, 356);
  assert.equal(test_match.score.team2[1].runs, 115);
  const live = matches.find((m) => m.home === 'Abu Dhabi Knight Riders');
  assert.equal(live.status, 'live');
  assert.equal(live.score.team1[0].runs, 62);
  assert.equal(live.score.team1[0].wickets, 4);
  assert.equal(live.id, `cbz-${live.sourceId}`);
  const upcoming = matches.find((m) => m.home === 'South Africa' && m.away === 'Bangladesh');
  assert.ok(upcoming, 'SA vs Bangladesh present');
  assert.equal(upcoming.status, 'upcoming');
  const finished = matches.find((m) => m.home === 'Pakistan A');
  assert.ok(finished, 'PAK-A vs SL-A present');
  assert.equal(finished.status, 'finished');
  assert.equal(finished.statusText, 'SL-A won by 1 wicket');
});

test('oversToBalls: cricket notation, not decimal maths', () => {
  assert.equal(oversToBalls(8.2), 50);
  assert.equal(oversToBalls(19.6), 120);
  assert.equal(oversToBalls(0), 0);
  assert.equal(oversToBalls(50), 300);
});

test('classifyOutcome: winner / void / unknown are never guessed', () => {
  assert.deepEqual(
    classifyOutcome('Sri Lanka A won by 1 wkt', 'Pakistan A', 'Sri Lanka A', 'PAK A', 'SL A'),
    { type: 'winner', winner: 'Sri Lanka A' });
  assert.deepEqual(
    classifyOutcome('India won by 5 wickets', 'New Zealand', 'India', 'NZ', 'IND'),
    { type: 'winner', winner: 'India' });
  assert.equal(classifyOutcome('Match drawn', 'A', 'B').type, 'void');
  assert.equal(classifyOutcome('Abandoned', 'A', 'B').type, 'void');
  assert.equal(classifyOutcome('No result', 'A', 'B').type, 'void');
  assert.equal(classifyOutcome('Match tied', 'A', 'B').type, 'void');
  assert.equal(classifyOutcome('A thriller at the Test Oval', 'A', 'B').type, 'unknown');
  assert.equal(classifyOutcome('', 'A', 'B').type, 'unknown');
});

test('markets: upcoming real T20 is near-even 1.90/1.90; Test has a Draw', () => {
  const t20 = marketsForReal({
    matchFormat: 'T20', status: 'upcoming', home: 'A', away: 'B',
    score: { team1: [], team2: [], battingTeam: null },
  });
  assert.deepEqual(t20[0].selections.map((s) => s.odds), [1.9, 1.9]);
  const testM = marketsForReal({
    matchFormat: 'TEST', status: 'upcoming', home: 'A', away: 'B',
    score: { team1: [], team2: [], battingTeam: null },
  });
  assert.deepEqual(testM[0].selections.map((s) => s.name), ['A', 'Draw', 'B']);
});

// ------------------------------------------------- integration via ingest
test('ingest: real upcoming match is listed with real:true and takes a bet', async () => {
  ingest(fakePayload({ matchId: 990001, state: 'Preview', status: 'Match starts soon' }));
  const events = (await call('GET', '/sports/events')).data;
  const ev = events.find((e) => e.id === 'cbz-990001');
  assert.ok(ev, 'real event listed');
  assert.equal(ev.real, true);
  assert.equal(ev.simulated, false);
  assert.equal(ev.home, 'Alpha XI');
  assert.equal(ev.status, 'upcoming');
  assert.deepEqual(ev.markets[0].selections.map((s) => s.odds), [1.9, 1.9]);

  const betId = insertBet(userIdOf('real@example.com'), ev.id,
    'Match Winner', 'Alpha XI', 1.9, 200);
  assert.ok(betId);
  assert.equal((await call('GET', '/wallet', null, token)).data.balance, 4800);
});

test('settlement (test): fabricated Complete payload pays the winner bet', async () => {
  const score = {
    team1Score: { inngs1: { inningsId: 1, runs: 180, wickets: 6, overs: 20 } },
    team2Score: { inngs1: { inningsId: 2, runs: 150, wickets: 9, overs: 20 } },
  };
  const out = ingest(fakePayload({
    matchId: 990001, state: 'Complete', status: 'Alpha XI won by 30 runs', score,
  }));
  assert.equal(out.settled, 1);
  const bets = (await call('GET', '/bets', null, token)).data;
  const mine = bets.find((b) => b.eventId === 'cbz-990001');
  assert.equal(mine.status, 'won');
  const wallet = (await call('GET', '/wallet', null, token)).data;
  assert.equal(wallet.balance, 4800 + Math.round(200 * 1.9)); // 5180
  const ev = (await call('GET', '/sports/events/cbz-990001')).data;
  assert.equal(ev.status, 'finished');
  assert.equal(ev.result.winner, 'Alpha XI');
  assert.equal(ev.result.real, true);
  // Re-ingesting the same Complete payload must NOT settle twice.
  const again = ingest(fakePayload({
    matchId: 990001, state: 'Complete', status: 'Alpha XI won by 30 runs', score,
  }));
  assert.equal(again.settled, 0);
  assert.equal((await call('GET', '/wallet', null, token)).data.balance, 5180);
});

test('settlement (test): drawn real match VOIDS and refunds the stake', async () => {
  ingest(fakePayload({ matchId: 990002, state: 'Preview', status: 'Match starts soon' }));
  const before = (await call('GET', '/wallet', null, token)).data.balance;
  const betId = insertBet(userIdOf('real@example.com'), 'cbz-990002',
    'Match Winner', 'Beta XI', 1.9, 300);
  assert.equal((await call('GET', '/wallet', null, token)).data.balance, before - 300);
  ingest(fakePayload({ matchId: 990002, state: 'Complete', status: 'Match drawn' }));
  const bets = (await call('GET', '/bets', null, token)).data;
  const mine = bets.find((b) => b.id === betId);
  assert.equal(mine.status, 'refunded');
  const wallet = (await call('GET', '/wallet', null, token)).data;
  assert.equal(wallet.balance, before); // stake fully refunded
  const ev = (await call('GET', '/sports/events/cbz-990002')).data;
  assert.equal(ev.result.void, true);
});

test('settlement (test): unparseable winner leaves the bet OPEN', async () => {
  ingest(fakePayload({ matchId: 990003, state: 'Preview', status: 'Match starts soon' }));
  const betId = insertBet(userIdOf('real@example.com'), 'cbz-990003',
    'Match Winner', 'Alpha XI', 1.9, 100);
  ingest(fakePayload({
    matchId: 990003, state: 'Complete', status: 'A thriller at the Test Oval',
  }));
  const bets = (await call('GET', '/bets', null, token)).data;
  const mine = bets.find((b) => b.id === betId);
  assert.equal(mine.status, 'open'); // never guessed
  const ev = (await call('GET', '/sports/events/cbz-990003')).data;
  assert.equal(ev.status, 'finished');
  assert.equal(ev.result.settlementPending, true);
});

// ------------------------------------------------------------ fancy markets
let fancyToken;
test('fancy markets: live match offers over/session markets with model lines', async () => {
  fancyToken = await adminCreateToken('fancy@example.com'); // 5000 play credits

  const score = {
    team1Score: { inngs1: { inningsId: 1, runs: 36, wickets: 1, overs: 4.0 } },
  };
  ingest(fakePayload({
    matchId: 990010, state: 'In Progress', status: 'Alpha XI innings in progress', score,
  }));
  const ev = (await call('GET', '/sports/events/cbz-990010')).data;
  const names = ev.markets.map((mk) => mk.name);
  assert.ok(names.includes('Current Over Runs (Over 5)'), `current over market: ${names}`);
  assert.ok(names.includes('Next Over Runs (Over 6)'), 'next over market');
  assert.ok(names.includes('Innings Total (Alpha XI)'), 'innings total market');
  assert.ok(names.includes('Fall of Next Wicket (Alpha XI)'), 'fall of wicket market');
  const cur = ev.markets.find((mk) => mk.name === 'Current Over Runs (Over 5)');
  // 0 balls of over 5 bowled, 36 off 24 so far -> projection 8.64 -> line 8.5
  assert.equal(cur.line, 8.5);
  assert.deepEqual(cur.selections.map((s) => s.name), ['Over 8.5', 'Under 8.5']);
  assert.ok(cur.selections.every((s) => s.odds >= 1.01));
  const total = ev.markets.find((mk) => mk.name === 'Innings Total (Alpha XI)');
  assert.equal(total.line, 173.5); // 36 + 96 balls of projection
});

test('fancy settlement (test): current-over bet settles when the over ends', async () => {
  // Over 5 progresses: 41/1 after 4.3 overs -> line moves to 9.5.
  ingest(fakePayload({
    matchId: 990010, state: 'In Progress', status: 'Alpha XI innings in progress',
    score: { team1Score: { inngs1: { inningsId: 1, runs: 41, wickets: 1, overs: 4.3 } } },
  }));
  let ev = (await call('GET', '/sports/events/cbz-990010')).data;
  const cur = ev.markets.find((mk) => mk.name === 'Current Over Runs (Over 5)');
  assert.equal(cur.line, 9.5);
  const fancyId = userIdOf('fancy@example.com');
  const before = (await call('GET', '/wallet', null, fancyToken)).data.balance;
  const placedOdds = cur.selections.find((s) => s.name === 'Over 9.5').odds;
  const betId = insertBet(fancyId, 'cbz-990010', cur.name, 'Over 9.5', placedOdds, 100);
  assert.equal((await call('GET', '/wallet', null, fancyToken)).data.balance, before - 100);
  // A next-over bet placed now must NOT settle when over 5 ends.
  const next = ev.markets.find((mk) => mk.name === 'Next Over Runs (Over 6)');
  const nextOdds = next.selections[0].odds;
  const bet2Id = insertBet(fancyId, 'cbz-990010', next.name, next.selections[0].name, nextOdds, 50);

  // Over 5 completes at exactly 5.0 overs, 47/1 -> over total = 47-36 = 11.
  ingest(fakePayload({
    matchId: 990010, state: 'In Progress', status: 'Alpha XI innings in progress',
    score: { team1Score: { inngs1: { inningsId: 1, runs: 47, wickets: 1, overs: 5.0 } } },
  }));
  const bets = (await call('GET', '/bets', null, fancyToken)).data;
  const mine = bets.find((b) => b.id === betId);
  assert.equal(mine.status, 'won'); // 11 > 9.5
  const stillOpen = bets.find((b) => b.id === bet2Id);
  assert.equal(stillOpen.status, 'open'); // over 6 has not ended yet
  const wallet = (await call('GET', '/wallet', null, fancyToken)).data;
  assert.equal(wallet.balance, before - 100 - 50 + Math.round(100 * placedOdds));

  ev = (await call('GET', '/sports/events/cbz-990010')).data;
  const settled = ev.markets.find((mk) => mk.name === 'Current Over Runs (Over 5)');
  assert.equal(settled.status, 'settled');
  assert.equal(settled.result.actual, 11);
  assert.equal(settled.result.winningSelection, 'Over 9.5');
  assert.ok(ev.markets.some((mk) => mk.name === 'Current Over Runs (Over 6)' && mk.status === 'open'),
    'market rolled to over 6');
  // A settled market takes no new bets — and the whole bookmaker path is
  // gone now (POST /bets deleted, B-1): the route itself is a 404.
  const late = await call('POST', '/bets',
    { eventId: 'cbz-990010', market: 'Current Over Runs (Over 5)', selection: 'Over 9.5', stake: 10 }, fancyToken);
  assert.equal(late.status, 404);

  // Over 6 completes at 6.0 overs, 55/1 -> over total = 55-47 = 8.
  // The next-over line was 8.5 (Over) -> the Over bet LOSES.
  ingest(fakePayload({
    matchId: 990010, state: 'In Progress', status: 'Alpha XI innings in progress',
    score: { team1Score: { inngs1: { inningsId: 1, runs: 55, wickets: 1, overs: 6.0 } } },
  }));
  const bets2 = (await call('GET', '/bets', null, fancyToken)).data;
  assert.equal(bets2.find((b) => b.id === bet2Id).status, 'lost');
});

test('fancy settlement (test): innings-total bet settles at innings end', async () => {
  ingest(fakePayload({
    matchId: 990011, state: 'In Progress', status: 'Alpha XI innings in progress',
    score: { team1Score: { inngs1: { inningsId: 1, runs: 150, wickets: 6, overs: 18.0 } } },
  }));
  const ev = (await call('GET', '/sports/events/cbz-990011')).data;
  const total = ev.markets.find((mk) => mk.name === 'Innings Total (Alpha XI)');
  assert.equal(total.line, 162.5); // 150 + 12 balls of projection
  const before = (await call('GET', '/wallet', null, fancyToken)).data.balance;
  const placedOdds = total.selections.find((s) => s.name === 'Under 162.5').odds;
  const betId = insertBet(userIdOf('fancy@example.com'), 'cbz-990011',
    total.name, 'Under 162.5', placedOdds, 100);

  // Match completes: Alpha XI finish on 158 — under the line.
  ingest(fakePayload({
    matchId: 990011, state: 'Complete', status: 'Alpha XI won by 10 runs',
    score: {
      team1Score: { inngs1: { inningsId: 1, runs: 158, wickets: 8, overs: 20 } },
      team2Score: { inngs1: { inningsId: 2, runs: 148, wickets: 9, overs: 20 } },
    },
  }));
  const bets = (await call('GET', '/bets', null, fancyToken)).data;
  assert.equal(bets.find((b) => b.id === betId).status, 'won'); // 158 < 162.5
  const wallet = (await call('GET', '/wallet', null, fancyToken)).data;
  assert.equal(wallet.balance, before - 100 + Math.round(100 * placedOdds));
  const done = (await call('GET', '/sports/events/cbz-990011')).data;
  const settledTotal = done.markets.find((mk) => mk.name === 'Innings Total (Alpha XI)');
  assert.equal(settledTotal.status, 'settled');
  assert.equal(settledTotal.result.actual, 158);
});

test('live odds (test): a one-sided chase prices the chasing side short', async () => {
  // Beta XI need 10 off 30 balls with 9 wickets in hand -> heavy favourites.
  const score = {
    team1Score: { inngs1: { inningsId: 1, runs: 100, wickets: 8, overs: 20 } },
    team2Score: { inngs1: { inningsId: 2, runs: 91, wickets: 1, overs: 15 } },
  };
  ingest(fakePayload({
    matchId: 990004, state: 'In Progress', status: 'Beta XI need 10 runs in 30 balls', score,
  }));
  const ev = (await call('GET', '/sports/events/cbz-990004')).data;
  assert.equal(ev.status, 'live');
  assert.equal(ev.real, true);
  const sels = Object.fromEntries(ev.markets[0].selections.map((s) => [s.name, s.odds]));
  assert.ok(sels['Beta XI'] < 1.3, `chasing side should be short, got ${sels['Beta XI']}`);
  assert.ok(sels['Alpha XI'] > 3, `defending side should be long, got ${sels['Alpha XI']}`);
  // And a bet can be placed on the LIVE real match, odds locked at placement.
  const betId = insertBet(userIdOf('real@example.com'), 'cbz-990004',
    'Match Winner', 'Beta XI', sels['Beta XI'], 50);
  const mine = (await call('GET', '/bets', null, token)).data.find((b) => b.id === betId);
  assert.equal(mine.odds, sels['Beta XI']);
  assert.equal(mine.status, 'open');
});

// ------------------------------------------------- sharpness + trend + sessions
test('sharpness (unit): one wicket in a tight chase swings the odds hard', () => {
  const mk = (wkts) => mktsFor(parseHome(fakePayload({
    matchId: 990020, state: 'In Progress', status: 'Beta XI chase',
    score: {
      team1Score: { inngs1: { inningsId: 1, runs: 180, wickets: 6, overs: 20 } },
      team2Score: { inngs1: { inningsId: 2, runs: 140, wickets: wkts, overs: 15.0 } },
    },
  }))[0])[0];
  const before = Object.fromEntries(mk(2).selections.map((s) => [s.name, s.odds]));
  const after = Object.fromEntries(mk(3).selections.map((s) => [s.name, s.odds]));
  assert.ok(after['Beta XI'] > before['Beta XI'] * 1.15,
    `wicket should lengthen chasing odds sharply: ${before['Beta XI']} -> ${after['Beta XI']}`);
  assert.ok(after['Alpha XI'] < before['Alpha XI'],
    'defending side shortens after the wicket');
});

test('trend: selections carry prevOdds and direction across polls', async () => {
  const score = (runs, wkts, overs) => ({
    team1Score: { inngs1: { inningsId: 1, runs: 180, wickets: 6, overs: 20 } },
    team2Score: { inngs1: { inningsId: 2, runs, wickets: wkts, overs } },
  });
  ingest(fakePayload({ matchId: 990022, state: 'In Progress', status: 'Beta XI chase', score: score(100, 1, 10.0) }));
  const ev1 = (await call('GET', '/sports/events/cbz-990022')).data;
  const beta1 = ev1.markets[0].selections.find((s) => s.name === 'Beta XI');
  assert.equal(beta1.trend, 'same'); // first sighting: nothing to compare
  assert.equal(beta1.prevOdds, beta1.odds);
  // A wicket falls and the chase stalls -> Beta's price must drift UP.
  ingest(fakePayload({ matchId: 990022, state: 'In Progress', status: 'Beta XI chase', score: score(101, 2, 10.1) }));
  const ev2 = (await call('GET', '/sports/events/cbz-990022')).data;
  const beta2 = ev2.markets[0].selections.find((s) => s.name === 'Beta XI');
  assert.equal(beta2.prevOdds, beta1.odds);
  assert.equal(beta2.trend, 'up');
  assert.ok(beta2.odds > beta1.odds);
});

test('session fancy (test): 5-over session offered, settles at the crossing', async () => {
  ingest(fakePayload({
    matchId: 990021, state: 'In Progress', status: 'Alpha XI innings in progress',
    score: { team1Score: { inngs1: { inningsId: 1, runs: 30, wickets: 0, overs: 3.0 } } },
  }));
  const ev = (await call('GET', '/sports/events/cbz-990021')).data;
  const s5 = ev.markets.find((mk) => mk.name === 'Session Runs — First 5 Overs (Alpha XI)');
  assert.ok(s5, '5-over session market offered');
  assert.equal(s5.line, 50.5); // 30 + 12 balls at the innings rate
  assert.ok(ev.markets.some((mk) => mk.name === 'Session Runs — First 10 Overs (Alpha XI)'),
    '10-over session market offered');
  const before = (await call('GET', '/wallet', null, fancyToken)).data.balance;
  const placedOdds = s5.selections.find((s) => s.name === 'Over 50.5').odds;
  const betId = insertBet(userIdOf('fancy@example.com'), 'cbz-990021',
    s5.name, 'Over 50.5', placedOdds, 100);

  // The 5-over mark is reached at 52/0 -> session actual 52 > 50.5, Over wins.
  ingest(fakePayload({
    matchId: 990021, state: 'In Progress', status: 'Alpha XI innings in progress',
    score: { team1Score: { inngs1: { inningsId: 1, runs: 52, wickets: 0, overs: 5.0 } } },
  }));
  const bets = (await call('GET', '/bets', null, fancyToken)).data;
  assert.equal(bets.find((b) => b.id === betId).status, 'won');
  const wallet = (await call('GET', '/wallet', null, fancyToken)).data;
  assert.equal(wallet.balance, before - 100 + Math.round(100 * placedOdds));
  const ev2 = (await call('GET', '/sports/events/cbz-990021')).data;
  const settled = ev2.markets.find((mk) => mk.name === s5.name);
  assert.equal(settled.status, 'settled');
  assert.equal(settled.result.actual, 52);
});

// ------------------------------------------------- score-card fields (B-9)
// Pure arithmetic on live Crex innings data — never guessed. Verified
// against the owner's exact reference card (NZ vs India Test, 1 Dec):
// 148-1, 62.2 ov, CRR 2.37, target 418, "India needs 270 runs to win",
// Over 63. The saved sample below is one ball earlier (115/1, 52.0 ov).
test('score fields: saved Crex sample — NZ vs India 115/1 (52.0 ov)', () => {
  const topMatches = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', '..', 'research', 'crex-topmatches-sample.json'), 'utf8'));
  const mapping = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', '..', 'research', 'crex-mapping-sample.json'), 'utf8'));
  const matches = parseCrexTopMatches({ topMatches, mapping });
  const nzInd = matches.find((m) => m.home === 'New Zealand' && m.away === 'India');
  assert.ok(nzInd, 'NZ vs India present');
  assert.equal(nzInd.crr, 2.21); // 115 / 52.0 overs
  assert.equal(nzInd.target, 418); // 356 + 307 + 1 - 246
  assert.equal(nzInd.needsRuns, 303); // 418 - 115
  assert.equal(nzInd.overNumber, 53); // floor(312/6) + 1
  assert.equal(nzInd.inningsLabel, '2nd Inn'); // 4th innings, India's 2nd
  // Day number is date-relative: PKT days from the match start (27 Nov)
  // to today, + 1. Computed independently here (same TZ rule).
  const pktDate = (ms) => new Intl.DateTimeFormat('en-CA',
    { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const expectedDay = Math.floor(
    (Date.parse(`${pktDate(Date.now())}T00:00:00Z`) - Date.parse(`${pktDate(1795730400000)}T00:00:00Z`)) / 86400000) + 1;
  assert.equal(nzInd.dayNumber, expectedDay);
  // Nothing un-derivable is ever present.
  assert.ok(!('batsmen' in nzInd) && !('bowler' in nzInd) && !('flag' in nzInd));
});

test('score fields: audit values — 148/1 (62.2 ov) -> CRR 2.37, needs 270, over 63', async () => {
  const payload = fakePayload({
    matchId: 990030, state: 'In Progress', status: 'India need 270 runs to win',
    format: 'TEST', t1: 'New Zealand', t2: 'India',
    score: {
      team1Score: {
        inngs1: { inningsId: 1, runs: 356, wickets: 10, overs: 116.3 },
        inngs2: { inningsId: 3, runs: 307, wickets: 5, overs: 75.0 },
      },
      team2Score: {
        inngs1: { inningsId: 2, runs: 246, wickets: 10, overs: 86.1 },
        inngs2: { inningsId: 4, runs: 148, wickets: 1, overs: 62.2 },
      },
    },
  });
  // Match started 4 PKT days ago -> Day 5.
  payload.topMatches['990030'].ti = Date.now() - 4 * 86400000;
  ingest(payload);
  const ev = (await call('GET', '/sports/events/cbz-990030')).data;
  assert.equal(ev.crr, 2.37); // 148 / 62.333 overs
  assert.equal(ev.target, 418);
  assert.equal(ev.needsRuns, 270);
  assert.equal(ev.overNumber, 63);
  assert.equal(ev.inningsLabel, '2nd Inn');
  assert.equal(ev.dayNumber, 5);
});

test('score fields: limited-overs chase — target 181, needs 41', () => {
  const matches = parseHome(fakePayload({
    matchId: 990031, state: 'In Progress', status: 'Beta XI need 41 runs',
    format: 'T20', t1: 'Alpha XI', t2: 'Beta XI',
    score: {
      team1Score: { inngs1: { inningsId: 1, runs: 180, wickets: 6, overs: 20 } },
      team2Score: { inngs1: { inningsId: 2, runs: 140, wickets: 2, overs: 15.0 } },
    },
  }));
  const m = matches[0];
  assert.equal(m.target, 181);
  assert.equal(m.needsRuns, 41);
  assert.equal(m.crr, 9.33); // 140 / 15.0 overs
  assert.equal(m.overNumber, 16);
  assert.equal(m.inningsLabel, '1st Inn'); // 2nd innings, Beta's 1st
  assert.equal(m.dayNumber, 1);
});

test('score fields: upcoming match has nulls (nothing to derive yet)', () => {
  const matches = parseHome(fakePayload({
    matchId: 990032, state: 'Preview', status: 'Match starts soon',
    format: 'T20', t1: 'Alpha XI', t2: 'Beta XI',
  }));
  const m = matches[0];
  assert.equal(m.crr, null);
  assert.equal(m.target, null);
  assert.equal(m.needsRuns, null);
  assert.equal(m.inningsLabel, null);
  assert.equal(m.overNumber, null);
  assert.equal(m.dayNumber, 1);
});
