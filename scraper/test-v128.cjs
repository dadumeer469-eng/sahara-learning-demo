// Targeted test for scraper v1.2.8 (fake-fancy guard, owner 1 Dec 07:18):
//   The stopped NZ vs India market page carried five fancy rows named
//   only with times ("13:30", "13:40", "18:00", "20:00", "Tomorrow
//   13:45") — the IDENTICAL five on four other stopped pages — while the
//   reference site has NO such fancy at all. Wrong fancy = wrong bets =
//   big loss. A row "named" only with a time or a date is a lottery /
//   fixtures label, never a market: it must never be emitted, in either
//   the normal or the ball-running branch, and a page whose only "fancy"
//   rows are times yields an EMPTY fancy array (scrapeMatchPage then
//   treats the page as empty and pushes nothing).
//   (a) Stopped-page fixture (exact live India rows/prices) -> zero fancy.
//   (b) SA-style live fixture -> all real rows verbatim (names, prices,
//       Min/Max), Match Odds + Bookmaker parsed.
//   (c) Mixed fixture -> time rows dropped, real rows kept, in order;
//       a time row followed by "Ball Running" is dropped, never emitted
//       as a ball-running row.
//   (d) Name shapes: every time/date shape dropped, real market names kept.
// Run: NODE_ENV=test node test-v128.cjs   (from this directory)
// Exit 0 = all pass, 1 = any failure. No browser needed: document is stubbed.
'use strict';

process.env.NODE_ENV = 'test';
const {
  extractFullMarket, buildSnapshot, TEAM_ALIASES,
} = require('./server.js');

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log(`PASS: ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`);
  }
}
function setDoc(innerText, title) {
  global.document = { title: title || 'New Zealand vs India', body: { innerText } };
}

// ---- (a) Stopped India page: exact live rows/prices -----------------------
setDoc([
  'New Zealand vs India',
  'Match Stopped',
  'Fancy Bet',
  'All',
  'Fancy',
  'Ball by Ball',
  'Khadda',
  'Lottery',
  'Odd-Even',
  '13:30', '1.18', '1.19', '6.2', '6.6',
  '13:40', '1.83', '1.85', '2.18', '2.2',
  '18:00', '1.13', '1.17', '7', '10.5',
  '20:00', '2.18', '2.22', '1.81', '1.84',
  'Tomorrow 13:45', '2.06', '2.08', '1.92', '1.93',
].join('\n'));
const stopped = extractFullMarket(TEAM_ALIASES);
check('stopped page: zero fancy rows', stopped.fancy.length === 0, stopped.fancy);
check('stopped page: no time-named row anywhere',
  !stopped.fancy.some((r) => /13:30|13:40|18:00|20:00|Tomorrow/.test(r.name)), stopped.fancy);
check('stopped page: Match Odds empty', stopped.matchOdds.selections.length === 0, stopped.matchOdds);
check('stopped page: Bookmaker empty', stopped.bookmaker.selections.length === 0, stopped.bookmaker);
check('stopped page: no win probability (scrapeMatchPage would throw: no push)',
  stopped.winProbability.length === 0
  && stopped.matchOdds.selections.length === 0 && stopped.fancy.length === 0)
check('stopped page: diagnostic note counts the 5 dropped time rows',
  stopped.notes.some((n) => /dropped 5 time\/date-named/.test(n)), stopped.notes);

// ---- (b) SA-style live page: everything real, verbatim ---------------------
setDoc([
  'South Africa',
  '67%',
  'Bangladesh',
  '33%',
  'Match Odds',
  'Matched',
  'PTE74,037.30',
  'South Africa\t2.5\t100\t2.6\t50',
  'Bangladesh\t1.5\t200\t1.6\t80',
  'Bookmaker Market',
  'South Africa\t2.5\t2.6',
  'Bangladesh\t1.5\t1.6',
  'Fancy Bet',
  'All',
  'Fancy',
  'Ball by Ball',
  'Khadda',
  'Lottery',
  'Odd-Even',
  '50 Over SA Adv', '318', '100', '322', '100', 'Min/Max', '1.00 / 781.00',
  '1st Wkt SA Adv', '32', '50', '32', '50', 'Min/Max', '1.00 / 781.00',
  '1st Wkt BAN Adv', '22', '40', '22', '40', 'Min/Max', '1.00 / 781.00',
].join('\n'), 'South Africa vs Bangladesh');
const live = extractFullMarket(TEAM_ALIASES);
check('live page: Match Odds 2 selections', live.matchOdds.selections.length === 2, live.matchOdds);
check('live page: Bookmaker 2 selections', live.bookmaker.selections.length === 2, live.bookmaker);
check('live page: 3 real fancy rows kept', live.fancy.length === 3, live.fancy);
check('live page: fancy names verbatim',
  live.fancy.map((r) => r.name).join('|') === '50 Over SA Adv|1st Wkt SA Adv|1st Wkt BAN Adv', live.fancy);
check('live page: Min/Max verbatim on every row',
  live.fancy.every((r) => r.minMax === 'Min/Max 1.00 / 781.00'), live.fancy);
check('live page: first row No 318 Yes 322',
  live.fancy[0].no && live.fancy[0].no.price === 318 && live.fancy[0].yes && live.fancy[0].yes.price === 322, live.fancy[0]);
check('live page: no time-drop note (nothing dropped)',
  !live.notes.some((n) => /dropped \d+ time\/date-named/.test(n)), live.notes);

// ---- (c) Mixed page: time rows dropped, real rows kept, in order -----------
setDoc([
  'Match Odds',
  'Matched',
  'PTE10,000.00',
  'New Zealand\t2.0\t10\t2.1\t10',
  'India\t1.8\t10\t1.9\t10',
  'Fancy Bet',
  'All',
  '20 Over ADKR', '156', '100', '157', '100', 'Min/Max', '1.00 / 1563.00',
  '13:30', '1.18', '1.19', '6.2', '6.6',
  '1st Wkt SA Adv', '32', '50', '32', '50',
  'Tomorrow 13:45', 'Ball Running', '2.06', '2.08', '1.92', '1.93',
  '16.3 Over ADKR', '160', '90', '161', '90',
].join('\n'));
const mixed = extractFullMarket(TEAM_ALIASES);
check('mixed page: exactly the 3 real rows, in order',
  mixed.fancy.length === 3
  && mixed.fancy.map((r) => r.name).join('|') === '20 Over ADKR|1st Wkt SA Adv|16.3 Over ADKR', mixed.fancy);
check('mixed page: time row followed by Ball Running is dropped, not a ball-running row',
  !mixed.fancy.some((r) => r.ballRunning) && mixed.fancy.length === 3, mixed.fancy);
check('mixed page: diagnostic note counts 2 dropped time rows',
  mixed.notes.some((n) => /dropped 2 time\/date-named/.test(n)), mixed.notes);
check('mixed page: first row Min/Max verbatim',
  mixed.fancy[0].minMax === 'Min/Max 1.00 / 1563.00', mixed.fancy[0]);

// ---- (d) Name shapes --------------------------------------------------------
setDoc([
  'Fancy Bet',
  'Today 09:30', '2.0', '10', '2.1', '10',
  '01 Dec', '2.0', '10', '2.1', '10',
  'Dec 1', '2.0', '10', '2.1', '10',
  '13:30:00', '2.0', '10', '2.1', '10',
  '1:30 PM', '2.0', '10', '2.1', '10',
  'Fall of Next Wicket', '2.0', '10', '2.1', '10',
  '20 Over ADKR', '156', '100', '157', '100',
].join('\n'));
const shapes = extractFullMarket(TEAM_ALIASES);
check('name shapes: 5 time/date rows dropped, 2 real rows kept',
  shapes.fancy.length === 2
  && shapes.fancy.map((r) => r.name).join('|') === 'Fall of Next Wicket|20 Over ADKR', shapes.fancy);
check('name shapes: diagnostic note counts 5 dropped time rows',
  shapes.notes.some((n) => /dropped 5 time\/date-named/.test(n)), shapes.notes);

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
