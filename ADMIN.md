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
| `GET` | `/admin/users` | All users (bots excluded) |
| `GET` | `/admin/bets` | All bets, with user e-mail + match label |
| `GET` | `/admin/transactions` | All wallet transactions, with user e-mail |
| `POST` | `/admin/topup` | `{ userId, amount }` — credit 1–100 000 virtual credits to a user (bots blocked) |

Public endpoints the panel also reads: `GET /` (backend status) and
`GET /sports/live` (live match).

## Deliberately NOT included

- No user deletion, no bet cancellation, no odds editing — read-only
  except the demo top-up. Those would need their own approval.
- No link to `/admin` in the main site navigation — reach it directly at
  `/admin`. (The main nav items are i18n keys; adding one without a
  translation would render a blank label.)
- The demo player account (`demo@sahara.local` / `demo1234`, 10,000
  credits) is unchanged and is NOT an admin — logging in with it shows
  "Accès refusé" on `/admin`.
