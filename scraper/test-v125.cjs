// Targeted test for scraper v1.2.5 (slice 3):
//  (a) a "PTE…" Matched-total line NEVER becomes a fancy row name
//      (live bug: fancy rows named "PTE73,472,548.46" on NZ vs India
//      and other matches, scraper v3.3);
//  (b) a trailing "Ball Running" overlay — innerText order
//      name -> prices -> overlay — nulls the row's prices and flags
//      ballRunning: true (fancy + Match Odds/Bookmaker).
// Run: NODE_ENV=test node test-v125.cjs   (from this directory)
// Exit 0 = all pass, 1 = any failure. No browser needed: document is stubbed.
'use strict';

process.env.NODE_ENV = 'test';
const { extractFullMarket, TEAM_ALIASES } = require('./server.js');

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log(`PASS: ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`);
  }
}

// Page text as the reference site renders it (innerText lines): the
// Matched total leaks into the fancy section as bare "PTE…" lines, each
// followed by four numbers (the next real row's prices in the live
// snapshots); one fancy row has its "Ball Running" overlay AFTER its
// prices; one Match Odds row likewise.
global.document = {
  title: 'New Zealand vs India',
  body: {
    innerText: [
      'New Zealand',
      '73%',
      'India',
      '27%',
      'Match Odds',
      'Matched',
      'PTE73,472,548.46',
      'New Zealand',
      '50',
      '21',
      '55',
      '45',
      'India',
      '32',
      '26',
      '34',
      '51',
      'Ball Running',
      'The Draw',
      '1.02',
      '119K',
      '1.03',
      '150K',
      'Bookmaker Market',
      'New Zealand',
      'Suspend',
      'India',
      'Suspend',
      'The Draw',
      '3',
      '4',
      'Fancy Bet',
      'All',
      'Fancy',
      'Ball by Ball',
      'PTE73,472,548.46',
      '60',
      '70',
      '1.04',
      '1.05',
      'PTE68,740.85',
      '1.18',
      '1.19',
      '6.2',
      '6.6',
      '20 Over IND',
      '151',
      '100',
      '152',
      '100',
      '17 Over IND',
      '118',
      '100',
      '119',
      '100',
      'Ball Running',
      '2nd Wkt IND (2)',
      '88',
      '110',
      '88',
      '90',
    ].join('\n'),
  },
};

const out = extractFullMarket(TEAM_ALIASES);

// ---- (a) PTE lines are never row names ------------------------------------
const pteRows = out.fancy.filter((r) => /^PTE/i.test(r.name));
check('fancy: no row named after the Matched total (PTE…)', pteRows.length === 0, pteRows);
const moPte = out.matchOdds.selections.filter((s) => /^PTE/i.test(s.team));
check('match odds: no selection named after the Matched total', moPte.length === 0, moPte);
check('fancy: real rows still parse (3 rows)', out.fancy.length === 3, out.fancy);
check('fancy: 20 Over IND keeps its prices',
  out.fancy.some((r) => r.name === '20 Over IND' && r.no.price === 151 && r.yes.price === 152),
  out.fancy);
check('fancy: 2nd Wkt IND (2) keeps its prices',
  out.fancy.some((r) => r.name === '2nd Wkt IND (2)' && r.no.price === 88 && r.yes.price === 88),
  out.fancy);

// ---- (b) trailing Ball Running overlay ------------------------------------
const trailing = out.fancy.find((r) => r.name === '17 Over IND');
check('fancy: trailing overlay row exists', !!trailing, out.fancy);
check('fancy: trailing overlay row is ballRunning', trailing && trailing.ballRunning === true, trailing);
check('fancy: trailing overlay row prices KEPT for display (owner 1 Dec 06:02)',
  trailing && trailing.no.price === 118 && trailing.yes.price === 119, trailing);

const indiaMO = out.matchOdds.selections.find((s) => s.team === 'India');
check('match odds: trailing overlay row exists', !!indiaMO, out.matchOdds.selections);
check('match odds: trailing overlay row is ballRunning', indiaMO && indiaMO.ballRunning === true, indiaMO);
check('match odds: trailing overlay row prices KEPT for display (owner 1 Dec 06:02)',
  indiaMO && indiaMO.back && indiaMO.back.price === 32 && indiaMO.back.amount === '26' && indiaMO.lay && indiaMO.lay.price === 34 && indiaMO.lay.amount === '51', indiaMO);
const nzMO = out.matchOdds.selections.find((s) => s.team === 'New Zealand');
check('match odds: untouched row still has prices',
  nzMO && nzMO.back && nzMO.back.price === 50 && nzMO.lay.price === 55, nzMO);

// ---- v1.2.4 regressions ----------------------------------------------------
const bmNZ = out.bookmaker.selections.find((s) => s.team === 'New Zealand');
check('bookmaker: single Suspend token still forms a row', !!bmNZ, out.bookmaker.selections);
check('bookmaker: suspended row has null prices', bmNZ && bmNZ.back === null && bmNZ.lay === null, bmNZ);
check('bookmaker: The Draw keeps its prices',
  out.bookmaker.selections.some((s) => s.team === 'The Draw' && s.back.price === 3 && s.lay.price === 4),
  out.bookmaker.selections);

// ---- coordinator's live-check examples (04:36) --------------------------
// Realistic fancy rows whose names must survive BOTH overlay orders:
// overlay before the prices AND overlay after the prices.
global.document.body.innerText = [
  'Abu Dhabi Knight Riders',
  '73%',
  'Dubai Capitals',
  '27%',
  'Fancy Bet',
  'All',
  'Fancy',
  'Ball by Ball',
  '20 Over ADKR',
  'Ball Running',
  '6th Wkt ADKR Run Bhav',
  '88',
  '110',
  '88',
  '90',
  'Ball Running',
].join('\n');
const out2 = extractFullMarket(TEAM_ALIASES);
check('fancy: overlay-before-prices keeps the real name ("20 Over ADKR")',
  out2.fancy.some((r) => r.name === '20 Over ADKR' && r.ballRunning === true && r.no.price === null),
  out2.fancy);
check('fancy: overlay-after-prices keeps the real name ("6th Wkt ADKR Run Bhav")',
  out2.fancy.some((r) => r.name === '6th Wkt ADKR Run Bhav' && r.ballRunning === true && r.no.price === 88 && r.yes.price === 88),
  out2.fancy);
check('fancy: no row is named "Ball Running"',
  !out2.fancy.some((r) => /^Ball Running$/i.test(r.name)), out2.fancy);

if (failures) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll v1.2.5 checks passed.');
