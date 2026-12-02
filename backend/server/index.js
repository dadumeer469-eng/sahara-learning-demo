'use strict';
// ===========================================================================
// SAHARA BACKEND — server for the sahara-frontend UI.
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
const { hashPassword, verifyPassword, signToken, verifyToken, JWT_SECRET_IS_DEFAULT } = require('./auth');
const { PROMOTIONS, CATEGORIES, RANKING } = require('./seed');
const { settleEvent, settleEventVoid, settleLineBets } = require('./settle');
const agents = require('./agents');
const { createRealDataPoller, isTodayPkt } = require('./realdata');
const { createLiveStore } = require('./liveStore');
const adminReports = require('./adminReports');
const adminExchange = require('./adminExchange');
const exchange = require('./exchange');
const cashout = require('./cashout');
const verifyService = require('./verifyService');
const valuation = require('./valuation');
const sourceHealth = require('./sourceHealth');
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
  if (!user) { send(res, 401, { error: 'Unauthorized — login required' }); return null; }
  // A blocked user's existing token stops working immediately.
  if (user.blocked) { send(res, 403, { error: 'This account has been blocked by the admin' }); return null; }
  // Kill-switch: a blocked AGENT freezes its whole downline instantly —
  // every player under it is refused, even though the player row itself
  // is not blocked (research §3/§6).
  const frozen = agents.blockedAncestor(db, user);
  if (frozen && frozen.id !== user.id) {
    send(res, 403, { error: 'Your agent account has been frozen by the admin — betting is paused' });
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
    send(res, 403, { error: 'Admin access required' }); return null;
  }
  return user;
}

// Admin guard: the role is read from the users table (server-side), never
// from the token payload or anything the client sends. Non-admins get 403.
function requireAdmin(req, res) {
  const user = requireUser(req, res); if (!user) return null;
  if (user.role !== 'admin') { send(res, 403, { error: 'Admin access required' }); return null; }
  return user;
}

function recordTxn(userId, type, amount, balanceAfter, note, txnId) {
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(txnId || id('txn'), userId, type, amount, balanceAfter, note, nowIso());
}

// Production changeBalance — EVERY balance move in the server goes
// through here (offers, matching, settlement, top-ups, deductions,
// promos, admin adjustments, agent credit). It is wrapped by the
// double-entry ledger (server/ledger.js): no balance moves without a
// balanced ledger entry, a negative balance is impossible, and
// admin-issued demo credit carries the issuing admin (opts.actorId /
// actorEmail). Callers may pass opts { refType, refId, market,
// eventId, actorId, actorEmail, debitAccount, creditAccount }.
const ledger = require('./ledger');
function rawChangeBalance(user, amount, type, note, txnId) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  recordTxn(user.id, type, amount, balanceAfter, note, txnId);
  return balanceAfter;
}
const changeBalance = ledger.wrapChangeBalance(db, rawChangeBalance);

// Agent <-> own-downline-player transfer (owner rule, 2 Dec 2026
// 08:32 PKT): an agent moves demo credits with a player in its own
// downline ONLY, funded from the agent's OWN balance — the agent
// NEVER creates money. amount > 0: agent -> player (add);
// amount < 0: player -> agent (withdraw). Both legs use type
// 'agent_transfer' (NOT 'topup'/'deduct', so the issuance audit never
// counts a transfer as new money) with a shared transfer id in the
// notes and refType 'agent_transfer', so the two ledger entries audit
// as one move. Order is fail-closed: the debit leg runs first, so a
// crash between the legs can only destroy money, never create it; if
// the credit leg throws, the debit is reversed best-effort and the
// error propagates. Returns the PLAYER's new balance. Callers must
// have already enforced scope (own downline player) and funding
// (agent balance covers an add; player balance covers a withdraw).
function agentTransfer(staff, target, amount, transferId) {
  const opts = { actorId: staff.id, actorEmail: staff.email, refType: 'agent_transfer' };
  if (amount > 0) {
    // Add: debit the agent first, then credit the player.
    changeBalance(staff, -amount, 'agent_transfer',
      `Agent transfer ${transferId}: ${amount} to player ${target.email} (funded from agent balance)`, opts);
    try {
      return changeBalance(target, amount, 'agent_transfer',
        `Agent transfer ${transferId}: ${amount} from agent ${staff.email}`, opts);
    } catch (err) {
      try {
        changeBalance(staff, amount, 'agent_transfer',
          `Agent transfer ${transferId}: reversal after failed player credit`, opts);
      } catch { /* keep original error */ }
      throw err;
    }
  }
  // Withdraw: debit the player first, then credit the agent.
  const playerBalance = changeBalance(target, amount, 'agent_transfer',
    `Agent transfer ${transferId}: ${-amount} to agent ${staff.email} (withdrawal by agent)`, opts);
  try {
    changeBalance(staff, -amount, 'agent_transfer',
      `Agent transfer ${transferId}: ${-amount} from player ${target.email}`, opts);
  } catch (err) {
    try {
      changeBalance(target, -amount, 'agent_transfer',
        `Agent transfer ${transferId}: reversal after failed agent credit`, opts);
    } catch { /* keep original error */ }
    throw err;
  }
  return playerBalance;
}

// ---- admin settings + audit log (see server/db.js) ----------------------
// commission_pct is a stored setting only — the exchange stays
// commission-free as documented; the frontend displays it.
// SPEED FIX (1 Dec 2026): settings reads go through the shared cache
// (server/settings.js) — one bulk SELECT per 30s instead of 10
// sequential Turso round-trips per getSettings() call. See that file
// for why verifyPaused() deliberately stays uncached.
const { getSetting: cachedGetSetting, getSettings: cachedGetSettings, invalidateSettingsCache } = require('./settings');
function getSetting(key) { return cachedGetSetting(db, key); }
function getSettings() { return cachedGetSettings(db); }
// Audit log: best-effort, never throws — a logging failure must never
// break the admin action it records.
function logAdmin(admin, action, detail) {
  try {
    db.prepare('INSERT INTO admin_audit_log (id, admin_id, admin_email, action, detail, created_at) VALUES (?,?,?,?,?,?)')
      .run(id('audit'), admin ? admin.id : null, admin ? admin.email : null, action,
        typeof detail === 'string' ? detail : JSON.stringify(detail ?? ''), nowIso());
  } catch { /* audit logging must never break the action */ }
}

// ---- bet-lock (BE-B, 2 Dec 2026): lock transitions -------------------
// A transition is { matchKey, eventId, market, locked, reason,
// source, at }. Every real transition is (a) written to the
// market_lock_history audit table (best-effort, never throws into the
// bet/ingest path) and (b) broadcast to WebSocket clients as
// { type: 'market-lock', ... } — broadcastMarketLock is implemented by
// BE-A in server/livePush.js; the call is guarded so ingest/admin
// paths never crash when it is absent (this tree predates it).
function recordLockHistory(t) {
  try {
    db.prepare('INSERT INTO market_lock_history (id, match_key, event_id, market, action, reason, source, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id('lock'), t.matchKey, t.eventId || null, t.market,
        t.locked ? 'lock' : 'unlock', t.reason || null, t.source || null,
        t.at || nowIso());
  } catch { /* history must never break the bet path */ }
}
function emitLockTransition(t) {
  recordLockHistory(t);
  try {
    if (livePush && typeof livePush.broadcastMarketLock === 'function') {
      livePush.broadcastMarketLock({
        type: 'market-lock', matchKey: t.matchKey, eventId: t.eventId || null,
        market: t.market, locked: t.locked, reason: t.reason || null, at: t.at || nowIso(),
      });
    }
  } catch { /* WS broadcast must never break ingest/admin paths */ }
}
// Run the staleness sweep and emit every transition it produces.
// Returns the transitions (usually []).
function sweepAndEmitLocks() {
  let transitions = [];
  try { transitions = liveStore.sweepStaleLocks() || []; } catch { transitions = []; }
  for (const t of transitions) emitLockTransition(t);
  return transitions;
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
      // Crex score-card fields (B-9) — computed server-side from live
      // Crex innings data; null when not derivable, never guessed.
      row.crr = st.crr ?? null;
      row.target = st.target ?? null;
      row.needsRuns = st.needsRuns ?? null;
      row.dayNumber = st.dayNumber ?? null;
      row.inningsLabel = st.inningsLabel ?? null;
      row.overNumber = st.overNumber ?? null;
      // All innings (slice 3) + SV3 live detail (batsmen, bowler,
      // ball-by-ball, session, overs-left-today) — null when absent.
      // No flagUrl is served (no Crex endpoint returns one) — the
      // frontend builds the flag image from the live team f_keys below
      // using Crex's own CDN pattern (see realdata.js header verdict).
      row.innings = Array.isArray(st.innings) ? st.innings : null;
      row.liveDetail = st.liveDetail && typeof st.liveDetail === 'object'
        ? st.liveDetail : null;
      // Flag keys — live Crex team f_keys; null when the feed gave no
      // key, in which case the frontend shows no flag (team code only).
      row.homeFlagKey = st.homeFlagKey ?? null;
      row.awayFlagKey = st.awayFlagKey ?? null;
    }
    // NOTE: the old "simulated" branch was removed (2026-12-01,
    // rebuild B-9). Simulated matches were removed on the owner's order
    // 2026-11-30; a live_state without real:true now renders no score
    // rather than a simulated one.
  }
  return row;
};

// ---- LIVE STORE (in-memory live data — owner 1 Dec 2026) -------------
// Live match data (Crex fixtures/scores + scraped reference-site rates)
// lives ONLY here, in memory. NO live endpoint reads Turso, and the
// Crex poller writes here, never to the events/scraped_rates tables.
// WHY: the Turso libSQL worker facade blocks the Node main thread
// synchronously (Atomics.wait, up to 30s per call — see dbFacade.js),
// so every live endpoint that did DB calls hung for ~30s after the
// 05:21 Turso redeploy (1 Dec 2026 outage). Moving the live path to
// memory removes the DB from the request path entirely: a slow or dead
// Turso can no longer stop the site from answering. Turso keeps ONLY
// durable data (users, bets/offers/pairs, transactions, commission,
// settlements, settings, audit log) — written only on bet/account
// actions, never by background polling (SAVE-ONLY-ON-BET).
const liveStore = createLiveStore();

// Real cricket data poller (Crex live-score feed — see realdata.js).
// Polls every 10 s (was 30 s — owner-measured 1-2 ball lag at 30 s),
// upserts real fixtures/live scores/results into the IN-MEMORY events
// mirror (ids "cbz-*"), prices them with our own odds model and
// settles finished matches through the same shared settlement logic.
// Started only when this file is run as the server; SAHARA_REAL=0 disables.
//
// NOTE (2026-11-30, Meer's direct order): the simulated live-cricket
// engine and the hand-seeded fake fixtures were REMOVED. Only real
// matches are served — "jo match real me chal rahi hai wahi chale,
// fake koi bhi nhi."
const realdata = createRealDataPoller({
  db, liveStore, changeBalance, settleEvent, settleEventVoid, settleLineBets,
  // After every successful feed ingest, the exchange's two disclosed
  // liquidity bots re-post their standing offers around the fresh
  // SCRAPED rates (server/exchange.js). Liquidity bots only — play credits.
  // CHUNKED (speed fix 2, 1 Dec 2026): the old synchronous refresh did
  // ~210 sequential Turso round-trips in one burst and froze the event
  // loop for 8-22 s (admin panel stuck on "loading"). The chunked
  // variant plans the same work but executes one offer per setImmediate
  // tick, so HTTP/WS keep flowing; end state is identical.
  // DISABLED BY DEFAULT (1 Dec 2026 ~10:40, live outage): even chunked,
  // one offer costs ~17 sequential Turso round-trips, and when Turso
  // latency spikes to 1-2 s per round-trip a single chunk blocks the
  // loop for 17-34 s — measured live: the backend went from fast
  // (0.4-0.9 s) to flapping dead (every request timing out at 10-30 s)
  // from ~05:35 UTC, with only brief 1.6 s windows between bursts.
  // Resting bot offers keep their last prices (the book thins, it does
  // not empty) and bet integrity is unaffected: user offers are still
  // verified against the CURRENT scraped snapshot and runMatching
  // re-validates the resting price, so a stale bot price can never
  // fill. Re-enable by setting SAHARA_BOT_REFRESH=1 (Railway env) —
  // the durable fix is an async/batched refresh that never uses the
  // blocking sync facade on a timer (see exchange.js).
  onPoll: () => {
    if (process.env.SAHARA_BOT_REFRESH !== '1') return;
    exchange.refreshBotLiquidityChunked(db, liveStore, changeBalance);
  },
  // BALL-BY-BALL LAG FIX (1 Dec 2026): the moment a poll sees a live
  // score/balls change, push it over the WebSocket so the market page
  // re-renders in ~1 s instead of waiting for its 30 s poll. `livePush`
  // is created below (line ~2545) but this hook only ever fires after
  // realdata.start(), so the reference is live by then.
  onLiveScore: (updates) => {
    if (!livePush) return;
    for (const u of updates) livePush.broadcastScore(u);
  },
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
  name: 'sahara-learning-backend', virtualCreditsOnly: true,
  note: 'All balances are fake play credits. No real money, no payments.',
  realData: realdata.status(),
  exchange: { market: 'Match Winner', note: 'Back/lay exchange between users, play credits in escrow; two disclosed bot accounts (is_bot) provide liquidity.' },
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
    return send(res, 401, { error: 'Invalid email or password' });
  }
  if (user.blocked) {
    return send(res, 403, { error: 'This account has been blocked by the admin' });
  }
  return send(res, 200, { accessToken: signToken(user), user: publicUser(user) });
});

route('GET', '/auth/me', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  return send(res, 200, { user: publicUser(user) });
});

route('POST', '/auth/logout', (req, res) => send(res, 200, { success: true, note: 'JWT is stateless; the frontend discards the token.' }));

// ---- profile (frontend: PUT /users/:id, POST /users/categories)
route('PUT', '/users/:userId', async (req, res, params) => {
  const user = requireUser(req, res); if (!user) return;
  if (params.userId !== user.id) return send(res, 403, { error: 'Can only update your own profile' });
  const b = await readBody(req); // frontend sends multipart; accepts JSON fields, ignores uploads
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
  return send(res, 200, { success: true, mocked: true, note: 'No email is actually sent.' });
});

// ---- ADMIN PANEL (virtual play credits, no real money) ------
// Every route here requires a logged-in user whose users.role is 'admin'
// (requireAdmin, server-side). The admin account is seeded in
// server/db.js: admin@sahara.local / admin1234 — see ADMIN.md.
route('GET', '/admin/stats', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  // Agents see only their downline; master sees everything (null = all).
  const ids = agents.visibleIds(db, staff);
  const inScope = ids ? `AND id IN (${ids.map(() => '?').join(',')})` : '';
  const inScopeBets = ids ? `AND user_id IN (${ids.map(() => '?').join(',')})` : '';
  // SPEED FIX (1 Dec 2026): the old code ran 6 separate aggregate
  // queries — 6 sequential Turso round-trips, each blocking the event
  // loop. One SELECT with scalar subqueries returns the same numbers
  // in a single round-trip (args repeat per subquery, in order).
  const args = ids ? [...ids, ...ids, ...ids, ...ids, ...ids, ...ids] : [];
  const row = db.prepare(`SELECT
      (SELECT COUNT(*) FROM users WHERE COALESCE(is_bot, 0) = 0 ${inScope}) AS users,
      (SELECT COUNT(*) FROM bets WHERE status = 'open' ${inScopeBets}) AS openBets,
      (SELECT COUNT(*) FROM bets WHERE status IN ('won', 'lost') ${inScopeBets}) AS settledBets,
      (SELECT COALESCE(SUM(stake), 0) FROM bets WHERE 1 = 1 ${inScopeBets}) AS totalStaked,
      (SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE type = 'topup' ${inScopeBets}) AS totalTopup,
      (SELECT COALESCE(SUM(balance), 0) FROM users WHERE COALESCE(is_bot, 0) = 0 ${inScope}) AS totalBalance`).get(...args);
  const { users, openBets, settledBets, totalStaked, totalTopup, totalBalance } = row;
  const eventCounts = { live: 0, upcoming: 0, finished: 0 };
  for (const ev of liveStore.allEvents()) {
    if (ev.status in eventCounts) eventCounts[ev.status] += 1;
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
  // UNIFIED bet history (owner 1 Dec 2026): legacy bets + exchange
  // offers + matched pairs, each with the user, the RATE, stake,
  // status/winner and TIME + DATE — fancy included. The old version
  // read only the `bets` table, so a user with real matched exchange
  // bets showed "No bets yet". Date-wise, newest first, max 500.
  const rows = [];
  // SPEED FIX (1 Dec 2026): load the report bundle ONCE for the whole
  // response — the old code re-ran the per-event queries inside
  // matchSummaries AND listBetsForEvent for every event.
  const data = adminReports.loadReportData(db);
  for (const s of adminReports.matchSummaries(db, liveStore, ids, data)) {
    for (const b of adminReports.listBetsForEvent(db, liveStore, s.eventId, ids, data)) {
      rows.push({ ...b, eventId: s.eventId, eventLabel: s.label, league: s.league || null });
    }
  }
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return send(res, 200, rows.slice(0, 500));
});

// ---- Match Reports (owner 1 Dec 2026, voice call 05:33) --------------
// Per MATCH: admin profit on that match, admin loss on that match,
// WHICH users bet on it, who WON and who LOST. Per BET: which user, at
// WHICH RATE, with TIME + DATE. Fancy bets get the same full record.
// All of it from the durable Turso tables (bets / exchange_offers /
// exchange_pairs) via server/adminReports.js; the mirror supplies
// only the match labels. Agents see only their downline (null = master).
route('GET', '/admin/matches', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  return send(res, 200, adminReports.matchSummaries(db, liveStore, ids));
});

route('GET', '/admin/matches/:eventId', (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  return send(res, 200, adminReports.matchReport(db, liveStore, String(params.eventId || ''), ids));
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
  // ADMIN-ONLY ISSUANCE (owner rule, 2 Dec 2026 07:50 PKT): demo money
  // is issued ONLY by the master admin. Agents cannot top up anyone —
  // the old agent branch (own downline, remaining-credit cap) is
  // REMOVED, not just narrowed. No user self-deposit exists anywhere.
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.userId || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.is_bot) return send(res, 400, { error: 'cannot top up internal bot accounts' });
  const amount = Math.floor(Number(b.amount));
  if (!amount || amount <= 0 || amount > 100000) {
    return send(res, 400, { error: 'amount must be 1..100000 credits' });
  }
  const balance = changeBalance(target, amount, 'topup', 'Admin top-up of play credits (no real payment)',
    { actorId: admin.id, actorEmail: admin.email });
  logAdmin(admin, 'topup', `${target.email} +${amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance, currency: 'DEMO', virtual: true });
});

// GET /admin/topup-requests — RESTORED 1 Dec 2026 (redesigned admin
// panel, Payments section): the panel lists requests here. Master-only
// (requireAdmin — agents get 403; the old handler was requireStaff with
// agent scoping, deliberately narrowed per the panel's master-only
// design). Returns the bare array the frontend expects (src/api.ts
// fetchTopupRequests + asArray), [] when empty. The flow itself stays
// removed: users cannot create requests (POST /wallet/topup-request is
// gone — money moves ONLY via admin credit) and approve/reject stay
// deleted, so the table is normally empty.
route('GET', '/admin/topup-requests', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const status = queryParams(req).get('status');
  const rows = (status === 'pending' || status === 'approved' || status === 'rejected')
    ? db.prepare(`SELECT t.*, u.email AS user_email, p.email AS agent_email FROM topup_requests t
                   LEFT JOIN users u ON u.id = t.user_id
                   LEFT JOIN users p ON p.id = u.parent_id
                   WHERE t.status = ? ORDER BY t.created_at DESC`).all(status)
    : db.prepare(`SELECT t.*, u.email AS user_email, p.email AS agent_email FROM topup_requests t
                   LEFT JOIN users u ON u.id = t.user_id
                   LEFT JOIN users p ON p.id = u.parent_id
                   ORDER BY t.created_at DESC`).all();
  return send(res, 200, rows.map((r) => topupRequestRow(r, r.user_email)));
});

// Shape the frontend's TopupRequest expects (src/api.ts): camelCase,
// userEmail from the users join, agentEmail from the requester's parent.
const topupRequestRow = (r, email) => ({
  id: r.id, userId: r.user_id, userEmail: email || null,
  agentEmail: r.agent_email || null,
  amount: r.amount,
  status: r.status, note: r.note || null, createdAt: r.created_at,
  decidedAt: r.decided_at || null, decidedBy: r.decided_by || null,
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
    return send(res, 400, { error: 'An account with this email already exists' });
  }
  const wantRole = String(b.role || 'user').toLowerCase();
  const role = agents.isMaster(caller)
    ? (wantRole === 'agent' ? 'agent' : 'user')
    : 'user'; // agents create players only, never agents
  const initialBalance = b.initialBalance === undefined ? 0 : b.initialBalance;
  if (!Number.isInteger(initialBalance) || initialBalance < 0 || initialBalance > 100000) {
    return send(res, 400, { error: 'initialBalance must be an integer 0..100000 credits' });
  }
  // ADMIN-ONLY ISSUANCE (owner rule, 2 Dec 2026 07:50 PKT): only the
  // master admin may fund an initial balance. An agent creating a
  // player passes 0 (a positive value is refused, not silently
  // dropped, so the caller knows the rule).
  if (!agents.isMaster(caller) && initialBalance > 0) {
    return send(res, 400, { error: 'only the master admin can set an initial balance' });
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
      return send(res, 400, { error: 'parentId must be an existing agent' });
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
      return send(res, 400, { error: `agent commission cannot exceed the ${getSetting('commission_ceiling')}% ceiling` });
    }
    if (commissionPct > (parent.commission_pct || 0)) {
      return send(res, 400, { error: 'agent commission cannot exceed the parent commission' });
    }
  }
  const creditLimit = b.creditLimit === undefined ? 0 : b.creditLimit;
  if (!Number.isInteger(creditLimit) || creditLimit < 0 || creditLimit > 10000000) {
    return send(res, 400, { error: 'creditLimit must be an integer 0..10000000 credits' });
  }
  if (role === 'agent' && !agents.isMaster(caller)) {
    return send(res, 403, { error: 'agents cannot create agents' });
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
  // A player's initial balance is credit from the master admin only
  // (admin-only issuance — the agent branch that checked the parent's
  // remaining credit is gone with agent issuance).
  if (initialBalance > 0) {
    const txnId = id('txn');
    recordTxn(user.id, 'bonus', initialBalance, initialBalance,
      `Initial play credits issued by ${caller.email || 'admin'}`, txnId);
    // Ledger: the issuance is audited with the issuing admin.
    try {
      ledger.recordLedgerEntry(db, {
        userId: user.id, type: 'bonus', debitAccount: 'deposit',
        creditAccount: 'available', amount: initialBalance,
        refType: 'transaction', refId: txnId,
        actorId: caller.id || null, actorEmail: caller.email || null,
        note: `Initial play credits issued by ${caller.email || 'admin'}`,
      });
    } catch { /* ledger failure must not break account creation */ }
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
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be blocked' });
  }
  // Agents block only players in their own downline (never another
  // agent, never a sibling branch). Blocking an agent freezes its whole
  // downline — see requireUser's blocked-ancestor check.
  if (!agents.isMaster(staff) && !agents.isInDownline(db, staff, target.id)) {
    return send(res, 403, { error: 'you can only block accounts in your own downline' });
  }
  if (!agents.isMaster(staff) && target.role === 'agent') {
    return send(res, 403, { error: 'agents cannot block other agents' });
  }
  db.prepare('UPDATE users SET blocked = ? WHERE id = ?').run(b.blocked ? 1 : 0, target.id);
  logAdmin(staff, b.blocked ? 'user.block' : 'user.unblock', target.email);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  return send(res, 200, { user: publicUser(fresh) });
});

// POST /admin/deduct — subtract credits from a user. Refuses
// invalid amounts, missing users, admin/bot targets, and overdrafts.
// OWNER RULE (2 Dec 2026, 08:32 PKT): the master admin deducts from
// anyone (removal from the system). An agent may deduct ONLY from a
// player in its own downline — and that is a TRANSFER, not a removal:
// the amount lands in the agent's own balance (agentTransfer). The
// old agent branch was removed at the Exchange Engine merge
// (admin-only both directions) because it ran through requireAdmin
// and 403'd before the downline check — this restores D's design and
// extends it to the transfer model. Denied attempts are audit-logged
// and move no money.
route('POST', '/admin/deduct', async (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount <= 0) {
    return send(res, 400, { error: 'amount must be a positive integer number of credits' });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.userId || ''));
  if (!target) return send(res, 400, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 400, { error: 'cannot deduct from the admin account or internal bot accounts' });
  }
  // Agent scope: only a player ('user') in the caller's own downline.
  // Self is in its own downline, so the role check is what refuses an
  // agent deducting from itself or from another agent.
  if (!agents.isMaster(staff) && (target.role !== 'user' || !agents.isInDownline(db, staff, target.id))) {
    logAdmin(staff, 'deduct.denied', `${staff.email} tried to deduct ${amount} from ${target.email} — not a player in own downline`);
    return send(res, 403, { error: 'you can only deduct from players in your own downline' });
  }
  if (amount > target.balance) {
    return send(res, 400, { error: 'amount exceeds the user balance — balance cannot go below 0' });
  }
  if (!agents.isMaster(staff)) {
    // Agent withdrawal: player -> agent transfer (agent balance grows).
    const balance = agentTransfer(staff, target, -amount, id('xfer'));
    const agentBalance = db.prepare('SELECT balance FROM users WHERE id = ?').get(staff.id).balance;
    logAdmin(staff, 'deduct', `${target.email} -${amount}`);
    return send(res, 200, { userId: target.id, email: target.email, balance, agentBalance, currency: 'DEMO', virtual: true });
  }
  const balance = changeBalance(target, -amount, 'deduct', `Deduction of play credits by ${staff.email}`,
    { actorId: staff.id, actorEmail: staff.email });
  logAdmin(staff, 'deduct', `${target.email} -${amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance, currency: 'DEMO', virtual: true });
});

// POST /admin/users/:id/credit — the admin panel's single add/withdraw
// endpoint (2026-12-01: user self top-up is gone, money moves ONLY
// through the admin panel). Body {amount, reason?}: a positive amount
// ADDS funds, a negative amount WITHDRAWS them.
// OWNER RULES: demo money is ISSUED only by the master admin (2 Dec
// 2026, 07:50 PKT). An agent may add to / withdraw from a player in
// its own downline ONLY (2 Dec 2026, 08:32 PKT) — not from another
// agent's player, not from an unassigned player, not from another
// agent, not from itself — and an agent's add is FUNDED FROM THE
// AGENT'S OWN BALANCE (the admin funds the agent's balance first; the
// agent never creates money). Agent moves are transfers
// (agentTransfer, type 'agent_transfer'), never issuance. The agent
// branch was removed at the Exchange Engine merge (requireAdmin 403'd
// agents before the downline check); this restores D's design and
// extends it to the transfer model. Denied attempts are audit-logged
// and move no money. Guards: a withdrawal can never take a balance
// below 0; an agent add can never exceed the agent's own balance;
// topping up an agent can never exceed that agent's credit limit; the
// admin account and internal bots are never targets. Every call writes
// wallet transaction rows (via changeBalance), balanced ledger entries
// with the acting staff member, and an audit-log entry with
// before/after balances.
route('POST', '/admin/users/:id/credit', async (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 400, { error: 'cannot adjust the admin account or internal bot accounts' });
  }
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) {
    return send(res, 400, { error: 'amount must be a non-zero integer -1000000..1000000 credits' });
  }
  const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
  // Agent scope: only a player ('user') in the caller's own downline.
  // Self is in its own downline, so the role check is what refuses an
  // agent adjusting itself or another agent.
  if (!agents.isMaster(staff) && (target.role !== 'user' || !agents.isInDownline(db, staff, target.id))) {
    logAdmin(staff, amount > 0 ? 'user.credit.add.denied' : 'user.credit.withdraw.denied',
      `${staff.email} tried to ${amount > 0 ? `add ${amount} to` : `withdraw ${-amount} from`} ${target.email} — not a player in own downline`);
    return send(res, 403, { error: 'you can only adjust players in your own downline' });
  }
  // Agent adds are funded from the agent's OWN balance — an agent can
  // never create demo money.
  if (!agents.isMaster(staff) && amount > 0 && amount > staff.balance) {
    return send(res, 400, { error: 'amount exceeds your balance — agents cannot create demo credits' });
  }
  if (agents.isMaster(staff) && target.role === 'agent' && amount > 0) {
    // Master topping up an agent: balance can never exceed the agent's
    // credit limit (same cap as POST /admin/agents/:id/credit).
    if (target.balance + amount > (target.credit_limit || 0)) {
      return send(res, 400, { error: 'top-up would exceed the agent credit limit' });
    }
  }
  if (amount < 0 && -amount > target.balance) {
    return send(res, 400, { error: 'withdrawal exceeds the user balance — balance cannot go below 0' });
  }
  const before = target.balance;
  let balance; let agentBalance;
  if (!agents.isMaster(staff)) {
    // Agent move: transfer between the agent's balance and the player.
    balance = agentTransfer(staff, target, amount, id('xfer'));
    agentBalance = db.prepare('SELECT balance FROM users WHERE id = ?').get(staff.id).balance;
  } else {
    balance = changeBalance(target, amount, amount > 0 ? 'topup' : 'deduct',
      `Admin credit adjustment by ${staff.email}${reason ? `: ${reason}` : ''}`,
      { actorId: staff.id, actorEmail: staff.email });
  }
  logAdmin(staff, amount > 0 ? 'user.credit.add' : 'user.credit.withdraw',
    `${target.email} ${amount > 0 ? '+' : ''}${amount} (balance ${before} -> ${balance})${reason ? ` — ${reason}` : ''}`);
  return send(res, 200, {
    userId: target.id, email: target.email, balance,
    ...(agentBalance !== undefined ? { agentBalance } : {}),
    currency: 'DEMO', virtual: true,
  });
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
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be deleted' });
  }
  if (!agents.isMaster(staff) && (target.role !== 'user' || !agents.isInDownline(db, staff, target.id))) {
    return send(res, 403, { error: 'you can only delete players in your own downline' });
  }
  // Delete only with no open bets and no balance (research §5/§13).
  // For an agent, the whole downline must be empty and flat.
  const scopeIds = target.role === 'agent' ? agents.downlineIds(db, target.id) : [target.id];
  const ph = scopeIds.map(() => '?').join(',');
  if (target.balance > 0) {
    return send(res, 400, { error: 'cannot delete an account with a remaining balance — deduct it first' });
  }
  const openBets = db.prepare(`SELECT COUNT(*) c FROM bets WHERE user_id IN (${ph}) AND status IN ('open', 'pending')`).get(...scopeIds).c;
  if (openBets > 0) {
    return send(res, 400, { error: 'cannot delete a user with open bets' });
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
    return send(res, 400, { error: 'cannot delete a user with open exchange offers or matched pairs' });
  }
  // An agent with players still under it cannot be deleted — the
  // downline must be removed (or moved) first.
  if (target.role === 'agent') {
    const kids = db.prepare('SELECT COUNT(*) c FROM users WHERE parent_id = ?').get(target.id).c;
    if (kids > 0) {
      return send(res, 400, { error: 'cannot delete an agent that still has players — delete or move them first' });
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
    return send(res, 400, { error: 'cannot change the role of internal bot accounts' });
  }
  if (target.id === admin.id) {
    return send(res, 400, { error: 'you cannot change your own role' });
  }
  const want = String(b.role || '').toLowerCase();
  const roleMap = { player: 'user', agent: 'agent', master_admin: 'admin' };
  if (!roleMap[want]) {
    return send(res, 400, { error: 'role must be one of player, agent, master_admin' });
  }
  const newRole = roleMap[want];
  const oldRole = target.role || 'user';
  if (newRole === oldRole) {
    return send(res, 400, { error: `user is already a ${want}` });
  }
  if (oldRole === 'admin') {
    return send(res, 400, { error: 'a master admin cannot be demoted' });
  }
  const ceiling = getSetting('commission_ceiling');

  if (newRole === 'agent') {
    // Parent defaults to the acting master admin; a named parent must
    // be that same master admin (agents sit directly under the master —
    // sub-agents are a later phase, research §13).
    if (b.parentId !== undefined && b.parentId !== null && String(b.parentId) !== admin.id) {
      return send(res, 400, { error: 'an agent\'s parent must be the acting master admin' });
    }
    const commissionPct = b.commissionPct === undefined ? (target.commission_pct || 0) : b.commissionPct;
    if (typeof commissionPct !== 'number' || commissionPct < 0 || commissionPct > 100) {
      return send(res, 400, { error: 'commissionPct must be a number 0..100' });
    }
    if (commissionPct > ceiling) {
      return send(res, 400, { error: `agent commission cannot exceed the ${ceiling}% ceiling` });
    }
    if (commissionPct > (admin.commission_pct || 0)) {
      return send(res, 400, { error: 'agent commission cannot exceed the parent commission' });
    }
    const creditLimit = b.creditLimit === undefined ? (target.credit_limit || 0) : b.creditLimit;
    if (!Number.isInteger(creditLimit) || creditLimit < 0 || creditLimit > 10000000) {
      return send(res, 400, { error: 'creditLimit must be an integer 0..10000000 credits' });
    }
    if (creditLimit > agents.remainingCredit(db, admin)) {
      return send(res, 400, { error: 'credit limit exceeds the parent remaining credit' });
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
      return send(res, 400, { error: `commission cannot exceed the ${ceiling}% ceiling` });
    }
    const creditLimit = b.creditLimit === undefined ? (target.credit_limit || 0) : b.creditLimit;
    if (!Number.isInteger(creditLimit) || creditLimit < 0 || creditLimit > 10000000) {
      return send(res, 400, { error: 'creditLimit must be an integer 0..10000000 credits' });
    }
    db.prepare("UPDATE users SET role = 'admin', parent_id = NULL, commission_pct = ?, credit_limit = ? WHERE id = ?")
      .run(commissionPct, creditLimit, target.id);
    logAdmin(admin, 'user.role.promote', `${target.email} ${oldRole} -> master_admin (additional root admin)`);
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
    return send(res, 200, {
      user: publicUser(fresh),
      note: 'Additional root admin created — this account now has full master-admin access.',
    });
  }

  // Demotion: agent -> player. Same guards as DELETE (research §5/§13):
  // no downline, no balance, no open bets, no open exchange exposure.
  const kids = db.prepare('SELECT COUNT(*) c FROM users WHERE parent_id = ?').get(target.id).c;
  if (kids > 0) {
    return send(res, 400, { error: 'cannot demote an agent that still has players or agents under it — move or delete them first' });
  }
  if (target.balance > 0) {
    return send(res, 400, { error: 'cannot demote an agent with a remaining balance — withdraw it first' });
  }
  const scopeIds = agents.downlineIds(db, target.id);
  const ph = scopeIds.map(() => '?').join(',');
  const openBets = db.prepare(`SELECT COUNT(*) c FROM bets WHERE user_id IN (${ph}) AND status IN ('open', 'pending')`).get(...scopeIds).c;
  if (openBets > 0) {
    return send(res, 400, { error: 'cannot demote an agent with open bets' });
  }
  const openOffers = db.prepare(`SELECT COUNT(*) c FROM exchange_offers
                                  WHERE user_id IN (${ph}) AND (status IN ('open', 'partially_matched') OR escrow_held > 0)`)
    .get(...scopeIds).c;
  const openPairs = db.prepare(`SELECT COUNT(*) c FROM exchange_pairs
                                 WHERE (backer_id IN (${ph}) OR layer_id IN (${ph})) AND status = 'open'`)
    .get(...scopeIds, ...scopeIds).c;
  if (openOffers > 0 || openPairs > 0) {
    return send(res, 400, { error: 'cannot demote an agent with open exchange offers or matched pairs' });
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
  for (const ev of liveStore.allEvents()) {
    if (ev.status in eventCounts) eventCounts[ev.status] += 1;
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
    return send(res, 403, { error: 'this account is not in your downline' });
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
    // UNIFIED history (owner 1 Dec 2026): legacy bets + exchange offers
    // + matched pairs, each with the user, the RATE, stake, status and
    // TIME + DATE (fancy included) — the old `bets` list above reads
    // only the legacy table. Plus per-match P/L for this user.
    betHistory: adminReports.unifiedHistoryForUser(db, liveStore, target.id),
    matchPL: adminReports.userMatchPL(db, liveStore, target.id),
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
    return send(res, 403, { error: 'limits cannot be set on the admin account or internal bot accounts' });
  }
  if (!agents.isMaster(staff) && (target.role !== 'user' || !agents.isInDownline(db, staff, target.id))) {
    return send(res, 403, { error: 'you can only set limits for players in your own downline' });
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
  const rows = liveStore.allEvents().filter((ev) =>
    (status === 'live' || status === 'upcoming' || status === 'finished')
      ? ev.status === status : true);
  return send(res, 200, rows.map((ev) => ({
    id: ev.id, home: ev.home, away: ev.away, league: ev.league || null,
    status: ev.status, startTime: ev.startTime,
    markets: (Array.isArray(ev.markets) ? ev.markets : []).map((m) => ({
      name: m.name, kind: m.kind || null, status: m.status,
      selections: Array.isArray(m.selections) ? m.selections.length : 0,
    })),
  })));
});

const marketToggle = (toStatus) => async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  await readBody(req);
  const ev = liveStore.getEvent(String(params.id || ''));
  if (!ev) return send(res, 404, { error: 'event not found' });
  // The override lives on the mirror entry (never a Turso row) and is
  // re-applied on every poll rebuild, so a suspension is never silently
  // overwritten by the next Crex tick.
  const updated = liveStore.setMarketStatus(ev.id, params.marketName, toStatus);
  if (!updated) return send(res, 404, { error: 'market not found for this event' });
  logAdmin(admin, toStatus === 'suspended' ? 'market.suspend' : 'market.resume', `${ev.id} / ${params.marketName}`);
  // Bet-lock (BE-B): the admin override also locks/unlocks the lock
  // FLAG for this market (source 'admin'), so the bet path (BE-A) and
  // the WS feed see the same state. The lock is keyed by matchKey:
  // the snapshot row for this event's teams when one exists, else the
  // slug derived from the team names (a lock pre-dating the first
  // push still applies once the snapshot arrives). An admin override
  // only flips the flag — it never changes odds or verification, and
  // an admin resume never lifts a source-loss lock (same-source clear
  // rule in liveStore.clearMarketLock).
  try {
    const row = liveStore.findRowForEvent(ev.home, ev.away);
    const matchKey = row ? row.match_key : verifyService.matchKeyFor(ev.home, ev.away);
    if (toStatus === 'suspended') {
      if (params.marketName === 'Match Winner') {
        // EVENT-WIDE suspend (owner 2 Dec 07:16): suspending Match
        // Winner stops the WHOLE event — Fancy included. The mirror
        // carries no Fancy entry, so a per-market flag alone could
        // never block Fancy offers (the old gap, pinned by an
        // integration test). Lock every known market of the event
        // (lockAllMarkets: MW + every fancy row the snapshot names)
        // AND the market-level 'Fancy' lock the bet path checks in
        // verifyOffer / restingPriceIsFresh (marketLockFor 'Fancy').
        // A later snapshot may name rows the suspend never saw — the
        // 'Fancy' lock still blocks those bets (the per-row locks are
        // for admin-endpoint visibility, not enforcement).
        const transitions = liveStore.lockAllMarkets(matchKey,
          { reason: 'ADMIN_SUSPEND', source: 'admin', eventId: ev.id });
        const fancy = liveStore.setMarketLock(matchKey, 'Fancy',
          { reason: 'ADMIN_SUSPEND', source: 'admin', eventId: ev.id });
        if (fancy.changed && fancy.lock) {
          transitions.push({
            matchKey, eventId: ev.id, market: 'Fancy',
            locked: true, reason: 'ADMIN_SUSPEND', source: 'admin',
            at: fancy.lock.lockedAt,
          });
        }
        for (const t of transitions) emitLockTransition(t);
      } else {
        const r = liveStore.setMarketLock(matchKey, params.marketName,
          { reason: 'ADMIN_SUSPEND', source: 'admin', eventId: ev.id });
        if (r.changed && r.lock) {
          emitLockTransition({
            matchKey, eventId: ev.id, market: params.marketName,
            locked: true, reason: 'ADMIN_SUSPEND', source: 'admin', at: r.lock.lockedAt,
          });
        }
      }
    } else if (params.marketName === 'Match Winner') {
      // Event-wide resume: clear EVERY admin lock on the event (MW +
      // 'Fancy' + every fancy row the suspend set), including rows the
      // snapshot no longer names. Source-loss locks survive (same-
      // source clear rule) — a row whose feed is still down stays
      // locked until its own fresh snapshot re-opens it.
      for (const t of liveStore.clearLocksForMatch(matchKey, { source: 'admin' })) {
        emitLockTransition(t);
      }
    } else {
      const r = liveStore.clearMarketLock(matchKey, params.marketName, { source: 'admin' });
      if (r.changed && r.lock) {
        emitLockTransition({
          matchKey, eventId: ev.id, market: params.marketName,
          locked: false, reason: r.lock.reason, source: 'admin', at: nowIso(),
        });
      }
    }
  } catch { /* lock-flag failure must never break the admin toggle */ }
  return send(res, 200, { eventId: ev.id, market: updated.market, status: updated.status });
};
route('POST', '/admin/events/:id/markets/:marketName/suspend', marketToggle('suspended'));
route('POST', '/admin/events/:id/markets/:marketName/resume', marketToggle('open'));

route('POST', '/admin/events/:id/settle', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const ev = liveStore.getEvent(String(params.id || ''));
  if (!ev || !ev.id.startsWith('cbz-')) return send(res, 404, { error: 'event not found' });
  if (ev.status === 'finished') return send(res, 400, { error: 'event already finished' });
  if (b.void === true) {
    const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
    const settled = settleEventVoid(db, changeBalance, ev, { reason });
    liveStore.markFinished(ev.id, { winner: null, void: true, reason });
    logAdmin(admin, 'event.settle.void', `${ev.id} — ${reason || 'no result'}`);
    return send(res, 200, { eventId: ev.id, settledBets: settled });
  }
  const winner = typeof b.winner === 'string' ? b.winner.trim() : '';
  if (!winner) return send(res, 400, { error: 'winner is required (or void: true)' });
  const homeScore = Number.isFinite(Number(b.homeScore)) ? Number(b.homeScore) : undefined;
  const awayScore = Number.isFinite(Number(b.awayScore)) ? Number(b.awayScore) : undefined;
  const settled = settleEvent(db, changeBalance, ev, winner, { homeScore, awayScore, winner });
  liveStore.markFinished(ev.id, { homeScore, awayScore, winner });
  logAdmin(admin, 'event.settle', `${ev.id} winner=${winner}`);
  return send(res, 200, { eventId: ev.id, winner, settledBets: settled });
});

// POST /admin/events/:id/correct — CORRECTED result (Exchange Engine
// settlement hardening). The event must already be finished. The
// settlement layer reverses the previous settlement (reversal ledger
// entries, escrow refunded, commission reversed) and re-settles with
// the new winner — history is never silently overwritten. Body:
// { winner } or { void: true, reason }. A correction to the SAME
// result is a no-op (settledBets 0, corrected false). Master only.
route('POST', '/admin/events/:id/correct', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const ev = liveStore.getEvent(String(params.id || ''));
  if (!ev || !ev.id.startsWith('cbz-')) return send(res, 404, { error: 'event not found' });
  if (ev.status !== 'finished') return send(res, 400, { error: 'only a finished event can be corrected' });
  try {
    if (b.void === true) {
      const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
      const settled = settleEventVoid(db, changeBalance, ev, { reason });
      liveStore.markFinished(ev.id, { winner: null, void: true, reason });
      logAdmin(admin, 'event.correct.void', `${ev.id} — ${reason || 'no result'}`);
      return send(res, 200, { eventId: ev.id, corrected: settled > 0, settledBets: settled });
    }
    const winner = typeof b.winner === 'string' ? b.winner.trim() : '';
    if (!winner) return send(res, 400, { error: 'winner is required (or void: true)' });
    const settled = settleEvent(db, changeBalance, ev, winner, { winner });
    liveStore.markFinished(ev.id, { winner });
    logAdmin(admin, 'event.correct', `${ev.id} corrected winner=${winner}`);
    return send(res, 200, { eventId: ev.id, winner, corrected: settled > 0, settledBets: settled });
  } catch (err) {
    return send(res, 400, { error: err.message || 'correction failed' });
  }
});

route('GET', '/admin/exposure', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const ids = agents.visibleIds(db, staff);
  const scopeBets = ids ? `AND user_id IN (${ids.map(() => '?').join(',')})` : '';
  const args = ids || [];
  const events = liveStore.allEvents();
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
    return send(res, 400, { error: 'bonusAmount must be an integer 1..100000 credits' });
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
  if (!promo.active) return send(res, 400, { error: 'promotion is not active' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(b.userId || ''));
  if (!target || target.is_bot || target.role === 'admin') {
    return send(res, 400, { error: 'cannot grant a promotion to this user' });
  }
  const already = db.prepare('SELECT 1 FROM promo_grants WHERE promotion_id = ? AND user_id = ?')
    .get(promo.id, target.id);
  if (already) return send(res, 400, { error: 'this promotion was already granted to this user' });
  const balance = changeBalance(target, promo.bonus_amount, 'bonus', `Promo: ${promo.title}`,
    { actorId: admin.id, actorEmail: admin.email });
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
  // Exchange Engine Module 12: base exchange commission % on net
  // positive market winnings (0 = commission-free, the default).
  exchange_commission_pct: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 50,
  liability_ceiling: (v) => Number.isInteger(v) && v >= 0 && v <= 100000000,
  site_max_win: (v) => Number.isInteger(v) && v >= 0 && v <= 100000000,
  verify_paused: (v) => v === 0 || v === 1 || typeof v === 'boolean',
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
    return send(res, 400, { error: 'unknown setting key' });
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
  invalidateSettingsCache(); // settings cache (server/settings.js) must see the write at once
  logAdmin(admin, 'settings.update', `${key}=${stored}`);
  return send(res, 200, { settings: getSettings() });
});

// ---- double-entry ledger + exchange commission (Exchange Engine
// Modules 11-12, master admin only) -------------------------------
// GET /admin/ledger/reconcile — the reconciliation helper the admin
// dashboard worker calls: proves sum(debits) == sum(credits), every
// transaction has a ledger entry, and no balance is negative.
// GET /admin/ledger/issuance — admin-issued demo credit audit: which
// admin, to whom, how much (newest first).
// GET/POST/DELETE /admin/commission/overrides — master-admin market
// and user commission-rate overrides (user > market > base rate).
const commission = require('./commission');
route('GET', '/admin/ledger/reconcile', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  return send(res, 200, ledger.reconcileLedger(db));
});
route('GET', '/admin/ledger/issuance', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const limit = Number(queryParams(req).get('limit'));
  return send(res, 200, ledger.issuanceAudit(db, Number.isFinite(limit) ? limit : 100));
});
route('GET', '/admin/commission/overrides', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  return send(res, 200, commission.listOverrides(db));
});
route('POST', '/admin/commission/overrides', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const scopeType = String(b.scopeType || '');
  const scopeId = String(b.scopeId || '');
  if (scopeType === 'user' && !db.prepare('SELECT id FROM users WHERE id = ?').get(scopeId)) {
    return send(res, 404, { error: 'user not found' });
  }
  if (scopeType === 'market' && !['Match Winner', 'Fancy'].includes(scopeId)) {
    return send(res, 400, { error: "market override scopeId must be 'Match Winner' or 'Fancy'" });
  }
  try {
    const row = commission.setOverride(db, scopeType, scopeId, Number(b.rate), admin.id);
    logAdmin(admin, 'commission.override.set', `${scopeType}:${scopeId} = ${row.rate}%`);
    return send(res, 200, row);
  } catch (err) {
    return send(res, 400, { error: err.message });
  }
});
route('DELETE', '/admin/commission/overrides/:scopeType/:scopeId', (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const removed = commission.clearOverride(db, String(params.scopeType || ''), String(params.scopeId || ''));
  if (!removed) return send(res, 404, { error: 'override not found' });
  logAdmin(admin, 'commission.override.clear', `${params.scopeType}:${params.scopeId}`);
  return send(res, 200, { removed: true });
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
// agents.isInDownline() checks. Every amount is play credits.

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

// GET /admin/tree — the agent hierarchy as a nested tree (research §1/§2).
// Master sees the whole tree (roots = accounts with no parent, i.e. the
// master admins, with agents + their players nested below). An agent
// sees only its own subtree: itself + its players. Internal exchange
// bots (is_bot) are excluded. TreeNode = { id, email, username, role,
// balance, creditLimit, commissionPct, blocked, children }.
route('GET', '/admin/tree', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const rows = db.prepare(`SELECT id, email, username, COALESCE(role, 'user') AS role,
                            balance, credit_limit, commission_pct, COALESCE(blocked, 0) AS blocked,
                            parent_id, created_at FROM users WHERE COALESCE(is_bot, 0) = 0
                            ORDER BY created_at ASC`).all();
  const nodes = new Map();
  for (const u of rows) {
    nodes.set(u.id, {
      id: u.id, email: u.email, username: u.username, role: u.role,
      balance: u.balance, creditLimit: u.credit_limit || 0,
      commissionPct: u.commission_pct || 0, blocked: Boolean(u.blocked),
      children: [],
    });
  }
  const roots = [];
  for (const u of rows) {
    const node = nodes.get(u.id);
    if (u.parent_id && nodes.has(u.parent_id)) nodes.get(u.parent_id).children.push(node);
    else roots.push(node);
  }
  if (agents.isMaster(staff)) return send(res, 200, { tree: roots });
  const self = nodes.get(staff.id);
  return send(res, 200, { tree: self ? [self] : [] });
});

// ---- Agents (master admin only for create/credit/limits; the list
//      itself is staff-scoped — an agent sees only its own row) --------
route('GET', '/admin/agents', (req, res) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = agents.isMaster(staff)
    ? db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0 ORDER BY created_at DESC").all()
    : [staff]; // an agent sees only its own branch (itself)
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
    return send(res, 403, { error: 'agents can only view their own record' });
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
    return send(res, 400, { error: 'amount must be an integer 1..1000000 credits' });
  }
  const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
  if (direction === 'topup') {
    if (target.balance + amount > (target.credit_limit || 0)) {
      return send(res, 400, { error: 'top-up would exceed the agent credit limit' });
    }
    const balance = changeBalance(target, amount, 'agent_credit', `Agent credit top-up by master${reason ? `: ${reason}` : ''}`,
      { actorId: admin.id, actorEmail: admin.email });
    logAdmin(admin, 'agent.credit.topup', `${target.email} +${amount}${reason ? ` — ${reason}` : ''}`);
    return send(res, 200, { agentId: target.id, email: target.email, balance });
  }
  if (amount > target.balance) {
    return send(res, 400, { error: 'top-down exceeds the agent balance' });
  }
  const balance = changeBalance(target, -amount, 'agent_credit', `Agent credit top-down by master${reason ? `: ${reason}` : ''}`,
    { actorId: admin.id, actorEmail: admin.email });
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
      return send(res, 400, { error: 'credit limit cannot go below the credit already extended' });
    }
    sets.push('credit_limit = ?'); vals.push(v);
  }
  if ('commissionPct' in b) {
    const v = b.commissionPct;
    if (typeof v !== 'number' || v < 0 || v > 100) {
      return send(res, 400, { error: 'commissionPct must be a number 0..100' });
    }
    if (v > getSetting('commission_ceiling')) {
      return send(res, 400, { error: `commission cannot exceed the ${getSetting('commission_ceiling')}% ceiling` });
    }
    if (v > (admin.commission_pct || 0)) {
      return send(res, 400, { error: 'commission cannot exceed the master admin rate' });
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
  const staff = requireStaff(req, res); if (!staff) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = agents.isMaster(staff)
    ? db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0 ORDER BY email").all()
    : [staff]; // an agent sees only its own settlement
  return send(res, 200, rows.map((a) => computeSettlement(db, a, period)));
});

route('GET', '/admin/settlements/:agentId', (req, res, params) => {
  const staff = requireStaff(req, res); if (!staff) return;
  const target = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'agent'").get(String(params.agentId || ''));
  if (!target) return send(res, 404, { error: 'agent not found' });
  if (!agents.isMaster(staff) && staff.id !== target.id) {
    return send(res, 403, { error: 'agents can only view their own settlement' });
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
    return send(res, 403, { error: 'agents can only export their own settlement' });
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
  // Event labels/status come from the IN-MEMORY mirror (the events
  // table is no longer written by the live path — 1 Dec 2026 split).
  const eventInfo = new Map(liveStore.allEvents().map((ev) => [ev.id, ev]));
  const labelOf = (id) => {
    const ev = eventInfo.get(id);
    return ev ? `${ev.home} vs ${ev.away}` : id;
  };
  const statusOf = (id) => eventInfo.get(id)?.status || null;
  const finishedIds = [...eventInfo.values()].filter((ev) => ev.status === 'finished').map((ev) => ev.id);
  const totalExposure = db.prepare(`SELECT COALESCE(SUM(b.potential_return - b.stake), 0) s
                                     FROM bets b WHERE b.status = 'open' ${scopeBets}`).get(...args).s;
  const perEvent = db.prepare(`SELECT b.event_id,
      COUNT(*) AS openBets, COALESCE(SUM(b.stake), 0) AS staked,
      COALESCE(SUM(b.potential_return - b.stake), 0) AS exposure
      FROM bets b
      WHERE b.status = 'open' ${scopeBets} GROUP BY b.event_id ORDER BY exposure DESC`).all(...args)
    .map((r) => ({
      eventId: r.event_id, label: labelOf(r.event_id),
      status: statusOf(r.event_id), openBets: r.openBets, staked: r.staked, exposure: r.exposure,
    }));
  const perAgent = (agents.isMaster(staff)
    ? db.prepare("SELECT * FROM users WHERE role = 'agent' AND COALESCE(is_bot, 0) = 0").all()
    : [staff]).map((a) => {
      const downIds = agents.downlineIds(db, a.id);
      const open = agents.openExposure(db, downIds);
      return { agentId: a.id, agentEmail: a.email, ...open };
    });
  const topSelections = db.prepare(`SELECT b.event_id, b.market, b.selection,
      COUNT(*) AS bets, COALESCE(SUM(b.stake), 0) AS stake,
      COALESCE(SUM(b.potential_return), 0) AS potentialPayout,
      COALESCE(SUM(b.potential_return - b.stake), 0) AS netExposure
      FROM bets b
      WHERE b.status = 'open' ${scopeBets}
      GROUP BY b.event_id, b.market, b.selection ORDER BY stake DESC LIMIT 20`).all(...args)
    .map((r) => ({
      eventId: r.event_id, eventLabel: labelOf(r.event_id),
      market: r.market, selection: r.selection, bets: r.bets, stake: r.stake,
      potentialPayout: r.potentialPayout, netExposure: r.netExposure,
    }));
  const unsettledFinished = finishedIds.length ? db.prepare(`SELECT b.event_id,
      COUNT(b.id) AS openBets, COALESCE(SUM(b.stake), 0) AS openStake
      FROM bets b
      WHERE b.event_id IN (${finishedIds.map(() => '?').join(',')}) AND b.status = 'open' ${scopeBets.replace(/b\.user_id/g, 'b.user_id')}
      GROUP BY b.event_id ORDER BY openStake DESC`).all(...finishedIds, ...args)
    .map((r) => ({
      eventId: r.event_id, label: labelOf(r.event_id),
      openBets: r.openBets, openStake: r.openStake,
    })) : [];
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
  // Live/upcoming/finished event ids come from the IN-MEMORY mirror
  // (the events table is no longer written by the live path).
  const eventInfo = new Map(liveStore.allEvents().map((ev) => [ev.id, ev]));
  const idsFor = (status) => [...eventInfo.values()].filter((ev) => ev.status === status).map((ev) => ev.id);
  const liveIds = idsFor('live');
  const upcomingIds = idsFor('upcoming');
  const finishedIds = idsFor('finished');
  const inList = (list) => (list.length ? `AND b.event_id IN (${list.map(() => '?').join(',')})` : 'AND 1 = 0');
  const turnoverToday = db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE date(created_at) = ? ${scopeBets}`).get(today, ...args).s;
  const betsPlaced = db.prepare(`SELECT COUNT(*) c FROM bets WHERE date(created_at) = ? ${scopeBets}`).get(today, ...args).c;
  const potentialPayout = db.prepare(`SELECT COALESCE(SUM(potential_return), 0) s FROM bets WHERE status = 'open' ${scopeBets}`).get(...args).s;
  const openLiability = db.prepare(`SELECT COALESCE(SUM(potential_return - stake), 0) s FROM bets WHERE status = 'open' ${scopeBets}`).get(...args).s;
  const liabilityLive = db.prepare(`SELECT COALESCE(SUM(b.potential_return - b.stake), 0) s
                                     FROM bets b
                                     WHERE b.status = 'open' ${inList(liveIds)} ${scopeBets.replace(/user_id/g, 'b.user_id')}`).get(...liveIds, ...args).s;
  const liabilityPreMatch = db.prepare(`SELECT COALESCE(SUM(b.potential_return - b.stake), 0) s
                                     FROM bets b
                                     WHERE b.status = 'open' ${inList(upcomingIds)} ${scopeBets.replace(/user_id/g, 'b.user_id')}`).get(...upcomingIds, ...args).s;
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
  const unsettledFinished = finishedIds.length ? db.prepare(`SELECT COUNT(*) c FROM bets b
      WHERE b.event_id IN (${finishedIds.map(() => '?').join(',')}) AND b.status = 'open' ${scopeBets.replace(/user_id/g, 'b.user_id')}`).get(...finishedIds, ...args).c : 0;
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
    return send(res, 400, { error: 'result must be won, lost or void' });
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
    return send(res, 400, { error: 'result must be won, lost or void' });
  }
  if (!reason) return send(res, 400, { error: 'reason is required for a correction' });
  const bet = db.prepare('SELECT * FROM bets WHERE id = ?').get(String(params.id || ''));
  if (!bet) return send(res, 404, { error: 'bet not found' });
  if (!['won', 'lost', 'void', 'refunded'].includes(bet.status)) {
    return send(res, 400, { error: `only settled bets can be corrected (this bet is ${bet.status})` });
  }
  const newStatus = result === 'void' ? 'void' : result;
  if (newStatus === bet.status || (newStatus === 'void' && bet.status === 'refunded')) {
    return send(res, 400, { error: 'correction must change the result' });
  }
  const oldPayout = betPayout(bet);
  const newBet = { ...bet, status: newStatus };
  const newPayout = betPayout(newBet);
  const delta = newPayout - oldPayout;
  const owner = db.prepare('SELECT * FROM users WHERE id = ?').get(bet.user_id);
  // Ledger floor (Module 11): a correction can never take a balance
  // below zero — if the owner already spent the winnings, the admin
  // must deduct them first (fail-closed, 400, nothing half-applied).
  if (owner && delta < 0 && -delta > owner.balance) {
    return send(res, 400, { error: 'correction would take the balance below zero — deduct the spent winnings first' });
  }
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

// ---- sports events + betting (the frontend opens an
//      external sportsbook via /sportsbook/callback/open, mocked below)
route('GET', '/sports/events', (req, res) => {
  // REAL matches only (ids "cbz-*", from the Crex feed). Simulated and
  // hand-seeded fake fixtures were removed on Meer's order (2026-11-30)
  // and are filtered out here even if stale rows linger in the DB.
  //
  // LISTING GATE — corrected 2026-12-01 (owner decision 05:16: "Jo match
  // aj chalne wali ho wo show ho lakin jo chal rahi hai wo chalti rahe"):
  // UPCOMING matches must start on TODAY's Asia/Karachi calendar date,
  // but ANY match Crex reports as currently live is listed regardless of
  // its start date, until Crex reports it finished/settled. (The strict
  // one-day rule dropped the live Day-5 NZ vs India Test, started 27 Nov.)
  // Each row also carries two flags so the frontend can apply the rest
  // of the gate:
  //   hasFreshScraped — a scraped snapshot exists and is <= 60s old
  //   hasFancy        — that snapshot carries >= 1 fancy row
  // LIVE PATH (1 Dec 2026): rows come from the in-memory mirror, never
  // from Turso — a slow DB must never stop this endpoint answering.
  const out = [];
  for (const ev of liveStore.allEvents()) {
    if (!isTodayPkt(ev.startTime) && ev.status !== 'live') continue;
    const row = liveStore.publicEvent(ev);
    const snap = exchange.scrapedSnapshotForEvent(liveStore, ev.home, ev.away);
    const fresh = exchange.isFreshSnapshot(snap);
    row.hasFreshScraped = fresh;
    row.hasFancy = fresh && snap.data && Array.isArray(snap.data.fancy)
      ? snap.data.fancy.length >= 1 : false;
    // Slice 2 — F/B/P gate flags for this match (stored flags object,
    // or null when unobserved) + whether it qualifies to run
    // (observed AND fancy AND bookmaker; premium optional). Joined via
    // the existing slug/team-names matching in liveStore.flagsForEvent.
    row.marketFlags = liveStore.flagsForEvent(ev.home, ev.away);
    row.fbpQualified = verifyService.fbpQualified(row.marketFlags);
    out.push(row);
  }
  return send(res, 200, out);
});

route('GET', '/sports/events/:eventId', (req, res, params) => {
  const ev = liveStore.getEvent(String(params.eventId || ''));
  if (!ev) return send(res, 404, { error: 'event not found' });
  return send(res, 200, liveStore.publicEvent(ev));
});

// ---- POST /bets is DELETED (rebuild B-1, 2026-12-01) ------------------
// The bookmaker bet path placed bets at MODEL odds with NO scraped-rate
// validation — the single largest bet-security hole (the "no bet when
// the source is down" rule was enforced on only one of two betting
// doors). Betting is exchange-only now: POST /exchange/offer
// (Match Winner + Fancy), fail-closed against the fresh scraped rate.
// The frontend's placeBet() had no live caller (verified by grep), so
// nothing breaks. GET /bets below stays: read-only bet history, which
// the positions endpoint (B-8) and the admin panel still need. Bets
// placed before the deletion keep settling through the normal paths.

route('GET', '/bets', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const rows = db.prepare('SELECT * FROM bets WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
  return send(res, 200, rows.map(betRow));
});

// ---- fail-closed scraped-rate validation for exchange offers --------
// Owner's rule (2026-11-30): a user offer may be placed ONLY at a price
// that MATCHES the live scraped rate from the reference site
// (wbhbhks5x3.xyz), and ONLY while a FRESH scraped snapshot exists for
// that match. Scraper down, snapshot stale, selection suspended or
// ball-running, or price moved -> the offer is rejected (409). The
// exchange NEVER falls back to model odds for bet acceptance.
//
// This lives at the HTTP ROUTE layer on purpose: the two internal
// liquidity bots call exchange.createOffer directly (refreshBotLiquidity)
// and price from the fresh scraped snapshot themselves (B-3) — they
// post nothing when no fresh snapshot exists. createOffer itself
// performs no scraped-rate check; the shared read helpers live in
// server/exchange.js so the route layer and runMatching apply exactly
// the same freshness / tolerance / suspension rules.
//
// Freshness: ageSec <= 60 — the same value as the frontend display rule
// SCRAPED_FRESH_MAX_AGE_SEC in src/scraped.ts. The scraper pushes on
// change (<= every 2s), so a healthy snapshot is a few seconds old;
// anything older means the feed is dead and betting on that match must
// pause.
//
// MIRROR BET ACCEPTANCE (owner 1 Dec 2026, voice call 05:44): our site
// accepts a bet ONLY when the reference site is accepting bets. A
// Suspend, Ball Running, dimmed/rain-closed market, or a stale/missing
// snapshot on the reference site means WE refuse too (409) — exactly
// mirroring the reference, never a second late, never a stale price.
// The scraped helpers return null for a suspended / ball-running /
// missing selection, which these validators turn into RATE_UNAVAILABLE;
// a market-level closed flag on the snapshot does the same.
//
// RATE-MATCHED BETS ONLY (owner 1 Dec 2026, 05:45 — loss protection):
// the offered price must match the fresh scraped rate EXACTLY (the
// middle bright Back/Lay rate). The old one-tick tolerance is GONE:
// a taker offering one tick better than the live rate extracts that
// tick from the counterparty (usually a bot) — a loss. If the price
// moved, the bet is refused (RATE_MISMATCH) and the user re-taps the
// new price; the bet slip already surfaces "price changed". The only
// slack is 1e-9 for float representation, never a price tick.
// CBVS (Slice 1): the validators below MOVED to server/verifyService.js
// (verifyOffer / restingPriceIsFresh) — one implementation shared by
// the route layer, createOffer and runMatching. The route calls
// verifyService.verifyOffer; the 409 contract (RATE_UNAVAILABLE /
// RATE_MISMATCH / FANCY_SETTLED / VERIFICATION_PAUSED) and the
// 400-before-409 ordering are unchanged. See the long comment above
// (mirror bet acceptance + rate-matched bets only) — the rules are
// identical, only the home moved.

// ---- betting exchange (back/lay, Match Winner + Fancy markets — ------
// server/exchange.js). Users offer prices to each other; escrow is
// locked at placement (back: stake, lay: liability, fancy: stake 1:1)
// and matched pairs settle from the same event result as the bookmaker
// bets above (Match Winner) or from the scraped fancy row's result
// (Fancy, settled on snapshot ingest). Two disclosed internal bots keep
// the book liquid (is_bot accounts) — priced from the fresh scraped
// snapshot only (B-3).
route('POST', '/exchange/offer', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  const started = process.hrtime.bigint();
  const latencyMs = () => Number(process.hrtime.bigint() - started) / 1e6;
  // Idempotency-Key (CBVS Slice 1): a retried POST replays the stored
  // response instead of placing the bet twice. Scoped per user; the
  // request fingerprint must match the original or the replay is a
  // conflict. Keys are 8-128 chars; no key = no replay.
  const idemKey = typeof req.headers['idempotency-key'] === 'string'
    ? req.headers['idempotency-key'].trim() : '';
  if (idemKey && (idemKey.length < 8 || idemKey.length > 128)) {
    return send(res, 400, { error: 'Idempotency-Key must be 8-128 characters' });
  }
  const fingerprint = idemKey ? verifyService.requestFingerprint(user.id, b) : null;
  if (idemKey) {
    const prior = verifyService.findReplay(db, user.id, idemKey);
    if (prior) {
      if (prior.request_fingerprint && prior.request_fingerprint !== fingerprint) {
        return send(res, 409, { error: 'Idempotency-Key already used with a different request', code: 'IDEMPOTENCY_CONFLICT' });
      }
      if (prior.response_json) {
        try {
          return send(res, prior.response_status || 200, JSON.parse(prior.response_json));
        } catch { /* corrupt stored response — fall through and re-place */ }
      }
      return send(res, 409, { error: 'Duplicate request already in progress', code: 'IDEMPOTENCY_IN_FLIGHT' });
    }
  }
  let v = null;
  let claimRowId = null;
  // Exactly one verification_log row per placement attempt (CBVS audit):
  // a claimed idempotency row is updated in place, otherwise a fresh
  // row is inserted. Best-effort — logging never fails the bet.
  const finishAudit = (result, reasonCode, receipt, responseStatus, responseBody) => {
    const lat = latencyMs();
    verifyService.noteOutcome(result, lat, result === 'VERIFIED' && v
      ? { eventId: v.eventId, market: v.market, selection: v.selection, side: v.side, odds: v.odds }
      : { reasonCode, eventId: v ? v.eventId : null });
    const responseJson = responseBody != null ? JSON.stringify(responseBody) : null;
    if (claimRowId) {
      verifyService.updateVerificationOutcome(db, claimRowId, result, reasonCode, lat, responseStatus, responseJson);
    } else if (v) {
      verifyService.recordVerification(db, {
        idempotencyKey: idemKey || null, userId: user.id,
        eventId: v.eventId, market: v.market, selection: v.selection, side: v.side, odds: v.odds,
        snapshotMatchKey: receipt ? receipt.snapshotMatchKey : null,
        snapshotReceivedAt: receipt ? receipt.snapshotReceivedAt : null,
        result, reasonCode, latencyMs: lat, requestFingerprint: fingerprint,
        responseStatus, responseJson,
      });
    }
  };
  try {
    // Input checks first (same 400s/404 as before — exchange.js).
    v = exchange.validateOfferInput(db, liveStore, user, b);
    // Then the fail-closed CBVS check (409s) — route layer. createOffer
    // re-verifies immediately before escrow (TOCTOU guard + bot path).
    verifyService.verifyOffer(db, liveStore, v.ev, v.market, v.selection, v.side, v.odds);
    // Claim the idempotency key now that the request is valid (input
    // errors never claim a key, so a bad request can be retried).
    if (idemKey) {
      const claim = verifyService.claimIdempotencyKey(db, user.id, idemKey, fingerprint, {
        eventId: v.eventId, market: v.market, selection: v.selection, side: v.side, odds: v.odds,
      });
      if (claim && claim.conflict) {
        return send(res, 409, { error: 'Duplicate request already in progress', code: 'IDEMPOTENCY_IN_FLIGHT' });
      }
      // A successful claim is the row id (string); a null claim means
      // the audit DB is unavailable — proceed without a claim row.
      claimRowId = typeof claim === 'string' ? claim : null;
    }
    // 1-SECOND BET PLACEMENT (owner 1 Dec 2026, 05:45): the bet path
    // does ZERO live-path DB reads (event + scraped rate both come from
    // the in-memory store above); the only Turso writes left are the
    // durable bet records themselves (offer + escrow + pairs), which is
    // what SAVE-ONLY-ON-BET requires. No slow poll, no snapshot read.
    // INSTANT BET PLACEMENT (owner 2 Dec 2026, 07:22): route-placed
    // offers are filled instantly by the house when the book cannot
    // fill them, so they never rest unmatched. Liquidity bots call
    // createOffer directly WITHOUT instantFill — unchanged.
    const { offer, pairs, verification, instantMatched } = exchange.createOffer(db, liveStore, changeBalance, user, b, {
      skipAudit: true, instantFill: true, idempotencyKey: idemKey || null, requestFingerprint: fingerprint,
    });
    const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    const body = {
      offer, matchedPairs: pairs.length, pairs, instantMatched: !!instantMatched,
      balance: fresh.balance, currency: 'DEMO', virtual: true,
      verification: {
        state: 'VERIFIED',
        verifiedAt: verification.verifiedAt,
        snapshotMatchKey: verification.snapshotMatchKey,
        snapshotReceivedAt: verification.snapshotReceivedAt,
        // Bet-lock: snapshot identity (seq/instanceId/version) so the
        // 201 receipt + verification_log.response_json prove exactly
        // which push the bet was verified against. Undefined when the
        // receipt predates the fields — JSON drops undefined values.
        snapshotSeq: verification.snapshotSeq,
        snapshotInstanceId: verification.snapshotInstanceId,
        snapshotVersion: verification.snapshotVersion,
      },
    };
    finishAudit('VERIFIED', null, verification, 201, body);
    return send(res, 201, body);
  } catch (err) {
    if (err instanceof exchange.HttpError) {
      const body = { error: err.message, ...(err.code ? { code: err.code } : {}) };
      if (verifyService.isVerificationCode(err.code)) {
        finishAudit('REJECTED', err.code, null, err.status, body);
      }
      return send(res, err.status, body);
    }
    // Non-verification failure (500): release the claim so the key is
    // reusable — a crash must never permanently block a retry.
    if (claimRowId) {
      try { db.prepare('DELETE FROM verification_log WHERE id = ?').run(claimRowId); } catch { /* best-effort */ }
    }
    throw err;
  }
});

// Per-selection profit/loss for the logged-in user (B-8): what the user
// stands to win/lose if each selection wins, computed server-side from
// open bookmaker bets + matched exchange pairs (at PAIR odds) +
// unmatched escrow reported separately. Optional ?eventId= filters to
// one event (the Market page). Never includes another user's data.
route('GET', '/exchange/positions', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const eventId = queryParams(req).get('eventId') || undefined;
  return send(res, 200, exchange.positionsForUser(db, user.id, eventId, liveStore));
});

// Cash out (exchange-A, server/cashout.js): close (part of) an open
// matched pair leg by placing the opposite-side offer through the
// normal createOffer path (instantFill). Demo money only — the
// opposite offer's escrow comes out of the user's already
// admin-issued balance; there is NO deposit/top-up path here.
route('POST', '/exchange/cashout/quote', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  try {
    return send(res, 200, cashout.quoteCashout(db, liveStore, user, b));
  } catch (err) {
    if (err instanceof exchange.HttpError) {
      return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    throw err;
  }
});

route('POST', '/exchange/cashout', async (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  // Idempotency-Key is REQUIRED for cash-out: without it a retried
  // request could place the opposite offer twice.
  const idemKey = typeof req.headers['idempotency-key'] === 'string'
    ? req.headers['idempotency-key'].trim() : '';
  if (!idemKey) {
    return send(res, 400, { error: 'Idempotency-Key is required for cash out' });
  }
  if (idemKey.length < 8 || idemKey.length > 128) {
    return send(res, 400, { error: 'Idempotency-Key must be 8-128 characters' });
  }
  try {
    const response = cashout.executeCashout(db, liveStore, changeBalance, user, b, idemKey);
    return send(res, 200, response);
  } catch (err) {
    if (err instanceof exchange.HttpError) {
      return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    throw err;
  }
});

// Real-time floating P/L valuation (worker C): mark-to-market value of
// the logged-in user's open matched positions at the LATEST VERIFIED
// snapshot prices. Recomputed on every read from liveStore — no timers,
// no new tables, no WS changes. Floating (unrealised) P/L is kept
// strictly separate from settled (realised) P/L; see the formulas in
// server/valuation.js. Optional ?eventId= filters to one event.
// Balances shown are admin-issued demo credits only (no deposits,
// no payment gateway, no self-top-up — owner 2 Dec 2026).
route('GET', '/exchange/valuation', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  const eventId = queryParams(req).get('eventId') || undefined;
  return send(res, 200, valuation.recomputeValuation(db, liveStore, user.id, eventId));
});


route('GET', '/exchange/book/:eventId', (req, res, params) => {
  if (!params.eventId.startsWith('cbz-')) {
    return send(res, 404, { error: 'event not found (exchange covers real matches only)' });
  }
  const ev = liveStore.getEvent(params.eventId);
  if (!ev) return send(res, 404, { error: 'event not found' });
  return send(res, 200, exchange.bookForEvent(db, ev, liveStore));
});

route('GET', '/exchange/my-offers', (req, res) => {
  const user = requireUser(req, res); if (!user) return;
  return send(res, 200, exchange.listMyOffers(db, user.id, liveStore));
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

// Settlement override: post a final score for a REAL match, open
// bets on it settle. (Normal settlement is automatic from the feed —
// see realdata.js. Fake/seeded events no longer exist to settle.)
// MASTER-ONLY (Slice 0, 1 Dec 2026): this route settles real matches
// and pays out exchange pairs — it must never be callable without an
// admin login. Previously it had no auth at all.
route('POST', '/demo/events/:eventId/result', async (req, res, params) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const ev = liveStore.getEvent(String(params.eventId || ''));
  if (!ev) return send(res, 404, { error: 'event not found' });
  if (!ev.id.startsWith('cbz-')) {
    return send(res, 400, { error: 'only real matches can be settled' });
  }
  if (ev.status === 'finished') return send(res, 400, { error: 'event already settled' });
  const homeScore = Number(b.homeScore); const awayScore = Number(b.awayScore);
  if (Number.isNaN(homeScore) || Number.isNaN(awayScore)) {
    return send(res, 400, { error: 'homeScore and awayScore are required' });
  }
  const winner = homeScore > awayScore ? ev.home : homeScore < awayScore ? ev.away : 'Draw';
  const settled = settleEvent(db, changeBalance, ev, winner, { homeScore, awayScore, winner });
  liveStore.markFinished(ev.id, { homeScore, awayScore, winner });
  logAdmin(admin, 'demo.settle', { eventId: ev.id, winner, homeScore, awayScore });
  return send(res, 200, { eventId: ev.id, winner, settledBets: settled });
});

// ---- scraped reference-market rates (Puppeteer scraper ingest) --------
// The reference exchange (wbhbhks5x3.xyz) is blocked from cloud IPs, so
// the Puppeteer scraper runs on the owner's PC, where the site loads, and
// PUSHES each changed full-market snapshot here. The frontend reads the
// latest snapshot per match from the GET routes below. Exact JSON shape:
// SCRAPED_MARKET_SHAPE.md at the repo root.
//
// POST is guarded by a shared secret (header X-Scraper-Key, env
// SCRAPER_KEY, default 'sahara-demo-scraper-key'). This is not a
// hardened API — the key only keeps random POSTs out.
//
// LIVE PATH (1 Dec 2026, owner order): snapshots live ONLY in the
// in-memory store (server/liveStore.js). NO Turso write happens here —
// the old INSERT INTO scraped_rates went through the blocking libSQL
// facade and made scraper pushes abort while the backend hung (~30s
// responses, 1 Dec 2026 outage). Ingest is now: validate → memory →
// broadcast → 200, in milliseconds. The fancy settle sweep runs ASYNC
// afterwards (setImmediate) and can never delay the response or the
// broadcast. Live rate snapshots are NEVER persisted (SAVE-ONLY-ON-BET).
// ---- CBVS admin endpoints (Slice 1, master admin only) -------------
// Central Bet Verification Service monitoring: health, audit log,
// pause/resume, and scraper feed status. All four routes are master
// admin only (requireAdmin, role 'admin'); agents get 403. Reads are
// cheap (in-memory metrics + indexed verification_log queries) and
// never touch the live snapshot path.
route('GET', '/admin/verify/health', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const m = verifyService.getMetrics();
  return send(res, 200, {
    ok: true,
    paused: verifyService.verifyPaused(db),
    service: 'cbvs',
    uptimeSec: Math.floor(process.uptime()),
    lastVerificationAt: m.lastVerifiedAt || null,
    lastRejectionAt: m.lastRejectedAt || null,
    totals: {
      verified: m.verified, rejected: m.rejected,
      byReason: m.byReason,
    },
    latencyMs: m.latencyMs,
    recentRejections: m.recentRejections,
  });
});

route('GET', '/admin/verify/logs', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const limit = Math.min(Math.max(parseInt(q.get('limit') || '50', 10) || 50, 1), 200);
  const offset = Math.max(parseInt(q.get('offset') || '0', 10) || 0, 0);
  const where = [];
  const args = [];
  const result = (q.get('result') || '').trim().toUpperCase();
  if (result === 'VERIFIED' || result === 'REJECTED' || result === 'PENDING') {
    where.push('result = ?'); args.push(result);
  }
  const reason = (q.get('reason') || '').trim().toUpperCase();
  if (reason) { where.push('reason_code = ?'); args.push(reason); }
  const eventId = (q.get('eventId') || '').trim();
  if (eventId) { where.push('event_id = ?'); args.push(eventId); }
  const userId = (q.get('userId') || '').trim();
  if (userId) { where.push('user_id = ?'); args.push(userId); }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) c FROM verification_log ${clause}`).get(...args).c;
  const rows = db.prepare(
    `SELECT * FROM verification_log ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).all(...args, limit, offset);
  return send(res, 200, { ok: true, total, limit, offset, logs: rows });
});

route('POST', '/admin/verify/suspend', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  await readBody(req).catch(() => null);
  db.prepare("UPDATE admin_settings SET value = '1' WHERE key = 'verify_paused'").run();
  invalidateSettingsCache(); // cached getSettings() must see the pause at once
  logAdmin(admin, 'verify.suspend', 'Verification paused — all offers 409 VERIFICATION_PAUSED');
  return send(res, 200, { ok: true, verifyPaused: true });
});

route('POST', '/admin/verify/resume', async (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  await readBody(req).catch(() => null);
  db.prepare("UPDATE admin_settings SET value = '0' WHERE key = 'verify_paused'").run();
  invalidateSettingsCache(); // cached getSettings() must see the resume at once
  logAdmin(admin, 'verify.resume', 'Verification resumed');
  return send(res, 200, { ok: true, verifyPaused: false });
});

route('GET', '/admin/verify/scraper', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const m = verifyService.getMetrics();
  const feed = verifyService.verifyScraperFeed(liveStore);
  return send(res, 200, {
    ok: true,
    scraperKeyConfigured: SCRAPER_KEY !== 'sahara-demo-scraper-key',
    realMode: process.env.SAHARA_REAL === '1',
    matches: feed.matches,
    total: feed.total,
    freshCount: feed.freshCount,
    phantomRowsDroppedTotal: m.phantomRowsDropped,
  });
});

// ---- bet-lock admin endpoints (BE-B, master admin only) -------------
// GET /admin/verify/source-health — scraper source health (live /
// degraded / down / blocked) from the in-memory store; see
// server/sourceHealth.js for the status rules. The staleness sweep
// runs first so a feed that died since the last tick reports its
// locks immediately instead of waiting for the 10s interval.
// GET /admin/verify/market-locks — current locked markets (with
// reason/source/lockedAt) + newest-first lock/unlock history (100).
// Both are master-only (requireAdmin); agents get 403.
route('GET', '/admin/verify/source-health', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  sweepAndEmitLocks();
  return send(res, 200, { ok: true, ...sourceHealth.getSourceHealth(liveStore) });
});

route('GET', '/admin/verify/market-locks', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  sweepAndEmitLocks();
  return send(res, 200, {
    ok: true,
    locks: liveStore.getCurrentLocks(),
    markets: sourceHealth.getMarketStatus(liveStore),
    history: liveStore.getLockHistory(100),
  });
});

// ---- Exchange Ops dashboard (worker D, master admin only) -------------
// GET /admin/exchange/overview | /admin/exchange/exposure?by=market|user
// | /admin/exchange/settlements?status=pending|settled|void — see
// server/adminExchange.js for the figure definitions. All three are
// master-only (requireAdmin — agents get 403, unauthenticated 401) and
// every read is audit-logged to admin_audit_log. Read-only: no money
// moves, no lock changes, no odds are touched here.
route('GET', '/admin/exchange/overview', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  logAdmin(admin, 'exchange.overview', 'Exchange Ops overview read');
  return send(res, 200, { ok: true, ...adminExchange.exchangeOverview(db, liveStore) });
});

route('GET', '/admin/exchange/exposure', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const by = (new URL(req.url, 'http://localhost').searchParams.get('by') || 'market').trim();
  const out = adminExchange.exchangeExposure(db, liveStore, by);
  if (out.error) return send(res, 400, { error: out.error });
  logAdmin(admin, 'exchange.exposure', `Exposure read by=${by}`);
  return send(res, 200, { ok: true, ...out });
});

route('GET', '/admin/exchange/settlements', (req, res) => {
  const admin = requireAdmin(req, res); if (!admin) return;
  const status = (new URL(req.url, 'http://localhost').searchParams.get('status') || 'pending').trim();
  const out = adminExchange.exchangeSettlements(db, liveStore, status);
  if (out.error) return send(res, 400, { error: out.error });
  logAdmin(admin, 'exchange.settlements', `Settlements read status=${status}`);
  return send(res, 200, { ok: true, ...out });
});

const SCRAPER_KEY = process.env.SCRAPER_KEY || 'sahara-demo-scraper-key';

// Snapshot rows from the live store already have the public shape
// ({matchKey, home, away, receivedAt, ageSec, data}) — the same shape
// GET /api/scraped-rates has always returned, so no mapping is needed.

// ---- cricket-only live feed (GET /sports/live-all) -------------------
// Cricket ONLY (rebuild B-10): the multi-sport inference (inferSport,
// FOOTBALL_CLUBS, CRICKET_TEAMS) was deleted. A row is listed only when
// ALL of these hold (B-6/B-7, checked at READ time — ingest is unchanged):
//   * the snapshot's own data.sport is 'cricket' (a missing/ambiguous
//     sport is dropped, never guessed);
//   * the snapshot is FRESH (ageSec <= 60 — a stale feed is not live);
//   * the match is a Crex match whose status is 'live' — scraped-only
//     rows get no free LIVE badge. A live match is listed regardless of
//     its start date (owner decision 2026-12-01: a running match keeps
//     showing until it finishes).
// Rows are sorted freshest first. No auth (public read, same as
// GET /api/scraped-rates). Only serves what the scraper stored — no
// invented odds, scores or matches.
// LIVE PATH: the mirror event comes from liveStore.eventForScrapedRow
// (memory), never from the events table.
function liveEventForScrapedRow(row) {
  return liveStore.eventForScrapedRow(row);
}

const liveAllRow = (snap) => {
  const data = snap.data;
  return {
    matchKey: snap.matchKey,
    home: snap.home,
    away: snap.away,
    title: typeof data.title === 'string' && data.title ? data.title : null,
    sport: 'cricket',
    league: typeof data.league === 'string' && data.league ? data.league : null,
    venue: typeof data.venue === 'string' && data.venue ? data.venue : null,
    receivedAt: snap.receivedAt,
    ageSec: snap.ageSec,
    matchOdds: data.matchOdds && typeof data.matchOdds === 'object' ? data.matchOdds : null,
    data,
  };
};

// ---- bet-lock (BE-B, §4): source sync / fail-closed -----------------
// Global last-seen scraper instanceId (this process). A different
// instanceId on any push / flags heartbeat means the scraper restarted
// (or a second process is interleaving): snapshots still served from
// the dead instance are unverified until the new instance pushes a
// fresh verified snapshot for that match. A server restart wipes the
// in-memory store with it, so there is nothing stale to lock then.
let lastSeenScraperInstanceId = null;

// Snapshot-flag locks, per-market granularity (§4): market-level
// suspended / ball-running / marketClosed locks 'Match Winner'; a
// fancy row with ballRunning locks only that row; a settled row
// (result !== null) locks only that row. Returns [{ market, reason }].
// Per-selection suspended/ballRunning is NOT locked here — CBVS
// verification already refuses those selections individually, and
// locking the whole market for one dead selection would over-block.
// (All selections dead => the market itself is dead => locked.)
function flagLocksFromSnapshot(body) {
  const out = [];
  if (!body || typeof body !== 'object') return out;
  if (body.marketClosed === true) {
    out.push({ market: 'Match Winner', reason: 'MARKET_CLOSED' });
  } else if (body.suspended === true) {
    out.push({ market: 'Match Winner', reason: 'MARKET_SUSPENDED' });
  } else if (body.ballRunning === true) {
    out.push({ market: 'Match Winner', reason: 'BALL_RUNNING' });
  } else if (body.matchOdds && Array.isArray(body.matchOdds.selections)
    && body.matchOdds.selections.length > 0
    && body.matchOdds.selections.every((s) => s && (s.suspended === true || s.ballRunning === true))) {
    const allSuspended = body.matchOdds.selections.every((s) => s && s.suspended === true);
    out.push({ market: 'Match Winner', reason: allSuspended ? 'MARKET_SUSPENDED' : 'BALL_RUNNING' });
  }
  const fancy = Array.isArray(body.fancy) ? body.fancy : [];
  for (const row of fancy) {
    if (!row || typeof row.name !== 'string' || !row.name) continue;
    if (row.result !== null && row.result !== undefined) {
      out.push({ market: row.name, reason: 'FANCY_SETTLED' });
    } else if (row.ballRunning === true) {
      out.push({ market: row.name, reason: 'BALL_RUNNING' });
    }
  }
  return out;
}

// Markets whose flags are CLEAR in this snapshot — candidates for
// reactivation. A fancy row ABSENT from the snapshot is NOT clearable:
// the scraper drops suspended fancy rows entirely, so absence means
// "still suspect", never "open".
function clearableMarketsFromSnapshot(body) {
  const out = [];
  if (!body || typeof body !== 'object') return out;
  if (body.marketClosed !== true && body.suspended !== true && body.ballRunning !== true) {
    out.push('Match Winner');
  }
  const fancy = Array.isArray(body.fancy) ? body.fancy : [];
  for (const row of fancy) {
    if (!row || typeof row.name !== 'string' || !row.name) continue;
    if (row.ballRunning !== true && (row.result === null || row.result === undefined)) {
      out.push(row.name);
    }
  }
  return out;
}

// Reactivation gate (§4): a fresh snapshot clears a source-loss lock
// ONLY when (a) the snapshot carries the market/selection IDs —
// matchOdds selections include one of the match's own teams, (b) the
// market status is OPEN at market level, and (c) the snapshot is
// fresh (it arrived just now; a stale updatedAt means a replayed or
// queued push, which never reactivates). NEVER on browser connection
// alone — this runs only on a real snapshot push, in the ingest path.
function verifySnapshotForReactivation(body) {
  if (!body || typeof body !== 'object') return false;
  const sels = body.matchOdds && Array.isArray(body.matchOdds.selections)
    ? body.matchOdds.selections : [];
  if (sels.length === 0) return false;
  const teamsPresent = sels.some((s) => s && typeof s.team === 'string'
    && (verifyService.teamsEqual(s.team, body.home) || verifyService.teamsEqual(s.team, body.away)));
  if (!teamsPresent) return false;
  if (body.marketClosed === true || body.suspended === true || body.ballRunning === true) return false;
  if (typeof body.updatedAt === 'string') {
    const at = new Date(body.updatedAt).getTime();
    // 120s tolerance for PC clock skew (the scraper warns past 60s);
    // a push whose own timestamp is older than that is a replay.
    if (Number.isFinite(at) && Date.now() - at > 120000) return false;
  }
  return true;
}

// Reconnect handling (§4): a new scraper instanceId appeared. Record
// it, then lock every match still served by the dead instance's
// snapshots — EXCEPT excludeMatchKey, whose fresh push just arrived
// (its own reactivation runs in handleScrapedPushLocks below). Only
// the affected matches are suspended, never the whole feed. Returns
// the transitions that actually changed.
function handleScraperReconnect(oldInstanceId, newInstanceId, excludeMatchKey) {
  const transitions = [];
  if (!oldInstanceId || !newInstanceId || oldInstanceId === newInstanceId) return transitions;
  sourceHealth.recordScraperReconnect(newInstanceId);
  for (const snap of liveStore.latestSnapshots()) {
    if (excludeMatchKey && snap.matchKey === excludeMatchKey) continue;
    if (snap.instanceId && snap.instanceId === oldInstanceId) {
      transitions.push(...liveStore.lockAllMarkets(snap.matchKey, {
        reason: 'SOURCE_RECONNECT', source: 'source-loss',
      }));
    }
  }
  return transitions;
}

// Full per-push lock handling for POST /api/scraped-rates. Runs AFTER
// the snapshot is stored + broadcast. Order matters:
//   1. reconnect — new instanceId locks matches still on the old one;
//   2. snapshot flags — lock markets the snapshot itself reports
//      suspended / ball-running / settled (per-market granularity);
//   3. reactivation — a fresh VERIFIED snapshot clears source-loss
//      locks for markets whose flags are now clear (never on a
//      reconnect alone, never when the market is not OPEN).
// Returns the transitions that actually changed (caller emits them).
// Pure store work + history/broadcast by the caller — never throws
// into the ingest path (the caller wraps in try/catch as well).
function handleScrapedPushLocks(matchKey, body) {
  const transitions = [];
  const newInstanceId = typeof body.instanceId === 'string' && body.instanceId
    ? body.instanceId : null;
  if (newInstanceId && lastSeenScraperInstanceId
    && newInstanceId !== lastSeenScraperInstanceId) {
    transitions.push(...handleScraperReconnect(
      lastSeenScraperInstanceId, newInstanceId, matchKey));
  }
  if (newInstanceId) lastSeenScraperInstanceId = newInstanceId;
  for (const { market, reason } of flagLocksFromSnapshot(body)) {
    const r = liveStore.setMarketLock(matchKey, market, { reason, source: 'source-loss' });
    if (r.changed && r.lock) {
      transitions.push({
        matchKey, eventId: r.lock.eventId, market,
        locked: true, reason, source: 'source-loss', at: r.lock.lockedAt,
      });
    }
  }
  if (verifySnapshotForReactivation(body)) {
    for (const market of clearableMarketsFromSnapshot(body)) {
      const r = liveStore.clearMarketLock(matchKey, market, { source: 'source-loss' });
      if (r.changed && r.lock) {
        transitions.push({
          matchKey, eventId: r.lock.eventId, market,
          locked: false, reason: r.lock.reason, source: 'source-loss', at: nowIso(),
        });
      }
    }
  }
  return transitions;
}

route('POST', '/api/scraped-rates', async (req, res) => {
  if (req.headers['x-scraper-key'] !== SCRAPER_KEY) {
    return send(res, 401, { error: 'missing or wrong X-Scraper-Key' });
  }
  // CBVS Slice 1 — fail-closed secrets: in real mode (SAHARA_REAL=1)
  // a push carrying the publicly-known default scraper key is refused
  // outright, so a leaked/default key can never inject fake rates
  // into the live feed. ROTATION REQUIRED: set a real SCRAPER_KEY on
  // Railway AND the same key in the PC scraper's start.bat, or pushes
  // stop here with 403 until then.
  if (process.env.SAHARA_REAL === '1' && SCRAPER_KEY === 'sahara-demo-scraper-key') {
    console.error('[cbvs] REFUSED scraper push: default SCRAPER_KEY in SAHARA_REAL=1 mode — set a real SCRAPER_KEY on Railway and in the PC scraper');
    return send(res, 403, { error: 'Scraper key must be configured (default key refused in real mode)' });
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
  // CBVS Slice 2 — new push fields (all optional; old pushes without
  // them keep working). Validated BEFORE the seq check, so a malformed
  // push is a 400 even when its seq is also stale (400-before-409).
  //   seq         per-matchKey monotonic int (scraper-side counter)
  //   instanceId  UUID, stable per scraper process (restart = new id)
  //   version     parser version string, e.g. "1.2.9"
  //   marketFlags {fancy, bookmaker, premium, observed} booleans
  if (b.seq !== undefined && b.seq !== null
    && (!Number.isInteger(b.seq) || b.seq < 0)) {
    return send(res, 400, { error: 'seq must be a non-negative integer' });
  }
  if (b.instanceId !== undefined && b.instanceId !== null
    && (typeof b.instanceId !== 'string' || !b.instanceId.trim())) {
    return send(res, 400, { error: 'instanceId must be a non-empty string' });
  }
  if (b.version !== undefined && b.version !== null
    && typeof b.version !== 'string') {
    return send(res, 400, { error: 'version must be a string' });
  }
  let marketFlags = null;
  if (b.marketFlags !== undefined && b.marketFlags !== null) {
    const flagsErr = verifyService.marketFlagsError(b.marketFlags);
    if (flagsErr) return send(res, 400, { error: flagsErr });
    marketFlags = verifyService.normaliseMarketFlags(b.marketFlags);
  }
  // CBVS Slice 2 — seq enforcement: a push with seq <= lastSeq from
  // the SAME instanceId is stale/duplicate and must NEVER overwrite
  // the newer snapshot already stored. A different instanceId resets
  // the baseline (scraper restart); a push with no seq is unordered
  // and always accepted.
  const seqCheck = liveStore.checkSeq(matchKey, b.seq, b.instanceId);
  if (!seqCheck.ok) {
    return send(res, 409, { ok: false, reason: 'STALE_SEQ', lastSeq: seqCheck.lastSeq });
  }
  const now = nowIso();
  // CBVS Slice 1 — backend fancy-name guard (defence-in-depth for
  // parser misses): time/date-named fancy rows never reach the live
  // store or verification, even if the parser let one through. The
  // frontend guard (src/scraped.ts) stays as the display layer.
  let fancyPhantomDropped = 0;
  // filterPhantomFancyRows takes the fancy ARRAY (not the snapshot
  // body) and returns { rows, dropped }; the caller stores `rows`.
  const cleaned = verifyService.filterPhantomFancyRows(b.fancy);
  if (cleaned.dropped > 0) {
    fancyPhantomDropped = cleaned.dropped;
    b.fancy = cleaned.rows;
    verifyService.notePhantomRowsDropped(cleaned.dropped);
  }
  // MEMORY ONLY — no DB write on this path (see header above). The
  // snapshot lands in the store, is broadcast to every WebSocket
  // client FIRST, and only then does the fancy settle sweep run async.
  // A slow or dead Turso can never make this push abort or time out.
  const stored = liveStore.ingestSnapshot(b);
  if (livePush) livePush.broadcast(stored);
  // Bet-lock (BE-B, §4): source-loss lock handling for this push —
  // reconnect detection, snapshot-flag locks, reactivation after
  // verification — plus the staleness sweep for every other match
  // (a dead feed locks matches even when no push arrives at all).
  // Best-effort: a failure here must never fail the push or the
  // broadcast above.
  try {
    for (const t of handleScrapedPushLocks(matchKey, b)) emitLockTransition(t);
    sweepAndEmitLocks();
  } catch (err) {
    console.error('[betlock] ingest lock handling failed:', err.message);
  }
  // Fancy settle sweep (B-5): a fresh snapshot that marks a fancy row
  // settled (result !== null) closes the open fancy bets on that row.
  // ASYNC on purpose — a sweep failure (or a slow Turso write) must
  // never delay the response or the broadcast above.
  setImmediate(() => {
    try {
      exchange.settleFancyFromSnapshot(db, liveStore, changeBalance, b);
    } catch (err) {
      console.error('[scraped-rates] fancy settle sweep failed:', err.message);
    }
  });
  return send(res, 200, {
    ok: true, matchKey, receivedAt: now,
    ...(b.seq !== undefined && b.seq !== null ? { seq: b.seq } : {}),
    ...(typeof b.instanceId === 'string' ? { instanceId: b.instanceId } : {}),
    ...(typeof b.version === 'string' ? { version: b.version } : {}),
    ...(marketFlags ? { marketFlags } : {}),
    ...(fancyPhantomDropped > 0 ? { fancyPhantomDropped } : {}),
  });
});

route('POST', '/api/scraped-flags', async (req, res) => {
  // CBVS Slice 2 — F/B/P flags heartbeat. The scraper reads the
  // reference site's Highlights list and reports, per match, which of
  // the Fancy / Bookmaker / Premium icons it shows. Same X-Scraper-Key
  // auth + default-key refusal in real mode as /api/scraped-rates.
  // Stored in memory (~2h without refresh); no WS broadcast — flags
  // change rarely and the next /sports/events poll picks them up.
  if (req.headers['x-scraper-key'] !== SCRAPER_KEY) {
    return send(res, 401, { error: 'missing or wrong X-Scraper-Key' });
  }
  if (process.env.SAHARA_REAL === '1' && SCRAPER_KEY === 'sahara-demo-scraper-key') {
    console.error('[cbvs] REFUSED scraper flags: default SCRAPER_KEY in SAHARA_REAL=1 mode');
    return send(res, 403, { error: 'Scraper key must be configured (default key refused in real mode)' });
  }
  const b = await readBody(req);
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    return send(res, 400, { error: 'flags body must be a JSON object' });
  }
  if (JSON.stringify(b).length > 10240) {
    return send(res, 400, { error: 'flags body too large (max 10 KB)' });
  }
  const matchKey = String(b.matchKey || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,119}$/.test(matchKey)) {
    return send(res, 400, { error: 'matchKey is required (slug like home-vs-away)' });
  }
  if (typeof b.home !== 'string' || !b.home.trim() || typeof b.away !== 'string' || !b.away.trim()) {
    return send(res, 400, { error: 'home and away team names are required' });
  }
  const flagsErr = verifyService.marketFlagsError(b.marketFlags);
  if (flagsErr) return send(res, 400, { error: flagsErr });
  if (b.startMs !== undefined && b.startMs !== null
    && (typeof b.startMs !== 'number' || !Number.isFinite(b.startMs))) {
    return send(res, 400, { error: 'startMs must be a finite number' });
  }
  if (b.instanceId !== undefined && b.instanceId !== null
    && (typeof b.instanceId !== 'string' || !b.instanceId.trim())) {
    return send(res, 400, { error: 'instanceId must be a non-empty string' });
  }
  if (b.version !== undefined && b.version !== null
    && typeof b.version !== 'string') {
    return send(res, 400, { error: 'version must be a string' });
  }
  const stored = liveStore.ingestFlags(b);
  // Bet-lock (BE-B, §4): a flags heartbeat from a new scraper
  // instance is also a reconnect announcement — matches still served
  // by the dead instance lock until the new instance pushes a fresh
  // verified snapshot for them. (No reactivation here: a heartbeat
  // carries no snapshot, so it can never verify a market.)
  try {
    const newInstanceId = typeof b.instanceId === 'string' && b.instanceId ? b.instanceId : null;
    if (newInstanceId && lastSeenScraperInstanceId && newInstanceId !== lastSeenScraperInstanceId) {
      for (const t of handleScraperReconnect(lastSeenScraperInstanceId, newInstanceId, null)) {
        emitLockTransition(t);
      }
      // Flags-only match (no snapshot yet): its Match Winner locks
      // too — its data is from the dead instance or absent.
      if (!liveStore.getSnapshot(matchKey)) {
        const r = liveStore.setMarketLock(matchKey, 'Match Winner',
          { reason: 'SOURCE_RECONNECT', source: 'source-loss' });
        if (r.changed && r.lock) {
          emitLockTransition({
            matchKey, eventId: r.lock.eventId, market: 'Match Winner',
            locked: true, reason: 'SOURCE_RECONNECT', source: 'source-loss',
            at: r.lock.lockedAt,
          });
        }
      }
    }
    if (newInstanceId) lastSeenScraperInstanceId = newInstanceId;
  } catch (err) {
    console.error('[betlock] flags lock handling failed:', err.message);
  }
  return send(res, 200, { ok: true, matchKey, receivedAt: stored.receivedAt });
});

route('GET', '/api/scraped-rates', (req, res) => {
  return send(res, 200, liveStore.latestSnapshots());
});

route('GET', '/api/scraped-rates/:key', (req, res, params) => {
  const row = liveStore.getSnapshot(String(params.key || '').toLowerCase());
  if (!row) return send(res, 404, { error: 'no scraped snapshot for this match' });
  return send(res, 200, row);
});

// Public cricket-only live feed: latest scraped snapshot per match,
// gated (B-6/B-7) to fresh snapshots of live Crex matches (any start
// date — a running match keeps showing until it finishes, owner 2026-12-01).
// Same 2h lazy prune as GET /api/scraped-rates. Sorted freshest first.
// No auth (public read, same as GET /api/scraped-rates).
route('GET', '/sports/live-all', (req, res) => {
  const feed = [];
  for (const snap of liveStore.latestSnapshots()) {
    const data = snap.data;
    if (!data || data.sport !== 'cricket') continue; // cricket only, never guessed
    if (snap.ageSec > exchange.SCRAPED_FRESH_MAX_AGE_SEC) continue; // stale feed is not live
    if (!liveEventForScrapedRow(snap)) continue; // not a live Crex match
    feed.push(liveAllRow(snap));
  }
  feed.sort((a, b) => a.ageSec - b.ageSec);
  return send(res, 200, feed);
});

// ---- LIVE cricket — REAL matches only (Crex feed, see realdata.js)
// Returns the first currently-live real match, or { live: null } when no
// real match is in progress. (The simulated live match that used to live
// here was removed on Meer's order, 2026-11-30 — empty is correct when
// nothing real is on.)
route('GET', '/sports/live', (req, res) => {
  const ev = liveStore.liveEvents()[0] || null;
  if (!ev) {
    return send(res, 200, { live: null,
      note: 'No real match is live right now.' });
  }
  return send(res, 200, liveStore.publicEvent(ev));
});

route('POST', '/sportsbook/callback/open', async (req, res) => {
  await readBody(req);
  return send(res, 200, { mocked: true, url: null,
    note: 'Not connected — use /sports/events + /bets.' });
});

// ---- casino routes DELETED (rebuild B-10, 2026-12-01) ----------------
// Cricket only: the /casino/*, /multigames/casino/*, /zeus/casino/* and
// casino opengame mock routes (+ the CASINO_GAMES seed) were removed.
// The frontend has no casino surface; the backend serves none either.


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
  // No casino games exist any more (B-10): favourites resolve to nothing.
  return send(res, 200, []);
});
route('GET', '/dashboard/get-ranking', (req, res) => send(res, 200, RANKING));
route('GET', '/dashboard/get-monthlyranking', (req, res) => send(res, 200, RANKING));
route('POST', '/dashboard/get-recentlygames', async (req, res) => { await readBody(req); return send(res, 200, []); });

// ---- promotions (static mock)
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
    if (!m) return send(res, 404, { error: `No route for ${req.method} ${pathname}` });
    return await m.handler(req, res, m.params);
  } catch (err) {
    return send(res, 500, { error: `Server error: ${err.message}` });
  }
});

// WebSocket live push (see server/livePush.js): every scraped snapshot is
// broadcast the moment it lands, and a new client gets the latest
// snapshots on connect. Same HTTP port — no extra listener, no extra
// deploy. The 5s poll in the frontend stays as the fallback.
// The welcome snapshot list comes from the in-memory store (never Turso).
const livePush = attachLivePush(server, () => liveStore.latestSnapshots());

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Sahara backend listening on http://localhost:${PORT}`);
    // CBVS Slice 1 — fail-closed secrets: LOUD boot warnings when a
    // publicly-known dev fallback is in use. A default JWT secret
    // means anyone can forge admin tokens; a default scraper key
    // means anyone can inject fake rates (and in SAHARA_REAL=1 the
    // ingest route refuses default-key pushes outright).
    if (JWT_SECRET_IS_DEFAULT) {
      console.error('[SECURITY] JWT_SECRET is NOT set — using the publicly-known dev fallback. Set JWT_SECRET (or SAHARA_JWT_SECRET) in production.');
    }
    if (SCRAPER_KEY === 'sahara-demo-scraper-key') {
      console.error('[SECURITY] SCRAPER_KEY is NOT set — using the publicly-known default key. Set a real SCRAPER_KEY on Railway and in the PC scraper; in SAHARA_REAL=1 default-key pushes are refused.');
    }
    if (process.env.SAHARA_REAL !== '0') {
      realdata.start();
      console.log('Real cricket data poller started (Crex live-status feed, 10s poll).');
      console.log(`[exchange] bot refresh ${process.env.SAHARA_BOT_REFRESH === '1' ? 'ENABLED (SAHARA_BOT_REFRESH=1)' : 'DISABLED (set SAHARA_BOT_REFRESH=1 to re-enable)'} — see onPoll in server/index.js.`);
    }
    // Bet-lock (BE-B, §4): staleness sweep — a dead scraper feed
    // locks the affected matches even when no push arrives to trigger
    // it. 10s, unref'd (the HTTP server keeps the process alive).
    const lockSweep = setInterval(() => {
      try { sweepAndEmitLocks(); } catch (err) {
        console.error('[betlock] stale sweep failed:', err.message);
      }
    }, 10000);
    lockSweep.unref();
  });
}

module.exports = { server, realdata, livePush, liveStore };
