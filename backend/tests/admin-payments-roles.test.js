'use strict';
// Admin-only payments + role promotion tests (virtual credits only).
// Covers POST /admin/users/:id/credit (add/withdraw — master admin:
// anyone; agent: own downline players only, funded from the agent's
// own balance, owner rule 2 Dec 2026 08:32 PKT; below-zero guard,
// audit + wallet rows + ledger issuance audit) and POST
// /admin/users/:id/role (promote player->agent, promote to master_admin,
// demote guards, audit). OWNER RULE (2 Dec 2026, 07:50 PKT): demo money
// is ISSUED only by the master admin — an agent can never create
// money; its adds are transfers from its own balance (see
// tests/agent-money.test.js for the full matrix). Same harness style as
// tests/admin.test.js: temp SAHARA_DB, server on an ephemeral port.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-payments-')), 'test.db');
const { server, liveStore } = require('../server/index');
const { db } = require('../server/db');

let base; let adminToken; let agentToken; let agentId; let agentPlayerId; let plainPlayerId;
const call = async (method, p, body, auth) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
const loginAs = async (email, password) => {
  const r = await call('POST', '/auth/login', { email, password });
  assert.equal(r.status, 200, `login failed for ${email}: ${JSON.stringify(r.data)}`);
  return r.data.accessToken;
};
const makePlayer = async (email, balance, auth, extra) => {
  const r = await call('POST', '/admin/users',
    { email, password: 'secret123', initialBalance: balance, ...(extra || {}) }, auth);
  assert.equal(r.status, 201, `create player ${email}: ${JSON.stringify(r.data)}`);
  return r.data.user;
};
const auditActions = async () => {
  const r = await call('GET', '/admin/audit-log?limit=200', null, adminToken);
  assert.equal(r.status, 200);
  return r.data.map((a) => a.action);
};

before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = await loginAs('admin@sahara.local', 'admin1234');
  const agent = await call('POST', '/admin/agents',
    { email: 'payagent@example.com', password: 'secret123', commissionPct: 20, creditLimit: 50000, initialBalance: 5000 }, adminToken);
  assert.equal(agent.status, 201, `create agent: ${JSON.stringify(agent.data)}`);
  agentId = agent.data.user.id;
  agentToken = await loginAs('payagent@example.com', 'secret123');
  const agentPlayer = await makePlayer('payplayer@example.com', 500, adminToken, { parentId: agentId });
  agentPlayerId = agentPlayer.id;
  const plain = await makePlayer('plainplayer@example.com', 1000, adminToken);
  plainPlayerId = plain.id;
});
after(() => server.close());

test('admin credit: add funds returns the new balance + writes txn + audit', async () => {
  const r = await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: 500, reason: 'test add' }, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.balance, 1500);
  assert.equal(r.data.email, 'plainplayer@example.com');
  // Wallet transaction row for the player.
  const token = await loginAs('plainplayer@example.com', 'secret123');
  const txns = await call('GET', '/wallet/transactions', null, token);
  assert.ok(txns.data.some((t) => t.type === 'topup' && t.amount === 500 && t.balanceAfter === 1500));
  // Audit-log entry with before/after.
  const audit = await call('GET', '/admin/audit-log?limit=200', null, adminToken);
  const entry = audit.data.find((a) => a.action === 'user.credit.add' && a.detail.includes('plainplayer@example.com'));
  assert.ok(entry, 'user.credit.add audit entry expected');
  assert.match(entry.detail, /1000 -> 1500/);
});

test('admin credit: withdraw funds; below-zero is rejected and leaves the balance', async () => {
  const r = await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: -400 }, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.balance, 1100);
  const over = await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: -1101 }, adminToken);
  assert.equal(over.status, 400);
  assert.match(over.data.error, /below 0/i);
  const users = await call('GET', '/admin/users', null, adminToken);
  assert.equal(users.data.find((u) => u.id === plainPlayerId).balance, 1100);
  assert.ok((await auditActions()).includes('user.credit.withdraw'));
});

test('admin credit: validation + admin/bot/missing targets refused', async () => {
  assert.equal((await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: 0 }, adminToken)).status, 400);
  assert.equal((await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: 1.5 }, adminToken)).status, 400);
  assert.equal((await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: 1000001 }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/users/user-nope/credit', { amount: 100 }, adminToken)).status, 404);
  assert.equal((await call('POST', '/admin/users/user-admin/credit', { amount: 100 }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/users/user-bot-1/credit', { amount: 100 }, adminToken)).status, 400);
});

test('admin credit: non-admin rules — players 403; agents move money only with their own players, funded from their own balance', async () => {
  // Owner rules (2 Dec 2026, 07:50 + 08:32 PKT): demo money is ISSUED
  // only by the master admin, but an agent may add to / withdraw from
  // a player in its own downline — an add is funded from the agent's
  // own balance (payagent starts at 5000), a withdrawal returns to it.
  const playerToken = await loginAs('plainplayer@example.com', 'secret123');
  assert.equal((await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: 100 }, playerToken)).status, 403);
  // Agent adds 500 to its own player: allowed, agent balance drops.
  const add = await call('POST', `/admin/users/${agentPlayerId}/credit`, { amount: 500 }, agentToken);
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.equal(add.data.balance, 1000);
  assert.equal(add.data.agentBalance, 4500);
  // Agent withdrawing from its own player: allowed, agent balance grows.
  const down = await call('POST', `/admin/users/${agentPlayerId}/credit`, { amount: -200 }, agentToken);
  assert.equal(down.status, 200, JSON.stringify(down.data));
  assert.equal(down.data.balance, 800);
  assert.equal(down.data.agentBalance, 4700);
  // Agent cannot touch a player outside its downline, either direction.
  assert.equal((await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: 100 }, agentToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${plainPlayerId}/credit`, { amount: -100 }, agentToken)).status, 403);
  // Agent cannot adjust another agent, and cannot use the role endpoint.
  assert.equal((await call('POST', `/admin/users/${agentId}/credit`, { amount: 100 }, agentToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${agentId}/credit`, { amount: -100 }, agentToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${plainPlayerId}/role`, { role: 'agent' }, agentToken)).status, 403);
  // Balances after the allowed agent moves: player 500 +500 -200 = 800.
  const users = await call('GET', '/admin/users', null, adminToken);
  assert.equal(users.data.find((u) => u.id === agentPlayerId).balance, 800);
  // The master admin can still credit the agent's player (issuance).
  const up = await call('POST', `/admin/users/${agentPlayerId}/credit`, { amount: 500, reason: 'admin-only top-up' }, adminToken);
  assert.equal(up.status, 200);
  assert.equal(up.data.balance, 1300);
  // ...and the issuance is audited in the ledger with the admin.
  const issuance = await call('GET', '/admin/ledger/issuance?limit=50', null, adminToken);
  assert.equal(issuance.status, 200);
  const entry = issuance.data.find((e) => e.user_id === agentPlayerId && e.amount === 500);
  assert.ok(entry, 'issuance ledger entry expected');
  assert.equal(entry.actor_email, 'admin@sahara.local');
});

test('admin credit: topping up an agent respects the agent credit limit', async () => {
  // Agent: limit 50000, balance 4700 (5000 initial - 500 agent-funded
  // add + 200 agent withdrawal in the previous test) -> +46000 is
  // refused, +1000 is fine.
  assert.equal((await call('POST', `/admin/users/${agentId}/credit`, { amount: 46000 }, adminToken)).status, 400);
  const up = await call('POST', `/admin/users/${agentId}/credit`, { amount: 1000 }, adminToken);
  assert.equal(up.status, 200);
  assert.equal(up.data.balance, 5700);
  const down = await call('POST', `/admin/users/${agentId}/credit`, { amount: -1000 }, adminToken);
  assert.equal(down.status, 200);
  assert.equal(down.data.balance, 4700);
});

test('role: promote player -> agent (parent defaults to master admin)', async () => {
  const player = await makePlayer('promotee@example.com', 0, adminToken);
  const r = await call('POST', `/admin/users/${player.id}/role`,
    { role: 'agent', commissionPct: 20, creditLimit: 10000 }, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.user.role, 'agent');
  assert.equal(r.data.user.parentId, 'user-admin');
  assert.equal(r.data.user.commissionPct, 20);
  assert.equal(r.data.user.creditLimit, 10000);
  // The promoted agent can log in and sees the agent panel position.
  const token = await loginAs('promotee@example.com', 'secret123');
  const me = await call('GET', '/admin/me', null, token);
  assert.equal(me.status, 200);
  assert.equal(me.data.role, 'agent');
  assert.equal(me.data.parentEmail, 'admin@sahara.local');
  assert.ok((await auditActions()).includes('user.role.promote'));
});

test('role: commission above the ceiling, above the parent, and bad credit limits are refused', async () => {
  const player = await makePlayer('promotee2@example.com', 0, adminToken);
  // Above the 50% ceiling.
  assert.equal((await call('POST', `/admin/users/${player.id}/role`,
    { role: 'agent', commissionPct: 60, creditLimit: 1000 }, adminToken)).status, 400);
  // Above the parent's commission but below the ceiling: lower the
  // master rate in the test DB to 30, then 40 must be refused.
  db.prepare("UPDATE users SET commission_pct = 30 WHERE id = 'user-admin'").run();
  try {
    assert.equal((await call('POST', `/admin/users/${player.id}/role`,
      { role: 'agent', commissionPct: 40, creditLimit: 1000 }, adminToken)).status, 400);
    assert.equal((await call('POST', `/admin/users/${player.id}/role`,
      { role: 'agent', commissionPct: 30, creditLimit: 1000 }, adminToken)).status, 200);
  } finally {
    db.prepare("UPDATE users SET commission_pct = 50 WHERE id = 'user-admin'").run();
  }
  // Bad credit limits.
  const player2 = await makePlayer('promotee3@example.com', 0, adminToken);
  assert.equal((await call('POST', `/admin/users/${player2.id}/role`,
    { role: 'agent', commissionPct: 10, creditLimit: -5 }, adminToken)).status, 400);
  assert.equal((await call('POST', `/admin/users/${player2.id}/role`,
    { role: 'agent', commissionPct: 10, creditLimit: 10000001 }, adminToken)).status, 400);
  // Invalid role, same role, missing user, non-master parent.
  assert.equal((await call('POST', `/admin/users/${player2.id}/role`, { role: 'superuser' }, adminToken)).status, 400);
  assert.equal((await call('POST', `/admin/users/${player2.id}/role`, { role: 'player' }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/users/user-nope/role', { role: 'agent' }, adminToken)).status, 404);
  assert.equal((await call('POST', `/admin/users/${player2.id}/role`,
    { role: 'agent', commissionPct: 10, creditLimit: 1000, parentId: agentId }, adminToken)).status, 400);
});

test('role: promote to master_admin creates an additional root admin', async () => {
  const player = await makePlayer('newmaster@example.com', 0, adminToken);
  const r = await call('POST', `/admin/users/${player.id}/role`, { role: 'master_admin' }, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.data.user.role, 'admin');
  assert.equal(r.data.user.parentId, null);
  assert.match(r.data.note, /additional root admin/i);
  const token = await loginAs('newmaster@example.com', 'secret123');
  assert.equal((await call('GET', '/admin/settings', null, token)).status, 200);
  // A master admin cannot be demoted, and nobody can change their own role.
  assert.equal((await call('POST', `/admin/users/${player.id}/role`, { role: 'player' }, adminToken)).status, 400);
  assert.equal((await call('POST', '/admin/users/user-admin/role', { role: 'player' }, adminToken)).status, 400);
});

test('role: demote agent -> player is refused with downline or balance, then succeeds clean', async () => {
  // payagent still has a player under it and a 4700 balance.
  assert.equal((await call('POST', `/admin/users/${agentId}/role`, { role: 'player' }, adminToken)).status, 400);
  // A fresh agent with no players but a balance is refused on balance.
  const rich = await call('POST', '/admin/agents',
    { email: 'richagent@example.com', password: 'secret123', commissionPct: 10, creditLimit: 10000, initialBalance: 1000 }, adminToken);
  assert.equal(rich.status, 201);
  assert.equal((await call('POST', `/admin/users/${rich.data.user.id}/role`, { role: 'player' }, adminToken)).status, 400);
  // Withdraw the balance to zero, then the demotion succeeds.
  assert.equal((await call('POST', `/admin/users/${rich.data.user.id}/credit`, { amount: -1000 }, adminToken)).status, 200);
  const demoted = await call('POST', `/admin/users/${rich.data.user.id}/role`, { role: 'player' }, adminToken);
  assert.equal(demoted.status, 200);
  assert.equal(demoted.data.user.role, 'user');
  assert.equal(demoted.data.user.commissionPct, 0);
  assert.equal(demoted.data.user.creditLimit, 0);
  assert.ok((await auditActions()).includes('user.role.demote'));
});
