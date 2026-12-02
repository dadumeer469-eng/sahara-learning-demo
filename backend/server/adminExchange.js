'use strict';
// ===========================================================================
// adminExchange.js — master-only Exchange Ops reporting (worker D,
// "SAHARA CRICKET — BETFAIR-STYLE PROFESSIONAL EXCHANGE ENGINE"),
// Firestore port (merge, 2 Dec 2026).
//
// Read-only aggregates over the DURABLE collections (exchange_offers /
// exchange_pairs / bets / transactions / commission_entries / users)
// plus the in-memory live store (locks + source health). Every figure
// is computed server-side from real data — nothing is invented, and
// nothing here ever places a bet, moves money, or changes a lock.
//
// Definitions (all amounts are virtual play credits):
//   totalMatchedVolume      SUM(stake) over ALL exchange_pairs ever
//                           matched (open + settled + refunded).
//   totalOpenPositions      COUNT of exchange_pairs with status 'open'.
//   totalBackExposure       SUM(stake) over open pairs — what backers
//                           stand to lose on open positions.
//   totalLayLiability       SUM(liability) over open pairs — what layers
//                           stand to lose on open positions.
//   totalOutstandingExposure  back exposure + lay liability + unmatched
//                           escrow still held on open/partial offers.
//   totalFloatingPl         { bestCase, worstCase } — the HOUSE's
//                           unrealised P/L range on open positions. The
//                           house is the two disclosed liquidity bots
//                           (is_bot = 1, see adminReports.js); a pair's
//                           outcome is unknown, so a single number would
//                           be invented — the honest figure is the range
//                           over the two possible outcomes, summed over
//                           every open bot pair and every open legacy bet
//                           (house keeps a lost stake, pays
//                           potential_return - stake on a win).
//   totalSettledPl          house realised P/L: bots' realised P/L on
//                           settled pairs + legacy house net (lost stakes
//                           − won payouts), reusing adminReports.js.
//   commissionRevenue       SUM(amount) over commission_entries (signed:
//                           commission minus reversals). The exchange
//                           itself is commission-free today, so this is
//                           normally 0 — it reports what the ledger says,
//                           never a derived rate.
//   suspendedMarkets        liveStore.getCurrentLocks() (same source as
//                           GET /admin/verify/market-locks).
//   pendingSettlements      open pairs grouped by event — positions
//                           awaiting a result.
//   sourceHealth            sourceHealth.getSourceHealth(liveStore)
//                           (same source as /admin/verify/source-health).
//   reconciliation          unified check (coordinator merge, 2 Dec
//                           2026): B's double-entry ledger check
//                           (server/ledger.js reconcileLedger) PLUS the
//                           transactions-chain check below (each row's
//                           balance_after chains exactly, last row ==
//                           live balance). Both must pass.
//
// AGENT GUARDS (enforced by the routes in server/index.js, proven in
// backend/tests/admin-exchange-ops.test.js): these endpoints are
// master-only (requireAdmin — agents get 403, unauthenticated 401).
// Agents can never modify source odds (no such endpoint exists — the
// only odds ingest is POST /api/scraped-rates, which requires the
// X-Scraper-Key, never a user JWT), never bypass a market lock
// (verifyOffer refuses with 409 MARKET_LOCKED regardless of role),
// and never manipulate settlements (every settle route is
// requireAdmin).
//
// Firestore notes: every function is async and takes `_db` first
// (ignored — Firestore access goes through server/firestore.js).
// Single-field filters are preferred; multi-field conditions are
// applied in JS to avoid composite-index requirements on the
// reporting paths.
// ===========================================================================

const { pairRealisedFor, betRealised } = require('./adminReports');
const sourceHealth = require('./sourceHealth');
const ledger = require('./ledger'); // single source of truth for ledger checks (worker B)
const { queryRows, getDocsByIds } = require('./firestore');

const SETTLEMENT_ROW_LIMIT = 200;
const EXPOSURE_ROW_LIMIT = 500;

// House (liquidity bot) ids — the disclosed market-making accounts.
async function botIds(_db) {
  const bots = await queryRows('users', { filters: [['isBot', '==', true]] });
  return bots.map((r) => r.id);
}

async function emailMap(_db) {
  const m = new Map();
  for (const u of await queryRows('users')) {
    m.set(u.id, { email: u.email, isBot: u.is_bot === true });
  }
  return m;
}

function eventLabel(_db, liveStore, eventId) {
  if (liveStore) {
    const ev = liveStore.getEvent(eventId);
    if (ev) return `${ev.home} vs ${ev.away}`;
  }
  // No events collection in Firestore — events live in liveStore only.
  return eventId;
}

// ---------------------------------------------------------------------------
// Ledger reconciliation — UNIFIED (coordinator merge, 2 Dec 2026).
//
// Two layers, both must pass for ledgerBalanced=true:
//   (a) server/ledger.js reconcileLedger — the Firestore check: every
//       transactions row well-formed with a real user, no negative
//       balances (the transactions row IS the ledger — there is no
//       second table to mismatch against, so unledgered rows cannot
//       exist by construction).
//   (b) reconcileTransactionChain below — the transactions-chain check:
//       each row's balance_after == previous row's balance_after + amount
//       for the same user, and each user's LAST row must equal their live
//       users.balance. Any break is summed into balanceMismatch in credits.
//   debitTotal  = SUM(|amount|) over negative rows (credits out)
//   creditTotal = SUM(amount) over positive rows (credits in)
// The full double-entry detail is returned as ledgerCheck so the
// dashboard can show exactly what failed.
// ---------------------------------------------------------------------------
async function reconcileLedger(_db) {
  const chain = await reconcileTransactionChain(_db);
  let entryCheck = null;
  try {
    entryCheck = await ledger.reconcileLedger(_db);
  } catch (e) {
    entryCheck = { ok: false, error: String((e && e.message) || e) };
  }
  const balanced = entryCheck.ok === true && chain.balanceMismatch === 0;
  // Response shape is exactly D's original five fields — the full
  // double-entry detail lives at GET /admin/ledger/reconcile (worker B).
  return {
    ledgerBalanced: balanced,
    debitTotal: chain.debitTotal,
    creditTotal: chain.creditTotal,
    balanceMismatch: chain.balanceMismatch,
    transactionCount: chain.transactionCount,
  };
}

async function reconcileTransactionChain(_db) {
  // Full-table read (bounded by the demo's small transaction history);
  // sorted in JS — no composite index needed.
  const txns = (await queryRows('transactions')).sort((a, b) =>
    String(a.user_id || '').localeCompare(String(b.user_id || ''))
    || String(a.created_at || '').localeCompare(String(b.created_at || ''))
    || String(a.id || '').localeCompare(String(b.id || '')));
  let debitTotal = 0;
  let creditTotal = 0;
  let balanceMismatch = 0;
  const lastByUser = new Map(); // userId -> last balance_after seen
  for (const t of txns) {
    if (t.amount > 0) creditTotal += t.amount;
    else if (t.amount < 0) debitTotal += -t.amount;
    if (lastByUser.has(t.user_id)) {
      const expected = lastByUser.get(t.user_id) + t.amount;
      if (expected !== t.balance_after) {
        balanceMismatch += Math.abs(t.balance_after - expected);
      }
    }
    lastByUser.set(t.user_id, t.balance_after);
  }
  // Last recorded balance must be the live balance.
  const userIds = [...lastByUser.keys()];
  const users = await getDocsByIds('users', userIds);
  const live = new Map(users.map((u) => [u.id, u.balance]));
  for (const [userId, lastAfter] of lastByUser) {
    const bal = live.get(userId);
    if (bal !== undefined && bal !== lastAfter) {
      balanceMismatch += Math.abs(bal - lastAfter);
    }
  }
  return {
    ledgerBalanced: balanceMismatch === 0,
    debitTotal,
    creditTotal,
    balanceMismatch,
    transactionCount: txns.length,
  };
}

// ---------------------------------------------------------------------------
// Admin-issued credit audit — who issued demo money, to whom, how much,
// when. Source: admin_audit_log (every credit add/withdraw/top-up/
// top-down/promo grant is audit-logged with the acting admin's email).
// OWNER RULE (2 Dec 2026, 07:50 PKT): demo money is issued ONLY by the
// master admin. The audit trail is the proof: each row names the admin
// who moved the money. Amount/target are parsed best-effort from the
// audit detail string (formats: "user@email +500 (balance 1000 ->
// 1500)", "user@email +500", "Title -> user@email +500"); the raw
// detail is always returned alongside, so a parse miss never hides a
// row.
// ---------------------------------------------------------------------------
const CREDIT_AUDIT_ACTIONS = [
  'user.credit.add',
  'user.credit.withdraw',
  'agent.credit.topup',
  'agent.credit.topdown',
  'topup',
  'deduct',
  'promo.grant',
];
const CREDIT_AUDIT_LIMIT = 50;

async function recentCreditIssuance(_db) {
  const rows = await queryRows('admin_audit_log', {
    filters: [['action', 'in', CREDIT_AUDIT_ACTIONS]], limit: 100,
  });
  return rows
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, CREDIT_AUDIT_LIMIT)
    .map((r) => {
      const detail = r.detail || '';
      const amountMatch = /([+-]\d+)/.exec(detail);
      const emailMatch = /([^\s]+@[^\s,)]+)/.exec(detail);
      return {
        adminId: r.admin_id,
        adminEmail: r.admin_email,
        action: r.action,
        targetEmail: emailMatch ? emailMatch[1] : null,
        amount: amountMatch ? Number(amountMatch[1]) : null,
        detail,
        createdAt: r.created_at,
      };
    });
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------
async function exchangeOverview(_db, liveStore) {
  const pairs = await queryRows('exchange_pairs');
  const openPairs = pairs.filter((p) => p.status === 'open');
  const settledPairs = pairs.filter((p) => p.status === 'settled');
  const totalMatchedVolume = pairs.reduce((s, p) => s + p.stake, 0);
  const totalBackExposure = openPairs.reduce((s, p) => s + p.stake, 0);
  const totalLayLiability = openPairs.reduce((s, p) => s + p.liability, 0);
  const openOffers = await queryRows('exchange_offers', {
    filters: [['status', 'in', ['open', 'partially_matched']]],
  });
  const unmatchedEscrow = openOffers.reduce((s, o) => s + (o.escrow_held || 0), 0);
  const totalOutstandingExposure = totalBackExposure + totalLayLiability + unmatchedEscrow;

  // House floating range (bots only — see the header comment).
  const bots = new Set(await botIds(_db));
  let bestCase = 0;
  let worstCase = 0;
  for (const p of openPairs) {
    for (const userId of [p.backer_id, p.layer_id]) {
      if (!bots.has(userId)) continue;
      const isBacker = p.backer_id === userId;
      // Outcome 1: backer wins. Outcome 2: layer wins. (Void pays 0.)
      const ifBackerWins = isBacker ? p.liability : -p.liability;
      const ifLayerWins = isBacker ? -p.stake : p.stake;
      bestCase += Math.max(ifBackerWins, ifLayerWins);
      worstCase += Math.min(ifBackerWins, ifLayerWins);
    }
  }
  // Open legacy bookmaker bets: the house keeps the stake if the bet
  // loses and pays (potential_return - stake) if it wins.
  const openBets = (await queryRows('bets', {
    filters: [['status', '==', 'open']],
  }));
  for (const b of openBets) {
    const winCost = Math.round(b.potential_return) - b.stake;
    bestCase += Math.max(b.stake, -winCost);
    worstCase += Math.min(b.stake, -winCost);
  }

  // House settled P/L (bots' realised on settled pairs + legacy net).
  let totalSettledPl = 0;
  for (const p of settledPairs) {
    for (const userId of [p.backer_id, p.layer_id]) {
      if (!bots.has(userId)) continue;
      const realised = pairRealisedFor(p, userId);
      if (realised !== null) totalSettledPl += realised;
    }
  }
  const settledBets = await queryRows('bets', {
    filters: [['status', 'in', ['won', 'lost']]],
  });
  for (const b of settledBets) {
    totalSettledPl += b.status === 'lost' ? b.stake : -betRealised(b);
  }

  const commissionEntries = await queryRows('commission_entries');
  const commissionRevenue = commissionEntries.reduce((s, e) => s + (e.amount || 0), 0);

  // Pending settlements: open pairs grouped by event.
  const byEvent = new Map();
  for (const p of openPairs) {
    if (!byEvent.has(p.event_id)) {
      byEvent.set(p.event_id, {
        eventId: p.event_id, label: eventLabel(_db, liveStore, p.event_id),
        openPairs: 0, totalStake: 0, totalLiability: 0, oldestCreatedAt: p.created_at,
      });
    }
    const g = byEvent.get(p.event_id);
    g.openPairs += 1;
    g.totalStake += p.stake;
    g.totalLiability += p.liability;
    if (String(p.created_at) < String(g.oldestCreatedAt)) g.oldestCreatedAt = p.created_at;
  }
  const pendingSettlements = [...byEvent.values()]
    .sort((a, b) => String(a.oldestCreatedAt).localeCompare(String(b.oldestCreatedAt)));

  return {
    totalMatchedVolume,
    totalOpenPositions: openPairs.length,
    totalBackExposure,
    totalLayLiability,
    totalOutstandingExposure,
    totalFloatingPl: { bestCase, worstCase, openPairs: openPairs.length, openBets: openBets.length },
    totalSettledPl,
    commissionRevenue,
    suspendedMarkets: liveStore && typeof liveStore.getCurrentLocks === 'function'
      ? liveStore.getCurrentLocks() : [],
    pendingSettlements,
    sourceHealth: sourceHealth.getSourceHealth(liveStore),
    reconciliation: await reconcileLedger(_db),
    // Admin-issued demo credits (owner rule 2 Dec 2026, 07:50: ONLY the
    // master admin issues demo money) — newest first, from the audit log.
    recentCreditIssuance: await recentCreditIssuance(_db),
    currency: 'DEMO',
    virtual: true,
  };
}

// ---------------------------------------------------------------------------
// Exposure — market-wise (event + market) or user-wise.
// ---------------------------------------------------------------------------
async function exchangeExposure(_db, liveStore, by) {
  if (by !== 'market' && by !== 'user') {
    return { error: "by must be 'market' or 'user'" };
  }
  const openPairs = (await queryRows('exchange_pairs', {
    filters: [['status', '==', 'open']],
  }));
  const openOffers = await queryRows('exchange_offers', {
    filters: [['status', 'in', ['open', 'partially_matched']]],
  });

  if (by === 'market') {
    const groups = new Map();
    const key = (p) => `${p.event_id}\0${p.market || 'Match Winner'}`;
    const get = (p) => {
      const k = key(p);
      if (!groups.has(k)) {
        groups.set(k, {
          eventId: p.event_id, label: eventLabel(_db, liveStore, p.event_id),
          market: p.market || 'Match Winner',
          openPairs: 0, totalBackExposure: 0, totalLayLiability: 0,
          unmatchedEscrow: 0, openOffers: 0,
        });
      }
      return groups.get(k);
    };
    for (const p of openPairs) {
      const g = get(p);
      g.openPairs += 1;
      g.totalBackExposure += p.stake;
      g.totalLayLiability += p.liability;
    }
    for (const o of openOffers) {
      const g = get(o);
      g.openOffers += 1;
      g.unmatchedEscrow += o.escrow_held;
    }
    const rows = [...groups.values()].map((g) => ({
      ...g,
      totalOutstandingExposure: g.totalBackExposure + g.totalLayLiability + g.unmatchedEscrow,
    })).sort((a, b) => b.totalOutstandingExposure - a.totalOutstandingExposure);
    return { by, rows: rows.slice(0, EXPOSURE_ROW_LIMIT) };
  }

  // by === 'user'
  const emails = await emailMap(_db);
  const groups = new Map();
  const get = (userId) => {
    if (!groups.has(userId)) {
      const info = emails.get(userId) || { email: null, isBot: false };
      groups.set(userId, {
        userId, email: info.email, isBot: info.isBot,
        openPairs: 0, backStake: 0, layLiability: 0, unmatchedEscrow: 0, openOffers: 0,
      });
    }
    return groups.get(userId);
  };
  for (const p of openPairs) {
    const backer = get(p.backer_id);
    backer.openPairs += 1;
    backer.backStake += p.stake;
    const layer = get(p.layer_id);
    layer.openPairs += 1;
    layer.layLiability += p.liability;
  }
  for (const o of openOffers) {
    const g = get(o.user_id);
    g.openOffers += 1;
    g.unmatchedEscrow += o.escrow_held;
  }
  const rows = [...groups.values()].map((g) => ({
    ...g,
    totalLocked: g.backStake + g.layLiability + g.unmatchedEscrow,
  })).sort((a, b) => b.totalLocked - a.totalLocked);
  return { by, rows: rows.slice(0, EXPOSURE_ROW_LIMIT) };
}

// ---------------------------------------------------------------------------
// Settlements — exchange pairs by status.
//   pending -> status 'open' (awaiting a result)
//   settled -> status 'settled' with a backer/layer winner
//   void    -> winner 'void', or status 'refunded'
// ---------------------------------------------------------------------------
async function exchangeSettlements(_db, liveStore, status) {
  if (status !== 'pending' && status !== 'settled' && status !== 'void') {
    return { error: "status must be 'pending', 'settled' or 'void'" };
  }
  let pairs;
  if (status === 'pending') {
    pairs = (await queryRows('exchange_pairs', {
      filters: [['status', '==', 'open']],
    }))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .slice(0, SETTLEMENT_ROW_LIMIT);
  } else if (status === 'settled') {
    pairs = (await queryRows('exchange_pairs', {
      filters: [['status', '==', 'settled']],
    }))
      .filter((p) => p.winner === 'backer' || p.winner === 'layer')
      .sort((a, b) => String(b.settled_at || '').localeCompare(String(a.settled_at || ''))
        || String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .slice(0, SETTLEMENT_ROW_LIMIT);
  } else {
    pairs = (await queryRows('exchange_pairs', {
      filters: [['status', 'in', ['settled', 'refunded']]],
    }))
      .filter((p) => p.status === 'refunded' || p.winner === 'void')
      .sort((a, b) => String(b.settled_at || '').localeCompare(String(a.settled_at || ''))
        || String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .slice(0, SETTLEMENT_ROW_LIMIT);
  }
  const emails = await emailMap(_db);
  const emailOf = (id) => (emails.get(id) || {}).email || null;
  const rows = pairs.map((p) => ({
    id: p.id,
    eventId: p.event_id,
    label: eventLabel(_db, liveStore, p.event_id),
    market: p.market || 'Match Winner',
    selection: p.selection,
    backerId: p.backer_id,
    backerEmail: emailOf(p.backer_id),
    layerId: p.layer_id,
    layerEmail: emailOf(p.layer_id),
    odds: p.odds,
    stake: p.stake,
    liability: p.liability,
    status: p.status,
    winner: p.winner || null,
    realisedBacker: pairRealisedFor(p, p.backer_id),
    realisedLayer: pairRealisedFor(p, p.layer_id),
    createdAt: p.created_at,
    settledAt: p.settled_at,
  }));
  return { status, total: rows.length, rows };
}

module.exports = {
  exchangeOverview,
  exchangeExposure,
  exchangeSettlements,
  reconcileLedger,
  recentCreditIssuance,
};
