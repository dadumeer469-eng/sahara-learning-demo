'use strict';
// DB worker thread: owns the @libsql/client connection (local file or remote
// Turso) and executes statements for the sync facade on the main thread.
// The MessagePort arrives via workerData. Replies { id, ok, value } or
// { id, ok:false, error }.
// Transactions: BEGIN opens a libsql tx held in `tx`; subsequent ops use
// it until COMMIT/ROLLBACK. Single tx at a time (matches node:sqlite).
const { workerData } = require('node:worker_threads');
const { createClient } = require('@libsql/client');

const port = workerData.port;
let client = null;
let tx = null;

function target() { return tx || client; }

function normResult(res) {
  return {
    rows: res.rows || [],
    columns: res.columns || [],
    changes: typeof res.rowsAffected === 'number' ? res.rowsAffected : 0,
    lastInsertRowid: res.lastInsertRowid == null ? 0 : Number(res.lastInsertRowid),
  };
}

async function handle(msg) {
  const { id, op, sql, args } = msg;
  try {
    if (op === 'init') {
      const { url, authToken } = msg;
      client = createClient({ url, authToken });
      await client.execute('SELECT 1 AS one'); // warm the connection, fail fast
      const mode = url.startsWith('libsql://') || url.startsWith('https://') ? 'remote' : 'local';
      return { id, ok: true, value: { mode } };
    }
    if (!client) throw new Error('db worker not initialised');
    if (op === 'close') {
      if (tx) { try { await tx.rollback(); } catch {} tx = null; }
      client.close();
      return { id, ok: true, value: null };
    }
    if (op === 'exec') {
      const trimmed = String(sql).trim().toUpperCase();
      if (trimmed === 'BEGIN' || trimmed === 'BEGIN IMMEDIATE' || trimmed === 'BEGIN DEFERRED') {
        if (tx) throw new Error('cannot start a transaction within a transaction');
        tx = await client.transaction('write');
        return { id, ok: true, value: null };
      }
      if (trimmed === 'COMMIT') {
        if (!tx) return { id, ok: true, value: null };
        await tx.commit(); tx = null;
        return { id, ok: true, value: null };
      }
      if (trimmed === 'ROLLBACK') {
        if (!tx) return { id, ok: true, value: null };
        await tx.rollback(); tx = null;
        return { id, ok: true, value: null };
      }
      await target().executeMultiple(sql);
      return { id, ok: true, value: null };
    }
    if (op === 'run' || op === 'get' || op === 'all') {
      const res = await target().execute({ sql, args: args || [] });
      const n = normResult(res);
      if (op === 'run') return { id, ok: true, value: { changes: n.changes, lastInsertRowid: n.lastInsertRowid } };
      if (op === 'get') return { id, ok: true, value: n.rows[0] === undefined ? undefined : n.rows[0] };
      return { id, ok: true, value: n.rows };
    }
    throw new Error('unknown op: ' + op);
  } catch (err) {
    if (tx && op !== 'exec') {
      try { await tx.rollback(); } catch {}
      tx = null;
    }
    return { id, ok: false, error: String(err && err.message ? err.message : err) };
  }
}

port.on('message', (msg) => {
  handle(msg).then((reply) => port.postMessage(reply));
});
port.start();
