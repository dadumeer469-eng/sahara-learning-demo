'use strict';
// Shared Firestore test harness (Phase 3).
//
// Every test file starts from a CLEAN SLATE on the LOCAL Firestore
// emulator (project `sahara-exchange`, FIRESTORE_EMULATOR_HOST,
// normally 127.0.0.1:8081 — the emulator must already be running; these
// tests never start one and NEVER touch real Firestore):
//   wipeAllCollections() + seed admin + 2 bots + default settings.
// That requires SAHARA_TEST_WIPE=1 in the environment (the wipe refuses
// to run without it, and refuses any project other than sahara-exchange).
// No service-account credentials are needed under the emulator.
// Test files run SEQUENTIALLY (package.json: --test-concurrency=1) so
// one file's wipe can never clobber another file's data mid-run.
//
// NOTE: the emulator DOES work on this VM — start it with
// -Djava.net.preferIPv4Stack=true (localhost resolves to ::1 first here
// while the emulator binds IPv4; without the flag the Admin SDK cannot
// reach it). The old claim that "the emulator is unusable on this VM"
// was wrong and has been removed — do not re-add it.
//
// Test data is clearly marked: user ids `user-admin` / `user-bot-*` are
// the Phase 7 seed ids (test password `admin1234` is TEST-ONLY and is
// never a production password); all other test users/bets carry
// `test-` markers in their emails where the test creates them.
// NOTHING here writes to any other project.
const crypto = require('node:crypto');
const {
  wipeAllCollections, setDoc, getDoc, getUserByEmail,
  applyBalance, newId, nowIso, createdDateFor, getCounters, resetCounters,
} = require('../server/firestore');
const { hashPassword } = require('../server/auth');
const { SETTING_DEFAULTS } = require('../server/settings');
const { settleEvent, settleEventVoid, settleLineBets } = require('../server/settle');
const { ingestPayload } = require('../server/realdata');

const TEST_ADMIN_PASSWORD = 'admin1234'; // TEST-ONLY. Never a production password.

async function seedBase() {
  await wipeAllCollections();
  const createdAt = nowIso();
  const base = {
    firstname: '', lastname: '', country: '', currency: 'DEMO',
    parent_id: null, parent_email: null, credit_limit: 0,
    blocked: false, ancestor_blocked: false,
    max_stake: null, max_win: null, vip: false, tag: null,
    free_bonus: 0, created_at: createdAt, created_date: createdDateFor(createdAt),
  };
  await setDoc('users', 'user-admin', {
    ...base,
    id: 'user-admin', email: 'admin@sahara.local', username: 'admin',
    firstname: 'admin', password_hash: hashPassword(TEST_ADMIN_PASSWORD),
    balance: 0, role: 'admin', commission_pct: 50, is_bot: false,
  });
  for (const [id, email, username] of [
    ['user-bot-1', 'bot-market-1@sahara.local', 'bot-market-1'],
    ['user-bot-2', 'bot-market-2@sahara.local', 'bot-market-2'],
  ]) {
    await setDoc('users', id, {
      ...base,
      id, email, username,
      password_hash: hashPassword(crypto.randomBytes(16).toString('hex')),
      balance: 1000000, role: 'user', commission_pct: 0, is_bot: true,
    });
  }
  // House (instant-fill counterparty): the internal account that takes
  // the opposite side of route-placed offers. Seeded EXACTLY like the
  // bet-lock boot seed (backend/server/db.js on the bet-lock branch):
  // id 'user-house', is_bot TRUE (excluded from the agent tree, the
  // human bettor counts and the rankings, like the market bots),
  // 10,000,000 float + a 'txn-seed-house' bonus row. The market bots
  // are the two 'bot-market-*' users; the house is NOT one of them.
  await setDoc('users', 'user-house', {
    ...base,
    id: 'user-house', email: 'house@sahara.local', username: 'house',
    firstname: 'House', lastname: 'Sahara', country: 'PK',
    password_hash: hashPassword(crypto.randomBytes(16).toString('hex')),
    balance: 10000000, role: 'user', commission_pct: 0, is_bot: true,
  });
  await setDoc('transactions', 'txn-seed-house', {
    id: 'txn-seed-house', user_id: 'user-house', type: 'bonus',
    amount: 10000000, balance_after: 10000000,
    note: 'House instant-fill float (play credits)', created_at: createdAt,
    created_date: createdDateFor(createdAt),
  });
  await setDoc('admin_settings', 'config', { ...SETTING_DEFAULTS });
}

// Old signature kept for the ported tests: changeBalance(userRow, amount,
// type, note). The new implementation re-reads the balance inside a
// Firestore transaction (never trusts the passed row's stale balance).
async function changeBalance(user, amount, type, note, actorEmail) {
  return applyBalance(user.id, amount, type, note, actorEmail);
}

// Create a user directly in Firestore (bypasses POST /admin/users —
// use the HTTP route when the test is ABOUT that endpoint).
async function createUserDirect({
  email, password = 'secret123', name, role = 'user',
  parentId = 'user-admin', balance = 0, commissionPct = 0, creditLimit = 0,
}) {
  const parent = parentId ? await getDoc('users', parentId) : null;
  const userId = newId('user');
  const createdAt = nowIso();
  await setDoc('users', userId, {
    id: userId, email, username: name || String(email).split('@')[0],
    firstname: name || '', lastname: '', country: '', currency: 'DEMO',
    password_hash: hashPassword(password),
    balance, role, parent_id: parent ? parent.id : null,
    parent_email: parent ? parent.email : null,
    credit_limit: creditLimit, commission_pct: commissionPct,
    blocked: false, ancestor_blocked: Boolean(parent && (parent.blocked || parent.ancestor_blocked)),
    is_bot: false, max_stake: null, max_win: null, vip: false, tag: null,
    free_bonus: 0, created_at: createdAt, created_date: createdDateFor(createdAt),
  });
  return getDoc('users', userId);
}

// POST /bets is deleted: tests that need a bets-table row insert it
// directly (the row + the stake debit), which is what the old route did
// before returning.
async function insertBet(userId, eventId, market, selection, odds, stake) {
  const betId = newId('bet');
  const potentialReturn = Math.round(stake * odds * 100) / 100;
  const createdAt = nowIso();
  await setDoc('bets', betId, {
    id: betId, user_id: userId, event_id: eventId, market, selection,
    odds, stake, potential_return: potentialReturn, status: 'open',
    created_at: createdAt, created_date: createdDateFor(createdAt),
    settled_at: null,
  });
  await applyBalance(userId, -stake, 'bet_stake', `Bet ${betId} on ${eventId} (${selection})`);
  return betId;
}

// Real matches enter the system ONLY through the Crex ingest path.
// Tests drive that path with fabricated payloads (no network).
const makeIngest = (liveStore) => async (payload) => ingestPayload({
  liveStore, db: null, changeBalance, settleEvent, settleEventVoid,
  payload, settleLineBets,
});

// Fabricated Crex-shaped payload (same `state`/`status` options as before:
// Preview / Complete, with `status` the result text for finished matches).
const fakeRealPayload = ({ matchId, state, status, t1 = 'Real Alpha', t2 = 'Real Beta' }) => ({
  topMatches: {
    [String(matchId)]: {
      b: 'T1', c: 'T2', d: state === 'Complete' ? 2 : 1, e: '1', f: 0, fo: 'T20',
      g: '', h: '', i: '', j: null, k: null, l: null, m: null,
      n: state === 'Preview' ? 0 : state === 'In Progress' ? 4 : 8,
      n1: 0, oi: '1', or: 0, q: 'S1',
      res: state === 'Complete' ? status : null,
      a: state === 'Complete' ? '' : '&21test',
      t: 'T20', ti: Date.now(), v: 'V1',
    },
  },
  mapping: {
    t: [
      { f_key: 'T1', n: t1, sn: 'RAL' },
      { f_key: 'T2', n: t2, sn: 'RBE' },
    ],
    s: [{ f_key: 'S1', n: 'Fabricated Series (test)', sn: 'FAB' }],
    v: [{ f_key: 'V1', n: 'Test Oval, Testville' }],
    p: [], u: [],
  },
});

function makeCall(baseOrFn) {
  // baseOrFn may be a () => base getter: `base` is only assigned in
  // before(), after this module-level call is built.
  const getBase = typeof baseOrFn === 'function' ? baseOrFn : () => baseOrFn;
  return async (method, p, body, auth, extraHeaders) => {
    const res = await fetch(getBase() + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { Authorization: auth } : {}),
        ...(extraHeaders || {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // `text` is the raw body (CSV exports are not JSON); `data` is the
    // parsed JSON, or {} when the body is not JSON.
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { /* non-JSON body (CSV) */ }
    return { status: res.status, data, text, headers: res.headers };
  };
}

async function loginAs(call, email, password) {
  const r = await call('POST', '/auth/login', { email, password });
  if (r.status !== 200) throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data.accessToken;
}

async function getUser(email) {
  return getUserByEmail(email);
}

module.exports = {
  TEST_ADMIN_PASSWORD,
  seedBase, changeBalance, createUserDirect, insertBet,
  makeIngest, fakeRealPayload, makeCall, loginAs, getUser,
  getCounters, resetCounters,
};
