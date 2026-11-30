# Sahara Learning Demo — Provider & Licence Requirements

Date: 30 November 2026. Status: **learning demo, virtual credits only, zero budget**.
The owner will provide nothing (no licence document, no provider credentials, no
money, no input). This document states what real provider games and a real licence
actually require, so nobody mistakes the demo for a real gambling operation.

## The one thing to understand first

**A licence document alone does not connect games.** A real casino/sportsbook needs
TWO separate things, and the licence is only one of them:

1. **A gambling licence** — issued by a regulator (e.g. Malta Gaming Authority,
   UK Gambling Commission, Curaçao, Gibraltar, Isle of Man) to a registered
   operating company. It is a legal permission, not a technical key.
2. **A commercial operator account with each game provider** — a signed contract,
   API credentials and a wallet callback integration. Providers only hand these to
   a licensed operator company with a real business identity, bank account and
   compliance checks. **An agent cannot create these for the owner** — they require
   the owner's company registration, directors, identity documents, bank details
   and signature.

Without (2), every launch call in this project returns the demo mock. The backend
handlers in `backend/server/index.js` prove this — they are all wired to the same
mock:

```js
route('POST', '/riseup/opengame', openGameMock);
route('POST', '/loginx_pragmatic/opengame', openGameMock);
route('POST', '/multigames/casino/opengame', openGameMock);
route('POST', '/zeus/casino/getGame', openGameMock);
```

`openGameMock` returns `{ mocked: true, url: null, note: 'Demo: real game
providers/engines are NOT included. This endpoint only shows the expected
response shape.' }` — there is no provider URL, key or secret anywhere in the
repo, and none can be invented.

## Per provider

### Pragmatic Play (via `loginx_pragmatic` — POST /loginx_pragmatic/opengame)

- **What it needs:** a commercial contract with Pragmatic Play (direct) or via an
  aggregator; operator account + API credentials (operator token / secure login);
  a game-launch session flow that returns a real game URL; and **wallet callback
  endpoints** the provider calls to debit/credit the player's balance
  (balance / debit / credit / rollback, signed requests). The demo backend has
  none of these — only the mock above.
- **Where an operator gets it:** Pragmatic Play's commercial/partnership team
  (pragmaticplay.com) or an aggregator (e.g. SoftSwiss, EveryMatrix, Slotegrator)
  that resells access.
- **Licence:** required. Pragmatic Play only supplies licensed operators; the
  licence must cover the jurisdictions the site targets (common ones: Malta MGA,
  UK UKGC, Gibraltar, Curaçao, plus local licences such as Italy ADM or Germany
  GGL for those markets). Certification of the games per jurisdiction is also
  required.
- **Cost / time:** PAID — commercial revenue-share contract (no free tier).
  Direct API integration typically 8–12 weeks; via an aggregator 2–4 weeks plus
  the aggregator's fee (commonly ~4–6% of GGR).
- **Zero-budget status: NOT POSSIBLE.** Free alternative chosen: our own
  client-side demo games (Aviator / Chicken / Turbo / Racing crash games,
  `src/sections/demo-games/`), virtual session credits, clearly labelled Demo.
  They do not pretend to be Pragmatic Play games.

### Riseup (POST /riseup/opengame)

- **What it needs:** a Riseup operator account + API credentials and a launch
  endpoint that returns a real game URL. Nothing of the kind exists in this repo.
- **Where an operator gets it:** Riseup's commercial team / aggregator.
- **Licence:** required — same licensed-operator rule as above.
- **Cost / time:** PAID commercial contract; no free tier.
- **Zero-budget status: NOT POSSIBLE.** Free alternative chosen: same own demo
  games; the Riseup launch buttons show the honest demo notice
  (`src/sections/demo-games/demo-notice.tsx`).

### Zeus (POST /zeus/casino/getGame, /zeus/casino/list, /zeus/casino/providergame)

- **What it needs:** a Zeus operator account + API credentials and a launch flow
  returning a real game URL. The demo backend only serves the static mocked
  catalog (`CASINO_GAMES`) for list calls and the mock for getGame.
- **Where an operator gets it:** Zeus provider commercial team / aggregator.
- **Licence:** required — licensed operators only.
- **Cost / time:** PAID commercial contract; no free tier.
- **Zero-budget status: NOT POSSIBLE.** Free alternative chosen: the mocked
  catalog is browsable, and launching a game shows the honest demo notice.

### Multigames (POST /multigames/casino/opengame, /gamelist, /provider,
### /liveCasinolist, /virtualgamelist, /searchgame, /history)

- **What it needs:** a Multigames operator account + API credentials and a launch
  flow. The demo backend serves the static catalog for the list endpoints and
  the mock for opengame.
- **Where an operator gets it:** Multigames commercial team / aggregator.
- **Licence:** required — licensed operators only.
- **Cost / time:** PAID commercial contract; no free tier.
- **Zero-budget status: NOT POSSIBLE.** Free alternative chosen: catalog
  browsing works; launching shows the honest demo notice.

### Sportsbook iframe providers (template, now unused on Sports/Live)

- **Turbostars** (`https://Betgold216-wde40vow.turbostars.gg/?locale=fr&cid=Betgold216`,
  used by the old `src/sections/sports/view/sports.tsx` and `esports.tsx`) and
  **stage.sportbook.work** (`https://stage.sportbook.work/live?locale=fr&cid=Betgold216-stage`,
  old `sports-live.tsx`): third-party hosted sportsbook iframes that need a
  commercial white-label/operator account with that provider (client id `cid`,
  locale, auth token). They are **not** connected to this demo's backend and
  never showed its real matches — the Sports and Live Sports pages no longer
  render them. The esports page no longer renders its iframe either.
- **Licence:** a real sportsbook white-label also requires a licence and a
  commercial contract.
- **Cost / time:** PAID.
- **Zero-budget status: NOT POSSIBLE.** Free alternative chosen: our own
  live-matches view built on the demo backend's real cricket feed
  (GET /sports/live, GET /sports/events, POST /bets) plus the back/lay exchange
  (GET /exchange/book/:eventId, POST /exchange/offer) — real matches, virtual
  credits, no provider needed.

## The licence itself

- **What it is:** permission from a regulator to operate real-money gambling.
  It is granted to a company, not to a website, and it costs money (application
  fee, annual fee, compliance audits, responsible-gambling systems, anti-money-
  laundering controls, segregated player funds). Typical examples: Malta (MGA),
  United Kingdom (UKGC), Curaçao, Gibraltar, Isle of Man.
- **Can it be obtained for free? No.** There is no free gambling licence.
- **Does the owner have one?** He says one exists but gave no document, no
  number, no jurisdiction and no details, and has said he will provide nothing.
  Even if a licence document existed, it would not by itself connect any game —
  the provider contracts and credentials in the table above would still be
  missing, and they cannot be created without the owner's business identity.
- **Zero-budget status: NOT PURSUED.** The site therefore stays a **learning
  demo with virtual credits only — no real money, no payments, no real provider
  games.**

## What the demo DOES have (free, working)

- Real live cricket matches + odds from the Cricbuzz feed via the demo backend
  (GET /sports/live, GET /sports/events) — shown on Sports / Live Sports with
  demo betting (POST /bets, GET /bets) in virtual credits.
- Back/lay exchange on real matches (GET /exchange/book/:eventId,
  POST /exchange/offer, GET /exchange/my-offers, POST /exchange/cancel/:offerId)
  with disclosed liquidity bots.
- Demo wallet: balance (GET /wallet), demo top-up (POST /wallet/topup),
  transactions (GET /wallet/transactions).
- Own playable client-side demo games (Aviator, Chicken, Turbo, Racing) with
  session-only virtual credits, plus an honest demo notice wherever a provider
  game would launch.
- Browsable mocked casino catalog (POST /casino/gamelist and friends) and
  jackpot / ranking / tournaments data from the demo backend.

## If the owner ever wants real games (future, not now)

1. Register a company and obtain a gambling licence in the target jurisdiction(s)
   (paid, months of work, lawyers/compliance).
2. Sign commercial contracts with each provider (or one aggregator) using the
   licensed company's identity — this yields the API credentials and wallet
   callback requirements.
3. Replace `openGameMock` in `backend/server/index.js` with real launch calls
   (signed requests, real game URLs) and implement the provider wallet callbacks
   against the real-money ledger.
4. Replace the Cricbuzz unofficial feed with a licensed sports data feed for any
   public/commercial use.

None of the above can be done by an agent, for free, or without the owner.
