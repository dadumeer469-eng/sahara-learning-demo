// Targeted test for scraper v1.2.6:
//  (a) LADDER CENTRE-PAIR RULE (owner): the Match Odds table is a
//      6-level ladder; only the bright centre Back/Lay pair is the
//      live rate — the faded side levels (140/150/280/380...) are
//      fake and must never be read. The old code took the FIRST 4
//      tokens (the fake side values).
//  (b) BLANK-NAME PAGES: positional odds rows (table order = home,
//      away, The Draw) + positional fancy rows ("Fancy 1..N"), with
//      teams assigned in buildSnapshot from the list title.
//  (c) RAIN / DIMMED = MARKET CLOSED: rain words in the header text,
//      or a dark translucent overlay on the market area, mark the
//      market closed — selections flagged suspended, fancy rows
//      ball-running, prices KEPT for display (owner 1 Dec 06:02:
//      show the number, block the bet).
//  (d) FAILURE DIAGNOSTICS: classifyFailPage kinds + makeFailDiag.
//  (e) FANCY VERBATIM (owner 1 Dec 06:04): real names, No/Yes prices
//      + amounts, Min/Max detail exactly as shown; unnamed rows are
//      dropped, never given placeholder names ("Fancy 1"...).
// Run: NODE_ENV=test node test-v126.cjs   (from this directory)
// Exit 0 = all pass, 1 = any failure. No browser needed: document is stubbed.
'use strict';

process.env.NODE_ENV = 'test';
const {
  extractFullMarket, buildSnapshot, TEAM_ALIASES,
  classifyFailPage, makeFailDiag,
} = require('./server.js');

let failures = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log(`PASS: ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`);
  }
}
function setDoc(innerText, title) {
  global.document = { title: title || 'New Zealand vs India', body: { innerText } };
}

// ---- (a) Ladder WITH names: centre pair only ------------------------------
setDoc([
  'New Zealand',
  '73%',
  'India',
  '27%',
  'Match Odds',
  'Matched',
  'PTE74,273,600.27',
  'New Zealand\t140\t82\t150\t12\t160\t6\t200\t5\t280\t26\t380\t2',
  'India\t70\t4\t130\t8\t160\t43\t190\t2\t200\t9\t280\t5',
  'The Draw\t1.01\t90,523\t1.02\t57,944\t1.03\t18,594\t1.04\t14,845',
].join('\n'));
const lad = extractFullMarket(TEAM_ALIASES);
check('ladder: 3 rows parsed', lad.matchOdds.selections.length === 3, lad.matchOdds.selections);
const ladNz = lad.matchOdds.selections.find((s) => s.team === 'New Zealand');
const ladInd = lad.matchOdds.selections.find((s) => s.team === 'India');
const ladDraw = lad.matchOdds.selections.find((s) => s.team === 'The Draw');
check('ladder NZ: back is centre 160 (not side 140/150)', ladNz && ladNz.back && ladNz.back.price === 160 && ladNz.back.amount === '6', ladNz);
check('ladder NZ: lay is centre 200 (not side 150/280/380)', ladNz && ladNz.lay && ladNz.lay.price === 200 && ladNz.lay.amount === '5', ladNz);
check('ladder IND: back centre 160, lay centre 190', ladInd && ladInd.back && ladInd.back.price === 160 && ladInd.lay && ladInd.lay.price === 190, ladInd);
check('ladder Draw: back centre 1.01, lay centre 1.02', ladDraw && ladDraw.back && ladDraw.back.price === 1.01 && ladDraw.lay && ladDraw.lay.price === 1.02, ladDraw);
check('ladder: no side value taken anywhere',
  lad.matchOdds.selections.every((s) => ![140, 150, 280, 380].includes(s.back && s.back.price)
    && ![150, 280, 380].includes(s.lay && s.lay.price)), lad.matchOdds.selections);

// ---- (b) Ladder with BLANK names: positional rows --------------------------
setDoc([
  'Match Odds',
  'Matched',
  'PTE74,273,600.27',
  '140\t82\t150\t12\t160\t6\t200\t5\t280\t26\t380\t2',
  '70\t4\t130\t8\t160\t43\t190\t2\t200\t9\t280\t5',
  '1.01\t90,523\t1.02\t57,944\t1.03\t18,594\t1.04\t14,845',
].join('\n'));
const blank = extractFullMarket(TEAM_ALIASES);
check('blank-name: 3 positional rows parsed', blank.matchOdds.selections.length === 3, blank.matchOdds.selections);
check('blank-name: no bogus "Match Odds" row',
  !blank.matchOdds.selections.some((s) => s.team === 'Match Odds'), blank.matchOdds.selections);
check('blank-name: rows carry team null + positional flag',
  blank.matchOdds.selections.every((s) => s.team === null && s.positional === true), blank.matchOdds.selections);
check('blank-name: row 1 centre pair 160/200',
  blank.matchOdds.selections[0].back.price === 160 && blank.matchOdds.selections[0].lay.price === 200, blank.matchOdds.selections[0]);
check('blank-name: row 3 centre pair 1.01/1.02',
  blank.matchOdds.selections[2].back.price === 1.01 && blank.matchOdds.selections[2].lay.price === 1.02, blank.matchOdds.selections[2]);
const snapBlank = buildSnapshot(blank, 'New Zealand vs India', 'cricket');
check('blank-name: home/away from list title', snapBlank.home === 'New Zealand' && snapBlank.away === 'India', snapBlank);
check('blank-name: matchKey new-zealand-vs-india', snapBlank.matchKey === 'new-zealand-vs-india', snapBlank.matchKey);
check('blank-name: positional teams assigned in table order',
  JSON.stringify(snapBlank.match.teams) === JSON.stringify(['New Zealand', 'India', 'The Draw']), snapBlank.match.teams);
check('blank-name: snapshot back prices are centre pairs',
  JSON.stringify(snapBlank.match.back) === JSON.stringify([160, 160, 1.01]), snapBlank.match.back);
check('no-leak: snapshot carries no textHead/textLen',
  !JSON.stringify(snapBlank).includes('textHead') && !JSON.stringify(snapBlank).includes('textLen'), Object.keys(snapBlank));

// ---- (c) Simple row regression: 4 tokens -> first pair ---------------------
setDoc([
  'New Zealand',
  '73%',
  'India',
  '27%',
  'Match Odds',
  'New Zealand',
  '50',
  '21',
  '55',
  '45',
  'India',
  '32',
  '26',
  '34',
  '51',
].join('\n'));
const simple = extractFullMarket(TEAM_ALIASES);
const sNz = simple.matchOdds.selections.find((s) => s.team === 'New Zealand');
const sInd = simple.matchOdds.selections.find((s) => s.team === 'India');
check('simple: NZ back 50/21 lay 55/45', sNz && sNz.back.price === 50 && sNz.back.amount === '21' && sNz.lay.price === 55 && sNz.lay.amount === '45', sNz);
check('simple: IND back 32/26 lay 34/51', sInd && sInd.back.price === 32 && sInd.back.amount === '26' && sInd.lay.price === 34 && sInd.lay.amount === '51', sInd);

// ---- (d) Rain text -> market closed ----------------------------------------
setDoc([
  'New Zealand vs India',
  'Rain stopped play',
  'Match Odds',
  'New Zealand',
  '50',
  '21',
  '55',
  '45',
  'India',
  '32',
  '26',
  '34',
  '51',
  'Fancy Bet',
  'All',
  'Fancy',
  '20 Over IND',
  '151',
  '100',
  '152',
  '100',
].join('\n'));
const rain = extractFullMarket(TEAM_ALIASES);
check('rain: marketClosed true', rain.marketClosed === true, rain.marketClosed);
check('rain: note records the cause', rain.notes.some((n) => /rain/i.test(n)), rain.notes);
const snapRain = buildSnapshot(rain, 'New Zealand vs India', 'cricket');
check('rain: snapshot flags marketClosed', snapRain.marketClosed === true, snapRain.marketClosed);
check('rain: selections suspended with prices KEPT for display (owner 1 Dec 06:02)',
  snapRain.matchOdds.selections.every((s) => s.suspended === true && s.back !== null && s.lay !== null)
  && snapRain.matchOdds.selections[0].back.price === 50
  && snapRain.matchOdds.selections[1].back.price === 32, snapRain.matchOdds.selections);
check('rain: fancy row ballRunning with prices KEPT for display',
  snapRain.fancy.length === 1 && snapRain.fancy[0].ballRunning === true && snapRain.fancy[0].no.price === 151 && snapRain.fancy[0].yes.price === 152, snapRain.fancy);

// ---- (e) Dim overlay (DOM) -> market closed -------------------------------
// Fake DOM: extractFullMarket's dim check needs querySelectorAll +
// window.getComputedStyle. Plain stubs (no querySelectorAll) yield false.
function fakeEl(o) {
  return {
    children: o.children || [],
    textContent: o.text || '',
    parentElement: o.parent || null,
    _style: o.style || { position: 'static', backgroundColor: 'rgba(0,0,0,0)', opacity: '1', filter: '' },
    _rect: o.rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    getBoundingClientRect() { return this._rect; },
  };
}
const dimText = [
  'New Zealand', '73%', 'India', '27%', 'Match Odds',
  'New Zealand', '50', '21', '55', '45',
  'India', '32', '26', '34', '51',
].join('\n');
function setDimDoc(els) {
  global.document = {
    title: 'New Zealand vs India',
    body: { innerText: dimText },
    querySelectorAll: () => els,
  };
  global.window = {
    innerWidth: 1280,
    innerHeight: 900,
    getComputedStyle: (el) => el._style,
  };
}
const headingEl = fakeEl({
  text: 'Match Odds',
  rect: { left: 100, top: 200, right: 500, bottom: 240, width: 400, height: 40 },
});
const overlayEl = fakeEl({
  children: [fakeEl({})],
  rect: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
  style: { position: 'fixed', backgroundColor: 'rgba(0,0,0,0.5)', opacity: '1', filter: '' },
});
setDimDoc([headingEl, overlayEl, fakeEl({ text: 'Live', rect: { left: 0, top: 0, right: 800, bottom: 50, width: 800, height: 50 } })]);
const dim = extractFullMarket(TEAM_ALIASES);
check('dim: translucent overlay over market -> marketClosed true', dim.marketClosed === true, dim.marketClosed);
const snapDim = buildSnapshot(dim, 'New Zealand vs India', 'cricket');
check('dim: snapshot keeps prices when dimmed, selections suspended',
  snapDim.matchOdds.selections.every((s) => s.suspended === true && s.back !== null && s.lay !== null)
  && snapDim.matchOdds.selections[0].back.price === 50, snapDim.matchOdds.selections);

// No overlay: same page, overlay made transparent -> live again.
const clearOverlay = fakeEl({
  children: [fakeEl({})],
  rect: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
  style: { position: 'fixed', backgroundColor: 'rgba(0,0,0,0)', opacity: '1', filter: '' },
});
setDimDoc([headingEl, clearOverlay]);
const clear = extractFullMarket(TEAM_ALIASES);
check('dim: transparent overlay -> marketClosed false', clear.marketClosed === false, clear.marketClosed);
check('dim: prices served when not dimmed',
  clear.matchOdds.selections.length === 2 && clear.matchOdds.selections[0].back.price === 50, clear.matchOdds.selections);

// Ancestor brightness filter dims the market even with no overlay.
const dimParent = fakeEl({
  children: [headingEl],
  rect: { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 },
  style: { position: 'static', backgroundColor: 'rgba(0,0,0,0)', opacity: '1', filter: 'brightness(0.5)' },
});
headingEl.parentElement = dimParent;
setDimDoc([headingEl, dimParent]);
const dimF = extractFullMarket(TEAM_ALIASES);
check('dim: brightness(0.5) on market ancestor -> marketClosed true', dimF.marketClosed === true, dimF.marketClosed);
delete global.window;

// ---- (f) codeScores team fallback ------------------------------------------
const rawCodes = {
  pageTitle: 'Live Cricket',
  statusText: null,
  battingTeam: null,
  codeScores: {
    NZ: { runs: 356, wickets: 10, overs: '116.3', oversTotal: null },
    IND: { runs: 150, wickets: 1, overs: '65.4', oversTotal: null },
  },
  league: null,
  venue: null,
  winProbability: [],
  ballByBall: [],
  matchOdds: {
    matched: null, matchedValue: null,
    selections: [
      { team: 'Over', back: { price: 3.5, amount: '100' }, lay: { price: 3.6, amount: '200' }, suspended: false, ballRunning: false },
      { team: 'Under', back: { price: 1.2, amount: '500' }, lay: { price: 1.25, amount: '300' }, suspended: false, ballRunning: false },
    ],
  },
  bookmaker: { title: null, selections: [] },
  fancy: [],
  sectionsFound: { score: true, winProbability: false, ballByBall: false, matchOdds: true, bookmaker: false, fancy: false },
  notes: [],
  marketClosed: false,
};
const snapCodes = buildSnapshot(rawCodes, null, 'cricket');
check('codes: home New Zealand from NZ code', snapCodes.home === 'New Zealand', snapCodes.home);
check('codes: away India from IND code', snapCodes.away === 'India', snapCodes.away);
check('codes: matchKey new-zealand-vs-india', snapCodes.matchKey === 'new-zealand-vs-india', snapCodes.matchKey);
check('codes: scores mapped to teams', snapCodes.score.home && snapCodes.score.home.runs === 356 && snapCodes.score.away && snapCodes.score.away.runs === 150, snapCodes.score);

// ---- (g) Fancy VERBATIM: real names + Min/Max, no placeholders ---------
// (owner 1 Dec 06:04): fancy detail exactly as shown — names, prices,
// amounts, Min/Max. A row whose name cannot be read is dropped, never
// given a placeholder name.
setDoc([
  'Match Odds', 'New Zealand', '50', '21', '55', '45', 'India', '32', '26', '34', '51',
  'Fancy Bet', 'All', 'Fancy',
  '20 Over IND', '151', '100', '152', '100', 'Min/Max', '1.00 / 1563.00',
  '17 Over IND', '118', '100', '119', '100', 'Min/Max', '1.00 / 391.00', 'Ball Running',
  '6th Wkt IND Run Bhav', 'Ball Running', '88', '110', '88', '90',
].join('\n'));
const fverb = extractFullMarket(TEAM_ALIASES);
check('fancy verbatim: 3 rows parsed', fverb.fancy.length === 3, fverb.fancy);
check('fancy verbatim: names exact as shown',
  fverb.fancy[0].name === '20 Over IND' && fverb.fancy[1].name === '17 Over IND' && fverb.fancy[2].name === '6th Wkt IND Run Bhav', fverb.fancy.map((r) => r.name));
check('fancy verbatim: row 1 prices + amounts + minMax',
  fverb.fancy[0].no.price === 151 && fverb.fancy[0].no.amount === '100' && fverb.fancy[0].yes.price === 152 && fverb.fancy[0].minMax === 'Min/Max 1.00 / 1563.00' && fverb.fancy[0].ballRunning === false, fverb.fancy[0]);
check('fancy verbatim: row 2 minMax + trailing Ball Running, prices kept',
  fverb.fancy[1].minMax === 'Min/Max 1.00 / 391.00' && fverb.fancy[1].ballRunning === true && fverb.fancy[1].no.price === 118 && fverb.fancy[1].yes.price === 119, fverb.fancy[1]);
check('fancy verbatim: leading Ball Running row keeps prices + flag',
  fverb.fancy[2].ballRunning === true && fverb.fancy[2].no.price === 88 && fverb.fancy[2].no.amount === '110' && fverb.fancy[2].yes.price === 88, fverb.fancy[2]);
check('fancy verbatim: no placeholder names',
  !fverb.fancy.some((r) => /^Fancy \d+$/.test(r.name)), fverb.fancy);

// Blank-name fancy rows are DROPPED, never guessed (verbatim rule).
setDoc([
  'Match Odds', 'New Zealand', '50', '21', '55', '45', 'India', '32', '26', '34', '51',
  'Fancy Bet', 'All', 'Fancy',
  '162', '110', '162', '90', 'Min/Max', '1.00 / 1563.00',
  '151', '100', '152', '100', 'Min/Max', '1.00 / 391.00',
].join('\n'));
const fblank = extractFullMarket(TEAM_ALIASES);
check('fancy verbatim: unnamed rows dropped, none emitted', fblank.fancy.length === 0, fblank.fancy);
check('fancy verbatim: note records the dropped unnamed rows',
  fblank.notes.some((n) => /no row names readable/.test(n)), fblank.notes);

// ---- (h) Failure diagnostics -----------------------------------------------
check('diag: empty page -> loading-or-empty', classifyFailPage({ textHead: '', textLen: 0 }) === 'loading-or-empty');
check('diag: loading text -> loading', classifyFailPage({ textHead: 'Loading please wait', textLen: 500 }) === 'loading');
check('diag: no markets -> no-markets', classifyFailPage({ textHead: 'No live markets available right now', textLen: 500 }) === 'no-markets');
check('diag: content without headings -> content-but-no-headings',
  classifyFailPage({ textHead: 'Some random page content with lots of words here', textLen: 500 }) === 'content-but-no-headings');
const diag = makeFailDiag(
  { eventId: '4-999', url: 'https://x/#/fullMarket/4-999', title: 'A vs B' },
  { pageTitle: 'A vs B', textLen: 1234, textHead: 'hello world', notes: ['Match Odds heading not found on page'], sectionsFound: { matchOdds: false }, marketClosed: true },
);
check('diag: carries url/title/textLen/textHead/notes/kind/marketClosed',
  diag.url === 'https://x/#/fullMarket/4-999' && diag.title === 'A vs B' && diag.textLen === 1234
  && diag.textHead === 'hello world' && diag.marketClosed === true && diag.kind === 'content-but-no-headings'
  && /Match Odds heading not found/.test(diag.notes), diag);

if (failures > 0) {
  console.log(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('\nAll v1.2.6 checks passed.');
