# Sahara — Learning Demo (Frontend + Demo Backend)

> **This is a LEARNING / TEACHING project only.**
> All balances are **virtual play credits**. There is **no real money** anywhere
> in this system: no payment gateways, no real deposits or withdrawals, no
> crypto, and no connection to any real betting service. It exists so the
> frontend/backend concepts (auth, wallet ledger, odds, bet slips, settlement)
> can be studied safely on a local machine.

## What is here

| Folder | What it is |
|---|---|
| `sahara-frontend/` | Clone of the public repo https://github.com/chayawolfe/sahara-frontend (React 18 + TypeScript + MUI, Create React App). Unmodified except a local `.env.local`. |
| `backend/` | Demo backend built for this learning project: Node.js, **zero external dependencies** (`node:http` + `node:sqlite` + `node:crypto` for scrypt password hashing and HS256 JWTs). |

## How to run

### 1. Backend (port 4000)

```bash
cd backend
npm start          # node server/index.js
npm test           # 18 automated tests (node:test)
```

Data lives in `backend/sahara-demo.db` (SQLite). Delete that file and restart
to reset everything to the seed state.

**Seeded demo account:** `demo@sahara.local` / `demo1234` — 10,000 play credits.
New registrations start with 5,000 play credits.

### 2. Frontend (port 3000)

The frontend reads its API base URL from the env var `REACT_APP_HOST_API`
(see `src/config-global.ts` in the repo). A local file
`sahara-frontend/.env.local` already contains:

```
REACT_APP_HOST_API=http://localhost:4000
```

Then:

```bash
cd sahara-frontend
npm install        # first time only (large dependency tree)
npm start
```

Open http://localhost:3000 and log in with the demo account above.

> Note: the frontend is a heavy CRA app; `npm install` can take a while.
> The backend was fully smoke-tested with curl and automated tests even
> without the frontend running.

## API map — what is real vs mocked

### Fully implemented (real logic over the demo DB)

| Endpoint | Purpose |
|---|---|
| `POST /auth/register` | Create account (scrypt-hashed password), returns JWT + user, 5,000 welcome play credits |
| `POST /auth/login` | Login, returns `{ accessToken, user }` exactly as the frontend expects |
| `GET /auth/me` | Current user from the JWT |
| `POST /auth/logout` | Stateless acknowledgement (frontend discards the token) |
| `PUT /users/:id` | Profile update (JSON fields; file uploads ignored) |
| `GET /wallet` | Virtual balance |
| `POST /wallet/topup` | Add play credits (demo only — **not** a payment) |
| `GET /wallet/transactions`, `POST /users/getTransaction` | Wallet ledger (the second is the exact endpoint the frontend calls) |
| `GET /sports/events`, `GET /sports/events/:id` | **Real cricket matches only** (Cricbuzz feed — see "Real cricket data" below): upcoming fixtures, live matches with innings scores + status text, and finished matches with results. Every entry is flagged `real: true` |
| `GET /sports/live` | The currently-live **real** match, or `{ live: null }` when no real match is in progress |
| `POST /bets` | Place a bet with play credits (validates event, selection, balance; debits stake). Works on upcoming **and live in-play** real matches; odds are locked at placement time |
| `GET /bets` | Bet history |
| `POST /demo/events/:id/result` | Manual settlement override for a real match (post a final score, open bets settle). Normal settlement is automatic from the feed |
| `POST /dashboard/favoriteSet` / `favoriteGet` | Per-user favourite games |
| `POST /dashboard/setFreeBonus` / `GET /dashboard/getFreeBonus` | Demo free-bonus value |
| `POST /exchange/offer` | Place a back/lay offer on a real match's Match Winner market (escrow locked at placement) — see "Betting exchange" below |
| `GET /exchange/book/:eventId` | Betfair-style book: 3-level available-to-back / available-to-lay ladders per selection + matched volume (`totalMatched`) |
| `GET /exchange/my-offers` | Your exchange offers with `sizeMatched` / `sizeRemaining` |
| `POST /exchange/cancel/:offerId` | Cancel an offer; the unmatched escrow is refunded |

### Mocked (correct response shape, static/fake data — labelled `mocked: true` where the shape allows)

- Casino catalog: `POST /casino/provider`, `/casino/gamelist`, `/casino/allgameget`,
  `/casino/liveCasinolist`, `/casino/virtualgamelist`, `/casino/searchgame`,
  `/casino/eachgameget`, plus the `/multigames/casino/*` and `/zeus/casino/*`
  aliases — these return a small static catalog of fake "Demo" games.
- `GET /casino/getJackpot`, `GET /casino/getMessage`, `POST /casino/isReadMessage`,
  `POST /casino/history` (empty — no game play exists).
- `POST /users/categories`, `GET /dashboard/selectCategory` — static nav categories.
- `GET /dashboard/get-ranking`, `GET /dashboard/get-monthlyranking` — fake leaderboard.
- `POST /dashboard/get-recentlygames` — empty list.
- `POST /users/mailsend` — returns success but **sends no email**.
- `GET /promotions` — static demo promotions.

### Deliberately NOT built (and why)

- **Game launching** (`/riseup/opengame`, `/loginx_pragmatic/opengame`,
  `/multigames/casino/opengame`, `/zeus/casino/getGame`) returns a demo notice
  instead of a game URL. Real casino games come from licensed third-party
  providers with their own engines — out of scope for a learning demo.
- **The embedded sportsbook** (`POST /sportsbook/callback/open`) is mocked for
  the same reason; the learning flow is `/sports/events` + `/bets` instead.
- **Payments of any kind** — no card processing, no bank/Easypaisa/JazzCash,
  no crypto, no real deposits or withdrawals. The wallet can only ever hold
  fake credits in a local SQLite file. This is by design: this project is for
  learning how the pieces fit together, not for operating a betting business
  (real-money online gambling is also illegal in Pakistan).

## Real cricket data (added 2026-11-30)

The events table is populated **only with real cricket matches**, polled
from **Crex's live-score feed** (`POST https://api.goscorer.com/api/v4/getTopMatches`,
plus `POST https://oc.crickapi.com/mapping/getHomeMapData` to resolve team/
series/venue names — both keyless, the same calls crex.com makes)
by `backend/server/realdata.js`. Real fixtures, real live scores
(per-innings runs/wickets/overs plus the feed's own status text, e.g.
"Stumps") and real results. Every event carries
`real: true, simulated: false`. Set `SAHARA_REAL=0` to disable the poller.
Crex supplies scores/fixtures only — never odds; all prices come from the
backend's own demo odds model.

- **Polling — every 30 s.** One top-matches fetch per cycle (plus a mapping
  fetch only when new team/series/venue keys appear — usually cached) with
  a normal browser User-Agent, no retries inside a cycle — on any failure the
  last-known data keeps being served and the next tick tries again.
- **Delay — honest numbers.** End-to-end, the demo runs roughly
  **30–90 s behind the real match**: the source payload itself refreshes
  every ~30–55 s, and our poll adds at most one 30 s cycle on top.
  Measured 2026-11-30: at both sample instants the backend was exactly in
  sync with the freshest payload the source would serve (e.g. Kerala
  131/8, "need 49 in 16 balls" on both sides). It is **not** zero-delay
  and never can be with this source.
- **Odds — our own demo model, recomputed on EVERY poll** so prices move
  like a live market (measured: one ball bowled → Kerala 18.74 → 20.19).
  No bookmaker odds are fetched or copied anywhere. Limited-overs games
  project the innings forward (balls/wickets remaining, scoring-rate
  blend, logistic curve, 5% margin — see `limitedOversWinProb` in
  `realdata.js`); upcoming matches open near-even at 1.90/1.90. **Test
  matches** get a deliberately *coarse* three-way estimate (Draw
  included) nudged only by the cumulative runs lead and innings
  progress — multi-day games turn on time/weather/pitch, which this feed
  does not quantify, so do not read precision into Test prices.
- **Fancy / session markets (live limited-overs matches only)** — in the
  shape real betting sites present them, but **every line and price is
  computed by our own model from the score; nothing is copied from any
  bookmaker** (the feed contains no odds at all):
  - `Current Over Runs (Over N)` — total runs in the over in progress;
    settles the moment that over ends, then rolls to over N+1.
  - `Next Over Runs (Over N+1)` — total runs in the following over.
  - `Session Runs — First 5 Overs (TEAM)` / `First 10 Overs` — runs in
    the first 5 / 10 overs of the innings; settles at the crossing (or
    on the final total if the innings ends first).
  - `Innings Total (TEAM)` — final total of the current innings.
  - `Fall of Next Wicket (TEAM)` — score at which the next wicket falls
    (void if the innings ends first).
  All are Over/Under markets with a `.5` line (no pushes). Each bet locks
  **its own line + odds at placement** (the line lives in the selection
  text, e.g. `Over 12.5`), while the published line keeps moving. Settled
  markets stay visible with `status: "settled"` and their actual value.
  Per-over totals are reconstructed from consecutive 30 s snapshots of
  the innings aggregate (no ball-by-ball feed exists keylessly — probed:
  mcenter 404, match-api empty), so a ball or two at an over boundary can
  land in the neighbouring over's total; the fall-of-wicket score is the
  total at the first snapshot showing the new wicket count. Test matches
  get Match Winner only — no fancy markets.
- **Market sharpness + trends:** the win-probability model is tuned to
  move like a live market — a steeper wickets-in-hand factor and a
  logistic scale that shrinks as the innings runs out of balls, so a
  late wicket or boundary produces a sudden price jump and a rising
  required run rate drags the chasing price out quickly. Every selection
  carries `prevOdds` and `trend` (`up`/`down`/`same`) versus the
  previous poll, so a UI can draw arrows/flashes.
- **Betting:** bets are accepted on upcoming **and live** real matches
  via `POST /bets`; odds are locked at placement time.
- **Settlement:** the first poll that sees a match `Complete` settles its
  open bets exactly once, reusing the shared `settleEvent()` logic. The
  winner is parsed from the feed's status text ("Sri Lanka A won by
  1 wkt"). **Drawn / abandoned / no-result / washed-out / tied-with-no-
  stated-winner matches are VOID** — all stakes are refunded through the
  ledger (`settleEventVoid`). If a winner cannot be parsed confidently,
  bets are left **open** and a warning is logged — the system never
  guesses a result.
- **Restarts:** real events and their open bets persist in SQLite and
  survive restarts; the poller simply re-polls and dedupes by source
  match id (`cbz-<matchId>`).
- **Coverage limit:** `/api/home` is a homepage window (~6 matches
  around "now", roughly 1–2 days of fixtures ahead). It is not a full
  calendar; the window rolls forward as the poller keeps running.
- **ToS / licensing:** the Cricbuzz endpoint is **unofficial and
  undocumented** — no developer program, no SLA, and the shape can
  change without notice (parsing is defensive). Cricbuzz's terms
  restrict automated copying of their data; this integration is for
  **local, non-commercial learning use only**. Any public or commercial
  use needs a licensed feed (CricAPI paid, Roanuz, Sportradar, …).

> Removed on Meer's direct order (2026-11-30 — "jo match real me chal
> rahi hai wahi chale, fake koi bhi nhi"): the **simulated live-cricket
> engine** (`server/live.js`, deleted) and the **hand-seeded fake
> fixtures** no longer exist. `GET /sports/events` serves real matches
> only, fake event ids return 404 and cannot take bets, and
> `GET /sports/live` returns `{ live: null }` when no real match is on.
> At removal time there were **zero open bets** on any fake event, so no
> stakes needed refunding.

> Honest limit: the cloned frontend template does **not** render these
> events itself — its Sports / Live Sports pages embed a third-party
> sportsbook in an iframe (see "Deliberately NOT built" above). Real
> matches are visible through the demo API (`GET /sports/events`,
> `GET /sports/live`), not inside the template's iframe pages.

## Betting exchange — back / lay (added 2026-11-30)

A Betfair-style **exchange** on top of the same real matches, in
`backend/server/exchange.js`. It covers the **Match Winner market only** —
the over/fancy/session markets stay bookmaker-style (`POST /bets`).

How it differs from the bookmaker flow: there is no house price. A
**backer** offers to bet ON a selection at odds they choose; a **layer**
offers to bet AGAINST it. The engine matches opposite offers and the bet
is between the two users.

- **Offers** — `POST /exchange/offer { eventId, selection, side, odds, stake }`.
  The `stake` is always the *backer* stake the offer represents. Escrow
  (play credits) is locked at placement, ledger type `exchange_lock`:
  a back offer locks `stake`; a lay offer locks its **liability**
  `round(stake × (odds − 1))` — what the layer pays out if the selection
  wins. Odds must be 1.01–1000; the event must be a real (`cbz-*`)
  upcoming or live match.
- **Matching** — a new back at price P matches resting lays with
  odds ≥ P (best/highest first, then oldest); a new lay at P matches
  resting backs with odds ≤ P (best/lowest first). Matches happen at the
  **resting offer's price**, so the taker gets price improvement — a
  layer matched below their requested odds is refunded the
  over-reserved liability immediately (`exchange_refund`). Partial fills
  are normal; the remainder keeps resting. A user never matches their
  own offer.
- **Book** — `GET /exchange/book/:eventId` returns, per Match Winner
  selection, the Betfair-style ladders: `availableToBack` (resting lay
  offers, top 3 price levels with unmatched amounts) and
  `availableToLay` (resting back offers), the model odds as reference,
  and matched volume in API-NG style — `totalMatched` for the market and
  per selection (cumulative matched backer stake; it is history and does
  not shrink at settlement). `GET /exchange/my-offers` exposes each
  offer with Betfair order fields `sizeMatched` / `sizeRemaining`;
  `POST /exchange/cancel/:offerId` refunds the unmatched remainder.
- **Settlement** — matched pairs settle inside the existing
  `settle.js` flow, off the **same** winner/void outcome as the
  bookmaker bets, so the two can never disagree. The winner of a pair
  receives the whole pot (backer stake + layer liability, ledger
  `exchange_win`); on a void match both sides are refunded in full, and
  any still-resting escrow on the event is refunded too. No commission.
- **Liquidity bots (disclosed)** — a fresh exchange has no other users,
  so the book would be empty. Two internal accounts,
  `bot-market-1@sahara.local` and `bot-market-2@sahara.local`
  (`is_bot = 1`, 1,000,000 play credits each, random unrecorded password
  — they can never log in, and they are excluded from rankings and user
  lists), keep standing offers around the model odds: bot 1 **lays**
  slightly above model odds, bot 2 **backs** slightly below, stakes
  200–2000. Their resting offers are cancelled and re-posted after every
  30 s real-data poll. One deliberate simplification vs Betfair: the two
  bots never match *each other* (their prices straddle the model odds,
  so they would cross and empty the book every cycle) — users can always
  match bots and each other.

## Verification (2026-11-30, against the running server)

- **Base flow:** register → login → wallet → top-up → bet → settle, all
  via curl, and covered by the automated suite (`backend/tests/`,
  **32/32 passing** — including parser/winner-extraction tests against a
  saved real Cricbuzz payload, win/void/unparseable settlement driven
  through the production ingest path with fabricated Complete payloads,
  fancy line computation, over/session/innings-total settlement, a
  wicket-swing sharpness test and trend-field tests).
- **Exchange (live, against the running server):** after a restart the
  bot-posted book was live within one poll cycle — e.g. Mumbai vs
  Andhra (live): model 1.71/2.14, book showed lay 1.76 × 881 available
  to back and back 1.66 × 968 available to lay. A throwaway account then
  backed **Baroda @ 1.96 for 300** against bot 1's resting lay on the
  upcoming Baroda vs Delhi match: fully matched at 1.96 (pair liability
  288), balance 5,000 → 4,700, market `totalMatched` 0 → 300; a second
  offer (back Delhi @ 900 × 150) rested unmatched and its cancel
  refunded the full 150. The demo account did the same place/cancel
  round-trip and ended exactly at **10,000** with no open offers. Bot
  accounting reconciles to the credit (bot floats = balance + held
  escrow + matched-pair escrow); zero bot-vs-bot pairs; no negative
  balances. The 8 exchange unit/e2e tests cover escrow maths for both
  sides, full + partial matching, price improvement, cancel refunds,
  win/lose/void settlement and bot behaviour.
- **Real data live:** `GET /sports/events` returned 6 real matches —
  New Zealand vs India (2nd Test, Stumps: NZ 356 & 307/5, IND 246 &
  115/1, "India need 303 runs"), Mumbai vs Andhra (live T20, Mumbai
  99/3), Vidarbha vs Kerala (live T20, Kerala chasing 180), Pakistan A vs
  Sri Lanka A (Complete — "Sri Lanka A won by 1 wkt"), Baroda vs Delhi
  and Abu Dhabi Knight Riders vs MI Emirates (upcoming, 1.90/1.90).
- **Movement + delay:** two samples ~48 s apart — Kerala advanced
  17.1 → 17.2 overs ("need 49 in 17 balls" → "need 49 in 16 balls") and
  their odds moved 18.74 → 20.19 on that single ball; at both instants
  the backend matched the freshest source payload exactly (see the
  delay note in "Real cricket data" — end-to-end ≈30–90 s, floor ~30 s).
- **Real bets (live, against the running server):** demo login → bet 100
  on Mumbai (live vs Andhra, Match Winner) @ 1.07 locked → balance
  10,000 → 9,900. Later, a **live fancy bet**: 100 on
  `Current Over Runs (Over 19)` — Over 3.5 @ 1.73 on Vidarbha vs Kerala —
  settled automatically as **lost** within ~55 s when Kerala were bowled
  out for 134 (over 19 actual: 0 runs; the same poll also settled
  Kerala's Innings Total at 134 and Fall of Next Wicket at 134, and the
  match result "Vidarbha won by 45 runs"). (Demo state was reset clean
  afterwards — fresh DB, demo balance back to 10,000, no leftover bets.)
- **Real-only listing:** after the simulated engine and seeded fixtures
  were removed (see above), `GET /sports/events` contains only
  `real: true` entries — 6 of 6 — and `GET /sports/live` returns a real
  live match or `{ live: null }`.
