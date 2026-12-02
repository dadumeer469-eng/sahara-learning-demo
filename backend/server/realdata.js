'use strict';
// ===========================================================================
// REAL CRICKET DATA — CREX (crex.com) live-score feed, wired into the
// backend.
//
// *** SCOPE (unchanged): VIRTUAL PLAY CREDITS ONLY. ***
// The feed supplies real fixtures, real live scores and real results.
// It contains NO odds — every price shown for a real match is computed by
// OUR OWN odds model below. No bookmaker data is
// fetched, copied or implied anywhere in this file. Never present Crex as
// an odds source: it is a live-score site, scores/fixtures only.
//
// Source (verified 2026-11-30, no API key, no login — the same calls the
// public crex.com website makes from the browser):
//   POST https://api.goscorer.com/api/v4/getTopMatches
//     headers: Content-Type: application/json, cc: IN, platform: crex-web
//     body: {"cc":"IN"}
//     -> {"<matchKey>": {b, c, d, e, f, fo, g, h, i, j, k, l, m, n, q, res,
//         ti, v, ...}, ...} — the "top matches" list (live + upcoming +
//         recent results, ~20). NOTE: the `platform: crex-web` header is
//         what unlocks the full list; without it the endpoint returns only
//         7 matches. v1/v2/v3 return identical data (the site picks one at
//         random); v4 is used deterministically here.
//   POST https://oc.crickapi.com/mapping/getHomeMapData
//     headers: Content-Type: application/json, type: home
//     body: {"p":[playerKeys],"s":[seriesKeys],"u":[],"v":[venueKeys],
//            "t":[teamKeys],"lc":"en"}
//     -> {t:[{f_key, n, sn, ...}], s:[...], v:[...], p:[{f_key, n}], u:[]}
//     — resolves the compact team/series/venue keys in the top-matches
//     payload to names, and (slice 3) the SV3 player keys to names.
//     Only keys not already cached are requested, like the site does
//     with localStorage.
//   GET https://api.goscorer.com/api/v3/getSV3?key=<matchKey>
//     (slice 3) — live detail for ONE live match: batsmen at the crease
//     (p/q/s), current bowler (b/c), recent overs ball-by-ball (rb),
//     Test session + overs-left-today (w), Test day number (numDays).
//     See parseCrexSV3 for the verified field map. One request per live
//     match per poll; a failure never fails the poll.
//
// FLAG VERDICT (CORRECTED 1 Dec 2026 — owner order "flag lagao jaise
// crex me hai"): NO keyless Crex endpoint returns a flag image URL per
// team — getTopMatches / getLiveMatches / getSV3 / getSC4 carry no flag
// field, and the mapping endpoint returns team colours only ({cc, uc,
// dc}). BUT the flag image itself is real and verifiable: Crex's own
// client builds flag URLs as cricketvectors.akamaized.net/Teams/
// <team-fkey>.png, where <team-fkey> is the live team key from the
// top-matches payload (raw.b / raw.c). Verified live 1 Dec 2026 with
// real fetches: "O" -> HTTP 200, the real India flag; "R" -> HTTP 200,
// the real New Zealand flag; "M3"/"M6" -> 200, the real ADKR/MIE
// logos. So this module exposes the team f_keys verbatim as
// homeFlagKey/awayFlagKey (live Crex data, never hardcoded, never
// guessed) and the frontend builds the image URL from Crex's own CDN
// pattern. A team with no key gets NO flag (team code only) — never a
// placeholder, never a wrong flag. The `fi` field on some getLiveMatches
// entries is a per-match FanCode broadcaster logo
// (cricketvectors.akamaized.net/cFancode/…), NOT a team flag.
// Also unsourcable: the gold "Ball" label (a Crex UI affordance, not a
// data field). Sourced via SV3: batsmen, bowler, ball-by-ball, session
// (S1), overs-left-today, day number. The SV3 `R` field (Crex's own
// win-%/odds ranges) is NEVER read — rates come only from the
// reference-site scraper.
//
// Field map (reverse-engineered from the site's own client code and
// verified against its server-rendered data — see research/
// crex-topmatches-sample.json + crex-mapping-sample.json):
//   b/c      team keys (team1/team2) — resolved via the mapping call.
//   q        series key (leading "^" stripped) — league name.
//   v        venue key — venue name.
//   ti       start time, epoch ms.
//   n        status+format code: l = n<12 ? floor(n/4) : floor((n%12)/4);
//            0 = upcoming, 1 = live, 2 = finished. Format: n<12 and
//            n%4 = 0 T20 / 1 ODI / 2 TEST / 3 T10 (100B if hb==1);
//            n>=12 is always TEST (multi-day).
//   d        innings phase (odd = team1 batting in the latest innings,
//            even = team2 batting) — informational only here.
//   j/k/l/m  innings scores in chronological order, "runs/wkts(overs"
//            — "!" prefix = declared innings. j = team1 1st, k = team2
//            1st, l = team1 2nd, m = team2 2nd (the site's own display
//            attributes them this way).
//            LIMIT (honest): a follow-on 3rd innings is by the same team
//            as the 2nd, so in a follow-on Test the 3rd/4th innings are
//            misattributed — exactly as the Crex site itself displays
//            them. Settlement is unaffected (the winner comes from the
//            result text), but the Test win-probability model can skew
//            for those rare matches.
//   res      result/status text ("Stumps", "INDW-A won by 69 runs").
//   a        status token: "$l" = Stumps, "$q" = Abandoned, ... (see
//            CREX_STATUS_TEXT); "^0/^1" = team1 opt to bat/bowl,
//            "^2/^3" = team2 opt to bat/bowl; "&..." = undecodable
//            token, ignored. The raw `w` (winner key) is always null in
//            the live feed, so the winner is classified from `res`.
//   e        match number in the series ("113" -> "113th T20"); "^..."
//            for named matches (Final, Knockout) — matchDesc left null.
//
// Polling discipline: ONE top-matches fetch every 30 s, plus a mapping
// fetch only when new team/series/venue keys appear (usually cached, so
// usually just the one request). A failed/odd payload never crashes the
// server (the last good state simply stays in the DB).
//
// History: the poller previously used Cricbuzz's unofficial /api/home
// endpoint (owner order 2026-11-30 20:16 PKT: "Cricbuz se na lana data,
// crex se lena"). The Cricbuzz parser is gone; the odds model, fancy
// markets, ingest and settlement logic are unchanged.
// ===========================================================================

const TOP_MATCHES_URL = 'https://api.goscorer.com/api/v4/getTopMatches';
const MAPPING_URL = 'https://oc.crickapi.com/mapping/getHomeMapData';
// Live-detail endpoint (the site's own match page calls this, see
// chunk 5 `getMatchsV3PHP` / `fetchSv3`): GET, key = the match key
// from the top-matches payload ("12JN"). No key, no login — the same
// call the public crex.com website makes from the browser. One request
// per LIVE match per poll (usually 1–3); failures never fail the poll.
const SV3_URL = 'https://api.goscorer.com/api/v3/getSV3';
const FEED_URL = TOP_MATCHES_URL;
// 10 s poll (was 30 s) — owner-measured 1 Dec 2026: at 30 s our site ran
// 1-2 balls behind the reference site (Crex moved a ball inside one poll
// window, and the frontend's own 30 s poll added a second window). The
// feed's SV3 detail updates ball-by-ball, so the old "feed refreshes on
// roughly a 30 s cadence" assumption was wrong. A full poll is cheap —
// 1 top-matches POST + 1 SV3 GET per live match + mapping only for
// uncached keys; ingest writes in-memory only, Firestore only on settlement
// — so 10 s costs ~3x the requests of 30 s and no extra Firestore writes.
// Floor 5 s: faster than that would only re-read the same SV3 payload
// between balls (a ball takes ~25-40 s in any format).
const POLL_MS = Math.max(5000, Number(process.env.SAHARA_REAL_POLL_MS || 10000));
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/120.0 Safari/537.36';
// The crex-web platform header is what unlocks the full top-matches list
// (without it the endpoint returns only 7 matches); cc: IN is the body
// and header the site's own client sends.
const CREX_HEADERS = {
  'User-Agent': USER_AGENT,
  Accept: 'application/json',
  'Content-Type': 'application/json',
  cc: 'IN',
  platform: 'crex-web',
};

const nowIso = () => new Date().toISOString();
const logistic = (x) => 1 / (1 + Math.exp(-x));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// Same wickets-in-hand discount as the simulated engine (live.js).
const wicketFactor = (wktsLeft) => 0.55 + 0.45 * (wktsLeft / 10);
// Decimal odds from a probability, with the flat 5% margin.
const toOdds = (p) => clamp(Math.round((0.95 / clamp(p, 0.001, 0.999)) * 100) / 100, 1.01, 501);

// Cricket overs notation -> legal balls. Crex writes overs as
// "overs.balls" (8.2 = 8 overs 2 balls = 50 balls; a completed T20 innings
// can appear as 19.6 = 120 balls). Never do decimal maths on the raw value.
function oversToBalls(overs) {
  const o = Number(overs) || 0;
  const whole = Math.floor(o);
  return whole * 6 + Math.round((o - whole) * 10);
}

// ------------------------------------------------------- PKT date helpers
// The listing gate (GET /sports/events) and the Test day number are
// computed on the ASIA/KARACHI calendar date — never the server's local
// date (the server runs in UTC on Railway; the owner and the matches
// are on Pakistan time).
const PKT_TZ = 'Asia/Karachi';
const pktDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: PKT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});
// 'YYYY-MM-DD' in Asia/Karachi for the given instant.
function pktDateString(date) {
  return pktDateFmt.format(date instanceof Date ? date : new Date(date));
}
function pktTodayString() { return pktDateString(new Date()); }
// True when the ISO instant falls on today's PKT calendar date.
function isTodayPkt(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return false;
  return pktDateString(new Date(ms)) === pktTodayString();
}
// PKT calendar day of a multi-day match: day 1 is the PKT date the
// match started on. Pure date arithmetic — no rest-day handling exists
// in the Crex feed, so a Test with a rest day reads one day high.
function pktDayNumber(startIso, now = new Date()) {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return null;
  const startDay = Date.parse(`${pktDateString(new Date(startMs))}T00:00:00Z`);
  const today = Date.parse(`${pktDateString(now)}T00:00:00Z`);
  return Math.floor((today - startDay) / 86400000) + 1;
}

// ------------------------------------------------------------------ parsing
// Status + format from the Crex `n` code (the site's own client derives
// them exactly this way). Returns 'upcoming' when `n` is missing.
function statusFromN(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return null;
  const l = num < 12 ? Math.floor(num / 4) : Math.floor((num % 12) / 4);
  return l === 1 ? 'live' : l === 2 ? 'finished' : 'upcoming';
}

function formatFromN(n, hb) {
  const num = Number(n);
  if (!Number.isFinite(num)) return null;
  if (num >= 12) return 'TEST';
  const g = num % 4;
  if (g === 0) return 'T20';
  if (g === 1) return 'ODI';
  if (g === 2) return 'TEST';
  return hb === 1 ? '100B' : 'T10';
}

// Fallback format from the raw `fo` string when `n` is missing.
function formatFromFo(fo) {
  const f = String(fo || '');
  if (/t10/i.test(f)) return 'T10';
  if (/t20|twenty20/i.test(f)) return 'T20';
  if (/odi|one day|list ?a/i.test(f)) return 'ODI';
  if (/test|first class/i.test(f)) return 'TEST';
  return 'T20';
}

// One innings score string ("356/10(116.3", "!307/5(75.0" — "!" =
// declared) -> {runs, wickets, overs, isDeclared}, or null.
function parseCrexScore(str) {
  if (typeof str !== 'string') return null;
  const m = /^\s*(!?)\s*(\d+)(?:\/(\d+))?(?:\(([\d.]+))?\s*$/.exec(str);
  if (!m) return null;
  return {
    runs: Number(m[2]),
    wickets: m[3] === undefined ? 0 : Number(m[3]),
    overs: m[4] === undefined ? 0 : Number(m[4]),
    isDeclared: m[1] === '!',
  };
}

// Crex `$x` status tokens (the site's own client maps them this way).
const CREX_STATUS_TEXT = {
  $a: 'Innings Break', $b: 'Drinks Break', $c: 'Lunch Break', $d: 'Tea Break',
  $e: 'Break', $f: 'Rain Delay', $g: 'Low Light Delay', $h: 'Match Paused',
  $i: 'Cancelled due to rain', $j: 'Cancelled due to low lights',
  $k: 'Match Cancelled', $l: 'Stumps', $m: 'Timeout', $n: 'Match Drawn',
  $o: 'Super Over', $p: 'Match Tied', $q: 'Abandoned', $r: 'Rescheduled',
  $s: 'Toss delay', $t: 'Toss delayed due to rain',
  $u: 'Toss delayed due to bad weather', $v: 'Toss delayed due to low light',
  $w: 'Toss delayed due to wet outfield', $x: 'No Result',
};

// Status text for one match: the feed's own `res` first, then the `a`
// token decoded ($-codes, ^-toss codes), then a plain derivation so the
// field is never an undecodable "&..." token. `battingShort`/`battingScore`
// are used only for the live fallback.
function decodeStatusText(raw, res, homeShort, awayShort, status, battingShort, battingScore) {
  const r = typeof res === 'string' ? res.trim() : '';
  if (r) return r;
  const a = typeof raw === 'string' ? raw.trim() : '';
  if (!a) return liveFallback();
  if (a[0] === '$') return CREX_STATUS_TEXT[a] || a;
  if (a === '^0') return `${homeShort || 'Team 1'} opt to bat`;
  if (a === '^1') return `${homeShort || 'Team 1'} opt to bowl`;
  if (a === '^2') return `${awayShort || 'Team 2'} opt to bat`;
  if (a === '^3') return `${awayShort || 'Team 2'} opt to bowl`;
  if (a[0] === '&') return liveFallback(); // undecodable token — never surface it
  return a; // already plain text (e.g. a toss note)
  function liveFallback() {
    if (status === 'live' && battingScore) return `${battingShort} ${battingScore}`;
    if (status === 'live') return 'Live';
    return '';
  }
}

const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

// Normalise a mapping payload into lookup Maps. Accepts the raw API
// shape ({t:[{f_key,n,sn}], s:[...], v:[...]}) or Maps of the same
// entries (the poller's cache) — one code path for production and tests.
function mappingLookups(mapping) {
  const toMap = (entries) => {
    const map = new Map();
    if (entries instanceof Map) {
      for (const [k, v] of entries) map.set(k, v);
    } else if (Array.isArray(entries)) {
      for (const e of entries) {
        if (e && e.f_key) map.set(e.f_key, e);
      }
    }
    return map;
  };
  const m = mapping && typeof mapping === 'object' ? mapping : {};
  return { t: toMap(m.t), s: toMap(m.s), v: toMap(m.v), p: toMap(m.p) };
}

// Score-card fields for one parsed match — pure arithmetic on the live
// Crex innings data (gap-analysis §14). Anything not derivable is null,
// never guessed. Batsmen, bowler, ball-by-ball, session and overs-left
// are NOT computed here — they come from the SV3 live-detail payload
// (parseCrexSV3 below), never from this feed.
//   crr          current innings run rate (runs / overs, 2dp)
//   target       runs the chasing side must reach (Tests + limited-overs
//                chases); the eventual target during a Test 3rd innings
//   needsRuns    target − current runs, once the chase has started
//   dayNumber    PKT calendar day of the match (1 = start date)
//   inningsLabel "1st Inn" / "2nd Inn" for the team currently batting
//   overNumber   current over (1-based) of the innings in progress
// Verified against the live NZ vs India Test (1 Dec 03:45 PKT):
// 148/1 (62.1) -> crr 2.37, target 418, needs 270, over 63.
function computeScoreFields({ format, startMs, parsedInns, latest }) {
  const fields = {
    crr: null, target: null, needsRuns: null,
    dayNumber: null, inningsLabel: null, overNumber: null,
  };
  fields.dayNumber = Number.isFinite(startMs)
    ? pktDayNumber(new Date(startMs).toISOString()) : null;
  if (!latest) return fields;
  const balls = oversToBalls(latest.overs);
  fields.overNumber = Math.floor(balls / 6) + 1;
  fields.crr = balls > 0
    ? Math.round((latest.runs / (balls / 6)) * 100) / 100 : null;
  fields.inningsLabel = latest.inningsId <= 2 ? '1st Inn' : '2nd Inn';
  const [first, second, third, fourth] = parsedInns;
  const isTest = /TEST/i.test(format || '');
  if (fourth && first && second && third) {
    // 4th innings: the chasing side's target is set.
    fields.target = (first.runs + third.runs) - second.runs + 1;
    fields.needsRuns = fields.target - fourth.runs;
  } else if (third && first && second && isTest) {
    // 3rd innings (Test): the eventual target is known, but the chase
    // has not started, so there is no "needs" figure yet.
    fields.target = (first.runs + third.runs) - second.runs + 1;
    fields.needsRuns = null;
  } else if (second && first && !isTest) {
    // Limited-overs chase in progress.
    fields.target = first.runs + 1;
    fields.needsRuns = fields.target - second.runs;
  }
  return fields;
}

// -------------------------------------------------- SV3 live detail
// Parse the Crex live-detail payload for ONE live match:
//   GET https://api.goscorer.com/api/v3/getSV3?key=<matchKey>
// (the site's own match page fetches this — chunk 5 `fetchSv3` —
// alongside getTopMatches). `playerNames` is the mapping lookup Map
// (f_key -> {n}) so keys become names; a key with no name is OMITTED,
// never shown as a bare key. `opts.currentBalls` = legal balls in the
// innings in progress (from the top-matches parse); `opts.isTest` gates
// the Test-only fields (session, overs-left-today).
//
// Field map — reverse-engineered from the site's own client code
// (chunk 18 `parseScoreBoard2` / the live-data parser) and VERIFIED
// against the live NZ vs India Test on 1 Dec 2026 (~04:30 PKT) and
// Crex's own server-rendered match page for the same minute
// (Rahul 62(185), Padikkal 59(156)*, Jamieson 0-28 (14.4), over 66):
//   p  "strikerKey.nonStrikerKey" — batsmen at the crease
//      ("EI.AK" = Padikkal.Rahul)
//   q  striker figures "runs.balls*" ("59.156*" = Padikkal 59(156)*)
//   s  non-striker figures "runs.balls" ("62.185" = Rahul 62(185))
//   b  current bowler key ("13F" = Jamieson)
//   c  current bowler figures "runs.balls.wkts[.?.?]" — ONLY the first
//      three numbers are decoded ("28.88.0.73" = 0-28 in 88 balls);
//      the 4th number's meaning is unverified, so it is never surfaced.
//   rb recent overs, chronological: [{b:[{bf,d,t,u}], bt, i, o, r, ts}]
//      o = over number, i = 0-based innings index, r = runs in the over,
//      ts = "runs/wkts" after the over, u = runs off the ball, verbatim
//      ("0","1","4","6","W",...). Verified: over 66, 4 balls, all "0".
//   w  "session/…/dayBalls/declared1/declared2/declared3/declared4"
//      (chunk 18: sn = w[0]; tod = (6*w[2] − ballsInCurrentInnings)
//      in overs.balls notation). Verified arithmetically against the
//      owner's 1 Dec screenshot: w "1/3/142/…", 62.2 ov (374 balls) ->
//      6*142−374 = 478 balls = "79.4" overs left today, exactly as shown.
//      w[3..6] are the per-innings declared flags (w[5]=1 here: NZ 2nd
//      innings declared — matches the "!" in top-matches `l`).
//   numDays  Test day number, direct from Crex (handles rest days — the
//      PKT-date arithmetic in computeScoreFields cannot). Verified: 5.
//   D  completed overs in the innings in progress (65).
//
// DELIBERATELY NOT USED (never a rate, never guessed):
//   R  Crex's own win-%/odds ranges ("60-70,36-38,1.04-1.05") — rates
//      come ONLY from the reference-site scraper. Never read.
//   M, S, x, g, F, i, t, A, L, Z, e, f, h, ca, cb, ... — opaque or
//      unverified; ignored.
//   FLAG: no SV3 field carries a flag image URL, and no other probed
//      Crex endpoint does either (see the file header) — there is no
//      flagUrl anywhere in this module, by design.
// Returns null when the payload carries nothing usable.
function parseCrexSV3(raw, playerNames, opts = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const names = playerNames instanceof Map ? playerNames : new Map();
  const nameOf = (key) => {
    const e = names.get(key);
    return e && typeof e.n === 'string' && e.n ? e.n : null;
  };
  // "runs.balls" with an optional trailing "*" (striker on strike).
  const parseRunsBalls = (s) => {
    if (typeof s !== 'string') return null;
    const m = /^(\d+)\.(\d+)\*?$/.exec(s.trim());
    if (!m) return null;
    return { runs: Number(m[1]), balls: Number(m[2]) };
  };
  const detail = {
    batsmen: [], bowler: null, balls: [],
    session: null, oversLeftToday: null, dayNumber: null,
  };
  // Batsmen at the crease.
  if (typeof raw.p === 'string') {
    const keys = raw.p.split('.');
    const figs = [parseRunsBalls(raw.q), parseRunsBalls(raw.s)];
    keys.slice(0, 2).forEach((key, idx) => {
      if (!key) return;
      const name = nameOf(key);
      if (!name) return;
      const f = figs[idx];
      detail.batsmen.push({
        key, name,
        runs: f ? f.runs : null, balls: f ? f.balls : null,
        onStrike: idx === 0,
      });
    });
  }
  // Current bowler (+ figures when they parse).
  if (typeof raw.b === 'string' && raw.b) {
    const name = nameOf(raw.b);
    if (name) {
      let figures = null;
      if (typeof raw.c === 'string') {
        const parts = raw.c.split('.').map(Number);
        if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
          const balls = parts[1];
          figures = {
            runs: parts[0], balls, wickets: parts[2],
            overs: `${Math.floor(balls / 6)}.${balls % 6}`,
          };
        }
      }
      detail.bowler = {
        key: raw.b, name,
        runs: figures ? figures.runs : null,
        balls: figures ? figures.balls : null,
        wickets: figures ? figures.wickets : null,
        overs: figures ? figures.overs : null,
      };
    }
  }
  // Ball-by-ball: recent overs, in source (chronological) order.
  if (Array.isArray(raw.rb)) {
    for (const over of raw.rb) {
      if (!over || typeof over !== 'object') continue;
      const overNo = Number(over.o);
      if (!Number.isFinite(overNo) || !Array.isArray(over.b)) continue;
      const balls = [];
      for (const ball of over.b) {
        if (ball && ball.u !== undefined && ball.u !== null) balls.push(String(ball.u));
      }
      detail.balls.push({
        over: overNo,
        inningsId: Number.isFinite(Number(over.i)) ? Number(over.i) + 1 : null,
        balls,
        runs: Number.isFinite(Number(over.r)) ? Number(over.r) : null,
        score: typeof over.ts === 'string' ? over.ts : null,
      });
    }
  }
  // Test session + overs left today (Crex's own client formula — see
  // the field map above). Gated to Tests: other formats have no sessions
  // and no 90-over day.
  if (opts.isTest && typeof raw.w === 'string') {
    const parts = raw.w.split('/');
    const session = Number(parts[0]);
    if (Number.isFinite(session) && session > 0) detail.session = Math.floor(session);
    const dayBalls = Number(parts[2]);
    const curBalls = Number(opts.currentBalls);
    if (Number.isFinite(dayBalls) && Number.isFinite(curBalls) && curBalls >= 0) {
      const left = 6 * dayBalls - curBalls;
      if (left >= 0) detail.oversLeftToday = `${Math.floor(left / 6)}.${left % 6}`;
    }
  }
  // Test day number, direct from Crex.
  const day = Number(raw.numDays);
  if (Number.isFinite(day) && day > 0) detail.dayNumber = Math.floor(day);
  if (!detail.batsmen.length && !detail.bowler && !detail.balls.length
    && detail.session === null && detail.oversLeftToday === null
    && detail.dayNumber === null) return null;
  return detail;
}

// Parse the Crex top-matches payload (+ resolved mapping) into the
// backend's internal match shape — the same shape the old Cricbuzz parser
// produced, so ingest/markets/settlement below are unchanged.
// `payload` = { topMatches, mapping }; topMatches is the raw object keyed
// by match key (an array is accepted too — the site's client handles both).
// Returns [] on anything unexpected — callers treat that as "no update".
// A match whose teams cannot be resolved is SKIPPED (a name must never be
// invented); an unresolvable series falls back to 'Cricket', venue to null.
function parseCrexTopMatches(payload) {
  const out = new Map();
  const top = payload && payload.topMatches;
  const lookups = mappingLookups(payload && payload.mapping);
  const entries = Array.isArray(top)
    ? top.map((e) => [e && e.f_key, e]).filter(([k]) => k)
    : (top && typeof top === 'object' ? Object.entries(top) : []);
  for (const [key, raw] of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const team1 = raw.b ? lookups.t.get(raw.b) : null;
    const team2 = raw.c ? lookups.t.get(raw.c) : null;
    if (!team1 || !team2 || !team1.n || !team2.n) continue;
    const home = team1.n;
    const away = team2.n;
    const homeShort = team1.sn || home;
    const awayShort = team2.sn || away;
    const seriesKey = typeof raw.q === 'string' ? raw.q.replace(/^\^/, '') : '';
    const series = seriesKey ? lookups.s.get(seriesKey) : null;
    const venue = raw.v ? lookups.v.get(raw.v) : null;
    const format = formatFromN(raw.n, raw.hb) || formatFromFo(raw.fo) || 'T20';
    let status = statusFromN(raw.n);
    if (!status) {
      // `n` missing: infer from what the feed does say.
      const resText = String(raw.res || '');
      status = /won by|drawn|abandoned|no result|tied/i.test(resText)
        ? 'finished' : (raw.j || raw.k ? 'live' : 'upcoming');
    }
    // Innings in chronological order; attributed team1/team2/team1/team2
    // (the site's own display attribution — see the header note on
    // follow-ons). inningsId 1..4 in match order.
    const innStrs = [raw.j, raw.k, raw.l, raw.m];
    const parsedInns = innStrs.map((s, idx) => {
      const p = parseCrexScore(s);
      return p ? { ...p, inningsId: idx + 1 } : null;
    });
    const team1Inns = [parsedInns[0], parsedInns[2]].filter(Boolean);
    const team2Inns = [parsedInns[1], parsedInns[3]].filter(Boolean);
    const latest = [...parsedInns].reverse().find(Boolean);
    const latestTeam = latest
      ? (latest.inningsId % 2 === 1 ? home : away)
      : null;
    const battingScore = latest
      ? `${latest.runs}/${latest.wickets} (${latest.overs})`
      : '';
    const eNum = /^\d+$/.test(String(raw.e || '')) ? Number(raw.e) : null;
    const startMs = Number(raw.ti);
    const statusText = decodeStatusText(
      raw.a, raw.res, homeShort, awayShort, status,
      latestTeam === home ? homeShort : awayShort, battingScore)
      || (status === 'upcoming' && Number.isFinite(startMs)
        ? `Starts ${new Date(startMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : '');
    // All innings, chronological, attributed team1/team2/team1/team2
    // (the site's own display attribution — see the header note on
    // follow-ons). Exposed as `innings` so the frontend can show BOTH
    // teams' innings instead of only the one in progress.
    const innings = parsedInns.filter(Boolean).map((p) => ({
      inningsId: p.inningsId,
      team: p.inningsId % 2 === 1 ? home : away,
      teamShort: p.inningsId % 2 === 1 ? homeShort : awayShort,
      runs: p.runs, wickets: p.wickets, overs: p.overs,
      label: p.inningsId <= 2 ? '1st Inn' : '2nd Inn',
      isDeclared: p.isDeclared,
    }));
    // Score-card fields (B-9): CRR, target/equation, day number,
    // innings label, over number — derived from live Crex data only.
    const scoreFields = computeScoreFields({ format, startMs, parsedInns, latest });
    // SV3 live detail (slice 3): batsmen, bowler, ball-by-ball, session,
    // overs-left-today, and the authoritative Test day number. Attached
    // by event id when the poller fetched it; null otherwise.
    const liveDetail = payload && payload.liveDetail
      ? (payload.liveDetail instanceof Map
        ? payload.liveDetail.get(`cbz-${key}`)
        : payload.liveDetail[`cbz-${key}`])
      : null;
    if (liveDetail && Number.isFinite(liveDetail.dayNumber)) {
      // Crex's own day count beats the PKT-date arithmetic (rest days).
      scoreFields.dayNumber = liveDetail.dayNumber;
    }
    const parsed = {
      sourceId: key,
      id: `cbz-${key}`,
      sport: 'cricket',
      league: (series && series.n) || 'Cricket',
      matchDesc: eNum !== null ? `${ordinal(eNum)} ${format}` : null,
      matchFormat: format,
      home, away,
      homeShort, awayShort,
      // Flag keys (1 Dec 2026): the Crex team f_keys (raw.b / raw.c) —
      // the same keys Crex's own client uses for its flag CDN pattern
      // (see the header verdict). Verbatim from the live payload.
      homeFlagKey: raw.b || null,
      awayFlagKey: raw.c || null,
      startTime: Number.isFinite(startMs)
        ? new Date(startMs).toISOString()
        : nowIso(),
      status,
      rawState: typeof raw.d === 'number' ? `d${raw.d}` : null,
      statusText,
      venue: (venue && venue.n) || null,
      ...scoreFields,
      innings,
      liveDetail: liveDetail || null,
      score: {
        team1: team1Inns,
        team2: team2Inns,
        battingTeam: latestTeam,
      },
    };
    out.set(parsed.id, parsed);
  }
  return [...out.values()];
}

// ------------------------------------------------------- outcome from status
// Crex states the result in free text (`res`): "Sri Lanka A won by 1 wkt",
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

// ------------------------------------------------------------- model odds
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
// feed quantifies — so it only nudges probabilities from the runs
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
// OUR OWN model below. The Crex feed contains no odds at all, only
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
// DATA LIMIT (honest): the Crex feed reports only the innings aggregate
// (runs/wickets/overs) every ~30 s — there is no ball-by-ball source in
// the top-matches payload.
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
async function advanceFancy({ db, changeBalance, settleLineBets }, evId, m, prevFancy, finished) {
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
  const settleOver = async (overNo, actual) => {
    const names = [`Current Over Runs (Over ${overNo})`, `Next Over Runs (Over ${overNo})`];
    if (settleLineBets) await settleLineBets(db, changeBalance, { id: evId }, names, actual);
    const line = F.lastLines[names[0]] ?? F.lastLines[names[1]];
    if (line !== undefined) recordSettled(names[0], 'currentOver', line, actual);
  };
  const settleInningsTotal = async (inn, actual) => {
    const name = `Innings Total (${inn.team})`;
    if (settleLineBets) await settleLineBets(db, changeBalance, { id: evId }, [name], actual);
    const line = F.lastLines[name];
    if (line !== undefined) recordSettled(name, 'inningsTotal', line, actual);
  };
  const settleFallOfWicket = async (inn, actual) => {
    // Guarded by fonwOpen: a wicket that also ends the innings reaches
    // this helper twice (wicket transition + innings close) — settle once.
    if (!F.fonwOpen) return;
    F.fonwOpen = false;
    const name = `Fall of Next Wicket (${inn.team})`;
    if (settleLineBets) await settleLineBets(db, changeBalance, { id: evId }, [name], actual);
    const line = F.lastLines[name];
    if (line !== undefined) recordSettled(name, 'fallOfNextWicket', line, actual);
  };
  const settleSession = async (inn, sessionOvers, actual) => {
    if (F.sessionsSettled.includes(sessionOvers)) return;
    F.sessionsSettled.push(sessionOvers);
    const name = `Session Runs — First ${sessionOvers} Overs (${inn.team})`;
    if (settleLineBets) await settleLineBets(db, changeBalance, { id: evId }, [name], actual);
    const line = F.lastLines[name];
    if (line !== undefined) recordSettled(name, 'session', line, actual);
  };
  const settleSessionsAtInningsEnd = async (inn) => {
    // A session the innings outlasted settles on its crossing value
    // (handled by the crossing check); one the innings truncated settles
    // on the final total — the runs actually scored inside the session.
    const balls = oversToBalls(inn.overs);
    for (const s of SESSION_OVERS) {
      if (F.sessionsSettled.includes(s)) continue;
      await settleSession(inn, s, balls >= s * 6 ? runsAtBall(F.obs, s * 6) : inn.runs);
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
      await settleOver(F.overNo, prevInn.runs - runsAtBall(F.obs, (F.overNo - 1) * 6));
      await settleInningsTotal(prevInn, prevInn.runs);
      await settleSessionsAtInningsEnd(prevInn);
      await settleFallOfWicket(prevInn, prevInn.wickets >= 10 ? prevInn.runs : null);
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
    await settleFallOfWicket(cur, cur.runs); // approx: runs at first sighting
    F.wickets = cur.wickets;
  }
  // Session boundary crossed since the last poll (same innings)?
  for (const s of SESSION_OVERS) {
    if (!F.sessionsSettled.includes(s) && curBalls >= s * 6) {
      await settleSession(cur, s, runsAtBall(F.obs, s * 6));
    }
  }
  // Over completed since the last poll (same innings)?
  const nowOver = overInProgress(fmt, cur);
  if (nowOver > F.overNo) {
    await settleOver(F.overNo, runsAtBall(F.obs, F.overNo * 6) - runsAtBall(F.obs, (F.overNo - 1) * 6));
    F.overNo = nowOver;
  }
  // Innings (and possibly the match) is over: close everything left.
  const inningsDone = finished || cur.wickets >= 10 || curBalls >= fmt.balls;
  if (inningsDone && !F.closed) {
    await settleOver(F.overNo, cur.runs - runsAtBall(F.obs, (F.overNo - 1) * 6));
    await settleInningsTotal(cur, cur.runs);
    await settleSessionsAtInningsEnd(cur);
    await settleFallOfWicket(cur, cur.wickets >= 10 ? cur.runs : null);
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
// Upsert parsed matches into the IN-MEMORY events mirror (liveStore)
// and settle finished ones. Returns counts. Pure live-data work — no
// Firestore writes anywhere in this path (owner's rule, 1 Dec 2026:
// SAVE-ONLY-ON-BET — no background polling writes; live data lives in
// memory only and is rebuilt from the Crex feed on every boot/poll).
// Settlement IS a bet-lifecycle write (bets/pairs/transactions in
// Firestore) and stays — a finished match settles exactly once, the first
// time the feed reports it complete; afterwards the mirror entry is
// locked as finished and skipped.
// `db` is only forwarded to the settle functions (which need it for
// the bet tables); it is never used for events here. Tests drive this
// with fabricated payloads through the exact production path.
async function ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload, settleLineBets }) {
  const matches = parseCrexTopMatches(payload);
  let upserted = 0;
  let settled = 0;
  for (const m of matches) {
    const existing = liveStore.getEvent(m.id);
    if (existing && existing.status === 'finished') continue; // locked/settled
    // Fancy-market state rides in the mirror entry between polls (was
    // the live_state blob in the events table).
    const isFinished = m.status === 'finished';
    const advanced = await advanceFancy(
      { db, changeBalance, settleLineBets }, m.id, m,
      existing ? liveStore._fancyFor(m.id) : null, isFinished);
    const markets = applyTrends(advanced.markets,
      existing ? JSON.stringify(existing.markets) : null);
    // Served-shape event (same fields eventRow() used to build from a
    // DB row). Rates: none here — the model odds in `markets` are
    // market STRUCTURE only; no scraped/model price is ever displayed
    // as a live rate or bet upon (see Market.tsx / F-2).
    const ev = {
      id: m.id, sport: m.sport, league: m.league, home: m.home, away: m.away,
      startTime: m.startTime, status: isFinished ? 'finished' : m.status,
      result: existing ? existing.result : null,
      markets,
      real: true, simulated: false, live: m.status === 'live',
      score: m.score, statusText: m.statusText, matchFormat: m.matchFormat,
      matchDesc: m.matchDesc, venue: m.venue,
      // Score-card fields (B-9) — computed in parseCrexTopMatches from
      // live Crex innings data; null when not derivable, never guessed.
      crr: m.crr ?? null,
      target: m.target ?? null,
      needsRuns: m.needsRuns ?? null,
      dayNumber: m.dayNumber ?? null,
      inningsLabel: m.inningsLabel ?? null,
      overNumber: m.overNumber ?? null,
      // All innings (slice 3) + SV3 live detail (batsmen, bowler,
      // ball-by-ball, session, overs-left-today) — null when absent.
      innings: Array.isArray(m.innings) ? m.innings : null,
      liveDetail: m.liveDetail && typeof m.liveDetail === 'object' ? m.liveDetail : null,
      // Flag keys — live Crex team f_keys (see parseCrexTopMatches).
      homeFlagKey: m.homeFlagKey ?? null,
      awayFlagKey: m.awayFlagKey ?? null,
    };
    liveStore.upsertEvent(ev, advanced.fancy);
    upserted += 1;
    if (!isFinished) continue;
    // First sighting of this match as Complete -> settle exactly once.
    const outcome = classifyOutcome(m.statusText, m.home, m.away, m.homeShort, m.awayShort);
    const resultBase = { real: true, score: m.score, statusText: m.statusText };
    const stored = liveStore.getEvent(m.id);
    if (outcome.type === 'winner') {
      // Awaited: the Firestore settle commits BEFORE markFinished
      // locks the mirror entry, so a failed settle retries next tick
      // (and the per-bet status guard makes the retry idempotent).
      settled += await settleEvent(db, changeBalance, stored, outcome.winner,
        { ...resultBase, winner: outcome.winner });
      liveStore.markFinished(m.id, { ...resultBase, winner: outcome.winner });
    } else if (outcome.type === 'void') {
      settled += await settleEventVoid(db, changeBalance, stored,
        { ...resultBase, winner: null, void: true, reason: outcome.reason });
      liveStore.markFinished(m.id, { ...resultBase, winner: null, void: true, reason: outcome.reason });
    } else {
      // Winner not parseable: finish the event but leave bets OPEN and say
      // so loudly — a human admin can resolve it later. Never guess.
      console.warn(`[realdata] ${m.id}: could not parse a winner from status `
        + `"${m.statusText}" — open bets left unsettled.`);
      liveStore.markFinished(m.id, { ...resultBase, winner: null, settlementPending: true });
    }
  }
  return { matches: matches.length, upserted, settled };
}

// ------------------------------------------------------------------ poller
// Fetch the Crex top-matches list (POST, cc/platform headers — see the
// file header for why both are needed), then resolve any team/series/
// venue keys not already in the cache via the mapping endpoint. A mapping
// failure never fails the poll outright: cached keys keep working, and
// only matches whose teams cannot be resolved are skipped by the parser.
async function fetchTopMatches(doFetch) {
  const res = await doFetch(TOP_MATCHES_URL, {
    method: 'POST',
    headers: CREX_HEADERS,
    body: JSON.stringify({ cc: 'IN' }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`top-matches HTTP ${res.status}`);
  const payload = await res.json();
  if (!payload || typeof payload !== 'object') {
    throw new Error('top-matches: unexpected payload');
  }
  return payload;
}

async function fetchMapping(doFetch, needed) {
  const res = await doFetch(MAPPING_URL, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      type: 'home',
    },
    body: JSON.stringify({
      // p = player keys (batsmen/bowler keys from SV3 live detail) —
      // the endpoint resolves them to names the same way it does teams.
      p: needed.p || [], s: needed.s, u: [], v: needed.v, t: needed.t, lc: 'en',
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`mapping HTTP ${res.status}`);
  return res.json();
}

// One SV3 live-detail fetch (GET, no key — see the SV3_URL note).
// Returns the parsed JSON, or throws; callers treat a throw as
// "no live detail for this match" and never fail the poll over it.
async function fetchSV3(doFetch, matchKey) {
  const res = await doFetch(`${SV3_URL}?key=${encodeURIComponent(matchKey)}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`sv3 HTTP ${res.status} for ${matchKey}`);
  const payload = await res.json();
  if (!payload || typeof payload !== 'object') throw new Error(`sv3: unexpected payload for ${matchKey}`);
  return payload;
}

// Player keys an SV3 payload references (batsmen, bowler, last bowlers,
// per-ball bowlers) — so the mapping fetch can resolve them to names.
function sv3PlayerKeys(raw) {
  const keys = new Set();
  if (!raw || typeof raw !== 'object') return keys;
  if (typeof raw.p === 'string') {
    for (const k of raw.p.split('.')) if (k) keys.add(k);
  }
  if (typeof raw.b === 'string' && raw.b) keys.add(raw.b);
  for (const f of ['y', 'z']) {
    if (typeof raw[f] === 'string') {
      const k = raw[f].split('.')[0];
      if (k) keys.add(k);
    }
  }
  if (Array.isArray(raw.rb)) {
    for (const o of raw.rb) {
      if (o && Array.isArray(o.b)) {
        for (const ball of o.b) {
          if (ball && typeof ball.bf === 'string' && ball.bf) keys.add(ball.bf);
        }
      }
    }
  }
  return keys;
}

// NOTE (live/Firestore split, 1 Dec 2026): the old pruneLegacyEvents()
// (DELETE from the events table) is gone — events live in the
// in-memory mirror now, which prunes itself by age (liveStore).
// Matches that drop out of the Crex top-20 simply stop being refreshed
// and age out of the mirror; finished matches are kept a week for
// reports/history.

function createRealDataPoller({ db, liveStore, changeBalance, settleEvent, settleEventVoid, settleLineBets, fetchImpl, onPoll, onLiveScore }) {
  const doFetch = fetchImpl || globalThis.fetch;
  let timer = null;
  let running = false;
  let inFlight = false;
  let lastOkAt = null;
  let lastError = null;
  let lastCounts = null;
  // Mapping cache (f_key -> entry), like the site's localStorage cache:
  // only keys never seen before are requested.
  const mapCache = { t: new Map(), s: new Map(), v: new Map(), p: new Map() };

// Score signature for the live-score diff: everything the ScoreCard
// renders for a live match. JSON of the served fields — cheap and exact;
// a new ball changes liveDetail.balls, a new run changes score.
function scoreSignature(ev) {
  return JSON.stringify([ev.score, ev.statusText, ev.innings, ev.liveDetail,
    ev.crr, ev.target, ev.needsRuns, ev.dayNumber, ev.inningsLabel, ev.overNumber]);
}

// Served-shape score payload for the WS 'score' message — the same fields
// the market page's ScoreCard reads from GET /sports/events/:id, so the
// frontend can apply it straight onto its event state with no refetch.
function scorePayload(ev) {
  return {
    eventId: ev.id, status: ev.status, score: ev.score, statusText: ev.statusText,
    innings: ev.innings ?? null, liveDetail: ev.liveDetail ?? null,
    crr: ev.crr ?? null, target: ev.target ?? null, needsRuns: ev.needsRuns ?? null,
    dayNumber: ev.dayNumber ?? null, inningsLabel: ev.inningsLabel ?? null,
    overNumber: ev.overNumber ?? null, updatedAt: ev._updatedAt ?? new Date().toISOString(),
  };
}

  async function pollOnce() {
    // OVERLAP GUARD: pollOnce is async now (a slow Firestore settle
    // can outlast the 10 s tick) but setInterval fires regardless — a
    // second tick must never run while the previous one is still in
    // flight, or two polls would ingest/settle the same feed snapshot
    // concurrently. Skipped ticks return ok:false + skipped:true.
    if (inFlight) return { ok: false, skipped: true, error: 'poll already in flight' };
    inFlight = true;
    try {
    try {
      const top = await fetchTopMatches(doFetch);
      const entries = Array.isArray(top)
        ? top.map((e) => [e && e.f_key, e]).filter(([k]) => k)
        : Object.entries(top);
      // SV3 live detail (slice 3): one GET per LIVE match, in parallel.
      // A single match's failure (or all of them) never fails the poll —
      // that match simply has no live detail this tick.
      const liveKeys = [];
      for (const [key, m] of entries) {
        if (key && m && typeof m === 'object' && statusFromN(m.n) === 'live') liveKeys.push(key);
      }
      const sv3Raw = new Map();
      if (liveKeys.length) {
        const settled = await Promise.allSettled(
          liveKeys.map(async (key) => [key, await fetchSV3(doFetch, key)]));
        for (const r of settled) {
          if (r.status === 'fulfilled') sv3Raw.set(r.value[0], r.value[1]);
          else console.error('[realdata] sv3 failed:', String((r.reason && r.reason.message) || r.reason));
        }
      }
      // Collect the mapping keys this poll needs that are not cached yet.
      const need = { t: new Set(), s: new Set(), v: new Set(), p: new Set() };
      for (const [, m] of entries) {
        if (!m || typeof m !== 'object') continue;
        if (m.b && !mapCache.t.has(m.b)) need.t.add(m.b);
        if (m.c && !mapCache.t.has(m.c)) need.t.add(m.c);
        if (typeof m.q === 'string') {
          const q = m.q.replace(/^\^/, '');
          if (q && !mapCache.s.has(q)) need.s.add(q);
        }
        if (m.v && !mapCache.v.has(m.v)) need.v.add(m.v);
      }
      for (const raw of sv3Raw.values()) {
        for (const k of sv3PlayerKeys(raw)) {
          if (!mapCache.p.has(k)) need.p.add(k);
        }
      }
      if (need.t.size || need.s.size || need.v.size || need.p.size) {
        const mapped = await fetchMapping(doFetch,
          { t: [...need.t], s: [...need.s], v: [...need.v], p: [...need.p] });
        for (const kind of ['t', 's', 'v', 'p']) {
          const list = mapped && Array.isArray(mapped[kind]) ? mapped[kind] : [];
          for (const e of list) {
            if (e && e.f_key) mapCache[kind].set(e.f_key, e);
          }
        }
      }
      const mapping = { t: mapCache.t, s: mapCache.s, v: mapCache.v, p: mapCache.p };
      // Parse the SV3 payloads against the resolved player names, keyed
      // by event id for the parse below. The current innings' ball count
      // (for overs-left-today) and the format come from the raw
      // top-matches entry — no second parse needed.
      const liveDetail = new Map();
      for (const [key, raw] of sv3Raw) {
        const entry = entries.find(([k]) => k === key);
        const m = entry ? entry[1] : null;
        if (!m) continue;
        const latestStr = [m.j, m.k, m.l, m.m].reverse().find(Boolean);
        const latestParsed = latestStr ? parseCrexScore(latestStr) : null;
        const format = formatFromN(m.n, m.hb) || formatFromFo(m.fo) || 'T20';
        const detail = parseCrexSV3(raw, mapCache.p, {
          currentBalls: latestParsed ? oversToBalls(latestParsed.overs) : null,
          isTest: /TEST/i.test(format),
        });
        if (detail) liveDetail.set(`cbz-${key}`, detail);
      }
      const parsed = parseCrexTopMatches({ topMatches: top, mapping, liveDetail });
      if (entries.length > 0 && parsed.length === 0) {
        // Non-empty feed but nothing parsed: a shape change (or a mapping
        // outage on first boot) — do NOT wipe the DB with an empty ingest.
        throw new Error('Crex parse: 0 matches parsed from a non-empty feed');
      }
      // BALL-BY-BALL LAG FIX (1 Dec 2026): snapshot the live scores
      // BEFORE ingest so the diff below can tell exactly which matches
      // moved (a new ball, a new run, a status change) in this tick.
      // Snapshot live AND finished matches: a match that finished in an
      // EARLIER tick must stay silent on later unchanged polls. (Bug
      // found live 1 Dec ~10:30: the before-map held live matches only,
      // so every already-finished match — NZ v India, etc. — looked
      // "changed" on every 10 s poll and re-broadcast its stale score
      // forever; the WS log showed the same 8 finished events every
      // poll with identical server timestamps.)
      const beforeScores = new Map();
      for (const ev of liveStore.allEvents()) {
        if (ev.status === 'live' || ev.status === 'finished') beforeScores.set(ev.id, scoreSignature(ev));
      }
      lastCounts = await ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid,
        payload: { topMatches: top, mapping, liveDetail }, settleLineBets });
      lastOkAt = nowIso();
      lastError = null;
      // Broadcast live-score changes the moment a poll sees them, so the
      // market page re-renders in ~1 s over the WebSocket instead of
      // discovering the new ball on its 30 s poll. Only changed matches
      // are sent (unchanged ticks send nothing); a match that just went
      // live or just finished is included, so the page never shows a
      // stale score. A failing hook must never break polling.
      if (onLiveScore) {
        try {
          const changed = [];
          for (const ev of liveStore.allEvents()) {
            if (ev.status !== 'live' && ev.status !== 'finished') continue;
            if (beforeScores.get(ev.id) !== scoreSignature(ev)) changed.push(scorePayload(ev));
          }
          if (changed.length) onLiveScore(changed);
        } catch (err) { console.error('[realdata] onLiveScore hook failed:', err.message); }
      }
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
    } finally {
      inFlight = false;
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
    status: () => ({
      running, lastOkAt, lastError, lastCounts, pollMs: POLL_MS,
      source: FEED_URL, mappingCached: mapCache.t.size + mapCache.s.size + mapCache.v.size + mapCache.p.size,
    }),
  };
}

module.exports = {
  createRealDataPoller,
  ingestPayload,
  parseCrexTopMatches,
  parseCrexSV3,
  sv3PlayerKeys,
  parseCrexScore,
  statusFromN,
  formatFromN,
  classifyOutcome,
  marketsForReal,
  advanceFancy,
  applyTrends,
  limitedOversWinProb,
  testWinProbs,
  oversToBalls,
  computeScoreFields,
  pktDateString,
  pktTodayString,
  isTodayPkt,
  pktDayNumber,
  FEED_URL,
  TOP_MATCHES_URL,
  MAPPING_URL,
  SV3_URL,
};
