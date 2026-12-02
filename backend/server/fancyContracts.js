'use strict';
// ===========================================================================
// FANCY MARKET CONTRACTS (Exchange Engine Module 5) — server/fancyContracts.js
//
// A fancy row is a YES/NOT bet on a runs line: the pair's `odds` ARE
// the agreed line (not decimal odds), the pot is 1:1 (2 * stake), and
// the winner is decided by the row's ACTUAL contract — YES and NOT are
// opposite outcomes per each market type's own rule, never assumed
// identical. This module is the single place that knows those rules;
// settleFancyRow (server/exchange.js) resolves every numeric result
// through it.
//
// MARKET TYPES (row name -> contract, see classifyFancyRow):
//   Runs             — total-runs lines ("Total Runs", "1st Innings
//                      Runs", ...): YES wins when actual >= line,
//                      NOT wins when actual < line. Equality is a YES
//                      win (the historical rule — preserved).
//   Overs            — runs in a fixed overs block ("20 Over ADKR",
//                      "1st 6 Overs", ...): same >= rule as Runs.
//   Wickets          — total wickets ("Total Wickets", "Wickets
//                      Fallen", ...): YES wins when actual >= line.
//   Team Performance — a team's performance points line: YES wins
//                      when actual >= line.
//   Player Runs      — one player's runs ("Player Runs - ..."): YES
//                      wins when actual >= line; VOID when the player
//                      did not bat (DNB — signalled by the result
//                      text, see VOID below).
//   Over/Under       — a line written as "Over <line>" / "Under
//                      <line>": YES wins when actual > line, NOT wins
//                      when actual < line, and actual == line is a
//                      PUSH -> VOID (both sides refunded). This is the
//                      one contract where equality is NOT a YES win.
//   Unknown          — default contract is Runs (>=). The old numeric
//                      rule (yes wins when actual >= pair odds) is
//                      preserved for every row the classifier cannot
//                      name, so existing behaviour never changes by
//                      surprise.
//
// OUTCOME FORMS (from parseFancyResult, server/exchange.js):
//   { type: 'yes' } / { type: 'no' } — the result text names the side.
//   { type: 'void' }                 — void / cancelled / abandoned.
//   { type: 'numeric', value }       — a bare runs total; the contract
//                                      decides the winner from it.
// An explicit 'yes'/'no' result always wins over the numeric rule for
// that row (the reference site said so). A void result always refunds.
//
// PAYOUT IS ALWAYS 1:1 — the winner takes the 2*stake pot. NEVER
// stake*(line-1): the old preview bug that showed +15,600 for a
// 100-credit Yes at line 157 stays fixed (see tests).
// ===========================================================================

const CONTRACTS = {
  // YES wins on >=, NOT wins on <, no void on equality.
  Runs: {
    marketType: 'Runs',
    yesWinsWhen: 'actual runs >= line',
    notWinsWhen: 'actual runs < line',
    voidConditions: ['match abandoned / void result'],
    yesWins: (actual, line) => actual >= line,
    notWins: (actual, line) => actual < line,
    voidWhen: () => false,
  },
  Overs: {
    marketType: 'Overs',
    yesWinsWhen: 'actual runs in the overs block >= line',
    notWinsWhen: 'actual runs in the overs block < line',
    voidConditions: ['match abandoned / void result'],
    yesWins: (actual, line) => actual >= line,
    notWins: (actual, line) => actual < line,
    voidWhen: () => false,
  },
  Wickets: {
    marketType: 'Wickets',
    yesWinsWhen: 'actual wickets >= line',
    notWinsWhen: 'actual wickets < line',
    voidConditions: ['match abandoned / void result'],
    yesWins: (actual, line) => actual >= line,
    notWins: (actual, line) => actual < line,
    voidWhen: () => false,
  },
  'Team Performance': {
    marketType: 'Team Performance',
    yesWinsWhen: 'actual performance points >= line',
    notWinsWhen: 'actual performance points < line',
    voidConditions: ['match abandoned / void result'],
    yesWins: (actual, line) => actual >= line,
    notWins: (actual, line) => actual < line,
    voidWhen: () => false,
  },
  'Player Runs': {
    marketType: 'Player Runs',
    yesWinsWhen: 'player runs >= line',
    notWinsWhen: 'player runs < line',
    voidConditions: ['player did not bat (DNB)', 'match abandoned / void result'],
    yesWins: (actual, line) => actual >= line,
    notWins: (actual, line) => actual < line,
    // DNB is signalled by the result text (e.g. "DNB") — the caller
    // passes flags.didNotBat when the snapshot/result says so.
    voidWhen: (actual, line, flags) => Boolean(flags && flags.didNotBat),
  },
  'Over/Under': {
    marketType: 'Over/Under',
    yesWinsWhen: 'actual runs > line (strictly over) for an "Over" row; actual runs < line (strictly under) for an "Under" row',
    notWinsWhen: 'the opposite side of the row',
    voidConditions: ['actual == line (push)', 'match abandoned / void result'],
    // Direction is decided by the row name in resolveFancyOutcome
    // ("Over 150" -> YES means over; "Under 150" -> YES means under).
    // These predicates are the "Over" direction; the resolver flips
    // them for "Under" rows.
    yesWins: (actual, line) => actual > line,
    notWins: (actual, line) => actual < line,
    voidWhen: (actual, line) => actual === line,
  },
};

const DEFAULT_MARKET_TYPE = 'Runs';

// Classify a scraped fancy row name into a market type.
// Order matters: a line written "Over 145.5" / "Under 145.5" is an
// Over/Under contract; "20 Over ADKR" / "1st 6 Overs" is an Overs
// block (the number comes FIRST); wickets / performance / player
// rows name themselves; anything else is a Runs line.
function classifyFancyRow(rowName) {
  const s = String(rowName || '').trim();
  if (/^\s*(over|under)\s+[\d.]+/i.test(s)) return 'Over/Under';
  if (/wicket/i.test(s)) return 'Wickets';
  if (/performance/i.test(s)) return 'Team Performance';
  if (/player/i.test(s)) return 'Player Runs';
  if (/\b\d+\s*overs?\b/i.test(s) || /\bovers?\b/i.test(s)) return 'Overs';
  return DEFAULT_MARKET_TYPE;
}

function contractFor(marketType) {
  return CONTRACTS[marketType] || CONTRACTS[DEFAULT_MARKET_TYPE];
}

// Resolve a parsed fancy outcome to a winner for ONE pair.
//   outcome: { type: 'yes'|'no'|'void'|'numeric', value? }
//   pair:    the exchange_pairs row (pair.odds IS the agreed line)
//   flags:   optional { didNotBat } for Player Runs DNB.
// Returns { winner: 'backer' | 'layer' | 'void', marketType, reason }.
// 'backer' is the YES side, 'layer' is the NO side (see exchange.js).
function resolveFancyOutcome(rowName, outcome, pair, flags) {
  const marketType = classifyFancyRow(rowName);
  const contract = contractFor(marketType);
  if (!outcome || outcome.type === 'void') {
    return { winner: 'void', marketType, reason: 'void result' };
  }
  if (outcome.type === 'yes') {
    return { winner: 'backer', marketType, reason: 'result names Yes' };
  }
  if (outcome.type === 'no') {
    return { winner: 'layer', marketType, reason: 'result names No' };
  }
  if (outcome.type === 'numeric') {
    const actual = Number(outcome.value);
    const line = Number(pair.odds);
    if (!Number.isFinite(actual) || !Number.isFinite(line)) {
      return { winner: 'void', marketType, reason: 'unparseable numeric result' };
    }
    if (contract.voidWhen(actual, line, flags)) {
      return { winner: 'void', marketType, reason: `void condition (${marketType}: actual ${actual} vs line ${line})` };
    }
    // Over/Under direction: on an "Under <line>" row YES means the
    // total stays UNDER the line, so the yes/not predicates flip.
    const underRow = marketType === 'Over/Under' && /^\s*under\s+/i.test(String(rowName || ''));
    const yesWins = underRow ? contract.notWins(actual, line) : contract.yesWins(actual, line);
    const notWins = underRow ? contract.yesWins(actual, line) : contract.notWins(actual, line);
    if (yesWins) {
      return { winner: 'backer', marketType, reason: `${marketType}: actual ${actual} ${contract.yesWinsWhen}` };
    }
    if (notWins) {
      return { winner: 'layer', marketType, reason: `${marketType}: actual ${actual} ${contract.notWinsWhen}` };
    }
    // No rule matched (should not happen — yes/not are exhaustive
    // except void): fail closed to void, never guess.
    return { winner: 'void', marketType, reason: 'no contract rule matched' };
  }
  return { winner: 'void', marketType, reason: 'unknown outcome type' };
}

module.exports = { CONTRACTS, DEFAULT_MARKET_TYPE, classifyFancyRow, contractFor, resolveFancyOutcome };
