// Targeted test for scraper v1.2.9 (CBVS Slice 2 — push identity +
// reliability + F/B/P gate, owner rules 1 Dec 08:07–08:10):
//   (a) seq increments per matchKey (+1 per push ATTEMPT) + instanceId
//       stable across pushes + version present in push body + health.
//   (b) Highlights row parsing (F+B, F+B+P, F-only, B-only, P-only,
//       F+P, no-icon rows) with stubbed innerText — the reference site
//       is IP-blocked from here, so these fixtures ARE the spec: rows
//       read like "F B P 13:30 / South Africa v Bangladesh" in
//       flattened innerText, icons/time/teams on one line or separate
//       lines, icons before OR after the team line.
//   (c) fbpQualified logic (fancy && bookmaker; P optional).
//   (d) joinHighlightsRows: icons joined to fullMarket links by row
//       order/position (team-slug match preferred when lists differ).
//   (e) F/B/P gate in computeWantedTabs: observed non-F+B upcoming
//       rows never open pre-start; unobserved rows keep old behaviour;
//       live matches are never gated.
//   (f) frozen-tab detection, circuit breaker, restart decision.
//   (g) 4xx-vs-5xx push handling, STALE_SEQ resync (no retry of that
//       body, next seq = lastSeq+1), flags heartbeat throttle/change.
//   (h) failed-push log (snapshot + timestamp, rotation) — written to
//       a tmp file via FAILED_PUSH_LOG_FILE, never the real log.
//   (i) reload auth (RELOAD_TOKEN) + clock-skew helper.
// Run: NODE_ENV=test node test-v129.cjs   (from this directory)
// Exit 0 = all pass, 1 = any failure. No browser needed.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-v129-'));
process.env.NODE_ENV = 'test';
process.env.RELOAD_TOKEN = 'test-token-129';
process.env.FAILED_PUSH_LOG_FILE = path.join(tmpDir, 'failed-pushes.log');

const {
  SCRAPER_VERSION, INSTANCE_ID, RELOAD_TOKEN,
  extractHighlightsRows, joinHighlightsRows, fbpQualified,
  marketFlagsFor, pushToBackend, pushFlagsHeartbeat,
  logFailedPush, computeClockSkew, isReloadAuthorized,
  frozenTabDue, updateCircuitBreaker, shouldRestartBrowser,
  healthPayload, HIGHLIGHTS_URLS, computeWantedTabs, parseTitleTeams,
  FROZEN_TAB_MS, CIRCUIT_BREAKER_MS, CIRCUIT_BREAKER_REPROBE_MS,
  _seqMap, _flagsMap, _flagsHeartbeatMap,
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

function freshEntry(eventId) {
  return {
    eventId, lastPushedJson: null, lastPushAt: null,
    lastPushOk: null, lastPushError: null, lastPushAttemptAt: 0,
    nextPushAttemptAt: 0, pushBackoffMs: 0,
  };
}
function snap(matchKey, home, away, n) {
  return { matchKey, home, away, n, sport: 'cricket', updatedAt: new Date().toISOString() };
}

// ---- fetch stub (switchable behaviour) ----------------------------------
const origFetch = global.fetch;
let fetchCalls = [];
let fetchMode = 'ok'; // ok | 400 | 500 | 404 | 409stale | throw
global.fetch = async (url, opts) => {
  let body = null;
  try { body = opts && opts.body ? JSON.parse(opts.body) : null; } catch (_) { body = null; }
  fetchCalls.push({ url, body });
  if (fetchMode === 'throw') throw new Error('fetch aborted (simulated timeout)');
  if (fetchMode === '400') return { ok: false, status: 400, text: async () => '{"error":"bad matchKey"}' };
  if (fetchMode === '500') return { ok: false, status: 502, text: async () => 'bad gateway' };
  if (fetchMode === '404') return { ok: false, status: 404, text: async () => '{"error":"not found"}' };
  if (fetchMode === '409stale') return { ok: false, status: 409, text: async () => JSON.stringify({ reason: 'STALE_SEQ', lastSeq: 7 }) };
  return { ok: true, status: 200, text: async () => '{"ok":true}' };
};
const rateCalls = () => fetchCalls.filter((c) => String(c.url).includes('/api/scraped-rates'));
const flagCalls = () => fetchCalls.filter((c) => String(c.url).includes('/api/scraped-flags'));

async function main() {
  // ---- (a) push identity: seq / instanceId / version / marketFlags ------
  check('version is 1.2.9', SCRAPER_VERSION === '1.2.9', SCRAPER_VERSION);
  check('instanceId is a UUID', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(INSTANCE_ID), INSTANCE_ID);
  check('HIGHLIGHTS_URLS starts with #/highlights then #/r',
    HIGHLIGHTS_URLS[0].endsWith('#/highlights') && HIGHLIGHTS_URLS[1].endsWith('#/r'), HIGHLIGHTS_URLS);

  fetchMode = 'ok';
  fetchCalls = [];
  const e1 = freshEntry('4-111');
  await pushToBackend(e1, snap('south-africa-vs-bangladesh', 'South Africa', 'Bangladesh', 1));
  check('first push: seq=1', rateCalls()[0] && rateCalls()[0].body.seq === 1, rateCalls()[0] && rateCalls()[0].body);
  check('first push: instanceId stable + version present',
    rateCalls()[0].body.instanceId === INSTANCE_ID && rateCalls()[0].body.version === '1.2.9',
    rateCalls()[0].body);
  check('first push: marketFlags unobserved (no Highlights row read)',
    JSON.stringify(rateCalls()[0].body.marketFlags) === JSON.stringify({ fancy: false, bookmaker: false, premium: false, observed: false }),
    rateCalls()[0].body.marketFlags);
  e1.nextPushAttemptAt = 0; // simulate time passing (500ms gate)
  await pushToBackend(e1, snap('south-africa-vs-bangladesh', 'South Africa', 'Bangladesh', 2));
  check('second push same match: seq=2, same instanceId',
    rateCalls()[1].body.seq === 2 && rateCalls()[1].body.instanceId === INSTANCE_ID, rateCalls()[1] && rateCalls()[1].body);
  await pushToBackend(e1, snap('south-africa-vs-bangladesh', 'South Africa', 'Bangladesh', 2));
  check('unchanged snapshot: no second push (dedup still works)', rateCalls().length === 2, rateCalls().length);
  const e2 = freshEntry('4-222');
  e2.nextPushAttemptAt = 0;
  await pushToBackend(e2, snap('india-vs-pakistan', 'India', 'Pakistan', 1));
  check('different matchKey: seq restarts at 1', rateCalls()[2].body.seq === 1, rateCalls()[2].body);

  // Flags change alone must push (marketFlags are in the comparable).
  _flagsMap.set('south-africa-vs-bangladesh', { fancy: true, bookmaker: true, premium: true, observed: true, startMs: 1 });
  check('marketFlagsFor: observed row returns its flags',
    JSON.stringify(marketFlagsFor('south-africa-vs-bangladesh')) === JSON.stringify({ fancy: true, bookmaker: true, premium: true, observed: true }),
    marketFlagsFor('south-africa-vs-bangladesh'));
  e1.nextPushAttemptAt = 0;
  await pushToBackend(e1, snap('south-africa-vs-bangladesh', 'South Africa', 'Bangladesh', 2));
  check('flags change alone triggers a push (seq=3, flags on body)',
    rateCalls().length === 4 && rateCalls()[3].body.seq === 3
    && rateCalls()[3].body.marketFlags.fancy === true && rateCalls()[3].body.marketFlags.observed === true,
    rateCalls()[3] && rateCalls()[3].body);
  _flagsMap.delete('south-africa-vs-bangladesh');

  // ---- health payload carries version / instanceId / v1.2.9 sections ----
  const hp = healthPayload();
  check('health: version 1.2.9', hp.version === '1.2.9', hp.version);
  check('health: instanceId matches', hp.instanceId === INSTANCE_ID, hp.instanceId);
  check('health: resources has process memory', hp.resources && typeof hp.resources.memory.rss === 'number', hp.resources);
  check('health: browserRestart interval 6h', hp.browserRestart && hp.browserRestart.intervalMs === 6 * 60 * 60 * 1000, hp.browserRestart);
  check('health: failedPushes log file path', hp.failedPushes && String(hp.failedPushes.logFile).endsWith('failed-pushes.log'), hp.failedPushes);
  check('health: clockSkewMs null until first events fetch', hp.clockSkewMs === null, hp.clockSkewMs);
  check('health: reloadAuth configured (RELOAD_TOKEN set in test env)', hp.reloadAuth === 'configured', hp.reloadAuth);
  check('health: highlightsObservedMatches tracks flags map',
    hp.matches.highlightsObservedMatches === _flagsMap.size, hp.matches);

  // ---- (b) Highlights row parsing (stubbed innerText fixtures) ----------
  const oneLine = extractHighlightsRows([
    'Cricket',
    'Highlights',
    'F B P 13:30 South Africa v Bangladesh',
    'F B 18:00 India v Pakistan',
  ].join('\n'));
  check('one-line rows: 2 rows parsed', oneLine.length === 2, oneLine);
  check('one-line F+B+P row: all flags, startLabel 13:30',
    oneLine[0].home === 'South Africa' && oneLine[0].away === 'Bangladesh'
    && oneLine[0].fancy === true && oneLine[0].bookmaker === true && oneLine[0].premium === true
    && oneLine[0].startLabel === '13:30', oneLine[0]);
  check('one-line F+B row: premium false',
    oneLine[1].fancy === true && oneLine[1].bookmaker === true && oneLine[1].premium === false
    && oneLine[1].startLabel === '18:00', oneLine[1]);

  const threeLine = extractHighlightsRows([
    'F B',
    '13:30',
    'South Africa v Bangladesh',
    'F',
    '18:00',
    'India v Pakistan',
    'B',
    '20:00',
    'New Zealand v Australia',
    'P',
    'Tomorrow 13:45',
    'England v Sri Lanka',
    'F P',
    '21:00',
    'West Indies v Zimbabwe',
    '20:00',
    'Afghanistan v Ireland',
    'Bangladesh v Nepal',
  ].join('\n'));
  check('three-line rows: 7 rows parsed', threeLine.length === 7, threeLine);
  const byHome = {};
  for (const r of threeLine) byHome[r.home] = r;
  check('three-line: F+B row', byHome['South Africa'].fancy && byHome['South Africa'].bookmaker && !byHome['South Africa'].premium && byHome['South Africa'].startLabel === '13:30', byHome['South Africa']);
  check('three-line: F-only row', byHome.India.fancy && !byHome.India.bookmaker && !byHome.India.premium, byHome.India);
  check('three-line: B-only row', !byHome['New Zealand'].fancy && byHome['New Zealand'].bookmaker && !byHome['New Zealand'].premium, byHome['New Zealand']);
  check('three-line: P-only row', !byHome.England.fancy && !byHome.England.bookmaker && byHome.England.premium && byHome.England.startLabel === 'Tomorrow 13:45', byHome.England);
  check('three-line: F+P row (no B)', byHome['West Indies'].fancy && !byHome['West Indies'].bookmaker && byHome['West Indies'].premium, byHome['West Indies']);
  check('three-line: no-icon row recorded unflagged (all false, time kept)',
    !byHome.Afghanistan.fancy && !byHome.Afghanistan.bookmaker && !byHome.Afghanistan.premium && byHome.Afghanistan.startLabel === '20:00', byHome.Afghanistan);
  check('three-line: no-icon no-time row (startLabel null)',
    !byHome.Bangladesh.fancy && !byHome.Bangladesh.bookmaker && !byHome.Bangladesh.premium && byHome.Bangladesh.startLabel === null, byHome.Bangladesh);

  const trailing = extractHighlightsRows([
    'South Africa v Bangladesh',
    'F B P',
    '13:30',
    'Cricket',
    'India v Pakistan',
  ].join('\n'));
  check('icons after team line attach to that row',
    trailing.length === 2 && trailing[0].fancy && trailing[0].bookmaker && trailing[0].premium && trailing[0].startLabel === '13:30'
    && !trailing[1].fancy && !trailing[1].bookmaker, trailing);
  const headingReset = extractHighlightsRows(['F B', 'Cricket', 'South Africa v Bangladesh'].join('\n'));
  check('pending icons dropped at a section heading (never misattached)',
    headingReset.length === 1 && !headingReset[0].fancy && !headingReset[0].bookmaker, headingReset);
  const dedup = extractHighlightsRows([
    'F B P 13:30 South Africa v Bangladesh',
    'F B P 13:30 South Africa v Bangladesh',
  ].join('\n'));
  check('duplicate fixture rows deduped', dedup.length === 1, dedup);
  check('empty innerText -> no rows', extractHighlightsRows('').length === 0);

  // ---- (c) fbpQualified --------------------------------------------------
  check('fbpQualified: F+B true', fbpQualified({ fancy: true, bookmaker: true, premium: false }) === true);
  check('fbpQualified: F+B+P true', fbpQualified({ fancy: true, bookmaker: true, premium: true }) === true);
  check('fbpQualified: F-only false', fbpQualified({ fancy: true, bookmaker: false, premium: false }) === false);
  check('fbpQualified: B-only false', fbpQualified({ fancy: false, bookmaker: true, premium: false }) === false);
  check('fbpQualified: P-only false', fbpQualified({ fancy: false, bookmaker: false, premium: true }) === false);
  check('fbpQualified: F+P (no B) false', fbpQualified({ fancy: true, bookmaker: false, premium: true }) === false);
  check('fbpQualified: no-icon false', fbpQualified({ fancy: false, bookmaker: false, premium: false }) === false);
  check('fbpQualified: null false', fbpQualified(null) === false);

  // ---- (d) joinHighlightsRows --------------------------------------------
  const links = [
    { url: 'https://www.wbhbhks5x3.xyz/#/fullMarket/4-111?marketId=1', eventId: '4-111', title: 'South Africa v Bangladesh', sport: 'cricket' },
    { url: 'https://www.wbhbhks5x3.xyz/#/fullMarket/4-222?marketId=1', eventId: '4-222', title: 'India v Pakistan', sport: 'cricket' },
  ];
  const joined = joinHighlightsRows(links, oneLine);
  check('join: 2 rows joined, observed=true, eventIds match',
    joined.length === 2 && joined[0].eventId === '4-111' && joined[1].eventId === '4-222'
    && joined[0].observed === true && joined[0].premium === true && joined[1].premium === false, joined);
  const joinedReversed = joinHighlightsRows(links, [oneLine[1], oneLine[0]]);
  check('join: team-slug match wins when lists differ in order',
    joinedReversed.length === 2 && joinedReversed[0].eventId === '4-222' && joinedReversed[1].eventId === '4-111', joinedReversed);
  const joinedExtra = joinHighlightsRows(links, [...oneLine, { home: 'Nowhere', away: 'Elsewhere', fancy: true, bookmaker: true, premium: false, startLabel: '22:00' }]);
  check('join: row with no link is dropped', joinedExtra.length === 2, joinedExtra);
  const noTitleLinks = [
    { url: 'https://www.wbhbhks5x3.xyz/#/fullMarket/4-111', eventId: '4-111', title: null, sport: 'other' },
    { url: 'https://www.wbhbhks5x3.xyz/#/fullMarket/4-222', eventId: '4-222', title: null, sport: 'other' },
  ];
  const joinedPositional = joinHighlightsRows(noTitleLinks, oneLine);
  check('join: positional fallback when link titles are missing',
    joinedPositional.length === 2 && joinedPositional[0].eventId === '4-111' && joinedPositional[0].home === 'South Africa', joinedPositional);
  check('parseTitleTeams: " v " splits like " vs " (Highlights link titles)',
    JSON.stringify(parseTitleTeams('South Africa v Bangladesh')) === JSON.stringify({ home: 'South Africa', away: 'Bangladesh' }),
    parseTitleTeams('South Africa v Bangladesh'));
  check('parseTitleTeams: " vs " still splits',
    JSON.stringify(parseTitleTeams('Hyderabad (V) vs Lucknow (V)')) === JSON.stringify({ home: 'Hyderabad', away: 'Lucknow' }));

  // ---- (e) F/B/P gate in computeWantedTabs --------------------------------
  const nowMs = Date.now();
  const isoIn5 = new Date(nowMs + 5 * 60 * 1000).toISOString();
  const backendEvents = [
    { home: 'South Africa', away: 'Bangladesh', startTime: isoIn5 },
    { home: 'India', away: 'Pakistan', startTime: isoIn5 },
    { home: 'New Zealand', away: 'Australia', startTime: isoIn5 },
    { home: 'England', away: 'Sri Lanka', startTime: isoIn5 },
  ];
  const upcomingLinks = [
    { url: 'u1', eventId: '4-111', title: 'South Africa v Bangladesh', sport: 'cricket' },
    { url: 'u2', eventId: '4-222', title: 'India v Pakistan', sport: 'cricket' },
    { url: 'u3', eventId: '4-333', title: 'New Zealand v Australia', sport: 'cricket' },
    { url: 'u4', eventId: '4-444', title: 'England v Sri Lanka', sport: 'cricket' },
  ];
  const hlMap = new Map([
    ['4-111', { fancy: true, bookmaker: true, premium: true, observed: true }],
    ['4-222', { fancy: true, bookmaker: false, premium: false, observed: true }],
    ['4-444', { fancy: true, bookmaker: true, premium: false, observed: true }],
  ]);
  const gated = computeWantedTabs({
    liveLinks: [], upcomingLinks, backendEvents, openEntries: [], nowMs, highlightsByEventId: hlMap,
  });
  check('gate: F+B+P + F+B + unobserved open pre-start; F-only does not',
    gated.wanted.has('4-111') && gated.wanted.has('4-333') && gated.wanted.has('4-444') && !gated.wanted.has('4-222'),
    [...gated.wanted.keys()]);
  check('gate: exactly 1 upcoming row skipped (no F+B)', gated.skippedNoFbp === 1, gated.skippedNoFbp);
  const gatedLive = computeWantedTabs({
    liveLinks: [{ url: 'u2', eventId: '4-222', title: 'India v Pakistan', sport: 'cricket' }],
    upcomingLinks: [], backendEvents, openEntries: [], nowMs, highlightsByEventId: hlMap,
  });
  check('gate: live matches are never gated (F-only live row still opens)',
    gatedLive.wanted.has('4-222'), [...gatedLive.wanted.keys()]);

  // ---- (f) frozen-tab detection -------------------------------------------
  check('frozen threshold is 10 min', FROZEN_TAB_MS === 10 * 60 * 1000, FROZEN_TAB_MS);
  const fz = { lastSnapshotJson: null, lastChangeAt: 0, frozen: false, lastFrozenAt: null };
  check('frozen: first snapshot never frozen', frozenTabDue(fz, '{"n":1}', 1000) === false && fz.lastChangeAt === 1000, fz);
  check('frozen: identical inside 10 min is ok', frozenTabDue(fz, '{"n":1}', 1000 + 9 * 60 * 1000) === false, fz);
  check('frozen: identical past 10 min reloads + flags',
    frozenTabDue(fz, '{"n":1}', 1000 + 10 * 60 * 1000 + 1) === true && fz.frozen === true, fz);
  check('frozen: clock resets at reload (no spam)',
    frozenTabDue(fz, '{"n":1}', 1000 + 10 * 60 * 1000 + 2) === false, fz);
  check('frozen: a changed snapshot clears the flag',
    frozenTabDue(fz, '{"n":2}', 1000 + 11 * 60 * 1000) === false && fz.frozen === false, fz);

  // ---- (f) circuit breaker -------------------------------------------------
  check('circuit breaker is 10 min, re-probe 30 min',
    CIRCUIT_BREAKER_MS === 10 * 60 * 1000 && CIRCUIT_BREAKER_REPROBE_MS === 30 * 60 * 1000,
    { CIRCUIT_BREAKER_MS, CIRCUIT_BREAKER_REPROBE_MS });
  const cb = { emptySince: null, circuitBroken: false, circuitBrokenAt: null };
  check('breaker: non-empty is ok', updateCircuitBreaker(cb, false, 1000) === 'ok' && cb.emptySince === null, cb);
  check('breaker: first empty starts the clock', updateCircuitBreaker(cb, true, 2000) === 'ok' && cb.emptySince === 2000, cb);
  check('breaker: empty inside 10 min is ok', updateCircuitBreaker(cb, true, 2000 + 9 * 60 * 1000) === 'ok', cb);
  check('breaker: empty past 10 min trips',
    updateCircuitBreaker(cb, true, 2000 + 10 * 60 * 1000 + 1) === 'tripped' && cb.circuitBroken === true, cb);
  check('breaker: still tripped -> broken', updateCircuitBreaker(cb, true, 2000 + 11 * 60 * 1000) === 'broken', cb);
  check('breaker: re-probe after 30 min clears the trip',
    updateCircuitBreaker(cb, true, 2000 + 10 * 60 * 1000 + 1 + 30 * 60 * 1000 + 1) === 'reprobe' && cb.circuitBroken === false, cb);
  const cb2 = { emptySince: 5000, circuitBroken: false, circuitBrokenAt: null };
  check('breaker: a good scrape clears the empty clock',
    updateCircuitBreaker(cb2, false, 6000) === 'ok' && cb2.emptySince === null, cb2);

  // ---- (f) scheduled-restart decision --------------------------------------
  check('restart: interval not elapsed -> false',
    shouldRestartBrowser({ lastRestartAt: 1000, intervalMs: 6 * 60 * 60 * 1000, scrapeLoopRunning: false, openingTabs: 0 }, 1000 + 60 * 1000) === false);
  check('restart: elapsed + scrape in flight -> defer',
    shouldRestartBrowser({ lastRestartAt: 1000, intervalMs: 1000, scrapeLoopRunning: true, openingTabs: 0 }, 5000) === 'defer');
  check('restart: elapsed + tab opening -> defer',
    shouldRestartBrowser({ lastRestartAt: 1000, intervalMs: 1000, scrapeLoopRunning: false, openingTabs: 1 }, 5000) === 'defer');
  check('restart: elapsed + idle -> true',
    shouldRestartBrowser({ lastRestartAt: 1000, intervalMs: 1000, scrapeLoopRunning: false, openingTabs: 0 }, 5000) === true);
  check('restart: interval 0 disables -> false',
    shouldRestartBrowser({ lastRestartAt: 1000, intervalMs: 0, scrapeLoopRunning: false, openingTabs: 0 }, 5000) === false);

  // ---- (g) 4xx vs 5xx push handling -----------------------------------------
  const logPath = process.env.FAILED_PUSH_LOG_FILE;
  const logLines = () => {
    try { return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
    catch (_) { return []; }
  };
  fetchMode = '400';
  fetchCalls = [];
  const e4 = freshEntry('4-400');
  await pushToBackend(e4, snap('bad-team-a-vs-bad-team-b', 'Bad Team A', 'Bad Team B', 1));
  check('4xx: one attempt, lastPushOk false, error carries status',
    rateCalls().length === 1 && e4.lastPushOk === false && /backend 400/.test(e4.lastPushError || ''), e4);
  await pushToBackend(e4, snap('bad-team-a-vs-bad-team-b', 'Bad Team A', 'Bad Team B', 1));
  check('4xx: identical body is NOT retried', rateCalls().length === 1, rateCalls().length);
  check('4xx: failed push logged once (snapshot + timestamp)',
    logLines().filter((l) => l.matchKey === 'bad-team-a-vs-bad-team-b').length === 1
    && !!logLines().find((l) => l.matchKey === 'bad-team-a-vs-bad-team-b' && l.ts && l.snapshot && l.snapshot.seq === 1),
    logLines());

  fetchMode = '500';
  fetchCalls = [];
  const e5 = freshEntry('4-500');
  await pushToBackend(e5, snap('flaky-a-vs-flaky-b', 'Flaky A', 'Flaky B', 1));
  check('5xx: attempt logged, backoff set (2s), not marked pushed',
    rateCalls().length === 1 && e5.lastPushOk === false && e5.pushBackoffMs === 2000
    && e5.nextPushAttemptAt > Date.now() && e5.lastPushedJson === null, e5);
  await pushToBackend(e5, snap('flaky-a-vs-flaky-b', 'Flaky A', 'Flaky B', 1));
  check('5xx: immediate retry is held by the backoff', rateCalls().length === 1, rateCalls().length);
  e5.nextPushAttemptAt = 0;
  fetchMode = 'ok';
  await pushToBackend(e5, snap('flaky-a-vs-flaky-b', 'Flaky A', 'Flaky B', 2));
  check('5xx: changed snapshot retries after backoff and succeeds (backoff reset)',
    rateCalls().length === 2 && e5.lastPushOk === true && e5.pushBackoffMs === 0, e5);

  fetchMode = 'throw';
  fetchCalls = [];
  const e6 = freshEntry('4-timeout');
  await pushToBackend(e6, snap('timeout-a-vs-timeout-b', 'Timeout A', 'Timeout B', 1));
  check('timeout: treated like 5xx (backoff set, logged)',
    rateCalls().length === 1 && e6.pushBackoffMs === 2000
    && logLines().some((l) => l.matchKey === 'timeout-a-vs-timeout-b'), e6);

  // ---- (g) STALE_SEQ resync -------------------------------------------------
  fetchMode = '409stale';
  fetchCalls = [];
  const e7 = freshEntry('4-stale');
  await pushToBackend(e7, snap('stale-a-vs-stale-b', 'Stale A', 'Stale B', 1));
  check('STALE_SEQ: first attempt seq=1, error names STALE_SEQ',
    rateCalls()[0].body.seq === 1 && /STALE_SEQ/.test(e7.lastPushError || ''), e7);
  await pushToBackend(e7, snap('stale-a-vs-stale-b', 'Stale A', 'Stale B', 1));
  check('STALE_SEQ: that body is NOT retried', rateCalls().length === 1, rateCalls().length);
  e7.nextPushAttemptAt = 0;
  fetchMode = 'ok';
  await pushToBackend(e7, snap('stale-a-vs-stale-b', 'Stale A', 'Stale B', 2));
  check('STALE_SEQ: resynced — next push seq is lastSeq+1 = 8',
    rateCalls().length === 2 && rateCalls()[1].body.seq === 8 && _seqMap.get('stale-a-vs-stale-b') === 8,
    rateCalls()[1] && rateCalls()[1].body);

  // ---- (g) flags heartbeat ----------------------------------------------------
  fetchMode = 'ok';
  fetchCalls = [];
  _flagsHeartbeatMap.clear();
  const hbBody = { matchKey: 'south-africa-vs-bangladesh', home: 'South Africa', away: 'Bangladesh', marketFlags: { fancy: true, bookmaker: true, premium: true, observed: true }, startMs: 1790000000000 };
  const hb1 = await pushFlagsHeartbeat(hbBody);
  check('flags heartbeat: sent with identity fields',
    hb1 === 'sent' && flagCalls().length === 1
    && flagCalls()[0].body.instanceId === INSTANCE_ID && flagCalls()[0].body.version === '1.2.9'
    && flagCalls()[0].body.startMs === 1790000000000
    && JSON.stringify(flagCalls()[0].body.marketFlags) === JSON.stringify(hbBody.marketFlags),
    flagCalls()[0] && flagCalls()[0].body);
  const hb2 = await pushFlagsHeartbeat(hbBody);
  check('flags heartbeat: identical body throttled (<60s)', hb2 === 'throttled' && flagCalls().length === 1, hb2);
  const hb3 = await pushFlagsHeartbeat({ ...hbBody, marketFlags: { fancy: true, bookmaker: true, premium: false, observed: true } });
  check('flags heartbeat: changed flags send immediately', hb3 === 'sent' && flagCalls().length === 2, hb3);
  fetchMode = '404';
  const hb4 = await pushFlagsHeartbeat({ ...hbBody, matchKey: 'india-vs-pakistan', home: 'India', away: 'Pakistan' });
  check('flags heartbeat: 404 -> rejected (backend endpoint may not exist yet)', hb4 === 'rejected' && flagCalls().length === 3, hb4);
  const hb5 = await pushFlagsHeartbeat({ ...hbBody, matchKey: 'india-vs-pakistan', home: 'India', away: 'Pakistan' });
  check('flags heartbeat: 4xx body is not retried (marked sent)', hb5 === 'throttled' && flagCalls().length === 3, hb5);
  fetchMode = 'throw';
  const hb6 = await pushFlagsHeartbeat({ ...hbBody, matchKey: 'england-vs-sri-lanka', home: 'England', away: 'Sri Lanka' });
  check('flags heartbeat: timeout -> failed + logged',
    hb6 === 'failed' && logLines().some((l) => l.matchKey === 'england-vs-sri-lanka'), hb6);

  // ---- (h) failed-push log direct --------------------------------------------
  const directLog = path.join(tmpDir, 'direct.log');
  logFailedPush({ matchKey: 'direct-a-vs-direct-b', eventId: '4-direct', seq: 5, reason: 'unit test', status: 500, snapshot: { a: 1 }, filePath: directLog });
  const directLines = fs.readFileSync(directLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check('failed-push log: one JSON line with ts/matchKey/seq/reason/snapshot',
    directLines.length === 1 && !!directLines[0].ts && directLines[0].matchKey === 'direct-a-vs-direct-b'
    && directLines[0].seq === 5 && directLines[0].snapshot && directLines[0].snapshot.a === 1, directLines[0]);
  fs.writeFileSync(directLog, 'x'.repeat(40));
  logFailedPush({ matchKey: 'rotate-a-vs-rotate-b', eventId: '4-rot', seq: 1, reason: 'rotate', status: null, snapshot: { b: 2 }, filePath: directLog, maxBytes: 100 });
  check('failed-push log: rotates past maxBytes (old -> .1)',
    fs.existsSync(directLog + '.1')
    && fs.readFileSync(directLog, 'utf8').includes('rotate-a-vs-rotate-b'), fs.existsSync(directLog + '.1'));

  // ---- (i) reload auth + clock skew -------------------------------------------
  check('reload auth: token env read', RELOAD_TOKEN === 'test-token-129', RELOAD_TOKEN);
  check('reload auth: no headers -> refuse', isReloadAuthorized({ headers: {} }) === false);
  check('reload auth: wrong token -> refuse', isReloadAuthorized({ headers: { 'x-reload-token': 'nope' } }) === false);
  check('reload auth: correct token -> allow', isReloadAuthorized({ headers: { 'x-reload-token': 'test-token-129' } }) === true);
  check('reload auth: no req -> refuse', isReloadAuthorized(null) === false);
  const base = Date.parse('Mon, 01 Dec 2026 03:13:52 GMT');
  check('clock skew: +120s', computeClockSkew('Mon, 01 Dec 2026 03:13:52 GMT', base + 120000) === 120000, computeClockSkew('Mon, 01 Dec 2026 03:13:52 GMT', base + 120000));
  check('clock skew: -90s', computeClockSkew('Mon, 01 Dec 2026 03:13:52 GMT', base - 90000) === -90000);
  check('clock skew: null header -> null', computeClockSkew(null, base) === null);
  check('clock skew: garbage header -> null', computeClockSkew('not a date', base) === null);

  if (failures > 0) {
    console.log(`\n${failures} FAILURE(S)`);
    process.exit(1);
  }
  console.log('\nAll v1.2.9 checks passed.');
}

main()
  .catch((err) => { console.error('TEST ERROR:', err); process.exit(1); })
  .finally(() => {
    global.fetch = origFetch;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  });
