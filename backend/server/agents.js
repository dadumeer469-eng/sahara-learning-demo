'use strict';
// Agent hierarchy + differential commission helpers (master-admin rebuild,
// MASTER_ADMIN_RESEARCH.md §13). Pure functions over the SQLite db — no
// HTTP here, so the same code is used by the routes and the tests.
// DEMO ONLY: all amounts are virtual play credits.
//
// Hierarchy: master admin ('admin', parent NULL) -> agent ('agent') ->
// player ('user'). Every agent/player has exactly one parent_id.
// Two rules, enforced in the backend:
//   1. A child can never exceed its parent: commission % <= parent's %,
//      allocated credit <= parent's remaining credit.
//   2. Visibility follows the tree: a query returns only the viewer's
//      downline (master admin sees everything).
//
// Commission (differential model): each tier earns (own rate − downline
// rate) on the downline's settled GGR. With the two-tier demo tree the
// agent earns its own rate on its players' settled GGR and the master
// earns (master rate − agent rate) on the same GGR. Computed from
// SETTLED bets only; rounding happens once, at the period total.

function isMaster(u) { return u && u.role === 'admin'; }
function isAgent(u) { return u && u.role === 'agent'; }

// All user ids in the subtree rooted at rootId (root included). BFS over
// parent_id; the tree is small in this demo, so a loop is fine.
function downlineIds(db, rootId) {
  const ids = [rootId];
  const seen = new Set([rootId]);
  for (let i = 0; i < ids.length; i += 1) {
    const kids = db.prepare('SELECT id FROM users WHERE parent_id = ?').all(ids[i]);
    for (const k of kids) {
      if (!seen.has(k.id)) { seen.add(k.id); ids.push(k.id); }
    }
  }
  return ids;
}

// Ids visible to a viewer: master sees all (null = no filter), an agent
// sees its own downline, a player sees only itself.
function visibleIds(db, viewer) {
  if (isMaster(viewer)) return null;
  return downlineIds(db, viewer.id);
}

function isInDownline(db, viewer, targetId) {
  if (!viewer || !targetId) return false;
  if (isMaster(viewer)) return true;
  if (viewer.id === targetId) return true;
  return downlineIds(db, viewer.id).includes(targetId);
}

// Walk the parent chain: returns the blocked ancestor (or the user
// itself) or null. A blocked agent freezes its whole downline instantly.
function blockedAncestor(db, user) {
  let cur = user;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.blocked) return cur;
    if (!cur.parent_id) return null;
    cur = db.prepare('SELECT * FROM users WHERE id = ?').get(cur.parent_id);
  }
  return null;
}

// Credit already extended by an account = balances + open stakes of its
// downline players (their balance is credit the parent gave them; their
// open stake is credit already committed). Master admin is uncapped.
function creditUsed(db, accountId) {
  const ids = downlineIds(db, accountId).filter((x) => x !== accountId);
  if (!ids.length) return 0;
  const ph = ids.map(() => '?').join(',');
  const bal = db.prepare(`SELECT COALESCE(SUM(balance), 0) s FROM users WHERE id IN (${ph})`).get(...ids).s;
  const open = db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE user_id IN (${ph}) AND status = 'open'`).get(...ids).s;
  return bal + open;
}

function remainingCredit(db, account) {
  if (isMaster(account)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (account.credit_limit || 0) - creditUsed(db, account.id));
}

// ISO week string, e.g. 2026-W48. Monday is the first day.
function isoWeek(d) {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function currentPeriod() { return isoWeek(new Date()); }

// [start, end) ISO date range (UTC) for an ISO week period.
function periodRange(period) {
  const m = /^(\d{4})-W(\d{2})$/.exec(period || '');
  if (!m) return null;
  const year = Number(m[1]); const week = Number(m[2]);
  if (week < 1 || week > 53) return null;
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const day = jan4.getUTCDay() || 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - (day - 1) + (week - 1) * 7);
  const end = new Date(monday);
  end.setUTCDate(monday.getUTCDate() + 7);
  return { start: monday.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

// Settled-bookmaker stats for a set of player ids in a period (by
// settled_at date). GGR = stakes − payouts on settled bets; a won bet
// pays potential_return, a lost bet pays 0. Refunded/voided bets add 0.
function settledStats(db, playerIds, period) {
  const range = periodRange(period);
  if (!playerIds.length || !range) return { turnover: 0, ggr: 0, settledBets: 0 };
  const ph = playerIds.map(() => '?').join(',');
  const row = db.prepare(`SELECT COUNT(*) AS n,
      COALESCE(SUM(stake), 0) AS turnover,
      COALESCE(SUM(stake - CASE WHEN status = 'won' THEN potential_return ELSE 0 END), 0) AS ggr
      FROM bets WHERE user_id IN (${ph}) AND status IN ('won', 'lost')
      AND date(settled_at) >= ? AND date(settled_at) < ?`)
    .get(...playerIds, range.start, range.end);
  return { turnover: row.turnover, ggr: row.ggr, settledBets: row.n };
}

// Open exposure (potential profit at risk) for a set of user ids.
function openExposure(db, userIds) {
  if (!userIds.length) return { openBets: 0, openStake: 0, exposure: 0 };
  const ph = userIds.map(() => '?').join(',');
  const row = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(stake), 0) AS stake,
      COALESCE(SUM(potential_return - stake), 0) AS exposure
      FROM bets WHERE user_id IN (${ph}) AND status = 'open'`).get(...userIds);
  return { openBets: row.n, openStake: row.stake, exposure: row.exposure };
}

// Full per-agent stats for the master agents list / agent detail.
function agentStats(db, agent, period) {
  const ids = downlineIds(db, agent.id);
  const playerIds = db.prepare(`SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) AND COALESCE(role, 'user') = 'user'`)
    .all(...ids).map((r) => r.id);
  const playersCount = playerIds.length;
  const used = creditUsed(db, agent.id);
  const settled = settledStats(db, playerIds, period || currentPeriod());
  const open = openExposure(db, ids);
  const turnoverAll = playerIds.length
    ? db.prepare(`SELECT COALESCE(SUM(stake), 0) s FROM bets WHERE user_id IN (${playerIds.map(() => '?').join(',')})`).get(...playerIds).s
    : 0;
  const rate = agent.commission_pct || 0;
  // Differential commission for this period, rounded once at the total.
  const commissionEarned = Math.round(settled.ggr * rate / 100);
  return {
    id: agent.id, email: agent.email, username: agent.username,
    name: `${agent.firstname || ''} ${agent.lastname || ''}`.trim() || agent.username,
    parentId: agent.parent_id || null, blocked: Boolean(agent.blocked),
    createdAt: agent.created_at,
    creditLimit: agent.credit_limit || 0, creditUsed: used,
    remainingCredit: Math.max(0, (agent.credit_limit || 0) - used),
    balance: agent.balance, commissionPct: rate,
    playersCount, turnover: turnoverAll, openExposure: open.exposure,
    openBets: open.openBets, openStake: open.openStake,
    ggr: settled.ggr, settledTurnover: settled.turnover,
    settledBets: settled.settledBets, commissionEarned, period: period || currentPeriod(),
  };
}

// Master override on one agent's downline GGR: (master rate − agent rate).
function masterOverride(db, agent, ggr) {
  const master = db.prepare("SELECT * FROM users WHERE role = 'admin' LIMIT 1").get();
  const masterRate = master ? (master.commission_pct || 0) : 0;
  const diff = Math.max(0, masterRate - (agent.commission_pct || 0));
  return { masterRate, differential: diff, amount: Math.round(ggr * diff / 100) };
}

module.exports = {
  isMaster, isAgent, downlineIds, visibleIds, isInDownline, blockedAncestor,
  creditUsed, remainingCredit, isoWeek, currentPeriod, periodRange,
  settledStats, openExposure, agentStats, masterOverride,
};
