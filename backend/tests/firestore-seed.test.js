'use strict';
// Firestore seed tests — the replacement for the retired turso.test.js
// (Turso scripts + libsql are gone; the Firestore seam + the Phase 7
// seed script are what get verified now). Covers: the firestore.js seam
// shape/mode, seedBase (admin, bots, settings, no demo accounts),
// password-hash preservation (scrypt hashes still verify), the
// seed-firestore.cjs guards (refuses without a password; stops cleanly
// when the admin already exists, changing nothing), and a write -> read
// round-trip over the owner-critical fields (bets odds/status,
// users balance, full transactions history).
const { test, before } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { db, dbMode } = require('../server/firestore');
const { hashPassword, verifyPassword } = require('../server/auth');
const { getDoc, setDoc, queryRows } = require('../server/firestore');
const { getSetting } = require('../server/settings');
const { seedBase, getUser } = require('./helpers');

const BACKEND_DIR = path.join(__dirname, '..');
const SEED_SCRIPT = path.join(BACKEND_DIR, 'scripts', 'seed-firestore.cjs');

before(async () => { await seedBase(); });

test('firestore-seed: seam shape + mode (no SQLite/Turso left)', () => {
  assert.ok(db, 'firestore db handle exists');
  assert.ok(['firestore', 'firestore-emulator'].includes(dbMode), `dbMode is ${dbMode}`);
  assert.equal(dbMode, process.env.FIRESTORE_EMULATOR_HOST ? 'firestore-emulator' : 'firestore');
});

test('firestore-seed: seedBase creates admin, bots, settings — no demo accounts', async () => {
  const admin = await getUser('admin@sahara.local');
  assert.ok(admin, 'master admin seeded');
  assert.equal(admin.id, 'user-admin');
  assert.equal(admin.role, 'admin');
  assert.equal(admin.commission_pct, 50);
  assert.equal(admin.balance, 0);
  assert.ok(verifyPassword('admin1234', admin.password_hash), 'admin password verifies (test-only password)');
  const bots = await queryRows('users', { filters: [['isBot', '==', true]] });
  assert.equal(bots.length, 2, 'two liquidity bots seeded');
  for (const bot of bots) {
    assert.equal(bot.balance, 1000000, `${bot.email} bot balance is 1,000,000`);
    assert.equal(bot.role, 'user');
  }
  for (const demo of ['demo@sahara.local', 'agent@sahara.local', 'player@sahara.local']) {
    assert.equal(await getUser(demo), null, `${demo} must not exist`);
  }
  assert.equal(await getSetting('min_stake'), 10);
  assert.equal(await getSetting('liability_ceiling'), 500000);
  assert.equal(await getSetting('commission_pct'), 0);
});

test('firestore-seed: password hash preserved and still verifies', async () => {
  const stored = hashPassword('oldpass123');
  await setDoc('users', 'user-spot', {
    id: 'user-spot', email: 'spot@sahara.local', username: 'spot',
    firstname: 'Spot', lastname: 'Check', country: 'PK', currency: 'DEMO',
    password_hash: stored, balance: 4321, role: 'user', created_at: new Date().toISOString(),
  });
  const row = await getDoc('users', 'user-spot');
  assert.ok(row.password_hash.includes(':'), 'scrypt salt:hash format kept');
  assert.ok(verifyPassword('oldpass123', row.password_hash), 'old password verifies against stored hash');
  assert.equal(verifyPassword('wrongpass', row.password_hash), false, 'wrong password rejected');
});

test('firestore-seed: seed script refuses without a password, stops cleanly when admin exists', async () => {
  // Run 1: no SAHARA_SEED_ADMIN_PASSWORD -> exit 1, nothing written.
  const envNoPass = { ...process.env };
  delete envNoPass.SAHARA_SEED_ADMIN_PASSWORD;
  const refused = spawnSync(process.execPath, [SEED_SCRIPT], { cwd: BACKEND_DIR, env: envNoPass, encoding: 'utf8' });
  assert.equal(refused.status, 1, `seed without password must exit 1 (got ${refused.status}): ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr || refused.stdout, /REFUSED/, 'refusal message names the missing password');

  // Run 2: password supplied but the admin already exists (seedBase ran
  // in before()) -> exit 0, STOP, nothing changed. This is the safe
  // path: the script never reaches the writes.
  const envPass = { ...process.env, SAHARA_SEED_ADMIN_PASSWORD: 'test-seed-password-123' };
  const stopped = spawnSync(process.execPath, [SEED_SCRIPT], { cwd: BACKEND_DIR, env: envPass, encoding: 'utf8' });
  assert.equal(stopped.status, 0, `seed with existing admin must exit 0 (got ${stopped.status}): ${stopped.stdout}${stopped.stderr}`);
  assert.match(stopped.stdout, /STOP: admin doc user-admin/, 'seed stops on the existing admin');

  // Nothing was overwritten: the test admin password + bot balances are intact.
  const admin = await getUser('admin@sahara.local');
  assert.ok(verifyPassword('admin1234', admin.password_hash), 'admin password unchanged by the stopped seed');
  const bots = await queryRows('users', { filters: [['isBot', '==', true]] });
  assert.equal(bots.length, 2, 'bots untouched by the stopped seed');
  for (const bot of bots) assert.equal(bot.balance, 1000000);
});

test('firestore-seed: write -> read round-trip, nothing lost (owner-critical fields)', async () => {
  const now = new Date().toISOString();
  // Representative rows in the owner-critical collections (plus the rest).
  await setDoc('bets', 'test-bet-1', {
    id: 'test-bet-1', user_id: 'user-spot', event_id: 'cbz-1', market: 'Match Winner',
    selection: 'Team A', odds: 2.5, stake: 1000, potential_return: 2500,
    status: 'won', created_at: now, settled_at: now,
  });
  await setDoc('transactions', 'test-txn-1', {
    id: 'test-txn-1', user_id: 'user-spot', type: 'bet_stake', amount: -1000,
    balance_after: 3321, note: 'round-trip stake', created_at: now,
  });
  await setDoc('transactions', 'test-txn-2', {
    id: 'test-txn-2', user_id: 'user-spot', type: 'bet_win', amount: 2500,
    balance_after: 5821, note: 'round-trip win', created_at: now,
  });
  await setDoc('exchange_offers', 'test-offer-1', {
    id: 'test-offer-1', user_id: 'user-spot', event_id: 'cbz-1', market: 'Match Winner',
    selection: 'Team A', side: 'back', odds: 2.5, stake: 1000,
    escrow_locked: 1000, escrow_held: 1000, matched_stake: 0, status: 'open', created_at: now,
  });
  const bet = await getDoc('bets', 'test-bet-1');
  assert.equal(bet.odds, 2.5, 'bets.odds survives the round-trip');
  assert.equal(bet.status, 'won', 'bets.status survives the round-trip');
  assert.equal(bet.stake, 1000);
  const txns = await queryRows('transactions', { filters: [['userId', '==', 'user-spot']] });
  const byId = Object.fromEntries(txns.map((t) => [t.id, t]));
  assert.equal(byId['test-txn-1'].amount, -1000, 'ledger stake row intact');
  assert.equal(byId['test-txn-1'].balance_after, 3321, 'ledger balance_after intact');
  assert.equal(byId['test-txn-2'].amount, 2500, 'ledger win row intact');
  assert.equal(byId['test-txn-2'].type, 'bet_win');
  const offer = await getDoc('exchange_offers', 'test-offer-1');
  assert.equal(offer.escrow_held, 1000, 'offer escrow intact');
  assert.equal(offer.status, 'open');
  const user = await getDoc('users', 'user-spot');
  assert.equal(user.balance, 4321, 'users.balance intact');
});
