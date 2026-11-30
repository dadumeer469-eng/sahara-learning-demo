// Session demo credits for the built-in demo games (Aviator, Chicken,
// Racing, Turbo). These live ONLY in the browser's localStorage — they are
// NOT the account balance from the backend and never touch real money.
// Clearly labelled "crédits de session" in every game UI.
import { useCallback, useEffect, useState } from 'react';

// ----------------------------------------------------------------------

const STORAGE_KEY = 'sahara-demo-session-credits';
const DEFAULT_CREDITS = 1000;

function loadCredits(): number {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        const n = raw ? Math.floor(Number(raw)) : NaN;
        if (Number.isFinite(n) && n >= 0) {
            return n;
        }
    } catch {
        // Storage unavailable — fall through to the default.
    }
    return DEFAULT_CREDITS;
}

export function useDemoCredits() {
    const [credits, setCredits] = useState<number>(() => loadCredits());

    useEffect(() => {
        try {
            window.localStorage.setItem(STORAGE_KEY, String(credits));
        } catch {
            // Storage unavailable — session credits still work in memory.
        }
    }, [credits]);

    // Returns false when the balance is too low (nothing is deducted).
    const spend = useCallback((amount: number): boolean => {
        let ok = false;
        setCredits((prev) => {
            if (amount <= 0 || prev < amount) {
                return prev;
            }
            ok = true;
            return prev - amount;
        });
        return ok;
    }, []);

    const earn = useCallback((amount: number) => {
        if (amount > 0) {
            setCredits((prev) => prev + Math.floor(amount));
        }
    }, []);

    const reset = useCallback(() => {
        setCredits(DEFAULT_CREDITS);
    }, []);

    return { credits, spend, earn, reset };
}
