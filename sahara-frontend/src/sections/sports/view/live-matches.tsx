// Live cricket matches from the demo backend (real Cricbuzz feed) + demo betting.
// No fake data: everything rendered here comes from GET /sports/live and
// GET /sports/events. Betting uses POST /bets (play credits only).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// router
import { useNavigate } from 'react-router-dom';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Container from '@mui/material/Container';
import Divider from '@mui/material/Divider';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
// utils
import axios, { endpoints, fetcher } from 'src/utils/axios';
// auth
import { useAuthContext } from 'src/auth/hooks';
// sports context (login modal trigger)
import { useSportsContext } from 'src/sections/casino/sportsbook/sports-context';
// layouts
import SportsBottomNav from 'src/layouts/main/sports-bottom-nav';
// exchange (back/lay) panel
import ExchangePanel from './exchange-panel';

// ----------------------------------------------------------------------

type Innings = {
    inningsId: number;
    runs: number;
    wickets: number;
    overs: number;
    isDeclared?: boolean;
};

type Selection = {
    name: string;
    odds: number;
};

type Market = {
    name: string;
    kind?: string;
    status: string;
    selections: Selection[];
};

type MatchScore = {
    team1: Innings[];
    team2: Innings[];
    battingTeam?: string | null;
};

type LiveMatch = {
    id: string;
    sport: string;
    league: string;
    home: string;
    away: string;
    startTime: string;
    status: string;
    statusText?: string;
    matchFormat?: string;
    matchDesc?: string;
    venue?: string;
    score?: MatchScore;
    markets?: Market[];
};

type Bet = {
    id: string;
    eventId: string;
    market: string;
    selection: string;
    odds: number;
    stake: number;
    potentialReturn: number;
    status: string;
    createdAt: string;
    settledAt?: string | null;
};

type SelectedOdds = {
    matchId: string;
    selection: string;
    odds: number;
};

const REFRESH_MS = 30000;

const QUICK_STAKES = [100, 500, 1000];

// ----------------------------------------------------------------------

function formatInnings(inn: Innings): string {
    return `${inn.runs}/${inn.wickets}${inn.isDeclared ? 'd' : ''} (${inn.overs} ov)`;
}

function formatStartTime(iso: string): string {
    try {
        return new Date(iso).toLocaleString('en-US', {
            day: '2-digit',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch {
        return iso;
    }
}

function formatDateTime(iso: string): string {
    try {
        return new Date(iso).toLocaleString('en-US', {
            day: '2-digit',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch {
        return iso;
    }
}

// /sports/live returns a single match object (or { live: null } when none
// is live); /sports/events returns an array. Normalise both to an array.
function toMatchArray(data: unknown): LiveMatch[] {
    if (Array.isArray(data)) {
        return data as LiveMatch[];
    }
    if (data && typeof data === 'object' && 'id' in (data as Record<string, unknown>)) {
        return [data as LiveMatch];
    }
    return [];
}

function errorMessage(error: unknown): string {
    if (error && typeof error === 'object' && 'error' in (error as Record<string, unknown>)) {
        return String((error as Record<string, unknown>).error);
    }
    if (typeof error === 'string') {
        return error;
    }
    if (error instanceof Error) {
        return error.message;
    }
    return 'An error occurred.';
}

function betStatusColor(status: string): 'primary' | 'success' | 'default' {
    if (status === 'open') {
        return 'primary';
    }
    if (status === 'won') {
        return 'success';
    }
    return 'default';
}

// ----------------------------------------------------------------------

type Props = {
    liveOnly?: boolean;
};

export default function LiveMatches({ liveOnly = false }: Props) {
    const navigate = useNavigate();
    const { user, authenticated } = useAuthContext();
    const { setLogin } = useSportsContext();

    const [liveMatches, setLiveMatches] = useState<LiveMatch[]>([]);
    const [upcomingMatches, setUpcomingMatches] = useState<LiveMatch[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

    const [myBets, setMyBets] = useState<Bet[]>([]);

    // Combined live + upcoming list (deduped by id) for the exchange panel.
    const exchangeMatches = useMemo(() => {
        const byId = new Map<string, LiveMatch>();
        [...liveMatches, ...upcomingMatches].forEach((m) => byId.set(m.id, m));
        return Array.from(byId.values());
    }, [liveMatches, upcomingMatches]);

    const [selected, setSelected] = useState<SelectedOdds | null>(null);
    const [stake, setStake] = useState('100');
    const [placing, setPlacing] = useState(false);
    const [placeError, setPlaceError] = useState<string | null>(null);
    const [placeSuccess, setPlaceSuccess] = useState<string | null>(null);

    const mountedRef = useRef(true);

    const loadMatches = useCallback(async (showSpinner: boolean) => {
        if (showSpinner) {
            setLoading(true);
        }
        try {
            const [liveData, eventsData] = await Promise.all([
                fetcher(endpoints.sports.live).catch(() => null),
                fetcher(endpoints.sports.events).catch(() => null)
            ]);

            if (!mountedRef.current) {
                return;
            }

            const events = toMatchArray(eventsData);
            let live = toMatchArray(liveData);

            // Fallback: if /sports/live is empty/unreachable, derive the
            // live list from /sports/events.
            if (live.length === 0) {
                live = events.filter((m) => m.status === 'live');
            }

            const upcoming = events.filter((m) => m.status === 'upcoming');

            setLiveMatches(live);
            setUpcomingMatches(upcoming);
            setLoadError(null);
            setLastUpdated(new Date());
        } catch (error) {
            if (mountedRef.current) {
                setLoadError(errorMessage(error));
            }
        } finally {
            if (mountedRef.current) {
                setLoading(false);
            }
        }
    }, []);

    const loadMyBets = useCallback(async () => {
        if (!authenticated) {
            setMyBets([]);
            return;
        }
        try {
            const data = await fetcher(endpoints.sports.myBets);
            if (mountedRef.current && Array.isArray(data)) {
                setMyBets(data as Bet[]);
            }
        } catch {
            // My bets are secondary — a failure must not break the page.
        }
    }, [authenticated]);

    useEffect(() => {
        mountedRef.current = true;
        loadMatches(true);
        loadMyBets();
        const timer = setInterval(() => {
            loadMatches(false);
            loadMyBets();
        }, REFRESH_MS);
        return () => {
            mountedRef.current = false;
            clearInterval(timer);
        };
    }, [loadMatches, loadMyBets]);

    const matchWinnerMarket = (match: LiveMatch): Market | undefined =>
        match.markets?.find((m) => m.name === 'Match Winner' && m.status === 'open') ||
        match.markets?.find((m) => m.name === 'Match Winner');

    const handleOddsClick = (match: LiveMatch, selection: Selection) => {
        setPlaceError(null);
        setPlaceSuccess(null);
        if (!authenticated) {
            // Open the site's login modal via the sports context.
            try {
                setLogin?.('login');
            } catch {
                // No-op: the note below is shown in all cases.
            }
            setSelected({ matchId: match.id, selection: selection.name, odds: selection.odds });
            return;
        }
        setSelected((prev) =>
            prev && prev.matchId === match.id && prev.selection === selection.name
                ? null
                : { matchId: match.id, selection: selection.name, odds: selection.odds }
        );
    };

    const stakeNumber = useMemo(() => {
        const n = Math.floor(Number(stake));
        return Number.isFinite(n) && n > 0 ? n : 0;
    }, [stake]);

    const potentialReturn = useMemo(() => {
        if (!selected || stakeNumber <= 0) {
            return 0;
        }
        return Math.round(stakeNumber * selected.odds * 100) / 100;
    }, [selected, stakeNumber]);

    const handlePlaceBet = async () => {
        if (!selected || !authenticated) {
            return;
        }
        if (stakeNumber <= 0) {
            setPlaceError('The stake must be a positive number of credits.');
            return;
        }
        setPlacing(true);
        setPlaceError(null);
        setPlaceSuccess(null);
        try {
            const res = await axios.post(endpoints.sports.placeBet, {
                eventId: selected.matchId,
                market: 'Match Winner',
                selection: selected.selection,
                stake: stakeNumber
            });
            const data = res.data || {};
            const bet = data.bet as Bet | undefined;
            const balance = typeof data.balance === 'number' ? data.balance : user?.balance;
            setPlaceSuccess(
                `Bet placed: ${selected.selection} @ ${selected.odds} — stake ${stakeNumber} credits, potential win ${bet?.potentialReturn ?? potentialReturn} credits. New balance: ${balance} demo credits.`
            );
            setSelected(null);
            loadMyBets();
        } catch (error) {
            setPlaceError(errorMessage(error));
        } finally {
            setPlacing(false);
        }
    };

    const renderScore = (match: LiveMatch) => {
        const score = match.score;
        if (!score || (!score.team1?.length && !score.team2?.length)) {
            return (
                <Typography variant="body2" color="text.secondary">
                    {match.status === 'upcoming'
                        ? `Starts: ${formatStartTime(match.startTime)}`
                        : 'Score coming soon'}
                </Typography>
            );
        }
        const batting = score.battingTeam || null;
        const rows: { team: string; innings: Innings[] }[] = [
            { team: match.home, innings: score.team1 || [] },
            { team: match.away, innings: score.team2 || [] }
        ];
        return (
            <Stack spacing={0.5}>
                {rows.map((row) => (
                    <Stack key={row.team} direction="row" spacing={1} alignItems="center">
                        <Typography
                            variant="body2"
                            sx={{
                                fontWeight: batting === row.team ? 700 : 500,
                                color: batting === row.team ? 'primary.main' : 'text.primary',
                                minWidth: 0,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {row.team}
                            {batting === row.team ? ' ●' : ''}
                        </Typography>
                        <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
                            {row.innings.length > 0
                                ? row.innings.map(formatInnings).join(' & ')
                                : '—'}
                        </Typography>
                    </Stack>
                ))}
            </Stack>
        );
    };

    const renderMatchCard = (match: LiveMatch) => {
        const market = matchWinnerMarket(match);
        const isLive = match.status === 'live';
        const isSelected = selected?.matchId === match.id;

        return (
            <Card
                key={match.id}
                sx={{
                    bgcolor: 'background.paper',
                    border: (theme) => `1px solid ${theme.palette.divider}`
                }}
            >
                <CardContent>
                    <Stack spacing={1.5}>
                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                            {isLive && (
                                <Chip
                                    label="Live now"
                                    color="error"
                                    size="small"
                                    sx={{ fontWeight: 700 }}
                                />
                            )}
                            {!isLive && match.status === 'upcoming' && (
                                <Chip label="Upcoming" color="info" size="small" variant="outlined" />
                            )}
                            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                                {match.league}
                                {match.matchDesc ? ` • ${match.matchDesc}` : ''}
                                {match.matchFormat ? ` • ${match.matchFormat}` : ''}
                            </Typography>
                            {match.venue && (
                                <Typography variant="caption" color="text.secondary">
                                    • {match.venue}
                                </Typography>
                            )}
                        </Stack>

                        <Stack
                            direction={{ xs: 'column', sm: 'row' }}
                            spacing={2}
                            justifyContent="space-between"
                        >
                            <Box
                                onClick={() => navigate(`/sports/market/${match.id}`)}
                                title="Open full market"
                                sx={{ minWidth: 0, flex: 1, cursor: 'pointer' }}
                            >
                                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                                    {match.home} <Typography component="span" color="text.secondary">vs</Typography>{' '}
                                    {match.away}
                                </Typography>
                                {renderScore(match)}
                            </Box>

                            <Box sx={{ minWidth: 220 }}>
                                {market && market.selections?.length > 0 ? (
                                    <Stack spacing={1}>
                                        <Typography variant="caption" color="text.secondary">
                                            Match winner
                                        </Typography>
                                        <Stack direction="row" spacing={1} flexWrap="wrap">
                                            {market.selections.map((sel) => {
                                                const active =
                                                    isSelected && selected?.selection === sel.name;
                                                return (
                                                    <Button
                                                        key={sel.name}
                                                        variant={active ? 'contained' : 'outlined'}
                                                        color={active ? 'primary' : 'inherit'}
                                                        size="small"
                                                        onClick={() => handleOddsClick(match, sel)}
                                                        sx={{
                                                            minWidth: 84,
                                                            borderColor: (theme) => theme.palette.divider,
                                                            color: active ? undefined : 'text.primary'
                                                        }}
                                                    >
                                                        <Stack
                                                            direction="column"
                                                            alignItems="center"
                                                            spacing={0}
                                                            sx={{ lineHeight: 1.2 }}
                                                        >
                                                            <Typography
                                                                variant="caption"
                                                                sx={{ fontWeight: 600 }}
                                                            >
                                                                {sel.name}
                                                            </Typography>
                                                            <Typography
                                                                variant="body2"
                                                                sx={{ fontWeight: 700 }}
                                                            >
                                                                {sel.odds.toFixed(2)}
                                                            </Typography>
                                                        </Stack>
                                                    </Button>
                                                );
                                            })}
                                        </Stack>
                                    </Stack>
                                ) : (
                                    <Typography variant="caption" color="text.secondary">
                                        Betting closed for this match.
                                    </Typography>
                                )}
                            </Box>
                        </Stack>

                        {match.statusText && (
                            <Typography
                                variant="body2"
                                sx={{ color: isLive ? 'primary.main' : 'text.secondary', fontWeight: 600 }}
                            >
                                {match.statusText}
                            </Typography>
                        )}

                        {isSelected && selected && (
                            <Box
                                sx={{
                                    mt: 1,
                                    p: 2,
                                    borderRadius: 1,
                                    bgcolor: 'background.neutral'
                                }}
                            >
                                {!authenticated ? (
                                    <Stack spacing={1}>
                                        <Alert severity="info" sx={{ py: 0 }}>
                                            Log in to bet on {selected.selection} @{' '}
                                            {selected.odds.toFixed(2)}.
                                        </Alert>
                                        <Box>
                                            <Button
                                                variant="contained"
                                                size="small"
                                                onClick={() => {
                                                    try {
                                                        setLogin?.('login');
                                                    } catch {
                                                        // no-op
                                                    }
                                                }}
                                            >
                                                Log in
                                            </Button>
                                        </Box>
                                    </Stack>
                                ) : (
                                    <Stack spacing={1.5}>
                                        <Typography variant="subtitle2">
                                            Bet: {selected.selection} @ {selected.odds.toFixed(2)}
                                        </Typography>
                                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                                            <TextField
                                                label="Stake"
                                                type="number"
                                                size="small"
                                                value={stake}
                                                onChange={(e) => setStake(e.target.value)}
                                                inputProps={{ min: 1, step: 1 }}
                                                sx={{ width: 140 }}
                                            />
                                            {QUICK_STAKES.map((q) => (
                                                <Button
                                                    key={q}
                                                    size="small"
                                                    variant={stakeNumber === q ? 'contained' : 'outlined'}
                                                    onClick={() => setStake(String(q))}
                                                >
                                                    {q}
                                                </Button>
                                            ))}
                                            <Typography variant="body2" color="text.secondary">
                                                Potential win: {' '}
                                                <Typography
                                                    component="span"
                                                    variant="body2"
                                                    sx={{ fontWeight: 700, color: 'primary.main' }}
                                                >
                                                    {potentialReturn.toLocaleString('en-US')} credits
                                                </Typography>
                                            </Typography>
                                        </Stack>
                                        <Typography variant="caption" color="text.secondary">
                                            Balance: {user?.balance?.toLocaleString('en-US') ?? '—'} demo credits • Virtual credits only, no real money.
                                        </Typography>
                                        <Box>
                                            <Button
                                                variant="contained"
                                                disabled={placing || stakeNumber <= 0}
                                                onClick={handlePlaceBet}
                                            >
                                                {placing ? (
                                                    <CircularProgress size={20} color="inherit" />
                                                ) : (
                                                    'Place bet'
                                                )}
                                            </Button>
                                        </Box>
                                    </Stack>
                                )}
                            </Box>
                        )}
                    </Stack>
                </CardContent>
            </Card>
        );
    };

    return (
        <Container maxWidth="lg" sx={{ py: 3, pb: 'calc(56px + env(safe-area-inset-bottom) + 24px)' }}>
            <Stack spacing={3}>
                <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap">
                    <Typography variant="h5" sx={{ fontWeight: 700 }}>
                        {liveOnly ? 'Live matches' : 'Sports'}
                    </Typography>
                    {liveMatches.length > 0 && (
                        <Chip
                            label={`${liveMatches.length} live`}
                            color="error"
                            size="small"
                            sx={{ fontWeight: 700 }}
                        />
                    )}
                    <Box sx={{ flexGrow: 1 }} />
                    {lastUpdated && (
                        <Typography variant="caption" color="text.secondary">
                            Updated at{' '}
                            {lastUpdated.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </Typography>
                    )}
                    <Button size="small" variant="outlined" onClick={() => loadMatches(true)}>
                        Refresh
                    </Button>
                </Stack>

                {placeSuccess && (
                    <Alert severity="success" onClose={() => setPlaceSuccess(null)}>
                        {placeSuccess}
                    </Alert>
                )}
                {placeError && (
                    <Alert severity="error" onClose={() => setPlaceError(null)}>
                        {placeError}
                    </Alert>
                )}

                {loading && (
                    <Stack spacing={2}>
                        <Skeleton variant="rounded" height={140} />
                        <Skeleton variant="rounded" height={140} />
                    </Stack>
                )}

                {!loading && loadError && (
                    <Alert
                        severity="error"
                        action={
                            <Button color="inherit" size="small" onClick={() => loadMatches(true)}>
                                Retry
                            </Button>
                        }
                    >
                        Could not reach the match server. Check your connection and try again. ({loadError})
                    </Alert>
                )}

                {!loading && !loadError && (
                    <>
                        <Stack spacing={2}>
                            <Typography variant="h6" sx={{ fontWeight: 700 }}>
                                Live matches
                            </Typography>
                            {liveMatches.length === 0 ? (
                                <Alert severity="info">
                                    No live matches right now. Check back later or see the upcoming matches below.
                                </Alert>
                            ) : (
                                liveMatches.map(renderMatchCard)
                            )}
                        </Stack>

                        {!liveOnly && (
                            <Stack spacing={2}>
                                <Typography variant="h6" sx={{ fontWeight: 700 }}>
                                    Upcoming matches
                                </Typography>
                                {upcomingMatches.length === 0 ? (
                                    <Typography variant="body2" color="text.secondary">
                                        No upcoming matches right now.
                                    </Typography>
                                ) : (
                                    upcomingMatches.map(renderMatchCard)
                                )}
                            </Stack>
                        )}
                    </>
                )}

                {authenticated && (
                    <>
                        <Divider />
                        <Stack spacing={2}>
                            <Typography variant="h6" sx={{ fontWeight: 700 }}>
                                My bets
                            </Typography>
                            {myBets.length === 0 ? (
                                <Typography variant="body2" color="text.secondary">
                                    You have not placed a bet yet.
                                </Typography>
                            ) : (
                                myBets.map((bet) => (
                                    <Card
                                        key={bet.id}
                                        sx={{
                                            bgcolor: 'background.paper',
                                            border: (theme) =>
                                                `1px solid ${theme.palette.divider}`
                                        }}
                                    >
                                        <CardContent sx={{ py: 1.5 }}>
                                            <Stack
                                                direction="row"
                                                spacing={2}
                                                alignItems="center"
                                                flexWrap="wrap"
                                            >
                                                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                                    {bet.selection} @ {Number(bet.odds).toFixed(2)}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Stake: {bet.stake} credits
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Potential win: {bet.potentialReturn} credits
                                                </Typography>
                                                <Chip
                                                    label={bet.status}
                                                    size="small"
                                                    color={betStatusColor(bet.status)}
                                                />
                                                <Box sx={{ flexGrow: 1 }} />
                                                <Typography variant="caption" color="text.secondary">
                                                    {formatDateTime(bet.createdAt)}
                                                </Typography>
                                            </Stack>
                                        </CardContent>
                                    </Card>
                                ))
                            )}
                        </Stack>
                    </>
                )}

                <Divider />
                <ExchangePanel matches={exchangeMatches} />

                <Typography variant="caption" color="text.secondary" align="center">
                    Learning demo — real matches (Cricbuzz), virtual credits only. No real money, no payments.
                </Typography>
            </Stack>

            <SportsBottomNav />
        </Container>
    );
}
