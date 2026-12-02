'use strict';
// ===========================================================================
// sourceHealth.js — scraper source health + market-lock status (BE-B).
//
// Read-only view over the in-memory live store (server/liveStore.js).
// No DB access, no mock data: every number comes from real snapshots
// the owner's PC scraper actually pushed, or from reconnects this
// process actually observed. The module keeps one piece of its own
// state — the scraper-reconnect history — because a reconnect is an
// event (a new instanceId appearing), not a snapshot field.
//
// Status rules (fail-closed):
//   'blocked'   only when a snapshot explicitly reports blocked: true
//               (the scraper sets this when the reference site 403s
//               it — server.js v1.2.14 health status 'blocked'). The
//               current scraper push body carries no such field, so
//               'blocked' is never returned until the scraper sends it.
//   'down'      no pushes at all in the last 120s (or no pushes ever).
//   'degraded'  any match stale (snapshot age > 60s) or any seq gap.
//   'live'      otherwise.
//
// lastPushOk is a backend-side view: true when the most recent push
// arrived within the last 120s, false when the newest snapshot is
// older than that, null when no push has ever been stored. (A rejected
// push stores nothing, so a stale lastPushAt is the visible symptom
// of a refused/dead feed.)
// ===========================================================================

const STALE_SEC = 60; // same 60s freshness bound as CBVS verification
const DOWN_SEC = 120; // no push at all in this window => 'down'
const RECONNECT_HISTORY_CAP = 50;

// Reconnects observed by this process (module state, not persisted).
let reconnectCount = 0;
let reconnectLastAt = null;
const reconnectHistory = []; // newest-first [{ instanceId, at }]

// Record that a new scraper instanceId appeared (a scraper restart /
// reconnect). Called from server/index.js ingest paths when the
// incoming instanceId differs from the one stored for that match.
// Returns the updated { count, lastAt }.
function recordScraperReconnect(instanceId) {
  const at = new Date().toISOString();
  reconnectCount += 1;
  reconnectLastAt = at;
  reconnectHistory.unshift({
    instanceId: typeof instanceId === 'string' ? instanceId : null, at,
  });
  if (reconnectHistory.length > RECONNECT_HISTORY_CAP) {
    reconnectHistory.length = RECONNECT_HISTORY_CAP;
  }
  return { count: reconnectCount, lastAt: reconnectLastAt };
}

// Newest-first reconnect history (cap 50). Copies, so callers cannot
// mutate module state.
function getReconnectHistory() {
  return reconnectHistory.map((e) => ({ ...e }));
}

// Source health for GET /admin/verify/source-health. `liveStore` is
// the in-memory store (server/liveStore.js). Defensive: a store
// without the expected readers yields the empty/down shape, never a
// throw — the admin endpoint must answer even on a broken store.
function getSourceHealth(liveStore) {
  const snaps = (liveStore && typeof liveStore.latestSnapshots === 'function')
    ? liveStore.latestSnapshots() : [];
  let lastPushAt = null;
  let lastPushMs = 0;
  let instanceId = null;
  let version = null;
  let blocked = false;
  let matchesFresh = 0;
  let matchesStale = 0;
  let seqGaps = 0; // total skipped sequence numbers across matches
  for (const snap of snaps) {
    const ms = new Date(snap.receivedAt).getTime();
    if (Number.isFinite(ms) && ms > lastPushMs) {
      lastPushMs = ms;
      lastPushAt = snap.receivedAt;
      instanceId = typeof snap.instanceId === 'string' ? snap.instanceId : null;
      version = typeof snap.version === 'string' ? snap.version : null;
    }
    if (typeof snap.ageSec === 'number' && snap.ageSec <= STALE_SEC) matchesFresh += 1;
    else matchesStale += 1;
    if (snap.data && snap.data.blocked === true) blocked = true;
    if (liveStore && typeof liveStore.seqStateFor === 'function') {
      const st = liveStore.seqStateFor(snap.matchKey);
      if (st && typeof st.lastSeq === 'number' && typeof st.prevSeq === 'number') {
        const gap = st.lastSeq - st.prevSeq - 1;
        if (gap > 0) seqGaps += gap;
      }
    }
  }
  const lastPushAgeSec = lastPushMs ? (Date.now() - lastPushMs) / 1000 : null;
  const lastPushOk = lastPushAt === null ? null : lastPushAgeSec <= DOWN_SEC;
  let status;
  if (blocked) status = 'blocked';
  else if (lastPushAt === null || lastPushAgeSec > DOWN_SEC) status = 'down';
  else if (matchesStale > 0 || seqGaps > 0) status = 'degraded';
  else status = 'live';
  return {
    status,
    lastPushAt,
    lastPushOk,
    matchesTotal: snaps.length,
    matchesFresh,
    matchesStale,
    instanceId,
    version,
    seqGaps,
    reconnects: { count: reconnectCount, lastAt: reconnectLastAt },
    uptimeSec: Math.floor(process.uptime()),
  };
}

// Market-lock status — same shape as liveStore.getMarketStatus().
// Defensive: a store without the method yields [].
function getMarketStatus(liveStore) {
  if (!liveStore || typeof liveStore.getMarketStatus !== 'function') return [];
  return liveStore.getMarketStatus();
}

module.exports = {
  getSourceHealth,
  getMarketStatus,
  recordScraperReconnect,
  getReconnectHistory,
};
