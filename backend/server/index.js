'use strict';
// ===========================================================================
// SAHARA LEARNING BACKEND — demo/teaching server for the sahara-frontend UI.
//
// *** VIRTUAL PLAY CREDITS ONLY. NO REAL MONEY. ***
// There are deliberately NO payment gateways, NO real deposit/withdraw,
// NO crypto rails and NO links to real betting services in this codebase.
// The "wallet" is an integer of fake credits in a local SQLite file.
//
// Zero external dependencies: node:http + node:sqlite + node:crypto.
// Run:  npm start        (PORT env, default 4000)
// ===========================================================================
const http = require('node:http');
const crypto = require('node:crypto');
const { db } = require('./db');
const { hashPassword, verifyPassword, signToken, verifyToken } = require('./auth');
const { CASINO_GAMES, PROMOTIONS, CATEGORIES, RANKING } = require('./seed');
const { settleEvent, settleEventVoid, settleLineBets } = require('./settle');
const { createRealDataPoller } = require('./realdata');
const exchange = require('./exchange');

const PORT = process.env.PORT || 4000;
const id = (p) => `${p}-${crypto.randomUUID().slice(0, 8)}`;
const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------- helpers
function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Scraper-Key',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } // multipart etc. -> {}
    });
    req.on('error', () => resolve({}));
  });
}

function publicUser(u) {
  return {
    id: u.id, email: u.email, username: u.username,
    firstname: u.firstname, lastname: u.lastname,
    displayName: `${u.firstname || ''} ${u.lastname || ''}`.trim() || u.username,
    country: u.country, currency: u.currency, role: u.role || 'user',
    balance: u.balance, // virtual play credits
    blocked: Boolean(u.blocked),
    isVirtualAccount: true,
    createdAt: u.created_at,
  };
}

function getUser(req) {
  const payload = verifyToken(req.headers.authorization);
  if (!payload) return null;
  return db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub) || null;
}

function requireUser(req, res) {
  const user = getUser(req);
  if (!user) { send(res, 401, { error: 'Unauthorized — login required (demo auth)' }); return null; }
  // A blocked user's existing token stops working immediately.
  if (user.blocked) { send(res, 403, { error: 'This account has been blocked by the admin (demo)' }); return null; }
  return user;
}

// Admin guard: the role is read from the users table (server-side), never
// from the token payload or anything the client sends. Non-admins get 403.
function requireAdmin(req, res) {
  const user = requireUser(req, res); if (!user) return null;
  if (user.role !== 'admin') { send(res, 403, { error: 'Admin access required (demo)' }); return null; }
  return user;
}

function recordTxn(userId, type, amount, balanceAfter, note) {
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id('txn'), userId, type, amount, balanceAfter, note, nowIso());
}

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  recordTxn(user.id, type, amount, balanceAfter, note);
  return balanceAfter;
}

// ---- admin settings + audit log (see server/db.js) ----------------------
// commission_pct is a stored setting only — the exchange stays
// commission-free as documented; the frontend displays it.
const SETTING_DEFAULTS = {
  commission_pct: 0, min_stake: 10, max_stake: 100000,
  site_max_stake: 100000, maintenance_mode: 0, announcement: '',
};
function getSetting(key) {
  try {
    const row = db.prepare('SELECT value FROM admin_settings WHERE key = ?').get(key);
    if (!row) return SETTING_DEFAULTS[key];
    if (key === 'announcement') return row.value;
    const n = Number(row.value);
    return Number.isFinite(n) ? n : SETTING_DEFAULTS[key];
  } catch { return SETTING_DEFAULTS[key]; }
}
function getSettings() {
  return {
    commissionPct: getSetting('commission_pct'),
    minStake: getSetting('min_stake'),
    maxStake: getSetting('max_stake'),
    siteMaxStake: getSetting('site_max_stake'),
    maintenanceMode: getSetting('maintenance_mode') === 1,
    announcement: getSetting('announcement') || '',
  };
}
// Audit log: best-effort, never throws — a logging failure must never
// break the admin action it records.
function logAdmin(admin, action, detail) {
  try {
    db.prepare('INSERT INTO admin_audit_log (id, admin_id, admin_email, action, detail, created_at) VALUES (?,?,?,?,?,?)')
      .run(id('audit'), admin ? admin.id : null, admin ? admin.email : null, action,
        typeof detail === 'string' ? detail : JSON.stringify(detail ?? ''), nowIso());
  } catch { /* audit logging must never break the action */ }
}

// Stake/maintenance enforcement for POST /bets (the exchange enforces
// the same rules inside server/exchange.js). Returns an {status, error}
// to send, or null when the stake is allowed.
function stakeLimitError(user, stakeInt) {
  const s = getSettings();
  if (s.maintenanceMode) return { status: 503, error: 'Site is in maintenance mode (demo)' };
  if (stakeInt < s.minStake) return { status: 400, error: `stake must be at least ${s.minStake} virtual credits` };
  if (stakeInt > s.maxStake) return { status: 400, error: `stake must be at most ${s.maxStake} virtual credits` };
  if (user.max_stake != null && stakeInt > user.max_stake) {
    return { status: 400, error: `stake exceeds your per-account limit of ${user.max_stake} virtual credits` };
  }
  return null;
}

const adminUserRow = (u) => ({
  id: u.id, email: u.email, username: u.username,
  balance: u.balance, role: u.role || 'user', blocked: Boolean(u.blocked),
  createdAt: u.created_at,
  maxStake: u.max_stake ?? null, vip: Boolean(u.vip), tag: u.tag ?? null,
});
const adminBetRow = (r) => ({
  ...betRow(r), userEmail: r.user_email || null,
  eventLabel: (r.home && r.away) ? `${r.home} vs ${r.away}` : r.event_id,
  league: r.league || null,
});
const queryParams = (req) => new URL(req.url, 'http://localhost').searchParams;

const eventRow = (r) => {
  const row = {
    id: r.id, sport: r.sport, league: r.league, home: r.home, away: r.away,
    startTime: r.start_time, status: r.status,
    result: r.result ? JSON.parse(r.result) : null,
    markets: JSON.parse(r.markets),
  };
  if (r.live_state) {
    const st = JSON.parse(r.live_state);
    if (st.real) {
      // REAL match (Crex feed, see realdata.js): cricket innings-array
      // score + the feed's own status text. Clearly flagged real.
      row.real = true;
      row.simulated = false;
      row.live = r.status === 'live';
      row.score = st.score;
      row.statusText = st.statusText;
      row.matchFormat = st.matchFormat;
      row.matchDesc = st.matchDesc;
      row.venue = st.venue;
    } else {
      // Simulated live-cricket matches carry a live score snapshot (live.js).
      row.live = r.status === 'live';
      row.simulated = true;
      row.score = st;
    }
  }
  return row;
};

// Real cricket data poller (Crex live-score feed — see realdata.js).
// Polls every 30 s (the feed's own CDN cache floor), upserts real
// fixtures/live scores/results into the events table (ids "cbz-*"),
// prices them with our own demo odds model and settles finished matches
// through the same shared settlement logic.
// Started only when this file is run as the server; SAHARA_REAL=0 disables.
//
// NOTE (2026-11-30, Meer's direct order): the simulated live-cricket
// engine and the hand-seeded fake fixtures were REMOVED. Only real
// matches are served — "jo match real me chal rahi hai wahi chale,
// fake koi bhi nhi."
const realdata = createRealDataPoller({
  db, changeBalance, settleEvent, settleEventVoid, settleLineBets,
  // After every successful feed ingest, the exchange's two disclosed
  // liquidity bots re-post their standing offers around the fresh model
  // odds (server/exchange.js). Demo liquidity only — play credits.
  onPoll: () => exchange.refreshBotLiquidity(db, changeBalance),
});
const betRow = (r) => ({
  id: r.id, eventId: r.event_id, market: r.market, selection: r.selection,
  odds: r.odds, stake: r.stake, potentialReturn: r.potential_return,
  status: r.status, createdAt: r.created_at, settledAt: r.settled_at,
  currency: 'DEMO', virtual: true,
});
const txnRow = (r) => ({
  id: r.id, type: r.type, amount: r.amount, balanceAfter: r.balance_after,
  note: r.note, dueDate: r.created_at, createdAt: r.created_at,
  status: 'completed', currency: 'DEMO', virtual: true,
});

// ---------------------------------------------------------------- routes
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

// ---- health / info
route('GET', '/', (req, res) => send(res, 200, {
  name: 'sahara-learning-backend', demo: true, virtualCreditsOnly: true,
  note: 'Learning demo. All balances are fake play credits. No real money, no payments.',
  realData: realdata.status(),
  exchange: { market: 'Match Winner', note: 'Back/lay exchange between users, play credits in escrow; two disclosed bot accounts (is_bot) provide demo liquidity.' },
}));

// ---- auth (frontend: /auth/login, /auth/register, /auth/me, /auth/logout)
// Public self-registration is DISABLED (admin-only user creation).
// The route is kept (returning 403) so old clients get a clear error
// instead of a confusing 404. Accounts are created by the admin via
// POST /admin/users — see ADMIN.md.
route('POST', '/auth/register', async (req, res) => {
  await readBody(req);
  return send(res, 403, { error: 'Registration is disabled — accounts are created by the admin' });
});

route('POST', '/auth/login', async (req, res) => {
  const b = await readBody(req);
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(b.email || '');
  if (!user || !verifyPassword(b.password || '', user.password_hash)) {
    return send(res, 401, { error: 'Invalid email or password (demo auth)' });
  }
  if (user.blocked) {
    return send(res, 403, { error: 'This account has been blocked by the admin (demo)' });
  }
  return send(res, 200, { accessToken: signToken(user), user: publicUser(user) });
});

route('GET', '/auth/me', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  return send(res, 200, { user: publicUser(user) });
});

route('POST', '/auth/logout', (req, res) => send(res, 200, { success: true, note: 'Demo JWT is stateless; the frontend discards the token.' }));

// ---- profile (frontend: PUT /users/:id, POST /users/categories)
route('PUT', '/users/:userId', async (req, res, params) => {
  const user = requireUser(req, res); if (!user) return;
  if (params.userId !== user.id) return send(res, 403, { error: 'Can only update your own demo profile' });
  const b = await readBody(req); // frontend sends multipart; demo accepts JSON fields, ignores uploads
  const fields = ['firstname', 'lastname', 'username', 'country'];
  const sets = fields.filter((f) => typeof b[f] === 'string');
  if (sets.length) {
    db.prepare(`UPDATE users SET ${sets.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`)
      .run(...sets.map((f) => b[f]), user.id);
  }
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  return send(res, 200, { user: publicUser(fresh) });
});

route('POST', '/users/categories', (req, res) => send(res, 200, CATEGORIES));

// ---- wallet (VIRTUAL play credits only) + frontend transactions endpoint
route('GET', '/wallet', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  return send(res, 200, { balance: user.balance, currency: 'DEMO', virtual: true,
    note: 'Play credits only — not real money, cannot be withdrawn.' });
});

route('POST', '/wallet/topup', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  const amount = Math.floor(Number(b.amount));
  if (!amount || amount <= 0 || amount > 100000) {
    return send(res, 400, { error: 'amount must be 1..100000 virtual credits' });
  }
  const balance = changeBalance(user, amount, 'topup', 'Demo top-up of play credits (no real payment)');
  return send(res, 200, { balance, currency: 'DEMO', virtual: true });
});

const myTransactions = (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const rows = db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
  return send(res, 200, rows.map(txnRow));
};
route('GET', '/wallet/transactions', myTransactions);
route('POST', '/users/getTransaction', myTransactions); // exact frontend endpoint

route('POST', '/users/mailsend', async (req, res) => {
  await readBody(req);
  return send(res, 200, { success: true, mocked: true, note: 'Demo: no email is actually sent.' });
});

// ---- ADMIN PANEL (DEMO ONLY — virtual play credits, no real money) ------
// Every route here requires a logged-in user whose users.role is 'admin'
// (requireAdmin, server-side). The demo admin account is seeded in
// server/db.js: admin@sahara.local / admin1234 — see ADMIN.md.
route('GET', '/admin/stats', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const users = db.prepare('SELECT COUNT(*) c FROM users WHERE COALESCE(is_bot, 0) = 0').get().c;
  const openBets = db.prepare("SELECT COUNT(*) c FROM bets WHERE status = 'open'").get().c;
  const settledBets = db.prepare("SELECT COUNT(*) c FROM bets WHERE status IN ('won', 'lost')").get().c;
  const totalStaked = db.prepare('SELECT COALESCE(SUM(stake), 0) s FROM bets').get().s;
  const totalTopup = db.prepare("SELECT COALESCE(SUM(amount), 0) s FROM transactions WHERE type = 'topup'").get().s;
  const totalBalance = db.prepare('SELECT COALESCE(SUM(balance), 0) s FROM users WHERE COALESCE(is_bot, 0) = 0').get().s;
  const eventCounts = { live: 0, upcoming: 0, finished: 0 };
  for (const r of db.prepare('SELECT status, COUNT(*) c FROM events GROUP BY status').all()) {
    if (r.status in eventCounts) eventCounts[r.status] = r.c;
  }
  return send(res, 200, {
    users, openBets, settledBets, totalStaked, totalTopup, totalBalance,
    events: eventCounts, poller: realdata.status(),
    currency: 'DEMO', virtual: true,
  });
});

route('GET', '/admin/users', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  // Internal exchange liquidity bots (is_bot = 1) are not people — excluded.
  const rows = db.prepare(`SELECT id, email, username, balance, COALESCE(role, 'user') AS role,
                            COALESCE(blocked, 0) AS blocked, created_at
                            FROM users WHERE COALESCE(is_bot, 0) = 0 ORDER BY created_at DESC`).all();
  return send(res, 200, rows.map((u) => ({
    id: u.id, email: u.email, username: u.username,
    balance: u.balance, role: u.role, blocked: Boolean(u.blocked), createdAt: u.created_at,
  })));
});

route('GET', '/admin/bets', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const rows = db.prepare(`SELECT b.*, u.email AS user_email, e.home AS home, e.away AS away, e.league AS league
                            FROM bets b
                            LEFT JOIN users u ON u.id = b.user_id
                            LEFT JOIN events e ON e.id = b.event_id
                            ORDER BY b.created_at DESC LIMIT 500`).all();
  return send(res, 200, rows.map((r) => ({
    ...betRow(r), userEmail: r.user_email,
    eventLabel: (r.home && r.away) ? `${r.home} vs ${r.away}` : r.event_id,
    league: r.league || null,
  })));
});

route('GET', '/admin/transactions', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const rows = db.prepare(`SELECT t.*, u.email AS user_email
                            FROM transactions t
                            LEFT JOIN users u ON u.id = t.user_id
                            WHERE COALESCE(u.is_bot, 0) = 0
                            ORDER BY t.created_at DESC LIMIT 500`).all();
  return send(res, 200, rows.map((r) => ({ ...txnRow(r), userEmail: r.user_email })));
});

route('POST', '/admin/topup', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.userId || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.is_bot) return send(res, 400, { error: 'cannot top up internal bot accounts (demo)' });
  const amount = Math.floor(Number(b.amount));
  if (!amount || amount <= 0 || amount > 100000) {
    return send(res, 400, { error: 'amount must be 1..100000 virtual credits' });
  }
  const balance = changeBalance(target, amount, 'topup', 'Admin demo top-up of play credits (no real payment)');
  logAdmin(admin, 'topup', `${target.email} +${amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance, currency: 'DEMO', virtual: true });
});

// ---- admin-only user creation (public self-registration is disabled) ----
// POST /admin/users — create a regular user. Role is ALWAYS 'user': an
// admin can never be created through this endpoint.
route('POST', '/admin/users', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const email = String(b.email || '').trim();
  const password = String(b.password || '');
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!email || !password) return send(res, 400, { error: 'email and password are required' });
  if (password.length < 6) return send(res, 400, { error: 'password must be at least 6 characters' });
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    return send(res, 400, { error: 'An account with this email already exists (demo)' });
  }
  const initialBalance = b.initialBalance === undefined ? 0 : b.initialBalance;
  if (!Number.isInteger(initialBalance) || initialBalance < 0 || initialBalance > 100000) {
    return send(res, 400, { error: 'initialBalance must be an integer 0..100000 virtual credits' });
  }
  const user = {
    id: id('user'), email, username: name || String(email).split('@')[0],
    firstname: name, lastname: '', country: '', currency: 'DEMO',
    balance: initialBalance, created_at: nowIso(),
  };
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, role, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(user.id, user.email, user.username, user.firstname, user.lastname, user.country, user.currency,
      hashPassword(password), user.balance, 'user', user.created_at);
  if (initialBalance > 0) {
    recordTxn(user.id, 'bonus', initialBalance, initialBalance, 'Initial play credits set by admin');
  }
  logAdmin(admin, 'user.create', `${email} (initial ${initialBalance})`);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  return send(res, 201, { user: publicUser(fresh) });
});

// PATCH /admin/users/:id/block — toggle the blocked flag. The admin
// account and the internal exchange bots can never be blocked.
route('PATCH', '/admin/users/:id/block', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  if (typeof b.blocked !== 'boolean') {
    return send(res, 400, { error: 'blocked must be a boolean' });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be blocked (demo)' });
  }
  db.prepare('UPDATE users SET blocked = ? WHERE id = ?').run(b.blocked ? 1 : 0, target.id);
  logAdmin(admin, b.blocked ? 'user.block' : 'user.unblock', target.email);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  return send(res, 200, { user: publicUser(fresh) });
});

// POST /admin/deduct — subtract virtual credits from a user. Refuses
// invalid amounts, missing users, admin/bot targets, and overdrafts.
route('POST', '/admin/deduct', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount <= 0) {
    return send(res, 400, { error: 'amount must be a positive integer number of virtual credits' });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.userId || ''));
  if (!target) return send(res, 400, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 400, { error: 'cannot deduct from the admin account or internal bot accounts (demo)' });
  }
  if (amount > target.balance) {
    return send(res, 400, { error: 'amount exceeds the user balance — balance cannot go below 0' });
  }
  const balance = changeBalance(target, -amount, 'deduct', 'Admin deduction of play credits (demo)');
  logAdmin(admin, 'deduct', `${target.email} -${amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance, currency: 'DEMO', virtual: true });
});

// DELETE /admin/users/:id — delete a user. Refuses the admin account and
// internal bots (403), and any user with open bets or open exchange
// exposure (400). Only the user row is removed; the user's wallet
// transactions are LEFT as-is (kept for the admin audit trail, listed
// with no e-mail after deletion). Bets are never deleted by this
// endpoint — an open bet blocks deletion, and a settled bet left behind
// simply keeps its user_id.
route('DELETE', '/admin/users/:id', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be deleted (demo)' });
  }
  const openBets = db.prepare("SELECT COUNT(*) c FROM bets WHERE user_id = ? AND status IN ('open', 'pending')").get(target.id).c;
  if (openBets > 0) {
    return send(res, 400, { error: 'cannot delete a user with open bets (demo)' });
  }
  // Open exchange exposure: resting unmatched offers (escrow still held)
  // or matched pairs not yet settled. Either blocks deletion.
  const openOffers = db.prepare(`SELECT COUNT(*) c FROM exchange_offers
                                  WHERE user_id = ? AND (status IN ('open', 'partially_matched') OR escrow_held > 0)`)
    .get(target.id).c;
  const openPairs = db.prepare(`SELECT COUNT(*) c FROM exchange_pairs
                                 WHERE (backer_id = ? OR layer_id = ?) AND status = 'open'`)
    .get(target.id, target.id).c;
  if (openOffers > 0 || openPairs > 0) {
    return send(res, 400, { error: 'cannot delete a user with open exchange offers or matched pairs (demo)' });
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
  logAdmin(admin, 'user.delete', target.email);
  return send(res, 200, { success: true });
});

// ---- NEW ADMIN PANEL endpoints (overview, limits, void, markets,
//      exposure, top-up requests, promotions, reports, settings, audit)
//      All admin-only (requireAdmin) except GET /api/settings (public)
//      and POST /wallet/topup-request (logged-in user, not admin).

// Public settings — the frontend reads limits/maintenance/announcement
// without logging in. Same shape as GET /admin/settings.
route('GET', '/api/settings', (req, res) => send(res, 200, getSettings()));

// User-side entry point for a demo top-up: the user asks, the admin
// approves (POST /admin/topup-requests/:id/approve) or rejects it.
route('POST', '/wallet/topup-request', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  if (user.role === 'admin') {
    return send(res, 403, { error: 'admins do not request demo top-ups' });
  }
  const b = await readBody(req);
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount < 1 || amount > 100000) {
    return send(res, 400, { error: 'amount must be an integer 1..100000 virtual credits' });
  }
  const pending = db.prepare("SELECT id FROM topup_requests WHERE user_id = ? AND status = 'pending'").get(user.id);
  if (pending) {
    return send(res, 400, { error: 'you already have a pending top-up request (demo)' });
  }
  const request = {
    id: id('topup-req'), user_id: user.id, amount,
    status: 'pending', note: typeof b.note === 'string' ? b.note.slice(0, 200) : null,
    created_at: nowIso(), decided_at: null, decided_by: null,
  };
  db.prepare(`INSERT INTO topup_requests (id, user_id, amount, status, note, created_at, decided_at, decided_by)
              VALUES (?,?,?,?,?,?,?,?)`)
    .run(request.id, request.user_id, request.amount, request.status, request.note,
      request.created_at, request.decided_at, request.decided_by);
  return send(res, 201, { request: topupRequestRow(request, user.email) });
});

const topupRequestRow = (r, email) => ({
  id: r.id, userId: r.user_id, userEmail: email || null, amount: r.amount,
  status: r.status, note: r.note || null, createdAt: r.created_at,
  decidedAt: r.decided_at || null, decidedBy: r.decided_by || null,
});
const promoRow = (r) => ({
  id: r.id, title: r.title, description: r.description || null,
  bonusAmount: r.bonus_amount, active: Boolean(r.active),
  createdAt: r.created_at, createdBy: r.created_by || null,
});

// GGR (bookmaker only): stakes minus wins. Ledger amounts are SIGNED
// (bet_stake is negative, bet_win positive), so stakes-minus-wins is
// -SUM(bet_stake) - SUM(bet_win).
const ggrSql = (where) => `SELECT COALESCE(-SUM(CASE WHEN type = 'bet_stake' THEN amount END), 0)
  - COALESCE(SUM(CASE WHEN type = 'bet_win' THEN amount END), 0) AS ggr
  FROM transactions ${where}`;

route('GET', '/admin/overview', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const totalUsers = db.prepare('SELECT COUNT(*) c FROM users WHERE COALESCE(is_bot, 0) = 0').get().c;
  const activeToday = db.prepare(`
    SELECT COUNT(*) c FROM (
      SELECT user_id FROM bets WHERE date(created_at) = date('now')
      UNION SELECT user_id FROM transactions WHERE date(created_at) = date('now')
    )`).get().c;
  const turnover = db.prepare('SELECT COALESCE(SUM(stake), 0) s FROM bets').get().s
    + db.prepare('SELECT COALESCE(SUM(stake), 0) s FROM exchange_pairs').get().s;
  const turnoverToday = db.prepare("SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE date(created_at) = date('now')").get().s
    + db.prepare("SELECT COALESCE(SUM(stake), 0) s FROM exchange_pairs WHERE date(created_at) = date('now')").get().s;
  const openBets = db.prepare("SELECT COUNT(*) c FROM bets WHERE status = 'open'").get().c;
  const openExposure = db.prepare("SELECT COALESCE(SUM(potential_return - stake), 0) s FROM bets WHERE status = 'open'").get().s
    + db.prepare("SELECT COALESCE(SUM(liability), 0) s FROM exchange_pairs WHERE status = 'open'").get().s;
  const ggr = db.prepare(ggrSql('')).get().ggr;
  const ggrToday = db.prepare(ggrSql("WHERE date(created_at) = date('now')")).get().ggr;
  const eventCounts = { live: 0, upcoming: 0, finished: 0 };
  for (const r of db.prepare("SELECT status, COUNT(*) c FROM events WHERE id LIKE 'cbz-%' GROUP BY status").all()) {
    if (r.status in eventCounts) eventCounts[r.status] = r.c;
  }
  const txns = db.prepare(`SELECT t.*, u.email AS user_email FROM transactions t
                            LEFT JOIN users u ON u.id = t.user_id
                            ORDER BY t.created_at DESC LIMIT 10`).all();
  const audits = db.prepare('SELECT * FROM admin_audit_log ORDER BY created_at DESC LIMIT 10').all();
  const recentActivity = [
    ...txns.map((t) => ({
      id: t.id, kind: 'txn',
      text: `${t.user_email || 'unknown'}: ${t.type} ${t.amount}`,
      createdAt: t.created_at,
    })),
    ...audits.map((a) => ({
      id: a.id, kind: 'audit',
      text: `${a.admin_email || 'admin'}: ${a.action}${a.detail ? ` — ${a.detail}` : ''}`,
      createdAt: a.created_at,
    })),
  ].sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0)).slice(0, 10);
  return send(res, 200, {
    totalUsers, activeToday, turnover, turnoverToday, openBets, openExposure,
    ggr, ggrToday,
    liveEvents: eventCounts.live, upcomingEvents: eventCounts.upcoming, finishedEvents: eventCounts.finished,
    recentActivity,
  });
});

route('GET', '/admin/users/:id', (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target || target.is_bot) return send(res, 404, { error: 'user not found' });
  const bets = db.prepare(`SELECT b.*, u.email AS user_email, e.home AS home, e.away AS away, e.league AS league
                            FROM bets b LEFT JOIN users u ON u.id = b.user_id
                            LEFT JOIN events e ON e.id = b.event_id
                            WHERE b.user_id = ? ORDER BY b.created_at DESC LIMIT 100`).all(target.id);
  const txns = db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(target.id);
  const exp = db.prepare(`SELECT COALESCE(SUM(stake), 0) AS openStake, COUNT(*) AS openBets,
                           COALESCE(SUM(potential_return), 0) AS maxPayout
                           FROM bets WHERE user_id = ? AND status = 'open'`).get(target.id);
  const escrowHeld = db.prepare(`SELECT COALESCE(SUM(escrow_held), 0) s FROM exchange_offers
                                  WHERE user_id = ? AND status IN ('open', 'partially_matched')`).get(target.id).s;
  return send(res, 200, {
    user: adminUserRow(target),
    bets: bets.map(adminBetRow),
    transactions: txns.map(txnRow),
    exposure: { openStake: exp.openStake, openBets: exp.openBets, maxPayout: exp.maxPayout, escrowHeld },
  });
});

route('PATCH', '/admin/users/:id/limits', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'limits cannot be set on the admin account or internal bot accounts (demo)' });
  }
  const sets = []; const vals = [];
  if ('maxStake' in b) {
    const v = b.maxStake;
    if (v !== null && (!Number.isInteger(v) || (v !== 0 && (v < 1 || v > 1000000)))) {
      return send(res, 400, { error: 'maxStake must be null, 0 (no limit) or an integer 1..1000000' });
    }
    sets.push('max_stake = ?'); vals.push(v === null || v === 0 ? null : v);
  }
  if ('vip' in b) {
    if (typeof b.vip !== 'boolean') return send(res, 400, { error: 'vip must be a boolean' });
    sets.push('vip = ?'); vals.push(b.vip ? 1 : 0);
  }
  if ('tag' in b) {
    const v = b.tag;
    if (v !== null && (typeof v !== 'string' || v.length > 30)) {
      return send(res, 400, { error: 'tag must be null or a string of at most 30 characters' });
    }
    sets.push('tag = ?'); vals.push(v);
  }
  if (!sets.length) return send(res, 400, { error: 'nothing to update — send maxStake, vip or tag' });
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, target.id);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  logAdmin(admin, 'user.limits', `${fresh.email} maxStake=${fresh.max_stake ?? 'none'} vip=${Boolean(fresh.vip)} tag=${fresh.tag ?? ''}`);
  return send(res, 200, { user: adminUserRow(fresh) });
});

route('POST', '/admin/bets/:id/void', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (!reason || reason.length > 200) {
    return send(res, 400, { error: 'reason is required (1..200 characters)' });
  }
  const bet = db.prepare('SELECT * FROM bets WHERE id = ?').get(String(params.id || ''));
  if (!bet) return send(res, 404, { error: 'bet not found' });
  if (bet.status !== 'open') {
    return send(res, 400, { error: `only open bets can be voided (this bet is ${bet.status})` });
  }
  const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
  if (owner) {
    changeBalance(owner, bet.stake, 'refund', `Bet ${bet.id} voided by admin: ${reason}`);
  }
  db.prepare("UPDATE bets SET status = 'void', settled_at = ? WHERE id = ?").run(nowIso(), bet.id);
  const fresh = db.prepare('SELECT * FROM bets WHERE id = ?').get(bet.id);
  logAdmin(admin, 'bet.void', `${bet.id} refunded ${bet.stake} — ${reason}`);
  return send(res, 200, { bet: betRow(fresh), refunded: bet.stake });
});

route('GET', '/admin/events', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const status = queryParams(req).get('status');
  const rows = (status === 'live' || status === 'upcoming' || status === 'finished')
    ? db.prepare("SELECT * FROM events WHERE id LIKE 'cbz-%' AND status = ? ORDER BY start_time").all(status)
    : db.prepare("SELECT * FROM events WHERE id LIKE 'cbz-%' ORDER BY start_time").all();
  return send(res, 200, rows.map((r) => {
    let markets = [];
    try { markets = JSON.parse(r.markets); } catch { markets = []; }
    return {
      id: r.id, home: r.home, away: r.away, league: r.league || null,
      status: r.status, startTime: r.start_time,
      markets: markets.map((m) => ({
        name: m.name, kind: m.kind || null, status: m.status,
        selections: Array.isArray(m.selections) ? m.selections.length : 0,
      })),
    };
  }));
});

const marketToggle = (toStatus) => async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  await readBody(req);
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(String(params.id || ''));
  if (!ev || !ev.id.startsWith('cbz-')) return send(res, 404, { error: 'event not found' });
  let markets;
  try { markets = JSON.parse(ev.markets); } catch { markets = []; }
  const mkt = markets.find((m) => m.name === params.marketName);
  if (!mkt) return send(res, 404, { error: 'market not found for this event' });
  if (toStatus === 'open' && mkt.status === 'settled') {
    return send(res, 400, { error: 'a settled market cannot be resumed (demo)' });
  }
  mkt.status = toStatus;
  db.prepare('UPDATE events SET markets = ? WHERE id = ?').run(JSON.stringify(markets), ev.id);
  logAdmin(admin, toStatus === 'suspended' ? 'market.suspend' : 'market.resume', `${ev.id} / ${mkt.name}`);
  return send(res, 200, { eventId: ev.id, market: mkt.name, status: mkt.status });
};
route('POST', '/admin/events/:id/markets/:marketName/suspend', marketToggle('suspended'));
route('POST', '/admin/events/:id/markets/:marketName/resume', marketToggle('open'));

route('POST', '/admin/events/:id/settle', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(String(params.id || ''));
  if (!ev || !ev.id.startsWith('cbz-')) return send(res, 404, { error: 'event not found' });
  if (ev.status === 'finished') return send(res, 400, { error: 'event already finished (demo)' });
  if (b.void === true) {
    const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
    const settled = settleEventVoid(db, changeBalance, ev, { reason });
    logAdmin(admin, 'event.settle.void', `${ev.id} — ${reason || 'no result'}`);
    return send(res, 200, { eventId: ev.id, settledBets: settled });
  }
  const winner = typeof b.winner === 'string' ? b.winner.trim() : '';
  if (!winner) return send(res, 400, { error: 'winner is required (or void: true)' });
  const homeScore = Number.isFinite(Number(b.homeScore)) ? Number(b.homeScore) : undefined;
  const awayScore = Number.isFinite(Number(b.awayScore)) ? Number(b.awayScore) : undefined;
  const settled = settleEvent(db, changeBalance, ev, winner, { homeScore, awayScore, winner });
  logAdmin(admin, 'event.settle', `${ev.id} winner=${winner}`);
  return send(res, 200, { eventId: ev.id, winner, settledBets: settled });
});

route('GET', '/admin/exposure', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const events = db.prepare("SELECT * FROM events WHERE id LIKE 'cbz-%' ORDER BY start_time").all();
  const perEvent = events.map((ev) => {
    const bets = db.prepare(`SELECT COUNT(*) AS openBets, COALESCE(SUM(stake), 0) AS staked,
                              COALESCE(SUM(potential_return - stake), 0) AS maxPayout
                              FROM bets WHERE event_id = ? AND status = 'open'`).get(ev.id);
    const pairLiability = db.prepare(`SELECT COALESCE(SUM(liability), 0) s FROM exchange_pairs
                                       WHERE event_id = ? AND status = 'open'`).get(ev.id).s;
    return {
      eventId: ev.id, label: `${ev.home} vs ${ev.away}`, league: ev.league || null,
      status: ev.status, openBets: bets.openBets, staked: bets.staked,
      maxPayout: bets.maxPayout, pairLiability,
      exposure: bets.maxPayout + pairLiability,
    };
  });
  // Top backers: open bookmaker stakes + open exchange pairs (backer
  // risks the stake, layer risks the liability). Exposure here is the
  // potential profit at risk: bets (potential_return - stake), pairs
  // backer liability / layer stake. Bots excluded.
  const backers = new Map();
  const add = (email, stake, exposure) => {
    if (!email) return;
    const cur = backers.get(email) || { email, openStake: 0, exposure: 0 };
    cur.openStake += stake; cur.exposure += exposure;
    backers.set(email, cur);
  };
  for (const r of db.prepare(`SELECT b.stake, b.potential_return, u.email FROM bets b
                               JOIN users u ON u.id = b.user_id
                               WHERE b.status = 'open' AND COALESCE(u.is_bot, 0) = 0`).all()) {
    add(r.email, r.stake, r.potential_return - r.stake);
  }
  for (const r of db.prepare(`SELECT p.stake, p.liability, ub.email AS backer_email, ul.email AS layer_email,
                               ub.is_bot AS backer_bot, ul.is_bot AS layer_bot
                               FROM exchange_pairs p
                               LEFT JOIN users ub ON ub.id = p.backer_id
                               LEFT JOIN users ul ON ul.id = p.layer_id
                               WHERE p.status = 'open'`).all()) {
    if (!r.backer_bot) add(r.backer_email, r.stake, r.liability);
    if (!r.layer_bot) add(r.layer_email, r.liability, r.stake);
  }
  const topBackers = [...backers.values()].sort((a, b) => b.openStake - a.openStake).slice(0, 10);
  return send(res, 200, {
    totalExposure: perEvent.reduce((s, e) => s + e.exposure, 0),
    perEvent, topBackers,
  });
});

route('GET', '/admin/topup-requests', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const status = queryParams(req).get('status');
  const rows = (status === 'pending' || status === 'approved' || status === 'rejected')
    ? db.prepare(`SELECT t.*, u.email AS user_email FROM topup_requests t
                   LEFT JOIN users u ON u.id = t.user_id WHERE t.status = ? ORDER BY t.created_at DESC`).all(status)
    : db.prepare(`SELECT t.*, u.email AS user_email FROM topup_requests t
                   LEFT JOIN users u ON u.id = t.user_id ORDER BY t.created_at DESC`).all();
  return send(res, 200, rows.map((r) => topupRequestRow(r, r.user_email)));
});

route('POST', '/admin/topup-requests/:id/approve', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  await readBody(req);
  const request = db.prepare('SELECT * FROM topup_requests WHERE id = ?').get(String(params.id || ''));
  if (!request) return send(res, 404, { error: 'top-up request not found' });
  if (request.status !== 'pending') {
    return send(res, 400, { error: `only pending requests can be approved (this one is ${request.status})` });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(request.user_id);
  if (!target) return send(res, 400, { error: 'user not found' });
  const balance = changeBalance(target, request.amount, 'topup', 'Approved demo top-up request');
  db.prepare('UPDATE topup_requests SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?')
    .run('approved', nowIso(), admin.email, request.id);
  const fresh = db.prepare('SELECT * FROM topup_requests WHERE id = ?').get(request.id);
  logAdmin(admin, 'topup.approve', `${target.email} +${request.amount}`);
  return send(res, 200, { request: topupRequestRow(fresh, target.email), balance });
});

route('POST', '/admin/topup-requests/:id/reject', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  if (b.note !== undefined && (typeof b.note !== 'string' || b.note.length > 200)) {
    return send(res, 400, { error: 'note must be a string of at most 200 characters' });
  }
  const request = db.prepare('SELECT * FROM topup_requests WHERE id = ?').get(String(params.id || ''));
  if (!request) return send(res, 404, { error: 'top-up request not found' });
  if (request.status !== 'pending') {
    return send(res, 400, { error: `only pending requests can be rejected (this one is ${request.status})` });
  }
  db.prepare('UPDATE topup_requests SET status = ?, note = ?, decided_at = ?, decided_by = ? WHERE id = ?')
    .run('rejected', typeof b.note === 'string' ? b.note : request.note, nowIso(), admin.email, request.id);
  const fresh = db.prepare('SELECT * FROM topup_requests WHERE id = ?').get(request.id);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(request.user_id);
  logAdmin(admin, 'topup.reject', `${target ? target.email : request.user_id} ${request.amount}`);
  return send(res, 200, { request: topupRequestRow(fresh, target ? target.email : null) });
});

route('GET', '/admin/promotions', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const rows = db.prepare('SELECT * FROM promotions ORDER BY created_at DESC').all();
  return send(res, 200, rows.map(promoRow));
});

route('POST', '/admin/promotions', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (!title || title.length > 80) {
    return send(res, 400, { error: 'title is required (1..80 characters)' });
  }
  if (b.description !== undefined && (typeof b.description !== 'string' || b.description.length > 300)) {
    return send(res, 400, { error: 'description must be a string of at most 300 characters' });
  }
  if (!Number.isInteger(b.bonusAmount) || b.bonusAmount < 1 || b.bonusAmount > 100000) {
    return send(res, 400, { error: 'bonusAmount must be an integer 1..100000 virtual credits' });
  }
  const promo = {
    id: id('promo'), title, description: typeof b.description === 'string' ? b.description : null,
    bonus_amount: b.bonusAmount, active: 1, created_at: nowIso(), created_by: admin.email,
  };
  db.prepare(`INSERT INTO promotions (id, title, description, bonus_amount, active, created_at, created_by)
              VALUES (?,?,?,?,?,?,?)`)
    .run(promo.id, promo.title, promo.description, promo.bonus_amount, promo.active, promo.created_at, promo.created_by);
  logAdmin(admin, 'promo.create', `${title} bonus ${b.bonusAmount}`);
  return send(res, 201, { promotion: promoRow(promo) });
});

route('PATCH', '/admin/promotions/:id', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  if (typeof b.active !== 'boolean') {
    return send(res, 400, { error: 'active must be a boolean' });
  }
  const promo = db.prepare('SELECT * FROM promotions WHERE id = ?').get(String(params.id || ''));
  if (!promo) return send(res, 404, { error: 'promotion not found' });
  db.prepare('UPDATE promotions SET active = ? WHERE id = ?').run(b.active ? 1 : 0, promo.id);
  const fresh = db.prepare('SELECT * FROM promotions WHERE id = ?').get(promo.id);
  logAdmin(admin, 'promo.update', `${fresh.title} active=${b.active}`);
  return send(res, 200, { promotion: promoRow(fresh) });
});

route('POST', '/admin/promotions/:id/grant', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const promo = db.prepare('SELECT * FROM promotions WHERE id = ?').get(String(params.id || ''));
  if (!promo) return send(res, 404, { error: 'promotion not found' });
  if (!promo.active) return send(res, 400, { error: 'promotion is not active (demo)' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.userId || ''));
  if (!target || target.is_bot || target.role === 'admin') {
    return send(res, 400, { error: 'cannot grant a promotion to this user (demo)' });
  }
  const already = db.prepare('SELECT 1 FROM promo_grants WHERE promotion_id = ? AND user_id = ?')
    .get(promo.id, target.id);
  if (already) return send(res, 400, { error: 'this promotion was already granted to this user (demo)' });
  const balance = changeBalance(target, promo.bonus_amount, 'bonus', `Promo: ${promo.title}`);
  db.prepare('INSERT INTO promo_grants (promotion_id, user_id, created_at) VALUES (?,?,?)')
    .run(promo.id, target.id, nowIso());
  logAdmin(admin, 'promo.grant', `${promo.title} -> ${target.email} +${promo.bonus_amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance });
});

route('GET', '/admin/reports', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const daysParam = Number(queryParams(req).get('days'));
  const days = daysParam === 7 || daysParam === 30 || daysParam === 90 ? daysParam : 30;
  const startDate = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const daily = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    daily.push({ date: new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), turnover: 0, ggr: 0, bets: 0 });
  }
  const byDate = new Map(daily.map((d) => [d.date, d]));
  for (const r of db.prepare(`SELECT date(created_at) AS d, COALESCE(SUM(stake), 0) AS s, COUNT(*) AS c
                               FROM bets WHERE date(created_at) >= ? GROUP BY d`).all(startDate)) {
    const row = byDate.get(r.d); if (row) { row.turnover += r.s; row.bets += r.c; }
  }
  for (const r of db.prepare(`SELECT date(created_at) AS d, COALESCE(SUM(stake), 0) AS s
                               FROM exchange_pairs WHERE date(created_at) >= ? GROUP BY d`).all(startDate)) {
    const row = byDate.get(r.d); if (row) row.turnover += r.s;
  }
  for (const r of db.prepare(`SELECT date(created_at) AS d,
                               COALESCE(-SUM(CASE WHEN type = 'bet_stake' THEN amount END), 0)
                               - COALESCE(SUM(CASE WHEN type = 'bet_win' THEN amount END), 0) AS g
                               FROM transactions WHERE type IN ('bet_stake', 'bet_win')
                               AND date(created_at) >= ? GROUP BY d`).all(startDate)) {
    const row = byDate.get(r.d); if (row) row.ggr = r.g;
  }
  const netSql = `SELECT u.email AS email,
    COALESCE(SUM(CASE WHEN t.type = 'bet_win' THEN t.amount WHEN t.type = 'bet_stake' THEN t.amount ELSE 0 END), 0) AS net
    FROM transactions t JOIN users u ON u.id = t.user_id
    WHERE t.type IN ('bet_stake', 'bet_win') AND COALESCE(u.is_bot, 0) = 0
    AND date(t.created_at) >= ? GROUP BY u.id, u.email`;
  // Net uses signed ledger amounts (bet_stake negative, bet_win
  // positive), so net = SUM(bet_win) + SUM(bet_stake) = wins - stakes.
  const topWinners = db.prepare(`${netSql} HAVING net > 0 ORDER BY net DESC LIMIT 10`).all(startDate)
    .map((r) => ({ email: r.email, net: r.net }));
  const topLosers = db.prepare(`${netSql} HAVING net < 0 ORDER BY net ASC LIMIT 10`).all(startDate)
    .map((r) => ({ email: r.email, net: r.net }));
  return send(res, 200, { daily, topWinners, topLosers });
});

const SETTING_VALIDATORS = {
  commission_pct: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 50,
  min_stake: (v) => Number.isInteger(v) && v >= 1 && v <= 10000,
  max_stake: (v) => Number.isInteger(v) && v >= 1 && v <= 1000000,
  site_max_stake: (v) => Number.isInteger(v) && v >= 1 && v <= 1000000,
  maintenance_mode: (v) => v === 0 || v === 1 || typeof v === 'boolean',
  announcement: (v) => typeof v === 'string' && v.length <= 200,
};

route('GET', '/admin/settings', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  return send(res, 200, getSettings());
});

route('POST', '/admin/settings', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const key = String(b.key || '');
  if (!(key in SETTING_VALIDATORS)) {
    return send(res, 400, { error: 'unknown setting key (demo)' });
  }
  if (!SETTING_VALIDATORS[key](b.value)) {
    return send(res, 400, { error: `invalid value for ${key}` });
  }
  const stored = key === 'maintenance_mode' ? (b.value === true || b.value === 1 ? 1 : 0) : b.value;
  const newMin = key === 'min_stake' ? stored : getSetting('min_stake');
  const newMax = key === 'max_stake' ? stored : getSetting('max_stake');
  if (newMin > newMax) {
    return send(res, 400, { error: 'min_stake must be <= max_stake' });
  }
  db.prepare(`INSERT INTO admin_settings (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(key, String(stored));
  logAdmin(admin, 'settings.update', `${key}=${stored}`);
  return send(res, 200, { settings: getSettings() });
});

route('GET', '/admin/audit-log', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const raw = Number(queryParams(req).get('limit'));
  const limit = Number.isFinite(raw) ? Math.min(500, Math.max(1, Math.floor(raw))) : 100;
  const rows = db.prepare('SELECT * FROM admin_audit_log ORDER BY created_at DESC LIMIT ?').all(limit);
  return send(res, 200, rows.map((r) => ({
    id: r.id, adminEmail: r.admin_email || null, action: r.action,
    detail: r.detail || null, createdAt: r.created_at,
  })));
});

// ---- sports events + betting (demo API surface; the frontend opens an
//      external sportsbook via /sportsbook/callback/open, mocked below)
route('GET', '/sports/events', (req, res) => {
  // REAL matches only (ids "cbz-*", from the Crex feed). Simulated and
  // hand-seeded fake fixtures were removed on Meer's order (2026-11-30)
  // and are filtered out here even if stale rows linger in the DB.
  const rows = db.prepare("SELECT * FROM events WHERE id LIKE 'cbz-%' ORDER BY start_time").all();
  return send(res, 200, rows.map(eventRow));
});

route('GET', '/sports/events/:eventId', (req, res, params) => {
  if (!params.eventId.startsWith('cbz-')) {
    return send(res, 404, { error: 'event not found (only real matches are served)' });
  }
  const row = db.prepare('SELECT * FROM events WHERE id = ?').get(params.eventId);
  if (!row) return send(res, 404, { error: 'event not found' });
  return send(res, 200, eventRow(row));
});

route('POST', '/bets', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  const { eventId, market = '1X2', selection, stake } = b;
  const stakeInt = Math.floor(Number(stake));
  // Maintenance blocks new bets before anything else.
  if (getSetting('maintenance_mode') === 1) {
    return send(res, 503, { error: 'Site is in maintenance mode (demo)' });
  }
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId || '');
  if (!ev) return send(res, 404, { error: 'event not found' });
  // REAL matches only — simulated/seeded fake events were removed on
  // Meer's order (2026-11-30) and can no longer take bets.
  if (!ev.id.startsWith('cbz-')) {
    return send(res, 400, { error: 'only real matches are open for betting (demo)' });
  }
  // Bets are accepted on upcoming events AND on live (in-play) real
  // matches. Odds are locked at placement time.
  if (ev.status === 'finished') return send(res, 400, { error: 'event already finished (demo)' });
  if (ev.status !== 'upcoming' && ev.status !== 'live') {
    return send(res, 400, { error: 'event is not open for betting (demo)' });
  }
  const markets = JSON.parse(ev.markets);
  // Match the named market among markets with status EXACTLY 'open' —
  // a suspended market takes no bets. No silent fallback to a different
  // market when a name was given; the unnamed fallback (markets[0])
  // must itself be open.
  const mkt = markets.find((m) => m.name === market && m.status === 'open')
    || (b.market ? null : (markets[0] && markets[0].status === 'open' ? markets[0] : null));
  if (!mkt) return send(res, 400, { error: 'market not available for this event' });
  const sel = mkt.selections.find((s) => s.name === selection);
  if (!sel) return send(res, 400, { error: 'selection not available for this event' });
  if (!stakeInt || stakeInt <= 0) return send(res, 400, { error: 'stake must be a positive number of play credits' });
  const limitErr = stakeLimitError(user, stakeInt);
  if (limitErr) return send(res, limitErr.status, { error: limitErr.error });
  if (stakeInt > user.balance) return send(res, 400, { error: 'Insufficient virtual balance — top up demo credits first' });
  const bet = {
    id: id('bet'), user_id: user.id, event_id: ev.id, market: mkt.name, selection: sel.name,
    odds: sel.odds, stake: stakeInt, potential_return: Math.round(stakeInt * sel.odds * 100) / 100,
    status: 'open', created_at: nowIso(), settled_at: null,
  };
  db.prepare(`INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(bet.id, bet.user_id, bet.event_id, bet.market, bet.selection, bet.odds, bet.stake, bet.potential_return, bet.status, bet.created_at);
  const balance = changeBalance(user, -stakeInt, 'bet_stake', `Bet ${bet.id} on ${ev.home} vs ${ev.away} (${sel.name})`);
  return send(res, 201, { bet: betRow(bet), balance, currency: 'DEMO', virtual: true });
});

route('GET', '/bets', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const rows = db.prepare('SELECT * FROM bets WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
  return send(res, 200, rows.map(betRow));
});

// ---- betting exchange (back/lay, Match Winner market only — ----------
// server/exchange.js). Users offer prices to each other; escrow is
// locked at placement (back: stake, lay: liability) and matched pairs
// settle from the same event result as the bookmaker bets above. Two
// disclosed internal bots keep the book liquid (is_bot accounts).
route('POST', '/exchange/offer', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  try {
    const { offer, pairs } = exchange.createOffer(db, changeBalance, user, b);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    return send(res, 201, {
      offer, matchedPairs: pairs.length, pairs,
      balance: fresh.balance, currency: 'DEMO', virtual: true,
    });
  } catch (err) {
    if (err instanceof exchange.HttpError) return send(res, err.status, { error: err.message });
    throw err;
  }
});

route('GET', '/exchange/book/:eventId', (req, res, params) => {
  if (!params.eventId.startsWith('cbz-')) {
    return send(res, 404, { error: 'event not found (exchange covers real matches only)' });
  }
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(params.eventId);
  if (!ev) return send(res, 404, { error: 'event not found' });
  return send(res, 200, exchange.bookForEvent(db, ev));
});

route('GET', '/exchange/my-offers', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  return send(res, 200, exchange.listMyOffers(db, user.id));
});

route('POST', '/exchange/cancel/:offerId', async (req, res, params) => {
  const user = requireUser(req, res); if (!user) return;
  await readBody(req);
  try {
    const result = exchange.cancelOffer(db, changeBalance, user, params.offerId);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    return send(res, 200, { ...result, balance: fresh.balance, currency: 'DEMO', virtual: true });
  } catch (err) {
    if (err instanceof exchange.HttpError) return send(res, err.status, { error: err.message });
    throw err;
  }
});

// Demo settlement override: post a final score for a REAL match, open
// bets on it settle. (Normal settlement is automatic from the feed —
// see realdata.js. Fake/seeded events no longer exist to settle.)
route('POST', '/demo/events/:eventId/result', async (req, res, params) => {
  const b = await readBody(req);
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(params.eventId);
  if (!ev) return send(res, 404, { error: 'event not found' });
  if (!ev.id.startsWith('cbz-')) {
    return send(res, 400, { error: 'only real matches can be settled (demo)' });
  }
  if (ev.status === 'finished') return send(res, 400, { error: 'event already settled' });
  const homeScore = Number(b.homeScore); const awayScore = Number(b.awayScore);
  if (Number.isNaN(homeScore) || Number.isNaN(awayScore)) {
    return send(res, 400, { error: 'homeScore and awayScore are required (demo result)' });
  }
  const winner = homeScore > awayScore ? ev.home : homeScore < awayScore ? ev.away : 'Draw';
  const settled = settleEvent(db, changeBalance, ev, winner, { homeScore, awayScore, winner });
  return send(res, 200, { eventId: ev.id, winner, settledBets: settled, demo: true });
});

// ---- scraped reference-market rates (Puppeteer scraper ingest) --------
// The reference exchange (wbhbhks5x3.xyz) is blocked from cloud IPs, so
// the Puppeteer scraper runs on the owner's PC, where the site loads, and
// PUSHES each changed full-market snapshot here. The frontend reads the
// latest snapshot per match from the GET routes below. Exact JSON shape:
// SCRAPED_MARKET_SHAPE.md at the repo root.
//
// POST is guarded by a shared secret (header X-Scraper-Key, env
// SCRAPER_KEY, default 'sahara-demo-scraper-key'). This is a learning
// demo, not a hardened API — the key only keeps random POSTs out. Only
// the latest snapshot per match is stored (upsert by match_key).
const SCRAPER_KEY = process.env.SCRAPER_KEY || 'sahara-demo-scraper-key';
const scrapedRow = (r) => {
  const data = JSON.parse(r.snapshot);
  const receivedMs = new Date(r.received_at).getTime();
  return {
    matchKey: r.match_key, home: r.home, away: r.away,
    receivedAt: r.received_at,
    ageSec: Math.max(0, Math.floor((Date.now() - receivedMs) / 1000)),
    data,
  };
};

// Drop snapshots older than ~2h (finished matches) so the list only shows
// matches the scraper is still feeding. Called lazily on every GET — no
// timer needed. The cutoff is computed in JS as ISO text so the TEXT
// comparison against updated_at (also ISO) is correct. The scraper also
// re-pushes an unchanged snapshot every 10 min (heartbeat), so a long
// match whose odds do not move is not pruned by mistake.
const SCRAPED_PRUNE_MS = 2 * 3600 * 1000;
const pruneScraped = () => {
  const cutoff = new Date(Date.now() - SCRAPED_PRUNE_MS).toISOString();
  db.prepare('DELETE FROM scraped_rates WHERE updated_at < ?').run(cutoff);
};

route('POST', '/api/scraped-rates', async (req, res) => {
  if (req.headers['x-scraper-key'] !== SCRAPER_KEY) {
    return send(res, 401, { error: 'missing or wrong X-Scraper-Key' });
  }
  const b = await readBody(req);
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    return send(res, 400, { error: 'snapshot body must be a JSON object' });
  }
  const matchKey = String(b.matchKey || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,119}$/.test(matchKey)) {
    return send(res, 400, { error: 'matchKey is required (slug like home-vs-away)' });
  }
  if (typeof b.home !== 'string' || !b.home.trim() || typeof b.away !== 'string' || !b.away.trim()) {
    return send(res, 400, { error: 'home and away team names are required' });
  }
  const snapshot = JSON.stringify(b);
  if (snapshot.length > 200000) {
    return send(res, 400, { error: 'snapshot too large (max 200 KB)' });
  }
  const now = nowIso();
  db.prepare(`INSERT INTO scraped_rates (match_key, home, away, snapshot, received_at, updated_at)
              VALUES (?,?,?,?,?,?)
              ON CONFLICT(match_key) DO UPDATE SET home=excluded.home, away=excluded.away,
                snapshot=excluded.snapshot, received_at=excluded.received_at, updated_at=excluded.updated_at`)
    .run(matchKey, b.home.trim(), b.away.trim(), snapshot, now, now);
  return send(res, 200, { ok: true, matchKey, receivedAt: now });
});

route('GET', '/api/scraped-rates', (req, res) => {
  pruneScraped();
  const rows = db.prepare('SELECT * FROM scraped_rates ORDER BY updated_at DESC').all();
  return send(res, 200, rows.map(scrapedRow));
});

route('GET', '/api/scraped-rates/:key', (req, res, params) => {
  pruneScraped();
  const row = db.prepare('SELECT * FROM scraped_rates WHERE match_key = ?')
    .get(String(params.key || '').toLowerCase());
  if (!row) return send(res, 404, { error: 'no scraped snapshot for this match' });
  return send(res, 200, scrapedRow(row));
});

// ---- LIVE cricket — REAL matches only (Crex feed, see realdata.js)
// Returns the first currently-live real match, or { live: null } when no
// real match is in progress. (The simulated live match that used to live
// here was removed on Meer's order, 2026-11-30 — empty is correct when
// nothing real is on.)
route('GET', '/sports/live', (req, res) => {
  const row = db.prepare("SELECT * FROM events WHERE status = 'live' AND id LIKE 'cbz-%'").get();
  if (!row) {
    return send(res, 200, { live: null,
      note: 'No real match is live right now (demo).' });
  }
  return send(res, 200, eventRow(row));
});

route('POST', '/sportsbook/callback/open', async (req, res) => {
  await readBody(req);
  return send(res, 200, { mocked: true, url: null,
    note: 'Demo: the real product embeds a third-party sportsbook here. Not connected — use /sports/events + /bets for the learning flow.' });
});

// ---- casino catalog (frontend endpoints; static mock data, NO game engines)
const providersFor = (category) => {
  const counts = {};
  for (const g of CASINO_GAMES) {
    if (!category || category === 'casino' || g.category === category) {
      counts[g.provider.name] = (counts[g.provider.name] || 0) + 1;
    }
  }
  return Object.entries(counts).map(([title, gameCount]) => ({ title, gameCount }));
};
const gamesFor = (pred) => CASINO_GAMES.filter(pred);

route('POST', '/casino/provider', async (req, res) => {
  const b = await readBody(req);
  return send(res, 200, providersFor(b.name));
});
route('POST', '/casino/gamelist', async (req, res) => {
  const b = await readBody(req);
  const title = (b.title || 'casino').toLowerCase();
  return send(res, 200, gamesFor((g) => title === 'casino' ? true : g.category === title));
});
route('POST', '/casino/allgameget', async (req, res) => { await readBody(req); return send(res, 200, CASINO_GAMES); });
route('POST', '/casino/liveCasinolist', async (req, res) => { await readBody(req); return send(res, 200, gamesFor((g) => g.live)); });
route('POST', '/casino/virtualgamelist', (req, res) => send(res, 200, gamesFor((g) => g.virtual)));
route('POST', '/casino/searchgame', async (req, res) => {
  const b = await readBody(req);
  const q = String(b.name || b.gameName || '').toLowerCase();
  return send(res, 200, gamesFor((g) => g.name.toLowerCase().includes(q)));
});
route('POST', '/casino/eachgameget', async (req, res) => {
  const b = await readBody(req);
  return send(res, 200, gamesFor((g) => g.provider.name === String(b.id || '').toLowerCase()));
});
route('POST', '/casino/history', (req, res) => send(res, 200, [])); // no real game play exists in the demo
route('GET', '/casino/getJackpot', (req, res) => send(res, 200, { amount: 1250000, currency: 'DEMO', virtual: true, mocked: true }));
route('GET', '/casino/getMessage', (req, res) => send(res, 200, []));
route('POST', '/casino/isReadMessage', (req, res) => send(res, 200, { success: true, mocked: true }));

const openGameMock = async (req, res) => {
  await readBody(req);
  return send(res, 200, { mocked: true, url: null,
    note: 'Demo: real game providers/engines are NOT included. This endpoint only shows the expected response shape.' });
};
route('POST', '/riseup/opengame', openGameMock);
route('POST', '/loginx_pragmatic/opengame', openGameMock);
route('POST', '/multigames/casino/opengame', openGameMock);
route('POST', '/multigames/casino/gamelist', async (req, res) => { await readBody(req); return send(res, 200, CASINO_GAMES); });
route('POST', '/multigames/casino/provider', async (req, res) => { await readBody(req); return send(res, 200, providersFor()); });
route('POST', '/multigames/casino/liveCasinolist', (req, res) => send(res, 200, gamesFor((g) => g.live)));
route('POST', '/multigames/casino/virtualgamelist', (req, res) => send(res, 200, gamesFor((g) => g.virtual)));
route('POST', '/multigames/casino/searchgame', async (req, res) => {
  const b = await readBody(req);
  const q = String(b.gameName || b.name || '').toLowerCase();
  return send(res, 200, gamesFor((g) => g.name.toLowerCase().includes(q)));
});
route('POST', '/multigames/casino/history', (req, res) => send(res, 200, []));
route('POST', '/zeus/casino/list', (req, res) => send(res, 200, CASINO_GAMES));
route('POST', '/zeus/casino/liveCasinolist', (req, res) => send(res, 200, gamesFor((g) => g.live)));
route('POST', '/zeus/casino/virtualgamelist', (req, res) => send(res, 200, gamesFor((g) => g.virtual)));
route('POST', '/zeus/casino/providergame', (req, res) => send(res, 200, CASINO_GAMES));
route('POST', '/zeus/casino/getGame', openGameMock);
route('POST', '/zeus/casino/searchgame', async (req, res) => {
  const b = await readBody(req);
  const q = String(b.gameName || b.name || '').toLowerCase();
  return send(res, 200, gamesFor((g) => g.name.toLowerCase().includes(q)));
});

// ---- dashboard extras (frontend endpoints)
route('GET', '/dashboard/selectCategory', (req, res) => send(res, 200, CATEGORIES));
route('POST', '/dashboard/setFreeBonus', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  const value = Math.max(0, Math.floor(Number(b.value) || 0));
  db.prepare('UPDATE users SET free_bonus = ? WHERE id = ?').run(value, user.id);
  return send(res, 200, { value, currency: 'DEMO', virtual: true });
});
route('GET', '/dashboard/getFreeBonus', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  return send(res, 200, { value: user.free_bonus, currency: 'DEMO', virtual: true });
});
route('POST', '/dashboard/favoriteSet', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  db.prepare('INSERT OR IGNORE INTO favorites (user_id, game_id) VALUES (?,?)').run(user.id, String(b.gameId));
  return send(res, 200, { success: true });
});
route('POST', '/dashboard/favoriteGet', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  await readBody(req);
  const rows = db.prepare('SELECT game_id FROM favorites WHERE user_id = ?').all(user.id);
  const favs = new Set(rows.map((r) => r.game_id));
  return send(res, 200, gamesFor((g) => favs.has(g.gameid)));
});
route('GET', '/dashboard/get-ranking', (req, res) => send(res, 200, RANKING));
route('GET', '/dashboard/get-monthlyranking', (req, res) => send(res, 200, RANKING));
route('POST', '/dashboard/get-recentlygames', async (req, res) => { await readBody(req); return send(res, 200, []); });

// ---- promotions (static mock; demo API surface)
route('GET', '/promotions', (req, res) => send(res, 200, PROMOTIONS));

// ---------------------------------------------------------------- server
function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const pat = r.pattern.split('/').filter(Boolean);
    const seg = pathname.split('/').filter(Boolean);
    if (pat.length !== seg.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < pat.length; i += 1) {
      if (pat[i].startsWith(':')) params[pat[i].slice(1)] = decodeURIComponent(seg[i]);
      else if (pat[i] !== seg[i]) { ok = false; break; }
    }
    if (ok) return { handler: r.handler, params };
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {});
    const { pathname } = new URL(req.url, 'http://localhost');
    const m = matchRoute(req.method, pathname);
    if (!m) return send(res, 404, { error: `No demo route for ${req.method} ${pathname}` });
    return await m.handler(req, res, m.params);
  } catch (err) {
    return send(res, 500, { error: `Demo server error: ${err.message}` });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Sahara LEARNING backend (virtual credits only) listening on http://localhost:${PORT}`);
    if (process.env.SAHARA_REAL !== '0') {
      realdata.start();
      console.log('Real cricket data poller started (Crex live-score feed, 30s poll, demo odds model).');
    }
  });
}

module.exports = { server, realdata };
