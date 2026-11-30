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
const agents = require('./agents');
const { createRealDataPoller } = require('./realdata');
const exchange = require('./exchange');
const { attachLivePush } = require('./livePush');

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
    parentId: u.parent_id || null,
    creditLimit: u.credit_limit || 0,
    commissionPct: u.commission_pct || 0,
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
  // Kill-switch: a blocked AGENT freezes its whole downline instantly —
  // every player under it is refused, even though the player row itself
  // is not blocked (research §3/§6).
  const frozen = agents.blockedAncestor(db, user);
  if (frozen && frozen.id !== user.id) {
    send(res, 403, { error: 'Your agent account has been frozen by the admin — betting is paused (demo)' });
    return null;
  }
  return user;
}

// Staff guard: master admin OR agent. The role is read from the users
// table (server-side), never from the token. Agents see only their own
// downline — every staff endpoint must scope with agents.visibleIds()
// (see the per-route scoping below); master-only routes keep
// requireAdmin.
function requireStaff(req, res) {
  const user = requireUser(req, res); if (!user) return null;
  if (user.role !== 'admin' && user.role !== 'agent') {
    send(res, 403, { error: 'Admin access required (demo)' }); return null;
  }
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
  commission_ceiling: 50, liability_ceiling: 500000, site_max_win: 500000,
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
    commissionCeiling: getSetting('commission_ceiling'),
    liabilityCeiling: getSetting('liability_ceiling'),
    siteMaxWin: getSetting('site_max_win'),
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
  maxStake: u.max_stake ?? null, maxWin: u.max_win ?? null,
  vip: Boolean(u.vip), tag: u.tag ?? null,
  parentId: u.parent_id || null, parentEmail: u.parent_email || null,
  creditLimit: u.credit_limit || 0, commissionPct: u.commission_pct || 0,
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
  const staff = requireStaff(req, res); if (!staff) return;
  // Agents see only their downline; master sees everything (null = all).
  const ids = agents.visibleIds(db, staff);
  const inScope = ids ? `AND id IN (${ids.map(() => '?').join(',')})` : '';
  const inScopeBets = ids ? `AND user_id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids || [];
  const users = db.prepare(`SELECT COUNT(*) c FROM users WHERE COALESCE(is_bot, 0) = 0 ${inScope}`).get(...args).c;
  const openBets = db.prepare(`SELECT COUNT(*) c FROM bets WHERE status = 'open' ${inScopeBets}`).get(...args).c;
  const settledBets = db.prepare(`SELECT COUNT(*) c FROM bets WHERE status IN ('won', 'lost') ${inScopeBets}`).get(...args).c;
  const totalStaked = db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE 1 = 1 ${inScopeBets}`).get(...args).s;
  const totalTopup = db.prepare(`SELECT COALESCE(SUM(amount), 0) s FROM transactions WHERE type = 'topup' ${inScopeBets.replace(/user_id/g, 'user_id')}`).get(...args).s;
  const totalBalance = db.prepare(`SELECT COALESCE(SUM(balance), 0) s FROM users WHERE COALESCE(is_bot, 0) = 0 ${inScope}`).get(...args).s;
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
  const staff = requireStaff(req, res); if (!staff) return;
  // Internal exchange liquidity bots (is_bot = 1) are not people — excluded.
  const ids = agents.visibleIds(db, staff);
  const scope = ids ? `AND u.id IN (${ids.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT u.id, u.email, u.username, u.balance, COALESCE(u.role, 'user') AS role,
                            COALESCE(u.blocked, 0) AS blocked, u.created_at, u.parent_id,
                            u.credit_limit, u.commission_pct,
                            p.email AS parent_email
                            FROM users u LEFT JOIN users p ON p.id = u.parent_id
                            WHERE COALESCE(u.is_bot, 0) = 0 ${scope} ORDER BY u.created_at DESC`)
    .all(...(ids || []));
  return send(res, 200, rows.map((u) => ({
    id: u.id, email: u.email, username: u.username,
    balance: u.balance, role: u.role, blocked: Boolean(u.blocked), createdAt: u.created_at,
    parentId: u.parent_id || null, parentEmail: u.parent_email || null,
    creditLimit: u.credit_limit || 0, commissionPct: u.commission_pct || 0,
  })));
});

route('GET', '/admin/bets', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scope = ids ? `AND b.user_id IN (${ids.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT b.*, u.email AS user_email, e.home AS home, e.away AS away, e.league AS league
                            FROM bets b
                            LEFT JOIN users u ON u.id = b.user_id
                            LEFT JOIN events e ON e.id = b.event_id
                            WHERE 1 = 1 ${scope}
                            ORDER BY b.created_at DESC LIMIT 500`).all(...(ids || []));
  return send(res, 200, rows.map((r) => ({
    ...betRow(r), userEmail: r.user_email,
    eventLabel: (r.home && r.away) ? `${r.home} vs ${r.away}` : r.event_id,
    league: r.league || null,
  })));
});

route('GET', '/admin/transactions', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scope = ids ? `AND t.user_id IN (${ids.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT t.*, u.email AS user_email
                            FROM transactions t
                            LEFT JOIN users u ON u.id = t.user_id
                            WHERE COALESCE(u.is_bot, 0) = 0 ${scope}
                            ORDER BY t.created_at DESC LIMIT 500`).all(...(ids || []));
  return send(res, 200, rows.map((r) => ({ ...txnRow(r), userEmail: r.user_email })));
});

route('POST', '/admin/topup', async (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.userId || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.is_bot) return send(res, 400, { error: 'cannot top up internal bot accounts (demo)' });
  // Agents top up only their own players, and only up to their
  // remaining credit (child credit can never exceed the parent's).
  if (!agents.isMaster(staff)) {
    if (target.role !== 'user' || !agents.isInDownline(db, staff, target.id)) {
      return send(res, 403, { error: 'you can only top up players in your own downline (demo)' });
    }
  }
  const amount = Math.floor(Number(b.amount));
  if (!amount || amount <= 0 || amount > 100000) {
    return send(res, 400, { error: 'amount must be 1..100000 virtual credits' });
  }
  if (!agents.isMaster(staff) && amount > agents.remainingCredit(db, staff)) {
    return send(res, 400, { error: 'amount exceeds your remaining credit limit (demo)' });
  }
  const balance = changeBalance(target, amount, 'topup', 'Admin demo top-up of play credits (no real payment)');
  logAdmin(staff, 'topup', `${target.email} +${amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance, currency: 'DEMO', virtual: true });
});

// ---- admin/staff account creation (hierarchy-aware) -------------------
// POST /admin/users — create an agent or a player. Master admin creates
// agents (role 'agent', parent = master) and players (role 'user',
// parent = the named agent, or the master when no agent is named).
// An AGENT calling this endpoint creates only players under itself.
// Backend-enforced caps (research §1): child commission % <= parent's %,
// child credit <= parent's remaining credit. Public self-registration
// stays disabled — accounts are created here only.
async function createAccountRoute(req, res, caller, preBody) {
  const b = preBody || await readBody(req);
  const email = String(b.email || '').trim();
  const password = String(b.password || '');
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!email || !password) return send(res, 400, { error: 'email and password are required' });
  if (password.length < 6) return send(res, 400, { error: 'password must be at least 6 characters' });
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    return send(res, 400, { error: 'An account with this email already exists (demo)' });
  }
  const wantRole = String(b.role || 'user').toLowerCase();
  const role = agents.isMaster(caller)
    ? (wantRole === 'agent' ? 'agent' : 'user')
    : 'user'; // agents create players only, never agents
  const initialBalance = b.initialBalance === undefined ? 0 : b.initialBalance;
  if (!Number.isInteger(initialBalance) || initialBalance < 0 || initialBalance > 100000) {
    return send(res, 400, { error: 'initialBalance must be an integer 0..100000 virtual credits' });
  }
  // Resolve the parent: agent -> itself; master creating an agent ->
  // master; master creating a player -> the named agent, else master.
  let parent = null;
  if (role === 'agent') {
    parent = caller; // master admin is the agent's parent
  } else if (!agents.isMaster(caller)) {
    parent = caller;
  } else if (b.parentId) {
    parent = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.parentId));
    if (!parent || parent.role !== 'agent') {
      return send(res, 400, { error: 'parentId must be an existing agent (demo)' });
    }
  } else {
    parent = caller;
  }
  const commissionPct = b.commissionPct === undefined ? (role === 'agent' ? 0 : 0) : b.commissionPct;
  if (typeof commissionPct !== 'number' || commissionPct < 0 || commissionPct > 100) {
    return send(res, 400, { error: 'commissionPct must be a number 0..100' });
  }
  if (role === 'agent') {
    if (commissionPct > getSetting('commission_ceiling')) {
      return send(res, 400, { error: `agent commission cannot exceed the ${getSetting('commission_ceiling')}% ceiling (demo)` });
    }
    if (commissionPct > (parent.commission_pct || 0)) {
      return send(res, 400, { error: 'agent commission cannot exceed the parent commission (demo)' });
    }
  }
  const creditLimit = b.creditLimit === undefined ? 0 : b.creditLimit;
  if (!Number.isInteger(creditLimit) || creditLimit < 0 || creditLimit > 10000000) {
    return send(res, 400, { error: 'creditLimit must be an integer 0..10000000 virtual credits' });
  }
  if (role === 'agent' && !agents.isMaster(caller)) {
    return send(res, 403, { error: 'agents cannot create agents (demo)' });
  }
  // A player's initial balance is credit from the parent — it must fit
  // the parent's remaining credit (master admin is uncapped).
  if (role === 'user' && initialBalance > 0 && !agents.isMaster(parent)) {
    if (initialBalance > agents.remainingCredit(db, parent)) {
      return send(res, 400, { error: 'initial balance exceeds the parent agent remaining credit (demo)' });
    }
  }
  const user = {
    id: id('user'), email, username: name || String(email).split('@')[0],
    firstname: name, lastname: '', country: '', currency: 'DEMO',
    balance: initialBalance, created_at: nowIso(),
  };
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, role, parent_id, credit_limit, commission_pct, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(user.id, user.email, user.username, user.firstname, user.lastname, user.country, user.currency,
      hashPassword(password), user.balance, role, parent.id, creditLimit, commissionPct, user.created_at);
  if (initialBalance > 0) {
    recordTxn(user.id, 'bonus', initialBalance, initialBalance, 'Initial play credits set by admin');
  }
  logAdmin(caller, role === 'agent' ? 'agent.create' : 'user.create',
    `${email} (role ${role}, parent ${parent.email}, initial ${initialBalance})`);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  return send(res, 201, { user: publicUser(fresh) });
}

route('POST', '/admin/users', async (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  return createAccountRoute(req, res, staff);
});

// PATCH /admin/users/:id/block — toggle the blocked flag. The admin
// account and the internal exchange bots can never be blocked.
route('PATCH', '/admin/users/:id/block', async (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  if (typeof b.blocked !== 'boolean') {
    return send(res, 400, { error: 'blocked must be a boolean' });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be blocked (demo)' });
  }
  // Agents block only players in their own downline (never another
  // agent, never a sibling branch). Blocking an agent freezes its whole
  // downline — see requireUser's blocked-ancestor check.
  if (!agents.isMaster(staff) && !agents.isInDownline(db, staff, target.id)) {
    return send(res, 403, { error: 'you can only block accounts in your own downline (demo)' });
  }
  if (!agents.isMaster(staff) && target.role === 'agent') {
    return send(res, 403, { error: 'agents cannot block other agents (demo)' });
  }
  db.prepare('UPDATE users SET blocked = ? WHERE id = ?').run(b.blocked ? 1 : 0, target.id);
  logAdmin(staff, b.blocked ? 'user.block' : 'user.unblock', target.email);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  return send(res, 200, { user: publicUser(fresh) });
});

// POST /admin/deduct — subtract virtual credits from a user. Refuses
// invalid amounts, missing users, admin/bot targets, and overdrafts.
route('POST', '/admin/deduct', async (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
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
  if (!agents.isMaster(staff) && !agents.isInDownline(db, staff, target.id)) {
    return send(res, 403, { error: 'you can only deduct from players in your own downline (demo)' });
  }
  if (amount > target.balance) {
    return send(res, 400, { error: 'amount exceeds the user balance — balance cannot go below 0' });
  }
  const balance = changeBalance(target, -amount, 'deduct', 'Admin deduction of play credits (demo)');
  logAdmin(staff, 'deduct', `${target.email} -${amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance, currency: 'DEMO', virtual: true });
});

// POST /admin/users/:id/credit — the admin panel's single add/withdraw
// endpoint (2026-12-01: user self top-up is gone, money moves ONLY
// through the admin panel). Body {amount, reason?}: a positive amount
// ADDS funds, a negative amount WITHDRAWS them. Master admin: any
// player or agent. An agent: only players in its own downline, and an
// add must fit its remaining credit (child credit can never exceed the
// parent's — research §1). Guards: a withdrawal can never take a
// balance below 0; topping up an agent can never exceed that agent's
// credit limit; the admin account and internal bots are never targets.
// Every call writes a wallet transaction row (via changeBalance) and an
// audit-log entry with before/after balances.
route('POST', '/admin/users/:id/credit', async (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 400, { error: 'cannot adjust the admin account or internal bot accounts (demo)' });
  }
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) {
    return send(res, 400, { error: 'amount must be a non-zero integer -1000000..1000000 virtual credits' });
  }
  const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
  if (!agents.isMaster(staff)) {
    if (target.role !== 'user' || !agents.isInDownline(db, staff, target.id)) {
      return send(res, 403, { error: 'you can only adjust players in your own downline (demo)' });
    }
    if (amount > 0 && amount > agents.remainingCredit(db, staff)) {
      return send(res, 400, { error: 'amount exceeds your remaining credit limit (demo)' });
    }
  } else if (target.role === 'agent' && amount > 0) {
    // Master topping up an agent: balance can never exceed the agent's
    // credit limit (same cap as POST /admin/agents/:id/credit).
    if (target.balance + amount > (target.credit_limit || 0)) {
      return send(res, 400, { error: 'top-up would exceed the agent credit limit (demo)' });
    }
  }
  if (amount < 0 && -amount > target.balance) {
    return send(res, 400, { error: 'withdrawal exceeds the user balance — balance cannot go below 0' });
  }
  const before = target.balance;
  const balance = changeBalance(target, amount, amount > 0 ? 'topup' : 'deduct',
    `Admin credit adjustment by ${staff.email}${reason ? `: ${reason}` : ''}`);
  logAdmin(staff, amount > 0 ? 'user.credit.add' : 'user.credit.withdraw',
    `${target.email} ${amount > 0 ? '+' : ''}${amount} (balance ${before} -> ${balance})${reason ? ` — ${reason}` : ''}`);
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
  const staff = requireStaff(req, res); if (!staff) return;
  await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be deleted (demo)' });
  }
  if (!agents.isMaster(staff) && !agents.isInDownline(db, staff, target.id)) {
    return send(res, 403, { error: 'you can only delete accounts in your own downline (demo)' });
  }
  // Delete only with no open bets and no balance (research §5/§13).
  // For an agent, the whole downline must be empty and flat.
  const scopeIds = target.role === 'agent' ? agents.downlineIds(db, target.id) : [target.id];
  const ph = scopeIds.map(() => '?').join(',');
  if (target.balance > 0) {
    return send(res, 400, { error: 'cannot delete an account with a remaining balance — deduct it first (demo)' });
  }
  const openBets = db.prepare(`SELECT COUNT(*) c FROM bets WHERE user_id IN (${ph}) AND status IN ('open', 'pending')`).get(...scopeIds).c;
  if (openBets > 0) {
    return send(res, 400, { error: 'cannot delete a user with open bets (demo)' });
  }
  // Open exchange exposure: resting unmatched offers (escrow still held)
  // or matched pairs not yet settled. Either blocks deletion.
  const openOffers = db.prepare(`SELECT COUNT(*) c FROM exchange_offers
                                  WHERE user_id IN (${ph}) AND (status IN ('open', 'partially_matched') OR escrow_held > 0)`)
    .get(...scopeIds).c;
  const openPairs = db.prepare(`SELECT COUNT(*) c FROM exchange_pairs
                                 WHERE (backer_id IN (${ph}) OR layer_id IN (${ph})) AND status = 'open'`)
    .get(...scopeIds, ...scopeIds).c;
  if (openOffers > 0 || openPairs > 0) {
    return send(res, 400, { error: 'cannot delete a user with open exchange offers or matched pairs (demo)' });
  }
  // An agent with players still under it cannot be deleted — the
  // downline must be removed (or moved) first.
  if (target.role === 'agent') {
    const kids = db.prepare('SELECT COUNT(*) c FROM users WHERE parent_id = ?').get(target.id).c;
    if (kids > 0) {
      return send(res, 400, { error: 'cannot delete an agent that still has players — delete or move them first (demo)' });
    }
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
  logAdmin(staff, 'user.delete', target.email);
  return send(res, 200, { success: true });
});

// POST /admin/users/:id/role — role promotion / demotion (2026-12-01).
// Master admin only. Body {role, parentId?, commissionPct?, creditLimit?}
// where role is one of player | agent | master_admin (stored as user /
// agent / admin). Rules (MASTER_ADMIN_RESEARCH.md §1/§13):
//  - player -> agent: parent defaults to the acting master admin;
//    commissionPct must be <= the parent's commission AND <= the
//    commission_ceiling setting; creditLimit must be <= the parent's
//    remaining credit (master is uncapped, so this binds only when a
//    non-master parent exists).
//  - -> master_admin: creates an ADDITIONAL root admin (parent NULL).
//    The response says so plainly.
//  - agent -> player (demotion): refused with 400 while the agent still
//    has downline players/agents, open bets/offers, or a non-zero
//    balance (mirrors the DELETE guards).
//  - a master admin is never demoted through this endpoint, and nobody
//    can change their own role. Every change writes an audit-log entry
//    with the before/after role.
route('POST', '/admin/users/:id/role', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.is_bot) {
    return send(res, 400, { error: 'cannot change the role of internal bot accounts (demo)' });
  }
  if (target.id === admin.id) {
    return send(res, 400, { error: 'you cannot change your own role (demo)' });
  }
  const want = String(b.role || '').toLowerCase();
  const roleMap = { player: 'user', agent: 'agent', master_admin: 'admin' };
  if (!roleMap[want]) {
    return send(res, 400, { error: 'role must be one of player, agent, master_admin (demo)' });
  }
  const newRole = roleMap[want];
  const oldRole = target.role || 'user';
  if (newRole === oldRole) {
    return send(res, 400, { error: `user is already a ${want} (demo)` });
  }
  if (oldRole === 'admin') {
    return send(res, 400, { error: 'a master admin cannot be demoted (demo)' });
  }
  const ceiling = getSetting('commission_ceiling');

  if (newRole === 'agent') {
    // Parent defaults to the acting master admin; a named parent must
    // be that same master admin (agents sit directly under the master —
    // sub-agents are a later phase, research §13).
    if (b.parentId !== undefined && b.parentId !== null && String(b.parentId) !== admin.id) {
      return send(res, 400, { error: 'an agent\'s parent must be the acting master admin (demo)' });
    }
    const commissionPct = b.commissionPct === undefined ? (target.commission_pct || 0) : b.commissionPct;
    if (typeof commissionPct !== 'number' || commissionPct < 0 || commissionPct > 100) {
      return send(res, 400, { error: 'commissionPct must be a number 0..100' });
    }
    if (commissionPct > ceiling) {
      return send(res, 400, { error: `agent commission cannot exceed the ${ceiling}% ceiling (demo)` });
    }
    if (commissionPct > (admin.commission_pct || 0)) {
      return send(res, 400, { error: 'agent commission cannot exceed the parent commission (demo)' });
    }
    const creditLimit = b.creditLimit === undefined ? (target.credit_limit || 0) : b.creditLimit;
    if (!Number.isInteger(creditLimit) || creditLimit < 0 || creditLimit > 10000000) {
      return send(res, 400, { error: 'creditLimit must be an integer 0..10000000 virtual credits' });
    }
    if (creditLimit > agents.remainingCredit(db, admin)) {
      return send(res, 400, { error: 'credit limit exceeds the parent remaining credit (demo)' });
    }
    db.prepare("UPDATE users SET role = 'agent', parent_id = ?, commission_pct = ?, credit_limit = ? WHERE id = ?")
      .run(admin.id, commissionPct, creditLimit, target.id);
    logAdmin(admin, 'user.role.promote',
      `${target.email} ${oldRole} -> agent (parent ${admin.email}, commission ${commissionPct}%, credit limit ${creditLimit})`);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
    return send(res, 200, { user: publicUser(fresh) });
  }

  if (newRole === 'admin') {
    const commissionPct = b.commissionPct === undefined ? (admin.commission_pct || 0) : b.commissionPct;
    if (typeof commissionPct !== 'number' || commissionPct < 0 || commissionPct > 100) {
      return send(res, 400, { error: 'commissionPct must be a number 0..100' });
    }
    if (commissionPct > ceiling) {
      return send(res, 400, { error: `commission cannot exceed the ${ceiling}% ceiling (demo)` });
    }
    const creditLimit = b.creditLimit === undefined ? (target.credit_limit || 0) : b.creditLimit;
    if (!Number.isInteger(creditLimit) || creditLimit < 0 || creditLimit > 10000000) {
      return send(res, 400, { error: 'creditLimit must be an integer 0..10000000 virtual credits' });
    }
    db.prepare("UPDATE users SET role = 'admin', parent_id = NULL, commission_pct = ?, credit_limit = ? WHERE id = ?")
      .run(commissionPct, creditLimit, target.id);
    logAdmin(admin, 'user.role.promote', `${target.email} ${oldRole} -> master_admin (additional root admin)`);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
    return send(res, 200, {
      user: publicUser(fresh),
      note: 'Additional root admin created — this account now has full master-admin access (demo).',
    });
  }

  // Demotion: agent -> player. Same guards as DELETE (research §5/§13):
  // no downline, no balance, no open bets, no open exchange exposure.
  const kids = db.prepare('SELECT COUNT(*) c FROM users WHERE parent_id = ?').get(target.id).c;
  if (kids > 0) {
    return send(res, 400, { error: 'cannot demote an agent that still has players or agents under it — move or delete them first (demo)' });
  }
  if (target.balance > 0) {
    return send(res, 400, { error: 'cannot demote an agent with a remaining balance — withdraw it first (demo)' });
  }
  const scopeIds = agents.downlineIds(db, target.id);
  const ph = scopeIds.map(() => '?').join(',');
  const openBets = db.prepare(`SELECT COUNT(*) c FROM bets WHERE user_id IN (${ph}) AND status IN ('open', 'pending')`).get(...scopeIds).c;
  if (openBets > 0) {
    return send(res, 400, { error: 'cannot demote an agent with open bets (demo)' });
  }
  const openOffers = db.prepare(`SELECT COUNT(*) c FROM exchange_offers
                                  WHERE user_id IN (${ph}) AND (status IN ('open', 'partially_matched') OR escrow_held > 0)`)
    .get(...scopeIds).c;
  const openPairs = db.prepare(`SELECT COUNT(*) c FROM exchange_pairs
                                 WHERE (backer_id IN (${ph}) OR layer_id IN (${ph})) AND status = 'open'`)
    .get(...scopeIds, ...scopeIds).c;
  if (openOffers > 0 || openPairs > 0) {
    return send(res, 400, { error: 'cannot demote an agent with open exchange offers or matched pairs (demo)' });
  }
  db.prepare("UPDATE users SET role = 'user', commission_pct = 0, credit_limit = 0 WHERE id = ?").run(target.id);
  logAdmin(admin, 'user.role.demote', `${target.email} agent -> player`);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  return send(res, 200, { user: publicUser(fresh) });
});

// ---- NEW ADMIN PANEL endpoints (overview, limits, void, markets,
//      exposure, promotions, reports, settings, audit)
//      All admin-only (requireAdmin) except GET /api/settings (public).
//      User self top-up is REMOVED (2026-12-01, owner's order): money
//      moves ONLY through the admin panel — POST /admin/users/:id/credit
//      (any user), POST /admin/agents/:id/credit (agents), POST
//      /admin/topup (add) and POST /admin/deduct (subtract). The old
//      POST /wallet/topup and POST /wallet/topup-request routes and the
//      /admin/topup-requests approve/reject flow were deleted with it;
//      the topup_requests table is left in place (harmless) for history.

// Public settings — the frontend reads limits/maintenance/announcement
// without logging in. Same shape as GET /admin/settings.
route('GET', '/api/settings', (req, res) => send(res, 200, getSettings()));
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
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scopeBets = ids ? `AND user_id IN (${ids.map(() => '?').join(',')})` : '';
  const scopeUsers = ids ? `AND id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids || [];
  const totalUsers = db.prepare(`SELECT COUNT(*) c FROM users WHERE COALESCE(is_bot, 0) = 0 ${scopeUsers}`).get(...args).c;
  const activeToday = db.prepare(`
    SELECT COUNT(*) c FROM (
      SELECT user_id FROM bets WHERE date(created_at) = date('now') ${scopeBets}
      UNION SELECT user_id FROM transactions WHERE date(created_at) = date('now') ${scopeBets}
    )`).get(...args, ...args).c;
  const turnover = db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE 1 = 1 ${scopeBets}`).get(...args).s
    + db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM exchange_pairs WHERE 1 = 1 ${scopeBets.replace(/user_id/g, 'backer_id')}`).get(...args).s;
  const turnoverToday = db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE date(created_at) = date('now') ${scopeBets}`).get(...args).s
    + db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM exchange_pairs WHERE date(created_at) = date('now') ${scopeBets.replace(/user_id/g, 'backer_id')}`).get(...args).s;
  const openBets = db.prepare(`SELECT COUNT(*) c FROM bets WHERE status = 'open' ${scopeBets}`).get(...args).c;
  const openExposure = db.prepare(`SELECT COALESCE(SUM(potential_return - stake), 0) s FROM bets WHERE status = 'open' ${scopeBets}`).get(...args).s
    + db.prepare(`SELECT COALESCE(SUM(liability), 0) s FROM exchange_pairs WHERE status = 'open' ${scopeBets.replace(/user_id/g, 'backer_id')}`).get(...args).s;
  const ggr = db.prepare(ggrSql(ids ? `WHERE user_id IN (${ids.map(() => '?').join(',')})` : '')).get(...args).ggr;
  const ggrToday = db.prepare(ggrSql(ids ? `WHERE user_id IN (${ids.map(() => '?').join(',')}) AND date(created_at) = date('now')` : "WHERE date(created_at) = date('now')")).get(...args).ggr;
  const eventCounts = { live: 0, upcoming: 0, finished: 0 };
  for (const r of db.prepare("SELECT status, COUNT(*) c FROM events WHERE id LIKE 'cbz-%' GROUP BY status").all()) {
    if (r.status in eventCounts) eventCounts[r.status] = r.c;
  }
  const txns = db.prepare(`SELECT t.*, u.email AS user_email FROM transactions t
                            LEFT JOIN users u ON u.id = t.user_id
                            WHERE 1 = 1 ${scopeBets.replace(/user_id/g, 't.user_id')}
                            ORDER BY t.created_at DESC LIMIT 10`).all(...args);
  const audits = agents.isMaster(staff)
    ? db.prepare('SELECT * FROM admin_audit_log ORDER BY created_at DESC LIMIT 10').all()
    : db.prepare('SELECT * FROM admin_audit_log WHERE admin_id = ? ORDER BY created_at DESC LIMIT 10').all(staff.id);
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
  const staff = requireStaff(req, res); if (!staff) return;
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target || target.is_bot) return send(res, 404, { error: 'user not found' });
  if (!agents.isMaster(staff) && !agents.isInDownline(db, staff, target.id)) {
    return send(res, 403, { error: 'this account is not in your downline (demo)' });
  }
  const parent = target.parent_id ? db.prepare('SELECT email FROM users WHERE id = ?').get(target.parent_id) : null;
  const targetWithParent = { ...target, parent_email: parent ? parent.email : null };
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
    user: adminUserRow(targetWithParent),
    bets: bets.map(adminBetRow),
    transactions: txns.map(txnRow),
    exposure: { openStake: exp.openStake, openBets: exp.openBets, maxPayout: exp.maxPayout, escrowHeld },
  });
});

route('PATCH', '/admin/users/:id/limits', async (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'limits cannot be set on the admin account or internal bot accounts (demo)' });
  }
  if (!agents.isMaster(staff) && !agents.isInDownline(db, staff, target.id)) {
    return send(res, 403, { error: 'you can only set limits for players in your own downline (demo)' });
  }
  const sets = []; const vals = [];
  if ('maxStake' in b) {
    const v = b.maxStake;
    if (v !== null && (!Number.isInteger(v) || (v !== 0 && (v < 1 || v > 1000000)))) {
      return send(res, 400, { error: 'maxStake must be null, 0 (no limit) or an integer 1..1000000' });
    }
    sets.push('max_stake = ?'); vals.push(v === null || v === 0 ? null : v);
  }
  if ('maxWin' in b) {
    const v = b.maxWin;
    if (v !== null && (!Number.isInteger(v) || (v !== 0 && (v < 1 || v > 10000000)))) {
      return send(res, 400, { error: 'maxWin must be null, 0 (no limit) or an integer 1..10000000' });
    }
    sets.push('max_win = ?'); vals.push(v === null || v === 0 ? null : v);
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
  if (!sets.length) return send(res, 400, { error: 'nothing to update — send maxStake, maxWin, vip or tag' });
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, target.id);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  logAdmin(staff, 'user.limits', `${fresh.email} maxStake=${fresh.max_stake ?? 'none'} maxWin=${fresh.max_win ?? 'none'} vip=${Boolean(fresh.vip)} tag=${fresh.tag ?? ''}`);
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
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scopeBets = ids ? `AND user_id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids || [];
  const events = db.prepare("SELECT * FROM events WHERE id LIKE 'cbz-%' ORDER BY start_time").all();
  const perEvent = events.map((ev) => {
    const bets = db.prepare(`SELECT COUNT(*) AS openBets, COALESCE(SUM(stake), 0) AS staked,
                              COALESCE(SUM(potential_return - stake), 0) AS maxPayout
                              FROM bets WHERE event_id = ? AND status = 'open' ${scopeBets}`).get(ev.id, ...args);
    const pairLiability = db.prepare(`SELECT COALESCE(SUM(liability), 0) s FROM exchange_pairs
                                       WHERE event_id = ? AND status = 'open' ${scopeBets.replace(/user_id/g, 'backer_id')}`).get(ev.id, ...args).s;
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
                               WHERE b.status = 'open' AND COALESCE(u.is_bot, 0) = 0 ${scopeBets.replace(/user_id/g, 'b.user_id')}`).all(...args)) {
    add(r.email, r.stake, r.potential_return - r.stake);
  }
  for (const r of db.prepare(`SELECT p.stake, p.liability, p.backer_id, p.layer_id, ub.email AS backer_email, ul.email AS layer_email,
                               ub.is_bot AS backer_bot, ul.is_bot AS layer_bot
                               FROM exchange_pairs p
                               LEFT JOIN users ub ON ub.id = p.backer_id
                               LEFT JOIN users ul ON ul.id = p.layer_id
                               WHERE p.status = 'open' ${scopeBets.replace(/user_id/g, 'p.backer_id')}`).all(...args)) {
    if (!r.backer_bot) add(r.backer_email, r.stake, r.liability);
    // The layer side is only counted when the layer is in the viewer's
    // downline (an agent must never see another branch's exposure).
    if (!r.layer_bot && (!ids || ids.includes(r.layer_id))) add(r.layer_email, r.liability, r.stake);
  }
  const topBackers = [...backers.values()].sort((a, b) => b.openStake - a.openStake).slice(0, 10);
  return send(res, 200, {
    totalExposure: perEvent.reduce((s, e) => s + e.exposure, 0),
    perEvent, topBackers,
  });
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
  const staff = requireStaff(req, res); if (!staff) return;
  const daysParam = Number(queryParams(req).get('days'));
  const days = daysParam === 7 || daysParam === 30 || daysParam === 90 ? daysParam : 30;
  const startDate = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const ids = agents.visibleIds(db, staff);
  const scopeBets = ids ? `AND user_id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids || [];
  const daily = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    daily.push({ date: new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), turnover: 0, ggr: 0, bets: 0 });
  }
  const byDate = new Map(daily.map((d) => [d.date, d]));
  for (const r of db.prepare(`SELECT date(created_at) AS d, COALESCE(SUM(stake), 0) AS s, COUNT(*) AS c
                               FROM bets WHERE date(created_at) >= ? ${scopeBets} GROUP BY d`).all(startDate, ...args)) {
    const row = byDate.get(r.d); if (row) { row.turnover += r.s; row.bets += r.c; }
  }
  for (const r of db.prepare(`SELECT date(created_at) AS d, COALESCE(SUM(stake), 0) AS s
                               FROM exchange_pairs WHERE date(created_at) >= ? ${scopeBets.replace(/user_id/g, 'backer_id')} GROUP BY d`).all(startDate, ...args)) {
    const row = byDate.get(r.d); if (row) row.turnover += r.s;
  }
  for (const r of db.prepare(`SELECT date(created_at) AS d,
                               COALESCE(-SUM(CASE WHEN type = 'bet_stake' THEN amount END), 0)
                               - COALESCE(SUM(CASE WHEN type = 'bet_win' THEN amount END), 0) AS g
                               FROM transactions WHERE type IN ('bet_stake', 'bet_win')
                               AND date(created_at) >= ? ${scopeBets} GROUP BY d`).all(startDate, ...args)) {
    const row = byDate.get(r.d); if (row) row.ggr = r.g;
  }
  const netSql = `SELECT u.email AS email,
    COALESCE(SUM(CASE WHEN t.type = 'bet_win' THEN t.amount WHEN t.type = 'bet_stake' THEN t.amount ELSE 0 END), 0) AS net
    FROM transactions t JOIN users u ON u.id = t.user_id
    WHERE t.type IN ('bet_stake', 'bet_win') AND COALESCE(u.is_bot, 0) = 0
    ${ids ? `AND t.user_id IN (${ids.map(() => '?').join(',')})` : ''}
    AND date(t.created_at) >= ? GROUP BY u.id, u.email`;
  // Net uses signed ledger amounts (bet_stake negative, bet_win
  // positive), so net = SUM(bet_win) + SUM(bet_stake) = wins - stakes.
  const topWinners = db.prepare(`${netSql} HAVING net > 0 ORDER BY net DESC LIMIT 10`).all(...args, startDate)
    .map((r) => ({ email: r.email, net: r.net }));
  const topLosers = db.prepare(`${netSql} HAVING net < 0 ORDER BY net ASC LIMIT 10`).all(...args, startDate)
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
  commission_ceiling: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 90,
  liability_ceiling: (v) => Number.isInteger(v) && v >= 0 && v <= 100000000,
  site_max_win: (v) => Number.isInteger(v) && v >= 0 && v <= 100000000,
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

// ------------------------------------------------------------ master-admin
// hierarchy endpoints (research §13). All staff-guarded; master-only
// routes use requireAdmin, agent-scoped routes use requireStaff +
// agents.isInDownline() checks. Every amount is virtual demo credits.

// Who am I in the tree — the frontend uses this to pick the master panel
// vs the agent panel, and to show the agent's own credit/commission.
route('GET', '/admin/me', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const parent = staff.parent_id ? db.prepare('SELECT email FROM users WHERE id = ?').get(staff.parent_id) : null;
  return send(res, 200, {
    id: staff.id, email: staff.email, username: staff.username, role: staff.role,
    parentId: staff.parent_id || null, parentEmail: parent ? parent.email : null,
    balance: staff.balance, creditLimit: staff.credit_limit || 0,
    commissionPct: staff.commission_pct || 0,
    remainingCredit: agents.isMaster(staff) ? null : agents.remainingCredit(db, staff),
    blocked: Boolean(staff.blocked),
  });
});

// ---- Agents (master admin only for create/credit/limits) --------------
route('GET', '/admin/agents', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0 ORDER BY created_at DESC").all();
  return send(res, 200, rows.map((a) => {
    const s = agents.agentStats(db, a, period);
    const ov = agents.masterOverride(db, a, s.ggr);
    return { ...s, masterOverride: ov.amount, masterRate: ov.masterRate };
  }));
});

// POST /admin/agents — same account creation as POST /admin/users with
// role 'agent' forced (master only).
route('POST', '/admin/agents', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  return createAccountRoute(req, res, admin, { ...b, role: 'agent' });
});

route('GET', '/admin/agents/:id', (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const target = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'agent'").get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'agent not found' });
  if (!agents.isMaster(staff) && staff.id !== target.id) {
    return send(res, 403, { error: 'agents can only view their own record (demo)' });
  }
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const stats = agents.agentStats(db, target, period);
  const ids = agents.downlineIds(db, target.id);
  const ph = ids.map(() => '?').join(',');
  const players = db.prepare(`SELECT u.*, p.email AS parent_email FROM users u
                               LEFT JOIN users p ON p.id = u.parent_id
                               WHERE u.id IN (${ph}) AND COALESCE(u.role, 'user') = 'user'
                               ORDER BY u.created_at DESC`).all(...ids).map(adminUserRow);
  const bets = db.prepare(`SELECT b.*, u.email AS user_email, e.home AS home, e.away AS away, e.league AS league
                            FROM bets b LEFT JOIN users u ON u.id = b.user_id
                            LEFT JOIN events e ON e.id = b.event_id
                            WHERE b.user_id IN (${ph}) ORDER BY b.created_at DESC LIMIT 100`).all(...ids)
    .map((r) => ({
      ...betRow(r), userEmail: r.user_email,
      eventLabel: (r.home && r.away) ? `${r.home} vs ${r.away}` : r.event_id,
      league: r.league || null,
    }));
  const exposurePerEvent = db.prepare(`SELECT b.event_id, e.home, e.away,
      COUNT(*) AS openBets, COALESCE(SUM(b.stake), 0) AS staked,
      COALESCE(SUM(b.potential_return - b.stake), 0) AS exposure
      FROM bets b LEFT JOIN events e ON e.id = b.event_id
      WHERE b.user_id IN (${ph}) AND b.status = 'open' GROUP BY b.event_id`).all(...ids)
    .map((r) => ({
      eventId: r.event_id, label: r.home && r.away ? `${r.home} vs ${r.away}` : r.event_id,
      openBets: r.openBets, staked: r.staked, exposure: r.exposure,
    }));
  const ov = agents.masterOverride(db, target, stats.ggr);
  return send(res, 200, {
    agent: { ...stats, masterOverride: ov.amount, masterRate: ov.masterRate },
    players, bets, exposurePerEvent,
    settlement: computeSettlement(db, target, period),
  });
});

// Credit top-up / top-down for an agent (master only). Top-up moves
// credits from the master to the agent: the agent's balance grows but
// can never exceed its credit limit. Top-down pulls credits back.
route('POST', '/admin/agents/:id/credit', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'agent'").get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'agent not found' });
  const direction = b.direction === 'topdown' ? 'topdown' : 'topup';
  const amount = Math.floor(Number(b.amount));
  if (!amount || amount <= 0 || amount > 1000000) {
    return send(res, 400, { error: 'amount must be an integer 1..1000000 virtual credits' });
  }
  const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
  if (direction === 'topup') {
    if (target.balance + amount > (target.credit_limit || 0)) {
      return send(res, 400, { error: 'top-up would exceed the agent credit limit (demo)' });
    }
    const balance = changeBalance(target, amount, 'agent_credit', `Agent credit top-up by master${reason ? `: ${reason}` : ''}`);
    logAdmin(admin, 'agent.credit.topup', `${target.email} +${amount}${reason ? ` — ${reason}` : ''}`);
    return send(res, 200, { agentId: target.id, email: target.email, balance });
  }
  if (amount > target.balance) {
    return send(res, 400, { error: 'top-down exceeds the agent balance (demo)' });
  }
  const balance = changeBalance(target, -amount, 'agent_credit', `Agent credit top-down by master${reason ? `: ${reason}` : ''}`);
  logAdmin(admin, 'agent.credit.topdown', `${target.email} -${amount}${reason ? ` — ${reason}` : ''}`);
  return send(res, 200, { agentId: target.id, email: target.email, balance });
});

// Agent limits (master only): credit limit and commission %. Caps: a
// commission above the ceiling or above the master's own rate is
// refused; a credit limit below what the agent already extended is
// refused.
route('PATCH', '/admin/agents/:id/limits', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'agent'").get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'agent not found' });
  const sets = []; const vals = [];
  if ('creditLimit' in b) {
    const v = b.creditLimit;
    if (!Number.isInteger(v) || v < 0 || v > 10000000) {
      return send(res, 400, { error: 'creditLimit must be an integer 0..10000000' });
    }
    if (v < agents.creditUsed(db, target.id)) {
      return send(res, 400, { error: 'credit limit cannot go below the credit already extended (demo)' });
    }
    sets.push('credit_limit = ?'); vals.push(v);
  }
  if ('commissionPct' in b) {
    const v = b.commissionPct;
    if (typeof v !== 'number' || v < 0 || v > 100) {
      return send(res, 400, { error: 'commissionPct must be a number 0..100' });
    }
    if (v > getSetting('commission_ceiling')) {
      return send(res, 400, { error: `commission cannot exceed the ${getSetting('commission_ceiling')}% ceiling (demo)` });
    }
    if (v > (admin.commission_pct || 0)) {
      return send(res, 400, { error: 'commission cannot exceed the master admin rate (demo)' });
    }
    sets.push('commission_pct = ?'); vals.push(v);
  }
  if (!sets.length) return send(res, 400, { error: 'nothing to update — send creditLimit or commissionPct' });
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, target.id);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  logAdmin(admin, 'agent.limits', `${fresh.email} creditLimit=${fresh.credit_limit} commissionPct=${fresh.commission_pct}`);
  return send(res, 200, { agent: agents.agentStats(db, fresh) });
});

// ---- Players (scoped list; creation goes through POST /admin/users) ---
route('GET', '/admin/players', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scope = ids ? `AND u.id IN (${ids.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT u.*, p.email AS parent_email FROM users u
                            LEFT JOIN users p ON p.id = u.parent_id
                            WHERE COALESCE(u.role, 'user') = 'user' AND COALESCE(u.is_bot, 0) = 0 ${scope}
                            ORDER BY u.created_at DESC`).all(...(ids || []));
  return send(res, 200, rows.map((u) => {
    const open = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(stake), 0) AS stake,
                              COALESCE(SUM(potential_return - stake), 0) AS exposure
                              FROM bets WHERE user_id = ? AND status = 'open'`).get(u.id);
    return { ...adminUserRow(u), agentEmail: u.parent_email || null, openBets: open.n, openStake: open.stake, openExposure: open.exposure };
  }));
});

// ---- Settlements & commission ------------------------------------------
// A weekly statement for one agent, computed live from settled bets
// (source of truth). commission = round(GGR × rate / 100) once, at the
// period total. balanceCarriedForward = previous stored period's carried
// forward + this period's commission (0 when nothing was stored yet).
function computeSettlement(db, agent, period) {
  const ids = agents.downlineIds(db, agent.id);
  const playerIds = db.prepare(`SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) AND COALESCE(role, 'user') = 'user'`)
    .all(...ids).map((r) => r.id);
  const settled = agents.settledStats(db, playerIds, period);
  const rate = agent.commission_pct || 0;
  const commission = Math.round(settled.ggr * rate / 100);
  const prev = db.prepare(`SELECT balance_carried_forward FROM settlements
                            WHERE agent_id = ? AND period < ? ORDER BY period DESC LIMIT 1`)
    .get(agent.id, period);
  const carriedForward = (prev ? prev.balance_carried_forward : 0) + commission;
  const stored = db.prepare('SELECT * FROM settlements WHERE agent_id = ? AND period = ?').get(agent.id, period);
  const ov = agents.masterOverride(db, agent, settled.ggr);
  return {
    agentId: agent.id, agentEmail: agent.email, period,
    turnover: settled.turnover, ggr: settled.ggr, settledBets: settled.settledBets,
    rate, commission, balanceCarriedForward: carriedForward,
    masterOverride: ov.amount, masterRate: ov.masterRate,
    generated: Boolean(stored), generatedAt: stored ? stored.created_at : null,
  };
}

route('GET', '/admin/settlements', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0 ORDER BY email").all();
  return send(res, 200, rows.map((a) => computeSettlement(db, a, period)));
});

route('GET', '/admin/settlements/:agentId', (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const target = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'agent'").get(String(params.agentId || ''));
  if (!target) return send(res, 404, { error: 'agent not found' });
  if (!agents.isMaster(staff) && staff.id !== target.id) {
    return send(res, 403, { error: 'agents can only view their own settlement (demo)' });
  }
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const entries = db.prepare('SELECT * FROM commission_entries WHERE agent_id = ? AND period = ? ORDER BY created_at')
    .all(target.id, period).map((r) => ({
      id: r.id, period: r.period, sourceBetId: r.source_bet_id || null,
      ggr: r.ggr, rate: r.rate, amount: r.amount, kind: r.kind,
      note: r.note || null, createdAt: r.created_at,
    }));
  return send(res, 200, { ...computeSettlement(db, target, period), entries });
});

// Generate (post) a settlement: stores the statement and one commission
// ledger entry for the period. Idempotent — regenerating replaces the
// stored statement and its commission entry (reversals are kept: they
// are separate 'reversal' rows and are never deleted).
route('POST', '/admin/settlements/:agentId/generate', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'agent'").get(String(params.agentId || ''));
  if (!target) return send(res, 404, { error: 'agent not found' });
  const period = typeof b.period === 'string' && agents.periodRange(b.period) ? b.period : agents.currentPeriod();
  const stmt = computeSettlement(db, target, period);
  db.prepare(`INSERT INTO settlements (id, agent_id, period, turnover, ggr, rate, commission, balance_carried_forward, created_at)
              VALUES (?,?,?,?,?,?,?,?,?)
              ON CONFLICT(agent_id, period) DO UPDATE SET turnover = excluded.turnover, ggr = excluded.ggr,
                rate = excluded.rate, commission = excluded.commission,
                balance_carried_forward = excluded.balance_carried_forward, created_at = excluded.created_at`)
    .run(id('settle'), target.id, period, stmt.turnover, stmt.ggr, stmt.rate, stmt.commission,
      stmt.balanceCarriedForward, nowIso());
  db.prepare("DELETE FROM commission_entries WHERE agent_id = ? AND period = ? AND kind = 'commission'")
    .run(target.id, period);
  db.prepare(`INSERT INTO commission_entries (id, agent_id, period, source_bet_id, ggr, rate, amount, kind, note, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id('comm'), target.id, period, null, stmt.ggr, stmt.rate, stmt.commission, 'commission',
      `Weekly settlement ${period}`, nowIso());
  logAdmin(admin, 'settlement.generate', `${target.email} ${period} turnover=${stmt.turnover} ggr=${stmt.ggr} commission=${stmt.commission}`);
  return send(res, 200, { ...computeSettlement(db, target, period), entries: [] });
});

// CSV export of one agent's settlement (master or the agent itself).
route('GET', '/admin/settlements/:agentId/export', (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const target = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'agent'").get(String(params.agentId || ''));
  if (!target) return send(res, 404, { error: 'agent not found' });
  if (!agents.isMaster(staff) && staff.id !== target.id) {
    return send(res, 403, { error: 'agents can only export their own settlement (demo)' });
  }
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const stmt = computeSettlement(db, target, period);
  const rows = [
    ['Agent', 'Period', 'Turnover', 'GGR', 'Rate %', 'Commission', 'Balance carried forward', 'Master override'],
    [target.email, period, stmt.turnover, stmt.ggr, stmt.rate, stmt.commission, stmt.balanceCarriedForward, stmt.masterOverride],
  ];
  const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="sahara-settlement-${target.email}-${period}.csv"`,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(csv);
});

// ---- Risk (scoped): per-agent exposure, top selections, liability -----
// ceiling warning, unsettled-but-finished queue --------------------------
route('GET', '/admin/risk', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scopeBets = ids ? `AND b.user_id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids || [];
  const totalExposure = db.prepare(`SELECT COALESCE(SUM(b.potential_return - b.stake), 0) s
                                     FROM bets b WHERE b.status = 'open' ${scopeBets}`).get(...args).s;
  const perEvent = db.prepare(`SELECT b.event_id, e.home, e.away, e.status,
      COUNT(*) AS openBets, COALESCE(SUM(b.stake), 0) AS staked,
      COALESCE(SUM(b.potential_return - b.stake), 0) AS exposure
      FROM bets b LEFT JOIN events e ON e.id = b.event_id
      WHERE b.status = 'open' ${scopeBets} GROUP BY b.event_id ORDER BY exposure DESC`).all(...args)
    .map((r) => ({
      eventId: r.event_id, label: r.home && r.away ? `${r.home} vs ${r.away}` : r.event_id,
      status: r.status, openBets: r.openBets, staked: r.staked, exposure: r.exposure,
    }));
  const perAgent = (agents.isMaster(staff)
    ? db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0").all()
    : [staff]).map((a) => {
      const downIds = agents.downlineIds(db, a.id);
      const open = agents.openExposure(db, downIds);
      return { agentId: a.id, agentEmail: a.email, ...open };
    });
  const topSelections = db.prepare(`SELECT b.event_id, e.home, e.away, b.market, b.selection,
      COUNT(*) AS bets, COALESCE(SUM(b.stake), 0) AS stake,
      COALESCE(SUM(b.potential_return), 0) AS potentialPayout,
      COALESCE(SUM(b.potential_return - b.stake), 0) AS netExposure
      FROM bets b LEFT JOIN events e ON e.id = b.event_id
      WHERE b.status = 'open' ${scopeBets}
      GROUP BY b.event_id, b.market, b.selection ORDER BY stake DESC LIMIT 20`).all(...args)
    .map((r) => ({
      eventId: r.event_id, eventLabel: r.home && r.away ? `${r.home} vs ${r.away}` : r.event_id,
      market: r.market, selection: r.selection, bets: r.bets, stake: r.stake,
      potentialPayout: r.potentialPayout, netExposure: r.netExposure,
    }));
  const unsettledFinished = db.prepare(`SELECT e.id, e.home, e.away,
      COUNT(b.id) AS openBets, COALESCE(SUM(b.stake), 0) AS openStake
      FROM events e JOIN bets b ON b.event_id = e.id
      WHERE e.status = 'finished' AND b.status = 'open' ${scopeBets.replace(/b\.user_id/g, 'b.user_id')}
      GROUP BY e.id ORDER BY openStake DESC`).all(...args)
    .map((r) => ({
      eventId: r.id, label: r.home && r.away ? `${r.home} vs ${r.away}` : r.id,
      openBets: r.openBets, openStake: r.openStake,
    }));
  const ceiling = getSetting('liability_ceiling');
  return send(res, 200, {
    totalExposure, liabilityCeiling: ceiling,
    liabilityWarning: ceiling > 0 && totalExposure >= ceiling * 0.8,
    liabilityBreached: ceiling > 0 && totalExposure >= ceiling,
    perEvent, perAgent, topSelections, unsettledFinished,
  });
});

// ---- Dashboard: today's book (scoped) ----------------------------------
route('GET', '/admin/dashboard', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scopeBets = ids ? `AND user_id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids || [];
  const today = new Date().toISOString().slice(0, 10);
  const turnoverToday = db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE date(created_at) = ? ${scopeBets}`).get(today, ...args).s;
  const betsPlaced = db.prepare(`SELECT COUNT(*) c FROM bets WHERE date(created_at) = ? ${scopeBets}`).get(today, ...args).c;
  const potentialPayout = db.prepare(`SELECT COALESCE(SUM(potential_return), 0) s FROM bets WHERE status = 'open' ${scopeBets}`).get(...args).s;
  const openLiability = db.prepare(`SELECT COALESCE(SUM(potential_return - stake), 0) s FROM bets WHERE status = 'open' ${scopeBets}`).get(...args).s;
  const liabilityLive = db.prepare(`SELECT COALESCE(SUM(b.potential_return - b.stake), 0) s
                                     FROM bets b JOIN events e ON e.id = b.event_id
                                     WHERE b.status = 'open' AND e.status = 'live' ${scopeBets.replace(/user_id/g, 'b.user_id')}`).get(...args).s;
  const liabilityPreMatch = db.prepare(`SELECT COALESCE(SUM(b.potential_return - b.stake), 0) s
                                     FROM bets b JOIN events e ON e.id = b.event_id
                                     WHERE b.status = 'open' AND e.status = 'upcoming' ${scopeBets.replace(/user_id/g, 'b.user_id')}`).get(...args).s;
  const ggrToday = db.prepare(ggrSql(ids ? `WHERE user_id IN (${ids.map(() => '?').join(',')}) AND date(created_at) = date('now')` : "WHERE date(created_at) = date('now')")).get(...args).ggr;
  const trend = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const t = db.prepare(`SELECT COALESCE(SUM(stake), 0) s, COUNT(*) c FROM bets WHERE date(created_at) = ? ${scopeBets}`).get(d, ...args);
    const g = db.prepare(ggrSql(ids ? `WHERE user_id IN (${ids.map(() => '?').join(',')}) AND date(created_at) = ?` : 'WHERE date(created_at) = ?')).get(...args, d).ggr;
    trend.push({ date: d, turnover: t.s, bets: t.c, ggr: g });
  }
  const topMarkets = db.prepare(`SELECT b.market, COUNT(*) AS bets, COALESCE(SUM(b.stake), 0) AS turnover
      FROM bets b WHERE date(b.created_at) >= date('now', '-7 days') ${scopeBets}
      GROUP BY b.market ORDER BY turnover DESC LIMIT 5`).all(...args)
    .map((r) => ({ market: r.market, bets: r.bets, turnover: r.turnover }));
  const topPlayers = db.prepare(`SELECT u.email AS email, COUNT(*) AS bets, COALESCE(SUM(b.stake), 0) AS turnover
      FROM bets b JOIN users u ON u.id = b.user_id
      WHERE date(b.created_at) = date('now') ${scopeBets.replace(/user_id/g, 'b.user_id')}
      GROUP BY u.id, u.email ORDER BY turnover DESC LIMIT 5`).all(...args)
    .map((r) => ({ email: r.email, bets: r.bets, turnover: r.turnover }));
  const unsettledFinished = db.prepare(`SELECT COUNT(*) c FROM events e JOIN bets b ON b.event_id = e.id
      WHERE e.status = 'finished' AND b.status = 'open' ${scopeBets.replace(/user_id/g, 'b.user_id')}`).get(...args).c;
  const leaderboard = (agents.isMaster(staff)
    ? db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0").all()
    : [staff]).map((a) => {
      const s = agents.agentStats(db, a);
      return {
        agentId: a.id, agentEmail: a.email, playersCount: s.playersCount,
        turnover: s.turnover, ggr: s.ggr, openExposure: s.openExposure,
        commissionEarned: s.commissionEarned,
      };
    }).sort((x, y) => y.turnover - x.turnover);
  return send(res, 200, {
    turnoverToday, betsPlaced, potentialPayout, openLiability,
    liabilityLive, liabilityPreMatch, ggrToday,
    trend, topMarkets, topPlayers, unsettledFinished, leaderboard,
  });
});

// ---- Per-agent P&L report (master) --------------------------------------
route('GET', '/admin/reports/agents', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0 ORDER BY email").all();
  return send(res, 200, rows.map((a) => {
    const s = agents.agentStats(db, a, period);
    const ov = agents.masterOverride(db, a, s.ggr);
    return {
      agentId: a.id, agentEmail: a.email, period,
      playersCount: s.playersCount, turnover: s.turnover,
      settledTurnover: s.settledTurnover, ggr: s.ggr,
      commissionPct: s.commissionPct, commissionEarned: s.commissionEarned,
      masterOverride: ov.amount, openExposure: s.openExposure,
      balance: s.balance, creditLimit: s.creditLimit, creditUsed: s.creditUsed,
    };
  }));
});

// ---- Manual settle / correct a single bet (master) ----------------------
// Manual settle: an open bet is settled as won/lost/void when the feed
// cannot settle it. Correct: a SETTLED bet's result is changed — the
// balance is adjusted by the difference and a REVERSING commission
// entry is posted for every agent whose settlement for that period was
// already generated. History is never edited: the bet keeps its id and
// the correction is audit-logged with before/after.
const betPayout = (bet) => (bet.status === 'won' ? Math.round(bet.potential_return)
  : (bet.status === 'void' || bet.status === 'refunded') ? bet.stake : 0);
const betGgrContribution = (bet) => bet.stake - betPayout(bet);

route('POST', '/admin/bets/:id/settle', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const result = String(b.result || '').toLowerCase();
  if (!['won', 'lost', 'void'].includes(result)) {
    return send(res, 400, { error: 'result must be won, lost or void (demo)' });
  }
  const bet = db.prepare('SELECT * FROM bets WHERE id = ?').get(String(params.id || ''));
  if (!bet) return send(res, 404, { error: 'bet not found' });
  if (bet.status !== 'open') {
    return send(res, 400, { error: `only open bets can be settled manually (this bet is ${bet.status})` });
  }
  const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
  const status = result === 'void' ? 'void' : result;
  db.prepare("UPDATE bets SET status = ?, settled_at = ? WHERE id = ?").run(status, nowIso(), bet.id);
  let paid = 0;
  if (owner) {
    if (result === 'won') { paid = Math.round(bet.potential_return); changeBalance(owner, paid, 'bet_win', `Bet ${bet.id} manually settled as won by admin`); }
    if (result === 'void') { paid = bet.stake; changeBalance(owner, paid, 'refund', `Bet ${bet.id} manually settled as void by admin`); }
  }
  logAdmin(admin, 'bet.settle', `${bet.id} ${bet.status} -> ${status} paid=${paid}`);
  const fresh = db.prepare('SELECT * FROM bets WHERE id = ?').get(bet.id);
  return send(res, 200, { bet: betRow(fresh), paid });
});

route('POST', '/admin/bets/:id/correct', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const result = String(b.result || '').toLowerCase();
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 200) : '';
  if (!['won', 'lost', 'void'].includes(result)) {
    return send(res, 400, { error: 'result must be won, lost or void (demo)' });
  }
  if (!reason) return send(res, 400, { error: 'reason is required for a correction (demo)' });
  const bet = db.prepare('SELECT * FROM bets WHERE id = ?').get(String(params.id || ''));
  if (!bet) return send(res, 404, { error: 'bet not found' });
  if (!['won', 'lost', 'void', 'refunded'].includes(bet.status)) {
    return send(res, 400, { error: `only settled bets can be corrected (this bet is ${bet.status})` });
  }
  const newStatus = result === 'void' ? 'void' : result;
  if (newStatus === bet.status || (newStatus === 'void' && bet.status === 'refunded')) {
    return send(res, 400, { error: 'correction must change the result (demo)' });
  }
  const oldPayout = betPayout(bet);
  const newBet = { ...bet, status: newStatus };
  const newPayout = betPayout(newBet);
  const delta = newPayout - oldPayout;
  const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
  if (owner && delta !== 0) {
    changeBalance(owner, delta, 'correction', `Bet ${bet.id} corrected ${bet.status} -> ${newStatus} by admin: ${reason}`);
  }
  db.prepare('UPDATE bets SET status = ?, settled_at = ? WHERE id = ?').run(newStatus, nowIso(), bet.id);
  // Reversing commission entries: only for agents whose settlement for
  // the original settlement week was already generated — otherwise the
  // live computation already reflects the correction.
  const period = bet.settled_at ? agents.isoWeek(new Date(bet.settled_at)) : agents.currentPeriod();
  const deltaGgr = betGgrContribution(newBet) - betGgrContribution(bet);
  if (deltaGgr !== 0 && owner) {
    let cur = owner;
    const seen = new Set();
    while (cur && cur.parent_id && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = db.prepare('SELECT * FROM users WHERE id = ?').get(cur.parent_id);
      if (!parent) break;
      if (parent.role === 'agent' || parent.role === 'admin') {
        const hasSettlement = db.prepare('SELECT 1 FROM settlements WHERE agent_id = ? AND period = ?')
          .get(parent.id, period);
        if (hasSettlement) {
          const rate = parent.role === 'admin'
            ? Math.max(0, (parent.commission_pct || 0) - (cur.commission_pct || 0))
            : (parent.commission_pct || 0);
          const amount = -Math.round(deltaGgr * rate / 100);
          if (amount !== 0) {
            db.prepare(`INSERT INTO commission_entries (id, agent_id, period, source_bet_id, ggr, rate, amount, kind, note, created_at)
                        VALUES (?,?,?,?,?,?,?,?,?,?)`)
              .run(id('comm'), parent.id, period, bet.id, deltaGgr, rate, amount, 'reversal',
                `Correction of bet ${bet.id}: ${reason}`, nowIso());
          }
        }
      }
      cur = parent;
      if (parent.role === 'admin') break;
    }
  }
  logAdmin(admin, 'bet.correct', `${bet.id} ${bet.status} -> ${newStatus} delta=${delta} — ${reason}`);
  const fresh = db.prepare('SELECT * FROM bets WHERE id = ?').get(bet.id);
  return send(res, 200, { bet: betRow(fresh), delta });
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
  if (stakeInt > user.balance) return send(res, 400, { error: 'Insufficient virtual balance — ask the admin for credits (demo)' });
  const potentialReturn = Math.round(stakeInt * sel.odds * 100) / 100;
  if (user.max_win != null && potentialReturn > user.max_win) {
    return send(res, 400, { error: `potential win exceeds your per-account max win of ${user.max_win} virtual credits` });
  }
  const bet = {
    id: id('bet'), user_id: user.id, event_id: ev.id, market: mkt.name, selection: sel.name,
    odds: sel.odds, stake: stakeInt, potential_return: potentialReturn,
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

// ---- fail-closed scraped-rate validation for exchange offers --------
// Owner's rule (2026-11-30): a user offer may be placed ONLY at a price
// that MATCHES the live scraped rate from the reference site
// (wbhbhks5x3.xyz), and ONLY while a FRESH scraped snapshot exists for
// that match. Scraper down, snapshot stale, selection suspended, or
// price moved -> the offer is rejected (409). The exchange NEVER falls
// back to model odds for bet acceptance.
//
// This lives at the HTTP ROUTE layer on purpose: the two internal
// liquidity bots call exchange.createOffer directly (refreshBotLiquidity)
// and must keep posting when no scraped data exists (the owner's PC
// scraper is not running yet — blocking bots would empty the book).
// createOffer itself is unchanged and performs no scraped-rate check.
//
// Freshness: ageSec <= 60 (seconds since received_at) — the same value
// as the frontend display rule SCRAPED_FRESH_MAX_AGE_SEC in
// src/scraped.ts. The scraper pushes on change (<= every 2s), so a
// healthy snapshot is a few seconds old; anything older means the feed
// is dead and betting on that match must pause.
//
// Price tolerance: |requested - scraped| <= max(0.02, 1% of scraped).
// The scraper refreshes every ~1s, so one odds tick can move between
// the user tapping a price and the POST landing. 0.02 covers the minimum
// tick on low prices (e.g. 1.35 -> 1.36 is 0.01) and 1% covers one tick
// on higher prices (e.g. 3.75 -> 3.79). Anything larger is a real move
// and the user must re-tap the new price.
const SCRAPED_FRESH_MAX_AGE_SEC = 60;
const scrapedPriceTolerance = (scraped) => Math.max(0.02, 0.01 * scraped);

// Port of the frontend's matching logic (src/scraped.ts:
// normaliseTeamName / matchKeyFor / findSnapshotForEvent) — same
// normalisation, same two match rules (matchKey slug, or team names in
// either order), so backend and frontend agree on which snapshot
// belongs to an event.
const normaliseTeamName = (name) => String(name || '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
const slugTeam = (name) => normaliseTeamName(name).replace(/ /g, '-');
const matchKeyFor = (home, away) => `${slugTeam(home)}-vs-${slugTeam(away)}`;

function findScrapedRowForEvent(home, away) {
  const rows = db.prepare('SELECT * FROM scraped_rates').all();
  const h = normaliseTeamName(home);
  const a = normaliseTeamName(away);
  const key = matchKeyFor(home, away);
  for (const row of rows) {
    if (row.match_key === key) return row;
    const sh = normaliseTeamName(row.home);
    const sa = normaliseTeamName(row.away);
    if (!sh || !sa) continue;
    if ((sh === h && sa === a) || (sh === a && sa === h)) return row;
  }
  return null;
}

const rateUnavailable = () => new exchange.HttpError(409,
  'Live rates unavailable — betting paused for this match', 'RATE_UNAVAILABLE');
const rateMismatch = () => new exchange.HttpError(409,
  'Live rate changed — please try again', 'RATE_MISMATCH');

// Throws HttpError 409 (RATE_UNAVAILABLE / RATE_MISMATCH) unless the
// requested price matches the fresh scraped Match Odds price for this
// selection: back offers compare against the scraped BACK price, lay
// offers against the scraped LAY price. A missing/stale snapshot, a
// missing or suspended selection, or a null price all reject as
// unavailable — never as a match.
function validateOfferAgainstScraped(ev, selection, side, odds) {
  const row = findScrapedRowForEvent(ev.home, ev.away);
  if (!row) throw rateUnavailable();
  const ageSec = (Date.now() - new Date(row.received_at).getTime()) / 1000;
  if (!Number.isFinite(ageSec) || ageSec < 0 || ageSec > SCRAPED_FRESH_MAX_AGE_SEC) {
    throw rateUnavailable();
  }
  let data;
  try { data = JSON.parse(row.snapshot); } catch { throw rateUnavailable(); }
  const sels = data && data.matchOdds && Array.isArray(data.matchOdds.selections)
    ? data.matchOdds.selections : null;
  if (!sels) throw rateUnavailable();
  const sel = sels.find((s) => s && typeof s.team === 'string'
    && normaliseTeamName(s.team) === normaliseTeamName(selection));
  if (!sel || sel.suspended) throw rateUnavailable();
  const ref = side === 'back' ? (sel.back && sel.back.price) : (sel.lay && sel.lay.price);
  if (typeof ref !== 'number' || !Number.isFinite(ref)) throw rateUnavailable();
  if (Math.abs(odds - ref) > scrapedPriceTolerance(ref)) throw rateMismatch();
}

// ---- betting exchange (back/lay, Match Winner market only — ----------
// server/exchange.js). Users offer prices to each other; escrow is
// locked at placement (back: stake, lay: liability) and matched pairs
// settle from the same event result as the bookmaker bets above. Two
// disclosed internal bots keep the book liquid (is_bot accounts).
route('POST', '/exchange/offer', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  try {
    // Input checks first (same 400s/404 as before — exchange.js).
    const v = exchange.validateOfferInput(db, user, b);
    // Then the fail-closed scraped-rate check (409s) — route layer only.
    validateOfferAgainstScraped(v.ev, v.selection, v.side, v.odds);
    const { offer, pairs } = exchange.createOffer(db, changeBalance, user, b);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    return send(res, 201, {
      offer, matchedPairs: pairs.length, pairs,
      balance: fresh.balance, currency: 'DEMO', virtual: true,
    });
  } catch (err) {
    if (err instanceof exchange.HttpError) {
      return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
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
    if (err instanceof exchange.HttpError) {
      return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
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

// ---- multi-sport live feed (GET /sports/live-all) ----------------------
// The scraper does not send a sport field yet (a later scraper update
// will); until then the sport is inferred from the stored snapshot only —
// nothing is invented, only what the scraper stored is served.
// Heuristic, in order (documented so the frontend can rely on it):
//  1. data.sport, when present and one of cricket|football|tennis|other,
//     is trusted as-is.
//  2. Tennis: player names are stored "Surname, Firstname" ("Rencheli, A").
//     A comma in BOTH names is a strong signal; one comma plus a
//     tennis-like league/title (ATP/WTA/Challenger/ITF/Open/tennis) is
//     enough.
//  3. Football: league/title matches a known football competition
//     (Serie A/B, Premier League, La Liga, Bundesliga, Ligue 1, Champions
//     League, Europa League, FA Cup) or either side is a known football
//     club (short list below — e.g. AC Milan makes Cagliari vs AC Milan
//     football).
//  4. Cricket: league/title mentions a cricket format/competition
//     (Test/ODI/T20/IPL/BBL/PSL/Hundred/Shield/Championship/Trophy/Cup)
//     or either side is a known cricket team (national sides + common
//     domestic/franchise sides).
//  5. Anything ambiguous defaults to 'other' rather than guessing wrong
//     (e.g. a "Cup" league with no recognisable team is not forced into
//     cricket). The two known live cases are covered explicitly by the
//     lists above: New Zealand vs India -> cricket, Cagliari vs AC Milan
//     -> football.
const SPORTS = ['cricket', 'football', 'tennis', 'other'];
const FOOTBALL_CLUBS = [
  'ac milan', 'inter', 'juventus', 'napoli', 'roma', 'lazio', 'atalanta',
  'cagliari', 'real madrid', 'barcelona', 'atletico madrid', 'sevilla',
  'valencia', 'manchester united', 'manchester city', 'liverpool',
  'arsenal', 'chelsea', 'tottenham', 'bayern munich',
  'borussia dortmund', 'paris saint-germain', 'psg', 'ajax', 'porto',
  'benfica', 'celtic', 'rangers',
];
const CRICKET_TEAMS = [
  'new zealand', 'india', 'australia', 'england', 'pakistan',
  'south africa', 'bangladesh', 'sri lanka', 'west indies', 'zimbabwe',
  'ireland', 'afghanistan', 'netherlands', 'scotland', 'nepal', 'usa',
  'mumbai indians', 'chennai super kings', 'royal challengers bengaluru',
  'kolkata knight riders', 'delhi capitals', 'punjab kings',
  'rajasthan royals', 'sunrisers hyderabad', 'lucknow super giants',
  'gujarat titans', 'abu dhabi knight riders', 'mi emirates',
  'desert vipers', 'sharjah warriors', 'dubai capitals',
  'gulf giants', 'lahore qalandars', 'karachi kings',
  'islamabad united', 'peshawar zalmi', 'quetta gladiators',
  'multan sultans',
];
const hasCommaName = (name) => typeof name === 'string' && name.includes(',');
const nameMatches = (name, list) => {
  const n = String(name || '').trim().toLowerCase();
  return list.some((t) => n === t || n.includes(t) || t.includes(n) && n.length > 3);
};
const inferSport = (snapshot) => {
  const d = snapshot || {};
  if (SPORTS.includes(d.sport)) return d.sport;
  const home = String(d.home || '');
  const away = String(d.away || '');
  const league = String(d.league || '');
  const title = String(d.title || '');
  const leagueTitle = `${league} ${title}`;
  // Tennis: "Surname, Firstname" player names.
  const commas = (hasCommaName(home) ? 1 : 0) + (hasCommaName(away) ? 1 : 0);
  if (commas >= 2) return 'tennis';
  if (commas === 1 && /atp|wta|challenger|\bitf\b|tennis|grand slam|\bopen\b/i.test(leagueTitle)) return 'tennis';
  // Football: known competition or known club.
  if (/serie\s*[ab]?|premier league|la liga|bundesliga|ligue\s*1|champions league|europa|fa cup|copa del rey|eredivisie|primeira liga/i.test(leagueTitle)) return 'football';
  if (nameMatches(home, FOOTBALL_CLUBS) || nameMatches(away, FOOTBALL_CLUBS)) return 'football';
  // Cricket: known format/competition or known team.
  if (/trophy|\bcup\b|\btest\b|\bodi\b|t20|ipl|\bbbl\b|\bpsl\b|hundred|shield|championship|super smash|big bash/i.test(leagueTitle)) return 'cricket';
  if (nameMatches(home, CRICKET_TEAMS) || nameMatches(away, CRICKET_TEAMS)) return 'cricket';
  return 'other';
};

const liveAllRow = (r) => {
  const base = scrapedRow(r);
  const data = base.data;
  return {
    matchKey: base.matchKey,
    home: base.home,
    away: base.away,
    title: typeof data.title === 'string' && data.title ? data.title : null,
    sport: inferSport(data),
    league: typeof data.league === 'string' && data.league ? data.league : null,
    venue: typeof data.venue === 'string' && data.venue ? data.venue : null,
    receivedAt: base.receivedAt,
    ageSec: base.ageSec,
    matchOdds: data.matchOdds && typeof data.matchOdds === 'object' ? data.matchOdds : null,
    data,
  };
};
const SPORT_ORDER = { cricket: 0, football: 1, tennis: 2, other: 3 };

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
  // Live push: the moment a snapshot lands, stream it to every connected
  // WebSocket client (the React market page updates in ~1s instead of
  // waiting for its 30s poll). Only the real scraped snapshot is sent.
  if (livePush) {
    livePush.broadcast(scrapedRow({
      match_key: matchKey, home: b.home.trim(), away: b.away.trim(),
      snapshot, received_at: now, updated_at: now,
    }));
  }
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

// Public multi-sport live feed: latest scraped snapshot per match, with
// an inferred sport per match (see inferSport above). Same 2h lazy prune
// as GET /api/scraped-rates. Sorted cricket first, then football, tennis,
// other; freshest first within a sport. No auth (public read, same as
// GET /api/scraped-rates). Only serves what the scraper stored — no
// invented odds, scores or matches.
route('GET', '/sports/live-all', (req, res) => {
  pruneScraped();
  const rows = db.prepare('SELECT * FROM scraped_rates ORDER BY updated_at DESC').all();
  const feed = rows.map(liveAllRow);
  feed.sort((a, b) => (SPORT_ORDER[a.sport] - SPORT_ORDER[b.sport]) || (a.ageSec - b.ageSec));
  return send(res, 200, feed);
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

// WebSocket live push (see server/livePush.js): every scraped snapshot is
// broadcast the moment it lands, and a new client gets the latest
// snapshots on connect. Same HTTP port — no extra listener, no extra
// deploy. The 30s poll in the frontend stays as the fallback.
const livePush = attachLivePush(server, () => {
  pruneScraped();
  return db.prepare('SELECT * FROM scraped_rates ORDER BY updated_at DESC').all().map(scrapedRow);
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

module.exports = { server, realdata, inferSport, livePush };
