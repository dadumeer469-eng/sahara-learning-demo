'use strict';
// SQLite storage via node:sqlite (built in, zero dependencies).
// ALL money in this demo is VIRTUAL PLAY CREDITS. There is no real-money
// table, no payment data, and nothing here can touch an external account.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { hashPassword } = require('./auth');

const DB_PATH = process.env.SAHARA_DB || path.join(__dirname, '..', 'sahara-demo.db');
const db = new DatabaseSync(DB_PATH);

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
  selection TEXT NOT NULL,
  side TEXT NOT NULL,                          -- back | lay
  odds REAL NOT NULL,                          -- requested odds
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
  selection TEXT NOT NULL,
  backer_offer_id TEXT NOT NULL,
  layer_offer_id TEXT NOT NULL,
  backer_id TEXT NOT NULL,
  layer_id TEXT NOT NULL,
  odds REAL NOT NULL,                          -- matched odds (resting offer's price)
  stake INTEGER NOT NULL,                      -- matched backer stake
  liability INTEGER NOT NULL,                  -- round(stake * (odds - 1))
  status TEXT NOT NULL DEFAULT 'open',         -- open | settled | refunded
  created_at TEXT NOT NULL,
  settled_at TEXT
);
-- ------------------------------------------------------------ admin panel
-- Admin settings (key/value), audit log, demo top-up requests and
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
-- Every agent and player has exactly one parent (users.parent_id);
-- the master admin's parent is NULL. credit_limit = max credits the
-- account may hold/extend down the tree; commission_pct = the account's
-- commission rate (a child can never exceed its parent's rate).
-- commission_entries is the commission ledger: 'commission' rows are
-- posted when a weekly settlement is generated; 'reversal' rows are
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
`);

// Migration for DBs created before the simulated live-cricket engine:
// add the live_state column if it is missing.
const eventCols = db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
if (!eventCols.includes('live_state')) {
  db.exec('ALTER TABLE events ADD COLUMN live_state TEXT');
}

// Migration: agent hierarchy columns (MASTER_ADMIN_RESEARCH.md §13).
const hierCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!hierCols.includes('parent_id')) {
  db.exec('ALTER TABLE users ADD COLUMN parent_id TEXT');
}
if (!hierCols.includes('credit_limit')) {
  db.exec('ALTER TABLE users ADD COLUMN credit_limit INTEGER NOT NULL DEFAULT 0');
}
if (!hierCols.includes('commission_pct')) {
  db.exec('ALTER TABLE users ADD COLUMN commission_pct REAL NOT NULL DEFAULT 0');
}
if (!hierCols.includes('max_win')) {
  db.exec('ALTER TABLE users ADD COLUMN max_win INTEGER');
}

// Migration: users.is_bot flags the two internal exchange liquidity bots
// (see server/exchange.js). Bots are NOT people: they exist only so the
// demo exchange book is not empty, they never log in (random password),
// and they are excluded from rankings / user-facing lists.
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('is_bot')) {
  db.exec('ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0');
}

// Migration: users.role — 'user' (default) or 'admin'. The admin panel
// (GET /admin/*, POST /admin/topup — see server/index.js requireAdmin)
// requires role 'admin'; the role is enforced server-side from this column,
// never from anything the client claims.
if (!userCols.includes('role')) {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
}

// Migration: users.blocked — 0 (default, account usable) or 1 (blocked by
// the admin). A blocked user cannot log in (POST /auth/login returns 403)
// and any existing token stops working (requireUser in server/index.js
// rejects blocked accounts). Public self-registration is disabled —
// accounts are created by the admin only (POST /admin/users).
const blockedCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!blockedCols.includes('blocked')) {
  db.exec('ALTER TABLE users ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0');
}

// Migration: per-user admin limits (admin panel) — max_stake (NULL = no
// per-user cap), vip flag and a short free-text tag.
const limitCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!limitCols.includes('max_stake')) {
  db.exec('ALTER TABLE users ADD COLUMN max_stake INTEGER');
}
if (!limitCols.includes('vip')) {
  db.exec('ALTER TABLE users ADD COLUMN vip INTEGER NOT NULL DEFAULT 0');
}
if (!limitCols.includes('tag')) {
  db.exec('ALTER TABLE users ADD COLUMN tag TEXT');
}

// Default admin settings (INSERT OR IGNORE so existing values survive).
// commission_pct is stored only — the exchange stays commission-free as
// documented; the frontend displays it. min/max stake bound POST /bets
// and exchange offers; maintenance_mode blocks new bets/offers.
for (const [k, v] of [
  ['commission_pct', '0'], ['min_stake', '10'], ['max_stake', '100000'],
  ['site_max_stake', '100000'], ['maintenance_mode', '0'], ['announcement', ''],
  ['commission_ceiling', '50'], ['liability_ceiling', '500000'], ['site_max_win', '500000'],
]) {
  db.prepare('INSERT OR IGNORE INTO admin_settings (key, value) VALUES (?, ?)').run(k, v);
}

// NOTE (2026-11-30, Meer's order): the hand-seeded fake fixtures are no
// longer seeded at all. The events table is populated ONLY by the real
// Crex feed poller (server/realdata.js, ids "cbz-*").

// Seed a demo user: demo@sahara.local / demo1234 with 10,000 play credits.
const demoExists = db.prepare('SELECT id FROM users WHERE email = ?').get('demo@sahara.local');
if (!demoExists) {
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('user-demo', 'demo@sahara.local', 'demoplayer', 'Demo', 'Player', 'PK', 'DEMO',
      hashPassword('demo1234'), 10000, new Date().toISOString());
  db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run('txn-seed-demo', 'user-demo', 'bonus', 10000, 10000,
      'Welcome play credits (virtual, demo only)', new Date().toISOString());
}

// Seed a demo ADMIN account for the admin panel (/admin):
// admin@sahara.local / admin1234, 0 play credits, role 'admin'.
// DEMO ONLY — see ADMIN.md at the repo root. Never give this account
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
// agent@sahara.local / agent1234, parent = master admin, credit limit
// 100,000, commission 30% (below the 50% ceiling), 20,000 balance to
// allocate to players. DEMO ONLY — see ADMIN.md at the repo root.
const agentExists = db.prepare('SELECT id FROM users WHERE email = ?').get('agent@sahara.local');
if (!agentExists) {
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, role, parent_id, credit_limit, commission_pct, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('user-agent', 'agent@sahara.local', 'demoagent', 'Demo', 'Agent', 'PK', 'DEMO',
      hashPassword('agent1234'), 20000, 'agent', 'user-admin', 100000, 30, new Date().toISOString());
  db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run('txn-seed-agent', 'user-agent', 'bonus', 20000, 20000,
      'Demo agent float (virtual, demo only)', new Date().toISOString());
}

// Seed one demo PLAYER under the demo agent so the agent panel has a
// downline to show: player@sahara.local / player1234, 5,000 credits.
const agentPlayerExists = db.prepare('SELECT id FROM users WHERE email = ?').get('player@sahara.local');
if (!agentPlayerExists) {
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, role, parent_id, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('user-agent-player', 'player@sahara.local', 'demoplayer1', 'Demo', 'Player 1', 'PK', 'DEMO',
      hashPassword('player1234'), 5000, 'user', 'user-agent', new Date().toISOString());
  db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
              VALUES (?,?,?,?,?,?,?)`)
    .run('txn-seed-agent-player', 'user-agent-player', 'bonus', 5000, 5000,
      'Demo player credits under demo agent (virtual, demo only)', new Date().toISOString());
}

// Exchange liquidity bots (DEMO ONLY — see server/exchange.js). A fresh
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
        'Exchange liquidity bot float (virtual play credits, demo only)', new Date().toISOString());
  }
}

module.exports = { db };
