// Unit + mock-browser checks for scraper v1.2.2 (no real reference site).
//   Part A (no browser): sport inference, generic-selection team fix,
//     badge stripping, sport on every snapshot + pushed body.
//   Part B (local Puppeteer + mock pages in /tmp/mock-multi):
//     (a) In-Play list discovery carries the right sport per link,
//         and the left-menu sport items do NOT poison it;
//     (b) pushed snapshots include sport;
//     (c) heading variants still parse ("MATCH ODDS:", "Match Odds |
//         Live", "MatchOdds", "BOOKMAKER MARKET:", "FancyBet");
//     (d) the three mis-parsed cases yield correct teams (never wrong
//         teams pushed);
//     (e) the 60s wait + 3s re-scan catch a slow-rendering market page.
// Run: NODE_ENV=test node test-v122.cjs   (from this directory)
//   (or: npm test — runs v121 + v122)
// Exit 0 = all pass, 1 = any failure.

process.env.NODE_ENV = 'test';
const http = require('http');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const {
  buildSnapshot, pushToBackend,
  extractFullMarket, extractMatchLinks, inferSportFromText,
  cleanTeamName, scrapeMatchPage, openMatchTab, TEAM_ALIASES,
  _setBrowser,
} = require('./server.js');

const MOCK_DIR = '/tmp/mock-multi';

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

// Minimal raw extract with the given Match Odds selections (and nothing else).
function rawWithSelections(selections, opts = {}) {
  return {
    pageTitle: opts.pageTitle || 'Market',
    league: opts.league || null, venue: null, codeScores: {},
    battingTeam: opts.battingTeam || null, statusText: null,
    winProbability: opts.winProbability || [],
    ballByBall: [],
    matchOdds: { matched: null, matchedValue: null, selections },
    bookmaker: { title: null, selections: [] },
    fancy: [],
    sectionsFound: { score: false, winProbability: false, ballByBall: false, matchOdds: selections.length > 0, bookmaker: false, fancy: false },
    notes: [],
  };
}
const sel = (team, back = 2.0, lay = 2.1) => ({
  team, back: { price: back, amount: '1000' }, lay: { price: lay, amount: '900' }, suspended: false,
});

// ---------------------------------------------------------------------------
// Part A — unit checks (no browser)
// ---------------------------------------------------------------------------
async function partA() {
  console.log('\n--- Part A: unit checks ---');

  // ---- inferSportFromText mirrors the backend inferSport ----
  check('infer: New Zealand vs India -> cricket',
    inferSportFromText('New Zealand', 'India', 'India tour of New Zealand 2026', null) === 'cricket');
  check('infer: Cagliari vs AC Milan + Serie A -> football',
    inferSportFromText('Cagliari', 'AC Milan', 'Serie A', null) === 'football');
  check('infer: Cagliari vs AC Milan, no league -> football (club list)',
    inferSportFromText('Cagliari', 'AC Milan', null, null) === 'football');
  check('infer: comma names Rencheli/Villarreal -> tennis',
    inferSportFromText('Rencheli, A', 'Villarreal, Dulce Maria', 'ITF W15', null) === 'tennis');
  check('infer: one comma name + ITF league -> tennis',
    inferSportFromText('Rencheli, A', 'Smith', 'ITF W15', null) === 'tennis');
  check('infer: unknown teams -> other (never a guess)',
    inferSportFromText('Team Alpha', 'Team Beta', 'Friendly', null) === 'other');
  check('infer: Hyderabad vs Lucknow -> cricket (team list)',
    inferSportFromText('Hyderabad', 'Lucknow', null, null) === 'cricket');

  // ---- cleanTeamName strips display badges ----
  check('cleanTeamName "Hyderabad (V)" -> Hyderabad', cleanTeamName('Hyderabad (V)') === 'Hyderabad');
  check('cleanTeamName "Rencheli, A" unchanged', cleanTeamName('Rencheli, A') === 'Rencheli, A');
  check('cleanTeamName null -> null', cleanTeamName(null) === null);

  // ---- (d) the three mis-parsed cases ----
  // 1. "over-vs-under": both selections generic -> title teams win.
  const snapOver = buildSnapshot(
    rawWithSelections([sel('Over'), sel('Under')]),
    'Hyderabad (V) vs Lucknow (V)', 'cricket');
  check('over-vs-under: home Hyderabad', snapOver.home === 'Hyderabad', snapOver.home);
  check('over-vs-under: away Lucknow', snapOver.away === 'Lucknow', snapOver.away);
  check('over-vs-under: matchKey hyderabad-vs-lucknow', snapOver.matchKey === 'hyderabad-vs-lucknow', snapOver.matchKey);
  check('over-vs-under: sport cricket (list)', snapOver.sport === 'cricket', snapOver.sport);

  // 2. "braga-b-vs-over": home real, away generic -> title supplies away.
  const snapBraga = buildSnapshot(
    rawWithSelections([sel('Braga B'), sel('Over')]),
    'Braga B vs Porto B', 'football');
  check('braga-b-vs-over: home Braga B', snapBraga.home === 'Braga B', snapBraga.home);
  check('braga-b-vs-over: away Porto B (from title)', snapBraga.away === 'Porto B', snapBraga.away);
  check('braga-b-vs-over: matchKey braga-b-vs-porto-b', snapBraga.matchKey === 'braga-b-vs-porto-b', snapBraga.matchKey);

  // 3. "hyderabad-v-vs-over": selections carry the (V) badge AND a generic
  //    away -> badge stripped, title supplies the real away team.
  const snapHyd = buildSnapshot(
    rawWithSelections([sel('Hyderabad (V)'), sel('Over')]),
    'Hyderabad (V) vs Lucknow (V)', 'cricket');
  check('hyderabad-v-vs-over: home Hyderabad (badge stripped)', snapHyd.home === 'Hyderabad', snapHyd.home);
  check('hyderabad-v-vs-over: away Lucknow', snapHyd.away === 'Lucknow', snapHyd.away);
  check('hyderabad-v-vs-over: matchKey hyderabad-vs-lucknow', snapHyd.matchKey === 'hyderabad-vs-lucknow', snapHyd.matchKey);

  // Football 3-way: Draw is filtered, home/away stay correct.
  const snapDraw = buildSnapshot(
    rawWithSelections([sel('Cagliari', 2.1), sel('Draw', 3.4), sel('AC Milan', 1.8)]),
    'Cagliari vs AC Milan', 'football');
  check('draw filtered: home Cagliari', snapDraw.home === 'Cagliari', snapDraw.home);
  check('draw filtered: away AC Milan', snapDraw.away === 'AC Milan', snapDraw.away);
  check('draw filtered: matchKey cagliari-vs-ac-milan', snapDraw.matchKey === 'cagliari-vs-ac-milan', snapDraw.matchKey);

  // Real selections still win over the title (no regression).
  const snapReal = buildSnapshot(
    rawWithSelections([sel('New Zealand', 9.8), sel('India', 11.5)]),
    'Hyderabad (V) vs Lucknow (V)', 'cricket');
  check('real selections win: home New Zealand', snapReal.home === 'New Zealand', snapReal.home);
  check('real selections win: away India', snapReal.away === 'India', snapReal.away);

  // Win-probability teams are used when selections are generic and no
  // title is available; a duplicated home team never becomes away.
  const snapWp = buildSnapshot(
    rawWithSelections([sel('Over'), sel('Under')], {
      winProbability: [{ team: 'Lucknow', pct: 60 }, { team: 'Hyderabad', pct: 40 }],
    }),
    null, 'other');
  check('winProb fallback: home Lucknow', snapWp.home === 'Lucknow', snapWp.home);
  check('winProb fallback: away Hyderabad', snapWp.away === 'Hyderabad', snapWp.away);

  // ---- sport on the snapshot: list wins, else inference, else other ----
  check('sport: list football trusted over inference',
    buildSnapshot(rawWithSelections([sel('Cagliari'), sel('AC Milan')]), null, 'football').sport === 'football');
  check('sport: list other -> inferred tennis from comma names',
    buildSnapshot(rawWithSelections([sel('Rencheli, A'), sel('Villarreal, Dulce Maria')]), null, 'other').sport === 'tennis');
  check('sport: list other + unknown teams -> other',
    buildSnapshot(rawWithSelections([sel('Team Alpha'), sel('Team Beta')]), null, 'other').sport === 'other');
  check('sport: no list sport + Serie A league -> football',
    buildSnapshot(rawWithSelections([sel('Cagliari'), sel('AC Milan')], { league: 'Serie A' }), null, undefined).sport === 'football');

  // ---- (b) pushed body includes sport (stub fetch) ----
  const bodies = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return { ok: true, status: 200 };
  };
  const entry = freshEntry('evt-sport');
  await pushToBackend(entry, snapOver);
  check('pushed body includes sport cricket', bodies.length === 1 && bodies[0].sport === 'cricket', bodies[0]);
  check('pushed body matchKey hyderabad-vs-lucknow', bodies[0] && bodies[0].matchKey === 'hyderabad-vs-lucknow', bodies[0] && bodies[0].matchKey);
  global.fetch = origFetch;
}

// ---------------------------------------------------------------------------
// Part B — mock-browser checks (Puppeteer + /tmp/mock-multi)
// ---------------------------------------------------------------------------
function mockServer() {
  const routes = {
    '/inplay': 'inplay.html',
    '/fullMarket/4-111': 'market-cricket.html',
    '/fullMarket/4-222': 'market-football.html',
    '/fullMarket/4-333': 'market-tennis.html',
  };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const file = routes[pathname];
    if (!file) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fs.readFileSync(path.join(MOCK_DIR, file)));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function partB() {
  console.log('\n--- Part B: mock-browser checks ---');
  const server = await mockServer();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  let browser = null;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    _setBrowser(browser);

    // ---- (a) discovery: sport per link, menu does not poison it ----
    const listPage = await browser.newPage();
    await listPage.goto(`${base}/inplay`, { waitUntil: 'domcontentloaded' });
    const links = await listPage.evaluate(extractMatchLinks);
    check('discovery: 3 links found', links.length === 3, links);
    const byId = Object.fromEntries(links.map((l) => [l.eventId, l]));
    check('discovery: 4-111 sport cricket', byId['4-111'] && byId['4-111'].sport === 'cricket', byId['4-111']);
    check('discovery: 4-222 sport football', byId['4-222'] && byId['4-222'].sport === 'football', byId['4-222']);
    check('discovery: 4-333 sport tennis', byId['4-333'] && byId['4-333'].sport === 'tennis', byId['4-333']);
    check('discovery: 4-111 title kept', byId['4-111'] && byId['4-111'].title === 'Hyderabad (V) vs Lucknow (V)', byId['4-111']);
    await listPage.close();

    // ---- (c)+(d) cricket page: heading variants + Over/Under fix ----
    const cricket = await openMatchTab(`${base}/fullMarket/4-111?marketId=1.1`,
      { title: 'Hyderabad (V) vs Lucknow (V)', sport: 'cricket' });
    check('cricket: tab opened', !!cricket && cricket.status === 'open', cricket && cricket.status);
    check('cricket: entry carries sport', cricket && cricket.sport === 'cricket', cricket && cricket.sport);
    const snapC = await scrapeMatchPage(cricket);
    check('cricket: home Hyderabad (not Over)', snapC.home === 'Hyderabad', snapC.home);
    check('cricket: away Lucknow (not Under)', snapC.away === 'Lucknow', snapC.away);
    check('cricket: matchKey hyderabad-vs-lucknow', snapC.matchKey === 'hyderabad-vs-lucknow', snapC.matchKey);
    check('cricket: sport cricket', snapC.sport === 'cricket', snapC.sport);
    check('cricket: "MATCH ODDS:" heading parsed', snapC.sectionsFound.matchOdds === true, snapC.sectionsFound);
    check('cricket: "BOOKMAKER MARKET:" heading parsed', snapC.sectionsFound.bookmaker === true, snapC.sectionsFound);
    check('cricket: "FancyBet" heading parsed', snapC.sectionsFound.fancy === true, snapC.sectionsFound);
    check('cricket: fancy rows parsed', snapC.fancy.length === 2, snapC.fancy.length);
    check('cricket: raw selections still Over/Under (extraction unchanged)',
      snapC.matchOdds.selections.map((s) => s.team).join('/') === 'Over/Under',
      snapC.matchOdds.selections.map((s) => s.team));

    // ---- football page: "Match Odds | Live" + Draw filtering ----
    const football = await openMatchTab(`${base}/fullMarket/4-222?marketId=1.2`,
      { title: 'Cagliari vs AC Milan', sport: 'football' });
    const snapF = await scrapeMatchPage(football);
    check('football: home Cagliari', snapF.home === 'Cagliari', snapF.home);
    check('football: away AC Milan (Draw filtered)', snapF.away === 'AC Milan', snapF.away);
    check('football: matchKey cagliari-vs-ac-milan', snapF.matchKey === 'cagliari-vs-ac-milan', snapF.matchKey);
    check('football: sport football', snapF.sport === 'football', snapF.sport);
    check('football: "Match Odds | Live" heading parsed', snapF.sectionsFound.matchOdds === true, snapF.sectionsFound);
    check('football: winProbability parsed', snapF.winProbability.length === 2, snapF.winProbability);

    // ---- (e) tennis page: slow render — 60s wait + 3s re-scan ----
    // (i) openMatchTab must WAIT for the odds table (renders at ~2s).
    const t0 = Date.now();
    const tennis = await openMatchTab(`${base}/fullMarket/4-333?marketId=1.3`,
      { title: 'Rencheli, A vs Villarreal, Dulce Maria', sport: 'tennis' });
    const waitedMs = Date.now() - t0;
    check('tennis: tab opened after waiting for render', !!tennis && tennis.status === 'open', tennis && tennis.status);
    check('tennis: openMatchTab waited ~2s for "MatchOdds" text', waitedMs >= 1500 && waitedMs < 10000, waitedMs);
    const snapT = await scrapeMatchPage(tennis);
    check('tennis: home "Rencheli, A"', snapT.home === 'Rencheli, A', snapT.home);
    check('tennis: away "Villarreal, Dulce Maria"', snapT.away === 'Villarreal, Dulce Maria', snapT.away);
    check('tennis: sport tennis', snapT.sport === 'tennis', snapT.sport);
    check('tennis: "MatchOdds" (no space) heading parsed', snapT.sectionsFound.matchOdds === true, snapT.sectionsFound);

    // (ii) scrapeMatchPage re-scan: first evaluate runs BEFORE the 2s
    // render, the 3s retry must find the table anyway.
    const rawPage = await browser.newPage();
    await rawPage.goto(`${base}/fullMarket/4-333?marketId=1.3`, { waitUntil: 'domcontentloaded' });
    const first = await rawPage.evaluate(extractFullMarket, TEAM_ALIASES);
    check('retry: first scan finds nothing (pre-render)', first.matchOdds.selections.length === 0 && first.fancy.length === 0, first.matchOdds.selections.length);
    const snapR = await scrapeMatchPage({ page: rawPage, title: 'Rencheli, A vs Villarreal, Dulce Maria', sport: 'tennis' });
    check('retry: re-scan after 3s finds the market', snapR.matchKey === 'rencheli-a-vs-villarreal-dulce-maria', snapR.matchKey);
    check('retry: re-scanned snapshot has tennis teams', snapR.home === 'Rencheli, A' && snapR.away === 'Villarreal, Dulce Maria', `${snapR.home} / ${snapR.away}`);
    await rawPage.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
}

async function main() {
  await partA();
  await partB();
  console.log(failures === 0 ? '\nALL v1.2.2 CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error('TEST CRASH:', err); process.exit(1); });
