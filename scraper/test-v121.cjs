// Unit-style checks for scraper v1.2.1 fixes (no browser needed).
//   (a) a snapshot with null home/away is NOT pushed (no POST attempted)
//   (b) title fallback "Hyderabad (V) vs Lucknow (V)" yields valid teams + matchKey
//   (c) a 400 response body is captured in lastPushError
//   (+) control: a valid snapshot pushes fine (200 path)
// Run: NODE_ENV=test node test-v121.cjs   (from this directory)
// Exit 0 = all pass, 1 = any failure.

process.env.NODE_ENV = 'test';
const { buildSnapshot, parseTitleTeams, pushToBackend } = require('./server.js');

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log(`PASS: ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`);
  }
}

function freshEntry(eventId) {
  return {
    eventId, lastPushedJson: null, lastPushAt: null,
    lastPushOk: null, lastPushError: null, lastPushAttemptAt: 0,
  };
}

// Minimal raw extract: fancy rows only, no teams anywhere in the DOM.
function fancyOnlyRaw(pageTitle) {
  return {
    pageTitle: pageTitle || 'Market',
    league: null, venue: null, codeScores: {}, battingTeam: null, statusText: null,
    winProbability: [],
    ballByBall: [],
    matchOdds: { matched: null, matchedValue: null, selections: [] },
    bookmaker: { title: null, selections: [] },
    fancy: [{ name: '20 Over HYD', no: { price: 156, amount: '1000' }, yes: { price: 157, amount: '1000' }, result: null }],
    sectionsFound: { score: false, winProbability: false, ballByBall: false, matchOdds: false, bookmaker: false, fancy: true },
    notes: ['Match Odds heading not found on page'],
  };
}

async function main() {
  // ---- (b) parseTitleTeams ----
  check('parseTitleTeams "Hyderabad (V) vs Lucknow (V)"',
    JSON.stringify(parseTitleTeams('Hyderabad (V) vs Lucknow (V)')) === JSON.stringify({ home: 'Hyderabad', away: 'Lucknow' }),
    parseTitleTeams('Hyderabad (V) vs Lucknow (V)'));
  check('parseTitleTeams "New Zealand vs India"',
    JSON.stringify(parseTitleTeams('New Zealand vs India')) === JSON.stringify({ home: 'New Zealand', away: 'India' }),
    parseTitleTeams('New Zealand vs India'));
  check('parseTitleTeams "Abu Dhabi Knight Riders vs MI Emirates"',
    JSON.stringify(parseTitleTeams('Abu Dhabi Knight Riders vs MI Emirates')) === JSON.stringify({ home: 'Abu Dhabi Knight Riders', away: 'MI Emirates' }));
  check('parseTitleTeams "Live Cricket" -> null', parseTitleTeams('Live Cricket') === null);
  check('parseTitleTeams null -> null', parseTitleTeams(null) === null);
  check('parseTitleTeams strips " - Live" suffix',
    JSON.stringify(parseTitleTeams('India - Live vs Pakistan')) === JSON.stringify({ home: 'India', away: 'Pakistan' }));

  // ---- (b) buildSnapshot title fallback ----
  const snapB = buildSnapshot(fancyOnlyRaw('Market'), 'Hyderabad (V) vs Lucknow (V)');
  check('buildSnapshot fallback: home Hyderabad', snapB.home === 'Hyderabad', snapB.home);
  check('buildSnapshot fallback: away Lucknow', snapB.away === 'Lucknow', snapB.away);
  check('buildSnapshot fallback: matchKey hyderabad-vs-lucknow', snapB.matchKey === 'hyderabad-vs-lucknow', snapB.matchKey);
  check('buildSnapshot fallback: title "Hyderabad vs Lucknow"', snapB.title === 'Hyderabad vs Lucknow', snapB.title);

  // pageTitle fallback when no list title is given
  const snapP = buildSnapshot(fancyOnlyRaw('New Zealand vs India'), null);
  check('buildSnapshot pageTitle fallback: home New Zealand', snapP.home === 'New Zealand', snapP.home);
  check('buildSnapshot pageTitle fallback: matchKey new-zealand-vs-india', snapP.matchKey === 'new-zealand-vs-india', snapP.matchKey);

  // No title anywhere -> null teams, null matchKey
  const snapN = buildSnapshot(fancyOnlyRaw('Live Cricket'), 'Live Cricket');
  check('buildSnapshot no-title: home null', snapN.home === null, snapN.home);
  check('buildSnapshot no-title: matchKey null', snapN.matchKey === null, snapN.matchKey);

  // Selections win over the fallback (fallback must NOT override real teams)
  const rawSel = fancyOnlyRaw('Market');
  rawSel.matchOdds.selections = [
    { team: 'New Zealand', back: { price: 2.8, amount: null }, lay: { price: null, amount: null }, suspended: false },
    { team: 'India', back: { price: 1.36, amount: null }, lay: { price: null, amount: null }, suspended: false },
  ];
  const snapS = buildSnapshot(rawSel, 'Hyderabad (V) vs Lucknow (V)');
  check('buildSnapshot real selections win: home New Zealand', snapS.home === 'New Zealand', snapS.home);
  check('buildSnapshot real selections win: matchKey new-zealand-vs-india', snapS.matchKey === 'new-zealand-vs-india', snapS.matchKey);

  // v1.2.2: GENERIC selections (Over/Under) lose to the title teams —
  // the old behaviour pushed "over-vs-under" as a match.
  const rawGen = fancyOnlyRaw('Market');
  rawGen.matchOdds.selections = [
    { team: 'Over', back: { price: 2.8, amount: null }, lay: { price: null, amount: null }, suspended: false },
    { team: 'Under', back: { price: 1.36, amount: null }, lay: { price: null, amount: null }, suspended: false },
  ];
  const snapG = buildSnapshot(rawGen, 'Hyderabad (V) vs Lucknow (V)');
  check('buildSnapshot generic selections lose: home Hyderabad', snapG.home === 'Hyderabad', snapG.home);
  check('buildSnapshot generic selections lose: away Lucknow', snapG.away === 'Lucknow', snapG.away);
  check('buildSnapshot generic selections lose: matchKey hyderabad-vs-lucknow', snapG.matchKey === 'hyderabad-vs-lucknow', snapG.matchKey);

  // ---- (a) + (c) pushToBackend (stub global fetch) ----
  const fetchCalls = [];
  const warns = [];
  const origFetch = global.fetch;
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); origWarn(...args); };

  // (a) null-matchKey snapshot must NOT be pushed
  global.fetch = async () => { fetchCalls.push(1); return { ok: true, status: 200 }; };
  const entryA = freshEntry('evt-no-teams');
  await pushToBackend(entryA, snapN);
  check('(a) null-matchKey snapshot: no POST attempted', fetchCalls.length === 0, fetchCalls.length);
  check('(a) null-matchKey snapshot: marked seen (no retry spam)', entryA.lastPushedJson !== null);
  check('(a) null-matchKey snapshot: skip logged',
    warns.some((w) => w.includes('skip push') && w.includes('evt-no-teams') && w.includes('matchKey null')),
    warns);
  check('(a) null-matchKey snapshot: lastPushAt stays null (no attempt)', entryA.lastPushAt === null);

  // (c) 400 body is captured
  global.fetch = async () => {
    fetchCalls.push(1);
    return { ok: false, status: 400, text: async () => '{"error":"matchKey is required (slug like home-vs-away)"}' };
  };
  const entryC = freshEntry('evt-400');
  const validSnap = buildSnapshot({
    ...fancyOnlyRaw('Market'),
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'New Zealand', back: { price: 9.8, amount: '10000' }, lay: { price: 10.5, amount: '5000' }, suspended: false },
        { team: 'India', back: { price: 11.5, amount: '20000' }, lay: { price: 12.5, amount: '8000' }, suspended: false },
      ],
    },
  }, null);
  check('setup: valid snapshot has matchKey', validSnap.matchKey === 'new-zealand-vs-india', validSnap.matchKey);
  await pushToBackend(entryC, validSnap);
  check('(c) 400: lastPushOk false', entryC.lastPushOk === false, entryC.lastPushOk);
  check('(c) 400: lastPushError has status', entryC.lastPushError && entryC.lastPushError.includes('backend 400'), entryC.lastPushError);
  check('(c) 400: lastPushError has backend body', entryC.lastPushError && entryC.lastPushError.includes('matchKey is required'), entryC.lastPushError);
  check('(c) 400: warn log has body', warns.some((w) => w.includes('backend push rejected') && w.includes('matchKey is required')), warns);

  // (+) control: 200 path still works
  global.fetch = async () => { fetchCalls.push(1); return { ok: true, status: 200 }; };
  const entryOk = freshEntry('evt-ok');
  await pushToBackend(entryOk, validSnap);
  check('control: 200 push sets lastPushOk true', entryOk.lastPushOk === true, entryOk.lastPushOk);
  check('control: 200 push clears lastPushError', entryOk.lastPushError === null, entryOk.lastPushError);

  global.fetch = origFetch;
  console.warn = origWarn;

  console.log(failures === 0 ? '\nALL UNIT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error('TEST CRASH:', err); process.exit(1); });
