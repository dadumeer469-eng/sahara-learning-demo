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
  return send(res, 200, { success: true });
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
  // Match the named market among OPEN markets (settled fancy markets stay
  // visible in the response but take no bets). No silent fallback to a
  // different market when a name was given — that would mis-book the bet.
  const mkt = markets.find((m) => m.name === market && m.status !== 'settled')
    || (b.market ? null : markets[0]);
  if (!mkt) return send(res, 400, { error: 'market not available for this event' });
  const sel = mkt.selections.find((s) => s.name === selection);
  if (!sel) return send(res, 400, { error: 'selection not available for this event' });
  if (!stakeInt || stakeInt <= 0) return send(res, 400, { error: 'stake must be a positive number of play credits' });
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
