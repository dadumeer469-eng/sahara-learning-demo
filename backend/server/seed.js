'use strict';
// ---------------------------------------------------------------------------
// SEED DATA — static promotions, categories and ranking.
// No real matches, no real odds feed, no real casino games.
// ---------------------------------------------------------------------------

const now = Date.now();
const hours = (h) => new Date(now + h * 3600 * 1000).toISOString();

// Sports events with simple 1X2 / match-winner markets and plausible odds.
const EVENTS = [
  {
    id: 'evt-001', sport: 'football', league: 'Premier League',
    home: 'Karachi Kings FC', away: 'Lahore United', startTime: hours(5), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Karachi Kings FC', odds: 2.10 }, { name: 'Draw', odds: 3.30 }, { name: 'Lahore United', odds: 3.10 },
    ] }],
  },
  {
    id: 'evt-002', sport: 'football', league: 'Premier League',
    home: 'Islamabad City', away: 'Faisalabad Rovers', startTime: hours(9), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Islamabad City', odds: 1.75 }, { name: 'Draw', odds: 3.50 }, { name: 'Faisalabad Rovers', odds: 4.20 },
    ] }],
  },
  {
    id: 'evt-003', sport: 'football', league: 'Champions Cup',
    home: 'Real FC', away: 'Athletic', startTime: hours(26), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Real FC', odds: 2.45 }, { name: 'Draw', odds: 3.15 }, { name: 'Athletic', odds: 2.80 },
    ] }],
  },
  {
    id: 'evt-004', sport: 'football', league: 'Champions Cup',
    home: 'Harbor Town', away: 'Mountain FC', startTime: hours(30), status: 'upcoming',
    markets: [{ name: '1X2', selections: [
      { name: 'Harbor Town', odds: 3.60 }, { name: 'Draw', odds: 3.25 }, { name: 'Mountain FC', odds: 1.95 },
    ] }],
  },
  {
    id: 'evt-005', sport: 'cricket', league: 'T20 League',
    home: 'Sindh Strikers', away: 'Punjab Panthers', startTime: hours(7), status: 'upcoming',
    markets: [{ name: 'Match Winner', selections: [
      { name: 'Sindh Strikers', odds: 1.85 }, { name: 'Punjab Panthers', odds: 1.95 },
    ] }],
  },
  {
    id: 'evt-006', sport: 'cricket', league: 'T20 League',
    home: 'KPK Warriors', away: 'Balochistan Bears', startTime: hours(14), status: 'upcoming',
    markets: [{ name: 'Match Winner', selections: [
      { name: 'KPK Warriors', odds: 2.05 }, { name: 'Balochistan Bears', odds: 1.72 },
    ] }],
  },
  {
    id: 'evt-007', sport: 'cricket', league: 'ODI Series',
    home: 'Greens', away: 'Blues', startTime: hours(50), status: 'upcoming',
    markets: [{ name: 'Match Winner', selections: [
      { name: 'Greens', odds: 1.65 }, { name: 'Blues', odds: 2.20 },
    ] }],
  },
];

// Casino catalog REMOVED (rebuild B-10, 2026-12-01): cricket only.
// The /casino/* mock routes and the CASINO_GAMES seed were deleted.

const PROMOTIONS = [
  { id: 'promo-1', title: 'Welcome Play Credits', description: 'New accounts start with 5,000 play credits. Not real money, cannot be withdrawn.', active: true },
  { id: 'promo-2', title: 'Free Bonus', description: 'Set a free-bonus value from the dashboard.', active: true },
  { id: 'promo-3', title: 'Weekend Tournament', description: 'Sample promotion entry for the promotions list.', active: false },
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
  { rank: 1, username: 'player_1', points: 15200 },
  { rank: 2, username: 'player_2', points: 13150 },
  { rank: 3, username: 'player_3', points: 11800 },
  { rank: 4, username: 'player_4', points: 9400 },
  { rank: 5, username: 'player_5', points: 8025 },
];

module.exports = { EVENTS, PROMOTIONS, CATEGORIES, RANKING };
