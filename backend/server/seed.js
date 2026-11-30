'use strict';
// ---------------------------------------------------------------------------
// SEED DATA — everything here is FAKE / MOCK data for a learning demo.
// No real matches, no real odds feed, no real casino games.
// ---------------------------------------------------------------------------

const now = Date.now();
const hours = (h) => new Date(now + h * 3600 * 1000).toISOString();

// Sports events with simple 1X2 / match-winner markets and plausible demo odds.
const EVENTS = [
  {
    id: 'evt-001', sport: 'football', league: 'Demo Premier League',
    home: 'Karachi Kings FC', away: 'Lahore United', startTime: hours(5), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Karachi Kings FC', odds: 2.10 }, { name: 'Draw', odds: 3.30 }, { name: 'Lahore United', odds: 3.10 },
    ] }],
  },
  {
    id: 'evt-002', sport: 'football', league: 'Demo Premier League',
    home: 'Islamabad City', away: 'Faisalabad Rovers', startTime: hours(9), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Islamabad City', odds: 1.75 }, { name: 'Draw', odds: 3.50 }, { name: 'Faisalabad Rovers', odds: 4.20 },
    ] }],
  },
  {
    id: 'evt-003', sport: 'football', league: 'Demo Champions Cup',
    home: 'Demo Real FC', away: 'Demo Athletic', startTime: hours(26), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Demo Real FC', odds: 2.45 }, { name: 'Draw', odds: 3.15 }, { name: 'Demo Athletic', odds: 2.80 },
    ] }],
  },
  {
    id: 'evt-004', sport: 'football', league: 'Demo Champions Cup',
    home: 'Harbor Town', away: 'Mountain FC', startTime: hours(30), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Harbor Town', odds: 3.60 }, { name: 'Draw', odds: 3.25 }, { name: 'Mountain FC', odds: 1.95 },
    ] }],
  },
  {
    id: 'evt-005', sport: 'cricket', league: 'Demo T20 League',
    home: 'Sindh Strikers', away: 'Punjab Panthers', startTime: hours(7), status: 'upcoming',
    markets: [{ name: 'Match Winner', selections: [
      { name: 'Sindh Strikers', odds: 1.85 }, { name: 'Punjab Panthers', odds: 1.95 },
    ] }],
  },
  {
    id: 'evt-006', sport: 'cricket', league: 'Demo T20 League',
    home: 'KPK Warriors', away: 'Balochistan Bears', startTime: hours(14), status: 'upcoming',
    markets: [{ name: 'Match Winner', selections: [
      { name: 'KPK Warriors', odds: 2.05 }, { name: 'Balochistan Bears', odds: 1.72 },
    ] }],
  },
  {
    id: 'evt-007', sport: 'cricket', league: 'Demo ODI Series',
    home: 'Demo Greens', away: 'Demo Blues', startTime: hours(50), status: 'upcoming',
    markets: [{ name: 'Match Winner', selections: [
      { name: 'Demo Greens', odds: 1.65 }, { name: 'Demo Blues', odds: 2.20 },
    ] }],
  },
];

// Casino catalog — static mock entries only. There are NO game engines here;
// "open game" endpoints return a demo notice instead of launching anything.
const CASINO_GAMES = [
  { gameid: 'g-1001', name: 'Demo Roulette', provider: { name: 'demolive' }, sevice: 'demo', category: 'live', live: true, virtual: false },
  { gameid: 'g-1002', name: 'Demo Blackjack', provider: { name: 'demolive' }, sevice: 'demo', category: 'live', live: true, virtual: false },
  { gameid: 'g-1003', name: 'Demo Baccarat', provider: { name: 'demolive' }, sevice: 'demo', category: 'live', live: true, virtual: false },
  { gameid: 'g-2001', name: 'Fruit Demo Slots', provider: { name: 'demospin' }, sevice: 'demo', category: 'casino', live: false, virtual: false },
  { gameid: 'g-2002', name: 'Gold Rush Demo', provider: { name: 'demospin' }, sevice: 'demo', category: 'casino', live: false, virtual: false },
  { gameid: 'g-2003', name: 'Lucky Sevens Demo', provider: { name: 'demowin' }, sevice: 'demo', category: 'casino', live: false, virtual: false },
  { gameid: 'g-2004', name: 'Aviator Demo', provider: { name: 'demowin' }, sevice: 'demo', category: 'aviator', live: false, virtual: false },
  { gameid: 'g-3001', name: 'Virtual Football Demo', provider: { name: 'demospin' }, sevice: 'demo', category: 'virtual', live: false, virtual: true },
  { gameid: 'g-3002', name: 'Virtual Racing Demo', provider: { name: 'demowin' }, sevice: 'demo', category: 'virtual', live: false, virtual: true },
];

const PROMOTIONS = [
  { id: 'promo-1', title: 'Welcome Play Credits', description: 'Demo only: new accounts start with 5,000 virtual play credits. Not real money, cannot be withdrawn.', active: true },
  { id: 'promo-2', title: 'Demo Free Bonus', description: 'Demo only: set a free-bonus value from the dashboard to see how the frontend flow works.', active: true },
  { id: 'promo-3', title: 'Weekend Demo Tournament', description: 'Fake promotion entry used to demonstrate a promotions list endpoint.', active: false },
];

// Nav categories the frontend asks for via POST /users/categories (mock-real).
const CATEGORIES = [
  { id: 'sports', name: 'Sports', permission: true },
  { id: 'casino', name: 'Casino', permission: true },
  { id: 'live-casino', name: 'Live Casino', permission: true },
  { id: 'virtual', name: 'Virtual Games', permission: true },
  { id: 'promotions', name: 'Promotions', permission: true },
];

// Fake leaderboard rows for the ranking endpoints (mock).
const RANKING = [
  { rank: 1, username: 'demo_player_1', points: 15200 },
  { rank: 2, username: 'demo_player_2', points: 13150 },
  { rank: 3, username: 'demo_player_3', points: 11800 },
  { rank: 4, username: 'demo_player_4', points: 9400 },
  { rank: 5, username: 'demo_player_5', points: 8025 },
];

module.exports = { EVENTS, CASINO_GAMES, PROMOTIONS, CATEGORIES, RANKING };
