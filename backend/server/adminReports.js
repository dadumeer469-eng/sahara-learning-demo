'use strict';
// ===========================================================================
// adminReports.js — professional exchange reporting for the admin panel.
// Firestore port (Phase 3). Same report semantics as the SQLite version.
//
// COST RULE (spec §7.3.3): the old loadReportData loaded ALL users +
// bets/offers/pairs at LIMIT 5000 each on every /admin/bets and
// /admin/matches call — up to 15,000+ doc reads per 5 s admin-panel
// cycle. The Firestore version caps each load at 500 rows (the served
// response cap is 500) and orders newest-first, so the panel reads at
// most ~1,500 docs per cycle at absolute worst and a handful at the
// current data volume. Event labels come from the in-memory live store
// only — the legacy events-table fallback is deleted (no events
// collection exists).
// ===========================================================================
const { queryRows, getDocsByIds } = require('./firestore');

function pairRealisedFor(pair, userId) {
  const isBacker = pair.backer_id === userId;
  const isLayer = pair.layer_id === userId;
  if (!isBacker && !isLayer) return null;
  if (pair.winner === 'backer') return isBacker ? pair.liability : -pair.liability;
  if (pair.winner === 'layer') return isBacker ? -pair.stake : pair.stake;
  if (pair.winner === 'void') return 0;
  return null;
}

function pairLockedFor(pair, userId) {
  if (pair.backer_id === userId) return pair.stake;
  if (pair.layer_id === userId) return pair.liability;
  return 0;
}

function pairWonAmount(pair, userId) {
  if (pair.status !== 'settled') return 0;
  const won = (pair.winner === 'backer' && pair.backer_id === userId)
    || (pair.winner === 'layer' && pair.layer_id === userId);
  return won ? pair.stake + pair.liability : 0;
}

function betRealised(bet) {
  if (bet.status === 'won') return Math.round(bet.potential_return - bet.stake);
  if (bet.status === 'lost') return -bet.stake;
  return 0;
}

function eventLabel(liveStore, eventId) {
  const ev = liveStore ? liveStore.getEvent(eventId) : null;
  if (ev) {
    return {
      eventId, label: `${ev.home} vs ${ev.away}`,
      league: ev.league || null, status: ev.status || null,
    };
  }
  return { eventId, label: eventId, league: null, status: null };
}

const inScope = (scopeIds, userId) => !scopeIds || scopeIds.includes(userId);

// Bounded bulk load: users map + newest 500 bets/offers/pairs each.
const REPORT_ROW_LIMIT = 500;
async function loadReportData() {
  const users = new Map();
  for (const u of await queryRows('users', { orderBy: ['createdAt', 'asc'] })) {
    users.set(u.id, { email: u.email, isBot: u.is_bot === true });
  }
  const bets = await queryRows('bets', { orderBy: ['createdAt', 'desc'], limit: REPORT_ROW_LIMIT });
  const offers = await queryRows('exchange_offers', { orderBy: ['createdAt', 'desc'], limit: REPORT_ROW_LIMIT });
  const pairs = await queryRows('exchange_pairs', { orderBy: ['createdAt', 'desc'], limit: REPORT_ROW_LIMIT });
  return { users, bets, offers, pairs };
}

// LOAD RULE (low-load, 2 Dec 2026): per-event / per-user scoping where the
// caller knows the scope. The single-event report and the per-user P/L
// used to load the whole bundle above (ALL users + newest 500 rows of
// each kind GLOBALLY) — at any real volume that is ~1,500+ reads for a
// report about one match. These variants load only the rows that belong
// to the event / user, plus the user docs actually referenced by those
// rows. Output is identical to the full bundle at any volume where the
// global 500-cap does not truncate the event's/user's own rows (the
// scoped cap is per-event/per-user, so it is strictly more complete
// when the global cap would have hidden rows).
//
// INDEX RULE: the scoped queries use SINGLE-FIELD filters only
// (eventId ==, userId ==, backerId ==, layerId ==) — served by the
// automatic single-field indexes, so they need NO new composite index
// in production (0 of the 46 composite indexes are deployed yet — see
// Phase 3 report — and a new composite requirement would 500 live).
// Rows are sorted newest-first in JS (the consumers sort again anyway).
const byCreatedDesc = (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || ''));

async function usersForRows(bets, offers, pairs) {
  const ids = [...new Set([
    ...bets.map((b) => b.user_id),
    ...offers.map((o) => o.user_id),
    ...pairs.map((p) => p.backer_id),
    ...pairs.map((p) => p.layer_id),
  ].filter(Boolean))];
  const users = new Map();
  for (const u of await getDocsByIds('users', ids)) {
    users.set(u.id, { email: u.email, isBot: u.is_bot === true });
  }
  return users;
}

async function loadReportDataForEvent(eventId) {
  const bets = (await queryRows('bets', {
    filters: [['eventId', '==', eventId]], limit: REPORT_ROW_LIMIT,
  })).sort(byCreatedDesc);
  const offers = (await queryRows('exchange_offers', {
    filters: [['eventId', '==', eventId]], limit: REPORT_ROW_LIMIT,
  })).sort(byCreatedDesc);
  const pairs = (await queryRows('exchange_pairs', {
    filters: [['eventId', '==', eventId]], limit: REPORT_ROW_LIMIT,
  })).sort(byCreatedDesc);
  return { users: await usersForRows(bets, offers, pairs), bets, offers, pairs };
}

async function loadReportDataForUser(userId) {
  const bets = await queryRows('bets', {
    filters: [['userId', '==', userId]], orderBy: ['createdAt', 'desc'], limit: REPORT_ROW_LIMIT,
  });
  const offers = await queryRows('exchange_offers', {
    filters: [['userId', '==', userId]], orderBy: ['createdAt', 'desc'], limit: REPORT_ROW_LIMIT,
  });
  const pairsBacker = await queryRows('exchange_pairs', {
    filters: [['backerId', '==', userId]], orderBy: ['createdAt', 'desc'], limit: REPORT_ROW_LIMIT,
  });
  const pairsLayer = await queryRows('exchange_pairs', {
    filters: [['layerId', '==', userId]], orderBy: ['createdAt', 'desc'], limit: REPORT_ROW_LIMIT,
  });
  const seen = new Set();
  const pairs = [];
  for (const p of [...pairsBacker, ...pairsLayer]) {
    if (!seen.has(p.id)) { seen.add(p.id); pairs.push(p); }
  }
  pairs.sort(byCreatedDesc);
  return { users: await usersForRows(bets, offers, pairs), bets, offers, pairs };
}

async function listBetsForEvent(liveStore, eventId, scopeIds, data) {
  const d = data || await loadReportData();
  const users = d.users;
  const emailOf = (id) => (users.get(id) || {}).email || null;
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
    if (scopeIds && (bots.has(p.backer_id) || bots.has(p.layer_id))) continue;
    rows.push({
      kind: 'pair', id: p.id,
      backerId: p.backer_id, backerEmail: emailOf(p.backer_id),
      layerId: p.layer_id, layerEmail: emailOf(p.layer_id),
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

async function perUserForEvent(eventId, scopeIds, data) {
  const d = data || await loadReportData();
  const users = new Map();
  for (const [id, u] of d.users) {
    if (!u.isBot) users.set(id, u.email);
  }
  const bots = new Set([...d.users.entries()].filter(([, u]) => u.isBot).map(([id]) => id));
  const acc = new Map();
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

async function matchReport(liveStore, eventId, scopeIds, data) {
  const d = data || await loadReportData();
  const info = eventLabel(liveStore, eventId);
  const users = await perUserForEvent(eventId, scopeIds, d);
  const bets = await listBetsForEvent(liveStore, eventId, scopeIds, d);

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
  if (scopeIds !== null) {
    delete out.adminProfit;
    delete out.adminLoss;
    delete out.adminNet;
  }
  return out;
}

async function matchSummaries(liveStore, scopeIds, data) {
  const d = data || await loadReportData();
  const ids = new Set();
  for (const b of d.bets) ids.add(b.event_id);
  for (const o of d.offers) ids.add(o.event_id);
  for (const p of d.pairs) ids.add(p.event_id);
  const out = [];
  for (const eventId of ids) {
    const r = await matchReport(liveStore, eventId, scopeIds, d);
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

async function userMatchPL(liveStore, userId, data) {
  const d = data || await loadReportDataForUser(userId);
  const eventIds = new Set();
  for (const b of d.bets) if (b.user_id === userId) eventIds.add(b.event_id);
  for (const o of d.offers) if (o.user_id === userId) eventIds.add(o.event_id);
  for (const p of d.pairs) {
    if (p.backer_id === userId || p.layer_id === userId) eventIds.add(p.event_id);
  }
  const rows = [];
  for (const eventId of eventIds) {
    const users = await perUserForEvent(eventId, null, d);
    const me = users.find((u) => u.userId === userId);
    if (!me) continue;
    const info = eventLabel(liveStore, eventId);
    rows.push({
      eventId, label: info.label, league: info.league, status: info.status,
      staked: me.staked, wonAmount: me.wonAmount, net: me.net,
      openStake: me.openStake, bets: me.bets,
    });
  }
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

async function unifiedHistoryForUser(liveStore, userId, limit = 200) {
  const rows = [];
  const labelCache = new Map();
  const label = (eventId) => {
    if (!labelCache.has(eventId)) labelCache.set(eventId, eventLabel(liveStore, eventId).label);
    return labelCache.get(eventId);
  };
  // LOW-LOAD: each query is capped at `limit` (default 200). The merged
  // result keeps the newest `limit` rows overall, and the newest `limit`
  // overall can contain at most `limit` rows of any one kind — so a
  // per-kind cap of `limit` is EXACT, not a truncation. (Was unbounded:
  // a heavy user loaded their entire history on every detail view.)
  const bets = await queryRows('bets', { filters: [['userId', '==', userId]], orderBy: ['createdAt', 'desc'], limit });
  for (const b of bets) {
    rows.push({
      kind: 'bet', id: b.id, eventId: b.event_id, eventLabel: label(b.event_id),
      market: b.market, selection: b.selection, side: null,
      odds: b.odds, stake: b.stake, status: b.status,
      realised: b.status === 'open' ? null : betRealised(b),
      createdAt: b.created_at, settledAt: b.settled_at,
    });
  }
  const offers = await queryRows('exchange_offers', { filters: [['userId', '==', userId]], orderBy: ['createdAt', 'desc'], limit });
  for (const o of offers) {
    rows.push({
      kind: 'offer', id: o.id, eventId: o.event_id, eventLabel: label(o.event_id),
      market: o.market || 'Match Winner', selection: o.selection, side: o.side,
      odds: o.odds, stake: o.stake, matchedStake: o.matched_stake,
      status: o.status, realised: null,
      createdAt: o.created_at, settledAt: o.updated_at || null,
    });
  }
  const pairsBacker = await queryRows('exchange_pairs', { filters: [['backerId', '==', userId]], orderBy: ['createdAt', 'desc'], limit });
  const pairsLayer = await queryRows('exchange_pairs', { filters: [['layerId', '==', userId]], orderBy: ['createdAt', 'desc'], limit });
  const seenPairs = new Set();
  for (const p of [...pairsBacker, ...pairsLayer]) {
    if (seenPairs.has(p.id)) continue;
    seenPairs.add(p.id);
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
  eventLabel, loadReportData, loadReportDataForEvent, loadReportDataForUser,
  listBetsForEvent, perUserForEvent,
  matchReport, matchSummaries, userMatchPL, unifiedHistoryForUser,
};
