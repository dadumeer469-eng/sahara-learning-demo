# Sahara Learning Demo — Admin Panel (ADMIN.md)

The site has an admin panel at **`/admin`** (same site, same template look, French UI).

## Demo admin account (seeded automatically)

| Field | Value |
|---|---|
| E-mail | `admin@sahara.local` |
| Password | `admin1234` |
| Role | `admin` |
| Balance | 0 virtual credits |

The account is seeded on first boot by `backend/server/db.js` (id `user-admin`).
It is a **demo account only** — the whole site runs on virtual play credits,
no real money, no payments, no withdrawals. Change the password only by
editing the seed and re-creating the database (the DB file is ephemeral on
Railway and re-seeds on boot).

## User management — admin only (no public registration)

**Public self-registration is disabled.** `POST /auth/register` always
returns **403** `{ error: "Registration is disabled — accounts are
created by the admin" }` (the route is kept so old clients get a clear
error instead of a 404). New accounts are created only by the admin,
from the `/admin` panel form or the API below. Login
(`POST /auth/login`) is unchanged for existing accounts.

- **Demo player:** `demo@sahara.local` / `demo1234`, 10,000 credits.
  It is NOT an admin — logging in with it shows "Accès refusé" on `/admin`.
- **Admin:** `admin@sahara.local` / `admin1234` (see above).

**Blocked accounts.** A blocked user cannot log in (`POST /auth/login`
returns **403**) and any token they already hold stops working
immediately (every authenticated request re-checks the flag
server-side). Blocking is an admin-only action; the admin account and
the two internal exchange bots can never be blocked.

**Deduct.** The admin can subtract virtual credits from a user. The
amount must be a positive integer, the user must exist, the target
must not be the admin or a bot, and the balance can never go below 0
(overdraft is refused). Each deduction is recorded as a `deduct`
wallet transaction.

**Delete.** The admin can delete a user, except the admin account and
the bots (403). Deletion is refused (400) while the user has any open
bets (`status` `open`/`pending`) or any open exchange exposure
(resting unmatched offers with escrow still held, or matched pairs
not yet settled). Only the user row is removed — the user's wallet
transactions are left as-is for the audit trail (they show with no
e-mail after deletion), and settled bets are never deleted.

## What the dashboard shows (all real data from the backend SQLite DB)

- **Totals:** registered users (excluding the two internal exchange bots),
  open bets, settled bets, total staked volume, credits in circulation,
  total top-ups — all in virtual credits.
- **Live data:** the real-data poller status (running / last success /
  matches tracked / source) and the currently live match from
  `GET /sports/live`.
- **Utilisateurs:** every registered user (e-mail, username, balance, role,
  registration date) with a per-user demo top-up control.
- **Paris:** every bet from every user (user, match, market, selection,
  stake, odds, potential return, status, date).
- **Transactions du portefeuille:** every wallet transaction (user, type,
  amount, balance after, note, date).
- Empty states are shown in French (`Aucun utilisateur`, `Aucun pari`,
  `Aucune transaction`). Data refreshes every 30 seconds.

## How access control works (real, server-side)

- `backend/server/db.js` adds a `role` column to `users` (`'user'` by
  default, `'admin'` for the admin account) and seeds the admin above.
- `backend/server/auth.js` signs JWTs that carry the role; the secret comes
  from `JWT_SECRET` (set on Railway), falling back to `SAHARA_JWT_SECRET`,
  then to a local dev fallback. Never commit a real secret.
- `backend/server/index.js` `requireAdmin()` reads the role **from the
  users table** on every request — never from the token or the client.
  Non-admin tokens get **403** on every `/admin/*` route.
- The frontend `/admin` page shows a login form when logged out, an
  "Accès refusé" card when the logged-in account is not an admin, and the
  dashboard only for admin-role accounts. The frontend gate is UX only;
  the backend is the enforcement point.

## Admin API (all require an admin JWT in the `Authorization` header)

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/admin/stats` | Totals + event counts + poller status |
| `GET` | `/admin/users` | All users (bots excluded), each with `blocked` + `role` |
| `GET` | `/admin/bets` | All bets, with user e-mail + match label |
| `GET` | `/admin/transactions` | All wallet transactions, with user e-mail |
| `POST` | `/admin/topup` | `{ userId, amount }` — credit 1–100 000 virtual credits to a user (bots blocked) |
| `POST` | `/admin/users` | `{ email, password, name?, initialBalance? }` — create a user (role is always `user`; password ≥ 6 chars; e-mail must be unique; `initialBalance` integer 0–100 000, default 0; a non-zero initial balance is recorded as a `bonus` transaction "Initial play credits set by admin") → **201** `{ user }` / **400** `{ error }` |
| `PATCH` | `/admin/users/:id/block` | `{ blocked: boolean }` — block / unblock a user → **200** `{ user }` / **403** `{ error }` (admin + bots can never be blocked) |
| `POST` | `/admin/deduct` | `{ userId, amount }` — subtract virtual credits (positive integer; no overdraft; admin + bots refused) → **200** `{ balance }` / **400** `{ error }` |
| `DELETE` | `/admin/users/:id` | Delete a user → **200** `{ success: true }` / **400** `{ error }` (open bets or open exchange exposure) / **403** `{ error }` (admin + bots) |

Public endpoints the panel also reads: `GET /` (backend status) and
`GET /sports/live` (live match).

## Deliberately NOT included

- No bet cancellation, no odds editing — read-only except the demo
  top-up, deduct and user management above. Those would need their own
  approval.
- No link to `/admin` in the main site navigation — reach it directly at
  `/admin`. (The main nav items are i18n keys; adding one without a
  translation would render a blank label.)
