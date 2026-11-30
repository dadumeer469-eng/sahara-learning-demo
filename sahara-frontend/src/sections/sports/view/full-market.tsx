// Full-market (Betfair-style exchange) page for ONE cricket match, powered
// by our own demo backend: real Cricbuzz scores, our own odds model, our
// exchange book, virtual demo credits only. No odds, matched amounts or
// markets are invented — every number comes from the backend responses.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import Typography from '@mui/material/Typography';
// routes
import { useParams } from 'react-router';
// utils
import axios, { endpoints, fetcher } from 'src/utils/axios';
// auth
import { useAuthContext } from 'src/auth/hooks';
// bottom nav (created by a teammate in parallel)
import SportsBottomNav from 'src/layouts/main/sports-bottom-nav';
//
import ExchangeTopBar from './exchange-topbar';
import MatchOddsCard, { ExchangeBook, OddsSelection } from './match-odds-card';
import BookmakerMarket, { BookmakerSelection } from './bookmaker-market';
import FancyBet, { FancyMarket, FancySelection, FancyTabId } from './fancy-bet';
import MarketBetSlip, { BetSlipData } from './market-bet-slip';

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
    line?: number;
    selections: Selection[];
    result?: { actual: number | null; winningSelection: string | null };
};

type MatchScore = {
    team1: Innings[];
    team2: Innings[];
    battingTeam?: string | null;
};

type MatchEvent = {
    id: string;
    sport: string;
    league: string;
    home: string;
    away: string;
    startTime: string;
    status: string;
    result?: string | null;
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
};

type Offer = {
    id: string;
    eventId: string;
    selection: string;
    side: 'back' | 'lay';
    odds: number;
    stake: number;
    matchedStake: number;
    unmatchedStake: number;
    escrowLocked: number;
    escrowHeld: number;
    status: string;
    createdAt: string;
    eventHome?: string;
    eventAway?: string;
    eventStatus?: string;
};

const REFRESH_MS = 30000;

type PremiumTab = 'all' | 'innings' | 'over' | 'fancy';
type SlipAnchor = 'matchOdds' | 'bookmaker' | 'fancy';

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

export default function FullMarket() {
    const { eventId } = useParams();
    const { user, authenticated } = useAuthContext();

    const [event, setEvent] = useState<MatchEvent | null>(null);
    const [book, setBook] = useState<ExchangeBook | null>(null);
    const [walletBalance, setWalletBalance] = useState<number | null>(null);
    const [myBets, setMyBets] = useState<Bet[]>([]);
    const [myOffers, setMyOffers] = useState<Offer[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
    const [cancellingId, setCancellingId] = useState<string | null>(null);
    const [offerMessage, setOfferMessage] = useState<string | null>(null);
    const [offerError, setOfferError] = useState<string | null>(null);

    const [premiumTab, setPremiumTab] = useState<PremiumTab>('all');
    const [fancyTab, setFancyTab] = useState<FancyTabId | null>(null);
    const [fancyCollapsed, setFancyCollapsed] = useState(false);
    const [slip, setSlip] = useState<BetSlipData | null>(null);
    const [slipAnchor, setSlipAnchor] = useState<SlipAnchor | null>(null);

    const mountedRef = useRef(true);
    const myBetsRef = useRef<HTMLDivElement>(null);

    const loadAll = useCallback(
        async (showSpinner: boolean) => {
            if (!eventId) {
                setLoadError('No match selected.');
                setLoading(false);
                return;
            }
            if (showSpinner) {
                setLoading(true);
            }
            try {
                const eventData = await fetcher(`${endpoints.sports.events}/${eventId}`);
                if (!mountedRef.current) {
                    return;
                }
                setEvent(eventData as MatchEvent);
                setLoadError(null);
                setLastUpdated(new Date());

                // Secondary fetches must never break the page.
                fetcher(`${endpoints.exchange.book}/${eventId}`)
                    .then((data) => {
                        if (mountedRef.current) {
                            setBook(data as ExchangeBook);
                        }
                    })
                    .catch(() => {
                        if (mountedRef.current) {
                            setBook(null);
                        }
                    });

                if (authenticated) {
                    fetcher(endpoints.wallet.get)
                        .then((data) => {
                            if (mountedRef.current && data && typeof (data as { balance?: unknown }).balance === 'number') {
                                setWalletBalance((data as { balance: number }).balance);
                            }
                        })
                        .catch(() => {});
                    fetcher(endpoints.sports.myBets)
                        .then((data) => {
                            if (mountedRef.current && Array.isArray(data)) {
                                setMyBets(data as Bet[]);
                            }
                        })
                        .catch(() => {});
                    fetcher(endpoints.exchange.myOffers)
                        .then((data) => {
                            if (mountedRef.current && Array.isArray(data)) {
                                setMyOffers(data as Offer[]);
                            }
                        })
                        .catch(() => {});
                } else {
                    setMyBets([]);
                    setMyOffers([]);
                    setWalletBalance(null);
                }
            } catch (error) {
                if (mountedRef.current) {
                    setLoadError(errorMessage(error));
                }
            } finally {
                if (mountedRef.current) {
                    setLoading(false);
                }
            }
        },
        [eventId, authenticated]
    );

    useEffect(() => {
        mountedRef.current = true;
        loadAll(true);
        const timer = setInterval(() => loadAll(false), REFRESH_MS);
        return () => {
            mountedRef.current = false;
            clearInterval(timer);
        };
    }, [loadAll]);

    const balance = walletBalance ?? user?.balance ?? null;

    const eventBets = useMemo(() => myBets.filter((b) => b.eventId === eventId), [myBets, eventId]);
    const eventOffers = useMemo(() => myOffers.filter((o) => o.eventId === eventId), [myOffers, eventId]);
    const openBets = useMemo(() => eventBets.filter((b) => b.status === 'open'), [eventBets]);

    const exposure = useMemo(() => {
        const betsExposure = openBets.reduce((sum, b) => sum + (Number(b.stake) || 0), 0);
        const offersExposure = eventOffers
            .filter((o) => o.status === 'open' || o.status === 'partially_matched')
            .reduce((sum, o) => sum + (Number(o.escrowHeld) || 0), 0);
        return Math.round((betsExposure + offersExposure) * 100) / 100;
    }, [openBets, eventOffers]);

    const fancyMarkets: FancyMarket[] = useMemo(() => {
        if (!event?.markets) {
            return [];
        }
        return event.markets.filter((m) => m.name !== 'Match Winner');
    }, [event]);

    // The orange Premium Cricket bar sits above the Fancy Bet section (like
    // the reference) and drives its tab. Match Odds + Bookmaker above it
    // are always visible.
    const handlePremiumTab = (_: unknown, value: PremiumTab) => {
        setPremiumTab(value);
        if (value === 'innings') {
            setFancyTab('innings');
        } else if (value === 'over') {
            setFancyTab('ballByBall');
        } else {
            setFancyTab('all');
        }
    };

    const openSlip = (data: BetSlipData, anchor: SlipAnchor) => {
        setSlip((prev) =>
            prev && prev.kind === data.kind && prev.market === data.market && prev.selection === data.selection && prev.side === data.side && prev.odds === data.odds
                ? null
                : data
        );
        setSlipAnchor((prevAnchor) =>
            prevAnchor === anchor && slip?.market === data.market && slip?.selection === data.selection ? null : anchor
        );
    };

    const handleExchangeSelect = (sel: OddsSelection) => {
        if (!event) {
            return;
        }
        openSlip(
            { kind: 'exchange', eventId: event.id, market: 'Match Winner', selection: sel.selection, side: sel.side, odds: sel.odds },
            'matchOdds'
        );
    };

    const handleBookmakerSelect = (sel: BookmakerSelection) => {
        if (!event) {
            return;
        }
        openSlip(
            { kind: 'bookmaker', eventId: event.id, market: 'Match Winner', selection: sel.selection, side: 'back', odds: sel.odds },
            'bookmaker'
        );
    };

    const handleFancySelect = (sel: FancySelection) => {
        if (!event) {
            return;
        }
        openSlip(
            { kind: 'fancy', eventId: event.id, market: sel.market, selection: sel.selection, odds: sel.odds },
            'fancy'
        );
    };

    const handlePlaced = () => {
        loadAll(false);
    };

    const scrollToBets = () => {
        myBetsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    const cancelOffer = async (offerId: string) => {
        setCancellingId(offerId);
        setOfferMessage(null);
        setOfferError(null);
        try {
            await axios.post(`${endpoints.exchange.cancel}/${offerId}`, {});
            setOfferMessage('Offer cancelled — credits unlocked.');
            loadAll(false);
        } catch (error) {
            setOfferError(errorMessage(error));
        } finally {
            setCancellingId(null);
        }
    };

    const renderScore = () => {
        if (!event) {
            return null;
        }
        const score = event.score;
        if (!score || (!score.team1?.length && !score.team2?.length)) {
            return (
                <Typography variant="body2" color="text.secondary">
                    {event.status === 'upcoming' ? `Starts: ${formatStartTime(event.startTime)}` : 'Score coming soon'}
                </Typography>
            );
        }
        const batting = score.battingTeam || null;
        const rows: { team: string; innings: Innings[] }[] = [
            { team: event.home, innings: score.team1 || [] },
            { team: event.away, innings: score.team2 || [] }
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
                            {row.innings.length > 0 ? row.innings.map(formatInnings).join(' & ') : '—'}
                        </Typography>
                    </Stack>
                ))}
            </Stack>
        );
    };

    return (
        <Container maxWidth="md" sx={{ py: 2, pb: 10 }}>
            <ExchangeTopBar
                balance={balance}
                exposure={exposure}
                openBetsCount={openBets.length}
                onRefresh={() => loadAll(false)}
                onBetsClick={scrollToBets}
            />

            <Stack spacing={2} sx={{ mt: 2 }}>
                {loading && (
                    <Stack spacing={2}>
                        <Skeleton variant="rounded" height={120} />
                        <Skeleton variant="rounded" height={180} />
                        <Skeleton variant="rounded" height={180} />
                    </Stack>
                )}

                {!loading && loadError && (
                    <Alert
                        severity="error"
                        action={
                            <Button color="inherit" size="small" onClick={() => loadAll(true)}>
                                Retry
                            </Button>
                        }
                    >
                        Could not load this match. ({loadError})
                    </Alert>
                )}

                {!loading && !loadError && event && (
                    <>
                        <Card
                            sx={{
                                bgcolor: 'background.paper',
                                border: (theme) => `1px solid ${theme.palette.divider}`
                            }}
                        >
                            <CardContent>
                                <Stack spacing={1.5}>
                                    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                                        {event.status === 'live' && (
                                            <Chip label="Live" color="error" size="small" sx={{ fontWeight: 700 }} />
                                        )}
                                        {event.status === 'upcoming' && (
                                            <Chip label="Upcoming" color="info" size="small" variant="outlined" />
                                        )}
                                        {event.status === 'finished' && (
                                            <Chip label="Finished" size="small" variant="outlined" />
                                        )}
                                        <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                                            {event.league}
                                            {event.matchFormat ? ` • ${event.matchFormat}` : ''}
                                            {event.matchDesc ? ` • ${event.matchDesc}` : ''}
                                        </Typography>
                                        {event.venue && (
                                            <Typography variant="caption" color="text.secondary">
                                                • {event.venue}
                                            </Typography>
                                        )}
                                    </Stack>

                                    <Typography variant="h6" sx={{ fontWeight: 700 }}>
                                        {event.home} <Typography component="span" color="text.secondary">vs</Typography>{' '}
                                        {event.away}
                                    </Typography>

                                    {renderScore()}

                                    {event.statusText && (
                                        <Typography
                                            variant="body2"
                                            sx={{ color: event.status === 'live' ? 'primary.main' : 'text.secondary', fontWeight: 600 }}
                                        >
                                            {event.statusText}
                                        </Typography>
                                    )}
                                    {event.status === 'finished' && event.result && (
                                        <Typography variant="body2" color="text.secondary">
                                            {event.result}
                                        </Typography>
                                    )}
                                    {event.status === 'upcoming' && (
                                        <Typography variant="body2" color="text.secondary">
                                            Starts: {formatStartTime(event.startTime)}
                                        </Typography>
                                    )}
                                    {lastUpdated && (
                                        <Typography variant="caption" color="text.secondary">
                                            Updated at{' '}
                                            {lastUpdated.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                                        </Typography>
                                    )}
                                </Stack>
                            </CardContent>
                        </Card>

                        <MatchOddsCard event={event} book={book} onSelect={handleExchangeSelect} />
                        {slip && slipAnchor === 'matchOdds' && (
                            <MarketBetSlip slip={slip} onClose={() => { setSlip(null); setSlipAnchor(null); }} onPlaced={handlePlaced} />
                        )}
                        <BookmakerMarket event={event} modelOdds={book?.modelOdds} onSelect={handleBookmakerSelect} />
                        {slip && slipAnchor === 'bookmaker' && (
                            <MarketBetSlip slip={slip} onClose={() => { setSlip(null); setSlipAnchor(null); }} onPlaced={handlePlaced} />
                        )}

                        <Box
                            sx={{
                                bgcolor: '#EA580C',
                                borderRadius: 1,
                                px: 1,
                                py: 0.5
                            }}
                        >
                            <Stack direction="row" spacing={1} alignItems="center">
                                <Typography variant="subtitle2" sx={{ fontWeight: 700, color: '#FFFFFF', px: 1, whiteSpace: 'nowrap' }}>
                                    Premium Cricket
                                </Typography>
                                <Tabs
                                    value={premiumTab}
                                    onChange={handlePremiumTab}
                                    variant="scrollable"
                                    scrollButtons="auto"
                                    sx={{
                                        minHeight: 36,
                                        flex: 1,
                                        minWidth: 0,
                                        '& .MuiTab-root': { minHeight: 36, py: 0.5, color: '#FFE7D6', fontWeight: 600 },
                                        '& .MuiTab-root.Mui-selected': { color: '#FFFFFF', fontWeight: 700 },
                                        '& .MuiTabs-indicator': { bgcolor: '#FFFFFF' }
                                    }}
                                >
                                    <Tab value="all" label="All" />
                                    <Tab value="innings" label="Innings" />
                                    <Tab value="over" label="Over" />
                                    <Tab value="fancy" label="Fancy" />
                                </Tabs>
                                <Button
                                    size="small"
                                    variant="outlined"
                                    onClick={() => setFancyCollapsed((v) => !v)}
                                    sx={{ color: '#FFFFFF', borderColor: 'rgba(255,255,255,0.6)', minWidth: 0, flexShrink: 0 }}
                                >
                                    {fancyCollapsed ? 'Max' : 'Min'}
                                </Button>
                            </Stack>
                        </Box>

                        {!fancyCollapsed && (
                            <>
                                <FancyBet markets={fancyMarkets} onSelect={handleFancySelect} activeTab={fancyTab} />
                                {slip && slipAnchor === 'fancy' && (
                                    <MarketBetSlip slip={slip} onClose={() => { setSlip(null); setSlipAnchor(null); }} onPlaced={handlePlaced} />
                                )}
                            </>
                        )}

                        <div ref={myBetsRef}>
                            <Stack spacing={2}>
                                {offerMessage && (
                                    <Alert severity="success" onClose={() => setOfferMessage(null)}>
                                        {offerMessage}
                                    </Alert>
                                )}
                                {offerError && (
                                    <Alert severity="error" onClose={() => setOfferError(null)}>
                                        {offerError}
                                    </Alert>
                                )}

                                <Typography variant="h6" sx={{ fontWeight: 700 }}>
                                    My Bets
                                </Typography>
                                {!authenticated && (
                                    <Typography variant="body2" color="text.secondary">
                                        Log in to see your bets on this match.
                                    </Typography>
                                )}
                                {authenticated && eventBets.length === 0 && (
                                    <Typography variant="body2" color="text.secondary">
                                        You have not placed a bet on this match yet.
                                    </Typography>
                                )}
                                {authenticated &&
                                    eventBets.length > 0 &&
                                    eventBets.map((bet) => (
                                        <Card
                                            key={bet.id}
                                            sx={{
                                                bgcolor: 'background.paper',
                                                border: (theme) => `1px solid ${theme.palette.divider}`
                                            }}
                                        >
                                            <CardContent sx={{ py: 1.5 }}>
                                                <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap">
                                                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                                        {bet.selection} @ {Number(bet.odds).toFixed(2)}
                                                    </Typography>
                                                    <Typography variant="body2" color="text.secondary">
                                                        {bet.market}
                                                    </Typography>
                                                    <Typography variant="body2" color="text.secondary">
                                                        Stake: {bet.stake} credits
                                                    </Typography>
                                                    <Typography variant="body2" color="text.secondary">
                                                        Potential win: {bet.potentialReturn} credits
                                                    </Typography>
                                                    <Chip label={bet.status} size="small" color={betStatusColor(bet.status)} />
                                                    <Box sx={{ flexGrow: 1 }} />
                                                    <Typography variant="caption" color="text.secondary">
                                                        {formatDateTime(bet.createdAt)}
                                                    </Typography>
                                                </Stack>
                                            </CardContent>
                                        </Card>
                                    ))
                                }

                                <Divider />

                                <Typography variant="h6" sx={{ fontWeight: 700 }}>
                                    My Offers
                                </Typography>
                                {!authenticated && (
                                    <Typography variant="body2" color="text.secondary">
                                        Log in to see your exchange offers on this match.
                                    </Typography>
                                )}
                                {authenticated && eventOffers.length === 0 && (
                                    <Typography variant="body2" color="text.secondary">
                                        No exchange offers on this match yet.
                                    </Typography>
                                )}
                                {authenticated &&
                                    eventOffers.length > 0 &&
                                    eventOffers.map((offer) => (
                                        <Card
                                            key={offer.id}
                                            sx={{
                                                bgcolor: 'background.paper',
                                                border: (theme) => `1px solid ${theme.palette.divider}`
                                            }}
                                        >
                                            <CardContent sx={{ py: 1.5 }}>
                                                <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap">
                                                    <Chip
                                                        label={offer.side === 'back' ? 'Back' : 'Lay'}
                                                        size="small"
                                                        color={offer.side === 'back' ? 'primary' : 'secondary'}
                                                    />
                                                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                                        {offer.selection} @ {Number(offer.odds).toFixed(2)}
                                                    </Typography>
                                                    <Typography variant="body2" color="text.secondary">
                                                        Stake: {offer.stake} • Matched: {offer.matchedStake} • Unmatched: {offer.unmatchedStake}
                                                    </Typography>
                                                    <Chip label={offer.status} size="small" color={offer.status === 'open' || offer.status === 'partially_matched' ? 'primary' : 'default'} />
                                                    <Box sx={{ flexGrow: 1 }} />
                                                    {(offer.status === 'open' || offer.status === 'partially_matched') && (
                                                        <Button
                                                            size="small"
                                                            variant="outlined"
                                                            color="error"
                                                            disabled={cancellingId === offer.id}
                                                            onClick={() => cancelOffer(offer.id)}
                                                        >
                                                            {cancellingId === offer.id ? <CircularProgress size={16} color="inherit" /> : 'Cancel'}
                                                        </Button>
                                                    )}
                                                </Stack>
                                            </CardContent>
                                        </Card>
                                    ))
                                }
                            </Stack>
                        </div>

                        <Typography variant="caption" color="text.secondary" align="center">
                            Learning demo — real matches (Cricbuzz), our own odds, virtual credits only. No real money, no payments.
                        </Typography>
                    </>
                )}
            </Stack>

            <SportsBottomNav />
        </Container>
    );
}
