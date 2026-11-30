import { useEffect, useRef, useState } from 'react';

// ---------------------------------------------------------------------------
// useLiveRate — polls the scraper API every 1 second and returns the latest
// live rate snapshot. Skips a tick while a request is still in flight, so a
// slow network never stacks up overlapping calls.
// ---------------------------------------------------------------------------

const API_URL =
  process.env.REACT_APP_RATE_API_URL || 'http://localhost:4001/api/get-live-rate';

export function useLiveRate(intervalMs = 1000) {
  const [snapshot, setSnapshot] = useState(null); // { ok, status, stale, ageMs, data }
  const [error, setError] = useState(null);
  const inFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;

    const tick = async () => {
      if (inFlight.current) return; // previous call still running — skip this tick
      inFlight.current = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(API_URL, { signal: controller.signal });
        const json = await res.json();
        if (!cancelled) {
          setSnapshot(json);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err.message || 'rate API unreachable');
      } finally {
        clearTimeout(timeout);
        inFlight.current = false;
      }
    };

    tick(); // immediate first call, then every second
    const id = setInterval(tick, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [intervalMs]);

  return { snapshot, error };
}

// ---------------------------------------------------------------------------
// LiveRateCard — example component: shows the two teams' Back/Lay prices,
// updating every second. Drop it anywhere in your app.
// ---------------------------------------------------------------------------

export default function LiveRateCard() {
  const { snapshot, error } = useLiveRate(1000);

  if (error) {
    return <div className="live-rate error">Rate feed offline: {error}</div>;
  }
  if (!snapshot || !snapshot.data) {
    return <div className="live-rate loading">Loading live rates…</div>;
  }

  const { match, matched, updatedAt } = snapshot.data;
  const [teamA, teamB] = match.teams || ['Team A', 'Team B'];
  const [backA, backB] = match.back || [];
  const [layA, layB] = match.lay || [];

  return (
    <div className="live-rate">
      <div className="live-rate__header">
        <span>Match Odds {snapshot.stale ? '(stale)' : '(live)'}</span>
        {matched && <span>Matched: {matched} credits</span>}
      </div>
      <table className="live-rate__table">
        <thead>
          <tr>
            <th>Team</th>
            <th>Back</th>
            <th>Lay</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{teamA}</td>
            <td className="back">{backA ?? '—'}</td>
            <td className="lay">{layA ?? '—'}</td>
          </tr>
          <tr>
            <td>{teamB}</td>
            <td className="back">{backB ?? '—'}</td>
            <td className="lay">{layB ?? '—'}</td>
          </tr>
        </tbody>
      </table>
      <div className="live-rate__meta">
        Updated {new Date(updatedAt).toLocaleTimeString()} · demo credits
      </div>
    </div>
  );
}
