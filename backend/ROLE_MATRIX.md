# Sahara Backend — /admin/* Guard Matrix

Audited 2026-12-01 against `server/index.js` (branch `main`) + `server/agents.js`.
Roles: `admin` = Master Admin, `agent` = Agent, `user` = Player.
Guards (all read the role from the `users` table server-side, never the token):
- `requireAdmin` — role `admin` only, else 403.
- `requireStaff` — role `admin` or `agent`, else 403 (players get 403 on every staff route).
- `requireUser` — any logged-in, unblocked user; also enforces the kill-switch:
  a blocked ancestor (frozen agent) makes the whole downline 403 on every
  `requireUser` endpoint, including the betting endpoint `POST /exchange/offer`.

Scoping helpers (`server/agents.js`): `visibleIds()` (master → `null` = no
filter; agent → own downline ids incl. self), `downlineIds()`,
`isInDownline()`, `blockedAncestor()`, `remainingCredit()`.

## Matrix

| Route | Guard | Agent scoping | Notes |
|---|---|---|---|
| GET /admin/stats | requireStaff | `visibleIds()` | users/bets/stakes/balance scoped to downline |
| GET /admin/users | requireStaff | `visibleIds()` | master row + other branches excluded |
| GET /admin/bets | requireStaff | `visibleIds()` via `adminReports` | legacy bets + offers + pairs, scoped |
| GET /admin/matches | requireStaff | `visibleIds()` via `adminReports.matchSummaries` | matches with no downline bets are omitted |
| GET /admin/matches/:eventId | requireStaff | `visibleIds()` via `adminReports.matchReport` | bets/users scoped; house-bot rows + house `adminProfit`/`adminLoss` are NOT branch-scoped (see Observations) |
| GET /admin/transactions | requireStaff | `visibleIds()` | |
| POST /admin/topup | requireStaff | agent: target must be a `user` in own downline; amount ≤ `remainingCredit()` | master: any non-bot, non-admin target |
| POST /admin/users | requireStaff | agent: role forced to `user`, parent forced to self; `initialBalance` ≤ parent `remainingCredit()` | master: creates agents (`role: agent`) or players (named agent parent, else master) |
| PATCH /admin/users/:id/block | requireStaff | agent: target in own downline AND target is not an `agent` | master/admin + bots can never be blocked |
| POST /admin/deduct | requireStaff | agent: target in own downline (see Gap 3 — no role check) | master: any non-admin, non-bot target; never overdraws |
| POST /admin/users/:id/credit | requireStaff | agent: target must be a `user` in own downline; add ≤ `remainingCredit()` | master topping an agent: balance ≤ agent `credit_limit` |
| DELETE /admin/users/:id | requireStaff | agent: target in own downline (see Gap 5 — no role check) | refuses admin/bots, non-zero balance, open bets/offers/pairs, agents with players |
| POST /admin/users/:id/role | requireAdmin | — (agent 403) | promote/demote rules + caps enforced; self + master demotion refused |
| GET /admin/overview | requireStaff | `visibleIds()`; audit slice is own entries only for agents | |
| GET /admin/users/:id | requireStaff | `isInDownline()` else 403 | detail incl. unified bet history + per-match P/L for that user only |
| PATCH /admin/users/:id/limits | requireStaff | agent: target in own downline (see Gap 4 — no role check) | refuses admin/bot targets |
| POST /admin/bets/:id/void | requireAdmin | — (agent 403) | refunds stake, audit-logged |
| GET /admin/events | requireAdmin | — (agent 403) | master-only event/market listing |
| POST /admin/events/:id/markets/:marketName/suspend | requireAdmin | — (agent 403) | |
| POST /admin/events/:id/markets/:marketName/resume | requireAdmin | — (agent 403) | |
| POST /admin/events/:id/settle | requireAdmin | — (agent 403) | |
| GET /admin/exposure | requireStaff | `visibleIds()`; layer side of pairs only when layer in downline | per-event exposure + top backers, scoped |
| GET /admin/promotions | requireAdmin | — (agent 403) | |
| POST /admin/promotions | requireAdmin | — (agent 403) | |
| PATCH /admin/promotions/:id | requireAdmin | — (agent 403) | |
| POST /admin/promotions/:id/grant | requireAdmin | — (agent 403) | |
| GET /admin/reports | requireStaff | `visibleIds()` | daily turnover/GGR, top winners/losers scoped |
| GET /admin/settings | requireAdmin | — (agent 403) | |
| POST /admin/settings | requireAdmin | — (agent 403) | |
| GET /admin/audit-log | requireAdmin | — (agent 403) | |
| GET /admin/me | requireStaff | own row only | picks master vs agent panel; agent sees own credit/commission |
| GET /admin/agents | requireStaff (fixed 2026-12-01, was requireAdmin) | agent: own row only (see Gap 1) | master: all agents + stats + master override |
| POST /admin/agents | requireAdmin | — (agent 403) | commission ≤ ceiling and ≤ master rate |
| GET /admin/agents/:id | requireStaff | agent: own id only, else 403 | players, bets, exposure, settlement for that agent |
| POST /admin/agents/:id/credit | requireAdmin | — (agent 403) | top-up ≤ agent credit limit; top-down ≤ balance |
| PATCH /admin/agents/:id/limits | requireAdmin | — (agent 403) | commission ≤ ceiling/master rate; limit ≥ credit already extended |
| GET /admin/players | requireStaff | `visibleIds()` | owning agent shown per row |
| GET /admin/settlements | requireStaff (fixed 2026-12-01, was requireAdmin) | agent: own settlement only (see Gap 2) | master: one statement per agent |
| GET /admin/settlements/:agentId | requireStaff | agent: own id only, else 403 | incl. commission entries (incl. reversals) |
| POST /admin/settlements/:agentId/generate | requireAdmin | — (agent 403) | idempotent; reversals kept |
| GET /admin/settlements/:agentId/export | requireStaff | agent: own id only, else 403 | CSV |
| GET /admin/risk | requireStaff | `visibleIds()`; `perAgent` is `[self]` for agents | top selections, liability ceiling, unsettled-finished queue |
| GET /admin/dashboard | requireStaff | `visibleIds()`; `leaderboard` is `[self]` for agents | today's book, 7-day trend, top markets/players |
| GET /admin/reports/agents | requireAdmin | — (agent 403) | per-agent P&L incl. master override |
| POST /admin/bets/:id/settle | requireAdmin | — (agent 403) | manual settle of one open bet |
| POST /admin/bets/:id/correct | requireAdmin | — (agent 403) | correction + reversing commission entries |
| GET /admin/tree | requireStaff | master: whole tree; agent: own subtree only | `{ tree: TreeNode[] }`, TreeNode = `{ id, email, username, role, balance, creditLimit, commissionPct, blocked, children }`; bots excluded |

## Gaps found by `tests/agent-role-routing.test.js` (all fixed 2026-12-01)

1. **GET /admin/agents was `requireAdmin`** — an agent got 403 on its own
   agents list. Fixed: `requireStaff`; an agent now gets exactly one row
   (its own `agentStats`), the master still gets all agents.
2. **GET /admin/settlements was `requireAdmin`** — an agent got 403 on its
   own settlements list. Fixed: `requireStaff`; an agent now gets exactly
   one statement (its own `computeSettlement`), the master still gets all.
3. **POST /admin/deduct let an agent deduct from itself** (only an
   `isInDownline` check, which includes self; no role check, unlike
   `/admin/topup` and `/admin/users/:id/credit`). Fixed: for a non-master
   caller the target must be a `user` in the caller's downline.
4. **PATCH /admin/users/:id/limits let an agent set limits on itself**
   (same missing role check). Fixed: same player-only rule for agents.
5. **DELETE /admin/users/:id let an agent delete itself** (a zero-balance,
   playerless agent passed the downline check, which includes self).
   Fixed: same player-only rule for agents — an agent can delete only
   players in its own downline.

## Observations (not changed — out of scope / pre-existing behaviour)

- `GET /admin/matches/:eventId` shows the house `adminProfit`/`adminLoss`
  and house-bot rows to agents (bets and human users are scoped, bots are
  not branch-scoped). Response shape was frozen by this task, so the
  house figures were left as-is; if the owner wants agents to see only
  their own P/L on a match, that is a follow-up, not a guard fix.
- `GET /admin/events` and `GET /admin/reports/agents` stay master-only
  (`requireAdmin`): trading-desk event controls and the cross-agent P&L
  report are master functions. Agents get events indirectly through the
  public `/sports/events` feed.
- `POST /admin/users` by an agent with `role: 'agent'` in the body does
  NOT 403 — it succeeds with the role forced to `user` (201). This is the
  pre-existing, already-tested behaviour (`tests/agent.test.js`): an agent
  may create players only, and the server enforces that by forcing the
  role rather than rejecting the call.
- Kill-switch: `requireUser` blocks a player whose ancestor agent is
  blocked on ALL authenticated endpoints (betting included), and a blocked
  user's own token is refused immediately. Verified in
  `tests/agent-role-routing.test.js` via `POST /exchange/offer`.

## Verification

- `tests/agent-role-routing.test.js` — master-only 403s, agent scoped
  200s, player 403 on every `/admin/*` route, kill-switch, credit caps,
  agent-caller role checks, and `GET /admin/tree` for master/agent/player.
- Full suite: `npm test` from `~/workspace/sahara-learning/backend` —
  all green (see task report for counts).
- `node --check server/index.js` — clean.
