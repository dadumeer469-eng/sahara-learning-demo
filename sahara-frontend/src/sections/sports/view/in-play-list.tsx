// In-Play match list (Betfair-style exchange list).
// No fake data: every row comes from GET /sports/events.
// Live matches first, then upcoming. Finished matches are listed greyed
// out at the bottom under "Finished" and are not clickable for betting.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Container from '@mui/material/Container';
import IconButton from '@mui/material/IconButton';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
// @mui icons
import MicIcon from '@mui/icons-material/Mic';
import PushPinIcon from '@mui/icons-material/PushPin';
import PushPinOutlinedIcon from '@mui/icons-material/PushPinOutlined';
// router
import { useNavigate } from 'react-router-dom';
// utils
import { endpoints, fetcher } from 'src/utils/axios';

// ----------------------------------------------------------------------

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

type Innings = {
    inningsId: number;
    runs: number;
    wickets: number;
    overs: number;
    isDeclared?: boolean;
};

type MatchScore = {
    team1: Innings[];
    team2: Innings[];
    battingTeam?: string | null;
};

type EventMatch = {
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

const REFRESH_MS = 30000;

const PIN_KEY_PREFIX = 'sahara-pinned-';

// ----------------------------------------------------------------------

function pinKey(eventId: string): string {
    return `${PIN_KEY_PREFIX}${eventId}`;
}

function readPinned(eventId: string): boolean {
    try {
        return window.localStorage.getItem(pinKey(eventId)) === '1';
    } catch {
        return false;
    }
}

function hasFancyMarkets(match: EventMatch): boolean {
    // Fancy markets = live and the match offers more than just "Match Winner".
    if (match.status !== 'live') {
        return false;
    }
    const markets = match.markets || [];
    return markets.some((m) => m.name !== 'Match Winner');
}

function formatTime24(date: Date): string {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function isSameDay(a: Date, b: Date): boolean {
    return (
        a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate()
    );
}

// Reference style: today "20:00", tomorrow "Tomorrow 03:30",
// otherwise "2026-12-02 13:45".
function formatStartTime(iso: string): string {
    try {
        const start = new Date(iso);
        if (Number.isNaN(start.getTime())) {
            return iso;
        }
        const now = new Date();
        const tomorrow = new Date(now);
        tomorrow.setDate(now.getDate() + 1);
        if (isSameDay(start, now)) {
            return formatTime24(start);
        }
        if (isSameDay(start, tomorrow)) {
            return `Tomorrow ${formatTime24(start)}`;
        }
        const year = start.getFullYear();
        const month = String(start.getMonth() + 1).padStart(2, '0');
        const day = String(start.getDate()).padStart(2, '0');
        return `${year}-${month}-${day} ${formatTime24(start)}`;
    } catch {
        return iso;
    }
}

function formatInnings(inn: Innings): string {
    return `${inn.runs}/${inn.wickets}${inn.isDeclared ? 'd' : ''} (${inn.overs} ov)`;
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

// ----------------------------------------------------------------------

export default function InPlayList() {
    const navigate = useNavigate();

    const [matches, setMatches] = useState<EventMatch[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
    // Pinned ids, mirrored in localStorage under `sahara-pinned-<eventId>`.
    const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => new Set());

    const mountedRef = useRef(true);

    const loadMatches = useCallback(async (showSpinner: boolean) => {
        if (showSpinner) {
            setLoading(true);
        }
        try {
            const data = await fetcher(endpoints.sports.events).catch(() => null);
            if (!mountedRef.current) {
                return;
            }
            const events = Array.isArray(data) ? (data as EventMatch[]) : [];
            setMatches(events);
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

    useEffect(() => {
        mountedRef.current = true;
        loadMatches(true);
        const timer = setInterval(() => loadMatches(false), REFRESH_MS);
        return () => {
            mountedRef.current = false;
            clearInterval(timer);
        };
    }, [loadMatches]);

    const togglePin = useCallback((eventId: string) => {
        setPinnedIds((prev) => {
            const next = new Set(prev);
            if (next.has(eventId)) {
                next.delete(eventId);
                try {
                    window.localStorage.removeItem(pinKey(eventId));
                } catch {
                    // Pin state is best-effort; a storage failure must not break the page.
                }
            } else {
                next.add(eventId);
                try {
                    window.localStorage.setItem(pinKey(eventId), '1');
                } catch {
                    // Pin state is best-effort; a storage failure must not break the page.
                }
            }
            return next;
        });
    }, []);

    const isPinned = useCallback(
        (eventId: string) => pinnedIds.has(eventId) || readPinned(eventId),
        [pinnedIds]
    );

    // Pinned matches sort to the top of their group, then by start time.
    const sortGroup = useCallback(
        (list: EventMatch[]) =>
            [...list].sort((a, b) => {
                const aPinned = isPinned(a.id) ? 0 : 1;
                const bPinned = isPinned(b.id) ? 0 : 1;
                if (aPinned !== bPinned) {
                    return aPinned - bPinned;
                }
                return new Date(a.startTime).getTime() - new Date(b.startTime).getTime();
            }),
        [isPinned]
    );

    const { liveMatches, upcomingMatches, finishedMatches } = useMemo(() => {
        const live = sortGroup(matches.filter((m) => m.status === 'live'));
        const upcoming = sortGroup(matches.filter((m) => m.status === 'upcoming'));
        const finished = sortGroup(matches.filter((m) => m.status === 'finished'));
        return { liveMatches: live, upcomingMatches: upcoming, finishedMatches: finished };
    }, [matches, sortGroup]);

    const liveCount = liveMatches.length;
    const hasAnyMatches = liveMatches.length > 0 || upcomingMatches.length > 0;

    // News ticker, like the reference: built ONLY from the real events
    // just fetched — live matches first, then upcoming. No invented items.
    const tickerHalf = useMemo(() => {
        const today = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        const items: string[] = [];
        liveMatches.forEach((m) => {
            items.push(`${today}  Event : ${m.home} v ${m.away} : ${m.statusText || m.league} : Live`);
        });
        upcomingMatches.slice(0, 8).forEach((m) => {
            items.push(`${today}  Event : ${m.home} v ${m.away} : Starts ${formatStartTime(m.startTime)}`);
        });
        if (items.length === 0) {
            return '';
        }
        return `${items.join('   •   ')}   •   `;
    }, [liveMatches, upcomingMatches]);

    const renderScoreLine = (match: EventMatch) => {
        const score = match.score;
        if (!score || (!score.team1?.length && !score.team2?.length)) {
            return null;
        }
        const parts: string[] = [];
        if (score.team1?.length) {
            parts.push(`${match.home} ${score.team1.map(formatInnings).join(' & ')}`);
        }
        if (score.team2?.length) {
            parts.push(`${match.away} ${score.team2.map(formatInnings).join(' & ')}`);
        }
        if (parts.length === 0) {
            return null;
        }
        return (
            <Typography variant="caption" color="text.secondary">
                {parts.join('  •  ')}
            </Typography>
        );
    };

    const renderRow = (match: EventMatch) => {
        const isLive = match.status === 'live';
        const pinned = isPinned(match.id);
        const fancy = hasFancyMarkets(match);

        return (
            <ListItem
                key={match.id}
                disablePadding
                sx={{
                    borderBottom: (theme) => `1px solid ${theme.palette.divider}`
                }}
            >
                <Box
                    onClick={() => navigate(`/sports/market/${match.id}`)}
                    title="Open full market"
                    sx={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 1.5,
                        width: '100%',
                        px: 1.5,
                        py: 1.5,
                        cursor: 'pointer',
                        '&:hover': { bgcolor: 'background.neutral' }
                    }}
                >
                    {/* Live / upcoming dot + label or start time */}
                    <Stack alignItems="center" spacing={0.25} sx={{ minWidth: 64 }}>
                        <Box
                            sx={{
                                width: 8,
                                height: 8,
                                borderRadius: '50%',
                                bgcolor: isLive ? 'success.main' : 'text.disabled'
                            }}
                        />
                        {isLive ? (
                            <Typography
                                variant="caption"
                                sx={{ color: '#EA580C', fontWeight: 700, whiteSpace: 'nowrap' }}
                            >
                                In-Play
                            </Typography>
                        ) : (
                            <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}
                            >
                                {formatStartTime(match.startTime)}
                            </Typography>
                        )}
                    </Stack>

                    {/* Team names */}
                    <Box sx={{ minWidth: 0, flex: 1 }}>
                        <Typography
                            variant="body2"
                            sx={{
                                fontWeight: 600,
                                color: '#1565C0',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {match.home} v {match.away}
                        </Typography>
                        <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{
                                display: 'block',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap'
                            }}
                        >
                            {match.league}
                            {match.matchDesc ? ` • ${match.matchDesc}` : ''}
                        </Typography>
                        {renderScoreLine(match)}
                        {isLive && match.statusText && (
                            <Typography
                                variant="caption"
                                sx={{ display: 'block', color: 'success.main', fontWeight: 600 }}
                            >
                                {match.statusText}
                            </Typography>
                        )}
                    </Box>

                    {/* Chips */}
                    <Stack direction="row" spacing={0.5} alignItems="center">
                        {isLive && (
                            <Chip
                                label="Live"
                                size="small"
                                sx={{
                                    bgcolor: 'success.main',
                                    color: 'success.contrastText',
                                    fontWeight: 700,
                                    height: 22
                                }}
                            />
                        )}
                        {fancy && (
                            <Chip
                                label="Fancy"
                                size="small"
                                variant="outlined"
                                color="warning"
                                sx={{ fontWeight: 700, height: 22 }}
                            />
                        )}
                    </Stack>

                    {/* Pin */}
                    <IconButton
                        size="small"
                        aria-label={pinned ? `Unpin ${match.home} v ${match.away}` : `Pin ${match.home} v ${match.away}`}
                        onClick={(e) => {
                            e.stopPropagation();
                            togglePin(match.id);
                        }}
                        sx={{ color: pinned ? 'warning.main' : 'text.secondary' }}
                    >
                        {pinned ? <PushPinIcon fontSize="small" /> : <PushPinOutlinedIcon fontSize="small" />}
                    </IconButton>
                </Box>
            </ListItem>
        );
    };

    const renderFinishedRow = (match: EventMatch) => (
        <ListItem
            key={match.id}
            disablePadding
            sx={{
                borderBottom: (theme) => `1px solid ${theme.palette.divider}`,
                opacity: 0.55
            }}
        >
            <Box
                sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1.5,
                    width: '100%',
                    px: 1.5,
                    py: 1.5
                }}
            >
                <Stack alignItems="center" spacing={0.25} sx={{ minWidth: 64 }}>
                    <Box
                        sx={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            bgcolor: 'text.disabled'
                        }}
                    />
                    <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
                        Finished
                    </Typography>
                </Stack>
                <Box sx={{ minWidth: 0, flex: 1 }}>
                    <Typography
                        variant="body2"
                        sx={{
                            fontWeight: 600,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                        }}
                    >
                        {match.home} v {match.away}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                        {match.league}
                    </Typography>
                    {renderScoreLine(match)}
                </Box>
            </Box>
        </ListItem>
    );

    return (
        <Container maxWidth="lg" sx={{ py: 3 }}>
            <Stack spacing={2}>
                {tickerHalf && (
                    <Box
                        sx={{
                            display: 'flex',
                            alignItems: 'stretch',
                            bgcolor: '#1F2937',
                            color: '#FFFFFF',
                            borderRadius: 1,
                            overflow: 'hidden'
                        }}
                    >
                        <Box
                            sx={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 0.5,
                                px: 1.5,
                                py: 0.75,
                                bgcolor: '#111827',
                                fontWeight: 700,
                                flexShrink: 0,
                                zIndex: 1
                            }}
                        >
                            <MicIcon fontSize="small" />
                            <Typography variant="body2" sx={{ fontWeight: 700 }}>
                                News
                            </Typography>
                        </Box>
                        <Box sx={{ overflow: 'hidden', flex: 1, display: 'flex', alignItems: 'center' }}>
                            <Typography
                                variant="body2"
                                sx={{
                                    whiteSpace: 'nowrap',
                                    pl: 1,
                                    animation: 'sahara-ticker 40s linear infinite',
                                    '@keyframes sahara-ticker': {
                                        from: { transform: 'translateX(0)' },
                                        to: { transform: 'translateX(-50%)' }
                                    }
                                }}
                            >
                                {tickerHalf}
                                {tickerHalf}
                            </Typography>
                        </Box>
                    </Box>
                )}

                <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap">
                    <Typography variant="h5" sx={{ fontWeight: 700 }}>
                        In-Play
                    </Typography>
                    {liveCount > 0 && (
                        <Chip
                            label={`${liveCount} live`}
                            size="small"
                            sx={{
                                bgcolor: 'success.main',
                                color: 'success.contrastText',
                                fontWeight: 700
                            }}
                        />
                    )}
                    <Box sx={{ flexGrow: 1 }} />
                    {lastUpdated && (
                        <Typography variant="caption" color="text.secondary">
                            Updated at{' '}
                            {lastUpdated.toLocaleTimeString('en-US', {
                                hour: '2-digit',
                                minute: '2-digit',
                                second: '2-digit'
                            })}
                        </Typography>
                    )}
                    <Button size="small" variant="outlined" onClick={() => loadMatches(true)}>
                        Refresh
                    </Button>
                </Stack>

                {loading && (
                    <Stack spacing={1}>
                        <Skeleton variant="rounded" height={64} />
                        <Skeleton variant="rounded" height={64} />
                        <Skeleton variant="rounded" height={64} />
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

                {!loading && !loadError && !hasAnyMatches && finishedMatches.length === 0 && (
                    <Typography variant="body2" color="text.secondary">
                        No matches right now.
                    </Typography>
                )}

                {!loading && !loadError && hasAnyMatches && (
                    <>
                        {liveMatches.length > 0 && (
                            <Box>
                                <Typography variant="h6" sx={{ fontWeight: 700, mb: 0.5 }}>
                                    Live now
                                </Typography>
                                <List disablePadding>{liveMatches.map(renderRow)}</List>
                            </Box>
                        )}

                        {upcomingMatches.length > 0 && (
                            <Box>
                                <Typography variant="h6" sx={{ fontWeight: 700, mb: 0.5 }}>
                                    Upcoming
                                </Typography>
                                <List disablePadding>{upcomingMatches.map(renderRow)}</List>
                            </Box>
                        )}
                    </>
                )}

                {!loading && !loadError && finishedMatches.length > 0 && (
                    <Box>
                        <Typography variant="h6" sx={{ fontWeight: 700, mb: 0.5 }}>
                            Finished
                        </Typography>
                        <List disablePadding>{finishedMatches.map(renderFinishedRow)}</List>
                    </Box>
                )}

                <Typography variant="caption" color="text.secondary" align="center">
                    Learning demo — real matches (Cricbuzz), virtual credits only. No real money, no payments.
                </Typography>
            </Stack>
        </Container>
    );
}
