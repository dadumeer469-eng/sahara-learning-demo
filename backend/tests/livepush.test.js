'use strict';
// Tests for the WebSocket live push (server/livePush.js):
//  - a new client gets the latest snapshots on connect ({type:'rates'})
//  - the moment POST /api/scraped-rates stores a snapshot, every
//    connected client receives it ({type:'rate'})
//  - REST endpoints keep working exactly as before.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

process.env.SAHARA_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sahara-livepush-test-')), 'test.db');
process.env.SCRAPER_KEY = 'test-scraper-key';
const { server, livePush } = require('../server/index');

let base;
let wsBase;
before(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}`;
});
after(() => {
  livePush.close();
  server.close();
});

const postSnapshot = async (runs) => {
  const body = {
    source: 'wbhbhks5x3.xyz',
    matchKey: 'abu-dhabi-knight-riders-vs-mi-emirates',
    home: 'Abu Dhabi Knight Riders',
    away: 'MI Emirates',
    title: 'Abu Dhabi Knight Riders vs MI Emirates',
    league: 'International League T20 2026',
    score: {
      home: { team: 'Abu Dhabi Knight Riders', short: 'ADKR', runs, wickets: 5, overs: '16.0', oversTotal: 20 },
      away: { team: 'MI Emirates', short: 'MIE', runs: 0, wickets: 0, overs: '0.0', oversTotal: 20 },
    },
    matchOdds: {
      matched: 'PTE45,454,309.56',
      selections: [
        { team: 'Abu Dhabi Knight Riders', back: { price: 3.75, amount: '18,633' }, lay: { price: 3.85, amount: '650' }, suspended: false },
        { team: 'MI Emirates', back: { price: 1.35, amount: '3.15M' }, lay: { price: 1.36, amount: '50,955' }, suspended: false },
      ],
    },
    fancy: [],
    sectionsFound: { score: true, matchOdds: true },
  };
  const res = await fetch(`${base}/api/scraped-rates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Scraper-Key': 'test-scraper-key' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
};

// Wait until `messages` contains one matching `pred`, or fail after 5s.
const waitFor = (messages, pred, label) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 5000;
  const check = () => {
    const found = messages.find(pred);
    if (found) return resolve(found);
    if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${label}`));
    setTimeout(check, 25);
  };
  check();
});

const connectClient = () => new Promise((resolve, reject) => {
  const ws = new WebSocket(wsBase);
  const messages = [];
  ws.on('message', (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore non-JSON */ }
  });
  ws.on('open', () => resolve({ ws, messages }));
  ws.on('error', reject);
});

test('new client gets the latest snapshots on connect, then live pushes on POST', async () => {
  const { ws, messages } = await connectClient();
  try {
    // Empty DB at first: the welcome message carries an empty list.
    const welcome = await waitFor(messages, (m) => m.type === 'rates', 'welcome rates');
    assert.deepEqual(welcome.rates, []);

    // POST a snapshot — the connected client must receive it as a push.
    await postSnapshot(112);
    const push = await waitFor(messages, (m) => m.type === 'rate', 'rate push');
    assert.equal(push.matchKey, 'abu-dhabi-knight-riders-vs-mi-emirates');
    assert.equal(push.data.score.home.runs, 112);
    assert.equal(push.data.matchOdds.selections[0].back.price, 3.75);
    assert.equal(typeof push.ageSec, 'number');
    assert.ok(push.ageSec >= 0 && push.ageSec < 60);

    // A second client connecting now gets the stored snapshot at once.
    const second = await connectClient();
    try {
      const welcome2 = await waitFor(second.messages, (m) => m.type === 'rates', 'second welcome');
      assert.equal(welcome2.rates.length, 1);
      assert.equal(welcome2.rates[0].matchKey, 'abu-dhabi-knight-riders-vs-mi-emirates');
      // Both clients are connected at this point.
      assert.equal(livePush.clients(), 2);
    } finally {
      second.ws.close();
    }

    // A newer POST replaces the snapshot and pushes the new values.
    await postSnapshot(118);
    const push2 = await waitFor(
      messages,
      (m) => m.type === 'rate' && m.data.score.home.runs === 118,
      'updated rate push',
    );
    assert.equal(push2.data.score.home.runs, 118);

    // REST is untouched: GET still returns the latest snapshot.
    const list = await (await fetch(`${base}/api/scraped-rates`)).json();
    assert.equal(list.length, 1);
    assert.equal(list[0].data.score.home.runs, 118);
  } finally {
    ws.close();
  }
});

test('a POST without the scraper key sends no push', async () => {
  const { ws, messages } = await connectClient();
  try {
    const before = messages.length;
    const res = await fetch(`${base}/api/scraped-rates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ matchKey: 'x-vs-y', home: 'X', away: 'Y' }),
    });
    assert.equal(res.status, 401);
    // Give the server a moment — nothing should arrive.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(messages.length, before);
  } finally {
    ws.close();
  }
});
