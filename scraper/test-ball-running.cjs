// Targeted test for scraper v1.2.4 (B-4a): "Ball Running" is recognised
// alongside "Suspend" in Match Odds + Bookmaker + Fancy, and emitted as
// per-selection / per-row `ballRunning: boolean`.
// Run: NODE_ENV=test node test-ball-running.cjs   (from this directory)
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

// Page text as the reference site renders it (innerText lines): a
// single-line "Ball Running", a split "Ball" / "Running", a lone
// "Suspend", a normal row, and the same three shapes in Fancy.
global.document = {
  title: 'Abu Dhabi Knight Riders vs MI Emirates',
  body: {
    innerText: [
      'Abu Dhabi Knight Riders',
      '73%',
      'MI Emirates',
      '27%',
      'Match Odds',
      'Matched',
      'PTE45,454,309.56',
      'Abu Dhabi Knight Riders',
      'Ball Running',
      'MI Emirates',
      'Ball',
      'Running',
      'Bookmaker Market',
      'Abu Dhabi Knight Riders',
      'Suspend',
      'MI Emirates',
      '1.35',
      '1.36',
      'Fancy Bet',
      '20 Over ADKR',
      'Ball Running',
      '17 Over ADKR',
      '118',
      '100',
      '119',
      '100',
      '15 Over ADKR',
      'Ball',
      'Running',
    ].join('\n'),
  },
};

const out = extractFullMarket(TEAM_ALIASES);

// ---- Match Odds -----------------------------------------------------------
check('match odds: 2 rows parsed', out.matchOdds.selections.length === 2, out.matchOdds.selections);
const moAdkr = out.matchOdds.selections.find((s) => s.team === 'Abu Dhabi Knight Riders');
const moMie = out.matchOdds.selections.find((s) => s.team === 'MI Emirates');
check('match odds ADKR: ballRunning true (single line)', moAdkr && moAdkr.ballRunning === true, moAdkr);
check('match odds ADKR: prices null while ball running', moAdkr && moAdkr.back === null && moAdkr.lay === null, moAdkr);
check('match odds ADKR: not suspended', moAdkr && moAdkr.suspended === false, moAdkr);
check('match odds MIE: ballRunning true (split Ball/Running lines)', moMie && moMie.ballRunning === true, moMie);
check('match odds MIE: prices null while ball running', moMie && moMie.back === null && moMie.lay === null, moMie);

// ---- Bookmaker ------------------------------------------------------------
check('bookmaker: 2 rows parsed', out.bookmaker.selections.length === 2, out.bookmaker.selections);
const bmAdkr = out.bookmaker.selections.find((s) => s.team === 'Abu Dhabi Knight Riders');
const bmMie = out.bookmaker.selections.find((s) => s.team === 'MI Emirates');
check('bookmaker ADKR: single Suspend token still forms a row', !!bmAdkr, bmAdkr);
check('bookmaker ADKR: suspended true, ballRunning false', bmAdkr && bmAdkr.suspended === true && bmAdkr.ballRunning === false, bmAdkr);
check('bookmaker ADKR: prices null while suspended', bmAdkr && bmAdkr.back === null && bmAdkr.lay === null, bmAdkr);
check('bookmaker MIE: normal row parses with ballRunning false', bmMie && bmMie.ballRunning === false && bmMie.suspended === false, bmMie);
check('bookmaker MIE: prices kept', bmMie && bmMie.back && bmMie.back.price === 1.35 && bmMie.lay && bmMie.lay.price === 1.36, bmMie);

// ---- Fancy ---------------------------------------------------------------
check('fancy: 3 rows parsed', out.fancy.length === 3, out.fancy);
const f20 = out.fancy.find((r) => r.name === '20 Over ADKR');
const f17 = out.fancy.find((r) => r.name === '17 Over ADKR');
const f15 = out.fancy.find((r) => r.name === '15 Over ADKR');
check('fancy 20 Over: ballRunning true (single line)', f20 && f20.ballRunning === true, f20);
check('fancy 20 Over: prices null while ball running', f20 && f20.no.price === null && f20.yes.price === null, f20);
check('fancy 17 Over: normal row, ballRunning false', f17 && f17.ballRunning === false, f17);
check('fancy 17 Over: prices kept', f17 && f17.no.price === 118 && f17.yes.price === 119, f17);
check('fancy 15 Over: ballRunning true (split Ball/Running lines)', f15 && f15.ballRunning === true, f15);

if (failures > 0) {
  console.log(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('\nAll ball-running checks passed.');
