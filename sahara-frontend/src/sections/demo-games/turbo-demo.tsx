// Turbo demo — fast crash game (client-side, session demo credits only).
// Same crash engine as Aviator but faster ticks and earlier crashes.
import CrashGame from './crash-game';

// ----------------------------------------------------------------------

export default function TurboDemo() {
    return (
        <CrashGame
            title="Turbo Crash — Demo"
            subtitle="A fast version of the crash game: the multiplier climbs quickly and the crash comes sooner. Cash out fast!"
            tickMs={50}
            growth={1.035}
            crashScale={0.8}
            maxMult={10}
        />
    );
}
