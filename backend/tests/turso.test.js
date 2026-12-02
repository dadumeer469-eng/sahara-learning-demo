'use strict';
// Turso migration tests (local libsql file mode — no Turso account needed).
// Covers: seed-on-fresh-DB, local fallback mode, password-hash preservation
// (users keep the SAME password after the move), and a full
// export -> import -> verify round-trip with checksums over ALL tables,
// including the owner-critical data: bets.odds/status, users.balance and
// the full transactions history.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-turso-')), 'test.db');
const { db, dbMode, closeDb } = require('../server/db');
const { hashPassword, verifyPassword } = require('../server/auth');

const BACKEND_DIR = path.join(__dirname, '..');

test('turso: local fallback mode when no Turso env is set', () => {
  assert.equal(dbMode, 'local');
});

test('turso: seed-on-fresh-DB creates admin, bots, settings, migrations', () => {
  const admin = db.prepare("SELECT * FROM users WHERE email = 'admin@sahara.local'").get();
  assert.ok(admin, 'master admin seeded');
  assert.equal(admin.role, 'admin');
  assert.equal(admin.commission_pct, 50);
  assert.ok(verifyPassword('admin1234', admin.password_hash), 'admin password verifies');
  const bots = db.prepare("SELECT * FROM users WHERE is_bot = 1").all();
  // Two liquidity bots + the house instant-fill account (also is_bot).
  assert.equal(bots.filter((b) => b.email.startsWith('bot-market-')).length, 2, 'two liquidity bots seeded');
  assert.equal(bots.length, 3, 'two liquidity bots + house');
  assert.ok(db.prepare("SELECT * FROM users WHERE email = 'house@sahara.local'").get(), 'house seeded');
  for (const demo of ['demo@sahara.local', 'agent@sahara.local', 'player@sahara.local']) {
    assert.equal(db.prepare('SELECT id FROM users WHERE email = ?').get(demo), undefined, `${demo} must not exist`);
  }
  const migs = db.prepare('SELECT COUNT(*) c FROM _migrations').get().c;
  assert.equal(migs, 18, 'all 18 versioned migrations applied (14 base + 4 CBVS Slice 1 receipt columns)');
  assert.equal(db.prepare("SELECT value FROM admin_settings WHERE key = 'min_stake'").get().value, '10');
  assert.equal(db.prepare("SELECT value FROM admin_settings WHERE key = 'liability_ceiling'").get().value, '500000');
});

test('turso: password hash preserved and still verifies (same password after move)', () => {
  db.prepare(`INSERT INTO users (id, email, username, firstname, lastname, country, currency, password_hash, balance, role, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('user-spot', 'spot@sahara.local', 'spot', 'Spot', 'Check', 'PK', 'DEMO',
      hashPassword('oldpass123'), 4321, 'user', new Date().toISOString());
  const stored = db.prepare('SELECT password_hash FROM users WHERE id = ?').get('user-spot').password_hash;
  assert.ok(stored.includes(':'), 'scrypt salt:hash format kept');
  assert.ok(verifyPassword('oldpass123', stored), 'old password verifies against stored hash');
  assert.equal(verifyPassword('wrongpass', stored), false, 'wrong password rejected');
});

test('turso: export -> import -> verify round-trip, nothing lost', () => {
  const now = new Date().toISOString();
  // Representative rows in the owner-critical tables (plus the rest).
  db.prepare(`INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at, settled_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('bet-1', 'user-spot', 'cbz-1', 'Match Winner', 'Team A', 2.5, 1000, 2500, 'won', now, now);
  db.prepare(`INSERT INTO bets (id, user_id, event_id, market, selection, odds, stake, potential_return, status, created_at, settled_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('bet-2', 'user-spot', 'cbz-1', 'Match Winner', 'Team B', 1.8, 500, 900, 'lost', now, now);
  db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
              VALUES (?,?,?,?,?,?,?)`).run('txn-1', 'user-spot', 'topup', 5000, 5000, 'topup', now);
  db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
              VALUES (?,?,?,?,?,?,?)`).run('txn-2', 'user-spot', 'bet_stake', -1000, 4000, 'bet-1 stake', now);
  db.prepare(`INSERT INTO transactions (id, user_id, type, amount, balance_after, note, created_at)
              VALUES (?,?,?,?,?,?,?)`).run('txn-3', 'user-spot', 'bet_win', 2500, 6500, 'bet-1 win', now);
  db.prepare(`INSERT INTO events (id, sport, league, home, away, start_time, status, markets, live_state)
              VALUES (?,?,?,?,?,?,?,?,?)`)
    .run('cbz-1', 'cricket', 'Test League', 'Team A', 'Team B', now, 'finished', '{"m":[]}', null);
  db.prepare(`INSERT INTO exchange_offers (id, user_id, event_id, market, selection, side, odds, stake, escrow_locked, escrow_held, matched_stake, status, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('offer-1', 'user-spot', 'cbz-1', 'Match Winner', 'Team A', 'back', 2.5, 1000, 1000, 0, 1000, 'settled', now, now);
  db.prepare(`INSERT INTO exchange_pairs (id, event_id, market, selection, backer_offer_id, layer_offer_id, backer_id, layer_id, odds, stake, liability, status, winner, created_at, settled_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('pair-1', 'cbz-1', 'Match Winner', 'Team A', 'offer-1', 'offer-2', 'user-spot', 'user-bot-1', 2.5, 1000, 1500, 'settled', 'backer', now, now);
  db.prepare(`INSERT INTO scraped_rates (match_key, home, away, snapshot, received_at, updated_at)
              VALUES (?,?,?,?,?,?)`).run('team-a-vs-team-b', 'Team A', 'Team B', '{"odds":2.5}', now, now);
  db.prepare(`INSERT INTO favorites (user_id, game_id) VALUES (?,?)`).run('user-spot', 'cbz-1');
  db.prepare(`INSERT INTO admin_audit_log (id, admin_id, admin_email, action, detail, created_at)
              VALUES (?,?,?,?,?,?)`).run('audit-1', 'user-admin', 'admin@sahara.local', 'user.create', 'spot created', now);
  db.prepare(`INSERT INTO topup_requests (id, user_id, amount, status, note, created_at, decided_at, decided_by)
              VALUES (?,?,?,?,?,?,?,?)`).run('topup-1', 'user-spot', 5000, 'approved', '', now, now, 'user-admin');
  db.prepare(`INSERT INTO promotions (id, title, description, bonus_amount, active, created_at, created_by)
              VALUES (?,?,?,?,?,?,?)`).run('promo-9', 'Test Promo', 'd', 100, 1, now, 'user-admin');
  db.prepare(`INSERT INTO promo_grants (promotion_id, user_id, created_at) VALUES (?,?,?)`).run('promo-9', 'user-spot', now);
  db.prepare(`INSERT INTO commission_entries (id, agent_id, period, source_bet_id, ggr, rate, amount, kind, note, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?)`).run('ce-1', 'user-admin', '2026-W48', 'bet-1', 1000, 10, 100, 'commission', '', now);
  db.prepare(`INSERT INTO settlements (id, agent_id, period, turnover, ggr, rate, commission, balance_carried_forward, created_at)
              VALUES (?,?,?,?,?,?,?,?,?)`).run('set-1', 'user-admin', '2026-W48', 5000, 1000, 10, 100, 0, now);

  // Close our facade connection so the export can open the file cleanly.
  closeDb();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-turso-rt-'));
  const dumpFile = path.join(tmp, 'dump.json');
  const targetFile = path.join(tmp, 'target.db');
  const run = (args, env) => execFileSync('node', args, {
    cwd: BACKEND_DIR, env: { ...process.env, ...env }, stdio: 'pipe', timeout: 120000,
  }).toString();

  // 1. Export the source file.
  run(['scripts/export-db.cjs', process.env.SAHARA_DB, '--out', dumpFile]);
  const dump = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));
  assert.ok(dump.tables.users.count >= 4, 'users exported');
  assert.equal(dump.tables.bets.count, 2, 'both bets exported');
  assert.equal(dump.tables.transactions.count, 6, 'all transactions exported (2 bot seeds + house seed + 3 spot)');
  assert.equal(dump.tables.exchange_pairs.count, 1, 'exchange pair exported');
  assert.equal(dump.tables.commission_entries.count, 1, 'commission entry exported');

  // 2. Boot db.js once against the target file (creates schema + seeds).
  run(['-e', `process.env.SAHARA_DB=${JSON.stringify(targetFile)}; const m=require('./server/db'); m.closeDb();`]);

  // 3. Import the dump into the target (local file: URL = test stand-in for Turso).
  run(['scripts/import-db.cjs', dumpFile], { TURSO_DATABASE_URL: 'file:' + targetFile });
  // 4. Standalone verification must pass.
  run(['scripts/verify-migration.cjs', dumpFile], { TURSO_DATABASE_URL: 'file:' + targetFile });

  // 5. Spot-check the migrated data directly in the target file.
  const target = new DatabaseSync(targetFile, { readOnly: true });
  const u = target.prepare('SELECT * FROM users WHERE id = ?').get('user-spot');
  assert.equal(u.balance, 4321, 'balance intact');
  assert.ok(verifyPassword('oldpass123', u.password_hash), 'SAME password still works after migration');
  const b1 = target.prepare('SELECT * FROM bets WHERE id = ?').get('bet-1');
  assert.equal(b1.odds, 2.5, 'bet rate (odds) exact');
  assert.equal(b1.status, 'won', 'win recorded');
  assert.equal(b1.stake, 1000);
  const b2 = target.prepare('SELECT * FROM bets WHERE id = ?').get('bet-2');
  assert.equal(b2.status, 'lost', 'loss recorded');
  const txns = target.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at').all('user-spot');
  assert.deepEqual(txns.map((t) => [t.type, t.amount, t.balance_after]), [
    ['topup', 5000, 5000], ['bet_stake', -1000, 4000], ['bet_win', 2500, 6500],
  ], 'balance history intact, in order');
  const p = target.prepare('SELECT * FROM exchange_pairs WHERE id = ?').get('pair-1');
  assert.equal(p.winner, 'backer');
  assert.equal(p.liability, 1500);
  assert.equal(target.prepare('SELECT amount FROM commission_entries WHERE id = ?').get('ce-1').amount, 100);
  target.close();
});
