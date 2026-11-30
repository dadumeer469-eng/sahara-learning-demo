// One shared bet slip for the full-market page, rendered under the market
// card that was tapped. Exchange slips POST /exchange/offer (back locks the
// stake, lay locks the liability); bookmaker and fancy slips POST /bets.
// All odds come from the tapped cell; the odds input lets the user adjust
// an exchange offer before placing. Virtual demo credits only.
import { useMemo, useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import CloseIcon from '@mui/icons-material/Close';
// utils
import axios, { endpoints } from 'src/utils/axios';
// auth
import { useAuthContext } from 'src/auth/hooks';
// sports context (login modal trigger)
import { useSportsContext } from 'src/sections/casino/sportsbook/sports-context';

// ----------------------------------------------------------------------

export type BetSlipData = {
    kind: 'exchange' | 'bookmaker' | 'fancy';
    eventId: string;
    market: string;
    selection: string;
    side?: 'back' | 'lay';
    odds: number;
};

type Props = {
    slip: BetSlipData;
    onClose: () => void;
    onPlaced: () => void;
};

const QUICK_STAKES = [100, 500, 1000];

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

function kindLabel(kind: BetSlipData['kind']): string {
    if (kind === 'exchange') {
        return 'Exchange';
    }
    if (kind === 'bookmaker') {
        return 'Bookmaker';
    }
    return 'Fancy Bet';
}

export default function MarketBetSlip({ slip, onClose, onPlaced }: Props) {
    const { user, authenticated } = useAuthContext();
    const { setLogin } = useSportsContext();

    const [odds, setOdds] = useState(String(slip.odds));
    const [stake, setStake] = useState('100');
    const [placing, setPlacing] = useState(false);
    const [placeError, setPlaceError] = useState<string | null>(null);
    const [placeSuccess, setPlaceSuccess] = useState<string | null>(null);

    const oddsNumber = Number(odds) || 0;
    const stakeNumber = useMemo(() => {
        const n = Math.floor(Number(stake));
        return Number.isFinite(n) && n > 0 ? n : 0;
    }, [stake]);

    const isLay = slip.kind === 'exchange' && slip.side === 'lay';

    // Back / bookmaker / fancy: potential win = stake x odds.
    // Lay: the backer's stake is what you stand to win; your liability
    // (what you pay if the selection wins) is stake x (odds - 1).
    const potentialWin = useMemo(() => {
        if (stakeNumber <= 0 || oddsNumber <= 1) {
            return 0;
        }
        if (isLay) {
            return stakeNumber;
        }
        return Math.round(stakeNumber * oddsNumber * 100) / 100;
    }, [stakeNumber, oddsNumber, isLay]);

    const liability = useMemo(() => {
        if (!isLay || stakeNumber <= 0 || oddsNumber <= 1) {
            return 0;
        }
        return Math.round(stakeNumber * (oddsNumber - 1) * 100) / 100;
    }, [isLay, stakeNumber, oddsNumber]);

    const handlePlace = async () => {
        if (!authenticated) {
            return;
        }
        if (oddsNumber < 1.01 || oddsNumber > 1000) {
            setPlaceError('Odds must be between 1.01 and 1000.');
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
            if (slip.kind === 'exchange') {
                const res = await axios.post(endpoints.exchange.offer, {
                    eventId: slip.eventId,
                    selection: slip.selection,
                    side: slip.side ?? 'back',
                    odds: oddsNumber,
                    stake: stakeNumber
                });
                const data = res.data || {};
                const pairs = typeof data.matchedPairs === 'number' ? data.matchedPairs : 0;
                const balance = typeof data.balance === 'number' ? data.balance : user?.balance;
                setPlaceSuccess(
                    `Offer ${slip.side === 'lay' ? 'Lay' : 'Back'} placed: ${slip.selection} @ ${oddsNumber} — stake ${stakeNumber} credits.${pairs > 0 ? ` ${pairs} match(es) with the market.` : ' Waiting for a counterparty.'} New balance: ${balance ?? '—'} demo credits.`
                );
            } else {
                const res = await axios.post(endpoints.sports.placeBet, {
                    eventId: slip.eventId,
                    market: slip.market,
                    selection: slip.selection,
                    stake: stakeNumber
                });
                const data = res.data || {};
                const bet = data.bet as { potentialReturn?: number } | undefined;
                const balance = typeof data.balance === 'number' ? data.balance : user?.balance;
                setPlaceSuccess(
                    `Bet placed: ${slip.selection} @ ${oddsNumber} — stake ${stakeNumber} credits, potential win ${bet?.potentialReturn ?? potentialWin} credits. New balance: ${balance ?? '—'} demo credits.`
                );
            }
            onPlaced();
        } catch (error) {
            setPlaceError(errorMessage(error));
        } finally {
            setPlacing(false);
        }
    };

    const title = `${kindLabel(slip.kind)}${slip.side ? ` — ${slip.side === 'lay' ? 'Lay' : 'Back'}` : ''} — ${slip.selection}`;

    return (
        <Card
            sx={{
                bgcolor: 'background.paper',
                border: (theme) => `2px solid ${theme.palette.primary.main}`
            }}
        >
            <CardContent>
                <Stack spacing={1.5}>
                    <Stack direction="row" spacing={1} alignItems="center">
                        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                            {title}
                        </Typography>
                        <Box sx={{ flexGrow: 1 }} />
                        <IconButton size="small" aria-label="Close bet slip" onClick={onClose}>
                            <CloseIcon fontSize="small" />
                        </IconButton>
                    </Stack>

                    <Typography variant="body2" color="text.secondary">
                        {slip.market} • Odds {Number(slip.odds).toFixed(2)}
                    </Typography>

                    {!authenticated ? (
                        <Stack spacing={1}>
                            <Alert severity="info" sx={{ py: 0 }}>
                                Log in to bet on {slip.selection} @ {Number(slip.odds).toFixed(2)}.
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
                        <>
                            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                                <TextField
                                    label="Odds"
                                    type="number"
                                    size="small"
                                    value={odds}
                                    onChange={(e) => setOdds(e.target.value)}
                                    inputProps={{ min: 1.01, max: 1000, step: 0.01 }}
                                    sx={{ width: 120 }}
                                />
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
                            </Stack>

                            <Typography variant="body2" color="text.secondary">
                                {isLay ? (
                                    <>
                                        Backer&apos;s stake: {' '}
                                        <Typography component="span" variant="body2" sx={{ fontWeight: 700, color: 'primary.main' }}>
                                            {stakeNumber.toLocaleString('en-US')} credits
                                        </Typography>
                                        {' • '}Your liability if {slip.selection} wins: {' '}
                                        <Typography component="span" variant="body2" sx={{ fontWeight: 700, color: 'error.main' }}>
                                            {liability.toLocaleString('en-US')} credits
                                        </Typography>
                                    </>
                                ) : (
                                    <>
                                        Potential win: {' '}
                                        <Typography component="span" variant="body2" sx={{ fontWeight: 700, color: 'primary.main' }}>
                                            {potentialWin.toLocaleString('en-US')} credits
                                        </Typography>
                                    </>
                                )}
                            </Typography>

                            <Typography variant="caption" color="text.secondary">
                                Balance: {user?.balance?.toLocaleString('en-US') ?? '—'} demo credits • Virtual credits only, no real money.
                            </Typography>

                            <Box>
                                <Button
                                    variant="contained"
                                    disabled={placing || stakeNumber <= 0 || oddsNumber <= 1}
                                    onClick={handlePlace}
                                >
                                    {placing ? <CircularProgress size={20} color="inherit" /> : 'Place bet'}
                                </Button>
                            </Box>
                        </>
                    )}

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
                </Stack>
            </CardContent>
        </Card>
    );
}
