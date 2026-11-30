# Sahara Live Rate Scraper — v3 (ALL live matches)

Persistent Puppeteer session that keeps one headless browser open on the
target exchange and serves the live rates of **every live match** as JSON —
refreshed every 1 second, without ever re-opening the browser or
re-navigating per request. One tab stays on the In-Play list; **one tab
per live match** reads that match's full market page. New matches get a
tab automatically, finished matches lose theirs.

## Files

| File | What it is |
| --- | --- |
| `server.js` | Express + Puppeteer backend (the whole service) |
| `package.json` | Dependencies (`express`, `cors`, `puppeteer`) |
| `.env.example` | Copy to `.env` and edit |
| `LiveRate.jsx` | React hook + component that polls the API every 1 second |

## How it works

1. **Boot once:** `server.js` launches one headless Chromium (persistent
   profile in `./.pptr-profile`, so login/session survive restarts),
   opens the configured `TARGET_URL` match tab (the fallback match) and
   a tab on the In-Play list. The list is probed from several candidate
   hash routes (`#/inplay`, `#/in-play`, `#/sports`, …) and the first one
   that yields match links is remembered.
2. **Discovery (every 30s):** the In-Play list is re-read. Every live
   match link (`#/fullMarket/<eventId>?marketId=…`) gets its own tab
   (up to `MAX_MATCH_TABS`, default 20); tabs for matches that finished
   or disappeared from the list are closed. If the list page cannot be
   read at all, the scraper keeps scraping the single `TARGET_URL`
   match — nothing stops.
3. **Background loop (every 1s):** `page.evaluate()` reads every open
   match tab's DOM concurrently and stores a FULL market snapshot per
   match in memory: score header, win-probability bar, ball-by-ball,
   Match Odds (matched total + Back/Lay price+amount), Bookmaker Market
   (prices or Suspend), and EVERY Fancy Bet row (name, No/Yes
   price+amount). No navigation, no new browser — each read takes
   ~10–50ms. Extraction is text-anchored and defensive (section
   headings are located by text, a missing section never crashes the
   scrape — see `sectionsFound` / `notes` in the snapshot and the console
   log, which lists found vs missing sections per match).
4. **API:** `GET /api/get-all-rates` returns every live match's snapshot
   at once. `GET /api/get-market` / `GET /api/get-live-rate` keep the old
   single-match shape for the primary (`TARGET_URL`) match; `GET
   /api/get-market/:key` returns one match by its slug or event id.
5. **Push to backend:** whenever a match's snapshot CHANGES (at most once
   per `PUSH_INTERVAL_MS`, default 2s), it is POSTed to
   `BACKEND_URL/api/scraped-rates` with the `X-Scraper-Key` header, so the
   Sahara site can display the reference site's real rates for ALL live
   matches. An unchanged snapshot is re-pushed every 10 min (heartbeat)
   so long matches are not pruned from the backend list (the backend
   drops snapshots older than ~2h). Push status per match is visible in
   `GET /api/get-all-rates` and `GET /api/health`.
6. **Auto-recovery:** a health check runs every 10s. If the browser
   disconnects, a tab crashes, or 3 scrapes fail in a row, the service
   rebuilds the browser / reloads the tab with backoff. If the site shows
   its block page (CloudFront 403), status becomes `blocked` and the API
   returns 503 with the last good snapshot marked `stale`.

## API

### `GET /api/get-market`

The full market snapshot — everything the reference page shows. See
`../SCRAPED_MARKET_SHAPE.md` (repo root) for the exact field-by-field
shape. Short version:

```json
{
  "ok": true,
  "status": "live",
  "stale": false,
  "ageMs": 120,
  "sectionsFound": { "score": true, "winProbability": true, "ballByBall": true, "matchOdds": true, "bookmaker": true, "fancy": true },
  "notes": [],
  "push": { "backendUrl": "https://sahara-learning-demo-production.up.railway.app", "lastPushAt": "2026-11-30T15:30:00.000Z", "lastPushOk": true, "lastPushError": null },
  "data": {
    "matchKey": "abu-dhabi-knight-riders-vs-mi-emirates",
    "home": "Abu Dhabi Knight Riders",
    "away": "MI Emirates",
    "score": { "home": { "team": "Abu Dhabi Knight Riders", "short": "ADKR", "runs": 112, "wickets": 5, "overs": "16.0", "oversTotal": 20 }, "away": { "team": "MI Emirates", "short": "MIE", "runs": 0, "wickets": 0, "overs": "0.0", "oversTotal": 20 }, "statusText": "Abu Dhabi Knight Riders are 112 for 5, from 16.0 overs" },
    "winProbability": [ { "team": "MI Emirates", "pct": 73 }, { "team": "Abu Dhabi Knight Riders", "pct": 27 } ],
    "ballByBall": [ { "over": 16, "balls": ["4", "1", "0", "6", "1", "1"] }, { "over": 15, "balls": ["6", "0"] } ],
    "matchOdds": { "matched": "PTE45,454,309.56", "matchedValue": 45454309.56, "selections": [ { "team": "Abu Dhabi Knight Riders", "back": { "price": 3.75, "amount": "18,633" }, "lay": { "price": 3.85, "amount": "650" }, "suspended": false } ] },
    "bookmaker": { "title": "Bookmaker Market | Zero Commission", "selections": [ { "team": "Abu Dhabi Knight Riders", "back": null, "lay": null, "suspended": true } ] },
    "fancy": [ { "name": "20 Over ADKR", "no": { "price": 156, "amount": "100" }, "yes": { "price": 157, "amount": "100" }, "result": null } ]
  }
}
```

### `GET /api/get-all-rates`

Every live match at once — one item per open match tab (the multi-match
endpoint). Each item has the same fields as `GET /api/get-market` plus
`matchKey`, `eventId` and `title`; items with `data: null` are tabs still
loading. `GET /api/get-market/:key` returns one match by its slug
(e.g. `abu-dhabi-knight-riders-vs-mi-emirates`) or event id.

```json
{
  "ok": true,
  "status": "live",
  "count": 3,
  "discovered": 3,
  "matches": [
    { "matchKey": "abu-dhabi-knight-riders-vs-mi-emirates", "eventId": "4-36377721", "title": "Abu Dhabi Knight Riders vs MI Emirates", "home": "Abu Dhabi Knight Riders", "away": "MI Emirates", "status": "open", "stale": false, "ageMs": 120, "sectionsFound": { "score": true, "winProbability": true, "ballByBall": true, "matchOdds": true, "bookmaker": true, "fancy": true }, "notes": [], "push": { "backendUrl": "https://sahara-learning-demo-production.up.railway.app", "lastPushAt": "2026-11-30T15:30:00.000Z", "lastPushOk": true, "lastPushError": null }, "data": { "...": "full market snapshot, same shape as /api/get-market" } }
  ]
}
```

### `GET /api/get-live-rate`

```json
{
  "ok": true,
  "status": "live",
  "stale": false,
  "ageMs": 120,
  "data": {
    "match": {
      "teams": ["Abu Dhabi Knight Riders", "MI Emirates"],
      "back": [2.18, 1.83],
      "lay": [2.2, 1.84]
    },
    "matched": "1,234,567",
    "updatedAt": "2026-11-30T14:20:00.000Z"
  }
}
```

### `GET /api/health`

`{ ok, status, detail, target, matches: { total, withSnapshot, listUrl, lastDiscoveryAt, lastDiscoveredCount, lastDiscoveryError }, lastSnapshotAt, consecutiveFailures, uptimeSec, push }`

### `POST /api/reload`

Forces a page reload (manual recovery).

## Run locally

```bash
cd scraper
cp .env.example .env   # edit TARGET_URL / PORT if needed
npm install
npm start
# → API on http://localhost:4001/api/get-live-rate
```

## Frontend (React)

```bash
# in your React app's .env (e.g. sahara-frontend/.env.local)
REACT_APP_RATE_API_URL=http://localhost:4001/api/get-live-rate
```

Copy `LiveRate.jsx` into `src/` and render `<LiveRateCard />` anywhere.
It polls every 1 second (`setInterval` + `fetch`, skipping overlapping
calls) and shows Back/Lay per team.

## Tuning selectors (one-time, important)

The exact class names of the target page could not be inspected from our
network while writing this, so `server.js` extracts rates with layered
fallbacks (configured selectors → class-name scan → text scan of the
"Match Odds" section). After the first live run:

1. Open the page in a normal browser, open DevTools → Elements.
2. Find the Back and Lay price cells in the Match Odds table and note
   their CSS selectors.
3. Set them in `.env`:
   `SELECTOR_BACK=.back-price` / `SELECTOR_LAY=.lay-price`
   (comma-separated lists are allowed).
4. Restart the service and check `/api/get-live-rate` — `back`/`lay`
   should now match the page exactly. The `rawSnippet` field in a debug
   run also shows the section text the fallback saw.

## Where to run it — READ THIS FIRST

**The target site blocks datacenter/cloud IPs.** Verified 30 Nov 2026:
direct fetch, both cloud browser environments and a reader proxy all get
CloudFront 403 from our networks, while the same link loads fine on a
phone's mobile network. That means:

- It will most likely ALSO return 403 on Railway / Render / Vercel
  functions (same kind of cloud IPs). Test before relying on it.
- Run it on a machine whose network the site allows — a home PC, a VPS
  with a clean IP, or any host where the link opens in a normal browser.
- If `/api/health` reports `status: "blocked"`, the machine's IP is
  blocked; move the service to another network.

## Notes

- All amounts are **virtual demo credits** — this scraper only reads
  publicly displayed odds; it places no bets and moves no real money.
- The target site's terms may prohibit automated access. This is a
  learning demo; use it at your own risk and keep the poll interval at
  1s (the page itself refreshes at that rate — do not hammer it faster).
- `node_modules` and `.pptr-profile` are gitignored; never commit the
  profile folder (it holds the site's session cookies).
