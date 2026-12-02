'use strict';
// Storage: libSQL (SQLite-compatible) via a synchronous facade.
// - Local mode (default, and what tests use): a local libSQL file — same
//   behaviour as the old node:sqlite file, same on-disk format.
// - Turso mode: set TURSO_DATABASE_URL (+ TURSO_AUTH_TOKEN) and the same
//   code talks to the hosted Turso database, so users, bets and admin data
//   survive Railway restarts (the old local file was wiped on restart).
// The facade (server/dbFacade.js + server/dbWorker.js) keeps the
// node:sqlite call shape — db.prepare().get/.all/.run, db.exec — so NO
// other server file changes. The worker thread owns the real
// @libsql/client; the main thread blocks synchronously on each call,
// which preserves the single-threaded read-modify-write safety the money
// flows rely on (there are no explicit transactions anywhere in the code).
// ALL money here is VIRTUAL PLAY CREDITS. There is no real-money
// table, no payment data, and nothing here can touch an external account.
const path = require('node:path');
const { hashPassword } = require('./auth');
const { createSyncDb } = require('./dbFacade');
const ledger = require('./ledger'); // seed floats get ledger entries too (no cycle: ledger needs only node:crypto)

const TURSO_URL = process.env.TURSO_DATABASE_URL || '';
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
let db;
let dbMode;
if (TURSO_URL) {
  // Remote Turso database (libsql://... or https://...).
  db = createSyncDb({ url: TURSO_URL, authToken: TURSO_TOKEN || undefined });
  dbMode = 'turso';
} else {
  // Local libSQL file (default sahara-demo.db; tests override via SAHARA_DB).
  const DB_PATH = process.env.SAHARA_DB || path.join(__dirname, '..', 'sahara-demo.db');
  db = createSyncDb({ url: 'file:' + DB_PATH });
  dbMode = 'local';
}
db.init(); // blocks until the worker has a live connection (fail fast)

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  username TEXT,
  firstname TEXT, lastname TEXT,
  country TEXT, currency TEXT DEFAULT 'DEMO',
  password_hash TEXT NOT NULL,
  balance INTEGER NOT NULL DEFAULT 0,          -- virtual play credits ONLY
  free_bonus INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,                          -- topup | bet_stake | bet_win | bonus
  amount INTEGER NOT NULL,                     -- signed, in virtual credits
  balance_after INTEGER NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  -- RETAINED BUT UNUSED BY THE LIVE PATH (1 Dec 2026 Turso/live split):
  -- events now live in the in-memory mirror (server/liveStore.js),
  -- fed by the Crex poller; the live path never reads or writes this
  -- table. It stays in the schema so old rows / manual inspection keep
  -- working, and so a future export still sees the table. Do NOT
  -- re-add live reads/writes against it — that was the 1 Dec outage
  -- (every live endpoint blocked on the sync DB facade).
  id TEXT PRIMARY KEY,
  sport TEXT, league TEXT, home TEXT, away TEXT,
  start_time TEXT, status TEXT DEFAULT 'upcoming',  -- upcoming | live | finished
  result TEXT,                                       -- JSON: {homeScore, awayScore, winner}
  markets TEXT NOT NULL,                             -- JSON markets/odds snapshot
  live_state TEXT                                    -- JSON score snapshot (simulated live matches only)
);
CREATE TABLE IF NOT EXISTS bets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  market TEXT NOT NULL,
  selection TEXT NOT NULL,
  odds REAL NOT NULL,
  stake INTEGER NOT NULL,                      -- virtual credits
  potential_return REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',         -- open | won | lost
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE TABLE IF NOT EXISTS favorites (
  user_id TEXT NOT NULL, game_id TEXT NOT NULL,
  PRIMARY KEY (user_id, game_id)
);
-- ------------------------------------------------------------ scraped rates
-- RETAINED BUT UNUSED BY THE LIVE PATH (1 Dec 2026 Turso/live split):
-- scraped snapshots now live ONLY in the in-memory store
-- (server/liveStore.js); POST /api/scraped-rates no longer writes here
-- (that write went through the blocking libSQL facade and made scraper
-- pushes abort while the backend hung, 1 Dec 2026 outage). The table
-- stays in the schema for history/inspection only. Live rate snapshots
-- are NEVER persisted (SAVE-ONLY-ON-BET).
-- Full-market snapshots pushed by the Puppeteer scraper running on the
-- owner's PC (the reference exchange is blocked from cloud IPs, so the
-- scraper runs where the site loads). One row per match, keyed by the
-- normalised "home-vs-away" slug the scraper sends (e.g.
-- "abu-dhabi-knight-riders-vs-mi-emirates" — the reference site has no
-- cbz ids). Only the LATEST snapshot per match is kept; the frontend
-- reads it via GET /api/scraped-rates (see SCRAPED_MARKET_SHAPE.md).
CREATE TABLE IF NOT EXISTS scraped_rates (
  match_key TEXT PRIMARY KEY,
  home TEXT,
  away TEXT,
  snapshot TEXT NOT NULL,                        -- full market JSON
  received_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- ------------------------------------------------------------ exchange
-- Betfair-style back/lay exchange (Match Winner market only — see
-- server/exchange.js). An "offer" is a resting back or lay order; the
-- stake column is always the BACKER stake the offer represents. Escrow
-- (virtual play credits) is locked at placement:
--   back offer -> stake credits (what the backer stands to lose)
--   lay  offer -> liability = round(stake * (odds - 1)) credits
-- escrow_held tracks what is still locked: matched portions move into
-- exchange_pairs at match time, the remainder is refunded on cancel or
-- when the event finishes.
CREATE TABLE IF NOT EXISTS exchange_offers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  market TEXT NOT NULL DEFAULT 'Match Winner', -- 'Match Winner' | 'Fancy'
  selection TEXT NOT NULL,
  side TEXT NOT NULL,                          -- back | lay (Match Winner), no | yes (Fancy)
  odds REAL NOT NULL,                          -- requested odds (Fancy: the scraped No/Yes price)
  stake INTEGER NOT NULL,                      -- backer-stake capacity
  escrow_locked INTEGER NOT NULL,              -- credits locked at placement
  escrow_held INTEGER NOT NULL,                -- credits still locked now
  matched_stake INTEGER NOT NULL DEFAULT 0,    -- backer stake matched so far
  status TEXT NOT NULL DEFAULT 'open',         -- open | partially_matched | matched | cancelled | settled
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS exchange_pairs (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  market TEXT NOT NULL DEFAULT 'Match Winner', -- 'Match Winner' | 'Fancy'
  selection TEXT NOT NULL,
  backer_offer_id TEXT NOT NULL,
  layer_offer_id TEXT NOT NULL,
  backer_id TEXT NOT NULL,                     -- Match Winner: the backer, Fancy: the 'yes' side
  layer_id TEXT NOT NULL,                      -- Match Winner: the layer, Fancy: the 'no' side
  odds REAL NOT NULL,                          -- matched odds (resting offer's price)
  stake INTEGER NOT NULL,                      -- matched backer stake
  liability INTEGER NOT NULL,                  -- round(stake * (odds - 1)), Fancy: = stake (1:1)
  status TEXT NOT NULL DEFAULT 'open',         -- open | settled | refunded
  winner TEXT,                                 -- 'backer' | 'layer' | 'void' (NULL = settled before B-8)
  created_at TEXT NOT NULL,
  settled_at TEXT
);
-- ------------------------------------------------------------ CBVS audit
-- Central Bet Verification Service (Slice 1, 1 Dec 2026): one durable
-- audit row per verification attempt. PENDING = idempotency claim
-- (updated to the final result); VERIFIED = the bet was authorised;
-- REJECTED = refused with a reason_code (never a success). The
-- response is stored so an idempotent retry replays the original
-- answer instead of placing the bet twice. Live snapshots are NEVER
-- persisted — only the snapshot identity (match key + received_at)
-- that authorised the bet. UNIQUE(user_id, idempotency_key): SQLite
-- treats NULL keys as distinct, so key-less attempts never collide.
CREATE TABLE IF NOT EXISTS verification_log (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  market TEXT NOT NULL,
  selection TEXT NOT NULL,
  side TEXT NOT NULL,
  odds REAL NOT NULL,
  snapshot_match_key TEXT,
  snapshot_received_at TEXT,
  result TEXT NOT NULL,                      -- PENDING | VERIFIED | REJECTED
  reason_code TEXT,                          -- RATE_UNAVAILABLE | RATE_MISMATCH | FANCY_SETTLED | VERIFICATION_PAUSED | IDEMPOTENCY_CONFLICT
  latency_ms REAL,
  request_fingerprint TEXT,
  response_status INTEGER,
  response_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, idempotency_key)
);
-- ------------------------------------------------------------ bet-lock audit
-- Market lock history (BE-B, 2 Dec 2026): one durable row per
-- lock/unlock transition (admin suspend/resume, source-stale and
-- source-reconnect auto-locks, snapshot-flag locks, reactivations).
-- AUDIT / HISTORY ONLY — live lock state stays in memory
-- (server/liveStore.js) and the bet path never reads this table, so
-- a slow DB can never block a lock transition or a bet. Writes are
-- best-effort (see recordLockHistory in server/index.js).
CREATE TABLE IF NOT EXISTS market_lock_history (
  id TEXT PRIMARY KEY,
  match_key TEXT NOT NULL,
  event_id TEXT,
  market TEXT NOT NULL,                      -- 'Match Winner' | fancy row name
  action TEXT NOT NULL,                      -- lock | unlock
  reason TEXT,                               -- SOURCE_STALE | SOURCE_RECONNECT | BALL_RUNNING | MARKET_SUSPENDED | MARKET_CLOSED | FANCY_SETTLED | ADMIN_SUSPEND | ...
  source TEXT,                               -- admin | source-loss | manual
  created_at TEXT NOT NULL
);
-- ------------------------------------------------------------ admin panel
-- Admin settings (key/value), audit log, top-up requests and
-- promotions. All virtual play credits only — no real money anywhere.
CREATE TABLE IF NOT EXISTS admin_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id TEXT PRIMARY KEY,
  admin_id TEXT,
  admin_email TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS topup_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | approved | rejected
  note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE TABLE IF NOT EXISTS promotions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  bonus_amount INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  created_by TEXT
);
CREATE TABLE IF NOT EXISTS promo_grants (
  promotion_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (promotion_id, user_id)
);
-- ------------------------------------------------------------ agent hierarchy
-- Master-admin system (see MASTER_ADMIN_RESEARCH.md §13). Roles:
-- 'admin' = master admin (top), 'agent' = agent, 'user' = player.
-- Every agent and player has exactly one parent (users.parent_id),
-- the master admin's parent is NULL. credit_limit = max credits the
-- account may hold/extend down the tree, commission_pct = the account's
-- commission rate (a child can never exceed its parent's rate).
-- commission_entries is the commission ledger: 'commission' rows are
-- posted when a weekly settlement is generated, 'reversal' rows are
-- posted when a settled bet is later corrected (history is never
-- edited — a correction posts a reversing entry). settlements stores
-- one generated statement per agent per ISO week.
CREATE TABLE IF NOT EXISTS commission_entries (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  period TEXT NOT NULL,                        -- ISO week, e.g. 2026-W48
  source_bet_id TEXT,
  ggr INTEGER NOT NULL,                       -- downline settled GGR the entry is based on
  rate REAL NOT NULL,                         -- differential rate applied (%)
  amount INTEGER NOT NULL,                    -- signed commission, virtual credits
  kind TEXT NOT NULL DEFAULT 'commission',    -- commission | reversal
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  period TEXT NOT NULL,
  turnover INTEGER NOT NULL,
  ggr INTEGER NOT NULL,
  rate REAL NOT NULL,
  commission INTEGER NOT NULL,
  balance_carried_forward INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (agent_id, period)
);
-- ------------------------------------------------------------ double-entry ledger (Exchange Engine Module 11)
-- One balanced row per balance movement: debit one account, credit
-- another, same amount — sum(debits) == sum(credits) by construction.
-- ref_id is the transactions row id (ref_type 'transaction') the entry
-- records, so every transaction reconciles to exactly one ledger row.
-- actor_id/actor_email record the ISSUING ADMIN for admin-issued demo
-- credit (topup/bonus/agent_credit) — which admin, to whom, how much.
-- Accounts: deposit | available | reserved-stake | reserved-liability |
-- open-position-value | unrealised | settled | commission |
-- withdrawable | pending-withdrawals (see server/ledger.js).
CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  debit_account TEXT NOT NULL,
  credit_account TEXT NOT NULL,
  amount INTEGER NOT NULL,
  ref_type TEXT,
  ref_id TEXT,
  market TEXT,
  event_id TEXT,
  actor_id TEXT,
  actor_email TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
-- ------------------------------------------------------------ exchange commission (Module 12)
-- commission_charges: one row per settlement that was charged, keyed
-- by settlement id (UNIQUE) — a re-settle of the same settlement can
-- never charge twice. status 'charged' | 'reversed' (a corrected
-- result reverses the charge; history is never deleted).
-- commission_overrides: master-admin market/user rate overrides
-- (scope_type 'market' | 'user'), taking precedence over the
-- exchange_commission_pct base rate in admin_settings.
CREATE TABLE IF NOT EXISTS commission_charges (
  id TEXT PRIMARY KEY,
  settlement_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  event_id TEXT,
  market TEXT,
  row_name TEXT NOT NULL DEFAULT '',
  gross INTEGER NOT NULL,
  rate REAL NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'charged',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS commission_overrides (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  rate REAL NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (scope_type, scope_id)
);
-- ------------------------------------------------------------ settlement records (idempotency)
-- One row per settled market: (event_id, market, row_name) is unique.
-- row_name '' = the Match Winner settlement; otherwise the fancy row
-- name. result is the winner ('void' for void). result_type:
-- 'settled' | 'corrected' — a corrected result updates the row, never
-- silently overwrites the money (the reversal is on the ledger).
CREATE TABLE IF NOT EXISTS settlement_records (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  market TEXT NOT NULL,
  row_name TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL,
  result_type TEXT NOT NULL DEFAULT 'settled',
  created_at TEXT NOT NULL,
  UNIQUE (event_id, market, row_name)
);
`);

// Versioned migrations (Turso migration, 2026-12-01).
// The old code probed columns with `PRAGMA table_info(...)`; PRAGMA does
// not travel reliably over the libSQL remote protocol, so migrations are
// now tracked in a _migrations table instead. Each entry is applied once,
// in order. A database created by the old code may already have a column
// (its PRAGMA probe applied the ALTER); that case surfaces as a
// "duplicate column" error, which is treated as "already applied" —
// nothing is ever dropped or re-applied.
db.exec('CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
const MIGRATIONS = [
  { id: 'events.live_state', sql: 'ALTER TABLE events ADD COLUMN live_state TEXT' },
  { id: 'users.parent_id', sql: 'ALTER TABLE users ADD COLUMN parent_id TEXT' },
  { id: 'users.credit_limit', sql: 'ALTER TABLE users ADD COLUMN credit_limit INTEGER NOT NULL DEFAULT 0' },
  { id: 'users.commission_pct', sql: 'ALTER TABLE users ADD COLUMN commission_pct REAL NOT NULL DEFAULT 0' },
  { id: 'users.max_win', sql: 'ALTER TABLE users ADD COLUMN max_win INTEGER' },
  { id: 'users.is_bot', sql: 'ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0' },
  { id: 'exchange_offers.market', sql: "ALTER TABLE exchange_offers ADD COLUMN market TEXT NOT NULL DEFAULT 'Match Winner'" },
  { id: 'exchange_pairs.market', sql: "ALTER TABLE exchange_pairs ADD COLUMN market TEXT NOT NULL DEFAULT 'Match Winner'" },
  { id: 'exchange_pairs.winner', sql: 'ALTER TABLE exchange_pairs ADD COLUMN winner TEXT' },
  { id: 'users.role', sql: "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'" },
  { id: 'users.blocked', sql: 'ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0' },
  { id: 'users.max_stake', sql: 'ALTER TABLE users ADD COLUMN max_stake INTEGER' },
  { id: 'users.vip', sql: 'ALTER TABLE users ADD COLUMN vip INTEGER NOT NULL DEFAULT 0' },
  { id: 'users.tag', sql: 'ALTER TABLE users ADD COLUMN tag TEXT' },
  // CBVS Slice 1 (1 Dec 2026): verification receipt on offer/pair rows.
  { id: 'exchange_offers.verified_snapshot_at', sql: 'ALTER TABLE exchange_offers ADD COLUMN verified_snapshot_at TEXT' },
  { id: 'exchange_offers.verified_at', sql: 'ALTER TABLE exchange_offers ADD COLUMN verified_at TEXT' },
  { id: 'exchange_pairs.verified_snapshot_at', sql: 'ALTER TABLE exchange_pairs ADD COLUMN verified_snapshot_at TEXT' },
  { id: 'exchange_pairs.verified_at', sql: 'ALTER TABLE exchange_pairs ADD COLUMN verified_at TEXT' },
];
for (const m of MIGRATIONS) {
  if (db.prepare('SELECT id FROM _migrations WHERE id = ?').get(m.id)) continue;
  try {
    db.exec(m.sql);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (!/duplicate column/i.test(msg)) throw err;
  }
  db.prepare('INSERT OR IGNORE INTO _migrations (id, applied_at) VALUES (?, ?)').run(m.id, new Date().toISOString());
}

// Default admin settings (INSERT OR IGNORE so existing values survive).
// commission_pct is stored only — the exchange stays commission-free as
// documented; the frontend displays it. min/max stake bound exchange
// offers; maintenance_mode blocks new offers.
for (const [k, v] of [
  ['commission_pct', '0'], ['min_stake', '10'], ['max_stake', '100000'],
  ['site_max_stake', '100000'], ['maintenance_mode', '0'], ['announcement', ''],
  ['commission_ceiling', '50'], ['liability_ceiling', '500000'], ['site_max_win', '500000'],
  // CBVS Slice 1: 1 = verification paused (all offers 409 VERIFICATION_PAUSED).
  ['verify_paused', '0'],
  // Exchange Engine Module 12: base exchange commission % on net
  // positive market winnings. Default 0 — the exchange stays
  // commission-free unless a master admin sets a rate.
  ['exchange_commission_pct', '0'],
]) {
  db.prepare('INSERT OR IGNORE INTO admin_settings (key, value) VALUES (?, ?)').run(k, v);
}

// NOTE (2026-11-30, Meer's order): the hand-seeded fake fixtures are no
// longer seeded at all. The events table is populated ONLY by the real
// Crex feed poller (server/realdata.js, ids "cbz-*").

// NOTE (2026-12-01, owner's order — demo logins retired): the seeded
// demo accounts (demo@, agent@, player@sahara.local) are GONE. No demo
// user/agent/player is seeded any more. Accounts are created only by the
// master admin via POST /admin/users (see ADMIN.md). The master admin
// below is the only seeded login.

// Seed the ADMIN account for the admin panel (/admin):
// admin@sahara.local / admin1234, 0 play credits, role 'admin'.
// See ADMIN.md at the repo root. Never give this account
// real money or real user data; the whole site is virtual credits only.
const adminExists = db.prepare('SELECT id FROM users WHERE email = ?').get('admin@sahara.local');
if (!adminExists) {
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, role, commission_pct, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('user-admin', 'admin@sahara.local', 'admin', 'Admin', 'Sahara', 'PK', 'DEMO',
      hashPassword('admin1234'), 0, 'admin', 50, new Date().toISOString());
} else {
  // Master admin's own rate is the top of the differential chain
  // (default 50% — see commission_ceiling). Only backfill when unset.
  db.prepare("UPDATE users SET commission_pct = 50 WHERE id = 'user-admin' AND COALESCE(commission_pct, 0) = 0").run();
}

// Seed a demo AGENT for the agent panel (/admin as agent@sahara.local):
// REMOVED 2026-12-01 (owner's order — demo logins retired). Agents are
// created by the master admin via POST /admin/agents only.

// Exchange liquidity bots (see server/exchange.js). A fresh
// exchange has no other users, so the book would be empty; these two
// internal accounts keep standing back/lay offers around the model odds.
// They are seeded with a large stack of play credits and a random,
// unrecorded password — they can never be logged into. is_bot = 1 keeps
// them out of rankings and user lists.
const crypto = require('node:crypto');
const BOT_BALANCE = 1000000; // virtual play credits
for (const n of [1, 2]) {
  const email = `bot-market-${n}@sahara.local`;
  if (!db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, is_bot, created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(`user-bot-${n}`, email, `marketbot${n}`, 'Market', `Bot ${n}`, 'PK', 'DEMO',
        hashPassword(crypto.randomBytes(32).toString('hex')), BOT_BALANCE, 1,
        new Date().toISOString());
    db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
                VALUES (?,?,?,?,?,?,?)`)
      .run(`txn-seed-bot-${n}`, `user-bot-${n}`, 'bonus', BOT_BALANCE, BOT_BALANCE,
        'Exchange liquidity bot float (play credits)', new Date().toISOString());
    // Ledger: the seed float is system-issued demo credit, recorded
    // like every other issuance so reconciliation covers the bots.
    try {
      ledger.recordLedgerEntry(db, {
        id: `led-seed-bot-${n}`,
        userId: `user-bot-${n}`, type: 'bonus', debitAccount: 'deposit',
        creditAccount: 'available', amount: BOT_BALANCE,
        refType: 'transaction', refId: `txn-seed-bot-${n}`,
        actorId: 'system', actorEmail: 'system-seed',
        note: 'Exchange liquidity bot float (play credits)',
      });
    } catch { /* a seed ledger failure must never fail boot */ }
  }
}

// INSTANT BET PLACEMENT (owner 2 Dec 2026, 07:22): the HOUSE account
// takes the opposite side of any route-placed offer that the book
// cannot fill, so the bet places instantly and never rests unmatched.
// Same pattern as the liquidity bots: a large virtual float, a random
// unrecorded password (it can never log in), is_bot = 1 so it is
// excluded from rankings and user lists. Idempotent: only inserted
// when the email is absent. See server/exchange.js getHouseUser /
// createOffer (opts.instantFill).
const HOUSE_BALANCE = 10000000; // virtual play credits
if (!db.prepare('SELECT id FROM users WHERE email = ?').get('house@sahara.local')) {
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, is_bot, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('user-house', 'house@sahara.local', 'house', 'House', 'Sahara', 'PK', 'DEMO',
      hashPassword(crypto.randomBytes(32).toString('hex')), HOUSE_BALANCE, 1,
      new Date().toISOString());
  db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run('txn-seed-house', 'user-house', 'bonus', HOUSE_BALANCE, HOUSE_BALANCE,
      'House instant-fill float (play credits)', new Date().toISOString());
  // Ledger: the seed float is system-issued demo credit (see bot seeds).
  try {
    ledger.recordLedgerEntry(db, {
      id: 'led-seed-house',
      userId: 'user-house', type: 'bonus', debitAccount: 'deposit',
      creditAccount: 'available', amount: HOUSE_BALANCE,
      refType: 'transaction', refId: 'txn-seed-house',
      actorId: 'system', actorEmail: 'system-seed',
      note: 'House instant-fill float (play credits)',
    });
  } catch { /* a seed ledger failure must never fail boot */ }
}

// ONE-TIME REMOVAL (2026-12-01, owner's order — demo logins retired):
// removing the seed code above only stops NEW databases getting the
// demo accounts. A live database created earlier still holds the rows,
// so delete them here: demo@sahara.local, agent@sahara.local and
// player@sahara.local stop logging in the moment this code deploys.
// Any accounts left under the demo agent are re-parented to the master
// admin first so no downline is orphaned. Their past transactions and
// bets stay in the tables (same as the DELETE /admin/users/:id rule —
// history is kept for the audit trail, listed with no e-mail after
// deletion). The master admin and the two internal liquidity bots are
// untouched. Idempotent: after the first run there is nothing to delete.
const demoAgentRow = db.prepare('SELECT id FROM users WHERE email = ?').get('agent@sahara.local');
if (demoAgentRow) {
  db.prepare("UPDATE users SET parent_id = 'user-admin' WHERE parent_id = ?").run(demoAgentRow.id);
}
for (const demoEmail of ['demo@sahara.local', 'agent@sahara.local', 'player@sahara.local']) {
  db.prepare('DELETE FROM users WHERE email = ?').run(demoEmail);
}

function closeDb() { db.close(); }

module.exports = { db, dbMode, closeDb };
