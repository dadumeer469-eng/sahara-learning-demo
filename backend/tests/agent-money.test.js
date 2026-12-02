'use strict';
// Agent money rule (owner decision, 2 Dec 2026 08:32 PKT — supersedes
// the 08:29 withdraw-only rule):
// "agent ko paise admin dega; admin agent nikal bhi skta hai dal bhi
// sakta; or agent bhi aise user ko paise dal bhi skta hai nikal bhi
// skta hai."
//   1. Master admin: add AND withdraw to anyone (agents + users).
//      The admin funds the agent's balance (issuance, audited under
//      the admin).
//   2. Agent: ADD and WITHDRAW with its OWN downline players only.
//      Not another agent's player, not an unassigned player, not
//      another agent, not itself.
//   3. An agent NEVER creates money: an agent's add is funded from
//      the agent's OWN balance (player +X, agent -X); a withdrawal
//      returns the money to the agent (player -X, agent +X). Both legs
//      are type 'agent_transfer' in the double-entry ledger (never
//      counted as issuance), share one transfer id, and are audited
//      under the acting agent. Fail-closed: negative balance
//      impossible on either side; denied attempts are audit-logged
//      and move no money.
// Same harness style as tests/admin-payments-roles.test.js: Firestore
// (seedBase), server on an ephemeral port. Tests run in file order;
// balances are tracked across them (see the comments).
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { server } = require('../server/index');
const { queryRows, getUserById } = require('../server/firestore');
const { seedBase } = require('./helpers');

let base; let adminToken; let agentAToken; let agentBToken;
let agentAId; let agentBId; let playerAId; let playerBId; let orphanId;
const agentAEmail = 'am-agent-a@example.com';
const agentBEmail = 'am-agent-b@example.com';
const playerAEmail = 'am-player-a@example.com';
const playerBEmail = 'am-player-b@example.com';
const orphanEmail = 'am-orphan@example.com';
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
const balanceOf = async (id) => (await getUserById(id)).balance;
// Latest 'agent_transfer' ledger row for a user (the transactions
// collection IS the ledger in the Firestore port — see server/ledger.js).
const latestTransfer = async (userId) => {
  const rows = (await queryRows('transactions', { filters: [['userId', '==', userId]] }))
    .filter((r) => r.type === 'agent_transfer')
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return rows[0] || null;
};
const auditEntries = async (action) => {
  const r = await call('GET', '/admin/audit-log?limit=200', null, adminToken);
  assert.equal(r.status, 200);
  return r.data.filter((a) => a.action === action);
};
const transferRows = async (userId) => {
  const r = await latestTransfer(userId);
  return r ? { actor_email: r.actor_email, note: r.note } : null;
};
const latestTxn = async (userId) => {
  const rows = (await queryRows('transactions', { filters: [['userId', '==', userId]] }))
    .filter((r) => r.type === 'agent_transfer')
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return rows[0] || null;
};
const xferId = (note) => /xfer-[0-9a-f]{8}/.exec(note || '')?.[0];

before(async () => {
  await seedBase();
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = await loginAs('admin@sahara.local', 'admin1234');
  const mkAgent = async (email, initialBalance) => {
    const r = await call('POST', '/admin/agents',
      { email, password: 'secret123', commissionPct: 20, creditLimit: 50000, initialBalance }, adminToken);
    assert.equal(r.status, 201, `create agent ${email}: ${JSON.stringify(r.data)}`);
    return r.data.user.id;
  };
  agentAId = await mkAgent(agentAEmail, 5000);
  agentBId = await mkAgent(agentBEmail, 0);
  agentAToken = await loginAs(agentAEmail, 'secret123');
  agentBToken = await loginAs(agentBEmail, 'secret123');
  const mkPlayer = async (email, balance, parentId) => {
    const r = await call('POST', '/admin/users',
      { email, password: 'secret123', initialBalance: balance, ...(parentId ? { parentId } : {}) }, adminToken);
    assert.equal(r.status, 201, `create player ${email}: ${JSON.stringify(r.data)}`);
    return r.data.user.id;
  };
  playerAId = await mkPlayer(playerAEmail, 1000, agentAId);
  playerBId = await mkPlayer(playerBEmail, 1000, agentBId);
  orphanId = await mkPlayer(orphanEmail, 1000);
});
after(() => server.close());

test('agent withdraw own player via /admin/deduct: player -200, agent +200, audited under the agent', async () => {
  const r = await call('POST', '/admin/deduct', { userId: playerAId, amount: 200 }, agentAToken);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.balance, 800);
  assert.equal(r.data.agentBalance, 5200);
  assert.equal(await balanceOf(playerAId), 800);
  assert.equal(await balanceOf(agentAId), 5200);
  // Wallet transaction rows on BOTH sides, type 'agent_transfer'.
  const pTxn = await latestTxn(playerAId);
  assert.deepEqual({ amount: pTxn.amount, balance_after: pTxn.balance_after }, { amount: -200, balance_after: 800 });
  const aTxn = await latestTxn(agentAId);
  assert.deepEqual({ amount: aTxn.amount, balance_after: aTxn.balance_after }, { amount: 200, balance_after: 5200 });
  // Audit-log entry names the ACTING agent, not the master admin.
  const entries = await auditEntries('deduct');
  const entry = entries.find((a) => a.detail.includes(playerAEmail) && a.detail.includes('-200'));
  assert.ok(entry, 'deduct audit entry expected');
  assert.equal(entry.adminEmail, agentAEmail);
  // Double-entry ledger: one 'agent_transfer' row per side, same
  // transfer id, both carrying the agent as actor.
  const pLed = await transferRows(playerAId);
  const aLed = await transferRows(agentAId);
  assert.ok(pLed && aLed, 'ledger entries expected on both sides');
  assert.equal(pLed.actor_email, agentAEmail);
  assert.equal(aLed.actor_email, agentAEmail);
  assert.ok(xferId(pLed.note), 'player leg carries a transfer id');
  assert.equal(xferId(pLed.note), xferId(aLed.note), 'both legs share one transfer id');
});

test('agent withdraw own player via /admin/users/:id/credit (negative amount)', async () => {
  const r = await call('POST', `/admin/users/${playerAId}/credit`, { amount: -100, reason: 'agent pull-back' }, agentAToken);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.balance, 700);
  assert.equal(r.data.agentBalance, 5300);
  assert.equal(await balanceOf(playerAId), 700);
  assert.equal(await balanceOf(agentAId), 5300);
  const entries = await auditEntries('user.credit.withdraw');
  const entry = entries.find((a) => a.detail.includes(playerAEmail) && a.detail.includes('-100'));
  assert.ok(entry, 'user.credit.withdraw audit entry expected');
  assert.equal(entry.adminEmail, agentAEmail);
});

test('agent withdraw: another agent\'s player is DENIED on both endpoints, nothing moves', async () => {
  const beforeB = await balanceOf(playerBId);
  const beforeA = await balanceOf(agentAId);
  const d = await call('POST', '/admin/deduct', { userId: playerBId, amount: 100 }, agentAToken);
  assert.equal(d.status, 403, JSON.stringify(d.data));
  assert.match(d.data.error, /own downline/i);
  const c = await call('POST', `/admin/users/${playerBId}/credit`, { amount: -100 }, agentAToken);
  assert.equal(c.status, 403, JSON.stringify(c.data));
  assert.equal(await balanceOf(playerBId), beforeB, 'denied withdrawal moved nothing');
  assert.equal(await balanceOf(agentAId), beforeA, 'denied withdrawal moved nothing');
  // Denied attempts are audit-logged.
  const denied = await auditEntries('deduct.denied');
  assert.ok(denied.some((a) => a.adminEmail === agentAEmail && a.detail.includes(playerBEmail)),
    'deduct.denied audit entry expected');
  const deniedCredit = await auditEntries('user.credit.withdraw.denied');
  assert.ok(deniedCredit.some((a) => a.adminEmail === agentAEmail && a.detail.includes(playerBEmail)),
    'user.credit.withdraw.denied audit entry expected');
});

test('agent withdraw: unassigned player is DENIED on both endpoints', async () => {
  const before = await balanceOf(orphanId);
  assert.equal((await call('POST', '/admin/deduct', { userId: orphanId, amount: 100 }, agentAToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${orphanId}/credit`, { amount: -100 }, agentAToken)).status, 403);
  assert.equal(await balanceOf(orphanId), before, 'denied withdrawal moved nothing');
});

test('agent withdraw: another agent and itself are DENIED (target must be a player)', async () => {
  assert.equal((await call('POST', '/admin/deduct', { userId: agentBId, amount: 100 }, agentAToken)).status, 403);
  assert.equal((await call('POST', '/admin/deduct', { userId: agentAId, amount: 100 }, agentAToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${agentBId}/credit`, { amount: -100 }, agentAToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${agentAId}/credit`, { amount: -100 }, agentAToken)).status, 403);
});

test('agent add own player via /admin/users/:id/credit: player +200, agent -200 (funded from agent balance)', async () => {
  const r = await call('POST', `/admin/users/${playerAId}/credit`, { amount: 200, reason: 'agent funds player' }, agentAToken);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.balance, 900);
  assert.equal(r.data.agentBalance, 5100);
  assert.equal(await balanceOf(playerAId), 900);
  assert.equal(await balanceOf(agentAId), 5100);
  const entries = await auditEntries('user.credit.add');
  const entry = entries.find((a) => a.detail.includes(playerAEmail) && a.detail.includes('+200'));
  assert.ok(entry, 'user.credit.add audit entry expected');
  assert.equal(entry.adminEmail, agentAEmail);
  // Ledger legs share one transfer id, actor is the agent.
  const pLed = await transferRows(playerAId);
  const aLed = await transferRows(agentAId);
  assert.ok(pLed && aLed, 'ledger entries expected on both sides');
  assert.equal(pLed.actor_email, agentAEmail);
  assert.equal(aLed.actor_email, agentAEmail);
  assert.ok(xferId(pLed.note));
  assert.equal(xferId(pLed.note), xferId(aLed.note), 'both legs share one transfer id');
});

test('agent add: another agent\'s player and unassigned player are DENIED, nothing moves', async () => {
  const beforeB = await balanceOf(playerBId);
  const beforeO = await balanceOf(orphanId);
  const beforeA = await balanceOf(agentAId);
  assert.equal((await call('POST', `/admin/users/${playerBId}/credit`, { amount: 100 }, agentAToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${orphanId}/credit`, { amount: 100 }, agentAToken)).status, 403);
  assert.equal(await balanceOf(playerBId), beforeB, 'denied add moved nothing');
  assert.equal(await balanceOf(orphanId), beforeO, 'denied add moved nothing');
  assert.equal(await balanceOf(agentAId), beforeA, 'denied add moved nothing');
  const denied = await auditEntries('user.credit.add.denied');
  assert.ok(denied.some((a) => a.adminEmail === agentAEmail && a.detail.includes(playerBEmail)),
    'user.credit.add.denied audit entry expected');
});

test('agent add: cannot create money — add above own balance is 400, exact balance succeeds', async () => {
  // Agent A balance is 5100 here.
  const over = await call('POST', `/admin/users/${playerAId}/credit`, { amount: 5101 }, agentAToken);
  assert.equal(over.status, 400, JSON.stringify(over.data));
  assert.match(over.data.error, /exceeds your balance|cannot create/i);
  assert.equal(await balanceOf(playerAId), 900, 'refused add moved nothing');
  assert.equal(await balanceOf(agentAId), 5100, 'refused add moved nothing');
  const exact = await call('POST', `/admin/users/${playerAId}/credit`, { amount: 5100 }, agentAToken);
  assert.equal(exact.status, 200, JSON.stringify(exact.data));
  assert.equal(exact.data.balance, 6000);
  assert.equal(exact.data.agentBalance, 0);
  assert.equal(await balanceOf(playerAId), 6000);
  assert.equal(await balanceOf(agentAId), 0);
});

test('agent add via /admin/topup is DENIED (pure-add endpoint is master-only)', async () => {
  assert.equal((await call('POST', '/admin/topup', { userId: playerAId, amount: 100 }, agentAToken)).status, 403);
  assert.equal((await call('POST', '/admin/topup', { userId: playerBId, amount: 100 }, agentAToken)).status, 403);
});

test('master admin: add/withdraw to agents and users — admin funds the agent (issuance)', async () => {
  // Master adds 500 to agent B (within its 50000 credit limit).
  const top = await call('POST', `/admin/users/${agentBId}/credit`, { amount: 500 }, adminToken);
  assert.equal(top.status, 200, JSON.stringify(top.data));
  assert.equal(top.data.balance, 500);
  // Master withdraws 200 from agent B.
  const down = await call('POST', '/admin/deduct', { userId: agentBId, amount: 200 }, adminToken);
  assert.equal(down.status, 200, JSON.stringify(down.data));
  assert.equal(down.data.balance, 300);
  // Master add/withdraw to any user, any branch.
  const upB = await call('POST', `/admin/users/${playerBId}/credit`, { amount: 100 }, adminToken);
  assert.equal(upB.status, 200);
  assert.equal(upB.data.balance, 1100);
  const downO = await call('POST', `/admin/users/${orphanId}/credit`, { amount: -250 }, adminToken);
  assert.equal(downO.status, 200);
  assert.equal(downO.data.balance, 750);
  // The master->agent issuance is audited under the admin in the ledger.
  const issuance = await call('GET', '/admin/ledger/issuance?limit=50', null, adminToken);
  assert.equal(issuance.status, 200);
  const entry = issuance.data.find((e) => e.user_id === agentBId && e.amount === 500);
  assert.ok(entry, 'master issuance ledger entry expected');
  assert.equal(entry.actor_email, 'admin@sahara.local');
});

test('negative balance is impossible on either side', async () => {
  // Agent A balance is 0: any add is refused.
  assert.equal((await call('POST', `/admin/users/${playerAId}/credit`, { amount: 1 }, agentAToken)).status, 400);
  // Player A balance is 6000: withdrawing more is refused.
  const over = await call('POST', '/admin/deduct', { userId: playerAId, amount: 6001 }, agentAToken);
  assert.equal(over.status, 400, JSON.stringify(over.data));
  assert.match(over.data.error, /below 0/i);
  const overCredit = await call('POST', `/admin/users/${playerAId}/credit`, { amount: -6001 }, agentAToken);
  assert.equal(overCredit.status, 400);
  // Master overdraft is refused too.
  assert.equal((await call('POST', '/admin/deduct', { userId: playerBId, amount: 100000 }, adminToken)).status, 400);
  assert.equal(await balanceOf(playerAId), 6000, 'overdraft moved nothing');
  assert.equal(await balanceOf(playerBId), 1100, 'overdraft moved nothing');
  assert.equal(await balanceOf(agentAId), 0, 'overdraft moved nothing');
});

test('issuance audit never counts an agent transfer as issued money', async () => {
  const issuance = await call('GET', '/admin/ledger/issuance?limit=100', null, adminToken);
  assert.equal(issuance.status, 200);
  assert.ok(!issuance.data.some((e) => e.actor_email === agentAEmail),
    'no issuance row may name the agent — transfers are not issuance');
  assert.ok(issuance.data.some((e) => e.actor_email === 'admin@sahara.local'),
    'master issuance rows are still present');
});

test('player callers still get 403 on money endpoints (requireStaff)', async () => {
  const playerToken = await loginAs(playerAEmail, 'secret123');
  assert.equal((await call('POST', '/admin/deduct', { userId: playerBId, amount: 1 }, playerToken)).status, 403);
  assert.equal((await call('POST', `/admin/users/${playerBId}/credit`, { amount: -1 }, playerToken)).status, 403);
  assert.equal((await call('POST', '/admin/topup', { userId: playerBId, amount: 1 }, playerToken)).status, 403);
});
