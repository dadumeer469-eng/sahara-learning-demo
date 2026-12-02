'use strict';
// Agent hierarchy + differential commission helpers (Firestore port,
// Phase 3). Same rules as the SQLite version; every function is async
// now. Tree walks are bounded Firestore queries (children by parentId);
// downline/balance aggregates chunk Firestore `in` lists at 30 and
// filter status/date in JS (Firestore allows only one `in` per query,
// and range + `in` combos need composite indexes — the JS filter keeps
// the query surface to single-field indexes).
const {
  getUserById, getDocsByIds, listUsersByParent, queryRows,
} = require('./firestore');

const chunk = (arr, n = 30) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

function isMaster(u) { return u && u.role === 'admin'; }
function isAgent(u) { return u && u.role === 'agent'; }

// All user ids in the subtree rooted at rootId (root included). BFS over
// parent_id; the tree is small, so a loop of single-field queries is fine.
async function downlineIds(rootId) {
  const ids = [rootId];
  const seen = new Set([rootId]);
  for (let i = 0; i < ids.length; i += 1) {
    const kids = await listUsersByParent(ids[i]);
    for (const k of kids) {
      if (!seen.has(k.id)) { seen.add(k.id); ids.push(k.id); }
    }
  }
  return ids;
}

// Ids visible to a viewer: master sees all (null = no filter), an agent
// sees its own downline, a player sees only itself.
async function visibleIds(viewer) {
  if (isMaster(viewer)) return null;
  return downlineIds(viewer.id);
}

async function isInDownline(viewer, targetId) {
  if (!viewer || !targetId) return false;
  if (isMaster(viewer)) return true;
  if (viewer.id === targetId) return true;
  return (await downlineIds(viewer.id)).includes(targetId);
}

// Walk the parent chain: returns the blocked ancestor (or the user
// itself) or null. Kept for compatibility; the request path uses the
// denormalised `ancestor_blocked` field on the user doc instead (zero
// extra reads — see requireUser in server/index.js).
async function blockedAncestor(user) {
  let cur = user;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.blocked) return cur;
    if (!cur.parent_id) return null;
    cur = await getUserById(cur.parent_id);
  }
  return null;
}

// Credit already extended by an account = balances + open stakes of its
// downline players. Master admin is uncapped.
// LOW-LOAD: `ids` accepts a precomputed downline (agentStats already walked
// the tree once) so the BFS is not run twice per agentStats call.
async function creditUsed(accountId, ids) {
  const all = ids || await downlineIds(accountId);
  const list = all.filter((x) => x !== accountId);
  if (!list.length) return 0;
  const users = await getDocsByIds('users', list);
  const bal = users.reduce((s, u) => s + (u.balance || 0), 0);
  let open = 0;
  for (const c of chunk(list)) {
    const bets = await queryRows('bets', { filters: [['userId', 'in', c], ['status', '==', 'open']] });
    open += bets.reduce((s, b) => s + (b.stake || 0), 0);
  }
  return bal + open;
}

async function remainingCredit(account) {
  if (isMaster(account)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (account.credit_limit || 0) - (await creditUsed(account.id)));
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
// settled_date, a YYYY-MM-DD string stored at settle time). GGR =
// stakes − payouts on settled bets; a won bet pays potential_return,
// a lost bet pays 0. Refunded/voided bets add 0.
async function settledStats(playerIds, period) {
  const range = periodRange(period);
  if (!playerIds.length || !range) return { turnover: 0, ggr: 0, settledBets: 0 };
  let turnover = 0; let ggr = 0; let n = 0;
  for (const c of chunk(playerIds)) {
    const bets = await queryRows('bets', { filters: [['userId', 'in', c]] });
    for (const b of bets) {
      if (b.status !== 'won' && b.status !== 'lost') continue;
      const d = b.settled_date || (b.settled_at || '').slice(0, 10);
      if (!d || d < range.start || d >= range.end) continue;
      turnover += b.stake || 0;
      ggr += (b.stake || 0) - (b.status === 'won' ? Math.round(b.potential_return || 0) : 0);
      n += 1;
    }
  }
  return { turnover, ggr, settledBets: n };
}

// Open exposure (potential profit at risk) for a set of user ids.
async function openExposure(userIds) {
  if (!userIds.length) return { openBets: 0, openStake: 0, exposure: 0 };
  let n = 0; let stake = 0; let exposure = 0;
  for (const c of chunk(userIds)) {
    const bets = await queryRows('bets', { filters: [['userId', 'in', c], ['status', '==', 'open']] });
    for (const b of bets) {
      n += 1;
      stake += b.stake || 0;
      exposure += (b.potential_return || 0) - (b.stake || 0);
    }
  }
  return { openBets: n, openStake: stake, exposure };
}

// LOW-LOAD: one pass over a downline's bets instead of three separate
// full scans. agentStats used to call settledStats (ALL bets of the
// players) + openExposure (open bets of the downline) + a third loop
// summing ALL bets of the players again for turnover — 2x all bets +
// 1x open bets, every call. This single per-chunk scan computes all
// three aggregates with EXACTLY the same math:
//   - settled turnover/GGR/settledBets: won/lost bets of PLAYER ids whose
//     settled_date falls in the period (same as settledStats).
//   - turnoverAll: stakes of ALL bets of PLAYER ids, any status/period
//     (same as agentStats' old turnover loop).
//   - openBets/openStake/exposure: status == 'open' bets of ALL downline
//     ids (same as openExposure).
// `userIds` is the whole downline (superset), `playerIds` the players.
async function betAggregates(userIds, playerIds, period) {
  const range = periodRange(period);
  const playerSet = new Set(playerIds);
  let turnover = 0; let ggr = 0; let settledBets = 0; let turnoverAll = 0;
  let openBets = 0; let openStake = 0; let exposure = 0;
  for (const c of chunk(userIds)) {
    const bets = await queryRows('bets', { filters: [['userId', 'in', c]] });
    for (const b of bets) {
      if (playerSet.has(b.user_id)) {
        turnoverAll += b.stake || 0;
        if (range && (b.status === 'won' || b.status === 'lost')) {
          const d = b.settled_date || (b.settled_at || '').slice(0, 10);
          if (d && d >= range.start && d < range.end) {
            turnover += b.stake || 0;
            ggr += (b.stake || 0) - (b.status === 'won' ? Math.round(b.potential_return || 0) : 0);
            settledBets += 1;
          }
        }
      }
      if (b.status === 'open') {
        openBets += 1;
        openStake += b.stake || 0;
        exposure += (b.potential_return || 0) - (b.stake || 0);
      }
    }
  }
  return { turnover, ggr, settledBets, turnoverAll, openBets, openStake, exposure };
}

// Full per-agent stats for the master agents list / agent detail.
async function agentStats(agent, period) {
  const ids = await downlineIds(agent.id);
  const users = await getDocsByIds('users', ids);
  const playerIds = users.filter((u) => (u.role || 'user') === 'user').map((u) => u.id);
  const playersCount = playerIds.length;
  const used = await creditUsed(agent.id, ids);
  const agg = await betAggregates(ids, playerIds, period || currentPeriod());
  const rate = agent.commission_pct || 0;
  const commissionEarned = Math.round(agg.ggr * rate / 100);
  return {
    id: agent.id, email: agent.email, username: agent.username,
    name: `${agent.firstname || ''} ${agent.lastname || ''}`.trim() || agent.username,
    parentId: agent.parent_id || null, blocked: Boolean(agent.blocked),
    createdAt: agent.created_at,
    creditLimit: agent.credit_limit || 0, creditUsed: used,
    remainingCredit: Math.max(0, (agent.credit_limit || 0) - used),
    balance: agent.balance, commissionPct: rate,
    playersCount, turnover: agg.turnoverAll, openExposure: agg.exposure,
    openBets: agg.openBets, openStake: agg.openStake,
    ggr: agg.ggr, settledTurnover: agg.turnover,
    settledBets: agg.settledBets, commissionEarned, period: period || currentPeriod(),
  };
}

// Master override on one agent's downline GGR: (master rate − agent rate).
async function masterOverride(agent, ggr) {
  const masters = await queryRows('users', { filters: [['role', '==', 'admin']], limit: 1 });
  const master = masters[0] || null;
  const masterRate = master ? (master.commission_pct || 0) : 0;
  const diff = Math.max(0, masterRate - (agent.commission_pct || 0));
  return { masterRate, differential: diff, amount: Math.round(ggr * diff / 100) };
}

module.exports = {
  isMaster, isAgent, downlineIds, visibleIds, isInDownline, blockedAncestor,
  creditUsed, remainingCredit, isoWeek, currentPeriod, periodRange,
  settledStats, openExposure, agentStats, masterOverride,
};
