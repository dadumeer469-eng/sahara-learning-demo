// ============================================================================
// Sahara Live Rate Scraper — persistent Puppeteer session (MULTI-MATCH v3, v1.2.2)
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
// so extraction is DEFENSIVE and text-anchored: it finds the section
// headings ("Match Odds", "Bookmaker Market", "Fancy Bet") and parses the
// text under each. A missing section never crashes the scrape — it is
// logged in `sectionsFound`/`notes` (check the console log on the PC).
//
// Run:  npm install && npm start
// Env:  TARGET_URL, INPLAY_URL / INPLAY_URLS, DISCOVERY_INTERVAL_MS,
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
const PUSH_INTERVAL_MS = Number(process.env.PUSH_INTERVAL_MS || 2000);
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
    page: null, status: 'opening',
    lastGood: null, consecutiveFailures: 0,
    lastPushedJson: null, lastPushAt: null, lastPushOk: null,
    lastPushError: null, lastPushAttemptAt: 0,
    sectionsKey: null, lastSummaryLogAt: 0,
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

function scheduleReconnect() {
  if (reloadInFlight) return;
  reloadInFlight = true;
  setTimeout(async () => {
    try {
      await ensureBrowser();
      // The browser was rebuilt — all tabs are gone. Reopen the list tab
      // and the seed match tab; discovery will re-open the rest.
      listPage = null;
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
  };

  const bodyText = document.body ? document.body.innerText || '' : '';
  if (/Request blocked|403 ERROR|Access Denied/i.test(bodyText)) {
    out.blocked = true;
    return out;
  }
  const lines = bodyText.split('\n').map((l) => l.trim()).filter(Boolean);

  const isNumTok = (t) => /^-?[\d,]+(\.\d+)?[KM]?$/i.test(t);
  const numVal = (t) => {
    const m = /^([\d,]+(?:\.\d+)?)([KM])?$/i.exec(t);
    if (!m) return null;
    let v = parseFloat(m[1].replace(/,/g, ''));
    if (/^[Kk]$/.test(m[2] || '')) v *= 1000;
    if (/^[Mm]$/.test(m[2] || '')) v *= 1000000;
    return v;
  };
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
  const STOP = /^(back|lay|matched|suspend|suspended|no|yes|all|fancy|ball by ball|khadda|lottery|odd-?even|score|in play|in-play|cricket|premium cricket|rules)$/i;
  const TAB_WORD = /^(all|fancy|ball by ball|khadda|lottery|odd-?even|no|yes|premium cricket)$/i;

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
  // tokens mean that side is suspended.
  function parseOddsRows(sec, knownNames, withAmounts) {
    const rows = [];
    const tryName = (name) => {
      const idx = sec.findIndex((l) => l === name);
      if (idx < 0) return false;
      const toks = [];
      let lastJ = idx;
      for (let j = idx + 1; j < sec.length && toks.length < 4; j += 1) {
        const t = sec[j];
        // "Suspend" is BOTH a UI label and a real cell value — check it
        // BEFORE the STOP skip, or suspended rows are never parsed.
        if (/^Suspend$/i.test(t)) { toks.push(t); lastJ = j; continue; }
        if (STOP.test(t)) continue;
        if (isNumTok(t)) { toks.push(t); lastJ = j; continue; }
        break;
      }
      if (toks.length < 2) return false;
      const suspended = /^Suspend$/i.test(toks[0]);
      let back = null;
      let lay = null;
      if (suspended) {
        back = null; lay = null;
      } else if (withAmounts && toks.length >= 4) {
        back = { price: numVal(toks[0]), amount: toks[1] };
        lay = { price: numVal(toks[2]), amount: toks[3] };
      } else if (withAmounts && toks.length === 3) {
        back = { price: numVal(toks[0]), amount: toks[1] };
        lay = { price: numVal(toks[2]), amount: null };
      } else {
        back = { price: numVal(toks[0]), amount: null };
        lay = { price: numVal(toks[1]), amount: null };
      }
      rows.push({ team: name, back, lay, suspended, _idx: idx });
      return true;
    };
    for (const n of knownNames) tryName(n);
    if (rows.length > 0) {
      // Rows must follow TABLE order, not known-name order (the win-%
      // bar lists teams in a different order than the odds table).
      rows.sort((a, b) => a._idx - b._idx);
      for (const r of rows) delete r._idx;
      return rows;
    }
    // Fallback: any name-like line followed by >= 2 numeric tokens.
    for (let i = 0; i < sec.length; i += 1) {
      const line = sec[i];
      if (isNumTok(line) || STOP.test(line) || line.length < 3 || line.length > 45) continue;
      if (!/^[A-Za-z]/.test(line)) continue;
      if (rows.some((r) => r.team === line)) continue;
      if (tryName(line)) i += 4;
    }
    // Fallback scans in section order already; just strip the sort key.
    for (const r of rows) delete r._idx;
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
  if (fyIdx >= 0) {
    const sec = lines.slice(fyIdx);
    for (let i = 1; i < sec.length; i += 1) {
      const line = sec[i];
      if (TAB_WORD.test(line)) continue;
      if (/^Result:/i.test(line)) {
        if (out.fancy.length > 0) {
          out.fancy[out.fancy.length - 1].result = line.replace(/^Result:\s*/i, '').trim();
        }
        continue;
      }
      if (isNumTok(line) || STOP.test(line) || line.length < 3) continue;
      // Look ahead for exactly 4 number-ish tokens (allowing "—").
      const toks = [];
      let lastJ = i;
      for (let j = i + 1; j < sec.length && toks.length < 4; j += 1) {
        const t = sec[j];
        if (isNumTok(t) || t === '—' || t === '-') { toks.push(t); lastJ = j; continue; }
        if (TAB_WORD.test(t) || /^Result:/i.test(t)) continue;
        break;
      }
      if (toks.length === 4) {
        const dash = (t) => (t === '—' || t === '-' ? null : t);
        out.fancy.push({
          name: line,
          no: { price: numVal(toks[0]), amount: dash(toks[1]) },
          yes: { price: numVal(toks[2]), amount: dash(toks[3]) },
          result: null,
        });
        i = lastJ;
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
// home/away. A bare "Draw" is also generic here: it is the middle row of
// a football 3-way market, never home or away.
const GENERIC_SELECTION = /^(over|under|yes|no|draw|tie|odd|even)(\s+.*)?$/i;

// Sport inference — a Node-side mirror of the backend's inferSport()
// (backend/server/index.js). Same lists, same order, same rules, so the
// scraper and the backend agree when the list page gives no sport
// section: tennis = "Surname, First" comma names; football = known
// competition or known club; cricket = format/competition keyword or
// known team; anything ambiguous -> 'other', never a guess.
// KEEP IN SYNC with the backend copy when either list changes.
const SPORTS = ['cricket', 'football', 'tennis', 'other'];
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
  const commas = (hasCommaName(home) ? 1 : 0) + (hasCommaName(away) ? 1 : 0);
  if (commas >= 2) return 'tennis';
  if (commas === 1 && /atp|wta|challenger|\bitf\b|tennis|grand slam|\bopen\b/i.test(leagueTitle)) return 'tennis';
  if (/serie\s*[ab]?|premier league|la liga|bundesliga|ligue\s*1|champions league|europa|fa cup|copa del rey|eredivisie|primeira liga/i.test(leagueTitle)) return 'football';
  if (nameMatches(home, FOOTBALL_CLUBS) || nameMatches(away, FOOTBALL_CLUBS)) return 'football';
  if (/trophy|\bcup\b|\btest\b|\bodi\b|t20|ipl|\bbbl\b|\bpsl\b|hundred|shield|championship|super smash|big bash/i.test(leagueTitle)) return 'cricket';
  if (nameMatches(home, CRICKET_TEAMS) || nameMatches(away, CRICKET_TEAMS)) return 'cricket';
  return 'other';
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

  const data = {
    source: 'wbhbhks5x3.xyz',
    matchKey,
    home,
    away,
    sport, // 'cricket' | 'football' | 'tennis' | 'other' — list section, else inferred (v1.2.2)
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
    throw new Error('no market data found in page DOM — headings may have changed');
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

// Read the In-Play list tab. Returns { links, idx } where idx is the
// candidate index that was read. Probes candidates in order until one
// yields fullMarket links; the working one is then remembered.
async function readListLinks() {
  await ensureBrowser();
  const tab = await ensureListPage();
  const idx = activeListIndex >= 0 ? activeListIndex : listProbeIndex % INPLAY_URLS.length;
  const target = INPLAY_URLS[idx];
  try {
    if (tab.url() !== target) {
      await tab.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } else {
      await tab.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
  } catch (err) {
    throw new Error(`list page navigation failed (${target}): ${err.message}`);
  }
  // The SPA needs a moment to render the list after navigation.
  await new Promise((r) => setTimeout(r, 3000));
  const links = await tab.evaluate(extractMatchLinks);
  return { links, idx };
}

// Discovery cycle: re-read the In-Play list, open tabs for newly live
// matches, close tabs for matches that finished/disappeared. A FAILED
// list read never closes anything — the tabs keep scraping.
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
  const { links, idx } = result;

  if (links.length === 0) {
    if (activeListIndex >= 0) {
      console.log('[scraper] In-Play list page returned no matches — re-probing candidates');
      listProbeIndex = activeListIndex + 1;
      activeListIndex = -1;
    } else {
      listProbeIndex = idx + 1;
    }
    lastDiscoveredCount = 0;
    emptyListStreak += 1;
    // Nothing live for a while (e.g. end of the night): close finished
    // match tabs, but keep the seed match as the single-match fallback.
    if (emptyListStreak >= 3) {
      for (const [eventId, entry] of [...matchTabs.entries()]) {
        if (!entry.isSeed) await closeMatchTab(eventId, 'no live matches on list');
      }
      emptyListStreak = 0;
    }
    return;
  }
  emptyListStreak = 0;

  if (activeListIndex < 0) {
    activeListIndex = idx;
    console.log(`[scraper] In-Play list found at ${INPLAY_URLS[idx]} (${links.length} matches)`);
  }
  lastDiscoveredCount = links.length;

  // Open tabs for newly live matches (batches of 3 so boot stays quick).
  const fresh = links.filter((l) => !matchTabs.has(l.eventId));
  for (let i = 0; i < fresh.length; i += 3) {
    await Promise.allSettled(
      fresh.slice(i, i + 3).map((l) => openMatchTab(l.url, { title: l.title, sport: l.sport }))
    );
  }
  // A match already open (e.g. the seed) can gain a sport when the list
  // finally shows its section — 'other' only ever upgrades, never back.
  for (const l of links) {
    const ex = matchTabs.get(l.eventId);
    if (ex && (!ex.sport || ex.sport === 'other') && l.sport && l.sport !== 'other') {
      ex.sport = l.sport;
    }
  }
  // Close tabs for matches that finished / disappeared from the list.
  const seen = new Set(links.map((l) => l.eventId));
  for (const [eventId] of [...matchTabs.entries()]) {
    if (!seen.has(eventId)) {
      await closeMatchTab(eventId, 'no longer on In-Play list');
    }
  }
  console.log(`[scraper] discovery: ${links.length} live on list, ${matchTabs.size} tabs open`);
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
      status: e.status,
      stale: true,
      ageMs: null,
      sectionsFound: null,
      notes: ['no snapshot yet — tab still loading'],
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
    _setBrowser: (b) => { browser = b; },
  };
}
