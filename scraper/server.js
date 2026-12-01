// ============================================================================
// Sahara Live Rate Scraper — persistent Puppeteer session (MULTI-MATCH v3, v1.2.8)
// ----------------------------------------------------------------------------
// One headless browser is opened ONCE at startup and kept alive. It keeps
// ONE tab on the reference site's In-Play list and ONE TAB PER LIVE MATCH:
// every live match's full market page is scraped (score, win %, ball-by-ball,
// Match Odds, Bookmaker, Fancy Bet) on a 1-second loop, and every changed
// snapshot is PUSHED to the Sahara backend (POST /api/scraped-rates) so the
// site can display the reference site's real rates for ALL live matches.
//
// The In-Play list is re-read every DISCOVERY_INTERVAL_MS (default 30s):
// tabs open for newly live matches and close for matches that finished or
// disappeared. If the list page cannot be read at all, the scraper keeps
// scraping the single configured TARGET_URL match (v2 fallback behaviour).
//
// The API never re-opens the browser and never re-navigates per request:
// it reads the already-open pages' DOM (page.evaluate) and returns the
// in-memory snapshots as JSON. /api/get-all-rates lists every match;
// /api/get-market and /api/get-live-rate keep the old single-match shape
// for the primary (TARGET_URL) match.
//
// What is captured per match (everything the reference market page shows):
//   score header (both teams, runs/wkts, overs, status sentence),
//   win-probability bar, ball-by-ball overs, Match Odds (matched total +
//   Back/Lay price+amount per team), Bookmaker Market (prices or Suspend),
//   Fancy Bet (EVERY row: name, No price+amount, Yes price+amount).
//
// v1.2.2 changes (on top of v3.1):
//   * `sport` on every pushed snapshot ('cricket' | 'football' | 'tennis'
//     | 'other') — taken from the In-Play list's sport section heading
//     when present, else inferred from team names / league with the SAME
//     rules as the backend's inferSport() (see inferSportFromText).
//   * Team-name fix: Match Odds selections that are generic market words
//     (Over/Under, Yes/No, …) no longer become home/away — the title /
//     win-probability teams win instead (was: "over-vs-under").
//   * Section-heading matching is now case/spacing/punctuation tolerant
//     ("MATCH ODDS:", "MatchOdds", "FancyBet", …).
//   * openMatchTab's 60s wait uses the same tolerant heading test.
//
// v1.2.3 changes (speed only, on top of v1.2.2):
//   * PUSH_INTERVAL_MS default 2000 -> 500: a changed snapshot is pushed
//     to the backend at most 0.5s after it is seen, instead of waiting up
//     to 2s. Worst-case source-change-to-backend drops from ~3s to ~1s.
//     (Scrape cadence stays 1s — the reference page itself only changes
//     per ball, so reading it faster adds load, not speed.)
//
// v1.2.4 changes (ball-running, on top of v1.2.3):
//   * The reference site shows "Ball Running" (one line, or "Ball" /
//     "Running" on two lines) while a ball is in play. parseOddsRows
//     recognises it alongside "Suspend" in Match Odds + Bookmaker and
//     emits per-selection `ballRunning: boolean`; the fancy parser emits
//     ball-running rows as price-less rows with `ballRunning: true`.
//     The backend treats ballRunning exactly like suspended (409 while
//     a ball is running), so no bet can be placed mid-ball.
//   * A row showing a single "Suspend" / "Ball Running" token (no
//     prices at all) now forms a row instead of being dropped.
//   * NOTE: fancy rows that show "Suspend" are still dropped (unchanged
//     behaviour) — only "Ball Running" fancy rows are emitted flagged.
//
// v1.2.5 changes (fancy names + trailing Ball Running, on top of v1.2.4):
//   * LIVE BUG (owner's PC, scraper v3.3): every fancy row on NZ vs India
//     was named "Ball Running" and on other matches "PTE73,472,548.46"
//     (the Matched total). Two causes: (a) v3.3's STOP list had no
//     "ball running" entry, so the overlay text became the row name
//     (fixed in v1.2.4 for the overlay-before-prices order); (b) the
//     fancy parser never excluded the "PTE…" Matched-total line as a
//     name candidate. v1.2.5 skips PTE… lines as names AND while
//     collecting a row's price tokens, in the fancy parser and in
//     parseOddsRows.
//   * Trailing overlay: in innerText the "Ball Running" overlay can land
//     AFTER a row's prices (name → prices → overlay). v1.2.4 only saw
//     it before the prices. Both parsers now peek past a parsed row's
//     prices: a "Ball Running" line immediately after means the row is
//     ball-running — prices nulled, ballRunning: true.
//   * UNVERIFIED (real-DOM order still unknown — the reference site is
//     IP-blocked from here): the fix covers both overlay orders, but
//     only a real page-text dump from the owner's PC can confirm which
//     order the reference DOM actually produces. See SCRAPED_MARKET_SHAPE.md.
//
// v1.2.6 changes (diagnostics + ladder centre-pair + blank-name pages, on top of v1.2.5):
//   * DIAGNOSTICS: a failed scrape now logs WHY — page title, the
//     parser notes, visible-text length, the first ~500 chars of page
//     text, the tab URL, and a failure kind (loading-or-empty /
//     no-markets / content-but-no-headings). The same diag is kept on
//     the tab entry and served by /api/get-all-rates, so the real-DOM
//     evidence survives without a screenshot. Throttled: logged when
//     the text changes, else at most once a minute.
//   * LADDER CENTRE-PAIR RULE (owner, from reference screenshots):
//     the Match Odds table is a 6-level ladder; ONLY the bright centre
//     Back/Lay pair is the live rate (owner: "teesra wala sahi hota
//     hai"). The faded side levels (140/150/280/380...) are FAKE and
//     must never be read. The old code took the FIRST 4 tokens — the
//     fake side values. Now: with >4 tokens the row is a ladder and
//     the centre pair is taken (best back = highest back level, best
//     lay = lowest lay level). Same for Bookmaker rows.
//   * LINE NORMALISATION: innerText from the real site can carry a
//     whole table row on one line (tab- or space-separated cells). The
//     parsers assume one token per line, so such lines are now split
//     into tokens first (tabs always; space-joined only when every
//     token on the line is numeric). Team/market names are never split.
//   * BLANK-NAME PAGES: on pages where the selection-name column
//     renders empty, the named parsers find nothing and the tab used
//     to fail forever. Match Odds / Bookmaker now fall back to
//     POSITIONAL rows (table order = home, away, The Draw; teams are
//     assigned in buildSnapshot from the list title), and Fancy falls
//     back to positional 4-token rows named "Fancy 1..N". A positional
//     row is never preferred over a named one.
//   * RAIN / DIMMED = MARKET CLOSED (owner): when rain stops play the
//     site dims the market (light-black overlay). A dimmed centre pair
//     must never be read as a live rate. Detection: rain / bad-light
//     words in the header/status text, plus a dark translucent overlay
//     overlapping the market area (or a dimming filter on it). When
//     detected, every selection is flagged suspended and every fancy
//     row ball-running — with prices KEPT for display (see DISPLAY
//     RULE below) — fail-closed for betting, self-heals on the next
//     scrape when the overlay lifts.
//   * DISPLAY RULE (owner 1 Dec 06:02): a rate is SHOWN even when its
//     row/market is not bettable (Suspend / Ball Running / dimmed).
//     Display and bettability are separate: the number is shown, the
//     bet is blocked (suspended/ballRunning flags). State flags never
//     discard prices anywhere in the parser now — the v1.2.4/v1.2.5
//     price-nulling for ball-running rows is reversed. No rate in the
//     backend at all -> nothing shown (no-rate = no-show stands).
//   * VERBATIM RULE (owner 1 Dec 06:04): fancy detail is captured
//     EXACTLY as written — real row names, No/Yes prices + amounts,
//     and the per-row Min/Max detail (new `minMax` field, verbatim
//     "Min/Max 1.00 / 1563.00" or null). Placeholder names ("Fancy
//     1"...) are NEVER emitted: a fancy row whose real name cannot be
//     read is dropped, never guessed. Overlay text ("Ball Running",
//     "Suspend") and PTE / Min/Max lines can never become a row name.
//     (The positional fancy fallback is removed; Match Odds keeps its
//     positional fallback because its rows can be named by table order.)
//   * TEAM FALLBACK: when the page yields no team names at all, the
//     score-header codes (via TEAM_ALIASES) now resolve home/away
//     before the snapshot is declared unpushable.
//
// v1.2.7 changes (pre-start window, on top of v1.2.6 — owner rule 1 Dec 06:24):
//   * ONLY RUNNING MATCHES: the scraper extracts data ONLY for matches
//     that are actually running. A match that is not running gets NO
//     tab and NO extraction — the old code already did this for live
//     matches (In-Play list only); v1.2.7 extends the same rule to the
//     new pre-start path below, so a far-future fixture never opens a
//     tab just because it is listed somewhere.
//   * PRE-START WINDOW (10 min): for a match about to start, the
//     scraper opens its tab and starts scraping 10 minutes BEFORE the
//     start time, so rates are already flowing the moment the match
//     goes live. Start times come from OUR backend's GET /sports/events
//     (same backend the scraper already pushes to — Crex fixtures with
//     startTime, home, away); no new data source was added.
//   * HOW THE PRE-START TAB FINDS ITS URL: the reference site's
//     Upcoming list page carries the same fullMarket links as the
//     In-Play list. Discovery now reads BOTH lists every cycle
//     (Upcoming candidates are probed in the same way as the In-Play
//     candidates). An upcoming link is opened only when its teams
//     match a backend fixture whose start time is within the 10-min
//     window; a link with no matching fixture (unknown start time) is
//     skipped — the In-Play list picks it up when it goes live.
//     ASSUMPTION (unverifiable from here — the reference site is
//     IP-blocked): an Upcoming list page exists with fullMarket links
//     and the pre-start market page renders (or 404s/counts down until
//     markets open). If no Upcoming candidate yields links, the
//     scraper logs it and falls back to live-only — nothing breaks.
//     A pre-start tab whose page has no market data yet just fails
//     its scrapes with the v1.2.6 diagnostics until markets appear.
//   * GRACE (30 min past start): a pre-start tab stays open while its
//     stored start time is still within the window, even if the
//     upcoming read fails or the match is slow to appear on the
//     In-Play list (list lag / delayed start). A live tab that drops
//     off the In-Play list for one cycle survives the same way when
//     its known start time is within grace. Once grace expires the tab
//     closes — a finished match never keeps a tab.
//   * The window logic is PURE (isPreStartEligible /
//     buildStartTimeMap / computeWantedTabs) and unit-tested in
//     test-v127.cjs — no browser needed. Everything else is unchanged:
//     centre-pair ladder, dimmed/marketClosed, fancy verbatim,
//     failure diagnostics, push-on-change + heartbeat, 1s cadence.
//
// v1.2.8 changes (fake-fancy guard, on top of v1.2.7 — owner 1 Dec 07:18):
//   * LIVE BUG: the stopped NZ vs India market page carried five fancy
//     rows named only with times ("13:30", "13:40", "18:00", "20:00",
//     "Tomorrow 13:45") — the IDENTICAL five on four other stopped pages
//     (SRH/RCB/NZ Legends, Clarke Road United), all with empty Match
//     Odds + Bookmaker and no score header — while the reference site has
//     NO such fancy at all. Wrong fancy = wrong bets = big loss for the
//     owner; this must never happen again. Root cause: the fancy parser
//     slices from the "Fancy Bet" heading to end-of-page and accepts ANY
//     line followed by 4 numeric tokens as a row — on a stopped page the
//     market area is empty and the lines after the heading are lottery /
//     fixtures times with No/Yes odds. Fix: isTimeOrDateName() — a line
//     that is only a time or a date (pure time, day-word + time, time-
//     first, or a date) is NEVER a fancy row name, in either the normal
//     or the ball-running branch; it is skipped and counted in a
//     diagnostic note. A page whose only "fancy" rows are times then
//     yields an EMPTY fancy array, and scrapeMatchPage treats the page
//     as empty (one 3s retry, then throws "no market data") — nothing is
//     pushed, so the stale fake snapshot ages out of the backend instead
//     of being re-served as fresh. Real rows are untouched: names,
//     No/Yes prices + amounts and Min/Max stay verbatim (SA page: 60
//     real rows, all kept). Match Odds / Bookmaker: the stopped India
//     page carries NO such headings at all (snapshot notes confirm), so
//     there is nothing to restore by code — emitting nothing is correct
//     (no-rate = no-show); when play resumes and the reference page
//     renders the markets, the existing heading-anchored parsers pick
//     them up exactly as they do on the SA page. The frontend carries
//     the same guard (scraped.ts isTimeOrDateName) so a stale snapshot
//     can never render or be bet on either. Regression tests in
//     test-v128.cjs (stopped-page fixture -> zero fancy rows; SA-style
//     live fixture -> all real rows verbatim; mixed + ball-running
//     time-row fixtures).
// so extraction is DEFENSIVE and text-anchored: it finds the section
// headings ("Match Odds", "Bookmaker Market", "Fancy Bet") and parses the
// text under each. A missing section never crashes the scrape — it is
// logged in `sectionsFound`/`notes` (check the console log on the PC).
//
// Run:  npm install && npm start
// Env:  TARGET_URL, INPLAY_URL / INPLAY_URLS, UPCOMING_URL / UPCOMING_URLS,
//       DISCOVERY_INTERVAL_MS, PRE_START_WINDOW_MS, PRE_START_GRACE_MS,
//       MAX_MATCH_TABS, PORT, SCRAPE_INTERVAL_MS, HEADLESS,
//       PUPPETEER_EXECUTABLE_PATH, BACKEND_URL, SCRAPER_KEY,
//       PUSH_INTERVAL_MS, HEARTBEAT_PUSH_MS
// ============================================================================

const express = require('express');
const cors = require('cors');
const puppeteer = require('puppeteer');

const TARGET_URL =
  process.env.TARGET_URL ||
  'https://www.wbhbhks5x3.xyz/#/fullMarket/4-36377721?marketId=1.266219555';
const PORT = Number(process.env.PORT || 4001);
const SCRAPE_INTERVAL_MS = Number(process.env.SCRAPE_INTERVAL_MS || 1000);
const HEALTH_CHECK_MS = Number(process.env.HEALTH_CHECK_MS || 10000);
const RELOAD_BACKOFF_MS = Number(process.env.RELOAD_BACKOFF_MS || 5000);
const MAX_CONSECUTIVE_FAILURES = 3;

// Backend that receives the pushed snapshots (Railway). The push only
// happens when the snapshot changed, at most once per PUSH_INTERVAL_MS.
const BACKEND_URL = (process.env.BACKEND_URL ||
  'https://sahara-learning-demo-production.up.railway.app').replace(/\/$/, '');
const SCRAPER_KEY = process.env.SCRAPER_KEY || 'sahara-demo-scraper-key';
const PUSH_INTERVAL_MS = Number(process.env.PUSH_INTERVAL_MS || 500);
// Re-push an UNCHANGED snapshot at least this often, so a long match whose
// odds do not move for hours is not pruned from the backend's list
// (the backend drops snapshots older than ~2h). Default 10 minutes.
const HEARTBEAT_PUSH_MS = Number(process.env.HEARTBEAT_PUSH_MS || 600000);

// In-Play list: the page whose links point at every live match's market
// page. The exact hash route is not documented anywhere we can read (the
// reference site is blocked from here), so we PROBE candidates in order
// and remember the first one that yields fullMarket links. Override with
// INPLAY_URL (single) or INPLAY_URLS (comma-separated, tried in order).
const SITE_ORIGIN = 'https://www.wbhbhks5x3.xyz';
const DEFAULT_INPLAY_URLS = [
  `${SITE_ORIGIN}/#/inplay`,
  `${SITE_ORIGIN}/#/in-play`,
  `${SITE_ORIGIN}/#/inplay/cricket`,
  `${SITE_ORIGIN}/#/sports/cricket`,
  `${SITE_ORIGIN}/#/sports`,
  `${SITE_ORIGIN}/#/`,
  `${SITE_ORIGIN}/#/f`,
  `${SITE_ORIGIN}/#/home`,
];
const INPLAY_URLS = (process.env.INPLAY_URLS || process.env.INPLAY_URL || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .concat(DEFAULT_INPLAY_URLS);
// How often the In-Play list is re-read for new/finished matches (ms).
const DISCOVERY_INTERVAL_MS = Number(process.env.DISCOVERY_INTERVAL_MS || 30000);
// Safety cap on open match tabs (the owner's PC, not a server).
const MAX_MATCH_TABS = Number(process.env.MAX_MATCH_TABS || 20);

// Upcoming list: the page whose links point at matches that have not
// started yet. Same probing pattern as the In-Play list — the exact
// hash route is not documented anywhere we can read, so candidates are
// tried in order and the first one yielding fullMarket links is kept.
// Override with UPCOMING_URL (single) or UPCOMING_URLS (comma-separated).
const DEFAULT_UPCOMING_URLS = [
  `${SITE_ORIGIN}/#/upcoming`,
  `${SITE_ORIGIN}/#/upcoming/cricket`,
  `${SITE_ORIGIN}/#/sports/cricket`,
  `${SITE_ORIGIN}/#/sports`,
  `${SITE_ORIGIN}/#/`,
  `${SITE_ORIGIN}/#/home`,
  `${SITE_ORIGIN}/#/f`,
];
const UPCOMING_URLS = (process.env.UPCOMING_URLS || process.env.UPCOMING_URL || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .concat(DEFAULT_UPCOMING_URLS);
// PRE-START WINDOW (v1.2.7, owner rule 1 Dec 06:24): open a tab and
// start scraping this long BEFORE a match's start time, so rates are
// already flowing the moment it goes live. PRE_START_GRACE_MS is how
// long past its start time a pre-start tab survives when the match is
// slow to appear on the In-Play list (list lag / delayed start).
const PRE_START_WINDOW_MS = Number(process.env.PRE_START_WINDOW_MS || 10 * 60 * 1000);
const PRE_START_GRACE_MS = Number(process.env.PRE_START_GRACE_MS || 30 * 60 * 1000);

// A real desktop Chrome user agent — the target site blocks datacenter/bot
// traffic, so we look like a normal browser. This does NOT bypass an
// IP-level block: the machine running this service must be on a network
// where the site actually loads (your own home/mobile network works).
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Short team codes seen on the reference score header -> full team names.
// Used to resolve "ADKR 112/5" to "Abu Dhabi Knight Riders". Unknown codes
// are kept as-is (the full name is usually also on the page, in the
// win-probability bar and the odds table).
const TEAM_ALIASES = {
  ADKR: 'Abu Dhabi Knight Riders',
  MIE: 'MI Emirates',
  MI: 'Mumbai Indians',
  CSK: 'Chennai Super Kings',
  RCB: 'Royal Challengers Bengaluru',
  KKR: 'Kolkata Knight Riders',
  SRH: 'Sunrisers Hyderabad',
  DC: 'Delhi Capitals',
  RR: 'Rajasthan Royals',
  PBKS: 'Punjab Kings',
  LSG: 'Lucknow Super Giants',
  GT: 'Gujarat Titans',
  NZ: 'New Zealand',
  IND: 'India',
  ENG: 'England',
  AUS: 'Australia',
  PAK: 'Pakistan',
  SA: 'South Africa',
  SL: 'Sri Lanka',
  WI: 'West Indies',
  BAN: 'Bangladesh',
  AFG: 'Afghanistan',
  ZIM: 'Zimbabwe',
  IRE: 'Ireland',
  SCO: 'Scotland',
  NED: 'Netherlands',
  NEP: 'Nepal',
  UAE: 'United Arab Emirates',
};

let browser = null;
let status = 'starting'; // starting | live | blocked | reconnecting | error
let statusDetail = '';
let consecutiveFailures = 0;
let scrapeTimer = null;
let healthTimer = null;
let discoveryTimer = null;
let reloadInFlight = false;
let scrapeLoopRunning = false;

// The In-Play list tab (re-navigated every discovery cycle).
let listPage = null;
let activeListIndex = -1; // index into INPLAY_URLS that yielded links
let listProbeIndex = 0; // next candidate to try while no working list URL
let lastDiscoveryAt = null;
let lastDiscoveredCount = 0;
let lastDiscoveryError = null;
let listFailStreak = 0;
let emptyListStreak = 0; // consecutive successful reads with zero matches

// The Upcoming list tab (v1.2.7): same probing pattern as the In-Play
// list; its links are the only way to find a pre-start match's URL
// before it appears on the In-Play list.
let upcomingPage = null;
let activeUpcomingIndex = -1; // index into UPCOMING_URLS that yielded links
let upcomingProbeIndex = 0; // next candidate to try while no working upcoming URL
let lastUpcomingCount = 0;
let lastUpcomingError = null;

// Backend fixtures (v1.2.7): GET /sports/events, fetched once per
// discovery cycle. A failed fetch reuses the last good list (start
// times barely change); if none was ever fetched, pre-start is skipped
// and the scraper runs live-only.
let lastBackendEvents = null;
let lastBackendEventsAt = null;
let lastBackendEventsError = null;

// One entry per live match tab, keyed by eventId (from the fullMarket URL).
// {
//   url, eventId, marketId, title, sport, page, status,
//   lastGood: { data, at }, consecutiveFailures,
//   lastPushedJson, lastPushAt, lastPushOk, lastPushError, lastPushAttemptAt,
//   sectionsKey, lastSummaryLogAt, isSeed
// }
const matchTabs = new Map();
let seedEventId = null; // eventId of the configured TARGET_URL match (fallback)

// The primary match (TARGET_URL seed if it has data, else first match with
// data) backs the old single-match endpoints /api/get-live-rate and
// /api/get-market.
function primaryEntry() {
  if (seedEventId) {
    const seed = matchTabs.get(seedEventId);
    if (seed && seed.lastGood) return seed;
  }
  for (const e of matchTabs.values()) {
    if (e.lastGood) return e;
  }
  return matchTabs.get(seedEventId) || matchTabs.values().next().value || null;
}

function eventIdFromUrl(url) {
  const m = /fullMarket\/([^/?#]+)/.exec(String(url || ''));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Browser lifecycle — launch once, reuse forever, rebuild on failure
// ---------------------------------------------------------------------------

async function launchBrowser() {
  const launchOptions = {
    headless: process.env.HEADLESS === 'false' ? false : 'new',
    // Persistent profile: cookies / localStorage / login survive restarts.
    // Keep this folder private — it holds the site's session.
    userDataDir: process.env.PUPPETEER_PROFILE_DIR || './.pptr-profile',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--window-size=1280,900',
    ],
  };
  // On servers with a system Chrome (Docker / Railway), point at it:
  // PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  browser = await puppeteer.launch(launchOptions);
  browser.on('disconnected', () => {
    console.error('[scraper] browser disconnected');
    status = 'reconnecting';
    statusDetail = 'browser disconnected';
    scheduleReconnect();
  });
  return browser;
}

async function newTab() {
  const tab = await browser.newPage();
  await tab.setUserAgent(CHROME_UA);
  await tab.setViewport({ width: 1280, height: 900 });
  tab.setDefaultTimeout(60000);
  tab.on('pageerror', (err) => {
    console.warn('[scraper] page JS error (ignored):', err.message);
  });
  return tab;
}

async function ensureBrowser() {
  if (!browser || !browser.isConnected()) {
    console.log('[scraper] (re)launching browser…');
    await launchBrowser();
  }
}

// Open (or re-open) one match tab and register it in matchTabs.
// Returns the entry, or null when the page could not be opened.
async function openMatchTab(url, opts = {}) {
  const eventId = eventIdFromUrl(url);
  if (!eventId) {
    console.warn('[scraper] cannot open match tab — no event id in URL:', url);
    return null;
  }
  if (matchTabs.has(eventId)) return matchTabs.get(eventId);
  if (matchTabs.size >= MAX_MATCH_TABS) {
    console.warn(`[scraper] tab cap reached (${MAX_MATCH_TABS}) — skipping ${eventId}`);
    return null;
  }
  const entry = {
    url, eventId,
    marketId: (/[?&]marketId=([^&#]+)/.exec(url) || [])[1] || null,
    title: opts.title || null,
    sport: opts.sport || 'other', // from the In-Play list section (v1.2.2); 'other' = no grouping seen
    // v1.2.7: why this tab was opened ('live' | 'pre-start' | 'seed')
    // and the backend start time (ms) when known — the discovery cycle
    // keeps a pre-start tab open while its start time is still eligible.
    openReason: opts.openReason || (opts.isSeed ? 'seed' : 'live'),
    startMs: typeof opts.startMs === 'number' ? opts.startMs : null,
    page: null, status: 'opening',
    lastGood: null, consecutiveFailures: 0,
    lastPushedJson: null, lastPushAt: null, lastPushOk: null,
    lastPushError: null, lastPushAttemptAt: 0,
    sectionsKey: null, lastSummaryLogAt: 0,
    lastFailDiag: null, lastFailDiagKey: null, lastFailDiagLogAt: 0, // v1.2.6 failure diagnostics
    isSeed: !!opts.isSeed,
  };
  try {
    const tab = await newTab();
    entry.page = tab;
    tab.on('error', (err) => {
      console.error(`[scraper] match tab crashed (${eventId}):`, err.message);
      closeMatchTab(eventId, 'tab crashed');
    });
    await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Wait until the odds table is actually rendered (SPA), not just the shell.
    // 60s: on a slow SPA route change the table can take a while, and a
    // tab opened too early just keeps failing its first scans. Tolerant
    // heading test (v1.2.2): "MATCH ODDS:", "MatchOdds" and friends count.
    try {
      await tab.waitForFunction(
        () => document.body && /match\s*odds/i.test(document.body.innerText || ''),
        { timeout: 60000 }
      );
    } catch (e) {
      console.warn(`[scraper] "Match Odds" text not seen after load (${eventId}) — continuing anyway`);
    }
    entry.status = 'open';
    matchTabs.set(eventId, entry);
    console.log(`[scraper] match tab open: ${eventId}${entry.title ? ' — ' + entry.title : ''}`);
    return entry;
  } catch (err) {
    console.warn(`[scraper] could not open match tab ${eventId}:`, err.message);
    if (entry.page && !entry.page.isClosed()) {
      await entry.page.close().catch(() => {});
    }
    return null;
  }
}

async function closeMatchTab(eventId, reason) {
  const entry = matchTabs.get(eventId);
  if (!entry) return;
  matchTabs.delete(eventId);
  if (entry.page && !entry.page.isClosed()) {
    await entry.page.close().catch(() => {});
  }
  console.log(`[scraper] match tab closed: ${eventId} (${reason || 'no reason'})`);
}

async function ensureListPage() {
  if (!listPage || listPage.isClosed()) {
    listPage = await newTab();
  }
  return listPage;
}

async function ensureUpcomingPage() {
  if (!upcomingPage || upcomingPage.isClosed()) {
    upcomingPage = await newTab();
  }
  return upcomingPage;
}

function scheduleReconnect() {
  if (reloadInFlight) return;
  reloadInFlight = true;
  setTimeout(async () => {
    try {
      await ensureBrowser();
      // The browser was rebuilt — all tabs are gone. Reopen the list tab
      // and the seed match tab; discovery will re-open the rest.
      listPage = null;
      upcomingPage = null;
      matchTabs.clear();
      await ensureListPage();
      const seed = await openMatchTab(TARGET_URL, { isSeed: true });
      if (seed) seedEventId = seed.eventId;
      const probe = seed ? await scrapeMatchPage(seed) : null;
      if (probe) {
        status = 'live';
        statusDetail = '';
        consecutiveFailures = 0;
        console.log('[scraper] reconnected, seed match is live again');
      }
    } catch (err) {
      console.error('[scraper] reconnect failed:', err.message);
      status = 'error';
      statusDetail = err.message;
      // Try again on the next cycle (backoff grows via the timers below).
    } finally {
      reloadInFlight = false;
    }
  }, RELOAD_BACKOFF_MS);
}

// ---------------------------------------------------------------------------
// Full-market extraction — runs inside the already-open page (~10-50ms).
// Text-anchored and defensive: every section is optional, every parse is
// guarded, and the result reports per-section what was found or missing.
// ---------------------------------------------------------------------------

// NOTE: this function runs in the BROWSER page context (page.evaluate), so
// it must be fully self-contained — no Node variables, only its argument.
function extractFullMarket(ALIASES) {
  const out = {
    blocked: false,
    pageTitle: (document.title || '').trim() || null,
    league: null,
    venue: null,
    codeScores: {}, // e.g. { ADKR: {runs, wickets, overs, oversTotal} }
    battingTeam: null,
    statusText: null,
    winProbability: [], // [{team, pct}]
    ballByBall: [], // [{over, balls: ['4','1','0','6','1','1']}]
    matchOdds: { matched: null, matchedValue: null, selections: [] },
    bookmaker: { title: null, selections: [] },
    fancy: [], // [{name, no:{price,amount}, yes:{price,amount}, result}]
    sectionsFound: {
      score: false, winProbability: false, ballByBall: false,
      matchOdds: false, bookmaker: false, fancy: false,
    },
    notes: [],
    marketClosed: false, // rain / dimmed overlay — set near the end (v1.2.6)
  };

  const isNumTok = (t) => /^-?[\d,]+(\.\d+)?[KM]?$/i.test(t);
  const numVal = (t) => {
    const m = /^([\d,]+(?:\.\d+)?)([KM])?$/i.exec(t);
    if (!m) return null;
    let v = parseFloat(m[1].replace(/,/g, ''));
    if (/^[Kk]$/.test(m[2] || '')) v *= 1000;
    if (/^[Mm]$/.test(m[2] || '')) v *= 1000000;
    return v;
  };
  const bodyText = document.body ? document.body.innerText || '' : '';
  // Diagnostic snapshot of the raw page text (v1.2.6): what the page
  // actually contains when a scrape fails. Kept on `out` (never pushed
  // to the backend — buildSnapshot does not copy it) and logged by the
  // Node side on failure, so the real-DOM evidence survives without a
  // screenshot from the owner's PC.
  out.textLen = bodyText.length;
  out.textHead = bodyText.replace(/\s+/g, ' ').trim().slice(0, 500);
  if (/Request blocked|403 ERROR|Access Denied/i.test(bodyText)) {
    out.blocked = true;
    return out;
  }
  // Line normalisation (v1.2.6): innerText can carry a whole table row
  // on ONE line (tab- or space-separated cells). The parsers below all
  // assume one token per line, so split such lines into tokens first:
  // tabs always; space-joined only when EVERY token on the line is
  // numeric — team/market names ("New Zealand", "20 Over ADKR") are
  // never split. lineSrc[i] = the raw-line index lines[i] came from,
  // so positional parsing can still group tokens back into rows.
  const rawLines = bodyText.split('\n').map((l) => l.trim()).filter(Boolean);
  const lines = [];
  const lineSrc = [];
  rawLines.forEach((raw, ri) => {
    const cells = raw.split('\t').map((c) => c.trim()).filter(Boolean);
    for (const cell of cells) {
      const parts = cell.split(/\s+/);
      if (parts.length > 1 && parts.every((p) => isNumTok(p) || p === '—' || p === '-')) {
        for (const p of parts) { lines.push(p); lineSrc.push(ri); }
      } else {
        lines.push(cell); lineSrc.push(ri);
      }
    }
  });
  // Tolerant section-heading match (v1.2.2): compare on text with case,
  // spacing and punctuation stripped, so "MATCH ODDS:", "MatchOdds",
  // "FancyBet" and "Bookmaker Market | Zero Commission" all match the
  // same heading. Substring match on the normalised line keeps a heading
  // with a suffix ("Match Odds | Live") working too.
  const normLine = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const findHeadingIdx = (needle, from) => {
    const n = normLine(needle);
    for (let i = from || 0; i < lines.length; i += 1) {
      if (normLine(lines[i]).includes(n)) return i;
    }
    return -1;
  };
  // Words that are UI labels, never a team or market name.
  // "Ball Running" (+ the split "Ball" / "Running" lines) is the
  // in-play suspend state — a label here, a real cell value inside
  // parseOddsRows / the fancy parser, which check for it first.
  const STOP = /^(back|lay|matched|suspend|suspended|ball running|ball|running|no|yes|all|fancy|ball by ball|khadda|lottery|odd-?even|score|in play|in-play|cricket|premium cricket|rules)$/i;
  const TAB_WORD = /^(all|fancy|ball by ball|khadda|lottery|odd-?even|no|yes|premium cricket)$/i;
  // A "Matched" total line ("PTE73,472,548.46", "PTE 73,472,548.46") is
  // never a team or market name — v1.2.5: live snapshots had fancy rows
  // named after it. Skipped as a name candidate AND while collecting a
  // row's price tokens (it can sit between a name and its prices).
  const isMatchedTotalLine = (t) => /^PTE\s*[\d,.]+$/i.test(t);
  const isTimeOrDateName = (t) => {
    const n = String(t || '').trim().toLowerCase();
    if (!n) return false;
    if (/^\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?m\.?)?$/.test(n)) return true;
    if (/^(today|tomorrow|yesterday)\b/.test(n)) return true;
    if (/^\d{1,2}:\d{2}\b/.test(n)) return true;
    if (/^\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/.test(n)) return true;
    if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2}\b/.test(n)) return true;
    if (/^\d{1,2}\/\d{1,2}(\/\d{2,4})?$/.test(n)) return true;
    if (/^\d{4}-\d{2}-\d{2}$/.test(n)) return true;
    return false;
  };
  // A fancy "name" that is only a time or a date ("13:30", "Tomorrow
  // 13:45", "01 Dec", "Dec 1", "01/12/2026") is a lottery / fixtures
  // label, never a market name (v1.2.8, owner 1 Dec 07:18 — fake fancy
  // must never happen again: the stopped NZ vs India page carried five
  // rows named only with times, IDENTICAL on four other stopped pages,
  // while the reference site has no such fancy at all; wrong fancy =
  // wrong bets = big loss). Real market names carry market words
  // ("20 Over ADKR", "1st Wkt SA Adv") and never start with a time or
  // a day word. Applied in the fancy parser's name-candidate skip, so
  // such a line can never become a row — in either the normal or the
  // ball-running branch. A page whose only "fancy" rows are times then
  // yields an EMPTY fancy array, and scrapeMatchPage treats the page
  // as empty (no push), so the stale fake snapshot ages out instead of
  // being re-served as fresh.

  const moIdx = findHeadingIdx('matchodds', 0);
  const bmIdx = moIdx >= 0 ? findHeadingIdx('bookmaker', moIdx + 1) : findHeadingIdx('bookmaker', 0);
  const fyIdx = findHeadingIdx('fancybet', bmIdx >= 0 ? bmIdx + 1 : moIdx >= 0 ? moIdx + 1 : 0);
  const headerEnd = [moIdx, bmIdx, fyIdx].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  const headEnd = headerEnd === undefined ? lines.length : headerEnd;

  // ---- score header: team codes + scores + overs -------------------------
  // Layout seen on the reference page:
  //   MIE / 0/0 / 0.0 /20 Ovs
  //   ADKR / 112/5 / 16.0 /20 Ovs
  for (let i = 0; i + 2 < headEnd; i += 1) {
    const code = lines[i];
    if (!/^[A-Z]{2,4}$/.test(code)) continue;
    const sm = /^(\d+)\/(\d+)$/.exec(lines[i + 1]);
    const om = /^(\d+\.\d+)\s*\/\s*(\d+)\s*Ovs/i.exec(lines[i + 2]);
    if (sm && om) {
      out.codeScores[code] = {
        runs: Number(sm[1]), wickets: Number(sm[2]),
        overs: om[1], oversTotal: Number(om[2]),
      };
    }
  }
  if (Object.keys(out.codeScores).length > 0) out.sectionsFound.score = true;

  // Status sentence: "Abu Dhabi Knight Riders are 112 for 5, from 16.0 overs"
  for (let i = 0; i < headEnd; i += 1) {
    const m = /^(.+?)\s+are\s+(\d+)\s+for\s+(\d+),?\s+from\s+([\d.]+)\s+overs/i.exec(lines[i]);
    if (m) {
      out.statusText = lines[i];
      out.battingTeam = m[1].trim();
      out.sectionsFound.score = true;
      break;
    }
  }

  // Win-probability bar: team name line, then a "73%" line.
  for (let i = 1; i < headEnd; i += 1) {
    const m = /^(\d{1,3})%$/.exec(lines[i]);
    if (!m) continue;
    const name = lines[i - 1];
    if (name && !STOP.test(name) && /^[A-Za-z]/.test(name)) {
      out.winProbability.push({ team: name, pct: Number(m[1]) });
    }
  }
  if (out.winProbability.length > 0) out.sectionsFound.winProbability = true;

  // Ball-by-ball: "16th" header, then ball tokens (4 1 0 6 1 1), on the
  // same line or the following lines; previous over ("15th") the same.
  for (let i = 0; i < headEnd; i += 1) {
    const m = /^(\d+)(st|nd|rd|th)\b(.*)$/.exec(lines[i]);
    if (!m) continue;
    const balls = [];
    const rest = (m[3] || '').trim().split(/\s+/).filter(Boolean);
    for (const t of rest) {
      if (/^[0-6Ww]$/.test(t) || /^(wd|nb)$/i.test(t)) balls.push(t.toUpperCase());
    }
    let j = i + 1;
    while (j < headEnd && balls.length < 6) {
      const t = lines[j];
      if (/^[0-6Ww]$/.test(t) || /^(wd|nb|\d+wd|\d+nb)$/i.test(t)) {
        balls.push(t.toUpperCase());
        j += 1;
      } else break;
    }
    if (balls.length > 0) out.ballByBall.push({ over: Number(m[1]), balls });
  }
  if (out.ballByBall.length > 0) out.sectionsFound.ballByBall = true;

  // Best-effort league / venue from the header area (optional).
  for (let i = 0; i < headEnd; i += 1) {
    if (!out.league && /(league|t20|odi|test series|one day|cup|trophy|ipl|psl|bbl|sa20|ilt20|hundred)/i.test(lines[i])
      && !STOP.test(lines[i]) && lines[i].length > 4) {
      out.league = lines[i];
    }
    if (!out.venue && /(stadium|ground|oval|park|arena)/i.test(lines[i])) {
      out.venue = lines[i];
    }
  }

  // ---- shared odds-row parser --------------------------------------------
  // Rows are: team-name line, then price/amount tokens. `withAmounts`
  // means tokens come as [backPrice, backAmount, layPrice, layAmount];
  // otherwise [backPrice, layPrice] and amounts stay null. "Suspend"
  // tokens mean that side is suspended. "Ball Running" (one line, or
  // "Ball" / "Running" on two lines) means a ball is in play: the row
  // is emitted with ballRunning: true and null prices, exactly like a
  // suspended row. A row showing a single state token forms a row too.
  function parseOddsRows(sec, knownNames, withAmounts) {
    const rows = [];
    const tryName = (name) => {
      // "Min/Max" is a per-row stake-limit label, never a selection
      // (v1.2.6) — without this the fallback scan could mint a bogus
      // "Min/Max" row from the limit values that follow it.
      if (/^Min\/Max/i.test(name)) return false;
      const idx = sec.findIndex((l) => l === name);
      if (idx < 0) return false;
      const toks = [];
      let lastJ = idx;
      // Trailing state after prices (v1.2.6): the collection bound was
      // raised for ladder rows, so a state line landing AFTER a row's
      // prices is now seen by the loop instead of the peek below. A
      // state token after numeric tokens belongs to THIS row (the next
      // row starts with its name line) — record it and stop.
      let trailingState = null;
      for (let j = idx + 1; j < sec.length && toks.length < (withAmounts ? 12 : 6); j += 1) {
        const t = sec[j];
        // "Suspend" is BOTH a UI label and a real cell value — check it
        // BEFORE the STOP skip, or suspended rows are never parsed.
        if (/^Suspend$/i.test(t)) {
          if (toks.some((x) => isNumTok(x))) { trailingState = 'Suspend'; break; }
          toks.push(t); lastJ = j; continue;
        }
        // "Ball Running" the same: one line, or split "Ball" / "Running".
        if (/^Ball Running$/i.test(t)) {
          if (toks.some((x) => isNumTok(x))) { trailingState = 'Ball Running'; break; }
          toks.push('Ball Running'); lastJ = j; continue;
        }
        if (/^Ball$/i.test(t) && /^Running$/i.test(sec[j + 1] || '')) {
          if (toks.some((x) => isNumTok(x))) { trailingState = 'Ball Running'; break; }
          toks.push('Ball Running'); lastJ = j + 1; j += 1; continue;
        }
        if (isMatchedTotalLine(t)) continue;
        if (STOP.test(t)) continue;
        if (isNumTok(t)) { toks.push(t); lastJ = j; continue; }
        break;
      }
      // Trailing overlay (v1.2.5, v1.2.6): in innerText the overlay can
      // land AFTER a row's prices (name -> prices -> overlay). A state
      // line immediately after the last price token belongs to this row.
      // It flags the row unbettable but does NOT discard the prices:
      // display and bettability are separate (owner 1 Dec 06:02) — the
      // number is shown, the bet is blocked.
      let peekState = null;
      if (toks.length >= 2) {
        const ov1 = sec[lastJ + 1];
        const ov2 = sec[lastJ + 2];
        if (/^Ball Running$/i.test(ov1 || '')
          || (/^Ball$/i.test(ov1 || '') && /^Running$/i.test(ov2 || ''))) {
          peekState = 'Ball Running';
        } else if (/^Suspend$/i.test(ov1 || '')) {
          peekState = 'Suspend';
        }
      }
      // A lone state token ("Suspend" / "Ball Running", no prices) is a
      // real row; a lone price token is not — keep requiring >= 2 there.
      const leadingState = toks.length > 0
        && (/^Suspend$/i.test(toks[0]) || /^Ball Running$/i.test(toks[0])) ? toks[0] : null;
      const singleState = toks.length === 1 && !!leadingState;
      if (toks.length < 2 && !singleState) return false;
      const suspended = /^Suspend$/i.test(leadingState || '') || trailingState === 'Suspend' || peekState === 'Suspend';
      const ballRunning = /^Ball Running$/i.test(leadingState || '') || trailingState === 'Ball Running' || peekState === 'Ball Running';
      // Price tokens: the numeric tokens in toks (skip a leading state
      // token). A state flag never discards prices (owner 1 Dec 06:02).
      const priceToks = leadingState ? toks.slice(1) : toks;
      let back = null;
      let lay = null;
      if (priceToks.length === 0) {
        back = null; lay = null;
      } else if (withAmounts && priceToks.length > 4 && priceToks.length % 2 === 0) {
        // Ladder (v1.2.6): >4 tokens means a 6-level ladder, not a single
        // back/lay pair. Tokens are (price, amount) pairs; the ONLY live
        // rate is the bright CENTRE pair (owner: the faded side levels
        // are fake and must never be read). Centre = the last back pair
        // / first lay pair: with n pairs, back is pair (n-4), lay is
        // pair (n-3). Full row: 6 pairs -> back pair 2, lay pair 3.
        // Partial row: 4 pairs -> back pair 0, lay pair 1.
        const pairs = [];
        for (let k = 0; k + 1 < priceToks.length; k += 2) {
          pairs.push({ price: numVal(priceToks[k]), amount: priceToks[k + 1] });
        }
        const backIdx = Math.max(0, pairs.length - 4);
        back = pairs[backIdx] || null;
        lay = pairs[backIdx + 1] || null;
      } else if (!withAmounts && priceToks.length > 2) {
        // Bookmaker ladder (v1.2.6): bare price levels, no amounts.
        // Same centre-pair rule: back is level (n-4), lay is (n-3).
        const backIdx = Math.max(0, priceToks.length - 4);
        back = { price: numVal(priceToks[backIdx]), amount: null };
        lay = { price: numVal(priceToks[backIdx + 1]), amount: null };
      } else if (withAmounts && priceToks.length >= 4) {
        back = { price: numVal(priceToks[0]), amount: priceToks[1] };
        lay = { price: numVal(priceToks[2]), amount: priceToks[3] };
      } else if (withAmounts && priceToks.length === 3) {
        back = { price: numVal(priceToks[0]), amount: priceToks[1] };
        lay = { price: numVal(priceToks[2]), amount: null };
      } else {
        back = { price: numVal(priceToks[0]), amount: null };
        lay = { price: numVal(priceToks[1]), amount: null };
      }
      rows.push({ team: name, back, lay, suspended, ballRunning, _idx: idx });
      return true;
    };
    for (const n of knownNames) tryName(n);
    // "The Draw" is a real selection in Tests (Match Odds + Bookmaker)
    // but it never appears in the win-probability teams, so it was only
    // found when the fallback scan ran (knownTeams empty). Try it as a
    // known name too (v1.2.5) — a missing Draw line simply matches nothing.
    if (!knownNames.includes('The Draw')) tryName('The Draw');
    if (rows.length > 0) {
      // Rows must follow TABLE order, not known-name order (the win-%
      // bar lists teams in a different order than the odds table).
      rows.sort((a, b) => a._idx - b._idx);
      for (const r of rows) delete r._idx;
      return rows;
    }
    // Fallback: any name-like line followed by >= 2 numeric tokens.
    // Starts at 1: sec[0] is the section heading ("Match Odds" /
    // "Bookmaker Market ..."), never a selection — on a blank-name
    // page the heading was minted as a bogus row (v1.2.6). Matched
    // totals ("PTE...") are skipped the same way.
    for (let i = 1; i < sec.length; i += 1) {
      const line = sec[i];
      if (isNumTok(line) || STOP.test(line) || isMatchedTotalLine(line) || line.length < 3 || line.length > 45) continue;
      if (!/^[A-Za-z]/.test(line)) continue;
      if (rows.some((r) => r.team === line)) continue;
      if (tryName(line)) i += 4;
    }
    // Fallback scans in section order already; just strip the sort key.
    for (const r of rows) delete r._idx;
    return rows;
  }

  // Positional odds rows (v1.2.6) — for pages whose selection-name
  // column renders empty: the named parser finds nothing, but the
  // price rows are still there. Group the section's flattened lines
  // back into their original raw lines (via lineSrc); a raw line whose
  // tokens are all prices (or a Suspend / Ball Running state) is one
  // row, in table order. Rows carry team: null — buildSnapshot names
  // them by position ([home, away, 'The Draw'] from the list title).
  // A positional row is never preferred over a named one: callers only
  // use this when the named parse found zero rows.
  function parsePositionalOddsRows(sec, src, withAmounts) {
    const rows = [];
    // Group consecutive flattened lines by their raw-line index.
    const groups = [];
    for (let i = 0; i < sec.length; i += 1) {
      const s = src[i];
      if (groups.length && groups[groups.length - 1].src === s) {
        groups[groups.length - 1].toks.push(sec[i]);
      } else {
        groups.push({ src: s, toks: [sec[i]] });
      }
    }
    for (const g of groups) {
      const toks = g.toks;
      if (rows.length >= 3) break; // at most home / away / Draw
      const joined = toks.join(' ');
      if (/ball running/i.test(joined)) {
        rows.push({ team: null, positional: true, back: null, lay: null, suspended: false, ballRunning: true });
        continue;
      }
      if (/^suspend$/i.test(joined.trim())) {
        rows.push({ team: null, positional: true, back: null, lay: null, suspended: true, ballRunning: false });
        continue;
      }
      // A price row: every token numeric (or '—'); the header lines
      // (Back/Lay/Min/Max/Matched...) are never all-numeric.
      if (toks.length < 2 || !toks.every((t) => isNumTok(t) || t === '—' || t === '-')) continue;
      // Centre pair (v1.2.6): the ladder's live rate is the bright
      // centre Back/Lay pair, never the faded side levels.
      let back = null;
      let lay = null;
      if (withAmounts) {
        if (toks.length < 4 || toks.length % 2 !== 0) continue;
        const pairs = [];
        for (let k = 0; k + 1 < toks.length; k += 2) pairs.push({ price: numVal(toks[k]), amount: toks[k + 1] });
        const bi = Math.max(0, pairs.length - 4);
        back = pairs[bi] || null; lay = pairs[bi + 1] || null;
      } else {
        const bi = Math.max(0, toks.length - 4);
        back = { price: numVal(toks[bi]), amount: null };
        lay = { price: numVal(toks[bi + 1]), amount: null };
      }
      if (!back || back.price === null || !lay || lay.price === null) continue;
      rows.push({ team: null, positional: true, back, lay, suspended: false, ballRunning: false });
    }
    return rows;
  }

  const knownTeams = [];
  for (const w of out.winProbability) knownTeams.push(w.team);
  if (out.battingTeam && !knownTeams.includes(out.battingTeam)) knownTeams.push(out.battingTeam);
  for (const code of Object.keys(out.codeScores)) {
    const full = ALIASES[code];
    if (full && !knownTeams.includes(full)) knownTeams.push(full);
  }

  // ---- Match Odds ----------------------------------------------------------
  if (moIdx >= 0) {
    const end = bmIdx > moIdx ? bmIdx : fyIdx > moIdx ? fyIdx : lines.length;
    const sec = lines.slice(moIdx, end);
    const joined = sec.join(' ');
    const mm = /PTE\s*([\d,.]+)/i.exec(joined) || /Matched[:\s]*([\d,.]+)/i.exec(joined);
    if (mm) {
      out.matchOdds.matched = 'PTE' + mm[1];
      out.matchOdds.matchedValue = numVal(mm[1]);
    }
    out.matchOdds.selections = parseOddsRows(sec, knownTeams, true);
    if (out.matchOdds.selections.length === 0) {
      // Blank-name page (v1.2.6): no name line exists, so the named
      // parse found nothing — fall back to positional rows.
      out.matchOdds.selections = parsePositionalOddsRows(sec, lineSrc.slice(moIdx, end), true);
    }
    if (out.matchOdds.selections.length > 0) {
      out.sectionsFound.matchOdds = true;
    } else {
      out.notes.push('Match Odds heading found but no selection rows parsed');
    }
  } else {
    out.notes.push('Match Odds heading not found on page');
  }

  // ---- Bookmaker Market ----------------------------------------------------
  if (bmIdx >= 0) {
    const end = fyIdx > bmIdx ? fyIdx : lines.length;
    const sec = lines.slice(bmIdx, end);
    out.bookmaker.title = lines[bmIdx];
    out.bookmaker.selections = parseOddsRows(sec, knownTeams, false);
    if (out.bookmaker.selections.length === 0) {
      // Blank-name page (v1.2.6): positional fallback, same as Match Odds.
      out.bookmaker.selections = parsePositionalOddsRows(sec, lineSrc.slice(bmIdx, end), false);
    }
    if (out.bookmaker.selections.length > 0) {
      out.sectionsFound.bookmaker = true;
    } else {
      out.notes.push('Bookmaker heading found but no selection rows parsed');
    }
  } else {
    out.notes.push('Bookmaker heading not found on page');
  }

  // ---- Fancy Bet -----------------------------------------------------------
  // Rows are: name line, then [No price, No amount, Yes price, Yes amount].
  // Settled rows may show "—" instead of prices and/or a "Result: ..." line.
  // A ball-running row shows "Ball Running" (one line, or "Ball" /
  // "Running" on two lines) before or after its prices — the prices are
  // KEPT and ballRunning: true flags it unbettable (display vs
  // bettability are separate, owner 1 Dec 06:02). Each row also carries
  // its Min/Max stake-limit detail verbatim ("Min/Max 1.00 / 1563.00",
  // owner 1 Dec 06:04) or null when the page shows none.
  // (Suspended fancy rows are still dropped, as before.)
  if (fyIdx >= 0) {
    const sec = lines.slice(fyIdx);
    // v1.2.8: time/date lines dropped as fancy names (never markets).
    let droppedTimeRows = 0;
    // After a row's prices: collect the row's Min/Max detail and a
    // trailing Ball Running overlay, in either order (v1.2.6). Min/Max
    // is captured EXACTLY as shown ("Min/Max 1.00 / 1563.00") per the
    // owner's verbatim rule — never invented, null when absent.
    // Returns { ballRunning, minMax, end } where end is the index of
    // the last line consumed.
    const fancyTail = (start) => {
      let ballRunning = false;
      let minMax = null;
      let k = start;
      for (let s = 0; s < 4 && k < sec.length; s += 1) {
        const t = sec[k];
        if (/^Ball Running$/i.test(t || '')) { ballRunning = true; k += 1; continue; }
        if (/^Ball$/i.test(t || '') && /^Running$/i.test(sec[k + 1] || '')) { ballRunning = true; k += 2; continue; }
        if (/^Min\/Max/i.test(t || '') && /^[\d,.]+\s*\/\s*[\d,.]+$/.test(sec[k + 1] || '')) {
          minMax = `Min/Max ${sec[k + 1]}`; k += 2; continue;
        }
        if (/^[\d,.]+\s*\/\s*[\d,.]+$/.test(t || '')) { minMax = t; k += 1; continue; }
        break;
      }
      return { ballRunning, minMax, end: k - 1 };
    };
    for (let i = 1; i < sec.length; i += 1) {
      const line = sec[i];
      if (TAB_WORD.test(line)) continue;
      // Min/Max is a per-row stake-limit label ("Min/Max" + a value
      // line like "1.00 / 1563.00") — never a row name (v1.2.6: the
      // value line used to become a bogus row named "1.00 / 1563.00"
      // carrying the NEXT row's prices).
      if (/^Min\/Max/i.test(line) || /^[\d,.]+\s*\/\s*[\d,.]+$/.test(line)) continue;
      if (/^Result:/i.test(line)) {
        if (out.fancy.length > 0) {
          out.fancy[out.fancy.length - 1].result = line.replace(/^Result:\s*/i, '').trim();
        }
        continue;
      }
      if (isNumTok(line) || STOP.test(line) || isMatchedTotalLine(line) || line.length < 3) continue;
      // v1.2.8: a time/date line is NEVER a fancy row name (see
      // isTimeOrDateName above) — skip it entirely, in both the normal
      // and the ball-running branches below. The 4 price tokens after
      // it are skipped as plain numerics by the next iterations.
      if (isTimeOrDateName(line)) { droppedTimeRows += 1; continue; }
      // Ball-running row? Check the lines right after the name.
      const next1 = sec[i + 1];
      const next2 = sec[i + 2];
      const brSingle = /^Ball Running$/i.test(next1 || '');
      const brSplit = /^Ball$/i.test(next1 || '') && /^Running$/i.test(next2 || '');
      if (brSingle || brSplit) {
        // Overlay BEFORE the prices (v1.2.6): the prices still exist
        // after the overlay — show them (owner 1 Dec 06:02), the bet
        // stays blocked (ballRunning: true). Same 4-token lookahead
        // as a normal row; none found -> price-less, as before.
        const ovEnd = brSingle ? i + 1 : i + 2;
        const toks = [];
        let lastJ = ovEnd;
        for (let j = ovEnd + 1; j < sec.length && toks.length < 4; j += 1) {
          const t = sec[j];
          if (isNumTok(t) || t === '—' || t === '-') { toks.push(t); lastJ = j; continue; }
          if (isMatchedTotalLine(t)) continue;
          if (TAB_WORD.test(t) || /^Result:/i.test(t)) continue;
          if (/^Min\/Max/i.test(t) || /^[\d,.]+\s*\/\s*[\d,.]+$/.test(t)) continue;
          break;
        }
        const dash = (t) => (t === '—' || t === '-' ? null : t);
        const tail = fancyTail(lastJ + 1);
        out.fancy.push({
          name: line,
          no: toks.length === 4 ? { price: numVal(toks[0]), amount: dash(toks[1]) } : { price: null, amount: null },
          yes: toks.length === 4 ? { price: numVal(toks[2]), amount: dash(toks[3]) } : { price: null, amount: null },
          result: null,
          ballRunning: true,
          minMax: tail.minMax,
        });
        i = tail.end;
        continue;
      }
      // Look ahead for exactly 4 number-ish tokens (allowing "—").
      const toks = [];
      let lastJ = i;
      for (let j = i + 1; j < sec.length && toks.length < 4; j += 1) {
        const t = sec[j];
        if (isNumTok(t) || t === '—' || t === '-') { toks.push(t); lastJ = j; continue; }
        if (isMatchedTotalLine(t)) continue;
        if (TAB_WORD.test(t) || /^Result:/i.test(t)) continue;
        if (/^Min\/Max/i.test(t) || /^[\d,.]+\s*\/\s*[\d,.]+$/.test(t)) continue;
        break;
      }
      if (toks.length === 4) {
        const dash = (t) => (t === '—' || t === '-' ? null : t);
        // Trailing "Ball Running" overlay (v1.2.5) + Min/Max detail
        // (v1.2.6): collected together, in either order, by fancyTail.
        // The overlay flags the row ball-running but does NOT discard
        // the prices: display and bettability are separate (owner
        // 1 Dec 06:02) — the number is shown, the bet is blocked.
        const tail = fancyTail(lastJ + 1);
        const ballRunning = tail.ballRunning;
        lastJ = tail.end;
        out.fancy.push({
          name: line,
          no: { price: numVal(toks[0]), amount: dash(toks[1]) },
          yes: { price: numVal(toks[2]), amount: dash(toks[3]) },
          result: null,
          ballRunning,
          minMax: tail.minMax,
        });
        i = lastJ;
      }
    }
    if (droppedTimeRows > 0) {
      out.notes.push(`dropped ${droppedTimeRows} time/date-named fancy row(s) — lottery/fixture times are never markets (v1.2.8)`);
    }
    if (out.fancy.length === 0) {
      // VERBATIM RULE (owner 1 Dec 06:04): a fancy row whose real name
      // cannot be read is DROPPED — never emitted with a placeholder
      // name ("Fancy 1"...) and never guessed. So there is deliberately
      // NO positional fallback for fancy rows (unlike Match Odds, whose
      // rows can be named by table order). All that remains is a
      // diagnostic note: if price tokens are present but no name was
      // readable, say so — the FAIL-DIAG text then shows what the page
      // actually contains, which is what the parser fix needs.
      let unnamedRuns = 0;
      let runLen = 0;
      for (let k = 1; k < sec.length; k += 1) {
        const t = sec[k];
        if (isNumTok(t) || t === '—' || t === '-') { runLen += 1; continue; }
        if (isMatchedTotalLine(t) || TAB_WORD.test(t) || /^Result:/i.test(t)) continue;
        // A Min/Max line ends a row's prices (it belongs to the row
        // just seen), so it is a run boundary, not a continuation.
        if (/^Min\/Max/i.test(t) || /^[\d,.]+\s*\/\s*[\d,.]+$/.test(t)) {
          if (runLen >= 4) unnamedRuns += 1;
          runLen = 0; continue;
        }
        if (runLen >= 4) unnamedRuns += 1;
        runLen = 0;
      }
      if (runLen >= 4) unnamedRuns += 1;
      if (unnamedRuns > 0) {
        out.notes.push(`fancy prices present but no row names readable — ${unnamedRuns} unnamed price-run(s) dropped, never guessed (verbatim rule)`);
      }
    }
    if (out.fancy.length > 0) {
      out.sectionsFound.fancy = true;
    } else {
      out.notes.push('Fancy Bet heading found but no rows parsed');
    }
  } else {
    out.notes.push('Fancy Bet heading not found on page');
  }

  // Rain / dimmed market = CLOSED (v1.2.6, owner rule): when rain stops
  // play the site dims the market (light-black overlay) and no bet may
  // be placed. A dimmed centre pair must never be read as a live rate.
  // Signals: (a) rain / bad-light words in the header/status text;
  // (b) a dark translucent overlay covering the market area, or a
  // dimming filter/opacity on the market element.
  // NOTE: detectDimmedOverlay is defined INSIDE this function — the
  // whole extractor is serialised into the page by page.evaluate, so
  // it must be fully self-contained (no free variables).
  function detectDimmedOverlay() {
    try {
      if (typeof document.querySelectorAll !== 'function'
        || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
      const els = document.querySelectorAll('body *');
      let marketEl = null;
      let marketArea = 0;
      for (const el of els) {
        if (el.children.length !== 0) continue;
        if (!/match\s*odds/i.test(el.textContent || '')) continue;
        const r = el.getBoundingClientRect();
        const area = (r.width || 0) * (r.height || 0);
        if (area > marketArea) { marketArea = area; marketEl = el; }
      }
      if (!marketEl) return false;
      const mRect = marketEl.getBoundingClientRect();
      // (a) dimming filter / opacity on the market element's ancestors.
      let node = marketEl;
      for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
        const cs = window.getComputedStyle(node);
        const fb = /brightness\(\s*([\d.]+)\s*\)/.exec(cs.filter || '');
        if (fb && parseFloat(fb[1]) < 0.85) return true;
        const op = parseFloat(cs.opacity || '1');
        if (!Number.isNaN(op) && op < 0.9) return true;
      }
      // (b) dark translucent overlay overlapping the market area.
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if ((r.width || 0) < 50 || (r.height || 0) < 50) continue;
        const cs = window.getComputedStyle(el);
        const pos = cs.position || '';
        if (pos !== 'fixed' && pos !== 'absolute') continue;
        const bg = cs.backgroundColor || '';
        const m = /rgba?\(\s*0\s*,\s*0\s*,\s*0\s*(?:,\s*([\d.]+)\s*)?\)/.exec(bg);
        if (!m) continue;
        const alpha = m[1] === undefined ? 1 : parseFloat(m[1]);
        const op = parseFloat(cs.opacity || '1');
        const isTranslucentBlack = alpha >= 0.15 && alpha < 0.99;
        const isOpaqueBlackDimmed = alpha >= 0.99 && op < 0.95;
        if (!isTranslucentBlack && !isOpaqueBlackDimmed) continue;
        const overlaps = r.left < mRect.right && r.right > mRect.left
          && r.top < mRect.bottom && r.bottom > mRect.top;
        const big = vw > 0 && vh > 0 && (r.width * r.height) > vw * vh * 0.25;
        if (overlaps || big) return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }
  out.marketClosed = false;
  const headerText = lines.slice(0, Math.min(headEnd, 80)).join(' ');
  if (/rain|bad light/i.test(headerText) || (out.statusText && /rain|bad light/i.test(out.statusText))) {
    out.marketClosed = true;
    out.notes.push('market closed: rain / bad light in page text');
  } else if (detectDimmedOverlay()) {
    out.marketClosed = true;
    out.notes.push('market closed: dimmed overlay detected on market area');
  }

  return out;
}

// NOTE: this function runs in the BROWSER page context (page.evaluate), so
// it must be fully self-contained — no Node variables.
// The In-Play list links each live match to its market page
// (#/fullMarket/<eventId>?marketId=...). Collect every such link on the
// page (deduped by eventId by the caller). If the list renders rows with
// JS navigation instead of real anchors, this returns [] and discovery
// falls back to the single configured TARGET_URL match.
//
// SPORT (v1.2.2): the list groups matches under sport section headings
// (Cricket / Soccer / Tennis). Each link inherits the sport of its
// section. Two-pass, so the left menu ("Sports: Cricket / Soccer /
// Tennis / FancyBet") cannot poison the result: a heading only counts
// as a section marker when at least one match link follows it before
// the next heading — menu items sit in a row with no link between them,
// so they never qualify. When the list has NO usable sport grouping at
// all, links come back 'other' and the sport is inferred Node-side in
// buildSnapshot() from the team names / league instead.
function extractMatchLinks() {
  const SPORT_WORD = { cricket: 'cricket', soccer: 'football', football: 'football', tennis: 'tennis' };
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // A heading candidate's sport, or null: H1-H6, or a short leaf element
  // whose text is a sport name (optionally with a trailing count like
  // "Cricket (3)" or a "Live …" prefix). Anchors are never headings —
  // the left menu's sport items are links.
  const headingSport = (el) => {
    const tag = (el.tagName || '').toLowerCase();
    const isLeaf = el.children.length === 0;
    if (tag === 'a' || (!/^h[1-6]$/.test(tag) && !isLeaf)) return null;
    const t = norm(el.textContent || '').replace(/\s+\d+$/, '');
    if (!t || t.length > 20) return null;
    // Virtual games (v1.2.7): a "Virtual Cricket" heading is NOT a real
    // cricket section — its links get sport 'virtual' and are skipped by
    // discovery (cricket-only rule, owner 1 Dec 06:26).
    if (/\bvirtual\b/.test(t)) return 'virtual';
    if (SPORT_WORD[t]) return SPORT_WORD[t];
    for (const key of Object.keys(SPORT_WORD)) {
      if (t.endsWith(' ' + key)) return SPORT_WORD[key];
    }
    return null;
  };

  // Pass 1 — walk the DOM in document order, recording headings and
  // fullMarket links as (position, kind, value) events.
  const events = [];
  let pos = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  let node = walker.currentNode;
  while (node) {
    if (node.tagName === 'A') {
      const href = node.href || '';
      const m = /fullMarket\/([^/?#]+)/.exec(href);
      if (m) {
        const title = (node.innerText || node.textContent || '').trim().replace(/\s+/g, ' ');
        events.push({ pos: pos, kind: 'link', eventId: m[1], url: href, title: title || null });
      }
    } else {
      const sport = headingSport(node);
      if (sport) events.push({ pos: pos, kind: 'heading', sport });
    }
    pos += 1;
    node = walker.nextNode();
  }

  // Pass 2 — a heading is a section marker only if a link follows it
  // before the next heading; each link takes its nearest preceding
  // valid marker's sport, else 'other' (Node-side inference fallback).
  const out = [];
  const seen = new Set();
  const links = events.filter((e) => e.kind === 'link');
  const headings = events.filter((e) => e.kind === 'heading');
  for (const link of links) {
    if (seen.has(link.eventId)) continue;
    seen.add(link.eventId);
    let sport = 'other';
    for (let h = headings.length - 1; h >= 0; h -= 1) {
      const hd = headings[h];
      if (hd.pos > link.pos) continue;
      const nextHd = headings[h + 1];
      const hasLinkBeforeNext = links.some((l) => l.pos > hd.pos && (!nextHd || l.pos < nextHd.pos));
      if (!hasLinkBeforeNext) continue;
      sport = hd.sport;
      break;
    }
    out.push({ url: link.url, eventId: link.eventId, title: link.title, sport });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Node-side normalisation — match key, home/away, score mapping, compat shape
// ---------------------------------------------------------------------------

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Parse "Home vs Away" team names out of an In-Play list link title
// (e.g. "Hyderabad (V) vs Lucknow (V)") or a page title. Used when the
// market page itself yields no team names, so the snapshot still gets a
// valid matchKey instead of being unpushable. Parenthesised suffixes
// like " (V)" are display badges, not part of the team name, so they are
// stripped; anything after " - " is a status suffix, also stripped.
function parseTitleTeams(title) {
  if (typeof title !== 'string') return null;
  const parts = title.split(/\s+vs\s+/i);
  if (parts.length < 2) return null;
  const clean = (s) => String(s || '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/\s+-\s+.*$/, '')
    .trim();
  const home = clean(parts[0]);
  const away = clean(parts.slice(1).join(' vs '));
  if (!home || !away || home.length < 2 || away.length < 2) return null;
  if (home.length > 45 || away.length > 45) return null;
  return { home, away };
}

// ---------------------------------------------------------------------------
// Sport — section heading (discovery) first, inference fallback second.
// ---------------------------------------------------------------------------

// Team-name display badges seen on the reference site ("Hyderabad (V)").
// Stripped from Match Odds / win-probability team names so slugs and
// comparisons never carry them ("hyderabad-v-vs-over" was this bug).
function cleanTeamName(name) {
  if (typeof name !== 'string') return null;
  const t = name.replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+-\s+.*$/, '').trim();
  return t || null;
}

// Selection labels that are generic market words, NOT team names. When a
// Match Odds row is one of these, the row is a totals/yes-no market that
// was scraped in place of the teams (real cases seen live: "over-vs-under",
// "braga-b-vs-over", "hyderabad-v-vs-over") — it must never become
// home/away. "Draw" / "The Draw" is also generic here: it is the middle
// row of a football 3-way market (and a Test Match Odds row), never home
// or away.
const GENERIC_SELECTION = /^(the\s+)?(over|under|yes|no|draw|tie|odd|even)(\s+.*)?$/i;

// Sport inference — a Node-side mirror of the backend's inferSport()
// (backend/server/index.js). Same lists, same order, same rules, so the
// scraper and the backend agree when the list page gives no sport
// section: tennis = "Surname, First" comma names; football = known
// competition or known club; cricket = format/competition keyword or
// known team; anything ambiguous -> 'other', never a guess.
// KEEP IN SYNC with the backend copy when either list changes.
const SPORTS = ['cricket', 'football', 'tennis', 'virtual', 'other'];
// NOTE (v1.2.7): 'virtual' is a scraper-only addition — the backend's
// inferSport() has no virtual case. It exists so buildSnapshot trusts a
// list section that says 'virtual' (a Virtual Cricket section must
// never be reported as cricket).
const FOOTBALL_CLUBS = [
  'ac milan', 'inter', 'juventus', 'napoli', 'roma', 'lazio', 'atalanta',
  'cagliari', 'real madrid', 'barcelona', 'atletico madrid', 'sevilla',
  'valencia', 'manchester united', 'manchester city', 'liverpool',
  'arsenal', 'chelsea', 'tottenham', 'bayern munich',
  'borussia dortmund', 'paris saint-germain', 'psg', 'ajax', 'porto',
  'benfica', 'celtic', 'rangers',
];
const CRICKET_TEAMS = [
  'new zealand', 'india', 'australia', 'england', 'pakistan',
  'south africa', 'bangladesh', 'sri lanka', 'west indies', 'zimbabwe',
  'ireland', 'afghanistan', 'netherlands', 'scotland', 'nepal', 'usa',
  'mumbai indians', 'chennai super kings', 'royal challengers bengaluru',
  'kolkata knight riders', 'delhi capitals', 'punjab kings',
  'rajasthan royals', 'sunrisers hyderabad', 'lucknow super giants',
  'gujarat titans', 'abu dhabi knight riders', 'mi emirates',
  'desert vipers', 'sharjah warriors', 'dubai capitals',
  'gulf giants', 'lahore qalandars', 'karachi kings',
  'islamabad united', 'peshawar zalmi', 'quetta gladiators',
  'multan sultans',
];
function inferSportFromText(home, away, league, title) {
  const hasCommaName = (n) => typeof n === 'string' && n.includes(',');
  const nameMatches = (name, list) => {
    const n = String(name || '').trim().toLowerCase();
    return list.some((t) => n === t || n.includes(t) || (t.includes(n) && n.length > 3));
  };
  const leagueTitle = `${league || ''} ${title || ''}`;
  // Virtual games (v1.2.7, owner rule 1 Dec 06:26): "Virtual Cricket"
  // is NOT cricket — check first, before any cricket keyword or team
  // name below can match it.
  if (/virtual/i.test(leagueTitle)) return 'virtual';
  const commas = (hasCommaName(home) ? 1 : 0) + (hasCommaName(away) ? 1 : 0);
  if (commas >= 2) return 'tennis';
  if (commas === 1 && /atp|wta|challenger|\bitf\b|tennis|grand slam|\bopen\b/i.test(leagueTitle)) return 'tennis';
  if (/serie\s*[ab]?|premier league|la liga|bundesliga|ligue\s*1|champions league|europa|fa cup|copa del rey|eredivisie|primeira liga/i.test(leagueTitle)) return 'football';
  if (nameMatches(home, FOOTBALL_CLUBS) || nameMatches(away, FOOTBALL_CLUBS)) return 'football';
  if (/trophy|\bcup\b|\btest\b|\bodi\b|t20|ipl|\bbbl\b|\bpsl\b|hundred|shield|championship|super smash|big bash/i.test(leagueTitle)) return 'cricket';
  if (nameMatches(home, CRICKET_TEAMS) || nameMatches(away, CRICKET_TEAMS)) return 'cricket';
  return 'other';
}

// CRICKET ONLY (v1.2.7, owner rule 1 Dec 06:26): the scraper extracts
// data ONLY for live cricket matches. These are the sports that must
// never open a tab or be pushed: football, tennis, and virtual games.
// 'other' (unknown) is NOT blocked — only a POSITIVE non-cricket sport
// blocks; an unknown row opens and the snapshot-level gate decides once
// its market page renders.
const NON_CRICKET_SPORTS = ['football', 'tennis', 'virtual'];
function isNonCricketSport(sport) {
  return NON_CRICKET_SPORTS.includes(sport);
}

// List-row gate (v1.2.7): may this In-Play / Upcoming link open a tab?
// A known non-cricket list sport (football / tennis / virtual) never
// opens. A 'cricket' row always opens. An 'other' row (the list had no
// sport grouping) is resolved from its title when possible — a virtual,
// football or tennis title is skipped; a cricket or unresolvable title
// is kept, and the snapshot-level gate in scrapeOneMatch decides once
// the market page renders.
function linkSportAllowed(link) {
  if (isNonCricketSport(link.sport)) return false;
  if (link.sport === 'cricket') return true;
  const title = link.title || '';
  if (/virtual/i.test(title)) return false;
  const teams = parseTitleTeams(title);
  if (!teams) return true; // unresolvable — keep; snapshot gate decides
  return !isNonCricketSport(inferSportFromText(teams.home, teams.away, null, title));
}

function buildSnapshot(raw, fallbackTitle, fallbackSport) {
  const sels = raw.matchOdds.selections || [];
  // Team candidates, best source first. Match Odds selections are the
  // primary source — EXCEPT generic market words (Over/Under, Yes/No,
  // Draw, …), which are a totals/yes-no market scraped in place of the
  // teams and are filtered out here. Win-probability names come next,
  // then the In-Play list / page title. A candidate equal to the home
  // team is never accepted as away (win-% order can differ from the
  // odds-table order), so a duplicate falls through to the next source.
  const cleanSelTeams = sels
    .map((s) => cleanTeamName(s.team))
    .filter((t) => t && !GENERIC_SELECTION.test(t));
  const cleanWpTeams = (raw.winProbability || [])
    .map((w) => cleanTeamName(w.team))
    .filter((t) => t && !GENERIC_SELECTION.test(t));
  const titleTeams = parseTitleTeams(fallbackTitle) || parseTitleTeams(raw.pageTitle);
  let home = cleanSelTeams[0] || cleanWpTeams[0] || (titleTeams && titleTeams.home) || null;
  let away = cleanSelTeams[1] || cleanWpTeams[1] || (titleTeams && titleTeams.away) || null;
  if (away && home && away === home) {
    // The second source listed the home team again — fall through to the
    // title for a distinct away team (or leave it null: unpushable).
    away = (titleTeams && titleTeams.away !== home) ? titleTeams.away : null;
  }
  // Score-header codes as a last team source (v1.2.6): when the page
  // yields no team names anywhere (blank-name pages, generic-only
  // odds rows, unparseable title), the score header still names both
  // teams. Order is the header's order, not the odds-table order —
  // the snapshot still gets a valid matchKey instead of being
  // unpushable; the backend matches on the team-name set.
  if ((!home || !away) && raw.codeScores) {
    const codeTeams = Object.keys(raw.codeScores).map((c) => TEAM_ALIASES[c] || c);
    if (!home && codeTeams[0]) home = codeTeams[0];
    if (!away && codeTeams[1] && codeTeams[1] !== home) away = codeTeams[1];
  }
  // Positional rows (v1.2.6): name blank-name selections by table
  // order — home, away, then The Draw.
  const assignPositional = (list) => {
    if (!Array.isArray(list)) return;
    const posTeams = [home, away, 'The Draw'];
    let pi = 0;
    for (const s of list) {
      if (s && s.positional && !s.team) {
        s.team = posTeams[pi] || null;
        pi += 1;
      }
    }
  };
  assignPositional(sels);
  assignPositional(raw.bookmaker && raw.bookmaker.selections);
  const matchKey = home && away ? `${slugify(home)}-vs-${slugify(away)}` : null;
  // Sport: the In-Play list section heading wins when it named a real
  // sport; 'other'/missing from the list means "no grouping seen", so
  // infer from the resolved team names + league (same rules as the
  // backend). The backend trusts data.sport when present, so what is
  // sent here is what the site shows.
  const listSport = SPORTS.includes(fallbackSport) ? fallbackSport : null;
  const sport = (listSport && listSport !== 'other')
    ? listSport
    : inferSportFromText(home, away, raw.league, raw.pageTitle);

  // Map score-header codes to home/away via the alias table.
  const scoreByTeam = {};
  for (const [code, sc] of Object.entries(raw.codeScores || {})) {
    const full = TEAM_ALIASES[code] || code;
    scoreByTeam[full] = { team: full, short: code, ...sc };
  }
  // The status sentence names the batting team — fill its score if the
  // code table missed it.
  if (raw.battingTeam && !scoreByTeam[raw.battingTeam] && raw.statusText) {
    const m = /are\s+(\d+)\s+for\s+(\d+),?\s+from\s+([\d.]+)\s+overs/i.exec(raw.statusText);
    if (m) {
      scoreByTeam[raw.battingTeam] = {
        team: raw.battingTeam, short: null,
        runs: Number(m[1]), wickets: Number(m[2]), overs: m[3], oversTotal: null,
      };
    }
  }

  // Rain-dimmed market = CLOSED (v1.2.6): the market is unbettable,
  // but the prices are still SHOWN — display and bettability are
  // separate (owner 1 Dec 06:02): the number is displayed, the bet is
  // blocked. So selections are flagged suspended and fancy rows
  // ball-running, with their prices KEPT. The backend refuses bets on
  // suspended/ball-running rows (409). The next scrape self-heals
  // when the overlay lifts.
  if (raw.marketClosed) {
    for (const list of [raw.matchOdds && raw.matchOdds.selections, raw.bookmaker && raw.bookmaker.selections]) {
      if (!Array.isArray(list)) continue;
      for (const s of list) {
        s.suspended = true; s.ballRunning = false;
      }
    }
    for (const f of raw.fancy || []) {
      f.ballRunning = true;
    }
  }

  const data = {
    source: 'wbhbhks5x3.xyz',
    matchKey,
    home,
    away,
    sport, // 'cricket' | 'football' | 'tennis' | 'other' — list section, else inferred (v1.2.2)
    marketClosed: !!raw.marketClosed, // rain / dimmed overlay — fail-closed (v1.2.6)
    title: home && away ? `${home} vs ${away}` : raw.pageTitle,
    league: raw.league,
    venue: raw.venue,
    score: {
      home: (home && scoreByTeam[home]) || null,
      away: (away && scoreByTeam[away]) || null,
      statusText: raw.statusText,
    },
    winProbability: raw.winProbability || [],
    ballByBall: raw.ballByBall || [],
    matchOdds: raw.matchOdds,
    bookmaker: raw.bookmaker,
    fancy: raw.fancy || [],
    sectionsFound: raw.sectionsFound,
    notes: raw.notes || [],
    // Back-compat shape for the old /api/get-live-rate consumers
    // (LiveRate.jsx): teams + back/lay price arrays + matched string.
    match: {
      teams: sels.map((s) => s.team),
      back: sels.map((s) => (s.back ? s.back.price : null)),
      lay: sels.map((s) => (s.lay ? s.lay.price : null)),
    },
    matched: raw.matchOdds.matched,
    updatedAt: new Date().toISOString(),
  };
  return data;
}

// Failure classification + diagnostic payload (v1.2.6). The old
// "no market data found" message said nothing about WHAT the page
// actually contains — the diag is the only window into the real DOM
// from the owner's PC, so it carries the page title, the parser
// notes, the visible-text length and head, the tab URL, whether the
// market was rain-dimmed, and a failure kind.
function classifyFailPage(raw) {
  const head = String(raw.textHead || '').toLowerCase();
  const len = raw.textLen || 0;
  if (len < 150) return 'loading-or-empty';
  if (/loading|please wait|connecting/.test(head)) return 'loading';
  if (/no (markets|odds|events)|not available|coming soon|market (closed|suspended)|no live/.test(head)) return 'no-markets';
  return 'content-but-no-headings';
}
function makeFailDiag(entry, raw) {
  return {
    eventId: entry.eventId,
    url: entry.url,
    title: raw.pageTitle || entry.title || null,
    textLen: raw.textLen || 0,
    textHead: raw.textHead || '',
    notes: (raw.notes || []).join(' | '),
    sectionsFound: raw.sectionsFound || null,
    marketClosed: !!raw.marketClosed,
    kind: classifyFailPage(raw),
  };
}
function logFailDiag(entry, diag) {
  // Throttled: log when the page text changes, else at most once a minute.
  const now = Date.now();
  if (diag.textHead === entry.lastFailDiagKey && now - (entry.lastFailDiagLogAt || 0) < 60000) {
    entry.lastFailDiag = diag;
    return;
  }
  entry.lastFailDiagKey = diag.textHead;
  entry.lastFailDiagLogAt = now;
  entry.lastFailDiag = diag;
  console.warn(`[scraper] FAIL-DIAG (${entry.eventId}) kind=${diag.kind} marketClosed=${diag.marketClosed} title=${JSON.stringify(diag.title)} textLen=${diag.textLen} notes=${diag.notes} | url=${diag.url} | text: ${diag.textHead}`);
}

async function scrapeMatchPage(entry) {
  if (!entry.page || entry.page.isClosed()) throw new Error('match tab is closed');
  let raw = await entry.page.evaluate(extractFullMarket, TEAM_ALIASES);

  if (raw.blocked) {
    status = 'blocked';
    statusDetail = 'target site returned a block page (403 / Request blocked) from this network';
    throw new Error(statusDetail);
  }
  // The market page is an SPA: the first scan can run while the odds
  // table is still rendering (or mid-navigation — the old log showed
  // "Execution context was destroyed" for the same reason). One retry
  // after a short delay before declaring the page empty.
  if (!raw.matchOdds.selections.length && !raw.fancy.length && !raw.winProbability.length) {
    await new Promise((r) => setTimeout(r, 3000));
    raw = await entry.page.evaluate(extractFullMarket, TEAM_ALIASES);
    if (raw.blocked) {
      status = 'blocked';
      statusDetail = 'target site returned a block page (403 / Request blocked) from this network';
      throw new Error(statusDetail);
    }
  }
  if (!raw.matchOdds.selections.length && !raw.fancy.length && !raw.winProbability.length) {
    // Failure diagnostics (v1.2.6): the old message said nothing about
    // WHAT the page actually contains. Attach the diag so the caller
    // can log it — page title, parser notes, visible-text length and
    // head, tab URL, and a failure kind. No more blind retries.
    const err = new Error('no market data found in page DOM — headings may have changed');
    err.diag = makeFailDiag(entry, raw);
    throw err;
  }
  // entry.title is the In-Play list title ("X vs Y") — the fallback
  // buildSnapshot uses when the page DOM names no teams. entry.sport is
  // the list section sport ('other' = no grouping seen → inferred).
  return buildSnapshot(raw, entry.title, entry.sport);
}

// Push one match's fresh snapshot to the Sahara backend when it changed.
// Throttled to at most once per PUSH_INTERVAL_MS; failures only warn.
// A heartbeat re-pushes an unchanged snapshot every HEARTBEAT_PUSH_MS so
// a long match whose odds do not move is not pruned from the backend list.
async function pushToBackend(entry, data) {
  // Compare WITHOUT updatedAt — it changes every scrape, so comparing the
  // raw JSON would "change" every second and push constantly. Only a real
  // market change should push.
  const comparable = JSON.stringify({ ...data, updatedAt: undefined });
  const now = Date.now();
  const changed = comparable !== entry.lastPushedJson;
  const heartbeatDue = entry.lastPushAt
    && now - new Date(entry.lastPushAt).getTime() > HEARTBEAT_PUSH_MS;
  if (!changed && !heartbeatDue) return;
  // The backend rejects snapshots without a valid matchKey + team names
  // (400 "matchKey is required"). Never send one — it would 400 forever
  // on every tick and poison the health status. Mark it seen so the
  // skip logs once per distinct snapshot; a changed snapshot retries.
  const keyOk = typeof data.matchKey === 'string' && /^[a-z0-9][a-z0-9-]{2,119}$/.test(data.matchKey);
  const teamsOk = typeof data.home === 'string' && data.home.trim()
    && typeof data.away === 'string' && data.away.trim();
  if (!keyOk || !teamsOk) {
    entry.lastPushedJson = comparable;
    console.warn(`[scraper] skip push (${entry.eventId}): no team names parsed, matchKey ${data.matchKey === null ? 'null' : data.matchKey} — backend would reject (400)`);
    return;
  }
  if (now - entry.lastPushAttemptAt < PUSH_INTERVAL_MS) return;
  entry.lastPushAttemptAt = now;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(`${BACKEND_URL}/api/scraped-rates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scraper-Key': SCRAPER_KEY },
      body: JSON.stringify(data),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    entry.lastPushAt = new Date().toISOString();
    if (res.ok) {
      entry.lastPushOk = true;
      entry.lastPushError = null;
      entry.lastPushedJson = comparable;
      console.log(`[scraper] pushed ${data.matchKey || entry.eventId} to backend (${res.status})${heartbeatDue && !changed ? ' [heartbeat]' : ''}`);
    } else {
      // The backend body carries the exact reason, e.g.
      // {"error":"matchKey is required (slug like home-vs-away)"} — the
      // status alone is unactionable, so capture it (truncated).
      let bodyText = '';
      try { bodyText = (await res.text() || '').trim().slice(0, 200); } catch (_) { /* ignore */ }
      entry.lastPushOk = false;
      entry.lastPushError = `backend ${res.status}${bodyText ? `: ${bodyText}` : ''}`;
      console.warn(`[scraper] backend push rejected (${entry.eventId}): ${res.status}${bodyText ? ` ${bodyText}` : ''}`);
    }
  } catch (err) {
    entry.lastPushOk = false;
    entry.lastPushError = err.message;
    console.warn(`[scraper] backend push failed (${entry.eventId}):`, err.message);
  }
}

// Scrape one match tab: refresh its snapshot, log section changes, push.
async function scrapeOneMatch(entry) {
  try {
    const data = await scrapeMatchPage(entry);
    // CRICKET ONLY (v1.2.7, owner rule 1 Dec 06:26): a tab whose
    // snapshot PROVES to be football / tennis / virtual is closed
    // without pushing — the list-level gate (linkSportAllowed) is the
    // first line of defence; this is the backstop for 'other' rows
    // whose sport only resolves once the market page renders. 'other'
    // (unknown) is never closed: only a POSITIVE non-cricket sport
    // closes a tab.
    if (isNonCricketSport(data.sport)) {
      console.warn(`[scraper] closing ${entry.eventId} — not cricket (sport=${data.sport}); no data pushed`);
      await closeMatchTab(entry.eventId, `not cricket (sport=${data.sport})`);
      return;
    }
    entry.lastGood = { data, at: new Date().toISOString() };
    entry.consecutiveFailures = 0;
    if (status !== 'live') {
      status = 'live';
      statusDetail = '';
      console.log('[scraper] live — first full-market snapshot captured');
    }
    // Log when the set of found sections changes, plus a 60s summary.
    const secKey = JSON.stringify(data.sectionsFound);
    const now = Date.now();
    if (secKey !== entry.sectionsKey) {
      entry.sectionsKey = secKey;
      const found = Object.entries(data.sectionsFound)
        .filter(([, v]) => v).map(([k]) => k).join(', ') || 'none';
      const missing = Object.entries(data.sectionsFound)
        .filter(([, v]) => !v).map(([k]) => k).join(', ') || 'none';
      console.log(`[scraper] ${entry.eventId} sections found: ${found} | missing: ${missing} | fancy rows: ${data.fancy.length}`);
      if (data.notes.length) console.log(`[scraper] ${entry.eventId} notes:`, data.notes.join(' | '));
    } else if (now - entry.lastSummaryLogAt > 60000) {
      entry.lastSummaryLogAt = now;
      console.log(`[scraper] live — ${data.matchKey || entry.eventId} | fancy rows: ${data.fancy.length} | ball-by-ball overs: ${data.ballByBall.length}`);
    }
    await pushToBackend(entry, data);
  } catch (err) {
    entry.consecutiveFailures += 1;
    if (err.diag) logFailDiag(entry, err.diag);
    console.warn(`[scraper] scrape failed (${entry.eventId} ${entry.consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}):`, err.message);
    if (entry.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      // Reload this tab once; discovery drops it if it finished, or
      // re-opens it if it is still listed.
      try {
        if (entry.page && !entry.page.isClosed()) {
          await entry.page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        }
      } catch (_) { /* tab is gone; discovery handles it */ }
      entry.consecutiveFailures = 0;
      if (!entry.page || entry.page.isClosed()) {
        await closeMatchTab(entry.eventId, 'tab unresponsive after reload');
      }
    }
  }
}

// Background loop: scrape EVERY open match tab concurrently — each
// page.evaluate is independent (~10-50ms), so one slow tab never blocks
// the others. setTimeout chain, not setInterval, so a slow tick never
// overlaps the next one.
async function scrapeAllLoop() {
  if (scrapeLoopRunning) return;
  scrapeLoopRunning = true;
  try {
    const entries = [...matchTabs.values()].filter((e) => e.page && !e.page.isClosed());
    if (entries.length === 0) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && status !== 'blocked') {
        status = 'reconnecting';
        statusDetail = 'no match tabs open';
        scheduleReconnect();
      }
    } else {
      consecutiveFailures = 0;
      await Promise.allSettled(entries.map((e) => scrapeOneMatch(e)));
    }
  } finally {
    scrapeLoopRunning = false;
    scrapeTimer = setTimeout(scrapeAllLoop, SCRAPE_INTERVAL_MS);
  }
}

// Read one list page (In-Play or Upcoming). Returns { links, idx }
// where idx is the candidate index that was read. Probes candidates in
// order until one yields fullMarket links; the working one is then
// remembered by the caller.
async function readLinksPage(tab, urls, idx, label) {
  const target = urls[idx];
  try {
    if (tab.url() !== target) {
      await tab.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } else {
      await tab.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
  } catch (err) {
    throw new Error(`${label} page navigation failed (${target}): ${err.message}`);
  }
  // The SPA needs a moment to render the list after navigation.
  await new Promise((r) => setTimeout(r, 3000));
  const links = await tab.evaluate(extractMatchLinks);
  return { links, idx };
}

// Read the In-Play list tab. Probes candidates in order until one
// yields fullMarket links; the working one is then remembered.
async function readListLinks() {
  await ensureBrowser();
  const tab = await ensureListPage();
  const idx = activeListIndex >= 0 ? activeListIndex : listProbeIndex % INPLAY_URLS.length;
  return readLinksPage(tab, INPLAY_URLS, idx, 'In-Play list');
}

// Read the Upcoming list tab (v1.2.7). Same probing pattern as the
// In-Play list; its links are how a pre-start match's URL is found.
async function readUpcomingLinks() {
  await ensureBrowser();
  const tab = await ensureUpcomingPage();
  const idx = activeUpcomingIndex >= 0 ? activeUpcomingIndex : upcomingProbeIndex % UPCOMING_URLS.length;
  return readLinksPage(tab, UPCOMING_URLS, idx, 'Upcoming list');
}

// Backend fixtures (v1.2.7): GET /sports/events carries the Crex
// fixtures with startTime/home/away — the pre-start window's clock.
// A failed fetch reuses the last good list (start times barely
// change); null when no fetch ever succeeded, in which case pre-start
// is skipped and the scraper runs live-only.
async function fetchBackendEvents() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(`${BACKEND_URL}/sports/events`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`backend /sports/events ${res.status}`);
    const events = await res.json();
    if (!Array.isArray(events)) throw new Error('backend /sports/events did not return an array');
    lastBackendEvents = events;
    lastBackendEventsAt = new Date().toISOString();
    lastBackendEventsError = null;
    return events;
  } catch (err) {
    lastBackendEventsError = err.message;
    console.warn('[scraper] backend events fetch failed — pre-start uses last known fixtures:', err.message);
    return lastBackendEvents;
  }
}

// Pre-start window logic (v1.2.7) — PURE functions, unit-tested in
// test-v127.cjs, no browser needed.

// Join key between a backend fixture and a reference-site link: both
// sides reduce to slug(home)-vs-slug(away) from the team names.
function buildStartTimeMap(backendEvents) {
  const map = new Map();
  for (const ev of backendEvents || []) {
    if (!ev || typeof ev.home !== 'string' || typeof ev.away !== 'string') continue;
    const startMs = new Date(ev.startTime).getTime();
    if (Number.isNaN(startMs)) continue;
    map.set(`${slugify(ev.home)}-vs-${slugify(ev.away)}`, startMs);
  }
  return map;
}

// Is this start time inside the pre-start window right now?
// Eligible when the match starts within the next `windowMs`, OR started
// within the last `graceMs` but is not on the In-Play list yet (list
// lag / delayed start). A match that finished long ago is neither.
// startMs accepts an epoch number, an ISO string, or a Date.
function isPreStartEligible(startMs, nowMs, windowMs, graceMs) {
  const start = typeof startMs === 'number' ? startMs : new Date(startMs).getTime();
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  if (Number.isNaN(start)) return false;
  const w = windowMs === undefined ? PRE_START_WINDOW_MS : windowMs;
  const g = graceMs === undefined ? PRE_START_GRACE_MS : graceMs;
  return start - now <= w && now - start <= g;
}

// The discovery decision, pure: which eventIds should have a tab?
//   liveLinks      — links from the In-Play list (running matches)
//   upcomingLinks  — links from the Upcoming list, or null when that
//                    read failed (unknown — keep prior pre-start tabs)
//   backendEvents  — GET /sports/events array, or null (no pre-start)
//   openEntries    — current tabs: { eventId, url, title, sport,
//                    openReason, startMs }
// Returns { wanted, toOpen, toClose, skippedNonCricket }.
//   wanted             — Map eventId -> { url, title, sport, reason, startMs }
//   toOpen             — wanted entries with no tab yet
//   toClose            — open eventIds with no wanted entry
//   skippedNonCricket  — list rows dropped by the cricket-only gate
// A tab is wanted when its match is live, OR it is an upcoming cricket
// match whose start time is inside the pre-start window, OR it is an
// already-open tab whose stored start time is still eligible (covers a
// failed upcoming read, a slow In-Play list, or a delayed start).
// A match that is neither live nor starting within the window never
// opens a tab, and a finished match's tab closes.
function computeWantedTabs({ liveLinks, upcomingLinks, backendEvents, openEntries, nowMs }) {
  const now = nowMs === undefined ? Date.now() : nowMs;
  const startByKey = buildStartTimeMap(backendEvents);
  const wanted = new Map();
  let skippedNonCricket = 0;
  const startMsFor = (title) => {
    const teams = parseTitleTeams(title);
    if (!teams) return undefined;
    return startByKey.get(`${slugify(teams.home)}-vs-${slugify(teams.away)}`);
  };
  for (const l of liveLinks || []) {
    if (!linkSportAllowed(l)) { skippedNonCricket += 1; continue; }
    wanted.set(l.eventId, {
      eventId: l.eventId, url: l.url, title: l.title, sport: l.sport, reason: 'live',
      startMs: startMsFor(l.title) ?? null,
    });
  }
  for (const l of upcomingLinks || []) {
    if (wanted.has(l.eventId)) continue; // already live — live wins
    if (!linkSportAllowed(l)) { skippedNonCricket += 1; continue; }
    const startMs = startMsFor(l.title);
    if (startMs === undefined) continue; // unknown start time — the In-Play list picks it up when it starts
    if (isPreStartEligible(startMs, now)) {
      wanted.set(l.eventId, {
        eventId: l.eventId, url: l.url, title: l.title, sport: l.sport, reason: 'pre-start', startMs,
      });
    }
  }
  // Tabs already open stay open while their stored start time is still
  // eligible — a failed upcoming read, a slow In-Play list, or a
  // delayed start must not flap a tab that is about to go live.
  for (const e of openEntries || []) {
    if (wanted.has(e.eventId)) continue;
    if (typeof e.startMs === 'number' && isPreStartEligible(e.startMs, now)) {
      wanted.set(e.eventId, {
        eventId: e.eventId, url: e.url, title: e.title, sport: e.sport,
        reason: e.openReason === 'live' ? 'live' : 'pre-start', startMs: e.startMs,
      });
    }
  }
  const openIds = new Set((openEntries || []).map((e) => e.eventId));
  const toOpen = [...wanted.values()].filter((w) => !openIds.has(w.eventId));
  const toClose = [...openIds].filter((id) => !wanted.has(id));
  return { wanted, toOpen, toClose, skippedNonCricket };
}

// Discovery cycle (v1.2.7): re-read the In-Play list AND the Upcoming
// list, fetch backend fixtures, then open tabs for newly live matches
// and for cricket matches starting within the pre-start window, and
// close tabs for matches that finished or are no longer wanted. A
// FAILED In-Play read never closes anything — the tabs keep scraping.
// A failed Upcoming read never closes pre-start tabs either (their
// stored start times are re-checked instead). Non-cricket rows never
// open a tab (cricket-only rule, owner 1 Dec 06:26).
async function discoverMatches() {
  let result;
  try {
    result = await readListLinks();
  } catch (err) {
    lastDiscoveryError = err.message;
    listFailStreak += 1;
    console.warn(`[scraper] discovery failed (${listFailStreak} in a row):`, err.message);
    return;
  }
  lastDiscoveryAt = new Date().toISOString();
  lastDiscoveryError = null;
  listFailStreak = 0;
  const { links: liveLinks, idx } = result;

  if (activeListIndex < 0 && liveLinks.length > 0) {
    activeListIndex = idx;
    console.log(`[scraper] In-Play list found at ${INPLAY_URLS[idx]} (${liveLinks.length} matches)`);
  }
  // An empty In-Play read means either a quiet hour or a wrong list
  // URL — same as before, mark the candidate suspect and try the next
  // one next cycle. (Pre-start tabs can still open below.)
  if (liveLinks.length === 0) {
    if (activeListIndex >= 0) {
      console.log('[scraper] In-Play list page returned no matches — re-probing candidates');
      listProbeIndex = activeListIndex + 1;
      activeListIndex = -1;
    } else {
      listProbeIndex = idx + 1;
    }
  }

  // Upcoming list + backend fixtures (v1.2.7 pre-start window).
  let upcomingLinks = null;
  try {
    const up = await readUpcomingLinks();
    upcomingLinks = up.links;
    if (activeUpcomingIndex < 0 && upcomingLinks.length > 0) {
      activeUpcomingIndex = up.idx;
      console.log(`[scraper] Upcoming list found at ${UPCOMING_URLS[up.idx]} (${upcomingLinks.length} matches)`);
    }
    lastUpcomingCount = upcomingLinks.length;
    lastUpcomingError = null;
  } catch (err) {
    lastUpcomingError = err.message;
    console.warn('[scraper] upcoming list read failed — pre-start keeps last known tabs:', err.message);
  }
  const backendEvents = await fetchBackendEvents();

  const { wanted, toOpen, toClose, skippedNonCricket } = computeWantedTabs({
    liveLinks,
    upcomingLinks,
    backendEvents,
    openEntries: [...matchTabs.values()],
    nowMs: Date.now(),
  });

  // Nothing live and nothing starting soon (e.g. end of the night):
  // close finished match tabs after 3 empty cycles, but keep the seed
  // match as the single-match fallback.
  if (wanted.size === 0) {
    lastDiscoveredCount = 0;
    emptyListStreak += 1;
    if (emptyListStreak >= 3) {
      for (const [eventId, entry] of [...matchTabs.entries()]) {
        if (!entry.isSeed) await closeMatchTab(eventId, 'no live or starting-soon matches');
      }
      emptyListStreak = 0;
    }
    return;
  }
  emptyListStreak = 0;
  lastDiscoveredCount = liveLinks.length;

  // Open tabs for newly live / starting-soon matches (batches of 3 so
  // boot stays quick).
  for (let i = 0; i < toOpen.length; i += 3) {
    await Promise.allSettled(
      toOpen.slice(i, i + 3).map((l) => openMatchTab(l.url, {
        title: l.title, sport: l.sport, openReason: l.reason, startMs: l.startMs,
      }))
    );
  }
  // A match already open can gain a sport when a list finally shows its
  // section — 'other' only ever upgrades, never back. Its reason and
  // start time refresh too (a pre-start tab becomes a live tab when the
  // match appears on the In-Play list).
  for (const w of wanted.values()) {
    const ex = matchTabs.get(w.eventId);
    if (!ex) continue;
    if ((!ex.sport || ex.sport === 'other') && w.sport && w.sport !== 'other') {
      ex.sport = w.sport;
    }
    ex.openReason = w.reason;
    if (typeof w.startMs === 'number') ex.startMs = w.startMs;
  }
  // Close tabs for matches that finished / are no longer wanted.
  for (const eventId of toClose) {
    await closeMatchTab(eventId, 'no longer live or starting soon');
  }
  const preStartCount = [...wanted.values()].filter((w) => w.reason === 'pre-start').length;
  console.log(`[scraper] discovery: ${liveLinks.length} live on list, ${preStartCount} starting soon, ${matchTabs.size} tabs open${skippedNonCricket ? `, ${skippedNonCricket} non-cricket rows skipped` : ''}`);
}

// Periodic health check: browser + list tab still responsive? If not,
// rebuild them (the match tabs are rebuilt by discovery afterwards).
async function healthCheck() {
  try {
    await ensureBrowser();
    const tab = await ensureListPage();
    await tab.evaluate(() => document.title);
  } catch (err) {
    console.error('[scraper] health check failed:', err.message);
    status = 'reconnecting';
    statusDetail = err.message;
    scheduleReconnect();
  }
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

const app = express();
app.use(cors()); // Sahara frontend (Vercel) calls this from another origin
app.use(express.json());

// One match's snapshot as served by the API, plus its push state.
function snapshotJson(entry) {
  if (!entry || !entry.lastGood) return null;
  const ageMs = Date.now() - new Date(entry.lastGood.at).getTime();
  return {
    matchKey: entry.lastGood.data.matchKey,
    eventId: entry.eventId,
    title: entry.title || entry.lastGood.data.title,
    home: entry.lastGood.data.home,
    away: entry.lastGood.data.away,
    sport: entry.lastGood.data.sport || entry.sport || 'other',
    openReason: entry.openReason || 'live', // v1.2.7: 'live' | 'pre-start' | 'seed'
    status: entry.status,
    stale: status !== 'live' || ageMs > SCRAPE_INTERVAL_MS * 3,
    ageMs,
    sectionsFound: entry.lastGood.data.sectionsFound,
    notes: entry.lastGood.data.notes,
    push: {
      backendUrl: BACKEND_URL,
      lastPushAt: entry.lastPushAt,
      lastPushOk: entry.lastPushOk,
      lastPushError: entry.lastPushError,
    },
    data: entry.lastGood.data,
  };
}

// GET /api/get-live-rate — instant: serves the 1-second snapshot.
// Same shape as v1 (match.teams/back/lay + matched) for old consumers.
// Serves the PRIMARY match (TARGET_URL seed, else first match with data).
app.get('/api/get-live-rate', (req, res) => {
  const entry = primaryEntry();
  const snap = snapshotJson(entry);
  if (!snap) {
    return res.status(503).json({
      ok: false,
      status,
      detail: statusDetail || 'no snapshot yet — pages still loading',
      data: null,
    });
  }
  res.json({
    ok: true,
    status,
    stale: snap.stale,
    ageMs: snap.ageMs,
    data: snap.data,
  });
});

// GET /api/get-market — the full market snapshot (score, win %, ball-by-ball,
// Match Odds, Bookmaker, Fancy Bet) + which sections were found.
// Serves the PRIMARY match; use /api/get-market/:key for a specific match.
app.get('/api/get-market', (req, res) => {
  const entry = primaryEntry();
  const snap = snapshotJson(entry);
  if (!snap) {
    return res.status(503).json({
      ok: false,
      status,
      detail: statusDetail || 'no snapshot yet — pages still loading',
      data: null,
    });
  }
  res.json({
    ok: true,
    status,
    stale: snap.stale,
    ageMs: snap.ageMs,
    sectionsFound: snap.sectionsFound,
    notes: snap.notes,
    push: snap.push,
    data: snap.data,
  });
});

// GET /api/get-market/:key — one match's full snapshot by matchKey slug
// (e.g. abu-dhabi-knight-riders-vs-mi-emirates) or by eventId.
app.get('/api/get-market/:key', (req, res) => {
  const key = String(req.params.key || '').toLowerCase();
  const entry = [...matchTabs.values()].find(
    (e) => (e.lastGood && e.lastGood.data.matchKey === key) || e.eventId === key
  );
  const snap = snapshotJson(entry);
  if (!snap) {
    return res.status(404).json({ ok: false, error: 'no snapshot for this match' });
  }
  res.json({
    ok: true,
    status,
    stale: snap.stale,
    ageMs: snap.ageMs,
    sectionsFound: snap.sectionsFound,
    notes: snap.notes,
    push: snap.push,
    data: snap.data,
  });
});

// GET /api/get-all-rates — every open match tab's snapshot + status.
// This is the multi-match endpoint: one item per live match.
app.get('/api/get-all-rates', (req, res) => {
  const matches = [...matchTabs.values()].map((e) => {
    const snap = snapshotJson(e);
    return snap || {
      matchKey: null,
      eventId: e.eventId,
      title: e.title,
      home: null,
      away: null,
      sport: e.sport || 'other',
      openReason: e.openReason || 'live', // v1.2.7
      status: e.status,
      stale: true,
      ageMs: null,
      sectionsFound: null,
      notes: ['no snapshot yet — tab still loading'],
      diag: e.lastFailDiag || null, // v1.2.6: why this tab is failing
      push: {
        backendUrl: BACKEND_URL,
        lastPushAt: e.lastPushAt,
        lastPushOk: e.lastPushOk,
        lastPushError: e.lastPushError,
      },
      data: null,
    };
  });
  res.json({
    ok: true,
    status,
    count: matches.length,
    discovered: lastDiscoveredCount,
    matches,
  });
});

// GET /api/health — status for monitoring / uptime checks.
app.get('/api/health', (req, res) => {
  const primary = primaryEntry();
  res.json({
    ok: status === 'live',
    status,
    detail: statusDetail,
    target: TARGET_URL,
    matches: {
      total: matchTabs.size,
      withSnapshot: [...matchTabs.values()].filter((e) => e.lastGood).length,
      listUrl: activeListIndex >= 0 ? INPLAY_URLS[activeListIndex] : null,
      lastDiscoveryAt,
      lastDiscoveredCount,
      lastDiscoveryError,
      // v1.2.7 pre-start window + cricket-only gate
      upcomingUrl: activeUpcomingIndex >= 0 ? UPCOMING_URLS[activeUpcomingIndex] : null,
      lastUpcomingCount,
      lastUpcomingError,
      preStartWindowMs: PRE_START_WINDOW_MS,
      preStartGraceMs: PRE_START_GRACE_MS,
      preStartTabs: [...matchTabs.values()].filter((e) => e.openReason === 'pre-start').length,
      backendEventsAt: lastBackendEventsAt,
      backendEventsError: lastBackendEventsError,
    },
    lastSnapshotAt: primary && primary.lastGood ? primary.lastGood.at : null,
    consecutiveFailures,
    uptimeSec: Math.floor(process.uptime()),
    push: {
      backendUrl: BACKEND_URL,
      lastPushAt: primary ? primary.lastPushAt : null,
      lastPushOk: primary ? primary.lastPushOk : null,
      lastPushError: primary ? primary.lastPushError : null,
    },
  });
});

// POST /api/reload — force a page reload (admin/manual recovery).
app.post('/api/reload', (req, res) => {
  scheduleReconnect();
  res.json({ ok: true, status: 'reload scheduled' });
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  console.log('[scraper] starting — target:', TARGET_URL);
  console.log('[scraper] In-Play list candidates:', INPLAY_URLS.join(' | '));
  console.log('[scraper] Upcoming list candidates:', UPCOMING_URLS.join(' | '));
  console.log(`[scraper] pre-start window: ${PRE_START_WINDOW_MS / 60000} min before start, ${PRE_START_GRACE_MS / 60000} min grace (cricket only)`);
  console.log('[scraper] push backend:', BACKEND_URL);
  try {
    await ensureBrowser();
    // Seed match first (v2 single-match fallback): even if the In-Play
    // list can never be read, this match keeps scraping.
    const seed = await openMatchTab(TARGET_URL, { isSeed: true });
    if (seed) seedEventId = seed.eventId;
    status = 'live';
    console.log('[scraper] browser open, seed match tab open');
  } catch (err) {
    console.error('[scraper] initial open failed:', err.message);
    status = 'error';
    statusDetail = err.message;
    scheduleReconnect();
  }

  // Scrape loop (setTimeout chain inside scrapeAllLoop) + discovery +
  // health check. Discovery runs immediately, then every interval.
  scrapeAllLoop();
  discoverMatches();
  discoveryTimer = setInterval(() => {
    discoverMatches().catch((err) => console.warn('[scraper] discovery error:', err.message));
  }, DISCOVERY_INTERVAL_MS);
  healthTimer = setInterval(healthCheck, HEALTH_CHECK_MS);

  app.listen(PORT, () => {
    console.log(`[scraper] API listening on :${PORT}`);
    console.log(`[scraper] GET  http://localhost:${PORT}/api/get-all-rates`);
    console.log(`[scraper] GET  http://localhost:${PORT}/api/get-market`);
    console.log(`[scraper] GET  http://localhost:${PORT}/api/get-live-rate`);
    console.log(`[scraper] GET  http://localhost:${PORT}/api/health`);
  });
}

process.on('SIGINT', async () => {
  console.log('[scraper] shutting down…');
  clearTimeout(scrapeTimer);
  clearInterval(discoveryTimer);
  clearInterval(healthTimer);
  if (browser) await browser.close().catch(() => {});
  process.exit(0);
});

if (require.main === module) boot();

// Test-only exports: unit tests require this file with NODE_ENV=test.
// Requiring it must NOT boot the scraper (no browser, no timers).
// _setBrowser is test-only: lets the mock-browser test point the module's
// browser at a Puppeteer instance it launched itself, so openMatchTab /
// scrapeMatchPage can run against local mock pages.
if (process.env.NODE_ENV === 'test') {
  module.exports = {
    buildSnapshot, parseTitleTeams, slugify, pushToBackend,
    extractFullMarket, extractMatchLinks, inferSportFromText,
    cleanTeamName, scrapeMatchPage, openMatchTab, TEAM_ALIASES,
    classifyFailPage, makeFailDiag, // v1.2.6 failure diagnostics
    isPreStartEligible, buildStartTimeMap, computeWantedTabs, // v1.2.7 pre-start window
    isNonCricketSport, linkSportAllowed, // v1.2.7 cricket-only gate
    PRE_START_WINDOW_MS, PRE_START_GRACE_MS,
    _setBrowser: (b) => { browser = b; },
  };
}
