# Real Cricket Data Source — Research Report

**Date of research:** Mon 2026-11-30, ~13:40–13:55 PKT (Asia/Karachi)
**Environment:** this VM, plain `curl` HTTPS GET, browser User-Agent, zero-dependency constraint (no keys, no signups, no paid plans)
**Purpose:** real fixtures + live scores for the Sahara learning demo. Demo odds stay home-grown (our own model) — no bookmaker odds feed was looked for or is recommended.

---

## TL;DR — Recommendation

**Use Cricbuzz's unofficial public JSON endpoint `GET https://www.cricbuzz.com/api/home`** (keyless, HTTP 200, real data verified twice from this machine). It is the only tested source that delivers fixtures + genuine ball-by-ball live state + finished results in one clean JSON payload. Supplement fixtures from Cricbuzz schedule/series web pages (same JSON embedded in the HTML) when a wider window is needed. Poll at most once every 60 s.

Everything else tested is blocked, key-gated, or too sparse — details and exact test log below.

---

## Test log (every URL actually tried, real results)

| # | Source / URL | HTTP | Result |
|---|---|---|---|
| 1 | ESPNcricinfo consumer API `https://hs-consumer-api.espncricinfo.com/v1/pages/matches/current?lang=en&latest=true` | **403** | Akamai "Access Denied" page — datacenter IP blocked. Dead end from this machine. |
| 2 | CricAPI `https://api.cricapi.com/v1/currentMatches` (no key, then `?apikey=test`) | **000** | Connection failed both times (~0.8 s, no response). Also key-gated by design (see blockers). |
| 3 | TheSportsDB `https://www.thesportsdb.com/api/v1/json/3/livescore.php?s=Cricket` (old free key `3`) | **403** | "The old '3' Free Sports API key is permanently disabled, use test key 123". |
| 4 | TheSportsDB `…/json/123/livescore.php?s=Cricket` (test key `123`) | 200 | `{"livescore":null}` — API works, but **no live cricket data returned even while real matches were live**. |
| 5 | TheSportsDB `…/json/123/search_all_leagues.php?s=Cricket` | 200 | 5 cricket leagues (BBL 4461, BPL 5529, CPL 5176, Sheffield Shield 5530, Shpageeza 5534). |
| 6 | TheSportsDB `…/json/123/eventsnextleague.php?id=4461` (BBL) | 200 | Only **1** upcoming event (Renegades vs Scorchers, 2026-12-12). Sparse. |
| 7 | Sofascore `https://www.sofascore.com/api/v1/sport/cricket/events/live` | **403** | `{"error":{"code":403,"reason":"challenge"}}` — bot challenge, blocked. |
| 8 | ESPN site API `https://site.api.espn.com/apis/site/v2/sports/cricket/scoreboard` and `…/sports/cricket` | **404** | `{"code":404}` — no cricket scoreboard on this API. |
| 9 | Cricbuzz `https://www.cricbuzz.com/api/html/homepage-scag` | 200 | **0-byte empty body** — not usable. |
| 10 | Cricbuzz `https://www.cricbuzz.com/api/html/upcoming-matches` | 200 | **0-byte empty body** — not usable. |
| 11 | **Cricbuzz `https://www.cricbuzz.com/api/home`** | **200** | ✅ **Real JSON, 5.6 KB, 6 matches: live + preview + complete, full innings scores.** |
| 12 | Cricbuzz live-scores page `https://www.cricbuzz.com/cricket-match/live-scores` | 200 | 344 KB HTML with the same match JSON embedded (usable fallback). |
| 13 | Cricbuzz schedule page `https://www.cricbuzz.com/cricket-schedule/upcoming-series/international` | 200 | 363 KB HTML, embedded `matchesList` JSON — 29 unique matches, 26 Nov – 1 Dec window. |
| 14 | Cricbuzz series page `https://www.cricbuzz.com/cricket-series/12543/india-tour-of-new-zealand-2026/matches` | 200 | 296 KB HTML, embedded match JSON for the full series (results + the ongoing Test). |

Sample responses saved in this folder: `cricbuzz-home-sample.json`, `poll-t0.json`, `poll-t1.json` (update-frequency proof), `cricbuzz-livescores.html`, `cricbuzz-schedule-intl.html`, `cricbuzz-series-nz-ind.html`, `tsdb-cricket-leagues.json`, `tsdb-bbl-next.json`, `fixtures-next-7-days-intl.json`, `espncricinfo-current.json` (the 403 page).

---

## Winner in detail: Cricbuzz `/api/home`

**Endpoint:** `GET https://www.cricbuzz.com/api/home` — no key, no cookies, no signup. Plain HTTPS GET works from Node with zero dependencies. Response shape: `{ matches: [ { match: { matchInfo, matchScore } } ], responseLastUpdated, … }`.

Coverage against the requirements:

- **(a) Upcoming fixtures with real teams + start times — YES.** `matchInfo.state = "Preview"`, `team1.teamName` / `team2.teamName`, `startDate` (epoch ms), `seriesName`, `matchDesc`, `matchFormat` (TEST/ODI/T20), `venueInfo`. Example seen live: Baroda vs Delhi, today 16:00 PKT.
- **(b) LIVE match state — YES, genuinely live.** `state = "In Progress"` (also `"Stumps"`, `"Tea"`, `"Innings Break"` for paused-but-live), human status text (`"Kerala need 63 runs in 24 balls"`), and `matchScore.team1Score/team2Score` → `inngs1`/`inngs2` → `{ inningsId, runs, wickets, overs, isDeclared? }`. `currBatTeamId` says who is batting.
- **(c) Finished results for settlement — YES.** `state = "Complete"`, full final innings scores, and the winner is stated in `status`, e.g. `"Sri Lanka A won by 1 wkt"`, `"Match drawn"`, `"Abandoned"` (all observed in the series-page payload). Settlement logic: settle when state first becomes `Complete`; winner = team whose name prefixes the status text; handle Draw/Abandoned as void/refund.
- **(d) Update frequency / rate limits.** Verified by polling twice, 75 s apart: Mumbai vs Andhra advanced 90/2 (8.2 ov) → 91/2 (8.4 ov) and Vidarbha vs Kerala 15.5 → 15.6 overs — the feed moves ball-by-ball. Response header `Cache-Control: max-age=29` (≈30 s CDN cache), and `responseLastUpdated` (epoch ms) changes between polls. No published rate limit (unofficial endpoint) — **poll every 60 s** is both fresh enough and polite.
- **(e) Key/signup — NONE.**

**Known limits (honest):**
- `/api/home` is a homepage window (~6 matches around "now"). The schedule page's embedded JSON widened this to 29 matches but still only **26 Nov – 1 Dec 2026** — a rolling window, not a full calendar. Fixtures further out must be picked up by re-polling daily, or from per-series pages (which carry a series' full fixture list + results).
- `team1`/`team2` is listing order, **not** guaranteed home/away in cricket — map them as team1/team2 and don't infer a home advantage from order.
- Overs use cricket notation (`overs: 8.4` = 8 overs 4 balls, and values like `19.6`/`49.6` appear in the data as bowled-ball counts — treat as an opaque display value, don't do decimal maths on it).

### Field mapping → demo backend events shape

Backend event (from `server/index.js` `eventRow` / `server/seed.js`): `{ id, sport, league, home, away, startTime, status, result, markets }`, result currently `{ homeScore, awayScore, winner }` (football-shaped).

| Backend field | Cricbuzz source |
|---|---|
| `id` | `"cbz-" + matchInfo.matchId` (keep raw `matchId` for dedupe/polling) |
| `sport` | `"cricket"` |
| `league` | `matchInfo.seriesName` (+ keep `matchFormat`, `matchDesc`) |
| `home` / `away` | `matchInfo.team1.teamName` / `matchInfo.team2.teamName` (listing order — see caveat) |
| `startTime` | `new Date(matchInfo.startDate).toISOString()` (epoch ms) |
| `status` | `state`: `Preview`→`upcoming`, `In Progress`/`Stumps`/`Tea`/`Lunch`/`Innings Break`→`live`, `Complete`→`finished` |
| `statusText` (new) | `matchInfo.status` (e.g. "Kerala need 63 runs in 24 balls") |
| `score` (new, cricket-shaped) | `matchScore.team1Score/team2Score` → per-team array of innings `{ runs, wickets, overs, isDeclared }` from `inngs1`, `inngs2` |
| `result.winner` | On `Complete`: team name prefixing `status` ("X won by …"); `null` + void for "Match drawn"/"Abandoned" |
| `result` (legacy `homeScore`/`awayScore`) | Does **not** fit cricket — do not force runs into it; settle from `score` + `result.winner` instead |
| `markets` | Unchanged — demo odds from our own model (no external odds in this feed, by design) |

---

## Live right now (verified Mon 2026-11-30, ~13:40–13:47 PKT, two polls)

1. **Mumbai vs Andhra** — Syed Mushtaq Ali Trophy Elite 2026 (T20), `In Progress`. Andhra opt to bowl; Mumbai **91/2 after 8.4 overs** (2nd poll).
2. **Vidarbha vs Kerala** — Syed Mushtaq Ali Trophy Elite 2026 (T20), `In Progress`. Vidarbha 179/8 (20 ov); Kerala **117/8 after 15.6 overs — need 63 off 24 balls** (2nd poll).
3. **New Zealand vs India, 2nd Test** (Christchurch) — in progress across days, state `Stumps` (Day 4). NZ 356 & 307/5 dec; India 246 & **115/1 — India need 303 runs**; Day 5 is Tue 1 Dec.

## Real fixtures in the next 7 days (from the fetched data, PKT)

Source horizon note: the fetched payloads expose a rolling window ending **1 Dec**; fixtures for 2–7 Dec were **not present** in any response, so the list below is complete *for what the free source currently shows* — an integration should re-poll daily and the window will roll forward. (The one big series in the window, NZ vs India, ends with the 2nd Test — no 3rd Test exists in the series data.)

**Today, Mon 30 Nov 2026**
- 12:30 — India A Women vs England A Women, 1st unofficial T20I (state still `Preview` in feed)
- 14:30 — UP Kings vs Bihar Rising, T20 (Indian Softball Cricket League)
- 16:00 — Baroda vs Delhi, T20 (Syed Mushtaq Ali Trophy)
- 16:30 — JK Northern Warriors vs Haryana Phoenix, T20 (Indian Softball Cricket League)
- 18:30 — Chandigarh Royal Strikers vs Telangana Singhams, T20 (Indian Softball Cricket League)
- 18:30 — Andaman Admirals vs JK Northern Warriors, T20 (Indian Softball Cricket League)
- 19:30 — Abu Dhabi Knight Riders vs MI Emirates, T20 (ILT20, 13th Match)

**Tue 1 Dec 2026**
- ~03:00 — New Zealand vs India, 2nd Test, **Day 5** resumes (India need 303)
- 13:00 — South Africa A vs England Lions, 1st Unofficial ODI
- 13:10 — Melbourne Renegades Women vs Brisbane Heat Women, WBBL Knockout (T20)

**2–7 Dec:** not visible in the free payloads fetched today (rolling-window limit, above). TheSportsDB's one BBL fixture found is 12 Dec (outside the window).

---

## Runner-up: TheSportsDB (fixtures-only, sparse)

Test key `123` works keylessly-ish (shared public test key — their message says the old `3` key is dead and to use `123` or sign up). League list and next-event endpoints return real fixtures, but: livescore returned `null` during genuinely live matches, coverage is a handful of leagues, and there are **no runs/wickets/overs** — it cannot drive live state or settlement. Usable at most as a supplementary fixture list for big leagues (BBL/BPL/CPL). Not recommended as the primary source.

## Blockers (sources that do NOT work here)

- **CricAPI** — double blocker: (1) every endpoint requires an `apikey` from a signup (free tier exists but creating an account/key was out of scope and a key requirement is a blocker per the brief); (2) `api.cricapi.com` was **unreachable from this machine** — curl returned HTTP 000 on both attempts.
- **ESPNcricinfo** — its consumer API (and by extension its Akamai-fronted properties) returns **403 Access Denied** from this VM's IP. The data would be excellent, but it simply does not load from here.
- **Sofascore** — unofficial API answers **403 with a bot "challenge"**; would need browser-solving infrastructure. Out.
- **ESPN site.api** — cricket scoreboard paths return **404**; ESPN doesn't expose cricket there.
- **Cricbuzz `/api/html/*`** — 200 but empty bodies from this client; use `/api/home` + HTML pages instead.

## Rate-limit & ToS notes (honest flags)

- **Cricbuzz endpoints are unofficial/undocumented** — they power Cricbuzz's own website; there is no developer program, no SLA, and the shape can change without notice (pin parsing defensively; keep the raw samples in this folder for regression checks). Cricbuzz's website Terms of Use prohibit automated scraping/copying of their data — **for a local, non-commercial learning demo polling once a minute this is low-risk, but it must not be used for a public or commercial product.** If this demo ever grows beyond learning, switch to a licensed feed (CricAPI paid, Roanuz, Sportradar, etc.).
- TheSportsDB's `123` is a **shared test key**; their pricing page expects real projects to sign up (free tier with attribution). Same learning-only caveat.
- Polling discipline for the demo backend: one fetch per 60 s per endpoint, cache the response, never poll per-user-request. That stays well inside the site's own 29-second CDN cache behaviour.
- No bookmaker odds are included anywhere in this recommendation — odds remain the demo's own model output, computed from match state, exactly as scoped.
