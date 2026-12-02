'use strict';
// ===========================================================================
// server/firestore.js — Firestore data layer (Firebase migration, Phase 3).
//
// Replaces server/db.js (SQLite/libSQL via the sync facade) as the
// storage seam. Same export shape as the old module: { db, dbMode,
// closeDb } — `db` is now the Firestore instance (Admin SDK, modular
// API: firebase-admin/app + firebase-admin/firestore + firebase-admin
// /auth). There is no db.prepare/exec any more; every caller goes
// through the async helpers below.
//
// FIELD CONVENTION: Firestore documents store camelCase fields (per the
// Phase 3 data-model spec) with Firestore Timestamps for dates. The
// business logic in this codebase works with the OLD snake_case row
// shape (the SQLite column names) with ISO-string dates, so the mappers
// below translate on every read/write: rowFromDoc (camelCase + Timestamp
// -> snake_case + ISO) and docFromRow (the reverse). Keeping the row
// shape means the exchange/settlement/report logic did not have to be
// rewritten field-by-field — only made async.
//
// MONEY: every balance change goes through txApplyBalance / applyBalance,
// which run INSIDE a Firestore transaction: the user doc is re-read
// inside the transaction, balanceAfter is computed from the fresh value,
// the balance update and the ledger row commit or roll back together,
// and a negative balance aborts the transaction (no write happens).
// There is no non-transactional balance write anywhere in the app.
//
// READ/WRITE COUNTERS: every DAL read/write increments counters.reads /
// counters.writes (also inside transactions). Tests use them to prove
// the live path performs zero Firestore writes and to budget the
// admin-panel cycle. They are cheap in-memory numbers, not a metric
// sink.
//
// CREDENTIALS: the Admin SDK is initialised from the environment only —
// GOOGLE_APPLICATION_CREDENTIALS (service-account key file, never in
// the repo) or, under the emulator, FIRESTORE_EMULATOR_HOST. No secret
// is read from, written to, or logged by this module. Missing
// credentials in non-emulator mode refuse to start (fail-closed).
// ===========================================================================
const crypto = require('node:crypto');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'sahara-exchange';
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '';

if (getApps().length === 0) {
  if (!EMULATOR_HOST && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    throw new Error(
      'Firebase Admin credentials missing: set GOOGLE_APPLICATION_CREDENTIALS to the '
      + 'sahara-exchange service-account key file, or FIRESTORE_EMULATOR_HOST for local tests. '
      + 'The server refuses to start without Firestore credentials (fail-closed).',
    );
  }
  initializeApp({ projectId: PROJECT_ID });
}
const db = getFirestore();
const auth = getAuth();
const dbMode = EMULATOR_HOST ? 'firestore-emulator' : 'firestore';

async function closeDb() {
  try { await db.terminate(); } catch { /* already terminated */ }
}

// ---------------------------------------------------------------- counters
const counters = { reads: 0, writes: 0, deletes: 0 };
function resetCounters() { counters.reads = 0; counters.writes = 0; counters.deletes = 0; }
function getCounters() { return { ...counters }; }

// ---------------------------------------------------------------- helpers
const newId = (p) => `${p}-${crypto.randomUUID()}`; // full UUID — no truncation (see spec §2.1)
const nowIso = () => new Date().toISOString();

function pktDateString(d) {
  const dt = d instanceof Date ? d : new Date(d);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(dt);
}
const createdDateFor = (iso) => pktDateString(iso || new Date());

const snakeToCamel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const camelToSnake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

// Firestore Timestamp fields (stored as Timestamp, exposed as ISO).
const TIMESTAMP_FIELDS = new Set([
  'createdAt', 'updatedAt', 'settledAt', 'decidedAt',
  'verifiedAt', 'verifiedSnapshotAt', 'snapshotReceivedAt',
]);

function tsToIso(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Timestamp) return v.toDate().toISOString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v.toDate === 'function') { try { return v.toDate().toISOString(); } catch { return null; } }
  return null;
}

function isoToTs(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Timestamp) return v;
  if (v instanceof Date) return Timestamp.fromDate(v);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : Timestamp.fromDate(d);
}

// Firestore doc data (camelCase) -> snake_case row with ISO dates.
function rowFromDoc(snap) {
  if (!snap || !snap.exists) return null;
  const data = snap.data() || {};
  const row = { id: snap.id };
  for (const [k, v] of Object.entries(data)) {
    row[camelToSnake(k)] = TIMESTAMP_FIELDS.has(k) ? tsToIso(v) : v;
  }
  return row;
}

// Snake_case row -> Firestore doc data (camelCase, Timestamps, no id, no undefined).
function docFromRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (k === 'id' || v === undefined) continue;
    const ck = snakeToCamel(k);
    out[ck] = TIMESTAMP_FIELDS.has(ck) ? isoToTs(v) : v;
  }
  return out;
}

// Partial snake_case update -> Firestore field updates (camelCase).
function docFromPartial(partial) {
  const out = {};
  for (const [k, v] of Object.entries(partial || {})) {
    if (v === undefined) continue;
    const ck = snakeToCamel(k);
    out[ck] = TIMESTAMP_FIELDS.has(ck) ? isoToTs(v) : v;
  }
  return out;
}

// ---------------------------------------------------------------- collections
const COLLECTIONS = [
  'users', 'transactions', 'bets', 'exchange_offers', 'exchange_pairs',
  'verification_log', 'admin_settings', 'admin_audit_log', 'topup_requests',
  'promotions', 'promo_grants', 'commission_entries', 'settlements',
  'settlement_records', 'commission_charges', 'commission_overrides',
  'market_lock_history',
];
const col = (name) => db.collection(name);

// Build a Firestore Query from camelCase filters/order/limit.
function buildQuery(collName, opts = {}) {
  let q = col(collName);
  for (const [field, op, value] of (opts.filters || [])) q = q.where(field, op, value);
  if (opts.orderBy) {
    const [field, dir] = Array.isArray(opts.orderBy) ? opts.orderBy : [opts.orderBy, 'asc'];
    q = q.orderBy(field, dir || 'asc');
  }
  if (opts.limit) q = q.limit(opts.limit);
  return q;
}

// ---------------------------------------------------------------- reads
async function getDoc(collName, id) {
  const snap = await col(collName).doc(String(id)).get();
  counters.reads += 1;
  return rowFromDoc(snap);
}

async function getDocsByIds(collName, ids) {
  const out = [];
  const uniq = [...new Set((ids || []).map(String))];
  for (let i = 0; i < uniq.length; i += 100) {
    const chunk = uniq.slice(i, i + 100);
    const snaps = await db.getAll(...chunk.map((id) => col(collName).doc(id)));
    counters.reads += snaps.length;
    for (const s of snaps) { const r = rowFromDoc(s); if (r) out.push(r); }
  }
  return out;
}

// opts: { filters: [[camelField, op, value]...], orderBy: [field, dir] | field, limit }
// Returns snake_case rows. Counts one read per returned doc.
async function queryRows(collName, opts = {}) {
  const snap = await buildQuery(collName, opts).get();
  counters.reads += snap.size;
  return snap.docs.map((d) => rowFromDoc(d));
}

async function countRows(collName, opts = {}) {
  const snap = await buildQuery(collName, opts).count().get();
  return snap.data().count;
}

// ---------------------------------------------------------------- writes
async function setDoc(collName, id, row, merge = false) {
  counters.writes += 1;
  if (merge) await col(collName).doc(String(id)).set(docFromRow(row), { merge: true });
  else await col(collName).doc(String(id)).set(docFromRow(row));
  return String(id);
}

async function addDoc(collName, row) {
  counters.writes += 1;
  const ref = await col(collName).add(docFromRow(row));
  return ref.id;
}

async function updateDoc(collName, id, partial) {
  counters.writes += 1;
  await col(collName).doc(String(id)).update(docFromPartial(partial));
}

async function deleteDoc(collName, id) {
  counters.deletes += 1;
  await col(collName).doc(String(id)).delete();
}

// ---------------------------------------------------------------- transactions
function runTx(fn) { return db.runTransaction(fn); }

async function txGet(tx, collName, id) {
  const snap = await tx.get(col(collName).doc(String(id)));
  counters.reads += 1;
  return rowFromDoc(snap);
}

async function txGetQuery(tx, collName, opts = {}) {
  const snap = await tx.get(buildQuery(collName, opts));
  counters.reads += snap.size;
  return snap.docs.map((d) => rowFromDoc(d));
}

function txCreate(tx, collName, id, row) {
  counters.writes += 1;
  tx.create(col(collName).doc(String(id)), docFromRow(row));
}

function txSet(tx, collName, id, row, merge = false) {
  counters.writes += 1;
  if (merge) tx.set(col(collName).doc(String(id)), docFromRow(row), { merge: true });
  else tx.set(col(collName).doc(String(id)), docFromRow(row));
}

function txAdd(tx, collName, row) {
  counters.writes += 1;
  const ref = col(collName).doc();
  tx.set(ref, docFromRow(row));
  return ref.id;
}

function txUpdate(tx, collName, id, partial) {
  counters.writes += 1;
  tx.update(col(collName).doc(String(id)), docFromPartial(partial));
}

function txDelete(tx, collName, id) {
  counters.deletes += 1;
  tx.delete(col(collName).doc(String(id)));
}

// ---------------------------------------------------------------- money
// THE money primitive. Must be called inside a transaction: re-reads the
// user doc inside the transaction, computes balanceAfter from the FRESH
// balance, aborts (throws, zero writes) on a negative balance, and writes
// the balance update + the ledger row together. Returns balanceAfter.
// `note` is stored verbatim; `type` is one of the legacy ledger types.
// Optional 5th arg actorEmail: the acting staff/system account whose
// email is written on the ledger row (actor_email) — the bet-lock
// ledger named its actor on every row; the Firestore port dropped it
// and the agent-money tests pin it. Null when nobody acted (system
// settlement/seed rows).
async function txApplyBalance(tx, userId, amount, type, note, actorEmail) {
  const user = await txGet(tx, 'users', userId);
  if (!user) {
    const err = new Error(`user not found: ${userId}`);
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  const balanceAfter = (user.balance || 0) + amount;
  if (balanceAfter < 0) {
    const err = new Error('balance cannot go below 0');
    err.code = 'NEGATIVE_BALANCE';
    throw err;
  }
  txUpdate(tx, 'users', userId, { balance: balanceAfter });
  txAdd(tx, 'transactions', {
    user_id: userId,
    user_email: user.email || null,
    type,
    amount,
    balance_after: balanceAfter,
    note: note || null,
    actor_email: actorEmail || null,
    created_at: nowIso(),
    created_date: createdDateFor(nowIso()),
  });
  return balanceAfter;
}

// Standalone single-user balance change: one transaction (user + ledger).
async function applyBalance(userId, amount, type, note, actorEmail) {
  return runTx((tx) => txApplyBalance(tx, userId, amount, type, note, actorEmail));
}

// Balance write for a user row ALREADY READ inside the current
// transaction (no extra read — Firestore forbids reads after writes,
// so multi-write transactions must pre-read every user they touch).
// Same invariant: negative balance aborts with zero writes.
async function txApplyBalanceKnown(tx, userRow, amount, type, note, actorEmail) {
  if (!userRow) {
    const err = new Error('user not found');
    err.code = 'USER_NOT_FOUND';
    throw err;
  }
  const balanceAfter = (userRow.balance || 0) + amount;
  if (balanceAfter < 0) {
    const err = new Error('balance cannot go below 0');
    err.code = 'NEGATIVE_BALANCE';
    throw err;
  }
  txUpdate(tx, 'users', userRow.id, { balance: balanceAfter });
  txAdd(tx, 'transactions', {
    user_id: userRow.id,
    user_email: userRow.email || null,
    type,
    amount,
    balance_after: balanceAfter,
    note: note || null,
    actor_email: actorEmail || null,
    created_at: nowIso(),
    created_date: createdDateFor(nowIso()),
  });
  return balanceAfter;
}

// Best-effort admin audit write — never throws, never blocks the action.
async function insertAudit(admin, action, detail) {
  try {
    await addDoc('admin_audit_log', {
      admin_id: admin ? admin.id : null,
      admin_email: admin ? admin.email : null,
      action,
      detail: typeof detail === 'string' ? detail : JSON.stringify(detail ?? ''),
      created_at: nowIso(),
    });
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------- users
async function getUserById(id) { return getDoc('users', id); }

async function getUserByEmail(email) {
  const rows = await queryRows('users', { filters: [['email', '==', String(email)]], limit: 1 });
  return rows[0] || null;
}

async function listUsers() {
  return queryRows('users', { orderBy: ['createdAt', 'asc'] });
}

async function listUsersByParent(parentId) {
  return queryRows('users', { filters: [['parentId', '==', parentId || null]] });
}

async function listUsersByRole(role) {
  return queryRows('users', { filters: [['role', '==', role]] });
}

async function listUsersByIds(ids) { return getDocsByIds('users', ids); }

// ---------------------------------------------------------------- settings doc
async function getConfigDoc() { return getDoc('admin_settings', 'config'); }

async function setConfigFields(fields) {
  counters.writes += 1;
  await col('admin_settings').doc('config').set(docFromRow(fields), { merge: true });
}

// ---------------------------------------------------------------- test wipe
// Deletes every document in the 13 permanent top-level collections (plus
// the users/{uid}/favorites subcollections). Each test file starts from a
// clean slate, the way a fresh temp SQLite file used to give it one.
//
// SAFETY (two independent guards — a test can never wipe the wrong
// project by accident):
//   1. Emulator: allowed whenever FIRESTORE_EMULATOR_HOST is set.
//   2. Real Firestore: allowed ONLY when the project is exactly
//      `sahara-exchange` (verified from the resolved project id) AND
//      the explicit flag SAHARA_TEST_WIPE=1 is set in the environment.
//      Anything else throws. The Dadu Food project (or any other
//      project) can never pass guard 2, with or without the flag.
async function wipeAllCollections() {
  const allowReal = process.env.SAHARA_TEST_WIPE === '1' && PROJECT_ID === 'sahara-exchange';
  if (!EMULATOR_HOST && !allowReal) {
    throw new Error('wipeAllCollections refused: set FIRESTORE_EMULATOR_HOST, or SAHARA_TEST_WIPE=1 against project sahara-exchange only');
  }
  for (const name of COLLECTIONS) {
    const snap = await col(name).listDocuments();
    for (const ref of snap) {
      await db.recursiveDelete(ref);
      counters.deletes += 1;
    }
  }
}

module.exports = {
  db, auth, dbMode, closeDb, PROJECT_ID, EMULATOR_HOST,
  Timestamp, FieldValue,
  counters, resetCounters, getCounters,
  newId, nowIso, pktDateString, createdDateFor,
  tsToIso, isoToTs, rowFromDoc, docFromRow, docFromPartial,
  COLLECTIONS, col, buildQuery,
  getDoc, getDocsByIds, queryRows, countRows,
  setDoc, addDoc, updateDoc, deleteDoc,
  runTx, txGet, txGetQuery, txCreate, txSet, txAdd, txUpdate, txDelete,
  txApplyBalance, txApplyBalanceKnown, applyBalance, insertAudit,
  getUserById, getUserByEmail, listUsers, listUsersByParent, listUsersByRole, listUsersByIds,
  getConfigDoc, setConfigFields,
  wipeAllCollections,
};
