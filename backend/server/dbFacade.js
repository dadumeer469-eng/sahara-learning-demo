'use strict';
// Sync facade over the libsql DB worker: exposes the node:sqlite
// DatabaseSync call shape (prepare().get/.all/.run, exec) synchronously
// so ALL existing call sites keep working unchanged. The worker owns the
// real @libsql/client (local file or remote Turso). Synchronous
// request/response uses worker_threads.receiveMessageOnPort with an
// Atomics.wait timeout loop.
const { Worker, MessageChannel, receiveMessageOnPort } = require('node:worker_threads');
const path = require('node:path');

// SPEED FIX (1 Dec 2026): 30s -> 8s. The facade timeout is the WORST
// case a hung query freezes the whole server (the event loop blocks
// in Atomics.wait while waiting for the worker). With the 5s execute
// timeout in dbWorker.js a healthy query never comes near this; 8s is
// the last-resort cap so one stalled Turso round-trip can no longer
// turn /sports/events or a WS broadcast into a 30s hang.
//
// POLL QUANTUM FIX (2 Dec 2026 — the live freeze): the wait below used
// to sleep 25ms per poll of receiveMessageOnPort, so EVERY facade call
// cost a fixed ~25ms even when the worker had already replied (measured
// 2 Dec: 200 sequential local-file gets = 4999ms, exactly 25.00ms/call,
// min/p50/p90/max 25/25/26/26ms). One admin-panel load() cycle fires ~22
// parallel admin requests totalling ~125 sequential DB calls, i.e.
// ~3.1s of event-loop block every 5s — and /sports/events (pure memory)
// queued behind it for seconds; on Railway the cycles overlap and the
// backlog grows into the observed 8-20s hangs. The 25ms quantum, not
// the DB backend, was the cost — which is why the Turso->local revert
// did not fix it. A 1ms quantum wakes the loop the moment the reply
// lands: local calls drop to ~1-2ms, same protocol, same 8s timeout,
// same errors. The extra wakeups are one cheap port check per ms while
// a call is in flight — negligible next to the 25x latency win.
const CALL_TIMEOUT_MS = Number(process.env.SAHARA_DB_TIMEOUT_MS || 8000);

function createSyncDb({ url, authToken }) {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(path.join(__dirname, 'dbWorker.js'), {
    workerData: { port: port2 },
    transferList: [port2],
  });
  // Do not keep the process alive on our own: the HTTP server (prod) or
  // the test runner owns the event loop. All DB calls are synchronous
  // (blocking), so there is never in-flight async DB work at exit time.
  worker.unref();
  worker.on('error', (err) => {
    console.error('[db] worker error:', err && err.message ? err.message : err);
  });
  worker.on('exit', (code) => {
    // Code 1 is the normal path: terminate() on close(), or the process
    // exiting under an unref'd worker. Real worker crashes surface via
    // the 'error' event above, so only other codes are worth logging.
    if (code !== 0 && code !== 1) console.error(`[db] worker exited with code ${code}`);
  });
  let seq = 0;
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);

  function call(msg) {
    const id = ++seq;
    port1.postMessage({ ...msg, id });
    const started = Date.now();
    for (;;) {
      const received = receiveMessageOnPort(port1);
      if (received && received.message && received.message.id === id) {
        const reply = received.message;
        if (!reply.ok) throw new Error(reply.error || 'db worker error');
        return reply.value;
      }
      if (Date.now() - started > CALL_TIMEOUT_MS) {
        throw new Error(`db worker timeout after ${CALL_TIMEOUT_MS}ms (op=${msg.op})`);
      }
      // 1ms poll quantum (2 Dec 2026 freeze fix): the reply is checked
      // after each 1ms sleep, so a call costs ~1ms of loop time instead
      // of the old fixed 25ms. See the header comment.
      Atomics.wait(flag, 0, 0, 1);
    }
  }

  return {
    _call: call,
    _worker: worker,
    init() { return call({ op: 'init', url, authToken }); },
    prepare(sql) {
      return {
        get: (...args) => call({ op: 'get', sql, args }),
        all: (...args) => call({ op: 'all', sql, args }),
        run: (...args) => call({ op: 'run', sql, args }),
      };
    },
    exec(sql) { return call({ op: 'exec', sql }); },
    close() { try { call({ op: 'close' }); } catch {} try { worker.terminate(); } catch {} },
  };
}

module.exports = { createSyncDb };
