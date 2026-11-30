// The old Sports component rendered a third-party sportsbook iframe
// (turbostars.gg / stage.sportbook.work) that never showed this demo
// backend's real matches. The Sports and Live Sports pages now render the
// LiveMatches view instead, and the e-sports page is an honest demo notice,
// so this wrapper renders nothing. The old
// src/sections/sports/view/{sports,sports-live,esports}.tsx files are left
// in place but unused and unreachable.
export default function SportsBook() {
    return null;
}
