// Aviator demo — crash game (client-side, session demo credits only).
// Wraps the shared crash engine with Aviator pacing: slower climb, higher
// average multipliers.
import CrashGame from './crash-game';

// ----------------------------------------------------------------------

export default function AviatorDemo() {
    return (
        <CrashGame
            title="Aviator — Demo"
            subtitle="The plane takes off and the multiplier climbs. Cash out before the crash to win stake × multiplier."
            tickMs={100}
            growth={1.015}
            crashScale={1.2}
            maxMult={10}
        />
    );
}
