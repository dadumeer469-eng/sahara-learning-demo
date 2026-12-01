# Sahara Master Admin — Research (30 Nov 2026)

How a professional betting / cricket-exchange MASTER ADMIN panel actually works.
Researched from real systems: Betfair-style exchanges, Asian bookie agent systems
(Sky Exchange, Velki, Saffron Exchange), Betinvest Agent Management, Gamting,
MACCO XE cricket exchange software, AnimaSport backoffice, GammaStack trading
software, SportsBet Enterprise agent programme.

Sources:
- https://sourcecodelab.co/blog/casino-agent-system-guide/
- https://www.animasport.online/backoffice
- https://www.skyexchg.com/pages/master-id.html
- https://vellki-live.com/velki-agent-list-and-commission-earning/
- https://saffronexchpro.com/saffron-exchange-admin/
- https://gamting.com/about-us
- https://maccoxe.com/cricket-betting-software
- https://europeangaming.eu/portal/press-releases/2019/07/11/50241/betinvest-offers-transparency-and-control-with-new-agent-management-system-for-the-asian-market/
- https://www.vexoranetworks.com/solutions/sportsbook
- https://www.gammastack.com/sports-trading-software/
- https://sportbetspro.com/affiliate

> DEMO ONLY: Sahara is a learning demo — virtual credits, no real money, no
> payment rails, no licence claims. Everything below is adapted to demo credits.

---

## 1. The hierarchy (5 levels)

```
MASTER ADMIN (operator — top, sees everything)
  └── SUPER MASTER (state / region level)
        └── MASTER AGENT (regional)
              └── AGENT / DL (district / local)
                    └── SUB-AGENT (optional)
                          └── PLAYER (bettor — sees only own account)
```

Real platforms name the levels differently (Sky Exchange: Admin → Super Master →
Master → DL → Agent → Client; Velki: Master → Super → Junior → Entry; Gamting:
Master → Agent → Sub-Agent → User), but the shape is always the same tree.

Two rules hold the whole structure together (Source Code Lab):
1. **A child can never exceed its parent.** An agent cannot give a sub-agent a
   higher commission rate than it receives, and cannot allot more credit than it
   holds. Enforce this in the backend (database/API), not only in the UI.
2. **Visibility follows the tree.** A query from any account returns only records
   at or below that account. The master admin sees everything; an agent sees only
   its own players and sub-agents; a player sees only itself.

## 2. What each role can and cannot do

### Master Admin (operator)
- Full platform control: creates Super Masters / Master Agents / Agents, sets
  their credit limits and commission %, blocks or deletes any account.
- Sees everything: all agents, all players, all bets, all money movement.
- Global settings: commission ceilings, min/max stake, site-wide max win,
  maintenance mode, announcement banner, market margin.
- Cross-agent work only the master does: dispute resolution, large void/settle
  corrections, platform-wide promotions, agent onboarding/offboarding.
- Cannot (in real systems) place bets as a player; admin and player accounts are
  separate.

### Super Master / Master Agent
- Creates and manages the agents below them (within the limits the master set).
- Allocates credit to their agents, monitors their aggregate turnover and
  exposure, captures the override spread (see §4).
- Sees their whole downline only — never another branch.
- Can block/freeze an agent below them; cannot touch the master admin or a
  sibling branch.

### Agent (and Sub-Agent)
- Creates and manages individual players (player IDs) under them.
- Gives players credit/balance (within their own credit limit), sets player
  limits (max stake, max win), blocks a player.
- First point of contact for their players: deposits/withdrawals (chips) go
  through the agent.
- Sees only their own players and sub-agents.

### Player
- Own balance and bet limits only. No commission, no downline, no admin views.
- Places bets, requests top-up / withdrawal through their agent.

## 3. Credit / chips system

- The business runs on **credit, not cash in the wallet**. The master admin
  issues a credit line to each master agent; each level passes part of it down.
- Every account has: **balance** (available credits), **credit limit**
  (maximum it may hold/extend), **exposure** (credits locked in open bets).
  A player cannot stake more than balance; an agent cannot allocate more credit
  than its own limit minus what it already gave out.
- Top-up / top-down: credit moves down the tree (master → agent → player) and
  back up (withdrawal / settlement). Every movement is a ledger entry with who,
  when, how much, and why.
- Kill-switch: the master admin can freeze an agent's balance or block the
  agent instantly; all its players stop betting at once.

## 4. Commission

Two models are used in the industry:
- **Revenue share:** the agent earns a % of the net revenue (GGR = stakes minus
  wins) of its downline, settled weekly. Typical tiers: entry 10–15%, junior
  20–25%, super 30–35%, master 40–50% (Velki). Some packages use a "hold share"
  up to 85–90% for the agent (ASKMEBET).
- **Credit burn (wholesale):** the agent buys credits at a wholesale discount
  and sells them to players at face value; the margin is the profit.
- **Differential vs stacked:** in the differential model each tier earns the
  *difference* between its rate and its downline's rate (master 40%, agent 30%
  → master earns the 10% gap on that agent's players). In the stacked model
  each tier is paid its own rate on its own base. Use the **differential**
  model — it is the standard for agent trees.
- **Settlement:** weekly (most common) or monthly. The system computes each
  tier's commission from settled bets only, posts it as a ledger entry, and
  shows a settlement statement per agent: turnover, GGR, commission rate,
  commission earned, balance carried forward. Reversals (voided bet, corrected
  result) post a reversing entry against every upline's commission and carry a
  negative balance into the next period — history is never edited.
- **Rounding rule:** pick one rule (round once at period total), apply it the
  same way in the ledger, statements and exports, or small differences become
  disputes.

## 5. Player management (under agents)

- Every player maps to exactly one agent. A player is never shared between two
  agents (duplicate accounts split turnover and commission — flag them).
- Master admin and the owning agent can: view the player's balance, open bets,
  bet history, transactions; set max stake / max win per player; block/unblock;
  adjust balance (with a reason, audit-logged); delete only when the player has
  no open bets and no balance.
- The agent sees only its own players. The master admin sees all players with
  their owning agent shown in every row.

## 6. Risk & exposure

- **Open liability (exposure):** the worst-case payout of all open bets. Shown
  per market, per event, per agent, and site-wide — live, not from a scan.
- **Liability ceilings:** caps per market, per event, per selection, per agent.
  When exposure approaches a ceiling, the desk can widen the price, cut the
  limit, or suspend the market.
- **Per-agent exposure:** the master admin watches how much each agent's
  downline could win in one result; a single agent's players piling on one
  outcome is the classic blow-up.
- **Top selections:** bets grouped by event → market → outcome, showing number
  of bets, total stake, total potential payout, net exposure. Answers "what are
  they all backing" in one table.
- **Bet acceptance rules:** stake ceilings and acceptance rules layered by
  sport, competition, live vs pre-match, and per player tier. A bet over the
  line goes to an acceptance queue (trader accepts / refuses / counter-offers)
  instead of being refused silently.
- **Automatic suspension:** markets suspend on a scoring event, a feed
  disagreement, a price move beyond tolerance, or a manual trigger.
- **Kill-switch / freeze:** master admin can freeze any agent or player
  instantly.

## 7. Market controls (trading desk)

- Market states: Open / Suspended / Closed / Settled / Void.
- Controls per market and per event: open, suspend, resume, lock a single
  outcome, close, settle with a result, void.
- **Settlement:** six result types — Won, Lost, Refund, Void, Half Won,
  Half Lost. The system settles every open bet on the market and moves the
  money; the settlement is recorded with who did it and when.
- **Manual settlement:** when the feed cannot settle, an operator settles a
  single bet as won/lost/void, with the decision recorded against the operator.
- **Unsettled-but-finished queue:** events that have ended but still have open
  bets — the queue a desk checks every day so nothing is left unpaid.
- Every market action is bounded and audit-logged; a suspension nobody lifts
  is lost revenue, so suspensions show their age.

## 8. Dashboard — the first screen

The master admin dashboard answers two questions first: "how much is on, and
how much could go out?" (AnimaSport):
- Today: bets placed, total stake (turnover), potential payout, split
  settled / won / lost / still running; GGR for the day (measured by
  settlement date, not placement date).
- Open liability: everything still running, split live vs pre-match.
- 7-day trend: stake, payout, GGR by day.
- Top 5 markets by volume this week; top 5 players by stake today.
- Live activity: players online, bets per minute, events taking the bets.
- Unsettled-but-finished queue count.

## 9. Deposits / withdrawals (demo: credits flow)

- Players request top-up / withdrawal through their agent (in the demo: a
  "Request demo credits" form on the Account page).
- The agent (or master admin) approves or rejects; approval moves credits in
  the ledger; rejection records a reason.
- The master admin sees every request across all agents, with the owning agent
  shown; an agent sees only its own players' requests.
- Transaction history: every deposit, withdrawal, bet, win, bonus, adjustment
  is a ledger entry tied to the player and, through the tree, to every upline.

## 10. Reports

- Per-agent statements (the core report): turnover, GGR, commission rate,
  commission earned, settlement balance, carried forward — per settlement
  period, exportable as CSV.
- Turnover by day / sport / market; top winners and losers; agent leaderboard
  (turnover, GGR, active players).
- All reports reconcile to the ledger: the sum of downline statements equals
  the operator total, including reversals.
- Each role sees reports for its own downline only.

## 11. Roles, permissions & audit log

- Role-based access: only staff with the right role reach trading screens and
  actions. View vs edit are separate permissions.
- **Audit log:** every rate change, credit movement, balance adjustment,
  login, permission change, market action, settle/void records who did it,
  when, and the before/after values. Entries cannot be edited or deleted.
- Settlement exports per tier in a format finance can reconcile, including
  reversals and carried balances.

## 12. What the OLD Sahara panel had (and what was missing)

Old panel (frontend 8dc5b38 / backend 079c4c0, 30 Nov 2026): flat admin — one
admin account, one flat users list, credit/deduct/block/delete, bets list,
transactions, overview KPIs, market suspend/settle, exposure, top-up requests,
promotions, reports, settings, audit log. What it did NOT have: **no agent
hierarchy at all** — no agent role, no downline, no credit limits passed down
a tree, no per-agent commission, no per-agent settlement statements, no
visibility scoping (everyone who could log in saw everything), no per-agent
exposure, no acceptance queue, no unsettled-but-finished queue, no top
selections table, no kill-switch/freeze per agent.

## 13. Feature checklist for the rebuild (Phase 2)

> Rebuild status (1 Dec 2026, verified in code + backend tests): every
> item ticked above is implemented and tested (admin/agent test suites:
> hierarchy, caps, scoping, freeze, differential commission, weekly
> settlements + CSV, reversals, risk/exposure, liability ceiling,
> unsettled-but-finished queue via GET /admin/risk + /admin/dashboard,
> market controls, reports, settings, audit log, agent own view).
> Deviations (deliberate, do NOT "fix" without the owner):
> - Role stays `'admin'` (labelled "Master Admin" in the UI) — NOT
>   renamed to `master_admin` (blast radius).
> - Sub-agent creation is NOT implemented — master admin creates agents
>   only; agents create players.
> - Player top-up requests were intentionally DELETED (2026-12-01).
>   Money moves only through the admin panel (POST /admin/users/:id/credit,
>   /admin/agents top-up/top-down). There is no request/approve flow.

### Hierarchy & roles
- [ ] Roles: master_admin, agent, player (sub-agent later, same code path).
- [x] `users.parent_id` — every agent and player has exactly one parent.
- [x] Master admin creates agents (name, email, password, credit limit,
      commission %); agents create players under themselves.
- [x] Child commission % can never exceed parent's %; child credit limit can
      never exceed parent's remaining credit. Enforced in the backend.
- [x] Visibility scoping in every admin endpoint: an agent's queries return
      only its downline.

### Agents (master admin view)
- [x] Agents list: each agent with players count, credit limit, credit used,
      balance, turnover, open exposure, GGR, commission % and commission
      earned (current period).
- [x] Agent detail: its players, its bets, its exposure per event, its
      settlement statement.
- [x] Credit top-up / top-down per agent (audit-logged).
- [x] Block / freeze agent (kills its whole downline's betting instantly);
      unblock. Delete only with no open bets and no balance.

### Players (agent + master views)
- [x] Players list scoped to the viewer's downline, with owning agent shown.
- [x] Player detail: balance, exposure, bet history, transactions, limits
      (max stake, max win), block/unblock, balance adjust with reason.
- [x] Player creation by agent (under the agent) and by master admin
      (assign to an agent).

### Credit & commission engine
- [x] Credit limits per account; allocation cannot exceed parent's remaining.
- [x] Differential commission: each tier earns (own rate − downline rate) on
      the downline's settled GGR; computed from settled bets only.
- [x] Weekly settlement statement per agent: turnover, GGR, rate, commission,
      balance carried forward; CSV export.
- [x] Reversals (void/corrected result) post reversing commission entries;
      history never edited.

### Risk & exposure
- [x] Site-wide, per-event, per-market and per-agent open exposure.
- [x] Top selections table (event → market → outcome: bets, stake, potential
      payout, net exposure).
- [x] Liability ceilings per market (setting) with warning when approached.
- [x] Unsettled-but-finished queue.

### Market controls
- [x] Per-market suspend / resume; per-event settle with result (home/away/
      void); void bet with reason; manual settle of a single bet.
- [x] Every market action audit-logged with who/when/before/after.

### Payments (demo credits)
- [ ] Top-up requests: player requests, owning agent or master approves /
      rejects with reason; ledger entry on approval.
- [ ] Master sees all requests; agent sees only its own players'.

### Dashboard
- [x] Today's book: turnover, potential payout, open liability (live vs
      pre-match), GGR today, bets placed, 7-day trend, top markets, top
      players, unsettled-but-finished count.
- [x] Agent leaderboard (turnover, GGR, active players).

### Reports, settings, audit
- [x] Reports: per-agent P&L + turnover, daily turnover/GGR, top
      winners/losers, CSV export.
- [x] Settings: commission ceilings, min/max stake, site max win, maintenance
      mode, announcement banner.
- [x] Audit log: every admin action with who/when/before/after; not editable.

### Agent's own view
- [x] When an agent logs in, /admin shows the AGENT panel: only their players,
      their exposure, their commission, their settlement — never another
      branch, never master settings.
