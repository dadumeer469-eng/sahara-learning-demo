// Betfair-style back/lay exchange panel for real matches (demo backend).
// Uses GET /exchange/book/:eventId, POST /exchange/offer,
// GET /exchange/my-offers and POST /exchange/cancel/:offerId.
// Play credits only — back locks the stake, lay locks the liability.
import { useCallback, useEffect, useMemo, useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
// utils
import axios, { endpoints, fetcher } from 'src/utils/axios';
// auth
import { useAuthContext } from 'src/auth/hooks';
// sports context (login modal trigger)
import { useSportsContext } from 'src/sections/casino/sportsbook/sports-context';

// ----------------------------------------------------------------------

type MatchLite = {
    id: string;
    home: string;
    away: string;
    league: string;
    status: string;
    markets?: { name: string; status: string; selections: { name: string; odds: number }[] }[];
};

type BookLevel = {
    odds: number;
    amount: number;
};

type Book = {
    eventId: string;
    home: string;
    away: string;
    status: string;
    market: string;
    modelOdds?: Record<string, number>;
    book?: Record<string, { availableToBack: BookLevel[]; availableToLay: BookLevel[]; totalMatched: number }>;
    totalMatched?: number;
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
    status: string;
    createdAt: string;
    eventHome?: string;
    eventAway?: string;
};

type Props = {
    matches: MatchLite[];
};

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
    return 'Une erreur est survenue.';
}

export default function ExchangePanel({ matches }: Props) {
    const { authenticated } = useAuthContext();
    const { setLogin } = useSportsContext();

    const [eventId, setEventId] = useState('');
    const [book, setBook] = useState<Book | null>(null);
    const [bookError, setBookError] = useState<string | null>(null);
    const [myOffers, setMyOffers] = useState<Offer[]>([]);
    const [side, setSide] = useState<'back' | 'lay'>('back');
    const [selection, setSelection] = useState('');
    const [odds, setOdds] = useState('');
    const [stake, setStake] = useState('100');
    const [placing, setPlacing] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const openMatches = useMemo(
        () =>
            matches.filter((m) =>
                m.markets?.some((mk) => mk.name === 'Match Winner' && mk.status === 'open')
            ),
        [matches]
    );

    useEffect(() => {
        if (!eventId && openMatches.length > 0) {
            setEventId(openMatches[0].id);
        }
    }, [eventId, openMatches]);

    const loadBook = useCallback(async (id: string) => {
        if (!id) {
            return;
        }
        try {
            const data = await fetcher(`${endpoints.exchange.book}/${id}`);
            setBook(data as Book);
            setBookError(null);
        } catch (err) {
            setBook(null);
            setBookError(errorMessage(err));
        }
    }, []);

    const loadMyOffers = useCallback(async () => {
        if (!authenticated) {
            setMyOffers([]);
            return;
        }
        try {
            const data = await fetcher(endpoints.exchange.myOffers);
            if (Array.isArray(data)) {
                setMyOffers(data as Offer[]);
            }
        } catch {
            // Secondary — never break the panel.
        }
    }, [authenticated]);

    useEffect(() => {
        loadBook(eventId);
    }, [eventId, loadBook]);

    useEffect(() => {
        loadMyOffers();
    }, [loadMyOffers]);

    const selections = useMemo(() => {
        if (!book?.book) {
            return [];
        }
        return Object.keys(book.book);
    }, [book]);

    useEffect(() => {
        if (selections.length > 0 && !selections.includes(selection)) {
            setSelection(selections[0]);
        }
    }, [selections, selection]);

    const oddsNumber = Number(odds) || 0;
    const stakeNumber = Math.floor(Number(stake)) || 0;
    const escrow = useMemo(() => {
        if (oddsNumber <= 1 || stakeNumber <= 0) {
            return 0;
        }
        if (side === 'back') {
            return stakeNumber;
        }
        return Math.round(stakeNumber * (oddsNumber - 1) * 100) / 100;
    }, [side, oddsNumber, stakeNumber]);

    const pickLevel = (sel: string, levelSide: 'back' | 'lay', level: BookLevel) => {
        setSelection(sel);
        setSide(levelSide);
        setOdds(String(level.odds));
    };

    const placeOffer = async () => {
        if (!eventId || !selection) {
            return;
        }
        if (oddsNumber < 1.01 || oddsNumber > 1000) {
            setError('La cote doit être entre 1,01 et 1000.');
            return;
        }
        if (stakeNumber <= 0) {
            setError('La mise doit être un nombre positif de crédits.');
            return;
        }
        setPlacing(true);
        setError(null);
        setMessage(null);
        try {
            const res = await axios.post(endpoints.exchange.offer, {
                eventId,
                selection,
                side,
                odds: oddsNumber,
                stake: stakeNumber
            });
            const data = res.data || {};
            const pairs = typeof data.matchedPairs === 'number' ? data.matchedPairs : 0;
            setMessage(
                `Offre ${side === 'back' ? 'Back' : 'Lay'} placée : ${selection} @ ${oddsNumber} — mise ${stakeNumber} crédits (${escrow} bloqués). ${pairs > 0 ? `${pairs} appariement(s) avec le marché.` : 'En attente de contrepartie.'}`
            );
            loadBook(eventId);
            loadMyOffers();
        } catch (err) {
            setError(errorMessage(err));
        } finally {
            setPlacing(false);
        }
    };

    const cancelOffer = async (offerId: string) => {
        try {
            await axios.post(`${endpoints.exchange.cancel}/${offerId}`, {});
            setMessage('Offre annulée — crédits débloqués.');
            loadBook(eventId);
            loadMyOffers();
        } catch (err) {
            setError(errorMessage(err));
        }
    };

    if (!authenticated) {
        return (
            <Stack spacing={2}>
                <Typography variant="h6" sx={{ fontWeight: 700 }}>
                    Bourse — Back / Lay
                </Typography>
                <Alert severity="info">
                    Connectez-vous pour utiliser la bourse d&apos;échange (Back / Lay) sur les
                    matchs réels.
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
                        Se connecter
                    </Button>
                </Box>
            </Stack>
        );
    }

    return (
        <Stack spacing={2}>
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
                Bourse — Back / Lay
            </Typography>
            <Typography variant="body2" color="text.secondary">
                Échangez des cotes avec les autres joueurs (et les bots démo) : Back = parier
                POUR une sélection, Lay = parier CONTRE. Crédits virtuels uniquement.
            </Typography>

            {openMatches.length === 0 ? (
                <Alert severity="info">Aucun match ouvert pour la bourse pour le moment.</Alert>
            ) : (
                <>
                    <TextField
                        select
                        label="Match"
                        size="small"
                        value={eventId}
                        onChange={(e) => {
                            setEventId(e.target.value);
                            setSelection('');
                            setOdds('');
                        }}
                        sx={{ maxWidth: 480 }}
                    >
                        {openMatches.map((m) => (
                            <MenuItem key={m.id} value={m.id}>
                                {m.home} vs {m.away} — {m.league}
                            </MenuItem>
                        ))}
                    </TextField>

                    {bookError && <Alert severity="error">{bookError}</Alert>}

                    {book?.book && (
                        <Card
                            sx={{
                                bgcolor: 'background.paper',
                                border: (theme) => `1px solid ${theme.palette.divider}`
                            }}
                        >
                            <CardContent>
                                <Stack spacing={1.5}>
                                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                                        {book.home} vs {book.away}
                                        <Typography component="span" color="text.secondary">
                                            {' '}
                                            • Total apparié : {book.totalMatched ?? 0} crédits
                                        </Typography>
                                    </Typography>
                                    {selections.map((sel) => {
                                        const levels = book.book?.[sel];
                                        const bestBack = levels?.availableToBack?.[0];
                                        const bestLay = levels?.availableToLay?.[0];
                                        return (
                                            <Stack
                                                key={sel}
                                                direction="row"
                                                spacing={1}
                                                alignItems="center"
                                                flexWrap="wrap"
                                            >
                                                <Typography
                                                    variant="body2"
                                                    sx={{ fontWeight: 600, minWidth: 120 }}
                                                >
                                                    {sel}
                                                </Typography>
                                                <Button
                                                    size="small"
                                                    variant={
                                                        selection === sel && side === 'back'
                                                            ? 'contained'
                                                            : 'outlined'
                                                    }
                                                    color="primary"
                                                    disabled={!bestBack}
                                                    onClick={() =>
                                                        bestBack && pickLevel(sel, 'back', bestBack)
                                                    }
                                                >
                                                    Back {bestBack ? bestBack.odds.toFixed(2) : '—'}
                                                    {bestBack ? ` (${bestBack.amount})` : ''}
                                                </Button>
                                                <Button
                                                    size="small"
                                                    variant={
                                                        selection === sel && side === 'lay'
                                                            ? 'contained'
                                                            : 'outlined'
                                                    }
                                                    color="secondary"
                                                    disabled={!bestLay}
                                                    onClick={() =>
                                                        bestLay && pickLevel(sel, 'lay', bestLay)
                                                    }
                                                >
                                                    Lay {bestLay ? bestLay.odds.toFixed(2) : '—'}
                                                    {bestLay ? ` (${bestLay.amount})` : ''}
                                                </Button>
                                            </Stack>
                                        );
                                    })}
                                </Stack>
                            </CardContent>
                        </Card>
                    )}

                    {selection && (
                        <Card
                            sx={{
                                bgcolor: 'background.paper',
                                border: (theme) => `1px solid ${theme.palette.divider}`
                            }}
                        >
                            <CardContent>
                                <Stack spacing={1.5}>
                                    <Typography variant="subtitle2">
                                        Offre : {side === 'back' ? 'Back' : 'Lay'} — {selection}
                                    </Typography>
                                    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                                        <Button
                                            size="small"
                                            variant={side === 'back' ? 'contained' : 'outlined'}
                                            onClick={() => setSide('back')}
                                        >
                                            Back
                                        </Button>
                                        <Button
                                            size="small"
                                            variant={side === 'lay' ? 'contained' : 'outlined'}
                                            color="secondary"
                                            onClick={() => setSide('lay')}
                                        >
                                            Lay
                                        </Button>
                                        <TextField
                                            label="Cote"
                                            type="number"
                                            size="small"
                                            value={odds}
                                            onChange={(e) => setOdds(e.target.value)}
                                            inputProps={{ min: 1.01, max: 1000, step: 0.01 }}
                                            sx={{ width: 120 }}
                                        />
                                        <TextField
                                            label="Mise"
                                            type="number"
                                            size="small"
                                            value={stake}
                                            onChange={(e) => setStake(e.target.value)}
                                            inputProps={{ min: 1, step: 1 }}
                                            sx={{ width: 140 }}
                                        />
                                        <Typography variant="body2" color="text.secondary">
                                            Crédits bloqués : {escrow.toLocaleString('fr-FR')}
                                        </Typography>
                                        <Button
                                            variant="contained"
                                            disabled={placing || !oddsNumber || stakeNumber <= 0}
                                            onClick={placeOffer}
                                        >
                                            Placer l&apos;offre
                                        </Button>
                                        <Button
                                            size="small"
                                            variant="outlined"
                                            onClick={() => loadBook(eventId)}
                                        >
                                            Actualiser le carnet
                                        </Button>
                                    </Stack>
                                </Stack>
                            </CardContent>
                        </Card>
                    )}

                    {message && (
                        <Alert severity="success" onClose={() => setMessage(null)}>
                            {message}
                        </Alert>
                    )}
                    {error && (
                        <Alert severity="error" onClose={() => setError(null)}>
                            {error}
                        </Alert>
                    )}

                    <Stack spacing={1}>
                        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                            Mes offres
                        </Typography>
                        {myOffers.length === 0 ? (
                            <Typography variant="body2" color="text.secondary">
                                Aucune offre pour le moment.
                            </Typography>
                        ) : (
                            myOffers.slice(0, 10).map((offer) => (
                                <Card
                                    key={offer.id}
                                    sx={{
                                        bgcolor: 'background.paper',
                                        border: (theme) => `1px solid ${theme.palette.divider}`
                                    }}
                                >
                                    <CardContent sx={{ py: 1.5 }}>
                                        <Stack
                                            direction="row"
                                            spacing={2}
                                            alignItems="center"
                                            flexWrap="wrap"
                                        >
                                            <Chip
                                                label={offer.side === 'back' ? 'Back' : 'Lay'}
                                                size="small"
                                                color={offer.side === 'back' ? 'primary' : 'secondary'}
                                            />
                                            <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                                {offer.selection} @ {Number(offer.odds).toFixed(2)}
                                            </Typography>
                                            <Typography variant="body2" color="text.secondary">
                                                {offer.eventHome} vs {offer.eventAway}
                                            </Typography>
                                            <Typography variant="body2" color="text.secondary">
                                                Mise : {offer.stake} • Apparié : {offer.matchedStake} •
                                                Statut : {offer.status}
                                            </Typography>
                                            <Box sx={{ flexGrow: 1 }} />
                                            {offer.status === 'open' && (
                                                <Button
                                                    size="small"
                                                    variant="outlined"
                                                    color="error"
                                                    onClick={() => cancelOffer(offer.id)}
                                                >
                                                    Annuler
                                                </Button>
                                            )}
                                        </Stack>
                                    </CardContent>
                                </Card>
                            ))
                        )}
                    </Stack>
                </>
            )}
        </Stack>
    );
}
