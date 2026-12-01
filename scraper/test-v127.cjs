// Targeted test for scraper v1.2.7:
//  (a) PRE-START WINDOW (owner rule 1 Dec 06:24): a match starting
//      within the next 10 minutes opens a tab; a match starting in 30
//      minutes does not; a finished match's tab closes; a live match
//      stays open. A pre-start tab survives a failed upcoming read
//      while its start time is still eligible, and closes once grace
//      (30 min past start) expires.
//  (b) START-TIME MAP: backend /sports/events rows (home/away/
//      startTime) reduce to slug(home)-vs-slug(away) -> startMs.
//  (c) CRICKET ONLY (owner rule 1 Dec 06:26): a football row never
//      opens a tab; a virtual-cricket row never opens a tab; a live
//      cricket match does. Unknown ('other') rows open and the
//      snapshot-level gate decides once the market page renders.
// Run: NODE_ENV=test node test-v127.cjs   (from this directory)
// Exit 0 = all pass, 1 = any failure. No browser needed: document is stubbed.
'use strict';

process.env.NODE_ENV = 'test';
const {
  extractFullMarket, buildSnapshot, TEAM_ALIASES,
  isPreStartEligible, buildStartTimeMap, computeWantedTabs,
  isNonCricketSport, PRE_START_WINDOW_MS, PRE_START_GRACE_MS,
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

// Fixed "now": 1 Dec 2026, 06:24 PKT (01:24 UTC) — the owner's call.
const NOW = Date.parse('2026-12-01T01:24:00.000Z');
const MIN = 60 * 1000;
const link = (eventId, title, sport) => ({
  url: `https://www.wbhbhks5x3.xyz/#/fullMarket/${eventId}?marketId=1.1`,
  eventId, title, sport,
});
const ev = (home, away, startMs) => ({
  home, away, startTime: new Date(startMs).toISOString(), status: 'upcoming',
});
const openEntry = (eventId, openReason, startMs) => ({
  url: `https://www.wbhbhks5x3.xyz/#/fullMarket/${eventId}?marketId=1.1`,
  eventId, title: 'Some Match', sport: 'cricket', openReason, startMs,
});

check('window defaults: 10 min window, 30 min grace',
  PRE_START_WINDOW_MS === 10 * MIN && PRE_START_GRACE_MS === 30 * MIN,
  { PRE_START_WINDOW_MS, PRE_START_GRACE_MS });

// ---- (a) Window predicate --------------------------------------------------
check('window: starts in 5 min -> eligible', isPreStartEligible(NOW + 5 * MIN, NOW) === true);
check('window: starts in exactly 10 min -> eligible (boundary inclusive)',
  isPreStartEligible(NOW + 10 * MIN, NOW) === true);
check('window: starts in 10 min + 1s -> NOT eligible',
  isPreStartEligible(NOW + 10 * MIN + 1000, NOW) === false);
check('window: starts in 30 min -> NOT eligible', isPreStartEligible(NOW + 30 * MIN, NOW) === false);
check('window: started 5 min ago -> eligible (list lag / delayed start)',
  isPreStartEligible(NOW - 5 * MIN, NOW) === true);
check('window: started exactly 30 min ago -> eligible (grace boundary)',
  isPreStartEligible(NOW - 30 * MIN, NOW) === true);
check('window: started 31 min ago -> NOT eligible',
  isPreStartEligible(NOW - 31 * MIN, NOW) === false);
check('window: finished 2h ago -> NOT eligible',
  isPreStartEligible(NOW - 2 * 60 * MIN, NOW) === false);
check('window: invalid start time -> NOT eligible',
  isPreStartEligible('not-a-date', NOW) === false
  && isPreStartEligible(null, NOW) === false);
check('window: ISO string input works',
  isPreStartEligible(new Date(NOW + 5 * MIN).toISOString(), NOW) === true);
check('window: custom windowMs honoured (5 min)',
  isPreStartEligible(NOW + 6 * MIN, NOW, 5 * MIN, 30 * MIN) === false
  && isPreStartEligible(NOW + 4 * MIN, NOW, 5 * MIN, 30 * MIN) === true);

// ---- (b) Start-time map ----------------------------------------------------
const startMap = buildStartTimeMap([
  ev('New Zealand', 'India', NOW + 5 * MIN),
  ev('Pakistan', 'South Africa', NOW + 30 * MIN),
  { home: 'X' }, // no away -> ignored
  { home: 'A', away: 'B' }, // no startTime -> ignored
  { home: 'C', away: 'D', startTime: 'garbage' }, // unparseable -> ignored
]);
check('start map: NZ vs India resolves to its start time',
  startMap.get('new-zealand-vs-india') === NOW + 5 * MIN, [...startMap.entries()]);
check('start map: Pakistan vs South Africa resolves',
  startMap.get('pakistan-vs-south-africa') === NOW + 30 * MIN);
check('start map: malformed rows ignored (size 2)', startMap.size === 2, startMap.size);

// ---- (c) Wanted-set: the four required window cases -----------------------
const nzInd5 = {
  upcomingLinks: [link('4-111', 'New Zealand vs India', 'cricket')],
  backendEvents: [ev('New Zealand', 'India', NOW + 5 * MIN)],
};
let r = computeWantedTabs({
  liveLinks: [], upcomingLinks: nzInd5.upcomingLinks,
  backendEvents: nzInd5.backendEvents, openEntries: [], nowMs: NOW,
});
check('wanted: match starting in 5 min OPENS a tab',
  r.toOpen.length === 1 && r.toOpen[0].eventId === '4-111' && r.toOpen[0].reason === 'pre-start',
  r.toOpen);
check('wanted: 5-min match is in the wanted set', r.wanted.has('4-111') && r.toClose.length === 0);

r = computeWantedTabs({
  liveLinks: [],
  upcomingLinks: [link('4-111', 'New Zealand vs India', 'cricket')],
  backendEvents: [ev('New Zealand', 'India', NOW + 30 * MIN)],
  openEntries: [], nowMs: NOW,
});
check('wanted: match starting in 30 min does NOT open a tab',
  r.toOpen.length === 0 && r.wanted.size === 0, { toOpen: r.toOpen, wanted: [...r.wanted.keys()] });

r = computeWantedTabs({
  liveLinks: [], upcomingLinks: [], backendEvents: [],
  openEntries: [openEntry('4-999', 'live', NOW - 2 * 60 * MIN)], nowMs: NOW,
});
check('wanted: finished match tab CLOSES',
  r.toClose.length === 1 && r.toClose[0] === '4-999' && r.wanted.size === 0, r.toClose);

r = computeWantedTabs({
  liveLinks: [link('4-777', 'New Zealand vs India', 'cricket')],
  upcomingLinks: [], backendEvents: [],
  openEntries: [openEntry('4-777', 'live', NOW - 60 * MIN)], nowMs: NOW,
});
check('wanted: live match STAYS open',
  r.toClose.length === 0 && r.wanted.has('4-777') && r.wanted.get('4-777').reason === 'live',
  { toClose: r.toClose, wanted: [...r.wanted.entries()] });

// ---- (c2) Pre-start tab survival -------------------------------------------
r = computeWantedTabs({
  liveLinks: [], upcomingLinks: null, backendEvents: null, // upcoming read FAILED
  openEntries: [openEntry('4-111', 'pre-start', NOW + 5 * MIN)], nowMs: NOW,
});
check('wanted: pre-start tab survives a failed upcoming read',
  r.wanted.has('4-111') && r.toClose.length === 0, { wanted: [...r.wanted.keys()], toClose: r.toClose });

r = computeWantedTabs({
  liveLinks: [], upcomingLinks: null, backendEvents: null,
  openEntries: [openEntry('4-111', 'pre-start', NOW - 31 * MIN)], nowMs: NOW,
});
check('wanted: pre-start tab closes once grace expires',
  r.toClose.length === 1 && r.toClose[0] === '4-111', r.toClose);

r = computeWantedTabs({
  liveLinks: [],
  upcomingLinks: [link('4-222', 'Mumbai Indians vs Chennai Super Kings', 'cricket')],
  backendEvents: [], // no matching fixture -> unknown start time
  openEntries: [], nowMs: NOW,
});
check('wanted: upcoming match with no backend fixture never opens (unknown start time)',
  r.toOpen.length === 0 && r.wanted.size === 0);

r = computeWantedTabs({
  liveLinks: [link('4-333', 'New Zealand vs India', 'cricket')],
  upcomingLinks: [link('4-333', 'New Zealand vs India', 'cricket')],
  backendEvents: [ev('New Zealand', 'India', NOW + 5 * MIN)],
  openEntries: [], nowMs: NOW,
});
check('wanted: live beats upcoming for the same match (one tab, reason live)',
  r.toOpen.length === 1 && r.toOpen[0].reason === 'live', r.toOpen);

// ---- (d) Cricket-only gate --------------------------------------------------
check('gate: football is non-cricket', isNonCricketSport('football') === true);
check('gate: tennis is non-cricket', isNonCricketSport('tennis') === true);
check('gate: virtual is non-cricket', isNonCricketSport('virtual') === true);
check('gate: cricket is allowed', isNonCricketSport('cricket') === false);
check('gate: unknown (other) is NOT blocked (snapshot gate decides)',
  isNonCricketSport('other') === false && isNonCricketSport(undefined) === false);

r = computeWantedTabs({
  liveLinks: [link('4-401', 'Real Madrid vs Barcelona', 'football')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: football row NEVER opens a tab',
  r.toOpen.length === 0 && r.wanted.size === 0 && r.skippedNonCricket === 1, r);

r = computeWantedTabs({
  liveLinks: [link('4-402', 'Alcaraz, Carlos vs Sinner, Jannik', 'tennis')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: tennis row NEVER opens a tab',
  r.toOpen.length === 0 && r.skippedNonCricket === 1, r);

r = computeWantedTabs({
  liveLinks: [link('4-403', 'Mumbai Indians vs Chennai Super Kings', 'virtual')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: virtual-cricket row NEVER opens a tab',
  r.toOpen.length === 0 && r.skippedNonCricket === 1, r);

r = computeWantedTabs({
  liveLinks: [link('4-404', 'Virtual Cricket: Mumbai vs Delhi', 'other')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: virtual title on an ungrouped row NEVER opens a tab',
  r.toOpen.length === 0 && r.skippedNonCricket === 1, r);

r = computeWantedTabs({
  liveLinks: [link('4-405', 'Real Madrid vs Barcelona', 'other')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: football clubs on an ungrouped row NEVER open a tab',
  r.toOpen.length === 0 && r.skippedNonCricket === 1, r);

r = computeWantedTabs({
  liveLinks: [link('4-406', 'Alcaraz, Carlos vs Sinner, Jannik', 'other')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: tennis names on an ungrouped row NEVER open a tab',
  r.toOpen.length === 0 && r.skippedNonCricket === 1, r);

r = computeWantedTabs({
  liveLinks: [link('4-407', 'New Zealand vs India', 'cricket')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: live cricket match DOES open a tab',
  r.toOpen.length === 1 && r.toOpen[0].eventId === '4-407' && r.skippedNonCricket === 0, r.toOpen);

r = computeWantedTabs({
  liveLinks: [link('4-408', 'New Zealand vs India', 'other')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: ungrouped cricket teams resolve to cricket and open',
  r.toOpen.length === 1 && r.toOpen[0].eventId === '4-408', r.toOpen);

r = computeWantedTabs({
  liveLinks: [link('4-409', 'Alpha vs Beta', 'other')],
  upcomingLinks: [], backendEvents: [], openEntries: [], nowMs: NOW,
});
check('gate: unresolvable unknown row opens (snapshot gate decides later)',
  r.toOpen.length === 1 && r.toOpen[0].eventId === '4-409', r.toOpen);

// ---- (d2) Snapshot-level sport: football / virtual / cricket --------------
setDoc([
  'Real Madrid',
  '60%',
  'Barcelona',
  '40%',
  'Match Odds',
  'Matched',
  'PTE1,000,000.00',
  'Real Madrid\t1.50\t100\t1.60\t200',
  'Barcelona\t2.50\t80\t2.60\t90',
].join('\n'), 'Real Madrid vs Barcelona');
const fbRaw = extractFullMarket(TEAM_ALIASES);
const fbSnap = buildSnapshot(fbRaw, null, 'other');
check('snapshot: football page resolves to sport=football',
  fbSnap.sport === 'football', fbSnap.sport);
check('snapshot: football page is blocked by the gate',
  isNonCricketSport(fbSnap.sport) === true);

setDoc([
  'Virtual Cricket League',
  'Mumbai Indians',
  '55%',
  'Chennai Super Kings',
  '45%',
  'Match Odds',
  'Matched',
  'PTE2,000,000.00',
  'Mumbai Indians\t1.80\t50\t1.90\t60',
  'Chennai Super Kings\t2.10\t70\t2.20\t80',
].join('\n'), 'Mumbai Indians vs Chennai Super Kings');
const viRaw = extractFullMarket(TEAM_ALIASES);
const viSnap = buildSnapshot(viRaw, null, 'other');
check('snapshot: virtual-cricket page resolves to sport=virtual',
  viSnap.sport === 'virtual', viSnap.sport);
check('snapshot: virtual page is blocked by the gate',
  isNonCricketSport(viSnap.sport) === true);

setDoc([
  'New Zealand',
  '73%',
  'India',
  '27%',
  'Match Odds',
  'Matched',
  'PTE74,273,600.27',
  'New Zealand\t1.01\t90,523\t1.02\t57,944',
  'India\t8.20\t14,845\t9.00\t12,000',
].join('\n'), 'New Zealand vs India');
const ckRaw = extractFullMarket(TEAM_ALIASES);
const ckSnap = buildSnapshot(ckRaw, null, 'other');
check('snapshot: cricket page still resolves to sport=cricket',
  ckSnap.sport === 'cricket', ckSnap.sport);
check('snapshot: cricket page passes the gate',
  isNonCricketSport(ckSnap.sport) === false);

if (failures > 0) {
  console.log(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('\nAll v1.2.7 checks passed.');
