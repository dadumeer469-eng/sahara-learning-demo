// Aviator demo — crash game (client-side, session demo credits only).
// Wraps the shared crash engine with Aviator pacing: slower climb, higher
// average multipliers.
import CrashGame from './crash-game';

// ----------------------------------------------------------------------

export default function AviatorDemo() {
    return (
        <CrashGame
            title="Aviator — Démo"
            subtitle="L'avion décolle et le multiplicateur grimpe. Encaissez avant le crash pour gagner mise × multiplicateur."
            tickMs={100}
            growth={1.015}
            crashScale={1.2}
            maxMult={10}
        />
    );
}
