# Scraped Market Shape — the exact JSON the Puppeteer scraper sends

The reference exchange (wbhbhks5x3.xyz) is blocked from cloud IPs, so a
Puppeteer scraper runs on the owner's PC, reads the reference market page
every second, and PUSHES each changed full-market snapshot to this backend
(`POST /api/scraped-rates`). The frontend reads the latest snapshot per
match from `GET /api/scraped-rates` / `GET /api/scraped-rates/:key`.

This file is the contract. Field names, types and meanings below are
exact — the scraper (`scraper/server.js`) and the backend
(`backend/server/index.js`, `backend/server/db.js`) both follow it, and the
frontend must consume exactly this shape.

## Endpoints

| Method | Route | Auth | Response |
| --- | --- | --- | --- |
| `POST` | `/api/scraped-rates` | Header `X-Scraper-Key: <SCRAPER_KEY>` (env `SCRAPER_KEY`, default `sahara-demo-scraper-key`) | `{ ok: true, matchKey, receivedAt }` |
| `GET` | `/api/scraped-rates` | none | Array of snapshot objects (latest per match, newest first) |
| `GET` | `/api/scraped-rates/:key` | none | One snapshot object, or 404 `{ error }` |

`POST` errors: 401 wrong/missing key, 400 bad `matchKey` / missing team
names / snapshot over 200 KB. `POST` upserts: only the LATEST snapshot
per match is stored.

## Multi-match (scraper v3)

The scraper now covers **all live matches**, not just one: it reads the
reference site's In-Play list every ~30s, opens one tab per live match,
and pushes one snapshot per match. The per-match snapshot shape above
is unchanged — `GET /api/scraped-rates` simply returns one item per live
match (newest first). Snapshots older than ~2h are pruned from the list
(finished matches drop off); the scraper re-pushes an unchanged snapshot
every 10 min (heartbeat) so a long match whose odds do not move is not
pruned by mistake. `ageSec` still tells you how fresh each item is.

## Snapshot object (GET response item)

```jsonc
{
  "matchKey": "abu-dhabi-knight-riders-vs-mi-emirates", // string, slug: slug(home)-vs-slug(away)
  "home": "Abu Dhabi Knight Riders",                    // string, first Match Odds row
  "away": "MI Emirates",                                // string, second Match Odds row
  "receivedAt": "2026-11-30T15:30:00.000Z",             // ISO string, backend receipt time
  "ageSec": 12,                                         // integer >= 0, seconds since receivedAt
  "data": { /* the full market snapshot, see below */ }
}
```

## `data` — the full market snapshot (what the scraper sends as the POST body)

```jsonc
{
  "source": "wbhbhks5x3.xyz",                 // string, always this value
  "matchKey": "abu-dhabi-knight-riders-vs-mi-emirates",
  "home": "Abu Dhabi Knight Riders",
  "away": "MI Emirates",
  "sport": "cricket",                          // string, 'cricket' | 'football' | 'tennis' | 'other'
  "title": "Abu Dhabi Knight Riders vs MI Emirates", // string | null
  "league": "International League T20 2026",  // string | null (best-effort, may be null)
  "venue": "Zayed Cricket Stadium",           // string | null (best-effort, may be null)

  "score": {
    "home": { "team": "Abu Dhabi Knight Riders", "short": "ADKR", "runs": 112, "wickets": 5, "overs": "16.0", "oversTotal": 20 },
    "away": { "team": "MI Emirates", "short": "MIE", "runs": 0, "wickets": 0, "overs": "0.0", "oversTotal": 20 },
    "statusText": "Abu Dhabi Knight Riders are 112 for 5, from 16.0 overs" // string | null
  },
  // score.home / score.away are null when the score header could not be parsed.
  // "short" is the score-header code (ADKR/MIE) or null; "oversTotal" is the
  // innings total overs (20 for T20) or null.

  "winProbability": [                          // array, may be [] if the bar is missing
    { "team": "MI Emirates", "pct": 73 },      // pct: integer 0..100
    { "team": "Abu Dhabi Knight Riders", "pct": 27 }
  ],

  "ballByBall": [                              // array, newest over first, may be []
    { "over": 16, "balls": ["4", "1", "0", "6", "1", "1"] },
    { "over": 15, "balls": ["6", "0"] }
    // balls: strings — "0".."6", "W" (wicket), "wd" / "nb" (extras).
    // An over in progress has fewer than 6 balls.
  ],

  "matchOdds": {
    "matched": "PTE45,454,309.56",             // string | null, exactly as displayed
    "matchedValue": 45454309.56,               // number | null (matched parsed, "PTE" stripped)
    "selections": [                            // array, usually 2 rows (T20: no Draw row)
      {
        "team": "Abu Dhabi Knight Riders",
        "back": { "price": 3.75, "amount": "18,633" }, // amount: raw string as displayed ("3.15M" style) | null
        "lay": { "price": 3.85, "amount": "650" },
        "suspended": false,
        "ballRunning": false
      },
      {
        "team": "MI Emirates",
        "back": { "price": 1.35, "amount": "3.15M" },
        "lay": { "price": 1.36, "amount": "50,955" },
        "suspended": false,
        "ballRunning": false
      }
      // price: number | null. When a side is suspended, back AND lay are
      // null and suspended is true. When a ball is in play, back AND lay
      // are null and ballRunning is true (scraper v1.2.4) — the backend
      // treats ballRunning exactly like suspended (no bets while set).
      // Old snapshots have no ballRunning field: treat missing as false.
    ]
  },

  "bookmaker": {
    "title": "Bookmaker Market | Zero Commission", // string | null, the heading line
    "selections": [
      { "team": "Abu Dhabi Knight Riders", "back": null, "lay": null, "suspended": true, "ballRunning": false },
      { "team": "MI Emirates", "back": { "price": 32.5, "amount": null }, "lay": { "price": 34, "amount": null }, "suspended": false, "ballRunning": false }
      // Bookmaker prices have NO amounts on the reference page, so amount
      // is always null here. (A later screenshot of the same match showed
      // 34.5 / 36 — prices move; the shape is unchanged.)
      // ballRunning: same meaning as in Match Odds (scraper v1.2.4).
    ]
  },

  "fancy": [                                   // array, EVERY row on the page, may be []
    { "name": "20 Over ADKR", "no": { "price": 156, "amount": "100" }, "yes": { "price": 157, "amount": "100" }, "result": null, "ballRunning": false },
    { "name": "17 Over ADKR", "no": { "price": 118, "amount": "100" }, "yes": { "price": 119, "amount": "100" }, "result": null, "ballRunning": false },
    { "name": "16.3 Over ADKR", "no": { "price": 116, "amount": "100" }, "yes": { "price": 117, "amount": "100" }, "result": null, "ballRunning": false },
    { "name": "6th Wkt ADKR Run Bhav", "no": { "price": 109, "amount": "14" }, "yes": { "price": 109, "amount": "9" }, "result": null, "ballRunning": false },
    { "name": "Moeen Ali Run Bhav", "no": { "price": 44, "amount": "15" }, "yes": { "price": 44, "amount": "10" }, "result": null, "ballRunning": false },
    { "name": "A Russell Run Bhav", "no": { "price": 8, "amount": "12" }, "yes": { "price": 8, "amount": "8" }, "result": null, "ballRunning": false },
    { "name": "6th Wkt Caught Out ADKR @ 1", "no": { "price": 1, "amount": "45" }, "yes": { "price": 1, "amount": "30" }, "result": null, "ballRunning": false },
    { "name": "18th Over Runs Only ADKR", "no": { "price": 11, "amount": "115" }, "yes": { "price": 11, "amount": "85" }, "result": null, "ballRunning": false },
    { "name": "LAMBI TOTAL ODD ADKR", "no": { "price": 1, "amount": "102" }, "yes": { "price": 1, "amount": "98" }, "result": null, "ballRunning": false }
    // price: number | null (null when the row is settled and shows "—").
    // amount: raw string as displayed | null. result: string | null —
    // set when the row is settled, e.g. "Over 1.5 (actual 3)".
    // ballRunning: boolean (scraper v1.2.4) — true while a ball is in
    // play, with no/yes prices null; the backend refuses bets on the
    // row while set. A ball-running row is emitted price-less; a
    // "Suspend" fancy row is still dropped entirely (not emitted).
    // Old snapshots have no ballRunning field: treat missing as false.
    // minMax: string | null (scraper v1.2.6, owner 1 Dec 06:04) — the
    // per-row stake-limit detail VERBATIM as shown, e.g.
    // "Min/Max 1.00 / 1563.00"; null when the page shows none. The
    // frontend renders it verbatim under the row name, never invented.
    // Ball-running rows KEEP their prices (v1.2.6, owner 1 Dec 06:02):
    // the number is displayed, the bet is blocked.
  ],

  "sectionsFound": {                           // which sections the scraper actually found
    "score": true, "winProbability": true, "ballByBall": true,
    "matchOdds": true, "bookmaker": true, "fancy": true
  },
  "notes": [],                                  // string[] — parse warnings, e.g. a heading not found

  // Back-compat shape for the old /api/get-live-rate consumers:
  "match": {
    "teams": ["Abu Dhabi Knight Riders", "MI Emirates"],
    "back": [3.75, 1.35],                       // back prices in team order (null when suspended)
    "lay": [3.85, 1.36]
  },
  "matched": "PTE45,454,309.56",
  "updatedAt": "2026-11-30T15:30:00.000Z"       // ISO string, scraper snapshot time
}
```

## `sport` (scraper v1.2.2)

> Rebuild note (1 Dec 2026): `GET /sports/live-all` is cricket-only now
> and the backend no longer uses `data.sport` or `inferSport()` (both
> deleted, B-10) — the scraper's `sport` field is ignored by the backend.
> It is still sent, and the rules below still describe how it is computed.

Every pushed snapshot carries `"sport"`: `'cricket' | 'football' |
'tennis' | 'other'`. The backend trusts `data.sport` when present
(`GET /sports/live-all` falls back to its own `inferSport()` only when
the field is missing), so what the scraper sends is what the site
shows. How the scraper decides, in order:

1. **In-Play list section heading** — the list groups matches under
   sport headings (Cricket / Soccer / Tennis); each discovered link
   inherits its section's sport (`extractMatchLinks` in
   `scraper/server.js`). A heading only counts when a match link
   follows it before the next heading, so the left menu's sport items
   (Cricket / Soccer / Tennis / FancyBet in a row, no link between
   them) never qualify as sections.
2. **Inference fallback** — when the list has no usable sport grouping
   (link comes back `'other'`), the scraper infers from the resolved
   team names + league with the SAME rules as the backend's
   `inferSport()`: tennis = "Surname, First" comma names; football =
   known competition or known club; cricket = format/competition
   keyword or known team; anything ambiguous → `'other'`, never a
   guess. The two copies of the lists must be kept in sync
   (`scraper/server.js` `FOOTBALL_CLUBS` / `CRICKET_TEAMS` ↔
   `backend/server/index.js`).

Related v1.2.2 fix: Match Odds selections that are generic market
words (Over/Under, Yes/No, Draw, …) no longer become `home`/`away`
— the win-probability / list-title teams win instead (live cases
fixed: `over-vs-under`, `braga-b-vs-over`, `hyderabad-v-vs-over`).
The raw `matchOdds.selections` array is unchanged (it still lists
the Over/Under rows as scraped); only the resolved `home`/`away` /
`matchKey` / `title` use the real teams. Display badges on team
names (`Hyderabad (V)`) are stripped in the same step.

Section-heading matching is case/spacing/punctuation tolerant
(`"MATCH ODDS:"`, `"MatchOdds"`, `"FancyBet"`, `"Match Odds | Live"`
all parse in mock tests). Real-DOM verification is still pending:
the reference site is IP-blocked from this network, so the parser
and the sport-section grouping have only been verified against mock
pages — they need a text dump of the real market page + In-Play list
page from the owner's PC before they can be called fixed.

## v1.2.5 (slice 3, 1 Dec 2026) — fancy names + trailing Ball Running

- **PTE… lines are never row names.** Live snapshots (scraper v3.3 on
  the owner's PC) had fancy rows named `PTE73,472,548.46` — the
  "Matched" total leaking into the fancy section as a name candidate.
  v1.2.5 skips `PTE…` lines as name candidates AND while collecting a
  row's price tokens, in the fancy parser and in `parseOddsRows`
  (Match Odds / Bookmaker). The real fancy names (e.g. "20 Over IND")
  now parse; the numbers that used to follow the PTE lines belong to
  the real rows after them. Covered by `test-v125.cjs`.
- **Trailing "Ball Running" overlay.** v1.2.4 only saw the overlay
  BEFORE a row's prices (name → overlay → prices). In `innerText` the
  overlay can also land AFTER the prices (name → prices → overlay).
  Both parsers now peek past a parsed row's prices: a "Ball Running"
  line immediately after means the row is ball-running — prices are
  nulled, `ballRunning: true`. Covered by `test-v125.cjs`.
- **"The Draw" is now a known selection** in `parseOddsRows`. It never
  appears in the win-probability teams, so when any known team parsed,
  the Draw row was never discovered (the fallback scan only runs when
  NO known team parses). Tests now get all three Bookmaker rows.
- **UNVERIFIED — real-DOM order still unknown.** The fix covers both
  overlay orders, but the reference site is IP-blocked from here, so
  only a real page-text dump from the owner's PC can confirm which
  order the reference DOM actually produces. Needed: on the PC, open
  the real NZ vs India market page in the browser, run
  `document.body.innerText` in the console (or save the page as text),
  and send the text file; same for the In-Play list page. Until that
  dump arrives, the fancy-name fix is mock-verified only.
- **Live data is NOT fixed by this release.** The owner still runs
  scraper v3.2/v3.3 on his PC; live snapshots change only when he
  restarts the scraper with v3.5 (this version). v3.5 also carries the
  v1.2.4 bookmaker Suspend fix (single-token Suspend rows now form
  rows instead of being dropped — the reason live Bookmaker showed
  only The Draw).

## v1.2.6 (1 Dec 2026) — diagnostics + ladder centre-pair + blank-name pages + display/verbatim rules

- **Failure diagnostics.** A failed scrape now logs WHY: page title, parser notes, visible-text length + first ~500 chars, tab URL, failure kind (`loading-or-empty` / `loading` / `no-markets` / `content-but-no-headings`), and whether the market was rain-dimmed. The same diag is kept per tab and served by `/api/get-all-rates` (`diag` field on entries with no snapshot). This logging is the critical path now: the backend has zero snapshots after the rollback redeploy wiped the local DB, and the old scraper mostly fails to parse — without the FAIL-DIAG lines we cannot see the real headings.
- **Ladder centre-pair rule (owner).** The Match Odds table is a 6-level ladder; ONLY the bright centre Back/Lay pair is the live rate (owner: "teesra wala sahi hota hai"). Side levels (140/150/280/380...) are FAKE and never read. The old code took the FIRST 4 tokens (the fake side values). Same for Bookmaker rows.
- **Line normalisation.** innerText can carry a whole table row on one line (tab- or space-separated cells); such lines are now split into tokens first (tabs always; space-joined only when every token is numeric). Names are never split.
- **Blank-name pages.** Match Odds / Bookmaker fall back to POSITIONAL rows (table order = home, away, The Draw; teams assigned from the list title). Fancy has NO positional fallback (verbatim rule below) — unnamed fancy rows are dropped, with a note counting them.
- **Rain / dimmed = market closed (owner).** Rain / bad-light words in the header/status text, or a dark translucent overlay over the market area (or a dimming filter on it), set `marketClosed: true` on the snapshot. Selections are flagged `suspended: true`, fancy rows `ballRunning: true` — prices KEPT for display (see display rule).
- **DISPLAY RULE (owner 1 Dec 06:02).** A rate is SHOWN even when its row/market is not bettable (Suspend / Ball Running / dimmed). Display and bettability are separate: the number is shown, the bet is blocked (`suspended`/`ballRunning` flags). State flags NEVER discard prices anywhere in the parser — the v1.2.4/v1.2.5 price-nulling for ball-running rows is reversed. No rate in the backend at all -> nothing shown (no-rate = no-show stands). Frontend: render a suspended/ball-running row WITH its price visible (greyed) + bet disabled, NOT as a bare "Suspend" label.
- **VERBATIM RULE (owner 1 Dec 06:04).** Fancy detail is captured EXACTLY as written — real row names, No/Yes prices + amounts, and the per-row Min/Max detail (new `minMax` field on fancy rows: verbatim `"Min/Max 1.00 / 1563.00"` or `null`). Placeholder names ("Fancy 1"...) are NEVER emitted; a fancy row whose real name cannot be read is dropped, never guessed. Overlay text ("Ball Running", "Suspend"), PTE lines and Min/Max lines can never become a row name (Min/Max lines used to become a bogus row named "1.00 / 1563.00" — fixed).
- **"The Draw" is a generic selection** for team resolution (it is the middle row of a 3-way market, never home or away). Found while rebuilding the v1.2.2 mock fixtures.
- **UNVERIFIED — real-DOM.** All of the above is mock-verified only (`test-v126.cjs`, 42 checks). The real page DOM is still unseen from here; the FAIL-DIAG lines from the owner's next scraper run are the verification. The owner runs the OLD scraper (v3.2/v3.3) — v1.2.6 reaches his PC only when the parent delivers new server.js (the v3.5 zip cannot be repackaged — blocked).

## Frontend notes

- **Matching to our matches:** the reference has no `cbz-*` ids. Match a
  scraped snapshot to one of our events by team names — normalise both
  sides (lowercase, strip punctuation) and compare against the event's
  `home`/`away`. `matchKey` is the same slug on both sides.
- **Freshness:** use `ageSec`. The scraper pushes on change (≤ every 2s),
  so a healthy snapshot is a few seconds old. If `ageSec` is large (or the
  list is empty), the scraper is off — fall back to our own model odds and
  show the market as usual; never show a stale scraped price as live.
- **Missing sections:** any section may be absent (`sectionsFound` tells
  you which). Render only what is present; never invent a missing price.
- **Suspended:** `suspended: true` means the reference shows "Suspend" —
  render the cells as Suspend (greyed, bet disabled) WITH the last price
  still visible (owner 1 Dec 06:02: show the number, block the bet); the
  backend refuses bets on that selection while it is set.
- **Ball Running:** `ballRunning: true` (scraper v1.2.4) means a ball is
  in play — the reference shows "Ball Running" instead of prices.
  Render the cells as Ball Running (greyed, bet disabled) WITH the last
  price still visible; the backend refuses bets on that selection/row
  while it is set. A missing `ballRunning` field (old snapshots) means
  `false`.
- **marketClosed:** `marketClosed: true` (scraper v1.2.6) means rain (or
  bad light) dimmed the whole market — render all rows suspended (prices
  visible, bets blocked) until the next snapshot clears it.
- **Fancy Min/Max:** each fancy row carries `minMax` (scraper v1.2.6):
  the stake-limit detail exactly as shown, e.g. `"Min/Max 1.00 /
  1563.00"`, or `null` when the page shows none. Render it beside the
  row's No/Yes prices, verbatim.
- **Amounts are display strings** (`"18,633"`, `"3.15M"`). Show them
  as-is; do not reformat them into a different unit.
