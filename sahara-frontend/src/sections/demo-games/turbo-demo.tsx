// Turbo demo — fast crash game (client-side, session demo credits only).
// Same crash engine as Aviator but faster ticks and earlier crashes.
import CrashGame from './crash-game';

// ----------------------------------------------------------------------

export default function TurboDemo() {
    return (
        <CrashGame
            title="Turbo Crash — Démo"
            subtitle="Version rapide du jeu crash : le multiplicateur grimpe vite et le crash arrive plus tôt. Encaissez vite !"
            tickMs={50}
            growth={1.035}
            crashScale={0.8}
            maxMult={10}
        />
    );
}
