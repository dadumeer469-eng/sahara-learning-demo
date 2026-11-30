'use strict';
// ===========================================================================
// REAL CRICKET DATA — Cricbuzz's unofficial public JSON, wired into the
// learning demo.
//
// *** SCOPE (unchanged): VIRTUAL PLAY CREDITS ONLY. ***
// The feed supplies real fixtures, real live scores and real results.
// It contains NO odds — every price shown for a real match is computed by
// OUR OWN demo model below (see "demo odds model"). No bookmaker data is
// fetched, copied or implied anywhere in this file.
//
// Source: GET https://www.cricbuzz.com/api/home — an UNOFFICIAL,
// undocumented endpoint that powers Cricbuzz's own website. There is no
// developer program and no SLA; the shape can change without notice, so
// parsing here is defensive and a failed/odd payload never crashes the
// server (the last good state simply stays in the DB).
//
// Polling discipline: ONE fetch every 30 s — the fastest polite rate,
// because the response itself is CDN-cached for ~29 s (Cache-Control:
// max-age=29); polling faster would only re-read the same cached payload.
// A normal browser-like User-Agent, no retries inside a poll — a failure
// just waits for the next tick. Live odds are recomputed from the fresh
// match state on EVERY poll, so prices move like a live market (with the
// ~30 s cache floor as the minimum possible delay). ToS note: Cricbuzz's terms
// restrict automated copying of their data; this is a local, non-commercial
// learning demo. Any public/commercial use needs a licensed feed.
// ===========================================================================

const FEED_URL = 'https://www.cricbuzz.com/api/home';
// 30 s floor is enforced even if the env asks for less — never poll
// faster than the source's own cache allows.
const POLL_MS = Math.max(30000, Number(process.env.SAHARA_REAL_POLL_MS || 30000));
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const nowIso = () => new Date().toISOString();
const logistic = (x) => 1 / (1 + Math.exp(-x));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// Same wickets-in-hand discount as the simulated engine (live.js).
const wicketFactor = (wktsLeft) => 0.55 + 0.45 * (wktsLeft / 10);
// Decimal odds from a probability, with the demo's flat 5% margin.
const toOdds = (p) => clamp(Math.round((0.95 / clamp(p, 0.001, 0.999)) * 100) / 100, 1.01, 501);

// Cricket overs notation -> legal balls. Cricbuzz writes overs as
// "overs.balls" (8.2 = 8 overs 2 balls = 50 balls; a completed T20 innings
// can appear as 19.6 = 120 balls). Never do decimal maths on the raw value.
function oversToBalls(overs) {
  const o = Number(overs) || 0;
  const whole = Math.floor(o);
  return whole * 6 + Math.round((o - whole) * 10);
}

// ------------------------------------------------------------------ parsing
// One team's score block ({ inngs1, inngs2, ... }) -> innings array sorted
// by the global inningsId.
function parseInnings(teamScore) {
  if (!teamScore || typeof teamScore !== 'object') return [];
  return Object.values(teamScore)
    .filter((i) => i && typeof i === 'object' && typeof i.runs === 'number')
    .map((i) => ({
      inningsId: i.inningsId || 0,
      runs: i.runs,
      wickets: typeof i.wickets === 'number' ? i.wickets : 0,
      overs: typeof i.overs === 'number' ? i.overs : 0,
      isDeclared: !!i.isDeclared,
    }))
    .sort((a, b) => a.inningsId - b.inningsId);
}

// Map a Cricbuzz state string onto the backend's three event statuses.
// Anything that is not Preview/Complete is a match in progress (including
// Stumps/Tea/Lunch/Innings Break — paused, but live and unfinished).
function mapStatus(state, statusText) {
  const s = String(state || '');
  if (/abandon/i.test(s)) return 'finished';
  if (s === 'Preview') return 'upcoming';
  if (s === 'Complete') return 'finished';
  if (/abandon/i.test(String(statusText || '')) && s === '') return 'finished';
  return 'live';
}

// Parse the /api/home payload into the backend's internal match shape.
// Returns [] on anything unexpected — callers treat that as "no update".
function parseCricbuzzHome(payload) {
  const out = new Map();
  const list = payload && Array.isArray(payload.matches) ? payload.matches : [];
  for (const entry of list) {
    const m = entry && entry.match;
    const info = m && m.matchInfo;
    if (!info || !info.team1 || !info.team2 || !info.matchId) continue;
    const home = info.team1.teamName;
    const away = info.team2.teamName;
    if (!home || !away) continue;
    const score = {
      team1: parseInnings(m.matchScore && m.matchScore.team1Score),
      team2: parseInnings(m.matchScore && m.matchScore.team2Score),
      battingTeam: info.currBatTeamId === info.team1.teamId ? home
        : info.currBatTeamId === info.team2.teamId ? away : null,
    };
    const parsed = {
      sourceId: info.matchId,
      id: `cbz-${info.matchId}`,
      sport: 'cricket',
      league: info.seriesName || 'Cricket',
      matchDesc: info.matchDesc || null,
      matchFormat: String(info.matchFormat || '').toUpperCase(),
      home, away,
      homeShort: info.team1.teamSName || null,
      awayShort: info.team2.teamSName || null,
      startTime: info.startDate ? new Date(Number(info.startDate)).toISOString() : nowIso(),
      status: mapStatus(info.state, info.status),
      rawState: info.state || null,
      statusText: info.status || '',
      venue: info.venueInfo
        ? [info.venueInfo.ground, info.venueInfo.city].filter(Boolean).join(', ') || null
        : null,
      score,
    };
    out.set(parsed.id, parsed);
  }
  return [...out.values()];
}

// ------------------------------------------------------- outcome from status
// Cricbuzz states the result in free text: "Sri Lanka A won by 1 wkt",
// "Match drawn", "Abandoned", ... We settle ONLY when the text is clear:
//   * a team name (or its short name) at the very start + "won"  -> winner
//   * drawn / abandoned / no result / washed out / tied-with-no-winner -> void
// Anything else is 'unknown' and bets are left open — never guessed.
const VOID_PATTERNS = [
  { re: /abandon/i, reason: 'abandoned' },
  { re: /no result/i, reason: 'no result' },
  { re: /washed out|washout/i, reason: 'washed out' },
  { re: /cancelled|canceled/i, reason: 'cancelled' },
  { re: /match drawn|drawn match|^drawn\b/i, reason: 'match drawn' },
  { re: /match tied|tied match/i, reason: 'match tied (no winner stated)' },
];
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function classifyOutcome(statusText, home, away, homeShort, awayShort) {
  const s = String(statusText || '').trim();
  if (!s) return { type: 'unknown' };
  for (const [name, short] of [[home, homeShort], [away, awayShort]]) {
    if (name && s.startsWith(name) && /^\s+won\b/i.test(s.slice(name.length))) {
      return { type: 'winner', winner: name };
    }
    if (short && new RegExp(`^${escapeRegExp(short)}\\s+won\\b`, 'i').test(s)) {
      return { type: 'winner', winner: name };
    }
  }
  for (const v of VOID_PATTERNS) {
    if (v.re.test(s)) return { type: 'void', reason: v.reason };
  }
  return { type: 'unknown' };
}

// ------------------------------------------------------------- demo odds
// OUR OWN model — deliberately simple and explainable, like live.js:
// limited-overs games project the innings forward with a wickets-in-hand
// discount and push the projection through a logistic curve. It is a
// teaching model, not a pricing engine; treat its output as approximate.
const LIMITED_FORMATS = [
  { test: /T10/i, balls: 60, par: 105, perBall: 1.75, scale: 8 },
  { test: /ODI|LIST ?A/i, balls: 300, par: 280, perBall: 0.93, scale: 18 },
  { test: /T20|TWENTY20/i, balls: 120, par: 160, perBall: 1.33, scale: 12 },
];
function limitedFormat(format) {
  return LIMITED_FORMATS.find((f) => f.test.test(format || '')) || LIMITED_FORMATS[2];
}
const isTestMatch = (format) => /TEST/i.test(format || '');

// All innings of a parsed match, attributed to their team, in match order.
function allInnings(m) {
  return [
    ...m.score.team1.map((i) => ({ ...i, team: m.home })),
    ...m.score.team2.map((i) => ({ ...i, team: m.away })),
  ].sort((a, b) => a.inningsId - b.inningsId);
}

// Sharper resource factor for the WIN-PROBABILITY model only (fancy
// projections keep the gentler wicketFactor): real markets punish a lost
// wicket hard, because late wickets strangle scoring. 0.40 + 0.60/10 per
// wicket in hand makes one wicket cost visibly more projection.
const winWicketFactor = (wktsLeft) => 0.40 + 0.60 * (wktsLeft / 10);

// P(home wins) for a live limited-overs match, or null if no ball bowled.
// Tuned for live-market SHARPNESS (2026-11-30): besides the steeper
// wicket factor, the logistic scale SHRINKS as the innings runs out of
// balls — so late in a chase a wicket or a boundary moves the price a
// lot (the real-market "jhatka"), while early movement stays calmer.
// A rising required run rate bites through the (expected − needed) term,
// whose effect the smaller late scale amplifies.
function limitedOversWinProb(m) {
  const fmt = limitedFormat(m.matchFormat);
  const inns = allInnings(m);
  if (!inns.length) return null;
  const cur = inns[inns.length - 1];
  const ballsBowled = oversToBalls(cur.overs);
  const ballsLeft = Math.max(0, fmt.balls - ballsBowled);
  const wktsLeft = Math.max(0, 10 - cur.wickets);
  // Blend the innings' own scoring rate with the format's base rate; trust
  // the innings rate more once a few overs are in.
  const ownRate = ballsBowled > 0 ? cur.runs / ballsBowled : fmt.perBall;
  const perBall = ballsBowled >= 12 ? ownRate : (ownRate + fmt.perBall) / 2;
  const expectedFurther = ballsLeft * perBall * winWicketFactor(wktsLeft);
  const scale = fmt.scale * (0.35 + 0.65 * (ballsLeft / fmt.balls));
  let pBat; // probability the side batting in `cur` wins the match
  if (inns.length === 1) {
    // First innings: will the projected total beat a par score?
    pBat = logistic((cur.runs + expectedFurther - fmt.par) / scale);
  } else {
    // Chase: can expected further runs cover what is still needed?
    const target = inns[0].runs + 1;
    const needed = target - cur.runs;
    if (needed <= 0) pBat = 0.999;
    else if (wktsLeft <= 0 || ballsLeft <= 0) pBat = 0.001;
    else pBat = logistic((expectedFurther - needed) / scale);
  }
  return cur.team === m.home ? pBat : 1 - pBat;
}

// TEST matches: a deliberately COARSE three-way estimate. Multi-day games
// turn on time, weather, pitch wear and declarations — none of which this
// feed quantifies — so the demo only nudges probabilities from the runs
// lead and how far the match has progressed, and lets the draw share grow
// as innings accumulate without a decisive lead. Do not read precision
// into these numbers; they exist so the market shape (1-X-2 with a Draw)
// can be studied.
function testWinProbs(m) {
  const total = (arr) => arr.reduce((sum, i) => sum + i.runs, 0);
  const lead = total(m.score.team1) - total(m.score.team2);
  const inningsStarted = m.score.team1.length + m.score.team2.length;
  let drawP = 0.16 + 0.08 * inningsStarted;
  drawP *= Math.exp(-Math.abs(lead) / 300);
  drawP = clamp(drawP, 0.05, 0.60);
  const pHomeRaw = logistic(lead / 150);
  return {
    home: (1 - drawP) * pHomeRaw,
    draw: drawP,
    away: (1 - drawP) * (1 - pHomeRaw),
  };
}

// Markets (Match Winner) for a parsed real match, priced by our model.
function marketsForReal(m) {
  if (isTestMatch(m.matchFormat)) {
    const probs = m.status === 'live'
      ? testWinProbs(m)
      : { home: 0.37, draw: 0.26, away: 0.37 }; // near-even opener, draw-weighted
    return [{
      name: 'Match Winner', kind: 'matchWinner', status: 'open',
      selections: [
        { name: m.home, odds: toOdds(probs.home) },
        { name: 'Draw', odds: toOdds(probs.draw) },
        { name: m.away, odds: toOdds(probs.away) },
      ],
    }];
  }
  let pHome = 0.5; // upcoming (or live before a ball): near-even 1.90 / 1.90
  if (m.status === 'live') {
    const p = limitedOversWinProb(m);
    if (p !== null) pHome = p;
  }
  return [{
    name: 'Match Winner', kind: 'matchWinner', status: 'open',
    selections: [
      { name: m.home, odds: toOdds(pHome) },
      { name: m.away, odds: toOdds(1 - pHome) },
    ],
  }];
}

// ------------------------------------------------- fancy (session) markets
// OVER + FANCY markets for LIVE limited-overs matches, in the shape real
// betting sites present them — but every line and every price comes from
// OUR OWN model below. The Cricbuzz feed contains no odds at all, only
// scores; nothing here is copied from any bookmaker.
//
// Markets (all Over/Under with a .5 line, so no pushes):
//   * "Current Over Runs (Over N)"  — total runs in the over in progress
//   * "Next Over Runs (Over N+1)"   — total runs in the following over
//   * "Innings Total (TEAM)"        — final total of the current innings
//   * "Fall of Next Wicket (TEAM)"  — score at which the next wicket falls
// Bets lock their line + odds at placement (the line lives inside the
// selection text, e.g. "Over 12.5"); the published line keeps moving with
// the match. When an over/innings ends or a wicket falls, the poller
// settles the affected markets immediately (settleLineBets) and the
// settled market stays visible in the response, marked status:"settled"
// with its actual value, while the open market rolls to the next over.
//
// DATA LIMIT (honest): the feed reports only the innings aggregate
// (runs/wickets/overs) every ~30 s — there is no ball-by-ball source
// available keylessly (probed 2026-11-30: mcenter 404, match-api empty).
// Per-over totals are therefore reconstructed from consecutive poll
// snapshots: R(b) = innings runs after b legal balls, read from the
// nearest snapshot at or before b. With ~1 ball per poll interval this
// is usually exact; when a poll gap straddles an over boundary by a ball
// or two, those balls' runs sit in the neighbouring over's total. The
// fall-of-wicket score is the innings runs at the first snapshot showing
// the new wicket count (may include up to a ball or two after the fall).

// Blended per-ball scoring rate for an innings in progress.
function blendedPerBall(fmt, inn) {
  const balls = oversToBalls(inn.overs);
  if (!balls) return fmt.perBall;
  const own = inn.runs / balls;
  return balls >= 12 ? own : (own + fmt.perBall) / 2;
}

// Projected final total of an innings in progress.
function projectInningsTotal(fmt, inn) {
  const balls = oversToBalls(inn.overs);
  const ballsLeft = Math.max(0, fmt.balls - balls);
  return inn.runs + ballsLeft * blendedPerBall(fmt, inn) * wicketFactor(10 - inn.wickets);
}

// Innings runs after `balls` legal balls, from the observation snapshots.
function runsAtBall(obs, balls) {
  let best = null;
  for (const o of obs) {
    if (o.balls <= balls && (!best || o.balls > best.balls)) best = o;
  }
  if (best) return best.runs;
  return obs.length ? obs[0].runs : 0; // tracking began mid-over: earliest known
}

// The over currently in progress (1-based) for an innings.
function overInProgress(fmt, inn) {
  const balls = oversToBalls(inn.overs);
  if (balls >= fmt.balls) return fmt.balls / 6; // innings complete
  return Math.floor(balls / 6) + 1;
}

// One Over/Under market priced by the model: P(over) from a logistic
// around the projected value; the line is the .5 below the projection.
function lineMarket(name, kind, projected, spread) {
  const line = Math.floor(projected) + 0.5;
  const pOver = logistic((projected - line) / spread);
  return {
    market: {
      name, kind, status: 'open', line,
      selections: [
        { name: `Over ${line.toFixed(1)}`, odds: toOdds(pOver) },
        { name: `Under ${line.toFixed(1)}`, odds: toOdds(1 - pOver) },
      ],
    },
    line,
  };
}

// Session (fancy) lengths offered for limited-overs innings.
const SESSION_OVERS = [5, 10];

// Advance the fancy-market state for one live/finished limited-overs
// match: settle whatever the new match state has closed (over ended,
// innings ended, wicket fell), then build the currently-open markets.
// `settle` = { settleLineBets } (optional — without it, markets are still
// generated, just never settled). Returns { fancy, markets } where fancy
// is persisted into the event's real_state blob for the next poll.
function advanceFancy({ db, changeBalance, settleLineBets }, evId, m, prevFancy, finished) {
  const winnerMarket = marketsForReal(m)[0];
  if (isTestMatch(m.matchFormat) || m.status === 'upcoming') {
    return { fancy: null, markets: [winnerMarket] };
  }
  const fmt = limitedFormat(m.matchFormat);
  const maxOvers = fmt.balls / 6;
  const inns = allInnings(m);
  if (!inns.length) return { fancy: null, markets: [winnerMarket] };
  const curIdx = inns.length - 1;
  const cur = inns[curIdx];
  const curBalls = oversToBalls(cur.overs);

  let F = (prevFancy && typeof prevFancy === 'object') ? prevFancy : null;
  if (F && F.inningsIndex > curIdx) F = null; // stale shape — start over
  if (!F) {
    F = {
      inningsIndex: curIdx, team: cur.team, obs: [], overNo: overInProgress(fmt, cur),
      wickets: cur.wickets, settled: [], lastLines: {}, closed: false,
      sessionsSettled: [], fonwOpen: false,
    };
  }
  if (!Array.isArray(F.sessionsSettled)) F.sessionsSettled = [];
  if (typeof F.fonwOpen !== 'boolean') F.fonwOpen = false;
  const settledEntries = F.settled || [];
  const recordSettled = (name, kind, line, actual) => {
    settledEntries.push({
      name, kind, status: 'settled', line,
      result: {
        actual,
        winningSelection: actual === null ? null
          : (actual > line ? `Over ${line.toFixed(1)}` : `Under ${line.toFixed(1)}`),
      },
      settledAt: nowIso(),
    });
    while (settledEntries.length > 6) settledEntries.shift();
  };
  const settleOver = (overNo, actual) => {
    const names = [`Current Over Runs (Over ${overNo})`, `Next Over Runs (Over ${overNo})`];
    if (settleLineBets) settleLineBets(db, changeBalance, { id: evId }, names, actual);
    const line = F.lastLines[names[0]] ?? F.lastLines[names[1]];
    if (line !== undefined) recordSettled(names[0], 'currentOver', line, actual);
  };
  const settleInningsTotal = (inn, actual) => {
    const name = `Innings Total (${inn.team})`;
    if (settleLineBets) settleLineBets(db, changeBalance, { id: evId }, [name], actual);
    const line = F.lastLines[name];
    if (line !== undefined) recordSettled(name, 'inningsTotal', line, actual);
  };
  const settleFallOfWicket = (inn, actual) => {
    // Guarded by fonwOpen: a wicket that also ends the innings reaches
    // this helper twice (wicket transition + innings close) — settle once.
    if (!F.fonwOpen) return;
    F.fonwOpen = false;
    const name = `Fall of Next Wicket (${inn.team})`;
    if (settleLineBets) settleLineBets(db, changeBalance, { id: evId }, [name], actual);
    const line = F.lastLines[name];
    if (line !== undefined) recordSettled(name, 'fallOfNextWicket', line, actual);
  };
  const settleSession = (inn, sessionOvers, actual) => {
    if (F.sessionsSettled.includes(sessionOvers)) return;
    F.sessionsSettled.push(sessionOvers);
    const name = `Session Runs — First ${sessionOvers} Overs (${inn.team})`;
    if (settleLineBets) settleLineBets(db, changeBalance, { id: evId }, [name], actual);
    const line = F.lastLines[name];
    if (line !== undefined) recordSettled(name, 'session', line, actual);
  };
  const settleSessionsAtInningsEnd = (inn) => {
    // A session the innings outlasted settles on its crossing value
    // (handled by the crossing check); one the innings truncated settles
    // on the final total — the runs actually scored inside the session.
    const balls = oversToBalls(inn.overs);
    for (const s of SESSION_OVERS) {
      if (F.sessionsSettled.includes(s)) continue;
      settleSession(inn, s, balls >= s * 6 ? runsAtBall(F.obs, s * 6) : inn.runs);
    }
  };

  // ---- transitions -------------------------------------------------------
  if (F.inningsIndex < curIdx) {
    // The previous innings ended between polls: close all of its markets
    // against its final total (its last over's runs are exact at the end:
    // final total minus the runs when that over began). Skipped when the
    // innings was already closed during the innings break (F.closed).
    const prevInn = inns[F.inningsIndex];
    if (!F.closed) {
      settleOver(F.overNo, prevInn.runs - runsAtBall(F.obs, (F.overNo - 1) * 6));
      settleInningsTotal(prevInn, prevInn.runs);
      settleSessionsAtInningsEnd(prevInn);
      settleFallOfWicket(prevInn, prevInn.wickets >= 10 ? prevInn.runs : null);
    }
    F = {
      inningsIndex: curIdx, team: cur.team, obs: [], overNo: overInProgress(fmt, cur),
      wickets: cur.wickets, settled: settledEntries, lastLines: {}, closed: false,
      sessionsSettled: [], fonwOpen: false,
    };
  }
  // Observation snapshot for the current innings.
  const lastObs = F.obs[F.obs.length - 1];
  if (!lastObs || lastObs.balls !== curBalls || lastObs.runs !== cur.runs
    || lastObs.wickets !== cur.wickets) {
    F.obs.push({ balls: curBalls, runs: cur.runs, wickets: cur.wickets });
    if (F.obs.length > 80) F.obs = F.obs.slice(-80);
  }
  // Wicket fell since the last poll (same innings)?
  if (cur.wickets > F.wickets) {
    settleFallOfWicket(cur, cur.runs); // approx: runs at first sighting
    F.wickets = cur.wickets;
  }
  // Session boundary crossed since the last poll (same innings)?
  for (const s of SESSION_OVERS) {
    if (!F.sessionsSettled.includes(s) && curBalls >= s * 6) {
      settleSession(cur, s, runsAtBall(F.obs, s * 6));
    }
  }
  // Over completed since the last poll (same innings)?
  const nowOver = overInProgress(fmt, cur);
  if (nowOver > F.overNo) {
    settleOver(F.overNo, runsAtBall(F.obs, F.overNo * 6) - runsAtBall(F.obs, (F.overNo - 1) * 6));
    F.overNo = nowOver;
  }
  // Innings (and possibly the match) is over: close everything left.
  const inningsDone = finished || cur.wickets >= 10 || curBalls >= fmt.balls;
  if (inningsDone && !F.closed) {
    settleOver(F.overNo, cur.runs - runsAtBall(F.obs, (F.overNo - 1) * 6));
    settleInningsTotal(cur, cur.runs);
    settleSessionsAtInningsEnd(cur);
    settleFallOfWicket(cur, cur.wickets >= 10 ? cur.runs : null);
    F.closed = true;
  }
  F.settled = settledEntries;

  // ---- open markets for the current state --------------------------------
  const markets = [winnerMarket];
  if (!F.closed && !finished && m.status === 'live' && cur.wickets < 10 && curBalls < fmt.balls) {
    const rate = blendedPerBall(fmt, cur);
    const wicketAdj = 0.6 + 0.4 * ((10 - cur.wickets) / 10);
    const ballsInOver = curBalls - (F.overNo - 1) * 6;
    const scoredInOver = cur.runs - runsAtBall(F.obs, (F.overNo - 1) * 6);
    const currentOver = lineMarket(
      `Current Over Runs (Over ${F.overNo})`, 'currentOver',
      scoredInOver + (6 - ballsInOver) * rate * wicketAdj, 2.2);
    markets.push(currentOver.market);
    F.lastLines[currentOver.market.name] = currentOver.line;
    if (F.overNo < maxOvers) {
      const nextOver = lineMarket(
        `Next Over Runs (Over ${F.overNo + 1})`, 'nextOver',
        6 * rate * wicketAdj, 3.0);
      markets.push(nextOver.market);
      F.lastLines[nextOver.market.name] = nextOver.line;
    }
    for (const s of SESSION_OVERS) {
      // Session markets: runs in the first N overs of this innings. Only
      // while the session is still running and it is not the whole innings.
      if (s >= maxOvers || curBalls >= s * 6 || F.sessionsSettled.includes(s)) continue;
      const session = lineMarket(
        `Session Runs — First ${s} Overs (${cur.team})`, 'session',
        cur.runs + (s * 6 - curBalls) * rate * wicketFactor(10 - cur.wickets),
        s <= 5 ? 4 : 5.5);
      markets.push(session.market);
      F.lastLines[session.market.name] = session.line;
    }
    const inningsTotal = lineMarket(
      `Innings Total (${cur.team})`, 'inningsTotal',
      projectInningsTotal(fmt, cur), fmt.balls >= 300 ? 12 : 7);
    markets.push(inningsTotal.market);
    F.lastLines[inningsTotal.market.name] = inningsTotal.line;
    const fallOfWicket = lineMarket(
      `Fall of Next Wicket (${cur.team})`, 'fallOfNextWicket',
      cur.runs + rate * 14 * wicketAdj, 6);
    markets.push(fallOfWicket.market);
    F.lastLines[fallOfWicket.market.name] = fallOfWicket.line;
    F.fonwOpen = true; // a fresh Fall-of-Next-Wicket generation is on offer
  }
  markets.push(...settledEntries);
  return { fancy: F, markets };
}

// Attach movement info to every selection: prevOdds (the price at the
// previous poll) and trend ("up" = odds lengthened, "down" = shortened,
// "same") — so a UI can draw the arrows/flashes real live markets show.
function applyTrends(markets, prevMarketsJson) {
  let prev = [];
  if (prevMarketsJson) {
    try { prev = JSON.parse(prevMarketsJson); } catch { prev = []; }
  }
  const map = new Map();
  for (const mk of prev) {
    for (const s of mk.selections || []) map.set(`${mk.name}|${s.name}`, s.odds);
  }
  for (const mk of markets) {
    for (const s of mk.selections || []) {
      const p = map.get(`${mk.name}|${s.name}`);
      if (p === undefined) { s.prevOdds = s.odds; s.trend = 'same'; }
      else {
        s.prevOdds = p;
        s.trend = s.odds > p ? 'up' : s.odds < p ? 'down' : 'same';
      }
    }
  }
  return markets;
}

// ------------------------------------------------------------------ ingest
// Upsert parsed matches into the events table and settle finished ones.
// Returns counts. Pure DB work — no network — so tests can drive it with
// fabricated payloads through the exact production path.
function ingestPayload(db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets) {
  const matches = parseCricbuzzHome(payload);
  const upsert = db.prepare(`INSERT INTO events
      (id, sport, league, home, away, start_time, status, result, markets, live_state)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      league = excluded.league, home = excluded.home, away = excluded.away,
      start_time = excluded.start_time, status = excluded.status,
      result = excluded.result, markets = excluded.markets,
      live_state = excluded.live_state`);
  let upserted = 0;
  let settled = 0;
  for (const m of matches) {
    const existing = db.prepare('SELECT * FROM events WHERE id = ?').get(m.id);
    if (existing && existing.status === 'finished') continue; // locked/settled
    // Fancy-market state rides inside the real_state blob between polls.
    let prevFancy = null;
    if (existing && existing.live_state) {
      try { prevFancy = JSON.parse(existing.live_state).fancy || null; } catch { prevFancy = null; }
    }
    const isFinished = m.status === 'finished';
    const advanced = advanceFancy(
      { db, changeBalance, settleLineBets }, m.id, m, prevFancy, isFinished);
    const markets = applyTrends(advanced.markets, existing ? existing.markets : null);
    const realState = JSON.stringify({
      real: true,
      score: m.score,
      statusText: m.statusText,
      matchFormat: m.matchFormat,
      matchDesc: m.matchDesc,
      venue: m.venue,
      fancy: advanced.fancy,
      sourceUpdatedAt: nowIso(),
    });
    if (!isFinished) {
      upsert.run(m.id, m.sport, m.league, m.home, m.away, m.startTime, m.status,
        existing ? existing.result : null, JSON.stringify(markets), realState);
      upserted += 1;
      continue;
    }
    // First sighting of this match as Complete -> settle exactly once.
    const outcome = classifyOutcome(m.statusText, m.home, m.away, m.homeShort, m.awayShort);
    const resultBase = { real: true, score: m.score, statusText: m.statusText };
    upsert.run(m.id, m.sport, m.league, m.home, m.away, m.startTime, 'finished',
      null, JSON.stringify(markets), realState);
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(m.id);
    if (outcome.type === 'winner') {
      settled += settleEvent(db, changeBalance, ev, outcome.winner,
        { ...resultBase, winner: outcome.winner });
    } else if (outcome.type === 'void') {
      settled += settleEventVoid(db, changeBalance, ev,
        { ...resultBase, winner: null, void: true, reason: outcome.reason });
    } else {
      // Winner not parseable: finish the event but leave bets OPEN and say
      // so loudly — a human/demo-admin can resolve it later. Never guess.
      console.warn(`[realdata] ${m.id}: could not parse a winner from status `
        + `"${m.statusText}" — open bets left unsettled.`);
      db.prepare('UPDATE events SET result = ? WHERE id = ?')
        .run(JSON.stringify({ ...resultBase, winner: null, settlementPending: true }), m.id);
    }
    upserted += 1;
  }
  return { matches: matches.length, upserted, settled };
}

// ------------------------------------------------------------------ poller
function createRealDataPoller({ db, changeBalance, settleEvent, settleEventVoid, settleLineBets, fetchImpl, onPoll }) {
  const doFetch = fetchImpl || globalThis.fetch;
  let timer = null;
  let running = false;
  let lastOkAt = null;
  let lastError = null;
  let lastCounts = null;

  async function pollOnce() {
    try {
      const res = await doFetch(FEED_URL, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      lastCounts = ingestPayload(db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets);
      lastOkAt = nowIso();
      lastError = null;
      // Optional hook after each successful ingest (the exchange module
      // uses it to refresh bot liquidity around the new model odds). A
      // failing hook must never break polling.
      if (onPoll) {
        try { onPoll(lastCounts); } catch (err) { console.error('[realdata] onPoll hook failed:', err.message); }
      }
      return { ok: true, ...lastCounts };
    } catch (err) {
      // Feed outage / shape change: keep serving last-known data, wait for
      // the next tick. Never crash, never hammer.
      lastError = String((err && err.message) || err);
      console.error('[realdata] poll failed:', lastError);
      return { ok: false, error: lastError };
    }
  }

  function start() {
    if (running) return;
    running = true;
    pollOnce();
    timer = setInterval(() => { pollOnce(); }, POLL_MS);
    if (timer.unref) timer.unref();
  }

  function stop() {
    running = false;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    start, stop, pollOnce,
    status: () => ({ running, lastOkAt, lastError, lastCounts, pollMs: POLL_MS, source: FEED_URL }),
  };
}

module.exports = {
  createRealDataPoller,
  ingestPayload,
  parseCricbuzzHome,
  classifyOutcome,
  marketsForReal,
  advanceFancy,
  applyTrends,
  limitedOversWinProb,
  testWinProbs,
  oversToBalls,
  FEED_URL,
};
