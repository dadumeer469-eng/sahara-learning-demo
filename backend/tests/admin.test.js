'use strict';
// Admin panel backend tests (virtual credits only) — overview, user
// detail/limits, bet void, market suspend/resume, event settle,
// exposure, top-up requests, promotions, reports, settings, audit log
// and maintenance/stake enforcement on POST /bets + exchange offers.
// Same harness style as tests/api.test.js: temp SAHARA_DB, server on an
// ephemeral port, real matches enter via the Crex ingest path with
// fabricated payloads (no network).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-admin-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');
const { settleEvent, settleEventVoid } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');

function changeBalance(user, amount, type, note) {
  const balanceAfter = user.balance + amount;
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
  db.prepare('INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(`txn-${crypto.randomUUID().slice(0, 8)}`, user.id, type, amount, balanceAfter, note, new Date().toISOString());
  return balanceAfter;
}
const ingest = (payload) => ingestPayload({ liveStore, db, changeBalance, settleEvent, settleEventVoid, payload });
const fakeRealPayload = ({ matchId, state, status, t1 = 'Real Alpha', t2 = 'Real Beta' }) => ({
  topMatches: {
    [String(matchId)]: {
      b: 'T1', c: 'T2', d: state === 'Complete' ? 2 : 1, e: '1', f: 0, fo: 'T20',
      g: '', h: '', i: '', j: null, k: null, l: null, m: null,
      n: state === 'Preview' ? 0 : state === 'In Progress' ? 4 : 8,
      n1: 0, oi: '1', or: 0, q: 'S1',
      res: state === 'Complete' ? status : null,
      a: state === 'Complete' ? '' : '&21test',
      t: 'T20', ti: Date.now(), v: 'V1',
    },
  },
  mapping: {
    t: [
      { f_key: 'T1', n: t1, sn: 'RAL' },
      { f_key: 'T2', n: t2, sn: 'RBE' },
    ],
    s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
    v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
    p: [], u: [],
  },
});

let base; let token; let adminToken; let learnerId;
before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  const created = await call('POST', '/admin/users',
    { email: 'adminlearner@example.com', password: 'secret123', initialBalance: 5000 }, adminToken);
  assert.equal(created.status, 201);
  learnerId = created.data.user.id;
  const login = await call('POST', '/auth/login', { email: 'adminlearner@example.com', password: 'secret123' });
  assert.equal(login.status, 200);
  token = login.data.accessToken;
});
after(() => server.close());

const call = async (method, p, body, auth, key) => {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: auth } : {}),
      ...(key ? { 'X-Scraper-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
// POST /bets is deleted (rebuild B-1): tests that need a bets-table row
// insert it directly (the row + the stake debit), which is what the old
// route did before returning. HTTP placement is tested through the
// exchange (POST /exchange/offer), which needs a fresh scraped snapshot.
const insertBet = (userId, eventId, market, selection, odds, stake) => {
  const betId = `bet-${crypto.randomUUID().slice(0, 8)}`;
  const potentialReturn = Math.round(stake * odds * 100) / 100;
  db.prepare(`INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(betId, userId, eventId, market, selection, odds, stake, potentialReturn, 'open', new Date().toISOString());
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  changeBalance(user, -stake, 'bet_stake', `Bet ${betId} on ${eventId} (${selection})`);
  return betId;
};
const seedScraped = async () => {
  const r = await call('POST', '/api/scraped-rates', {
    source: 'wbhbhks5x3.xyz',
    matchKey: 'real-alpha-vs-real-beta',
    home: 'Real Alpha',
    away: 'Real Beta',
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Real Alpha', back: { price: 2.0, amount: null }, lay: { price: 2.0, amount: null }, suspended: false },
        { team: 'Real Beta', back: { price: 2.0, amount: null }, lay: { price: 2.0, amount: null }, suspended: false },
      ],
    },
  }, null, 'sahara-demo-scraper-key');
  assert.equal(r.status, 200, `seed scraped: ${JSON.stringify(r.data)}`);
};
const wallet = async () => (await call('GET', '/wallet', null, token)).data.balance;
const openEvent = async (matchId) => {
  ingest(fakeRealPayload({ matchId, state: 'Preview', status: 'Match starts soon' }));
  const events = (await call('GET', '/sports/events')).data;
  return events.find((e) => e.id === `cbz-${matchId}`);
};
const placeBet = async (ev, stake) => insertBet(learnerId, ev.id,
  ev.markets[0].name, ev.markets[0].selections[0].name,
  ev.markets[0].selections[0].odds, stake);
// HTTP placement on the exchange (the only betting path left): a back
// offer at the scraped price (2.0, see seedScraped above).
const placeOffer = async (ev, stake) => call('POST', '/exchange/offer',
  { eventId: ev.id, selection: ev.markets[0].selections[0].name, side: 'back', odds: 2.0, stake }, token);

test('public /api/settings returns defaults; admin can set + validate settings', async () => {
  const pub = await call('GET', '/api/settings');
  assert.equal(pub.status, 200);
  assert.equal(pub.data.commissionPct, 0);
  assert.equal(pub.data.minStake, 10);
  assert.equal(pub.data.maxStake, 100000);
  assert.equal(pub.data.maintenanceMode, false);
  assert.equal(pub.data.announcement, '');
  // Non-admins cannot read the admin settings route.
  assert.equal((await call('GET', '/admin/settings', null, token)).status, 403);
  const set = await call('POST', '/admin/settings', { key: 'min_stake', value: 50 }, adminToken);
  assert.equal(set.status, 200);
  assert.equal(set.data.settings.minStake, 50);
  assert.equal((await call('GET', '/api/settings')).data.minStake, 50);
  // Validation: unknown key, out-of-range commission, min > max.
  assert.equal((await call('POST', '/admin/settings', { key: 'nope', value: 1 }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/settings', { key: 'commission_pct', value: 51 }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/settings', { key: 'min_stake', value: 200000 }, adminToken)).status, 400);
  const ok = await call('POST', '/admin/settings', { key: 'commission_pct', value: 5 }, adminToken);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.settings.commissionPct, 5);
  // Restore defaults for the tests below.
  assert.equal((await call('POST', '/admin/settings', { key: 'min_stake', value: 10 }, adminToken)).status, 200);
  assert.equal((await call('POST', '/admin/settings', { key: 'commission_pct', value: 0 }, adminToken)).status, 200);
});

test('overview shape + counts', async () => {
  const r = await call('GET', '/admin/overview', null, adminToken);
  assert.equal(r.status, 200);
  for (const k of ['totalUsers', 'activeToday', 'turnover', 'turnoverToday', 'openBets',
    'openExposure', 'ggr', 'ggrToday', 'liveEvents', 'upcomingEvents', 'finishedEvents', 'recentActivity']) {
    assert.ok(k in r.data, `overview missing ${k}`);
  }
  assert.ok(r.data.totalUsers >= 2); // admin + learner (bots excluded)
  assert.equal(r.data.upcomingEvents, 0); // no events ingested yet in this DB
  assert.ok(Array.isArray(r.data.recentActivity));
  assert.equal((await call('GET', '/admin/overview', null, token)).status, 403);
});

test('user detail + limits (incl. admin/bot refusal and validation)', async () => {
  const r = await call('GET', `/admin/users/${learnerId}`, null, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.user.email, 'adminlearner@example.com');
  assert.equal(r.data.user.maxStake, null);
  assert.equal(r.data.user.vip, false);
  assert.equal(r.data.user.tag, null);
  assert.ok(Array.isArray(r.data.bets) && Array.isArray(r.data.transactions));
  assert.ok('escrowHeld' in r.data.exposure && 'openStake' in r.data.exposure);
  assert.equal((await call('GET', '/admin/users/user-bot-1', null, adminToken)).status, 404);
  assert.equal((await call('GET', '/admin/users/user-nope', null, adminToken)).status, 404);
  const lim = await call('PATCH', `/admin/users/${learnerId}/limits`,
    { maxStake: 1000, vip: true, tag: 'VIP' }, adminToken);
  assert.equal(lim.status, 200);
  assert.equal(lim.data.user.maxStake, 1000);
  assert.equal(lim.data.user.vip, true);
  assert.equal(lim.data.user.tag, 'VIP');
  // maxStake 0 clears the limit; bad values are refused.
  const cleared = await call('PATCH', `/admin/users/${learnerId}/limits`, { maxStake: 0 }, adminToken);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.user.maxStake, null);
  assert.equal(cleared.data.user.vip, true); // untouched fields survive
  assert.equal((await call('PATCH', `/admin/users/${learnerId}/limits`, { maxStake: -5 }, adminToken)).status, 400);
  assert.equal((await call('PATCH', `/admin/users/${learnerId}/limits`, { tag: 'x'.repeat(31) }, adminToken)).status, 400);
  assert.equal((await call('PATCH', '/admin/users/user-admin/limits', { vip: true }, adminToken)).status, 403);
  assert.equal((await call('PATCH', '/admin/users/user-bot-1/limits', { vip: true }, adminToken)).status, 403);
});

test('per-user max_stake is enforced on exchange offers', async () => {
  const ev = await openEvent(990001);
  await seedScraped();
  await call('PATCH', `/admin/users/${learnerId}/limits`, { maxStake: 100 }, adminToken);
  const over = await placeOffer(ev, 200);
  assert.equal(over.status, 400);
  assert.match(over.data.error, /per-account limit/i);
  const ok = await placeOffer(ev, 100);
  assert.equal(ok.status, 201);
  // Instant bet placement: the offer is house-matched at once, so it
  // can no longer be cancelled (nothing rests to refund) — and no
  // cleanup cancel is needed. Clear the limit instead.
  const cancelled = await call('POST', `/exchange/cancel/${ok.data.offer.id}`, {}, token);
  assert.equal(cancelled.status, 400);
  await call('PATCH', `/admin/users/${learnerId}/limits`, { maxStake: null }, adminToken);
});

test('bet void refunds the stake; only open bets can be voided; reason required', async () => {
  const ev = await openEvent(990002);
  const before = await wallet();
  const betId = await placeBet(ev, 300);
  assert.equal(await wallet(), before - 300);
  assert.equal((await call('POST', `/admin/bets/${betId}/void`, {}, adminToken)).status, 400);
  const voided = await call('POST', `/admin/bets/${betId}/void`, { reason: 'odds error (test)' }, adminToken);
  assert.equal(voided.status, 200);
  assert.equal(voided.data.bet.status, 'void');
  assert.equal(voided.data.refunded, 300);
  assert.equal(await wallet(), before);
  // Second void is refused (no longer open).
  assert.equal((await call('POST', `/admin/bets/${betId}/void`, { reason: 'again' }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/bets/bet-nope/void', { reason: 'x' }, adminToken)).status, 404);
});

test('market suspend blocks offers; resume re-opens the market', async () => {
  const ev = await openEvent(990003);
  await seedScraped();
  const suspended = await call('POST', `/admin/events/${ev.id}/markets/Match%20Winner/suspend`, {}, adminToken);
  assert.equal(suspended.status, 200);
  assert.equal(suspended.data.status, 'suspended');
  assert.equal(suspended.data.market, 'Match Winner');
  const refused = await placeOffer(ev, 100);
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /not available/i);
  const resumed = await call('POST', `/admin/events/${ev.id}/markets/Match%20Winner/resume`, {}, adminToken);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.status, 'open');
  const ok = await placeOffer(ev, 100);
  assert.equal(ok.status, 201);
  // Unknown market / event are 404s.
  assert.equal((await call('POST', `/admin/events/${ev.id}/markets/Nope/suspend`, {}, adminToken)).status, 404);
  assert.equal((await call('POST', '/admin/events/cbz-000000/markets/Match%20Winner/suspend', {}, adminToken)).status, 404);
  // Cancel the placed offer to keep balances predictable.
  await call('POST', `/exchange/cancel/${ok.data.offer.id}`, {}, token);
});

test('admin events list + event settle (winner) settles bets', async () => {
  const ev = await openEvent(990004);
  const list = await call('GET', '/admin/events?status=upcoming', null, adminToken);
  assert.equal(list.status, 200);
  const row = list.data.find((e) => e.id === ev.id);
  assert.ok(row);
  assert.equal(row.markets[0].name, 'Match Winner');
  assert.equal(row.markets[0].selections, 2);
  const before = await wallet();
  const sel = ev.markets[0].selections[0];
  const betId = await placeBet(ev, 200);
  const settled = await call('POST', `/admin/events/${ev.id}/settle`,
    { winner: sel.name, homeScore: 180, awayScore: 150 }, adminToken);
  assert.equal(settled.status, 200);
  assert.equal(settled.data.winner, sel.name);
  assert.ok(settled.data.settledBets >= 1);
  const bets = await call('GET', '/bets', null, token);
  assert.equal(bets.data.find((b) => b.id === betId).status, 'won');
  assert.equal(await wallet(), before - 200 + Math.round(200 * sel.odds));
  // Settling again is refused.
  assert.equal((await call('POST', `/admin/events/${ev.id}/settle`, { winner: sel.name }, adminToken)).status, 400);
});

test('event settle (void) refunds open bets', async () => {
  const ev = await openEvent(990005);
  const before = await wallet();
  const betId = await placeBet(ev, 150);
  const settled = await call('POST', `/admin/events/${ev.id}/settle`, { void: true, reason: 'rain (test)' }, adminToken);
  assert.equal(settled.status, 200);
  assert.ok(settled.data.settledBets >= 1);
  assert.equal(await wallet(), before);
  const bets = await call('GET', '/bets', null, token);
  assert.equal(bets.data.find((b) => b.id === betId).status, 'refunded');
});

test('exposure shape', async () => {
  const ev = await openEvent(990006);
  const betId = await placeBet(ev, 250);
  const r = await call('GET', '/admin/exposure', null, adminToken);
  assert.equal(r.status, 200);
  assert.ok(typeof r.data.totalExposure === 'number');
  const row = r.data.perEvent.find((e) => e.eventId === ev.id);
  assert.ok(row);
  assert.equal(row.openBets, 1);
  assert.equal(row.staked, 250);
  assert.ok(row.exposure >= 0);
  assert.ok(Array.isArray(r.data.topBackers));
  const backer = r.data.topBackers.find((b) => b.email === 'adminlearner@example.com');
  assert.ok(backer && backer.openStake >= 250);
  await call('POST', `/admin/bets/${betId}/void`, { reason: 'test cleanup' }, adminToken);
});

// The top-up REQUEST flow stays removed (2026-12-01): users can no
// longer request credits and there is nothing for the admin to approve
// — money moves ONLY through the admin panel (POST /admin/users/:id/credit,
// covered in tests/admin-payments-roles.test.js). EXCEPTION (1 Dec 2026):
// GET /admin/topup-requests (list only, master-only) was restored for the
// redesigned panel's Payments section, which lists the table (normally
// empty); approve/reject + the user request endpoint stay deleted.
test('top-up request creation/approve/reject are gone; GET list restored (master-only)', async () => {
  assert.equal((await call('POST', '/wallet/topup-request', { amount: 500 }, token)).status, 404);
  assert.equal((await call('POST', '/admin/topup-requests/nope/approve', {}, adminToken)).status, 404);
  assert.equal((await call('POST', '/admin/topup-requests/nope/reject', {}, adminToken)).status, 404);
  // List: unauthenticated 401, plain user 403, master 200 with [].
  assert.equal((await call('GET', '/admin/topup-requests', null, null)).status, 401);
  assert.equal((await call('GET', '/admin/topup-requests', null, token)).status, 403);
  const empty = await call('GET', '/admin/topup-requests', null, adminToken);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, []);
  // One seeded row: shape matches the frontend TopupRequest contract
  // (src/api.ts) and ?status= filters it.
  db.prepare(`INSERT INTO topup_requests (id, user_id, amount, status, note, created_at, decided_at, decided_by)
              VALUES (?,?,?,?,?,?,?,?)`)
    .run('topup-req-test1', learnerId, 750, 'pending', 'test note', new Date().toISOString(), null, null);
  const list = await call('GET', '/admin/topup-requests', null, adminToken);
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 1);
  const row = list.data[0];
  assert.equal(row.id, 'topup-req-test1');
  assert.equal(row.userId, learnerId);
  assert.equal(row.userEmail, 'adminlearner@example.com');
  // agentEmail is the requester's PARENT (agentEmail = parent's email):
  // the learner was created by the master admin, so the parent here IS
  // the admin — that is the join working, not a leak.
  assert.equal(row.agentEmail, 'admin@sahara.local');
  assert.equal(row.amount, 750);
  assert.equal(row.status, 'pending');
  assert.equal(row.note, 'test note');
  assert.ok(typeof row.createdAt === 'string' && row.createdAt.length > 0);
  assert.equal(row.decidedAt, null);
  assert.equal(row.decidedBy, null);
  const pending = await call('GET', '/admin/topup-requests?status=pending', null, adminToken);
  assert.equal(pending.data.length, 1);
  const approved = await call('GET', '/admin/topup-requests?status=approved', null, adminToken);
  assert.deepEqual(approved.data, []);
  db.prepare('DELETE FROM topup_requests WHERE id = ?').run('topup-req-test1');
});

test('promotions: create, grant, double-grant refusal, inactive refusal', async () => {
  const before = await wallet();
  const created = await call('POST', '/admin/promotions',
    { title: 'Test Bonus', description: 'admin test promo', bonusAmount: 200 }, adminToken);
  assert.equal(created.status, 201);
  assert.equal(created.data.promotion.title, 'Test Bonus');
  assert.equal(created.data.promotion.bonusAmount, 200);
  assert.equal(created.data.promotion.active, true);
  assert.equal((await call('POST', '/admin/promotions', { title: '', bonusAmount: 10 }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/promotions', { title: 'X', bonusAmount: 0 }, adminToken)).status, 400);
  const granted = await call('POST', `/admin/promotions/${created.data.promotion.id}/grant`, { userId: learnerId }, adminToken);
  assert.equal(granted.status, 200);
  assert.equal(granted.data.balance, before + 200);
  // Double grant to the same user is refused.
  assert.equal((await call('POST', `/admin/promotions/${created.data.promotion.id}/grant`, { userId: learnerId }, adminToken)).status, 400);
  // Inactive promo refuses grants; admin/bot targets refuse too.
  const off = await call('PATCH', `/admin/promotions/${created.data.promotion.id}`, { active: false }, adminToken);
  assert.equal(off.status, 200);
  assert.equal(off.data.promotion.active, false);
  const other = await call('POST', '/admin/users',
    { email: 'promouser@example.com', password: 'secret123' }, adminToken);
  assert.equal((await call('POST', `/admin/promotions/${created.data.promotion.id}/grant`, { userId: other.data.user.id }, adminToken)).status, 400);
  assert.equal((await call('POST', `/admin/promotions/${created.data.promotion.id}/grant`, { userId: 'user-admin' }, adminToken)).status, 400);
  const list = await call('GET', '/admin/promotions', null, adminToken);
  assert.ok(list.data.some((p) => p.id === created.data.promotion.id));
});

test('reports shape (7 days)', async () => {
  const r = await call('GET', '/admin/reports?days=7', null, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.daily.length, 7);
  assert.ok(r.data.daily.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)
    && typeof d.turnover === 'number' && typeof d.ggr === 'number' && typeof d.bets === 'number'));
  assert.ok(r.data.daily.some((d) => d.bets > 0 || d.turnover > 0));
  assert.ok(Array.isArray(r.data.topWinners) && Array.isArray(r.data.topLosers));
  assert.ok(r.data.topWinners.every((w) => w.net > 0));
  assert.ok(r.data.topLosers.every((w) => w.net < 0));
  const def = await call('GET', '/admin/reports', null, adminToken);
  assert.equal(def.data.daily.length, 30);
});

test('audit log records admin actions', async () => {
  const r = await call('GET', '/admin/audit-log?limit=100', null, adminToken);
  assert.equal(r.status, 200);
  assert.ok(r.data.length >= 5);
  assert.ok(r.data.every((a) => a.adminEmail && a.action && a.createdAt));
  const actions = r.data.map((a) => a.action);
  assert.ok(actions.includes('settings.update'), 'settings change was audited');
  assert.ok(actions.includes('promo.create'), 'promo creation was audited');
  assert.ok(actions.includes('bet.void'), 'bet void was audited');
  assert.ok(actions.includes('user.limits'), 'limits change was audited');
  const clamped = await call('GET', '/admin/audit-log?limit=9999', null, adminToken);
  assert.ok(clamped.data.length <= 500);
});

test('maintenance mode blocks exchange offers (503) and min_stake is enforced', async () => {
  const ev = await openEvent(990007);
  await seedScraped();
  await call('POST', '/admin/settings', { key: 'maintenance_mode', value: 1 }, adminToken);
  assert.equal((await call('GET', '/api/settings')).data.maintenanceMode, true);
  const blocked = await placeOffer(ev, 100);
  assert.equal(blocked.status, 503);
  assert.match(blocked.data.error, /maintenance/i);
  await call('POST', '/admin/settings', { key: 'maintenance_mode', value: 0 }, adminToken);
  // Min-stake enforcement on the exchange flow.
  await call('POST', '/admin/settings', { key: 'min_stake', value: 500 }, adminToken);
  const small = await placeOffer(ev, 100);
  assert.equal(small.status, 400);
  assert.match(small.data.error, /at least 500/i);
  await call('POST', '/admin/settings', { key: 'min_stake', value: 10 }, adminToken);
  const ok = await placeOffer(ev, 100);
  assert.equal(ok.status, 201);
  await call('POST', `/exchange/cancel/${ok.data.offer.id}`, {}, token);
});
