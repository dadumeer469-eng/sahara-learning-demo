'use strict';
// ===========================================================================
// adminReports.js — professional exchange reporting for the admin panel.
//
// OWNER'S SPEC (1 Dec 2026, voice call): per MATCH — admin profit on
// that match, admin loss on that match, WHICH users bet on it, who WON
// and who LOST. Per BET — which user, at WHICH RATE, with TIME + DATE.
// Fancy bets get the SAME full record (which fancy, how much money,
// rate, time + date). Everything here reads the DURABLE Turso tables
// (bets / exchange_offers / exchange_pairs / transactions / users);
// the in-memory live store is used ONLY for match labels.
//
// ADMIN P/L DEFINITION (the house in this demo):
//   * the two disclosed liquidity bots (is_bot = 1) ARE the house's
//     market-making accounts — their realised P/L on a match is the
//     house's exchange P/L on it;
//   * legacy bookmaker bets (bets table) are house bets — the house
//     keeps lost stakes and pays won payouts.
//   adminNet = bots' realised P/L on settled pairs
//            + legacy house net (lost stakes − won payouts).
//   adminProfit = max(adminNet, 0); adminLoss = max(-adminNet, 0).
//   Real users betting against each other net to zero for the house
//   (commission is 0 in this demo) — exactly as a commission-free
//   exchange should.
//
// REALISED P/L (from the actual money movement — settleExchange pays
// the winner the whole pot, stake + liability; the backer locked
// `stake`, the layer locked `liability`):
//   pair, winner 'backer': backer +liability, layer −liability
//   pair, winner 'layer':  backer −stake,     layer +stake
//   pair, winner 'void':   0 for both. Fancy: liability == stake (1:1).
//   legacy bet won:  potential_return − stake; lost: −stake;
//   refunded/void: 0.
// All figures are virtual play credits. Nothing here is ever a rate
// derived from Crex — odds come only from the bets themselves, whose
// prices were validated against the scraped reference-site rates at
// placement (fail-closed, server/index.js).
// ===========================================================================

function pairRealisedFor(pair, userId) {
  const isBacker = pair.backer_id === userId;
  const isLayer = pair.layer_id === userId;
  if (!isBacker && !isLayer) return null;
  if (pair.winner === 'backer') return isBacker ? pair.liability : -pair.liability;
  if (pair.winner === 'layer') return isBacker ? -pair.stake : pair.stake;
  if (pair.winner === 'void') return 0;
  return null; // unsettled (winner NULL) — no realised P/L yet
}

function pairLockedFor(pair, userId) {
  if (pair.backer_id === userId) return pair.stake;
  if (pair.layer_id === userId) return pair.liability;
  return 0;
}

// Credits RECEIVED by the user from a settled pair (the pot when they
// won, 0 otherwise) — used for the won/lost breakdown.
function pairWonAmount(pair, userId) {
  if (pair.status !== 'settled') return 0;
  const won = (pair.winner === 'backer' && pair.backer_id === userId)
    || (pair.winner === 'layer' && pair.layer_id === userId);
  return won ? pair.stake + pair.liability : 0;
}

function betRealised(bet) {
  if (bet.status === 'won') return Math.round(bet.potential_return - bet.stake);
  if (bet.status === 'lost') return -bet.stake;
  return 0; // open / refunded / void
}

function eventLabel(liveStore, db, eventId) {
  const ev = liveStore ? liveStore.getEvent(eventId) : null;
  if (ev) {
    return {
      eventId, label: `${ev.home} vs ${ev.away}`,
      league: ev.league || null, status: ev.status || null,
    };
  }
  try {
    const row = db.prepare('SELECT home, away, league, status FROM events WHERE id = ?').get(eventId);
    if (row) {
      return {
        eventId, label: `${row.home} vs ${row.away}`,
        league: row.league || null, status: row.status || null,
      };
    }
  } catch { /* events table may be empty — label falls back to the id */ }
  return { eventId, label: eventId, league: null, status: null };
}

// Scope helpers: scopeIds = agents.visibleIds() — null means the master
// admin sees everything; an array restricts to that downline.
const inScope = (scopeIds, userId) => !scopeIds || scopeIds.includes(userId);

// SPEED FIX (1 Dec 2026): bulk report data — ONE load, 4 queries total.
// The old code issued ~10 sequential Turso round-trips PER EVENT
// (users list + bots list + bets + offers + pairs, twice over in
// perUserForEvent AND listBetsForEvent), so /admin/matches and
// /admin/bets blocked the whole event loop for seconds. Every report
// function below accepts an optional preloaded `data` bundle; the
// public entry points (matchSummaries, matchReport, listBetsForEvent,
// perUserForEvent) load it once per call when not supplied, and the
// /admin/bets route loads it once for the whole response. Rows are
// capped so an unbounded table can never blow up memory; the cap is
// far above today's data (a handful of rows) and matches the 500-row
// response cap of /admin/bets.
const REPORT_ROW_LIMIT = 5000;
function loadReportData(db) {
  const users = new Map();
  for (const u of db.prepare('SELECT id, email, COALESCE(is_bot, 0) AS is_bot FROM users').all()) {
    users.set(u.id, { email: u.email, isBot: u.is_bot === 1 });
  }
  const bets = db.prepare('SELECT * FROM bets ORDER BY created_at DESC LIMIT ?').all(REPORT_ROW_LIMIT);
  const offers = db.prepare('SELECT * FROM exchange_offers ORDER BY created_at DESC LIMIT ?').all(REPORT_ROW_LIMIT);
  const pairs = db.prepare('SELECT * FROM exchange_pairs ORDER BY created_at DESC LIMIT ?').all(REPORT_ROW_LIMIT);
  return { users, bets, offers, pairs };
}

// Unified bet history for ONE event (date-wise, newest first):
// legacy bets + exchange offers + exchange pairs, each with the user,
// the RATE (odds), the stake, status/winner and TIME + DATE.
// Fancy rows carry market 'Fancy' and the fancy row name as selection
// — the same full record as a match bet (owner 1 Dec 2026).
function listBetsForEvent(db, liveStore, eventId, scopeIds, data) {
  const d = data || loadReportData(db);
  const users = d.users;
  const emailOf = (id) => (users.get(id) || {}).email || null;
  // House liquidity bots (is_bot = 1). Agent callers must never see a
  // house-bot row — neither as a user aggregate (perUserForEvent) nor
  // as the counterparty of a matched pair (owner 1 Dec 2026: agents
  // see only their own downline P/L, never house rows).
  const bots = new Set([...users.entries()].filter(([, u]) => u.isBot).map(([id]) => id));
  const rows = [];

  for (const b of d.bets) {
    if (b.event_id !== eventId) continue;
    if (!inScope(scopeIds, b.user_id)) continue;
    rows.push({
      kind: 'bet', id: b.id, userId: b.user_id, userEmail: emailOf(b.user_id),
      market: b.market, selection: b.selection, side: null,
      odds: b.odds, stake: b.stake, status: b.status,
      winner: b.status === 'won' ? b.user_id : (b.status === 'lost' ? null : null),
      realised: b.status === 'open' ? null : betRealised(b),
      createdAt: b.created_at, settledAt: b.settled_at,
    });
  }
  for (const o of d.offers) {
    if (o.event_id !== eventId) continue;
    if (!inScope(scopeIds, o.user_id)) continue;
    rows.push({
      kind: 'offer', id: o.id, userId: o.user_id, userEmail: emailOf(o.user_id),
      market: o.market || 'Match Winner', selection: o.selection, side: o.side,
      odds: o.odds, stake: o.stake, matchedStake: o.matched_stake,
      status: o.status, winner: null, realised: null,
      createdAt: o.created_at, settledAt: o.updated_at || null,
    });
  }
  for (const p of d.pairs) {
    if (p.event_id !== eventId) continue;
    if (!inScope(scopeIds, p.backer_id) && !inScope(scopeIds, p.layer_id)) continue;
    // Agents never see a pair whose counterparty is a house bot — the
    // pair is house liquidity, not a downline bet. The player's own
    // P/L from such a pair still shows in perUserForEvent (it is their
    // own money), but the bot's identity never reaches the agent.
    if (scopeIds && (bots.has(p.backer_id) || bots.has(p.layer_id))) continue;
    rows.push({
      kind: 'pair', id: p.id,
      backerId: p.backer_id, backerEmail: emailOf(p.backer_id),
      layerId: p.layer_id, layerEmail: emailOf(p.layer_id),
      // Convenience single-user fields for the table: the backer is
      // the "user" of the bet; the layer is shown alongside.
      userId: p.backer_id, userEmail: emailOf(p.backer_id),
      market: p.market || 'Match Winner', selection: p.selection, side: null,
      odds: p.odds, stake: p.stake, liability: p.liability,
      status: p.status, winner: p.winner || null, realised: null,
      createdAt: p.created_at, settledAt: p.settled_at,
    });
  }
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return rows;
}

// Per-user aggregates for ONE event: staked (locked), won (pots /
// payouts received), net (realised, settled only), open stake.
function perUserForEvent(db, eventId, scopeIds, data) {
  const d = data || loadReportData(db);
  const users = new Map();
  for (const [id, u] of d.users) {
    if (!u.isBot) users.set(id, u.email);
  }
  const bots = new Set([...d.users.entries()].filter(([, u]) => u.isBot).map(([id]) => id));
  const acc = new Map(); // userId -> { userId, email, staked, wonAmount, net, openStake, bets }
  const get = (userId) => {
    if (!acc.has(userId)) {
      acc.set(userId, {
        userId, email: users.get(userId) || (bots.has(userId) ? 'house-bot' : null),
        isBot: bots.has(userId),
        staked: 0, wonAmount: 0, net: 0, openStake: 0, bets: 0,
      });
    }
    return acc.get(userId);
  };
  // A user counts only if they are in the caller's scope. Bots are
  // NOT force-included any more: for the master (scopeIds === null)
  // inScope() is true for everyone, so master behaviour is unchanged;
  // for an agent, bots are outside the downline and their rows (email
  // 'house-bot') never appear. Owner decision 1 Dec 2026.
  const consider = (userId) => inScope(scopeIds, userId);

  for (const b of d.bets) {
    if (b.event_id !== eventId) continue;
    if (!consider(b.user_id)) continue;
    const a = get(b.user_id);
    a.bets += 1;
    a.staked += b.stake;
    if (b.status === 'open') a.openStake += b.stake;
    else {
      a.net += betRealised(b);
      if (b.status === 'won') a.wonAmount += Math.round(b.potential_return);
    }
  }
  for (const o of d.offers) {
    if (o.event_id !== eventId) continue;
    if (!consider(o.user_id)) continue;
    const a = get(o.user_id);
    a.bets += 1;
    if (o.status === 'open' || o.status === 'partially_matched') a.openStake += o.escrow_held;
  }
  for (const p of d.pairs) {
    if (p.event_id !== eventId) continue;
    for (const userId of [p.backer_id, p.layer_id]) {
      if (!consider(userId)) continue;
      const a = get(userId);
      a.bets += 1;
      a.staked += pairLockedFor(p, userId);
      if (p.status === 'open') a.openStake += pairLockedFor(p, userId);
      else {
        const realised = pairRealisedFor(p, userId);
        if (realised !== null) a.net += realised;
        a.wonAmount += pairWonAmount(p, userId);
      }
    }
  }
  return [...acc.values()];
}

// Full per-match report (owner's spec, 1 Dec 2026): admin profit/loss
// on the match, which users bet, who won / lost, and every bet with
// user, rate, time + date (fancy included).
function matchReport(db, liveStore, eventId, scopeIds, data) {
  const d = data || loadReportData(db);
  const info = eventLabel(liveStore, db, eventId);
  const users = perUserForEvent(db, eventId, scopeIds, d);
  const bets = listBetsForEvent(db, liveStore, eventId, scopeIds, d);

  // Admin (house) net: bots' realised on settled pairs + legacy
  // house net on settled legacy bets (lost stakes − won payouts).
  let adminNet = 0;
  for (const u of users) {
    if (u.isBot) adminNet += u.net;
  }
  for (const b of d.bets) {
    if (b.event_id !== eventId || (b.status !== 'won' && b.status !== 'lost')) continue;
    if (!inScope(scopeIds, b.user_id)) continue;
    adminNet += b.status === 'lost' ? b.stake : -(Math.round(b.potential_return) - b.stake);
  }
  const humans = users.filter((u) => !u.isBot);
  const winners = humans.filter((u) => u.net > 0)
    .sort((a, b) => b.net - a.net);
  const losers = humans.filter((u) => u.net < 0)
    .sort((a, b) => a.net - b.net);
  const totalStaked = humans.reduce((s, u) => s + u.staked, 0)
    + users.filter((u) => u.isBot).reduce((s, u) => s + u.staked, 0);
  // Matched volume: for the master this is the whole event; for an
  // agent only pairs touching their downline count — bot stakes and
  // other branches' volume are house/other-branch data, not the
  // agent's. (inScope(null, ·) is always true, so the master total
  // is exactly the old global SUM.)
  const totalMatched = d.pairs.reduce(
    (s, p) => (p.event_id === eventId
      && (inScope(scopeIds, p.backer_id) || inScope(scopeIds, p.layer_id)) ? s + p.stake : s),
    0,
  );
  const out = {
    ...info,
    adminProfit: Math.max(adminNet, 0),
    adminLoss: Math.max(-adminNet, 0),
    adminNet,
    totalStaked,
    totalMatched,
    bettorCount: humans.length,
    winners,
    losers,
    users: humans,
    bets,
    currency: 'DEMO', virtual: true,
  };
  // Agents never see house figures (owner 1 Dec 2026) — strip the
  // keys entirely so they cannot leak through any consumer.
  if (scopeIds !== null) {
    delete out.adminProfit;
    delete out.adminLoss;
    delete out.adminNet;
  }
  return out;
}

// One summary row per event that has any bet activity (newest first).
function matchSummaries(db, liveStore, scopeIds, data) {
  const d = data || loadReportData(db);
  const ids = new Set();
  for (const b of d.bets) ids.add(b.event_id);
  for (const o of d.offers) ids.add(o.event_id);
  for (const p of d.pairs) ids.add(p.event_id);
  const out = [];
  for (const eventId of ids) {
    const r = matchReport(db, liveStore, eventId, scopeIds, d);
    // An agent whose downline has no bets on this match sees nothing.
    if (scopeIds && r.bettorCount === 0 && r.bets.length === 0) continue;
    const latest = r.bets.length ? r.bets[0].createdAt : null;
    const row = {
      eventId: r.eventId, label: r.label, league: r.league, status: r.status,
      totalStaked: r.totalStaked, totalMatched: r.totalMatched,
      bettorCount: r.bettorCount,
      winnersCount: r.winners.length, losersCount: r.losers.length,
      betsCount: r.bets.length,
      latestBetAt: latest,
    };
    // House figures are master-only (owner 1 Dec 2026) — matchReport
    // already strips them for agent callers; mirror that here.
    if (scopeIds === null) {
      row.adminProfit = r.adminProfit;
      row.adminLoss = r.adminLoss;
      row.adminNet = r.adminNet;
    }
    out.push(row);
  }
  out.sort((a, b) => String(b.latestBetAt || '').localeCompare(String(a.latestBetAt || '')));
  return out;
}

// Per-match P/L for ONE user (user-detail view): every match the user
// bet on, with staked / won / net + open stake, date-wise.
function userMatchPL(db, liveStore, userId, data) {
  const d = data || loadReportData(db);
  const eventIds = new Set();
  for (const b of d.bets) if (b.user_id === userId) eventIds.add(b.event_id);
  for (const o of d.offers) if (o.user_id === userId) eventIds.add(o.event_id);
  for (const p of d.pairs) {
    if (p.backer_id === userId || p.layer_id === userId) eventIds.add(p.event_id);
  }
  const rows = [];
  for (const eventId of eventIds) {
    const users = perUserForEvent(db, eventId, null, d);
    const me = users.find((u) => u.userId === userId);
    if (!me) continue;
    const info = eventLabel(liveStore, db, eventId);
    rows.push({
      eventId, label: info.label, league: info.league, status: info.status,
      staked: me.staked, wonAmount: me.wonAmount, net: me.net,
      openStake: me.openStake, bets: me.bets,
    });
  }
  // Newest activity first (by latest bet on that match for this user).
  const latestByEvent = {};
  const touch = (eventId, createdAt) => {
    if (!latestByEvent[eventId] || String(createdAt) > String(latestByEvent[eventId])) {
      latestByEvent[eventId] = createdAt;
    }
  };
  for (const b of d.bets) if (b.user_id === userId) touch(b.event_id, b.created_at);
  for (const o of d.offers) if (o.user_id === userId) touch(o.event_id, o.created_at);
  for (const p of d.pairs) {
    if (p.backer_id === userId || p.layer_id === userId) touch(p.event_id, p.created_at);
  }
  rows.sort((a, b) => String(latestByEvent[b.eventId] || '').localeCompare(String(latestByEvent[a.eventId] || '')));
  const totals = rows.reduce((t, r) => ({
    staked: t.staked + r.staked, wonAmount: t.wonAmount + r.wonAmount,
    net: t.net + r.net, openStake: t.openStake + r.openStake, bets: t.bets + r.bets,
  }), { staked: 0, wonAmount: 0, net: 0, openStake: 0, bets: 0 });
  return { matches: rows, totals };
}

// Unified date-wise bet history for ONE user (offers + pairs + legacy
// bets), each row with the user, the RATE, stake, status and TIME +
// DATE — the same full record as the match report, for the user-detail
// view. `liveStore` supplies event labels when available.
function unifiedHistoryForUser(db, liveStore, userId, limit = 200) {
  const rows = [];
  // Cache labels per event: the old code queried the events table once
  // per ROW for matches that left the live mirror (N+1 on this view).
  const labelCache = new Map();
  const label = (eventId) => {
    if (!labelCache.has(eventId)) labelCache.set(eventId, eventLabel(liveStore, db, eventId).label);
    return labelCache.get(eventId);
  };
  for (const b of db.prepare('SELECT * FROM bets WHERE user_id = ? ORDER BY created_at DESC').all(userId)) {
    rows.push({
      kind: 'bet', id: b.id, eventId: b.event_id, eventLabel: label(b.event_id),
      market: b.market, selection: b.selection, side: null,
      odds: b.odds, stake: b.stake, status: b.status,
      realised: b.status === 'open' ? null : betRealised(b),
      createdAt: b.created_at, settledAt: b.settled_at,
    });
  }
  for (const o of db.prepare('SELECT * FROM exchange_offers WHERE user_id = ? ORDER BY created_at DESC').all(userId)) {
    rows.push({
      kind: 'offer', id: o.id, eventId: o.event_id, eventLabel: label(o.event_id),
      market: o.market || 'Match Winner', selection: o.selection, side: o.side,
      odds: o.odds, stake: o.stake, matchedStake: o.matched_stake,
      status: o.status, realised: null,
      createdAt: o.created_at, settledAt: o.updated_at || null,
    });
  }
  for (const p of db.prepare(
    'SELECT * FROM exchange_pairs WHERE backer_id = ? OR layer_id = ? ORDER BY created_at DESC',
  ).all(userId, userId)) {
    const isBacker = p.backer_id === userId;
    rows.push({
      kind: 'pair', id: p.id, eventId: p.event_id, eventLabel: label(p.event_id),
      market: p.market || 'Match Winner', selection: p.selection,
      side: isBacker ? 'back' : 'lay',
      odds: p.odds, stake: p.stake, liability: p.liability,
      status: p.status, winner: p.winner || null,
      realised: pairRealisedFor(p, userId),
      createdAt: p.created_at, settledAt: p.settled_at,
    });
  }
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return rows.slice(0, limit);
}

module.exports = {
  pairRealisedFor, pairLockedFor, pairWonAmount, betRealised,
  eventLabel, loadReportData, listBetsForEvent, perUserForEvent,
  matchReport, matchSummaries, userMatchPL, unifiedHistoryForUser,
};
