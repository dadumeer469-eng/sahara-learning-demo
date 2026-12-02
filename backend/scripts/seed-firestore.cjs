'use strict';
// One-off Firestore seed for the Sahara backend (Phase 7 — run ONCE,
// by the owner, AFTER the Phase 3 backend is deployed and verified).
//
// Creates, ONLY if they do not exist yet:
//   - admin@sahara.local  (doc id `user-admin`, role `admin`,
//     commission_pct 50, balance 0)
//   - bot-market-1/2@sahara.local (doc ids `user-bot-1/2`, is_bot,
//     balance 1,000,000 play credits each, random unrecorded password)
//   - admin_settings/config with the 10 known defaults
//
// GUARDS:
//   - If the admin doc already exists, the script STOPS immediately
//     (prints a message, exits 0) — it never overwrites, never
//     re-seeds, never touches existing data. Run it twice, get the
//     same result as running it once.
//   - The admin password comes ONLY from the SAHARA_SEED_ADMIN_PASSWORD
//     environment variable. It is NEVER hardcoded, never printed, never
//     written to a file. The script refuses to run without it.
//   - Demo accounts (demo@, agent@, player@sahara.local) are NEVER
//     created — they were deleted at every boot in the SQLite era and
//     must NOT be migrated or recreated.
//   - Bots get a random 32-byte password that is hashed and then
//     DISCARDED (never printed, never stored) — bots never log in;
//     they are internal liquidity accounts only and must NEVER become
//     Firebase Auth users (no Auth user is created for anyone here).
//
// Usage (from backend/):
//   GOOGLE_APPLICATION_CREDENTIALS=/path/to/sahara-exchange-key.json \
//   SAHARA_SEED_ADMIN_PASSWORD='<owner-chosen password>' \
//   node scripts/seed-firestore.cjs
//
// DO NOT RUN in Phase 3 (no user migrates in Phase 3). This script is
// the Phase 7 cutover artifact; it is committed now so the cutover
// does not need new code later.
const crypto = require('node:crypto');
const {
  db, dbMode, getDoc, setDoc, getConfigDoc, nowIso, createdDateFor,
} = require('../server/firestore');
const { hashPassword } = require('../server/auth');
const { SETTING_DEFAULTS } = require('../server/settings');

const ADMIN_EMAIL = 'admin@sahara.local';
const ADMIN_ID = 'user-admin';
const BOTS = [
  { id: 'user-bot-1', email: 'bot-market-1@sahara.local', username: 'bot-market-1' },
  { id: 'user-bot-2', email: 'bot-market-2@sahara.local', username: 'bot-market-2' },
];

async function main() {
  console.log(`[seed] dbMode=${dbMode} (project: sahara-exchange)`);
  const adminPassword = process.env.SAHARA_SEED_ADMIN_PASSWORD;
  if (!adminPassword || adminPassword.length < 8) {
    console.error('[seed] REFUSED: set SAHARA_SEED_ADMIN_PASSWORD (min 8 chars) — the admin password is never hardcoded.');
    process.exit(1);
  }
  const existing = await getDoc('users', ADMIN_ID);
  if (existing) {
    console.log(`[seed] STOP: admin doc ${ADMIN_ID} (${existing.email}) already exists — nothing seeded, nothing changed.`);
    return;
  }
  const createdAt = nowIso();
  const base = {
    firstname: '', lastname: '', country: '', currency: 'DEMO',
    parent_id: null, parent_email: null, credit_limit: 0,
    blocked: false, ancestor_blocked: false,
    max_stake: null, max_win: null, vip: false, tag: null,
    free_bonus: 0, created_at: createdAt, created_date: createdDateFor(createdAt),
  };
  await setDoc('users', ADMIN_ID, {
    ...base,
    id: ADMIN_ID, email: ADMIN_EMAIL, username: 'admin',
    firstname: 'admin', password_hash: hashPassword(adminPassword),
    balance: 0, role: 'admin', commission_pct: 50, is_bot: false,
  });
  console.log(`[seed] admin ${ADMIN_EMAIL} created (id ${ADMIN_ID}, commission 50%).`);
  for (const bot of BOTS) {
    const botExists = await getDoc('users', bot.id);
    if (botExists) {
      console.log(`[seed] bot ${bot.email} already exists — skipped.`);
      continue;
    }
    // Random password, hashed, then discarded — bots never log in.
    const randomPassword = crypto.randomBytes(32).toString('hex');
    await setDoc('users', bot.id, {
      ...base,
      id: bot.id, email: bot.email, username: bot.username,
      password_hash: hashPassword(randomPassword),
      balance: 1000000, role: 'user', commission_pct: 0, is_bot: true,
    });
    console.log(`[seed] bot ${bot.email} created (id ${bot.id}, balance 1,000,000).`);
  }
  const config = await getConfigDoc();
  if (!config) {
    await setDoc('admin_settings', 'config', { ...SETTING_DEFAULTS });
    console.log('[seed] admin_settings/config created with defaults.');
  } else {
    console.log('[seed] admin_settings/config already exists — left untouched.');
  }
  console.log('[seed] DONE. Admin password was read from the environment only and is not stored anywhere by this script.');
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error('[seed] FAILED:', err.message); process.exit(1); });
