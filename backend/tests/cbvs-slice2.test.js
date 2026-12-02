'use strict';
// CBVS Slice 2 tests — scraper reliability, backend side.
//
//   * seq ordering on POST /api/scraped-rates: same-instance stale
//     push -> 409 STALE_SEQ + snapshot unchanged; new instance resets
//     the baseline; missing seq (old scraper) still accepted.
//   * validation: bad seq / instanceId / version / marketFlags -> 400,
//     and 400-before-409 ordering.
//   * flags heartbeat POST /api/scraped-flags: auth (401 wrong key,
//     403 default key in real mode), storage + exposure on
//     GET /sports/events, fbpQualified true ONLY for F+B / F+B+P
//     (F-only, B-only, P-only, F+P -> false; unobserved -> null/false).
//   * snapshot-carried marketFlags, GET /api/scraped-rates exposure,
//     GET /admin/verify/scraper version + lastSeq + seq-gap note,
//     ~2h prune of flags and of the seq baseline.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { seedBase } = require('./helpers');

process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, liveStore } = require('../server/index');

let base;
let adminToken;
const KEY = 'test-scraper-key';
const INST_A = '11111111-1111-1111-1111-111111111111';
const INST_B = '22222222-2222-2222-2222-222222222222';

const call = async (method, p, body, auth, extraHeaders) => {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: auth } : {}),
      ...(extraHeaders || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
const postSnap = (snap) => call('POST', '/api/scraped-rates', snap, null, { 'X-Scraper-Key': KEY });
const postFlags = (flags, key = KEY) => call('POST', '/api/scraped-flags', flags, null,
  key ? { 'X-Scraper-Key': key } : {});
const events = async () => (await call('GET', '/sports/events')).data;
const eventFor = (list, home, away) => list.find((e) => e.home === home && e.away === away);

const snap = (overrides = {}) => ({
  source: 'wbhbhks5x3.xyz',
  matchKey: 'seq-team-a-vs-seq-team-b',
  home: 'Seq Team A',
  away: 'Seq Team B',
  matchOdds: {
    matched: null, matchedValue: null,
    selections: [
      { team: 'Seq Team A', back: { price: 2.0, amount: '100' }, lay: { price: 2.1, amount: '100' }, suspended: false },
      { team: 'Seq Team B', back: { price: 1.8, amount: '100' }, lay: { price: 1.9, amount: '100' }, suspended: false },
    ],
  },
  fancy: [],
  ...overrides,
});

before(async () => {
  await seedBase();
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const adminLogin = await call('POST', '/auth/login', { email: 'admin@sahara.local', password: 'admin1234' });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.data.accessToken;
  // Mirror events (live, so the /sports/events listing gate keeps them
  // regardless of start date). Flags join to these by team names.
  for (const [id, home, away] of [
    ['cbz-990201', 'Abu Dhabi Knight Riders', 'MI Emirates'],
    ['cbz-990202', 'India', 'New Zealand'],
    ['cbz-990203', 'Prune Home', 'Prune Away'],
  ]) {
    liveStore.upsertEvent({
      id, home, away, status: 'live', live: true,
      startTime: new Date().toISOString(),
      markets: [{ name: 'Match Winner', status: 'open' }],
    });
  }
});
after(() => server.close());

// --- seq: accept + exposure ---------------------------------------------
test('Slice 2 seq: first sequenced push accepted, exposed on GET one/list + ingest response', async () => {
  const flags = { fancy: true, bookmaker: true, premium: false, observed: true };
  const r = await postSnap(snap({
    seq: 1, instanceId: INST_A, version: '1.2.9', marketFlags: flags,
  }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ok, true);
  assert.equal(r.data.seq, 1);
  assert.equal(r.data.instanceId, INST_A);
  assert.equal(r.data.version, '1.2.9');
  assert.deepEqual(r.data.marketFlags, flags);

  const one = await call('GET', '/api/scraped-rates/seq-team-a-vs-seq-team-b');
  assert.equal(one.status, 200);
  assert.equal(one.data.seq, 1);
  assert.equal(one.data.instanceId, INST_A);
  assert.equal(one.data.version, '1.2.9');
  assert.deepEqual(one.data.marketFlags, flags);

  const list = await call('GET', '/api/scraped-rates');
  const mine = list.data.find((s) => s.matchKey === 'seq-team-a-vs-seq-team-b');
  assert.ok(mine);
  assert.equal(mine.seq, 1);
  assert.equal(mine.instanceId, INST_A);
  assert.equal(mine.version, '1.2.9');
  assert.deepEqual(mine.marketFlags, flags);
});

// --- seq: stale same-instance -> 409, snapshot unchanged -----------------
test('Slice 2 seq: stale/duplicate push from the same instance -> 409 STALE_SEQ, snapshot unchanged', async () => {
  const stale = snap({
    seq: 1, instanceId: INST_A, version: '1.2.9',
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Seq Team A', back: { price: 9.99, amount: '100' }, lay: { price: 9.99, amount: '100' }, suspended: false },
        { team: 'Seq Team B', back: { price: 9.99, amount: '100' }, lay: { price: 9.99, amount: '100' }, suspended: false },
      ],
    },
  });
  const r = await postSnap(stale);
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.ok, false);
  assert.equal(r.data.reason, 'STALE_SEQ');
  assert.equal(r.data.lastSeq, 1);
  // The newer snapshot was NOT overwritten by the stale push.
  const one = await call('GET', '/api/scraped-rates/seq-team-a-vs-seq-team-b');
  assert.equal(one.data.data.matchOdds.selections[0].back.price, 2.0);
  assert.equal(one.data.seq, 1);
});

// --- seq: seq 0 is valid; a repeat of 0 is stale --------------------------
test('Slice 2 seq: seq 0 accepted once, then stale', async () => {
  const key = 'seq-zero-vs-team';
  const first = await postSnap(snap({ matchKey: key, home: 'Seq Zero', away: 'Team', seq: 0, instanceId: INST_A }));
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const again = await postSnap(snap({ matchKey: key, home: 'Seq Zero', away: 'Team', seq: 0, instanceId: INST_A }));
  assert.equal(again.status, 409);
  assert.equal(again.data.reason, 'STALE_SEQ');
  assert.equal(again.data.lastSeq, 0);
});

// --- seq: new instance resets the baseline --------------------------------
test('Slice 2 seq: a different instanceId resets the baseline', async () => {
  const r = await postSnap(snap({ seq: 1, instanceId: INST_B, version: '1.2.9' }));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const next = await postSnap(snap({ seq: 2, instanceId: INST_B }));
  assert.equal(next.status, 200, JSON.stringify(next.data));
  const stale = await postSnap(snap({ seq: 2, instanceId: INST_B }));
  assert.equal(stale.status, 409);
  assert.equal(stale.data.reason, 'STALE_SEQ');
  assert.equal(stale.data.lastSeq, 2);
});

// --- seq: missing seq (old scraper) still accepted -------------------------
test('Slice 2 seq: pushes without seq keep working (no ordering check)', async () => {
  const key = 'unsequenced-vs-team';
  const first = await postSnap(snap({ matchKey: key, home: 'Unsequenced', away: 'Team' }));
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.seq, undefined);
  const second = await postSnap(snap({
    matchKey: key, home: 'Unsequenced', away: 'Team',
    matchOdds: {
      matched: null, matchedValue: null,
      selections: [
        { team: 'Unsequenced', back: { price: 5.5, amount: '100' }, lay: { price: 5.6, amount: '100' }, suspended: false },
        { team: 'Team', back: { price: 1.2, amount: '100' }, lay: { price: 1.3, amount: '100' }, suspended: false },
      ],
    },
  }));
  assert.equal(second.status, 200, JSON.stringify(second.data));
  const one = await call('GET', `/api/scraped-rates/${key}`);
  assert.equal(one.data.data.matchOdds.selections[0].back.price, 5.5);
  assert.equal(one.data.seq, null);
});

// --- validation: 400s, and 400-before-409 ----------------------------------
test('Slice 2 validation: bad seq/instanceId/version/marketFlags -> 400; 400-before-409', async () => {
  const key = 'seq-team-a-vs-seq-team-b'; // lastSeq 2, instance B
  for (const [label, bad] of [
    ['negative seq', { seq: -1 }],
    ['fractional seq', { seq: 1.5 }],
    ['string seq', { seq: '3' }],
    ['numeric instanceId', { seq: 3, instanceId: 123 }],
    ['numeric version', { seq: 3, version: 129 }],
    ['string marketFlags', { seq: 3, marketFlags: 'yes' }],
    ['non-boolean flag', { seq: 3, marketFlags: { fancy: 'yes' } }],
  ]) {
    const r = await postSnap(snap({ ...bad, instanceId: bad.instanceId ?? INST_B }));
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.data)}`);
  }
  // Stale seq AND bad flags: the 400 wins (400-before-409 ordering).
  const both = await postSnap(snap({
    seq: 1, instanceId: INST_B, marketFlags: { fancy: 'yes' },
  }));
  assert.equal(both.status, 400, JSON.stringify(both.data));
});

// --- flags heartbeat: auth ---------------------------------------------------
test('Slice 2 flags heartbeat: wrong/missing key -> 401; real mode + configured key still works', async () => {
  const body = {
    matchKey: 'abu-dhabi-knight-riders-vs-mi-emirates',
    home: 'Abu Dhabi Knight Riders', away: 'MI Emirates',
    marketFlags: { fancy: true, bookmaker: true, premium: false, observed: true },
  };
  const noKey = await postFlags(body, null);
  assert.equal(noKey.status, 401);
  const wrong = await postFlags(body, 'not-the-key');
  assert.equal(wrong.status, 401);
  // Real mode refuses only the DEFAULT key; a configured key keeps working.
  process.env.SAHARA_REAL = '1';
  try {
    const ok = await postFlags(body);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.ok, true);
    assert.equal(ok.data.matchKey, body.matchKey);
    assert.ok(ok.data.receivedAt);
  } finally {
    delete process.env.SAHARA_REAL;
  }
});

// --- flags heartbeat: default key refused in real mode (child process) ------
// The server under test boots with the configured test key, so the
// default-key refusal cannot be exercised in-process. Boot a second
// server with NO SCRAPER_KEY set and SAHARA_REAL=1 and check the same
// guard there. The default key value is read out of the server source
// at runtime — it is never written into this file.
test('Slice 2 flags heartbeat: default key -> 403 in real mode (separate server, no key configured)', async () => {
  const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const m = indexSrc.match(/SCRAPER_KEY\s*=\s*process\.env\.SCRAPER_KEY\s*\|\|\s*'([^']+)'/);
  assert.ok(m, 'default SCRAPER_KEY fallback found in server source');
  const defaultKey = m[1];
  // The child shares the parent's environment (incl. the Firestore
  // service-account key) — it just boots a second server with NO
  // SCRAPER_KEY set and SAHARA_REAL=1. Its live store is in-memory, so
  // it never touches the shared Firestore data.
  const env = { ...process.env, SAHARA_REAL: '1' };
  delete env.SCRAPER_KEY;
  const child = spawn(process.execPath, ['-e',
    "const {server}=require('./server/index');"
    + "server.listen(0,()=>console.log('PORT:'+server.address().port));",
  ], { cwd: path.join(__dirname, '..'), env });
  let port = null;
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  const portPromise = new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`child server did not print a port in time; stderr: ${stderr}`)), 20000);
    child.stdout.on('data', (d) => {
      out += String(d);
      const pm = out.match(/PORT:(\d+)/);
      if (pm) { clearTimeout(timer); resolve(Number(pm[1])); }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  try {
    port = await portPromise;
    const childBase = `http://127.0.0.1:${port}`;
    const body = {
      matchKey: 'abu-dhabi-knight-riders-vs-mi-emirates',
      home: 'Abu Dhabi Knight Riders', away: 'MI Emirates',
      marketFlags: { fancy: true, bookmaker: true, premium: false, observed: true },
    };
    const wrong = await fetch(`${childBase}/api/scraped-flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scraper-Key': 'not-the-key' },
      body: JSON.stringify(body),
    });
    assert.equal(wrong.status, 401, 'wrong key is still 401 before the real-mode check');
    const refused = await fetch(`${childBase}/api/scraped-flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scraper-Key': defaultKey },
      body: JSON.stringify(body),
    });
    assert.equal(refused.status, 403, 'default key is refused in real mode');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 5000); });
  }
});

// --- flags heartbeat: validation ---------------------------------------------
test('Slice 2 flags heartbeat: bad matchKey / missing teams / bad flags -> 400', async () => {
  const good = {
    matchKey: 'abu-dhabi-knight-riders-vs-mi-emirates',
    home: 'Abu Dhabi Knight Riders', away: 'MI Emirates',
    marketFlags: { fancy: true, bookmaker: true, premium: false, observed: true },
  };
  assert.equal((await postFlags({ ...good, matchKey: 'not a slug!!' })).status, 400);
  assert.equal((await postFlags({ ...good, home: '' })).status, 400);
  assert.equal((await postFlags({ ...good, marketFlags: undefined })).status, 400);
  assert.equal((await postFlags({ ...good, marketFlags: { fancy: 'yes' } })).status, 400);
  assert.equal((await postFlags({ ...good, startMs: 'soon' })).status, 400);
  const ok = await postFlags({ ...good, startMs: Date.now(), version: '1.2.9' });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
});

// --- flags exposure + fbpQualified matrix --------------------------------------
test('Slice 2 flags: heartbeat stored + exposed on /sports/events; fbpQualified true only for F+B / F+B+P', async () => {
  const key = 'abu-dhabi-knight-riders-vs-mi-emirates';
  const home = 'Abu Dhabi Knight Riders';
  const away = 'MI Emirates';
  const cases = [
    [{ fancy: true, bookmaker: true, premium: false, observed: true }, true, 'F+B'],
    [{ fancy: true, bookmaker: true, premium: true, observed: true }, true, 'F+B+P'],
    [{ fancy: true, bookmaker: false, premium: false, observed: true }, false, 'F-only'],
    [{ fancy: false, bookmaker: true, premium: false, observed: true }, false, 'B-only'],
    [{ fancy: false, bookmaker: false, premium: true, observed: true }, false, 'P-only'],
    [{ fancy: true, bookmaker: false, premium: true, observed: true }, false, 'F+P'],
    [{ fancy: true, bookmaker: true, premium: true, observed: false }, false, 'F+B+P but unobserved'],
  ];
  for (const [flags, qualified, label] of cases) {
    const posted = await postFlags({ matchKey: key, home, away, marketFlags: flags });
    assert.equal(posted.status, 200, `${label}: ${JSON.stringify(posted.data)}`);
    const list = await events();
    const row = eventFor(list, home, away);
    assert.ok(row, `${label}: event listed`);
    assert.deepEqual(row.marketFlags, flags, `${label}: marketFlags exposed`);
    assert.equal(row.fbpQualified, qualified, `${label}: fbpQualified`);
  }
  // Unobserved: a match with no flags record at all.
  const list = await events();
  const nz = eventFor(list, 'India', 'New Zealand');
  assert.ok(nz, 'India vs New Zealand listed');
  assert.equal(nz.marketFlags, null, 'no flags record -> marketFlags null');
  assert.equal(nz.fbpQualified, false, 'no flags record -> fbpQualified false');
});

// --- snapshot-carried marketFlags ----------------------------------------------
test('Slice 2 flags: snapshot push carrying marketFlags is exposed the same way', async () => {
  const flags = { fancy: true, bookmaker: true, premium: true, observed: true };
  const r = await postSnap({
    matchKey: 'india-vs-new-zealand', home: 'India', away: 'New Zealand',
    seq: 7, instanceId: INST_A, version: '1.2.9', marketFlags: flags,
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const list = await events();
  const nz = eventFor(list, 'India', 'New Zealand');
  assert.ok(nz);
  assert.deepEqual(nz.marketFlags, flags);
  assert.equal(nz.fbpQualified, true);
});

// --- verify/scraper: version + lastSeq + gap note ------------------------------
test('Slice 2 verify/scraper: version + lastSeq + seq-gap note (master-only)', async () => {
  const key = 'gap-team-vs-team';
  const first = await postSnap(snap({
    matchKey: key, home: 'Gap Team', away: 'Team',
    seq: 1, instanceId: INST_A, version: '1.2.9',
  }));
  assert.equal(first.status, 200);
  const jumped = await postSnap(snap({
    matchKey: key, home: 'Gap Team', away: 'Team',
    seq: 4, instanceId: INST_A, version: '1.2.9',
  }));
  assert.equal(jumped.status, 200);
  const unauth = await call('GET', '/admin/verify/scraper');
  assert.equal(unauth.status, 401);
  const scraper = await call('GET', '/admin/verify/scraper', null, adminToken);
  assert.equal(scraper.status, 200, JSON.stringify(scraper.data));
  const mine = scraper.data.matches.find((mm) => mm.matchKey === key);
  assert.ok(mine, 'match present in scraper feed');
  assert.equal(mine.version, '1.2.9');
  assert.equal(mine.parserVersion, '1.2.9');
  assert.equal(mine.lastSeq, 4);
  assert.equal(mine.seq, 4);
  assert.equal(mine.prevSeq, 1);
  assert.equal(mine.seqGap, 2);
  assert.match(mine.seqGapNote, /jumped from 1 to 4 \(gap 2\)/);
  // A match with no sequenced push reports nulls, never invented seq.
  const unseq = scraper.data.matches.find((mm) => mm.matchKey === 'unsequenced-vs-team');
  assert.ok(unseq);
  assert.equal(unseq.lastSeq, null);
  assert.equal(unseq.seqGap, null);
  assert.equal(unseq.seqGapNote, null);
});

// --- prune ----------------------------------------------------------------------
test('Slice 2 prune: flags older than ~2h drop off; seq baseline resets with the pruned snapshot', async () => {
  const key = 'prune-home-vs-prune-away';
  const posted = await postFlags({
    matchKey: key, home: 'Prune Home', away: 'Prune Away',
    marketFlags: { fancy: true, bookmaker: true, premium: false, observed: true },
  });
  assert.equal(posted.status, 200);
  let list = await events();
  assert.equal(eventFor(list, 'Prune Home', 'Prune Away').fbpQualified, true);
  const old = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  assert.ok(liveStore._setFlagsReceivedAt(key, old));
  list = await events();
  const pruned = eventFor(list, 'Prune Home', 'Prune Away');
  assert.equal(pruned.marketFlags, null, 'stale flags pruned');
  assert.equal(pruned.fbpQualified, false);

  // Seq baseline: a pruned snapshot's ordering state is gone, so an
  // older seq from the same instance is accepted again (new baseline).
  const skey = 'prune-seq-vs-team';
  const first = await postSnap(snap({ matchKey: skey, home: 'Prune Seq', away: 'Team', seq: 5, instanceId: INST_A }));
  assert.equal(first.status, 200);
  assert.ok(liveStore._setReceivedAt(skey, old));
  const gone = await call('GET', `/api/scraped-rates/${skey}`);
  assert.equal(gone.status, 404, 'pruned snapshot is gone');
  const reset = await postSnap(snap({ matchKey: skey, home: 'Prune Seq', away: 'Team', seq: 3, instanceId: INST_A }));
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
});
