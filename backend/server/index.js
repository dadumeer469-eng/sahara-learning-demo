'use strict';
// ===========================================================================
// SAHARA BACKEND — server for the sahara-frontend UI.
//
// *** VIRTUAL PLAY CREDITS ONLY. NO REAL MONEY. ***
// There are deliberately NO payment gateways, NO real deposit/withdraw,
// NO crypto rails and NO links to real betting services in this codebase.
// The "wallet" is an integer of fake credits in Firestore.
//
// FIRESTORE (Phase 3, 2 Dec 2026): durable records (users, bets/offers/
// pairs, transactions, commission, settlements, settings, audit log)
// live in the `sahara-exchange` Firestore project via server/firestore.js
// (Admin SDK). Live match data stays in RAM only (server/liveStore.js).
// Every money movement is a Firestore transaction (no negative balances,
// every balance change has a ledger row). Run: npm start (PORT, default
// 4000). Credentials: GOOGLE_APPLICATION_CREDENTIALS (service-account
// key file) or FIRESTORE_EMULATOR_HOST — the server refuses to start
// without one (fail-closed, see server/firestore.js).
// ===========================================================================
const http = require('node:http');
const crypto = require('node:crypto');
const {
  db, dbMode, newId, nowIso, pktDateString, createdDateFor,
  getDoc, getDocsByIds, queryRows, countRows,
  setDoc, addDoc, updateDoc, deleteDoc,
  runTx, txGet, txCreate, txSet, txAdd, txUpdate, txDelete,
  applyBalance, txApplyBalanceKnown, insertAudit,
  getUserById, getUserByEmail, listUsersByRole, listUsersByIds,
} = require('./firestore');
const {
  hashPassword, verifyPassword, signToken, verifyToken, verifyIdToken,
  JWT_SECRET_IS_DEFAULT,
} = require('./auth');
const { getSetting, getSettings, writeSetting, invalidateSettingsCache } = require('./settings');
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
const id = newId;

// ---------------------------------------------------------------- helpers
function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Scraper-Key, Idempotency-Key',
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

// TRANSITIONAL AUTH (Phase 3 — Option A/B/C still open, owner decision):
// Firebase ID tokens are tried first; the legacy scrypt + HS256 JWT is
// the fallback until users migrate. No user is migrated in Phase 3.
// The role/blocked state is ALWAYS re-read from the Firestore user doc
// (never trusted from a token), and a disabled Firebase Auth user still
// has valid tokens for up to 1h — so the blocked check reads the doc.
async function getUser(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const decoded = await verifyIdToken(header);
  if (decoded && decoded.uid) {
    let user = await getUserById(decoded.uid);
    if (!user && decoded.email) user = await getUserByEmail(decoded.email);
    if (user) return user;
  }
  const payload = verifyToken(header);
  if (!payload) return null;
  return getUserById(payload.sub);
}

async function requireUser(req, res) {
  const user = await getUser(req);
  if (!user) { send(res, 401, { error: 'Unauthorized — login required' }); return null; }
  // A blocked user's existing token stops working immediately.
  if (user.blocked) { send(res, 403, { error: 'This account has been blocked by the admin' }); return null; }
  // Kill-switch: a blocked AGENT freezes its whole downline instantly —
  // every player under it is refused, even though the player row itself
  // is not blocked. Enforced from the denormalised `ancestor_blocked`
  // field (maintained by the block/unblock fan-out below) — one field
  // read, no chain-walk per request.
  if (user.ancestor_blocked) {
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
async function requireStaff(req, res) {
  const user = await requireUser(req, res); if (!user) return null;
  if (user.role !== 'admin' && user.role !== 'agent') {
    send(res, 403, { error: 'Admin access required' }); return null;
  }
  return user;
}

// Admin guard: the role is read from the users table (server-side), never
// from the token payload or anything the client sends. Non-admins get 403.
async function requireAdmin(req, res) {
  const user = await requireUser(req, res); if (!user) return null;
  if (user.role !== 'admin') { send(res, 403, { error: 'Admin access required' }); return null; }
  return user;
}

// Money movement: ONE Firestore transaction (user doc + ledger row
// together, negative balance aborts). The caller's stale `user` row is
// NOT trusted — applyBalance re-reads the balance inside the txn.
async function changeBalance(user, amount, type, note, actorEmail) {
  return applyBalance(user.id, amount, type, note, actorEmail);
}


// Agent <-> own-downline-player transfer (owner rule, 2 Dec 2026
// 08:32 PKT): an agent moves demo credits with a player in its own
// downline ONLY, funded from the agent's OWN balance — the agent
// NEVER creates money. amount > 0: agent -> player (add);
// amount < 0: player -> agent (withdraw). Both legs use type
// 'agent_transfer' (NOT 'topup'/'deduct', so the issuance audit never
// counts a transfer as new money) with a shared transfer id in the
// notes, so the two ledger rows audit as one move. Order is
// fail-closed: the debit leg runs first, so a crash between the legs
// can only destroy money, never create it; if the credit leg throws,
// the debit is reversed best-effort and the error propagates.
// Returns the PLAYER's new balance. Callers must have already
// enforced scope (own downline player) and funding (agent balance
// covers an add; player balance covers a withdraw).
async function agentTransfer(staff, target, amount, transferId) {
  if (amount > 0) {
    // Add: debit the agent first, then credit the player.
    await changeBalance(staff, -amount, 'agent_transfer',
      `Agent transfer ${transferId}: ${amount} to player ${target.email} (funded from agent balance)`, staff.email);
    try {
      return await changeBalance(target, amount, 'agent_transfer',
        `Agent transfer ${transferId}: ${amount} from agent ${staff.email}`, staff.email);
    } catch (err) {
      try {
        await changeBalance(staff, amount, 'agent_transfer',
          `Agent transfer ${transferId}: reversal after failed player credit`, staff.email);
      } catch { /* keep original error */ }
      throw err;
    }
  }
  // Withdraw: debit the player first, then credit the agent.
  const playerBalance = await changeBalance(target, amount, 'agent_transfer',
    `Agent transfer ${transferId}: ${-amount} to agent ${staff.email} (withdrawal by agent)`, staff.email);
  try {
    await changeBalance(staff, -amount, 'agent_transfer',
      `Agent transfer ${transferId}: ${-amount} from player ${target.email}`, staff.email);
  } catch (err) {
    try {
      await changeBalance(target, -amount, 'agent_transfer',
        `Agent transfer ${transferId}: reversal after failed agent credit`, staff.email);
    } catch { /* keep original error */ }
    throw err;
  }
  return playerBalance;
}

// Audit log: best-effort, never throws — a logging failure must never
// break the admin action it records.
async function logAdmin(admin, action, detail) {
  await insertAudit(admin, action, detail);
}

// When an agent is blocked/unblocked, the denormalised ancestor_blocked
// flag on every user in its downline must move with it, so requireUser
// can enforce the freeze with a single field read. On unblock, each
// downline user is re-checked against its REMAINING ancestors (another
// blocked ancestor above still freezes it).
async function fanOutAncestorBlocked(target, blocked) {
  const ids = await agents.downlineIds(target.id);
  for (const uid of ids) {
    if (uid === target.id) continue;
    let value = blocked;
    if (!blocked) {
      const u = await getUserById(uid);
      if (u) {
        const frozen = await agents.blockedAncestor(u);
        value = Boolean(frozen && frozen.id !== u.id);
      } else { value = false; }
    }
    await updateDoc('users', uid, { ancestor_blocked: value });
  }
}

// ---- bet-lock (BE-B, 2 Dec 2026): lock transitions -------------------
// A transition is { matchKey, eventId, market, locked, reason,
// source, at }. Every real transition is (a) written to the
// market_lock_history audit table (best-effort, never throws into the
// bet/ingest path) and (b) broadcast to WebSocket clients as
// { type: 'market-lock', ... } — broadcastMarketLock is implemented by
// BE-A in server/livePush.js; the call is guarded so ingest/admin
// paths never crash when it is absent (this tree predates it).
// Firestore port (merge, 2 Dec 2026): fire-and-forget addDoc — the
// history write must never break the bet path, so it is never awaited.
function recordLockHistory(t) {
  addDoc('market_lock_history', {
    id: id('lock'), match_key: t.matchKey, event_id: t.eventId || null,
    market: t.market, action: t.locked ? 'lock' : 'unlock',
    reason: t.reason || null, source: t.source || null,
    created_at: t.at || nowIso(),
  }).catch(() => { /* history must never break the bet path */ });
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

// ---- LIVE STORE (in-memory live data — owner 1 Dec 2026) -------------
// Live match data (Crex fixtures/scores + scraped reference-site rates)
// lives ONLY here, in memory. NO live endpoint reads Firestore, and the
// Crex poller writes here, never to a live-data collection. A slow or
// dead Firestore can no longer stop the site from answering. Firestore
// keeps ONLY durable data (users, bets/offers/pairs, transactions,
// commission, settlements, settings, audit log) — written only on
// bet/account actions, never by background polling (SAVE-ONLY-ON-BET).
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
  // CHUNKED: the refresh plans the work but executes one offer per
  // setImmediate tick, so HTTP/WS keep flowing; end state is identical.
  // DISABLED BY DEFAULT (1 Dec 2026 ~10:40, live outage): resting bot
  // offers keep their last prices (the book thins, it does not empty)
  // and bet integrity is unaffected: user offers are still verified
  // against the CURRENT scraped snapshot and runMatching re-validates
  // the resting price, so a stale bot price can never fill. Re-enable
  // by setting SAHARA_BOT_REFRESH=1 — the durable fix is the async
  // Firestore refresh (one txn per offer, no blocking facade).
  onPoll: () => {
    if (process.env.SAHARA_BOT_REFRESH !== '1') return;
    exchange.refreshBotLiquidityChunked(db, liveStore, changeBalance)
      .catch((err) => console.error('[exchange] bot refresh failed:', err.message));
  },
  // BALL-BY-BALL LAG FIX (1 Dec 2026): the moment a poll sees a live
  // score/balls change, push it over the WebSocket so the market page
  // re-renders in ~1 s instead of waiting for its 30 s poll. `livePush`
  // is created below but this hook only ever fires after realdata.start(),
  // so the reference is live by then.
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

// Firestore has no server-side SUM/COUNT — admin aggregates are computed
// in JS over BOUNDED reads (demo scale; the old SQL aggregates read the
// same rows). Bounds match the old report limits (5000 rows max per
// collection per call) so one admin-panel cycle cannot run away.
const allUsers = () => queryRows('users', { limit: 5000 });
const allBets = () => queryRows('bets', { limit: 5000 });
const allPairs = () => queryRows('exchange_pairs', { limit: 5000 });
const allTxns = () => queryRows('transactions', { limit: 5000 });
const allOffers = () => queryRows('exchange_offers', { limit: 5000 });
const inScope = (ids, uid) => !ids || ids.includes(uid);

// ---------------------------------------------------------------- routes
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

// ---- health / info
route('GET', '/', (req, res) => send(res, 200, {
  name: 'sahara-learning-backend', virtualCreditsOnly: true,
  note: 'All balances are fake play credits. No real money, no payments.',
  dbMode,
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
  const user = await getUserByEmail(String(b.email || ''));
  if (!user || !verifyPassword(b.password || '', user.password_hash)) {
    return send(res, 401, { error: 'Invalid email or password' });
  }
  if (user.blocked) {
    return send(res, 403, { error: 'This account has been blocked by the admin' });
  }
  return send(res, 200, { accessToken: signToken(user), user: publicUser(user) });
});

route('GET', '/auth/me', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  return send(res, 200, { user: publicUser(user) });
});

route('POST', '/auth/logout', (req, res) => send(res, 200, { success: true, note: 'JWT is stateless; the frontend discards the token.' }));

// ---- profile (frontend: PUT /users/:id, POST /users/categories)
route('PUT', '/users/:userId', async (req, res, params) => {
  const user = await requireUser(req, res); if (!user) return;
  if (params.userId !== user.id) return send(res, 403, { error: 'Can only update your own profile' });
  const b = await readBody(req); // frontend sends multipart; accepts JSON fields, ignores uploads
  const fields = ['firstname', 'lastname', 'username', 'country'];
  const sets = {};
  for (const f of fields) if (typeof b[f] === 'string') sets[f] = b[f];
  if (Object.keys(sets).length) await updateDoc('users', user.id, sets);
  const fresh = await getUserById(user.id);
  return send(res, 200, { user: publicUser(fresh) });
});

route('POST', '/users/categories', (req, res) => send(res, 200, CATEGORIES));

// ---- wallet (VIRTUAL play credits only) + frontend transactions endpoint
route('GET', '/wallet', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  return send(res, 200, { balance: user.balance, currency: 'DEMO', virtual: true,
    note: 'Play credits only — not real money, cannot be withdrawn.' });
});

const myTransactions = async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const rows = await queryRows('transactions', {
    filters: [['userId', '==', user.id]], orderBy: ['createdAt', 'desc'],
  });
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
// (requireAdmin, server-side). The admin account is seeded by the
// Phase 7 seed script: admin@sahara.local — see ADMIN.md.
route('GET', '/admin/stats', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  // Agents see only their downline; master sees everything (null = all).
  const ids = await agents.visibleIds(staff);
  const users = (await allUsers()).filter((u) => !u.is_bot && inScope(ids, u.id));
  const bets = (await allBets()).filter((b) => inScope(ids, b.user_id));
  const topups = (await queryRows('transactions', {
    filters: [['type', '==', 'topup']], limit: 5000,
  })).filter((t) => inScope(ids, t.user_id));
  const openBets = bets.filter((b) => b.status === 'open').length;
  const settledBets = bets.filter((b) => b.status === 'won' || b.status === 'lost').length;
  const totalStaked = bets.reduce((s, b) => s + (b.stake || 0), 0);
  const totalTopup = topups.reduce((s, t) => s + (t.amount || 0), 0);
  const totalBalance = users.reduce((s, u) => s + (u.balance || 0), 0);
  const eventCounts = { live: 0, upcoming: 0, finished: 0 };
  for (const ev of liveStore.allEvents()) {
    if (ev.status in eventCounts) eventCounts[ev.status] += 1;
  }
  return send(res, 200, {
    users: users.length, openBets, settledBets, totalStaked, totalTopup, totalBalance,
    events: eventCounts, poller: realdata.status(),
    currency: 'DEMO', virtual: true,
  });
});

route('GET', '/admin/users', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  // Internal exchange liquidity bots (is_bot) are not people — excluded.
  const ids = await agents.visibleIds(staff);
  const rows = (await allUsers())
    .filter((u) => !u.is_bot && inScope(ids, u.id))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const parents = await getDocsByIds('users', [...new Set(rows.map((u) => u.parent_id).filter(Boolean))]);
  const parentEmail = new Map(parents.map((p) => [p.id, p.email]));
  return send(res, 200, rows.map((u) => ({
    id: u.id, email: u.email, username: u.username,
    balance: u.balance, role: u.role, blocked: Boolean(u.blocked), createdAt: u.created_at,
    parentId: u.parent_id || null, parentEmail: parentEmail.get(u.parent_id) || null,
    creditLimit: u.credit_limit || 0, commissionPct: u.commission_pct || 0,
  })));
});

route('GET', '/admin/bets', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  // UNIFIED bet history (owner 1 Dec 2026): legacy bets + exchange
  // offers + matched pairs, each with the user, the RATE, stake,
  // status/winner and TIME + DATE — fancy included. The old version
  // read only the `bets` table, so a user with real matched exchange
  // bets showed "No bets yet". Date-wise, newest first, max 500.
  const rows = [];
  // SPEED FIX (1 Dec 2026): load the report bundle ONCE for the whole
  // response — the old code re-ran the per-event queries inside
  // matchSummaries AND listBetsForEvent for every event.
  const data = await adminReports.loadReportData();
  for (const s of await adminReports.matchSummaries(liveStore, ids, data)) {
    for (const b of await adminReports.listBetsForEvent(liveStore, s.eventId, ids, data)) {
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
// All of it from the durable Firestore collections (bets /
// exchange_offers / exchange_pairs) via server/adminReports.js; the
// mirror supplies only the match labels. Agents see only their
// downline (null = master).
route('GET', '/admin/matches', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  const data = await adminReports.loadReportData();
  return send(res, 200, await adminReports.matchSummaries(liveStore, ids, data));
});

route('GET', '/admin/matches/:eventId', async (req, res, params) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  // LOW-LOAD: per-event bundle — only this match's rows + its users.
  const data = await adminReports.loadReportDataForEvent(String(params.eventId || ''));
  return send(res, 200, await adminReports.matchReport(liveStore, String(params.eventId || ''), ids, data));
});

route('GET', '/admin/transactions', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  const rows = (await queryRows('transactions', { orderBy: ['createdAt', 'desc'], limit: 500 }))
    .filter((t) => inScope(ids, t.user_id));
  const users = await getDocsByIds('users', [...new Set(rows.map((t) => t.user_id).filter(Boolean))]);
  const emailById = new Map(users.map((u) => [u.id, u.email]));
  const isBotById = new Map(users.map((u) => [u.id, Boolean(u.is_bot)]));
  return send(res, 200, rows
    .filter((t) => !isBotById.get(t.user_id))
    .map((r) => ({ ...txnRow(r), userEmail: emailById.get(r.user_id) || null })));
});

route('POST', '/admin/topup', async (req, res) => {
  // ADMIN-ONLY ISSUANCE (owner rule, 2 Dec 2026 07:50 PKT): demo money
  // is issued ONLY by the master admin. Agents cannot top up anyone —
  // the old agent branch (own downline, remaining-credit cap) is
  // REMOVED, not just narrowed. No user self-deposit exists anywhere.
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = await getUserById(String(b.userId || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.is_bot) return send(res, 400, { error: 'cannot top up internal bot accounts' });

  const amount = Math.floor(Number(b.amount));
  if (!amount || amount <= 0 || amount > 100000) {
    return send(res, 400, { error: 'amount must be 1..100000 credits' });
  }
  const balance = await changeBalance(target, amount, 'topup', `Admin top-up of play credits by ${admin.email} (no real payment)`, admin.email);
  await logAdmin(admin, 'topup', `${target.email} +${amount}`);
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
route('GET', '/admin/topup-requests', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const status = queryParams(req).get('status');
  const rows = (await queryRows('topup_requests', { orderBy: ['createdAt', 'desc'] }))
    .filter((r) => !(status === 'pending' || status === 'approved' || status === 'rejected') || r.status === status);
  const userIds = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
  const users = await getDocsByIds('users', userIds);
  const byId = new Map(users.map((u) => [u.id, u]));
  const parentIds = [...new Set(users.map((u) => u.parent_id).filter(Boolean))];
  const parents = await getDocsByIds('users', parentIds);
  const parentById = new Map(parents.map((p) => [p.id, p]));
  return send(res, 200, rows.map((r) => {
    const u = byId.get(r.user_id);
    const agent = u && u.parent_id ? parentById.get(u.parent_id) : null;
    return topupRequestRow({ ...r, agent_email: agent ? agent.email : null }, u ? u.email : null);
  }));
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
  if (await getUserByEmail(email)) {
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
    parent = await getUserById(String(b.parentId));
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
  const ceiling = await getSetting('commission_ceiling');
  if (role === 'agent') {
    if (commissionPct > ceiling) {
      return send(res, 400, { error: `agent commission cannot exceed the ${ceiling}% ceiling` });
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
  // A player's initial balance is credit from the parent — it must fit
  // the parent's remaining credit (master admin is uncapped).
  if (role === 'user' && initialBalance > 0 && !agents.isMaster(parent)) {
    if (initialBalance > (await agents.remainingCredit(parent))) {
      return send(res, 400, { error: 'initial balance exceeds the parent agent remaining credit' });
    }
  }
  const userId = id('user');
  const createdAt = nowIso();
  // One transaction: the user doc (balance = initialBalance) + the
  // bonus ledger row (amount = initialBalance, balance_after =
  // initialBalance) — the old code wrote both in one synchronous
  // block; the txn keeps them atomic here too.
  await runTx(async (tx) => {
    txCreate(tx, 'users', userId, {
      id: userId, email, username: name || String(email).split('@')[0],
      firstname: name, lastname: '', country: '', currency: 'DEMO',
      password_hash: hashPassword(password),
      balance: initialBalance, role, parent_id: parent.id, parent_email: parent.email || null,
      credit_limit: creditLimit, commission_pct: commissionPct,
      blocked: false, ancestor_blocked: Boolean(parent.blocked || parent.ancestor_blocked),
      is_bot: false, max_stake: null, max_win: null, vip: false, tag: null,
      free_bonus: 0, created_at: createdAt, created_date: createdDateFor(createdAt),
    });
    if (initialBalance > 0) {
      txAdd(tx, 'transactions', {
        user_id: userId, user_email: email, type: 'bonus', amount: initialBalance,
        balance_after: initialBalance, note: 'Initial play credits set by admin',
        created_at: createdAt, created_date: createdDateFor(createdAt),
      });
    }
  });
  await logAdmin(caller, role === 'agent' ? 'agent.create' : 'user.create',
    `${email} (role ${role}, parent ${parent.email}, initial ${initialBalance})`);
  const fresh = await getUserById(userId);
  return send(res, 201, { user: publicUser(fresh) });
}

route('POST', '/admin/users', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  return createAccountRoute(req, res, staff);
});

// PATCH /admin/users/:id/block — toggle the blocked flag. The admin
// account and the internal exchange bots can never be blocked.
route('PATCH', '/admin/users/:id/block', async (req, res, params) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  if (typeof b.blocked !== 'boolean') {
    return send(res, 400, { error: 'blocked must be a boolean' });
  }
  const target = await getUserById(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be blocked' });
  }
  // Agents block only players in their own downline (never another
  // agent, never a sibling branch). Blocking an agent freezes its whole
  // downline — see requireUser's blocked-ancestor check.
  if (!agents.isMaster(staff) && !(await agents.isInDownline(staff, target.id))) {
    return send(res, 403, { error: 'you can only block accounts in your own downline' });
  }
  if (!agents.isMaster(staff) && target.role === 'agent') {
    return send(res, 403, { error: 'agents cannot block other agents' });
  }
  await updateDoc('users', target.id, { blocked: b.blocked });
  // Fan-out the denormalised ancestor_blocked flag to the whole
  // downline, so the freeze takes effect on the next request.
  await fanOutAncestorBlocked(target, b.blocked);
  await logAdmin(staff, b.blocked ? 'user.block' : 'user.unblock', target.email);
  const fresh = await getUserById(target.id);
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
  const staff = await requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount <= 0) {
    return send(res, 400, { error: 'amount must be a positive integer number of credits' });
  }
  const target = await getUserById(String(b.userId || ''));
  if (!target) return send(res, 400, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 400, { error: 'cannot deduct from the admin account or internal bot accounts' });
  }
  if (!agents.isMaster(staff) && (target.role !== 'user' || !(await agents.isInDownline(staff, target.id)))) {
    await logAdmin(staff, 'deduct.denied', `${staff.email} tried to deduct ${amount} from ${target.email} — not a player in own downline`);
    return send(res, 403, { error: 'you can only deduct from players in your own downline' });
  }
  if (amount > target.balance) {
    return send(res, 400, { error: 'amount exceeds the user balance — balance cannot go below 0' });
  }
  let balance; let agentBalance;
  if (!agents.isMaster(staff)) {
    // Agent withdrawal: player -> agent transfer (agent balance grows).
    balance = await agentTransfer(staff, target, -amount, id('xfer'));
    const freshStaff = await getUserById(staff.id);
    agentBalance = freshStaff ? freshStaff.balance : undefined;
  } else {
    balance = await changeBalance(target, -amount, 'deduct', 'Admin deduction of play credits');
  }
  await logAdmin(staff, 'deduct', `${target.email} -${amount}`);
  return send(res, 200, {
    userId: target.id, email: target.email, balance, currency: 'DEMO', virtual: true,
    ...(agentBalance !== undefined ? { agentBalance } : {}),
  });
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
  const staff = await requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const target = await getUserById(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 400, { error: 'cannot adjust the admin account or internal bot accounts' });
  }
  const amount = b.amount;
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) {
    return send(res, 400, { error: 'amount must be a non-zero integer -1000000..1000000 credits' });
  }
  const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
  if (!agents.isMaster(staff)) {
    if (target.role !== 'user' || !(await agents.isInDownline(staff, target.id))) {
      await logAdmin(staff, amount > 0 ? 'user.credit.add.denied' : 'user.credit.withdraw.denied',
        `${staff.email} tried to ${amount > 0 ? `add ${amount} to` : `withdraw ${-amount} from`} ${target.email} — not a player in own downline`);
      return send(res, 403, { error: 'you can only adjust players in your own downline' });
    }
    // Agent adds are funded from the agent's OWN balance — an agent can
    // never create demo money. The check uses a FRESH staff read: the
    // route's `staff` row is from login time and may be stale.
    if (amount > 0 && amount > (await getUserById(staff.id)).balance) {
      return send(res, 400, { error: 'amount exceeds your balance — agents cannot create demo credits' });
    }
  } else if (target.role === 'agent' && amount > 0) {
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
    balance = await agentTransfer(staff, target, amount, id('xfer'));
    const freshStaff = await getUserById(staff.id);
    agentBalance = freshStaff ? freshStaff.balance : undefined;
  } else {
    balance = await changeBalance(target, amount, amount > 0 ? 'topup' : 'deduct',
      `Admin credit adjustment by ${staff.email}${reason ? `: ${reason}` : ''}`, staff.email);
  }
  await logAdmin(staff, amount > 0 ? 'user.credit.add' : 'user.credit.withdraw',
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
  const staff = await requireStaff(req, res); if (!staff) return;
  await readBody(req);
  const target = await getUserById(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'the admin account and internal bot accounts cannot be deleted' });
  }
  if (!agents.isMaster(staff) && (target.role !== 'user' || !(await agents.isInDownline(staff, target.id)))) {
    return send(res, 403, { error: 'you can only delete players in your own downline' });
  }
  // Delete only with no open bets and no balance (research §5/§13).
  // For an agent, the whole downline must be empty and flat.
  const scopeIds = target.role === 'agent' ? await agents.downlineIds(target.id) : [target.id];
  if (target.balance > 0) {
    return send(res, 400, { error: 'cannot delete an account with a remaining balance — deduct it first' });
  }
  const bets = await allBets();
  const openBets = bets.filter((b) => scopeIds.includes(b.user_id) && (b.status === 'open' || b.status === 'pending')).length;
  if (openBets > 0) {
    return send(res, 400, { error: 'cannot delete a user with open bets' });
  }
  // Open exchange exposure: resting unmatched offers (escrow still held)
  // or matched pairs not yet settled. Either blocks deletion.
  const offers = await allOffers();
  const openOffers = offers.filter((o) => scopeIds.includes(o.user_id)
    && (o.status === 'open' || o.status === 'partially_matched' || o.escrow_held > 0)).length;
  const pairs = await allPairs();
  const openPairs = pairs.filter((p) => (scopeIds.includes(p.backer_id) || scopeIds.includes(p.layer_id))
    && p.status === 'open').length;
  if (openOffers > 0 || openPairs > 0) {
    return send(res, 400, { error: 'cannot delete a user with open exchange offers or matched pairs' });
  }
  // An agent with players still under it cannot be deleted — the
  // downline must be removed (or moved) first.
  if (target.role === 'agent') {
    const kids = (await queryRows('users', { filters: [['parentId', '==', target.id]] })).length;
    if (kids > 0) {
      return send(res, 400, { error: 'cannot delete an agent that still has players — delete or move them first' });
    }
  }
  await deleteDoc('users', target.id);
  await logAdmin(staff, 'user.delete', target.email);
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
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = await getUserById(String(params.id || ''));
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
  const ceiling = await getSetting('commission_ceiling');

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
    if (creditLimit > (await agents.remainingCredit(admin))) {
      return send(res, 400, { error: 'credit limit exceeds the parent remaining credit' });
    }
    await updateDoc('users', target.id, {
      role: 'agent', parent_id: admin.id, commission_pct: commissionPct, credit_limit: creditLimit,
    });
    await logAdmin(admin, 'user.role.promote',
      `${target.email} ${oldRole} -> agent (parent ${admin.email}, commission ${commissionPct}%, credit limit ${creditLimit})`);
    const fresh = await getUserById(target.id);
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
    await updateDoc('users', target.id, {
      role: 'admin', parent_id: null, commission_pct: commissionPct, credit_limit: creditLimit,
    });
    await logAdmin(admin, 'user.role.promote', `${target.email} ${oldRole} -> master_admin (additional root admin)`);
    const fresh = await getUserById(target.id);
    return send(res, 200, {
      user: publicUser(fresh),
      note: 'Additional root admin created — this account now has full master-admin access.',
    });
  }

  // Demotion: agent -> player. Same guards as DELETE (research §5/§13):
  // no downline, no balance, no open bets, no open exchange exposure.
  const kids = (await queryRows('users', { filters: [['parentId', '==', target.id]] })).length;
  if (kids > 0) {
    return send(res, 400, { error: 'cannot demote an agent that still has players or agents under it — move or delete them first' });
  }
  if (target.balance > 0) {
    return send(res, 400, { error: 'cannot demote an agent with a remaining balance — withdraw it first' });
  }
  const scopeIds = await agents.downlineIds(target.id);
  const bets = await allBets();
  const openBets = bets.filter((bet) => scopeIds.includes(bet.user_id) && (bet.status === 'open' || bet.status === 'pending')).length;
  if (openBets > 0) {
    return send(res, 400, { error: 'cannot demote an agent with open bets' });
  }
  const offers = await allOffers();
  const openOffers = offers.filter((o) => scopeIds.includes(o.user_id)
    && (o.status === 'open' || o.status === 'partially_matched' || o.escrow_held > 0)).length;
  const pairs = await allPairs();
  const openPairs = pairs.filter((p) => (scopeIds.includes(p.backer_id) || scopeIds.includes(p.layer_id))
    && p.status === 'open').length;
  if (openOffers > 0 || openPairs > 0) {
    return send(res, 400, { error: 'cannot demote an agent with open exchange offers or matched pairs' });
  }
  await updateDoc('users', target.id, { role: 'user', commission_pct: 0, credit_limit: 0 });
  await logAdmin(admin, 'user.role.demote', `${target.email} agent -> player`);
  const fresh = await getUserById(target.id);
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
//      the topup_requests collection is left in place (harmless) for history.

// Public settings — the frontend reads limits/maintenance/announcement
// without logging in. Same shape as GET /admin/settings.
route('GET', '/api/settings', async (req, res) => send(res, 200, await getSettings()));
const promoRow = (r) => ({
  id: r.id, title: r.title, description: r.description || null,
  bonusAmount: r.bonus_amount, active: Boolean(r.active),
  createdAt: r.created_at, createdBy: r.created_by || null,
});

// GGR (bookmaker only): stakes minus wins. Ledger amounts are SIGNED
// (bet_stake is negative, bet_win positive), so stakes-minus-wins is
// -SUM(bet_stake) - SUM(bet_win). Computed in JS over the bounded
// transaction read (Firestore has no server-side SUM).
function ggrOf(txns) {
  let ggr = 0;
  for (const t of txns) {
    if (t.type === 'bet_stake') ggr -= t.amount;
    else if (t.type === 'bet_win') ggr -= t.amount;
  }
  return ggr;
}

route('GET', '/admin/overview', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  const users = (await allUsers()).filter((u) => !u.is_bot && inScope(ids, u.id));
  const bets = (await allBets()).filter((b) => inScope(ids, b.user_id));
  const pairs = (await allPairs()).filter((p) => inScope(ids, p.backer_id));
  const txns = (await allTxns()).filter((t) => inScope(ids, t.user_id));
  const today = pktDateString(new Date());
  const activeToday = new Set([
    ...bets.filter((b) => b.created_date === today).map((b) => b.user_id),
    ...txns.filter((t) => t.created_date === today).map((t) => t.user_id),
  ]).size;
  const turnover = bets.reduce((s, b) => s + (b.stake || 0), 0)
    + pairs.reduce((s, p) => s + (p.stake || 0), 0);
  const turnoverToday = bets.filter((b) => b.created_date === today).reduce((s, b) => s + (b.stake || 0), 0)
    + pairs.filter((p) => p.created_date === today).reduce((s, p) => s + (p.stake || 0), 0);
  const openBets = bets.filter((b) => b.status === 'open').length;
  const openExposure = bets.filter((b) => b.status === 'open')
    .reduce((s, b) => s + ((b.potential_return || 0) - (b.stake || 0)), 0)
    + pairs.filter((p) => p.status === 'open').reduce((s, p) => s + (p.liability || 0), 0);
  const ggr = ggrOf(txns);
  const ggrToday = ggrOf(txns.filter((t) => t.created_date === today));
  const eventCounts = { live: 0, upcoming: 0, finished: 0 };
  for (const ev of liveStore.allEvents()) {
    if (ev.status in eventCounts) eventCounts[ev.status] += 1;
  }
  const recentTxns = (await queryRows('transactions', { orderBy: ['createdAt', 'desc'], limit: 10 }))
    .filter((t) => inScope(ids, t.user_id));
  const txnUsers = await getDocsByIds('users', [...new Set(recentTxns.map((t) => t.user_id).filter(Boolean))]);
  const emailById = new Map(txnUsers.map((u) => [u.id, u.email]));
  const audits = agents.isMaster(staff)
    ? await queryRows('admin_audit_log', { orderBy: ['createdAt', 'desc'], limit: 10 })
    : await queryRows('admin_audit_log', {
      filters: [['adminId', '==', staff.id]], orderBy: ['createdAt', 'desc'], limit: 10,
    });
  const recentActivity = [
    ...recentTxns.map((t) => ({
      id: t.id, kind: 'txn',
      text: `${emailById.get(t.user_id) || 'unknown'}: ${t.type} ${t.amount}`,
      createdAt: t.created_at,
    })),
    ...audits.map((a) => ({
      id: a.id, kind: 'audit',
      text: `${a.admin_email || 'admin'}: ${a.action}${a.detail ? ` — ${a.detail}` : ''}`,
      createdAt: a.created_at,
    })),
  ].sort((x, y) => (x.createdAt < y.createdAt ? 1 : x.createdAt > y.createdAt ? -1 : 0)).slice(0, 10);
  return send(res, 200, {
    totalUsers: users.length, activeToday, turnover, turnoverToday, openBets, openExposure,
    ggr, ggrToday,
    liveEvents: eventCounts.live, upcomingEvents: eventCounts.upcoming, finishedEvents: eventCounts.finished,
    recentActivity,
  });
});

route('GET', '/admin/users/:id', async (req, res, params) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const target = await getUserById(String(params.id || ''));
  if (!target || target.is_bot) return send(res, 404, { error: 'user not found' });
  if (!agents.isMaster(staff) && !(await agents.isInDownline(staff, target.id))) {
    return send(res, 403, { error: 'this account is not in your downline' });
  }
  const parent = target.parent_id ? await getUserById(target.parent_id) : null;
  const targetWithParent = { ...target, parent_email: parent ? parent.email : null };
  // The bets list keeps the old shape; home/away/league come from the
  // live mirror only when the event is still listed (the old events
  // table join returned nulls ever since the 1 Dec live split, so the
  // fallback to event_id is the same output as before).
  const bets = (await queryRows('bets', {
    filters: [['userId', '==', target.id]], orderBy: ['createdAt', 'desc'], limit: 100,
  })).map((b) => {
    const ev = liveStore.getEvent(b.event_id);
    return { ...b, user_email: target.email, home: ev ? ev.home : null, away: ev ? ev.away : null, league: ev ? (ev.league || null) : null };
  });
  const txns = await queryRows('transactions', {
    filters: [['userId', '==', target.id]], orderBy: ['createdAt', 'desc'], limit: 100,
  });
  const openBets = bets.filter((b) => b.status === 'open');
  const exp = {
    openStake: openBets.reduce((s, b) => s + (b.stake || 0), 0),
    openBets: openBets.length,
    maxPayout: openBets.reduce((s, b) => s + (b.potential_return || 0), 0),
  };
  const escrowHeld = (await queryRows('exchange_offers', {
    filters: [['userId', '==', target.id], ['status', 'in', ['open', 'partially_matched']]],
  })).reduce((s, o) => s + (o.escrow_held || 0), 0);
  // LOW-LOAD: userMatchPL loads its own per-user bundle now (no full
  // loadReportData here — this view used to read ALL users + newest 500
  // bets/offers/pairs for one user's P/L).
  return send(res, 200, {
    user: adminUserRow(targetWithParent),
    bets: bets.map(adminBetRow),
    // UNIFIED history (owner 1 Dec 2026): legacy bets + exchange offers
    // + matched pairs, each with the user, the RATE, stake, status and
    // TIME + DATE (fancy included) — the old `bets` list above reads
    // only the legacy table. Plus per-match P/L for this user.
    betHistory: await adminReports.unifiedHistoryForUser(liveStore, target.id),
    matchPL: await adminReports.userMatchPL(liveStore, target.id),
    transactions: txns.map(txnRow),
    exposure: { openStake: exp.openStake, openBets: exp.openBets, maxPayout: exp.maxPayout, escrowHeld },
  });
});

route('PATCH', '/admin/users/:id/limits', async (req, res, params) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const b = await readBody(req);
  const target = await getUserById(String(params.id || ''));
  if (!target) return send(res, 404, { error: 'user not found' });
  if (target.role === 'admin' || target.is_bot) {
    return send(res, 403, { error: 'limits cannot be set on the admin account or internal bot accounts' });
  }
  if (!agents.isMaster(staff) && (target.role !== 'user' || !(await agents.isInDownline(staff, target.id)))) {
    return send(res, 403, { error: 'you can only set limits for players in your own downline' });
  }
  const sets = {};
  if ('maxStake' in b) {
    const v = b.maxStake;
    if (v !== null && (!Number.isInteger(v) || (v !== 0 && (v < 1 || v > 1000000)))) {
      return send(res, 400, { error: 'maxStake must be null, 0 (no limit) or an integer 1..1000000' });
    }
    sets.max_stake = v === null || v === 0 ? null : v;
  }
  if ('maxWin' in b) {
    const v = b.maxWin;
    if (v !== null && (!Number.isInteger(v) || (v !== 0 && (v < 1 || v > 10000000)))) {
      return send(res, 400, { error: 'maxWin must be null, 0 (no limit) or an integer 1..10000000' });
    }
    sets.max_win = v === null || v === 0 ? null : v;
  }
  if ('vip' in b) {
    if (typeof b.vip !== 'boolean') return send(res, 400, { error: 'vip must be a boolean' });
    sets.vip = b.vip;
  }
  if ('tag' in b) {
    const v = b.tag;
    if (v !== null && (typeof v !== 'string' || v.length > 30)) {
      return send(res, 400, { error: 'tag must be null or a string of at most 30 characters' });
    }
    sets.tag = v;
  }
  if (!Object.keys(sets).length) return send(res, 400, { error: 'nothing to update — send maxStake, maxWin, vip or tag' });
  await updateDoc('users', target.id, sets);
  const fresh = await getUserById(target.id);
  await logAdmin(staff, 'user.limits', `${fresh.email} maxStake=${fresh.max_stake ?? 'none'} maxWin=${fresh.max_win ?? 'none'} vip=${Boolean(fresh.vip)} tag=${fresh.tag ?? ''}`);
  return send(res, 200, { user: adminUserRow(fresh) });
});

route('POST', '/admin/bets/:id/void', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (!reason || reason.length > 200) {
    return send(res, 400, { error: 'reason is required (1..200 characters)' });
  }
  const bet = await getDoc('bets', String(params.id || ''));
  if (!bet) return send(res, 404, { error: 'bet not found' });
  if (bet.status !== 'open') {
    return send(res, 400, { error: `only open bets can be voided (this bet is ${bet.status})` });
  }
  // Status change + refund in ONE transaction — a crash between them
  // can no longer leave a bet voided without its refund (or vice versa).
  const settled = await runTx(async (tx) => {
    const fresh = await txGet(tx, 'bets', bet.id);
    if (!fresh || fresh.status !== 'open') return false;
    // Reads before writes (Firestore forbids reads-after-writes).
    const owner = await txGet(tx, 'users', fresh.user_id);
    txUpdate(tx, 'bets', fresh.id, { status: 'void', settled_at: nowIso() });
    if (owner) {
      await txApplyBalanceKnown(tx, owner, fresh.stake, 'refund', `Bet ${fresh.id} voided by admin: ${reason}`);
    }
    return true;
  });
  if (!settled) return send(res, 400, { error: 'bet is no longer open' });
  const fresh = await getDoc('bets', bet.id);
  await logAdmin(admin, 'bet.void', `${bet.id} refunded ${bet.stake} — ${reason}`);
  return send(res, 200, { bet: betRow(fresh), refunded: bet.stake });
});

route('GET', '/admin/events', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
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
  const admin = await requireAdmin(req, res); if (!admin) return;
  await readBody(req);
  const ev = liveStore.getEvent(String(params.id || ''));
  if (!ev) return send(res, 404, { error: 'event not found' });
  // The override lives on the mirror entry (never a Firestore row) and is
  // re-applied on every poll rebuild, so a suspension is never silently
  // overwritten by the next Crex tick.
  const updated = liveStore.setMarketStatus(ev.id, params.marketName, toStatus);
  if (!updated) return send(res, 404, { error: 'market not found for this event' });
await logAdmin(admin, toStatus === 'suspended' ? 'market.suspend' : 'market.resume', `${ev.id} / ${params.marketName}`);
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
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const ev = liveStore.getEvent(String(params.id || ''));
  if (!ev || !ev.id.startsWith('cbz-')) return send(res, 404, { error: 'event not found' });
  if (ev.status === 'finished') return send(res, 400, { error: 'event already finished' });
  if (b.void === true) {
    const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
    const settled = await settleEventVoid(db, changeBalance, ev, { reason });
    liveStore.markFinished(ev.id, { winner: null, void: true, reason });
    await logAdmin(admin, 'event.settle.void', `${ev.id} — ${reason || 'no result'}`);
    return send(res, 200, { eventId: ev.id, settledBets: settled });
  }
  const winner = typeof b.winner === 'string' ? b.winner.trim() : '';
  if (!winner) return send(res, 400, { error: 'winner is required (or void: true)' });
  const homeScore = Number.isFinite(Number(b.homeScore)) ? Number(b.homeScore) : undefined;
  const awayScore = Number.isFinite(Number(b.awayScore)) ? Number(b.awayScore) : undefined;
  const settled = await settleEvent(db, changeBalance, ev, winner, { homeScore, awayScore, winner });
  liveStore.markFinished(ev.id, { homeScore, awayScore, winner });
  await logAdmin(admin, 'event.settle', `${ev.id} winner=${winner}`);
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
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const ev = liveStore.getEvent(String(params.id || ''));
  if (!ev || !ev.id.startsWith('cbz-')) return send(res, 404, { error: 'event not found' });
  if (ev.status !== 'finished') return send(res, 400, { error: 'only a finished event can be corrected' });
  try {
    if (b.void === true) {
      const reason = typeof b.reason === 'string' ? b.reason.slice(0, 200) : '';
      const settled = await settleEventVoid(db, changeBalance, ev, { reason });
      liveStore.markFinished(ev.id, { winner: null, void: true, reason });
      await logAdmin(admin, 'event.correct.void', `${ev.id} — ${reason || 'no result'}`);
      return send(res, 200, { eventId: ev.id, corrected: settled > 0, settledBets: settled });
    }
    const winner = typeof b.winner === 'string' ? b.winner.trim() : '';
    if (!winner) return send(res, 400, { error: 'winner is required (or void: true)' });
    const settled = await settleEvent(db, changeBalance, ev, winner, { winner });
    liveStore.markFinished(ev.id, { winner });
    await logAdmin(admin, 'event.correct', `${ev.id} corrected winner=${winner}`);
    return send(res, 200, { eventId: ev.id, winner, corrected: settled > 0, settledBets: settled });
  } catch (err) {
    return send(res, 400, { error: err.message || 'correction failed' });
  }
});

route('GET', '/admin/exposure', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  // LOW-LOAD: only OPEN rows are ever used below — filter server-side
  // instead of loading every bet/pair in history and discarding the
  // settled ones in JS. Single-field equality, no composite index.
  const bets = (await queryRows('bets', { filters: [['status', '==', 'open']] }))
    .filter((b) => inScope(ids, b.user_id));
  const pairs = (await queryRows('exchange_pairs', { filters: [['status', '==', 'open']] }))
    .filter((p) => inScope(ids, p.backer_id));
  const users = await getDocsByIds('users', [...new Set([
    ...bets.map((b) => b.user_id), ...pairs.map((p) => p.backer_id), ...pairs.map((p) => p.layer_id),
  ].filter(Boolean))]);
  const userById = new Map(users.map((u) => [u.id, u]));
  const events = liveStore.allEvents();
  const perEvent = events.map((ev) => {
    const evBets = bets.filter((b) => b.event_id === ev.id);
    const evPairs = pairs.filter((p) => p.event_id === ev.id);
    const maxPayout = evBets.reduce((s, b) => s + ((b.potential_return || 0) - (b.stake || 0)), 0);
    const pairLiability = evPairs.reduce((s, p) => s + (p.liability || 0), 0);
    return {
      eventId: ev.id, label: `${ev.home} vs ${ev.away}`, league: ev.league || null,
      status: ev.status, openBets: evBets.length,
      staked: evBets.reduce((s, b) => s + (b.stake || 0), 0),
      maxPayout, pairLiability,
      exposure: maxPayout + pairLiability,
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
  for (const b of bets) {
    const u = userById.get(b.user_id);
    if (u && !u.is_bot) add(u.email, b.stake, (b.potential_return || 0) - (b.stake || 0));
  }
  for (const p of pairs) {
    const backer = userById.get(p.backer_id);
    const layer = userById.get(p.layer_id);
    if (backer && !backer.is_bot) add(backer.email, p.stake, p.liability);
    // The layer side is only counted when the layer is in the viewer's
    // downline (an agent must never see another branch's exposure).
    if (layer && !layer.is_bot && (!ids || ids.includes(p.layer_id))) add(layer.email, p.liability, p.stake);
  }
  const topBackers = [...backers.values()].sort((a, b) => b.openStake - a.openStake).slice(0, 10);
  return send(res, 200, {
    totalExposure: perEvent.reduce((s, e) => s + e.exposure, 0),
    perEvent, topBackers,
  });
});

route('GET', '/admin/promotions', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const rows = await queryRows('promotions', { orderBy: ['createdAt', 'desc'] });
  return send(res, 200, rows.map(promoRow));
});

route('POST', '/admin/promotions', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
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
  const promoId = id('promo');
  const createdAt = nowIso();
  await setDoc('promotions', promoId, {
    id: promoId, title, description: typeof b.description === 'string' ? b.description : null,
    bonus_amount: b.bonusAmount, active: true, created_at: createdAt, created_by: admin.email,
  });
  await logAdmin(admin, 'promo.create', `${title} bonus ${b.bonusAmount}`);
  const promo = await getDoc('promotions', promoId);
  return send(res, 201, { promotion: promoRow(promo) });
});

route('PATCH', '/admin/promotions/:id', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  if (typeof b.active !== 'boolean') {
    return send(res, 400, { error: 'active must be a boolean' });
  }
  const promo = await getDoc('promotions', String(params.id || ''));
  if (!promo) return send(res, 404, { error: 'promotion not found' });
  await updateDoc('promotions', promo.id, { active: b.active });
  const fresh = await getDoc('promotions', promo.id);
  await logAdmin(admin, 'promo.update', `${fresh.title} active=${b.active}`);
  return send(res, 200, { promotion: promoRow(fresh) });
});

route('POST', '/admin/promotions/:id/grant', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const promo = await getDoc('promotions', String(params.id || ''));
  if (!promo) return send(res, 404, { error: 'promotion not found' });
  if (!promo.active) return send(res, 400, { error: 'promotion is not active' });
  const target = await getUserById(String(b.userId || ''));
  if (!target || target.is_bot || target.role === 'admin') {
    return send(res, 400, { error: 'cannot grant a promotion to this user' });
  }
  const already = (await queryRows('promo_grants', {
    filters: [['promotionId', '==', promo.id], ['userId', '==', target.id]], limit: 1,
  }))[0];
  if (already) return send(res, 400, { error: 'this promotion was already granted to this user' });
  // Credit + grant record in ONE transaction — a crash can no longer
  // leave a bonus paid without its grant row (which would allow a
  // double grant on retry). A concurrent double-grant loses the
  // tx.create race and is reported as already-granted, not a 500.
  let balance;
  try {
    balance = await runTx(async (tx) => {
      const fresh = await txGet(tx, 'users', target.id);
      if (!fresh) throw new Error('user not found');
      const after = await txApplyBalanceKnown(tx, fresh, promo.bonus_amount, 'bonus', `Promo: ${promo.title} by ${admin.email}`, admin.email);
      txCreate(tx, 'promo_grants', `${promo.id}_${target.id}`, {
        promotion_id: promo.id, user_id: target.id, created_at: nowIso(),
      });
      return after;
    });
  } catch (err) {
    const msg = String((err && err.message) || '');
    const code = String((err && err.code) || '');
    if (code === '6' || code.includes('ALREADY_EXISTS') || msg.includes('ALREADY_EXISTS') || msg.includes('already exists')) {
      return send(res, 400, { error: 'this promotion was already granted to this user' });
    }
    throw err;
  }
  await logAdmin(admin, 'promo.grant', `${promo.title} -> ${target.email} +${promo.bonus_amount}`);
  return send(res, 200, { userId: target.id, email: target.email, balance });
});

route('GET', '/admin/reports', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const daysParam = Number(queryParams(req).get('days'));
  const days = daysParam === 7 || daysParam === 30 || daysParam === 90 ? daysParam : 30;
  const startDate = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const ids = await agents.visibleIds(staff);
  const daily = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    daily.push({ date: new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), turnover: 0, ggr: 0, bets: 0 });
  }
  const byDate = new Map(daily.map((d) => [d.date, d]));
  // LOW-LOAD: only rows on/after startDate are ever used below — filter
  // server-side instead of loading the whole history and discarding the
  // older rows in JS. Single-field range on createdDate (YYYY-MM-DD
  // string, same ordering as the old JS comparison); docs without
  // createdDate were already excluded by that comparison ('' >= date is
  // false). The type filter stays in JS: range + `in` would need a
  // composite index.
  const bets = (await queryRows('bets', { filters: [['createdDate', '>=', startDate]] }))
    .filter((b) => inScope(ids, b.user_id));
  const pairs = (await queryRows('exchange_pairs', { filters: [['createdDate', '>=', startDate]] }))
    .filter((p) => inScope(ids, p.backer_id));
  const txns = (await queryRows('transactions', { filters: [['createdDate', '>=', startDate]] }))
    .filter((t) => (t.type === 'bet_stake' || t.type === 'bet_win') && inScope(ids, t.user_id));
  for (const b of bets) {
    const row = byDate.get(b.created_date); if (row) { row.turnover += b.stake || 0; row.bets += 1; }
  }
  for (const p of pairs) {
    const row = byDate.get(p.created_date); if (row) row.turnover += p.stake || 0;
  }
  for (const t of txns) {
    const row = byDate.get(t.created_date);
    // Signed ledger amounts: bet_stake negative, bet_win positive —
    // GGR = stakes - wins = -SUM(amount).
    if (row) row.ggr -= t.amount || 0;
  }
  // Net uses signed ledger amounts (bet_stake negative, bet_win
  // positive), so net = SUM(bet_win) + SUM(bet_stake) = wins - stakes.
  const netByUser = new Map();
  for (const t of txns) {
    netByUser.set(t.user_id, (netByUser.get(t.user_id) || 0) + (t.amount || 0));
  }
  const users = await getDocsByIds('users', [...netByUser.keys()]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const nets = [...netByUser.entries()]
    .filter(([uid]) => { const u = byId.get(uid); return u && !u.is_bot; })
    .map(([uid, net]) => ({ email: byId.get(uid).email, net }));
  const topWinners = nets.filter((r) => r.net > 0).sort((a, b) => b.net - a.net).slice(0, 10);
  const topLosers = nets.filter((r) => r.net < 0).sort((a, b) => a.net - b.net).slice(0, 10);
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

route('GET', '/admin/settings', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  return send(res, 200, await getSettings());
});

route('POST', '/admin/settings', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const key = String(b.key || '');
  if (!(key in SETTING_VALIDATORS)) {
    return send(res, 400, { error: 'unknown setting key' });
  }
  if (!SETTING_VALIDATORS[key](b.value)) {
    return send(res, 400, { error: `invalid value for ${key}` });
  }
  const stored = key === 'maintenance_mode' || key === 'verify_paused'
    ? (b.value === true || b.value === 1 ? 1 : 0) : b.value;
  const newMin = key === 'min_stake' ? stored : await getSetting('min_stake');
  const newMax = key === 'max_stake' ? stored : await getSetting('max_stake');
  if (newMin > newMax) {
    return send(res, 400, { error: 'min_stake must be <= max_stake' });
  }
  await writeSetting(key, stored);
  await logAdmin(admin, 'settings.update', `${key}=${stored}`);
  return send(res, 200, { settings: await getSettings() });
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
const ledger = require('./ledger');
const commission = require('./commission');
route('GET', '/admin/ledger/reconcile', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  return send(res, 200, await ledger.reconcileLedger(db));
});
route('GET', '/admin/ledger/issuance', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const limit = Number(queryParams(req).get('limit'));
  return send(res, 200, await ledger.issuanceAudit(db, Number.isFinite(limit) ? limit : 100));
});
route('GET', '/admin/commission/overrides', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  return send(res, 200, await commission.listOverrides(db));
});
route('POST', '/admin/commission/overrides', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const scopeType = String(b.scopeType || '');
  const scopeId = String(b.scopeId || '');
  if (scopeType === 'user' && !(await getUserById(scopeId))) {
    return send(res, 404, { error: 'user not found' });
  }
  if (scopeType === 'market' && !['Match Winner', 'Fancy'].includes(scopeId)) {
    return send(res, 400, { error: "market override scopeId must be 'Match Winner' or 'Fancy'" });
  }
  try {
    const row = await commission.setOverride(db, scopeType, scopeId, Number(b.rate), admin.id);
    await logAdmin(admin, 'commission.override.set', `${scopeType}:${scopeId} = ${row.rate}%`);
    return send(res, 200, row);
  } catch (err) {
    return send(res, 400, { error: err.message });
  }
});
route('DELETE', '/admin/commission/overrides/:scopeType/:scopeId', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const removed = await commission.clearOverride(db, String(params.scopeType || ''), String(params.scopeId || ''));
  if (!removed) return send(res, 404, { error: 'override not found' });
  await logAdmin(admin, 'commission.override.clear', `${params.scopeType}:${params.scopeId}`);
  return send(res, 200, { removed: true });
});

route('GET', '/admin/audit-log', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const raw = Number(queryParams(req).get('limit'));
  const limit = Number.isFinite(raw) ? Math.min(500, Math.max(1, Math.floor(raw))) : 100;
  const rows = await queryRows('admin_audit_log', { orderBy: ['createdAt', 'desc'], limit });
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
route('GET', '/admin/me', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const parent = staff.parent_id ? await getUserById(staff.parent_id) : null;
  return send(res, 200, {
    id: staff.id, email: staff.email, username: staff.username, role: staff.role,
    parentId: staff.parent_id || null, parentEmail: parent ? parent.email : null,
    balance: staff.balance, creditLimit: staff.credit_limit || 0,
    commissionPct: staff.commission_pct || 0,
    remainingCredit: agents.isMaster(staff) ? null : await agents.remainingCredit(staff),
    blocked: Boolean(staff.blocked),
  });
});

// GET /admin/tree — the agent hierarchy as a nested tree (research §1/§2).
// Master sees the whole tree (roots = accounts with no parent, i.e. the
// master admins, with agents + their players nested below). An agent
// sees only its own subtree: itself + its players. Internal exchange
// bots (is_bot) are excluded. TreeNode = { id, email, username, role,
// balance, creditLimit, commissionPct, blocked, children }.
route('GET', '/admin/tree', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const rows = (await allUsers()).filter((u) => !u.is_bot)
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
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
route('GET', '/admin/agents', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = agents.isMaster(staff)
    ? await listUsersByRole('agent')
    : [staff]; // an agent sees only its own branch (itself)
  const out = [];
  for (const a of rows) {
    const s = await agents.agentStats(a, period);
    const ov = await agents.masterOverride(a, s.ggr);
    out.push({ ...s, masterOverride: ov.amount, masterRate: ov.masterRate });
  }
  return send(res, 200, out);
});

// POST /admin/agents — same account creation as POST /admin/users with
// role 'agent' forced (master only).
route('POST', '/admin/agents', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  return createAccountRoute(req, res, admin, { ...b, role: 'agent' });
});

route('GET', '/admin/agents/:id', async (req, res, params) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const target = await getUserById(String(params.id || ''));
  if (!target || target.role !== 'agent') return send(res, 404, { error: 'agent not found' });
  if (!agents.isMaster(staff) && staff.id !== target.id) {
    return send(res, 403, { error: 'agents can only view their own record' });
  }
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const stats = await agents.agentStats(target, period);
  const ids = await agents.downlineIds(target.id);
  const downline = await listUsersByIds(ids);
  const byId = new Map(downline.map((u) => [u.id, u]));
  const players = downline.filter((u) => (u.role || 'user') === 'user')
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .map((u) => adminUserRow({ ...u, parent_email: u.parent_id ? (byId.get(u.parent_id) || {}).email || null : null }));
  // LOW-LOAD: the bets list AND the open-exposure roll-up below used to
  // each load the whole bets history (2x allBets per call) — load once.
  const allBetsRows = await allBets();
  const bets = allBetsRows.filter((b) => ids.includes(b.user_id))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, 100)
    .map((b) => {
      const ev = liveStore.getEvent(b.event_id);
      return {
        ...betRow(b), userEmail: (byId.get(b.user_id) || {}).email || null,
        eventLabel: ev ? `${ev.home} vs ${ev.away}` : b.event_id,
        league: ev ? (ev.league || null) : null,
      };
    });
  const exposureByEvent = new Map();
  for (const b of allBetsRows.filter((b) => ids.includes(b.user_id) && b.status === 'open')) {
    const cur = exposureByEvent.get(b.event_id) || { openBets: 0, staked: 0, exposure: 0 };
    cur.openBets += 1; cur.staked += b.stake || 0;
    cur.exposure += (b.potential_return || 0) - (b.stake || 0);
    exposureByEvent.set(b.event_id, cur);
  }
  const exposurePerEvent = [...exposureByEvent.entries()].map(([eventId, e]) => {
    const ev = liveStore.getEvent(eventId);
    return {
      eventId, label: ev ? `${ev.home} vs ${ev.away}` : eventId,
      openBets: e.openBets, staked: e.staked, exposure: e.exposure,
    };
  });
  const ov = await agents.masterOverride(target, stats.ggr);
  return send(res, 200, {
    agent: { ...stats, masterOverride: ov.amount, masterRate: ov.masterRate },
    players, bets, exposurePerEvent,
    settlement: await computeSettlement(target, period),
  });
});

// Credit top-up / top-down for an agent (master only). Top-up moves
// credits from the master to the agent: the agent's balance grows but
// can never exceed its credit limit. Top-down pulls credits back.
route('POST', '/admin/agents/:id/credit', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = await getUserById(String(params.id || ''));
  if (!target || target.role !== 'agent') return send(res, 404, { error: 'agent not found' });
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
    const balance = await changeBalance(target, amount, 'agent_credit', `Agent credit top-up by ${admin.email}${reason ? `: ${reason}` : ''}`, admin.email);
    await logAdmin(admin, 'agent.credit.topup', `${target.email} +${amount}${reason ? ` — ${reason}` : ''}`);
    return send(res, 200, { agentId: target.id, email: target.email, balance });
  }
  if (amount > target.balance) {
    return send(res, 400, { error: 'top-down exceeds the agent balance' });
  }
  const balance = await changeBalance(target, -amount, 'agent_credit', `Agent credit top-down by ${admin.email}${reason ? `: ${reason}` : ''}`, admin.email);
  await logAdmin(admin, 'agent.credit.topdown', `${target.email} -${amount}${reason ? ` — ${reason}` : ''}`);
  return send(res, 200, { agentId: target.id, email: target.email, balance });
});

// Agent limits (master only): credit limit and commission %. Caps: a
// commission above the ceiling or above the master's own rate is
// refused; a credit limit below what the agent already extended is
// refused.
route('PATCH', '/admin/agents/:id/limits', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = await getUserById(String(params.id || ''));
  if (!target || target.role !== 'agent') return send(res, 404, { error: 'agent not found' });
  const sets = {};
  if ('creditLimit' in b) {
    const v = b.creditLimit;
    if (!Number.isInteger(v) || v < 0 || v > 10000000) {
      return send(res, 400, { error: 'creditLimit must be an integer 0..10000000' });
    }
    if (v < (await agents.creditUsed(target.id))) {
      return send(res, 400, { error: 'credit limit cannot go below the credit already extended' });
    }
    sets.credit_limit = v;
  }
  if ('commissionPct' in b) {
    const v = b.commissionPct;
    if (typeof v !== 'number' || v < 0 || v > 100) {
      return send(res, 400, { error: 'commissionPct must be a number 0..100' });
    }
    const ceiling = await getSetting('commission_ceiling');
    if (v > ceiling) {
      return send(res, 400, { error: `commission cannot exceed the ${ceiling}% ceiling` });
    }
    if (v > (admin.commission_pct || 0)) {
      return send(res, 400, { error: 'commission cannot exceed the master admin rate' });
    }
    sets.commission_pct = v;
  }
  if (!Object.keys(sets).length) return send(res, 400, { error: 'nothing to update — send creditLimit or commissionPct' });
  await updateDoc('users', target.id, sets);
  const fresh = await getUserById(target.id);
  await logAdmin(admin, 'agent.limits', `${fresh.email} creditLimit=${fresh.credit_limit} commissionPct=${fresh.commission_pct}`);
  return send(res, 200, { agent: await agents.agentStats(fresh) });
});

// ---- Players (scoped list; creation goes through POST /admin/users) ---
route('GET', '/admin/players', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  const rows = (await allUsers())
    .filter((u) => (u.role || 'user') === 'user' && !u.is_bot && inScope(ids, u.id))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  // LOW-LOAD: openByUser only ever counts OPEN bets — filter server-side
  // instead of loading the whole bets history. Single-field equality.
  const bets = await queryRows('bets', { filters: [['status', '==', 'open']] });
  const openByUser = new Map();
  for (const b of bets) {
    if (b.status !== 'open') continue;
    const cur = openByUser.get(b.user_id) || { n: 0, stake: 0, exposure: 0 };
    cur.n += 1; cur.stake += b.stake || 0; cur.exposure += (b.potential_return || 0) - (b.stake || 0);
    openByUser.set(b.user_id, cur);
  }
  const parents = await getDocsByIds('users', [...new Set(rows.map((u) => u.parent_id).filter(Boolean))]);
  const parentEmail = new Map(parents.map((p) => [p.id, p.email]));
  return send(res, 200, rows.map((u) => {
    const open = openByUser.get(u.id) || { n: 0, stake: 0, exposure: 0 };
    return { ...adminUserRow({ ...u, parent_email: parentEmail.get(u.parent_id) || null }), agentEmail: parentEmail.get(u.parent_id) || null, openBets: open.n, openStake: open.stake, openExposure: open.exposure };
  }));
});

// ---- Settlements & commission ------------------------------------------
// A weekly statement for one agent, computed live from settled bets
// (source of truth). commission = round(GGR × rate / 100) once, at the
// period total. balanceCarriedForward = previous stored period's carried
// forward + this period's commission (0 when nothing was stored yet).
async function computeSettlement(agent, period) {
  const ids = await agents.downlineIds(agent.id);
  const downline = await listUsersByIds(ids);
  const playerIds = downline.filter((u) => (u.role || 'user') === 'user').map((u) => u.id);
  const settled = await agents.settledStats(playerIds, period);
  const rate = agent.commission_pct || 0;
  const commission = Math.round(settled.ggr * rate / 100);
  const prevRows = await queryRows('settlements', {
    filters: [['agentId', '==', agent.id]], orderBy: ['period', 'desc'], limit: 10,
  });
  const prev = prevRows.find((r) => r.period < period);
  const carriedForward = (prev ? prev.balance_carried_forward : 0) + commission;
  const stored = await getDoc('settlements', `${agent.id}_${period}`);
  const ov = await agents.masterOverride(agent, settled.ggr);
  return {
    agentId: agent.id, agentEmail: agent.email, period,
    turnover: settled.turnover, ggr: settled.ggr, settledBets: settled.settledBets,
    rate, commission, balanceCarriedForward: carriedForward,
    masterOverride: ov.amount, masterRate: ov.masterRate,
    generated: Boolean(stored), generatedAt: stored ? stored.created_at : null,
  };
}

route('GET', '/admin/settlements', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = agents.isMaster(staff)
    ? await listUsersByRole('agent')
    : [staff]; // an agent sees only its own settlement
  const out = [];
  for (const a of rows) out.push(await computeSettlement(a, period));
  return send(res, 200, out);
});

route('GET', '/admin/settlements/:agentId', async (req, res, params) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const target = await getUserById(String(params.agentId || ''));
  if (!target || target.role !== 'agent') return send(res, 404, { error: 'agent not found' });
  if (!agents.isMaster(staff) && staff.id !== target.id) {
    return send(res, 403, { error: 'agents can only view their own settlement' });
  }
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const entries = (await queryRows('commission_entries', {
    filters: [['agentId', '==', target.id], ['period', '==', period]],
    orderBy: ['createdAt', 'asc'],
  })).map((r) => ({
    id: r.id, period: r.period, sourceBetId: r.source_bet_id || null,
    ggr: r.ggr, rate: r.rate, amount: r.amount, kind: r.kind,
    note: r.note || null, createdAt: r.created_at,
  }));
  return send(res, 200, { ...(await computeSettlement(target, period)), entries });
});

// Generate (post) a settlement: stores the statement and one commission
// ledger entry for the period. Idempotent — regenerating replaces the
// stored statement and its commission entry (reversals are kept: they
// are separate 'reversal' rows and are never deleted). The upsert +
// delete + insert happen in ONE transaction, so a crash can never leave
// a statement without its entry (or a duplicate entry).
route('POST', '/admin/settlements/:agentId/generate', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const target = await getUserById(String(params.agentId || ''));
  if (!target || target.role !== 'agent') return send(res, 404, { error: 'agent not found' });
  const period = typeof b.period === 'string' && agents.periodRange(b.period) ? b.period : agents.currentPeriod();
  const stmt = await computeSettlement(target, period);
  const existing = await queryRows('commission_entries', {
    filters: [['agentId', '==', target.id], ['period', '==', period], ['kind', '==', 'commission']],
  });
  const createdAt = nowIso();
  await runTx(async (tx) => {
    txSet(tx, 'settlements', `${target.id}_${period}`, {
      agent_id: target.id, period, turnover: stmt.turnover, ggr: stmt.ggr,
      rate: stmt.rate, commission: stmt.commission,
      balance_carried_forward: stmt.balanceCarriedForward, created_at: createdAt,
    });
    for (const e of existing) txDelete(tx, 'commission_entries', e.id);
    txAdd(tx, 'commission_entries', {
      agent_id: target.id, period, source_bet_id: null, ggr: stmt.ggr,
      rate: stmt.rate, amount: stmt.commission, kind: 'commission',
      note: `Weekly settlement ${period}`, created_at: createdAt,
    });
  });
  await logAdmin(admin, 'settlement.generate', `${target.email} ${period} turnover=${stmt.turnover} ggr=${stmt.ggr} commission=${stmt.commission}`);
  return send(res, 200, { ...(await computeSettlement(target, period)), entries: [] });
});

// CSV export of one agent's settlement (master or the agent itself).
route('GET', '/admin/settlements/:agentId/export', async (req, res, params) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const target = await getUserById(String(params.agentId || ''));
  if (!target || target.role !== 'agent') return send(res, 404, { error: 'agent not found' });
  if (!agents.isMaster(staff) && staff.id !== target.id) {
    return send(res, 403, { error: 'agents can only export their own settlement' });
  }
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const stmt = await computeSettlement(target, period);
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
route('GET', '/admin/risk', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  // Event labels/status come from the IN-MEMORY mirror (there is no
  // events collection — the 1 Dec 2026 split).
  const eventInfo = new Map(liveStore.allEvents().map((ev) => [ev.id, ev]));
  const labelOf = (id) => {
    const ev = eventInfo.get(id);
    return ev ? `${ev.home} vs ${ev.away}` : id;
  };
  const statusOf = (id) => eventInfo.get(id)?.status || null;
  const finishedIds = [...eventInfo.values()].filter((ev) => ev.status === 'finished').map((ev) => ev.id);
  // LOW-LOAD: only OPEN bets are used below — filter server-side (see
  // /admin/exposure). Single-field equality, no composite index.
  const openBets = (await queryRows('bets', { filters: [['status', '==', 'open']] }))
    .filter((b) => inScope(ids, b.user_id));
  const totalExposure = openBets.reduce((s, b) => s + ((b.potential_return || 0) - (b.stake || 0)), 0);
  const perEventMap = new Map();
  for (const b of openBets) {
    const cur = perEventMap.get(b.event_id) || { openBets: 0, staked: 0, exposure: 0 };
    cur.openBets += 1; cur.staked += b.stake || 0;
    cur.exposure += (b.potential_return || 0) - (b.stake || 0);
    perEventMap.set(b.event_id, cur);
  }
  const perEvent = [...perEventMap.entries()]
    .map(([eventId, e]) => ({
      eventId, label: labelOf(eventId),
      status: statusOf(eventId), openBets: e.openBets, staked: e.staked, exposure: e.exposure,
    }))
    .sort((a, b) => b.exposure - a.exposure);
  const perAgent = [];
  const agentList = agents.isMaster(staff) ? await listUsersByRole('agent') : [staff];
  for (const a of agentList) {
    const downIds = await agents.downlineIds(a.id);
    const open = await agents.openExposure(downIds);
    perAgent.push({ agentId: a.id, agentEmail: a.email, ...open });
  }
  const selMap = new Map();
  for (const b of openBets) {
    const key = [b.event_id, b.market, b.selection].join('\0');
    const cur = selMap.get(key) || {
      eventId: b.event_id, market: b.market, selection: b.selection,
      bets: 0, stake: 0, potentialPayout: 0, netExposure: 0,
    };
    cur.bets += 1; cur.stake += b.stake || 0;
    cur.potentialPayout += b.potential_return || 0;
    cur.netExposure += (b.potential_return || 0) - (b.stake || 0);
    selMap.set(key, cur);
  }
  const topSelections = [...selMap.values()]
    .sort((a, b) => b.stake - a.stake).slice(0, 20)
    .map((r) => ({ ...r, eventLabel: labelOf(r.eventId) }));
  const unsettledFinished = finishedIds.length
    ? [...perEventMap.entries()]
      .filter(([eventId]) => finishedIds.includes(eventId))
      .map(([eventId, e]) => ({
        eventId, label: labelOf(eventId),
        openBets: e.openBets, openStake: e.staked,
      }))
      .sort((a, b) => b.openStake - a.openStake)
    : [];
  const ceiling = await getSetting('liability_ceiling');
  return send(res, 200, {
    totalExposure, liabilityCeiling: ceiling,
    liabilityWarning: ceiling > 0 && totalExposure >= ceiling * 0.8,
    liabilityBreached: ceiling > 0 && totalExposure >= ceiling,
    perEvent, perAgent, topSelections, unsettledFinished,
  });
});

// ---- Dashboard: today's book (scoped) ----------------------------------
route('GET', '/admin/dashboard', async (req, res) => {
  const staff = await requireStaff(req, res); if (!staff) return;
  const ids = await agents.visibleIds(staff);
  const today = pktDateString(new Date());
  // Live/upcoming/finished event ids come from the IN-MEMORY mirror
  // (there is no events collection — the 1 Dec live split).
  const eventInfo = new Map(liveStore.allEvents().map((ev) => [ev.id, ev]));
  const idsFor = (status) => [...eventInfo.values()].filter((ev) => ev.status === status).map((ev) => ev.id);
  const liveIds = idsFor('live');
  const upcomingIds = idsFor('upcoming');
  const finishedIds = idsFor('finished');
  // LOW-LOAD: every figure below comes from OPEN bets (any date) or from
  // the last 7 days — never from the whole history. Two single-field
  // server-side queries, merged + deduped by id (a bet can be both open
  // AND recent): openBets, todayBets, trend (7d), topMarkets (7d),
  // topPlayers (today) and unsettledFinished (open) are all covered.
  // Txns likewise: only the last 7 days feed ggrToday + trend.
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const openBetRows = await queryRows('bets', { filters: [['status', '==', 'open']] });
  const recentBetRows = await queryRows('bets', { filters: [['createdDate', '>=', weekAgo]] });
  const betById = new Map();
  for (const b of [...openBetRows, ...recentBetRows]) betById.set(b.id, b);
  const bets = [...betById.values()].filter((b) => inScope(ids, b.user_id));
  const txns = (await queryRows('transactions', { filters: [['createdDate', '>=', weekAgo]] }))
    .filter((t) => inScope(ids, t.user_id));
  const todayBets = bets.filter((b) => b.created_date === today);
  const turnoverToday = todayBets.reduce((s, b) => s + (b.stake || 0), 0);
  const betsPlaced = todayBets.length;
  const openBets = bets.filter((b) => b.status === 'open');
  const potentialPayout = openBets.reduce((s, b) => s + (b.potential_return || 0), 0);
  const openLiability = openBets.reduce((s, b) => s + ((b.potential_return || 0) - (b.stake || 0)), 0);
  const liabilityLive = openBets.filter((b) => liveIds.includes(b.event_id))
    .reduce((s, b) => s + ((b.potential_return || 0) - (b.stake || 0)), 0);
  const liabilityPreMatch = openBets.filter((b) => upcomingIds.includes(b.event_id))
    .reduce((s, b) => s + ((b.potential_return || 0) - (b.stake || 0)), 0);
  const ggrToday = ggrOf(txns.filter((t) => t.created_date === today));
  const trend = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const dayBets = bets.filter((b) => b.created_date === d);
    trend.push({
      date: d,
      turnover: dayBets.reduce((s, b) => s + (b.stake || 0), 0),
      bets: dayBets.length,
      ggr: ggrOf(txns.filter((t) => t.created_date === d)),
    });
  }
  const marketMap = new Map();
  for (const b of bets.filter((b) => (b.created_date || '') >= weekAgo)) {
    const cur = marketMap.get(b.market) || { market: b.market, bets: 0, turnover: 0 };
    cur.bets += 1; cur.turnover += b.stake || 0;
    marketMap.set(b.market, cur);
  }
  const topMarkets = [...marketMap.values()].sort((a, b) => b.turnover - a.turnover).slice(0, 5);
  const playerMap = new Map();
  for (const b of todayBets) {
    const cur = playerMap.get(b.user_id) || { userId: b.user_id, bets: 0, turnover: 0 };
    cur.bets += 1; cur.turnover += b.stake || 0;
    playerMap.set(b.user_id, cur);
  }
  const playerUsers = await getDocsByIds('users', [...playerMap.keys()]);
  const emailById = new Map(playerUsers.map((u) => [u.id, u.email]));
  const topPlayers = [...playerMap.values()]
    .map((p) => ({ email: emailById.get(p.userId) || p.userId, bets: p.bets, turnover: p.turnover }))
    .sort((a, b) => b.turnover - a.turnover).slice(0, 5);
  const unsettledFinished = openBets.filter((b) => finishedIds.includes(b.event_id)).length;
  const agentList = agents.isMaster(staff) ? await listUsersByRole('agent') : [staff];
  const leaderboard = [];
  for (const a of agentList) {
    const s = await agents.agentStats(a);
    leaderboard.push({
      agentId: a.id, agentEmail: a.email, playersCount: s.playersCount,
      turnover: s.turnover, ggr: s.ggr, openExposure: s.openExposure,
      commissionEarned: s.commissionEarned,
    });
  }
  leaderboard.sort((x, y) => y.turnover - x.turnover);
  return send(res, 200, {
    turnoverToday, betsPlaced, potentialPayout, openLiability,
    liabilityLive, liabilityPreMatch, ggrToday,
    trend, topMarkets, topPlayers, unsettledFinished, leaderboard,
  });
});

// ---- Per-agent P&L report (master) --------------------------------------
route('GET', '/admin/reports/agents', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const period = queryParams(req).get('period') || agents.currentPeriod();
  const rows = await listUsersByRole('agent');
  const out = [];
  for (const a of rows) {
    const s = await agents.agentStats(a, period);
    const ov = await agents.masterOverride(a, s.ggr);
    out.push({
      agentId: a.id, agentEmail: a.email, period,
      playersCount: s.playersCount, turnover: s.turnover,
      settledTurnover: s.settledTurnover, ggr: s.ggr,
      commissionPct: s.commissionPct, commissionEarned: s.commissionEarned,
      masterOverride: ov.amount, openExposure: s.openExposure,
      balance: s.balance, creditLimit: s.creditLimit, creditUsed: s.creditUsed,
    });
  }
  return send(res, 200, out);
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
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const result = String(b.result || '').toLowerCase();
  if (!['won', 'lost', 'void'].includes(result)) {
    return send(res, 400, { error: 'result must be won, lost or void' });
  }
  const bet = await getDoc('bets', String(params.id || ''));
  if (!bet) return send(res, 404, { error: 'bet not found' });
  if (bet.status !== 'open') {
    return send(res, 400, { error: `only open bets can be settled manually (this bet is ${bet.status})` });
  }
  const status = result === 'void' ? 'void' : result;
  const paid = result === 'won' ? Math.round(bet.potential_return) : result === 'void' ? bet.stake : 0;
  // Status + payout in ONE transaction (guarded: only an `open` bet pays).
  const settled = await runTx(async (tx) => {
    const fresh = await txGet(tx, 'bets', bet.id);
    if (!fresh || fresh.status !== 'open') return false;
    // Reads before writes (Firestore forbids reads-after-writes).
    const owner = paid > 0 ? await txGet(tx, 'users', fresh.user_id) : null;
    txUpdate(tx, 'bets', fresh.id, { status, settled_at: nowIso() });
    if (owner) {
      await txApplyBalanceKnown(tx, owner, paid,
        result === 'won' ? 'bet_win' : 'refund',
        `Bet ${fresh.id} manually settled as ${result} by admin`);
    }
    return true;
  });
  if (!settled) return send(res, 400, { error: 'bet is no longer open' });
  await logAdmin(admin, 'bet.settle', `${bet.id} ${bet.status} -> ${status} paid=${paid}`);
  const fresh = await getDoc('bets', bet.id);
  return send(res, 200, { bet: betRow(fresh), paid });
});

route('POST', '/admin/bets/:id/correct', async (req, res, params) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const b = await readBody(req);
  const result = String(b.result || '').toLowerCase();
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 200) : '';
  if (!['won', 'lost', 'void'].includes(result)) {
    return send(res, 400, { error: 'result must be won, lost or void' });
  }
  if (!reason) return send(res, 400, { error: 'reason is required for a correction' });
  const bet = await getDoc('bets', String(params.id || ''));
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
  // Status + balance delta in ONE transaction (guarded: only the
  // expected old status can be corrected — a concurrent correction
  // loses the race and is reported instead of double-paying).
  // Ledger floor (Module 11): a correction can never take a balance
  // below zero — if the owner already spent the winnings, the admin
  // must deduct them first (fail-closed, 400, nothing half-applied).
  let floorBlocked = false;
  const corrected = await runTx(async (tx) => {
    const fresh = await txGet(tx, 'bets', bet.id);
    if (!fresh || fresh.status !== bet.status) return false;
    // Reads before writes (Firestore forbids reads-after-writes).
    const owner = delta !== 0 ? await txGet(tx, 'users', fresh.user_id) : null;
    if (owner && delta < 0 && -delta > (owner.balance || 0)) {
      floorBlocked = true;
      return false;
    }
    txUpdate(tx, 'bets', fresh.id, { status: newStatus, settled_at: nowIso() });
    if (owner) {
      await txApplyBalanceKnown(tx, owner, delta, 'correction',
        `Bet ${fresh.id} corrected ${fresh.status} -> ${newStatus} by admin: ${reason}`);
    }
    return true;
  });
  if (floorBlocked) return send(res, 400, { error: 'correction would take the balance below zero — deduct the spent winnings first' });
  if (!corrected) return send(res, 400, { error: 'bet result changed since it was read — re-check and retry' });
  // Reversing commission entries: only for agents whose settlement for
  // the original settlement week was already generated — otherwise the
  // live computation already reflects the correction.
  const period = bet.settled_at ? agents.isoWeek(new Date(bet.settled_at)) : agents.currentPeriod();
  const deltaGgr = betGgrContribution(newBet) - betGgrContribution(bet);
  if (deltaGgr !== 0) {
    const owner = await getUserById(bet.user_id);
    if (owner) {
      let cur = owner;
      const seen = new Set();
      while (cur && cur.parent_id && !seen.has(cur.id)) {
        seen.add(cur.id);
        const parent = await getUserById(cur.parent_id);
        if (!parent) break;
        if (parent.role === 'agent' || parent.role === 'admin') {
          const hasSettlement = await getDoc('settlements', `${parent.id}_${period}`);
          if (hasSettlement) {
            const rate = parent.role === 'admin'
              ? Math.max(0, (parent.commission_pct || 0) - (cur.commission_pct || 0))
              : (parent.commission_pct || 0);
            const amount = -Math.round(deltaGgr * rate / 100);
            if (amount !== 0) {
              await addDoc('commission_entries', {
                agent_id: parent.id, period, source_bet_id: bet.id, ggr: deltaGgr,
                rate, amount, kind: 'reversal',
                note: `Correction of bet ${bet.id}: ${reason}`, created_at: nowIso(),
              });
            }
          }
        }
        cur = parent;
        if (parent.role === 'admin') break;
      }
    }
  }
  await logAdmin(admin, 'bet.correct', `${bet.id} ${bet.status} -> ${newStatus} delta=${delta} — ${reason}`);
  const fresh = await getDoc('bets', bet.id);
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
  // from Firestore — a slow DB must never stop this endpoint answering.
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

route('GET', '/bets', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const rows = await queryRows('bets', {
    filters: [['userId', '==', user.id]], orderBy: ['createdAt', 'desc'],
  });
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
  const user = await requireUser(req, res); if (!user) return;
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
    const prior = await verifyService.findReplay(db, user.id, idemKey);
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
  const finishAudit = async (result, reasonCode, receipt, responseStatus, responseBody) => {
    const lat = latencyMs();
    verifyService.noteOutcome(result, lat, result === 'VERIFIED' && v
      ? { eventId: v.eventId, market: v.market, selection: v.selection, side: v.side, odds: v.odds }
      : { reasonCode, eventId: v ? v.eventId : null });
    const responseJson = responseBody != null ? JSON.stringify(responseBody) : null;
    if (claimRowId) {
      await verifyService.updateVerificationOutcome(db, claimRowId, result, reasonCode, lat, responseStatus, responseJson);
    } else if (v) {
      await verifyService.recordVerification(db, {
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
    v = await exchange.validateOfferInput(db, liveStore, user, b);
    // Then the fail-closed CBVS check (409s) — route layer. createOffer
    // re-verifies immediately before escrow (TOCTOU guard + bot path).
    await verifyService.verifyOffer(db, liveStore, v.ev, v.market, v.selection, v.side, v.odds);
    // Claim the idempotency key now that the request is valid (input
    // errors never claim a key, so a bad request can be retried).
    if (idemKey) {
      const claim = await verifyService.claimIdempotencyKey(db, user.id, idemKey, fingerprint, {
        eventId: v.eventId, market: v.market, selection: v.selection, side: v.side, odds: v.odds,
      });
      if (claim && claim.conflict) {
        return send(res, 409, { error: 'Duplicate request already in progress', code: 'IDEMPOTENCY_IN_FLIGHT' });
      }
      // A successful claim is the row id (string); a null claim means
      // the audit store is unavailable — proceed without a claim row.
      claimRowId = typeof claim === 'string' ? claim : null;
    }
    // 1-SECOND BET PLACEMENT (owner 1 Dec 2026, 05:45): the bet path
    // does ZERO live-path Firestore reads (event + scraped rate both
    // come from the in-memory store above); the only Firestore writes
    // left are the durable bet records themselves (offer + escrow +
    // pairs), which is what SAVE-ONLY-ON-BET requires. No slow poll,
    // no snapshot read.
    // INSTANT BET PLACEMENT (owner 2 Dec 2026, 07:22): route-placed
    // offers are filled instantly by the house when the book cannot
    // fill them, so they never rest unmatched. Liquidity bots call
    // createOffer directly WITHOUT instantFill — unchanged.
    const { offer, pairs, verification, balance, instantMatched } = await exchange.createOffer(db, liveStore, changeBalance, user, b, {
      skipAudit: true, instantFill: true, idempotencyKey: idemKey || null, requestFingerprint: fingerprint,
    });
    // LOW-LOAD: the balance comes from the placement transaction itself
    // (post-debit, post-refund) — no extra user-doc re-read after the tx.
    const body = {
      offer, matchedPairs: pairs.length, pairs, instantMatched: !!instantMatched,
      balance, currency: 'DEMO', virtual: true,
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
    await finishAudit('VERIFIED', null, verification, 201, body);
    return send(res, 201, body);
  } catch (err) {
    if (err instanceof exchange.HttpError) {
      const body = { error: err.message, ...(err.code ? { code: err.code } : {}) };
      if (verifyService.isVerificationCode(err.code)) {
        await finishAudit('REJECTED', err.code, null, err.status, body);
      }
      return send(res, err.status, body);
    }
    // Non-verification failure (500): release the claim so the key is
    // reusable — a crash must never permanently block a retry.
    if (claimRowId) {
      await verifyService.deleteVerificationRow(db, claimRowId);
    }
    throw err;
  }
});

// Per-selection profit/loss for the logged-in user (B-8): what the user
// stands to win/lose if each selection wins, computed server-side from
// open bookmaker bets + matched exchange pairs (at PAIR odds) +
// unmatched escrow reported separately. Optional ?eventId= filters to
// one event (the Market page). Never includes another user's data.
route('GET', '/exchange/positions', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const eventId = queryParams(req).get('eventId') || undefined;
  return send(res, 200, await exchange.positionsForUser(db, user.id, eventId, liveStore));
});

// Cash out (exchange-A, server/cashout.js): close (part of) an open
// matched pair leg by placing the opposite-side offer through the
// normal createOffer path (instantFill). Demo money only — the
// opposite offer's escrow comes out of the user's already
// admin-issued balance; there is NO deposit/top-up path here.
route('POST', '/exchange/cashout/quote', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  try {
    return send(res, 200, await cashout.quoteCashout(db, liveStore, user, b));
  } catch (err) {
    if (err instanceof exchange.HttpError) {
      return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    throw err;
  }
});

route('POST', '/exchange/cashout', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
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
    const response = await cashout.executeCashout(db, liveStore, changeBalance, user, b, idemKey);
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
route('GET', '/exchange/valuation', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const eventId = queryParams(req).get('eventId') || undefined;
  return send(res, 200, await valuation.recomputeValuation(db, liveStore, user.id, eventId));
});


route('GET', '/exchange/book/:eventId', async (req, res, params) => {
  if (!params.eventId.startsWith('cbz-')) {
    return send(res, 404, { error: 'event not found (exchange covers real matches only)' });
  }
  const ev = liveStore.getEvent(params.eventId);
  if (!ev) return send(res, 404, { error: 'event not found' });
  return send(res, 200, await exchange.bookForEvent(db, ev));
});

route('GET', '/exchange/my-offers', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  return send(res, 200, await exchange.listMyOffers(db, user.id, liveStore));
});

route('POST', '/exchange/cancel/:offerId', async (req, res, params) => {
  const user = await requireUser(req, res); if (!user) return;
  await readBody(req);
  try {
    const result = await exchange.cancelOffer(db, changeBalance, user, params.offerId);
    const fresh = await getUserById(user.id);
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
  const admin = await requireAdmin(req, res); if (!admin) return;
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
  const settled = await settleEvent(db, changeBalance, ev, winner, { homeScore, awayScore, winner });
  liveStore.markFinished(ev.id, { homeScore, awayScore, winner });
  await logAdmin(admin, 'demo.settle', { eventId: ev.id, winner, homeScore, awayScore });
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
// in-memory store (server/liveStore.js). NO Firestore write happens
// here — ingest is: validate → memory → broadcast → 200, in
// milliseconds. The fancy settle sweep runs ASYNC afterwards
// (setImmediate) and can never delay the response or the broadcast.
// Live rate snapshots are NEVER persisted (SAVE-ONLY-ON-BET).
// ---- CBVS admin endpoints (Slice 1, master admin only) -------------
// Central Bet Verification Service monitoring: health, audit log,
// pause/resume, and scraper feed status. All four routes are master
// admin only (requireAdmin, role 'admin'); agents get 403. Reads are
// cheap (in-memory metrics + indexed verification_log queries) and
// never touch the live snapshot path.
route('GET', '/admin/verify/health', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const m = verifyService.getMetrics();
  return send(res, 200, {
    ok: true,
    paused: await verifyService.verifyPaused(),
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

route('GET', '/admin/verify/logs', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const limit = Math.min(Math.max(parseInt(q.get('limit') || '50', 10) || 50, 1), 200);
  const offset = Math.max(parseInt(q.get('offset') || '0', 10) || 0, 0);
  const filters = [];
  const result = (q.get('result') || '').trim().toUpperCase();
  if (result === 'VERIFIED' || result === 'REJECTED' || result === 'PENDING') {
    filters.push(['result', '==', result]);
  }
  const reason = (q.get('reason') || '').trim().toUpperCase();
  if (reason) filters.push(['reasonCode', '==', reason]);
  const eventId = (q.get('eventId') || '').trim();
  if (eventId) filters.push(['eventId', '==', eventId]);
  const userId = (q.get('userId') || '').trim();
  if (userId) filters.push(['userId', '==', userId]);
  const total = await countRows('verification_log', { filters });
  const rows = await queryRows('verification_log', {
    filters, orderBy: ['createdAt', 'desc'], limit: limit + offset,
  });
  // Firestore has no OFFSET — fetch limit+offset rows and page in
  // memory (bounded by the limit; the log is an audit view, not a hot path).
  const page = rows.slice(offset, offset + limit);
  return send(res, 200, { ok: true, total, limit, offset, logs: page });
});

route('POST', '/admin/verify/suspend', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  await readBody(req).catch(() => null);
  await writeSetting('verify_paused', 1);
  await logAdmin(admin, 'verify.suspend', 'Verification paused — all offers 409 VERIFICATION_PAUSED');
  return send(res, 200, { ok: true, verifyPaused: true });
});

route('POST', '/admin/verify/resume', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  await readBody(req).catch(() => null);
  await writeSetting('verify_paused', 0);
  await logAdmin(admin, 'verify.resume', 'Verification resumed');
  return send(res, 200, { ok: true, verifyPaused: false });
});

route('GET', '/admin/verify/scraper', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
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
route('GET', '/admin/verify/source-health', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  sweepAndEmitLocks();
  return send(res, 200, { ok: true, ...sourceHealth.getSourceHealth(liveStore) });
});

route('GET', '/admin/verify/market-locks', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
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
route('GET', '/admin/exchange/overview', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  logAdmin(admin, 'exchange.overview', 'Exchange Ops overview read');
  return send(res, 200, { ok: true, ...(await adminExchange.exchangeOverview(db, liveStore)) });
});

route('GET', '/admin/exchange/exposure', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const by = (new URL(req.url, 'http://localhost').searchParams.get('by') || 'market').trim();
  const out = await adminExchange.exchangeExposure(db, liveStore, by);
  if (out.error) return send(res, 400, { error: out.error });
  logAdmin(admin, 'exchange.exposure', `Exposure read by=${by}`);
  return send(res, 200, { ok: true, ...out });
});

route('GET', '/admin/exchange/settlements', async (req, res) => {
  const admin = await requireAdmin(req, res); if (!admin) return;
  const status = (new URL(req.url, 'http://localhost').searchParams.get('status') || 'pending').trim();
  const out = await adminExchange.exchangeSettlements(db, liveStore, status);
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
  // MEMORY ONLY — no Firestore write on this path (see header above). The
  // snapshot lands in the store, is broadcast to every WebSocket
  // client FIRST, and only then does the fancy settle sweep run async.
  // A slow or dead Firestore can never make this push abort or time out.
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
  // ASYNC on purpose — a sweep failure (or a slow Firestore write) must
  // never delay the response or the broadcast above.
  setImmediate(() => {
    exchange.settleFancyFromSnapshot(db, liveStore, changeBalance, b)
      .catch((err) => console.error('[scraped-rates] fancy settle sweep failed:', err.message));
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
  const user = await requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  const value = Math.max(0, Math.floor(Number(b.value) || 0));
  await updateDoc('users', user.id, { free_bonus: value });
  return send(res, 200, { value, currency: 'DEMO', virtual: true });
});
route('GET', '/dashboard/getFreeBonus', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  return send(res, 200, { value: user.free_bonus, currency: 'DEMO', virtual: true });
});
route('POST', '/dashboard/favoriteSet', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
  const b = await readBody(req);
  // Model spec §2.4: favourites live in the `users/{userId}/favorites`
  // subcollection (doc ID = gameId), so the Security Rules inherit the
  // user-doc ownership check. No casino games exist any more (B-10),
  // so this is a no-op store; favoriteGet still returns [].
  await db.collection('users').doc(user.id).collection('favorites')
    .doc(String(b.gameId)).set({
      userId: user.id, gameId: String(b.gameId), createdAt: new Date(),
    }, { merge: true });
  return send(res, 200, { success: true });
});
route('POST', '/dashboard/favoriteGet', async (req, res) => {
  const user = await requireUser(req, res); if (!user) return;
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
// The welcome snapshot list comes from the in-memory store (never Firestore).
const livePush = attachLivePush(server, () => liveStore.latestSnapshots());

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Sahara backend listening on http://localhost:${PORT} (dbMode=${dbMode})`);
    // CBVS Slice 1 — fail-closed secrets: LOUD boot warnings when a
    // publicly-known dev fallback is in use. A default JWT secret
    // means anyone can forge admin tokens; a default scraper key
    // means anyone can inject fake rates (and in SAHARA_REAL=1 the
    // ingest route refuses default-key pushes outright).
    // NOTE (Phase 3): the JWT secret is transitional only — the legacy
    // login fallback. It disappears when the auth migration (Option
    // A/B/C, owner decision) lands. Firestore credentials are NOT
    // optional: firestore.js refuses to start without them.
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
