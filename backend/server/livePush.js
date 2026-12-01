'use strict';
// ===========================================================================
// livePush.js — WebSocket live push for scraped snapshots.
//
// The owner's PC scraper POSTs full-market snapshots to /api/scraped-rates
// (HTTP, unchanged). The moment one lands, this module broadcasts it to
// every connected WebSocket client — the React market page updates in
// ~1s instead of waiting for its 30s poll.
//
// Messages (JSON):
//   { type: 'rates', rates: [...] }   — sent once per new connection:
//                                      the latest snapshot per match,
//                                      same shape as GET /api/scraped-rates.
//   { type: 'rate', ...snapshot }     — one fresh snapshot, broadcast
//                                      the moment POST /api/scraped-rates
//                                      stores it.
//
// Only REAL scraped snapshots are ever sent — nothing is invented here.
// If the scraper stops, no new messages go out; the frontend keeps its
// 30s poll as a fallback and its own 60s freshness rule, so a dead
// feed degrades to the old behaviour instead of showing stale prices.
// ===========================================================================
const { WebSocketServer } = require('ws');

// Heartbeat: drop sockets whose network silently died, otherwise they
// pile up forever.
const HEARTBEAT_MS = 30000;

/**
 * Attach a WebSocket server to an existing http.Server.
 * @param {import('node:http').Server} server
 * @param {() => Array} getLatestSnapshots — returns the latest snapshot
 *   per match (same shape as GET /api/scraped-rates). Called on every
 *   new connection so the client never waits for the next push.
 * @returns {{ broadcast(snapshot: object): number, broadcastScore(update: object): number, clients(): number, close(): void }}
 */
//   { type: 'score', eventId, score, statusText, innings, liveDetail,
//     crr, target, ... } — a live match's score/balls changed (Crex poll
//     saw a new ball/run). Broadcast the moment the poll ingests it, so
//     the market page's ScoreCard re-renders in ~1 s instead of waiting
//     for its 30s poll. Only changed matches are sent; unchanged ticks
//     send nothing. The payload is the served shape from
//     GET /sports/events/:id, so the frontend applies it with no refetch.
function attachLivePush(server, getLatestSnapshots) {
  const wss = new WebSocketServer({ server });

  /** Broadcast one snapshot to every connected, still-open client. */
  function broadcast(snapshot) {
    const message = JSON.stringify({ type: 'rate', ...snapshot });
    let delivered = 0;
    wss.clients.forEach((ws) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(message);
        delivered += 1;
      }
    });
    return delivered;
  }

  /** Broadcast one live-score update (see header) to every open client. */
  function broadcastScore(update) {
    const message = JSON.stringify({ type: 'score', ...update });
    let delivered = 0;
    wss.clients.forEach((ws) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(message);
        delivered += 1;
      }
    });
    return delivered;
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // A socket error must never crash the server — the client will
    // reconnect on its own (the frontend uses exponential backoff).
    ws.on('error', () => {});
    // Send the current state immediately so a fresh client shows live
    // data at once instead of waiting for the next scraper push.
    try {
      const rates = getLatestSnapshots();
      ws.send(JSON.stringify({ type: 'rates', rates }));
    } catch {
      // If the read fails, the client still has its poll fallback.
      ws.send(JSON.stringify({ type: 'rates', rates: [] }));
    }
  });

  wss.on('error', () => {});

  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, HEARTBEAT_MS);
  // The HTTP server keeps the process alive; the heartbeat must not.
  heartbeat.unref();

  return {
    broadcast,
    broadcastScore,
    clients: () => wss.clients.size,
    close: () => {
      clearInterval(heartbeat);
      wss.close();
    },
  };
}

module.exports = { attachLivePush };
