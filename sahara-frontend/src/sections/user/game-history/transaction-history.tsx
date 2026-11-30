// Game History — real demo bets from GET /bets (play credits only).
// The old version called POST /casino/history, which returns no real data.
import { useEffect, useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Skeleton from '@mui/material/Skeleton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
// utils
import { endpoints, fetcher } from 'src/utils/axios';

// ----------------------------------------------------------------------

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

function betStatusColor(status: string): 'primary' | 'success' | 'default' {
    if (status === 'open') {
        return 'primary';
    }
    if (status === 'won') {
        return 'success';
    }
    return 'default';
}

export default function GameHistory() {
    const [bets, setBets] = useState<Bet[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        fetcher(endpoints.sports.myBets)
            .then((data) => {
                if (Array.isArray(data)) {
                    setBets(data as Bet[]);
                }
                setLoading(false);
            })
            .catch(() => {
                setError('Impossible de charger vos paris.');
                setLoading(false);
            });
    }, []);

    if (loading) {
        return (
            <Stack spacing={2}>
                <Skeleton variant="rounded" height={64} />
                <Skeleton variant="rounded" height={64} />
            </Stack>
        );
    }

    if (error) {
        return <Alert severity="error">{error}</Alert>;
    }

    if (bets.length === 0) {
        return (
            <Alert severity="info">
                Vous n&apos;avez pas encore placé de pari. Rendez-vous sur la page Sports pour
                parier sur les matchs réels avec des crédits démo.
            </Alert>
        );
    }

    return (
        <Stack spacing={2}>
            {bets.map((bet) => (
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
                                Mise : {bet.stake} crédits
                            </Typography>
                            <Typography variant="body2" color="text.secondary">
                                Gain potentiel : {bet.potentialReturn} crédits
                            </Typography>
                            <Chip label={bet.status} size="small" color={betStatusColor(bet.status)} />
                            <Typography variant="caption" color="text.secondary" sx={{ ml: 'auto' }}>
                                {new Date(bet.createdAt).toLocaleString('fr-FR', {
                                    day: '2-digit',
                                    month: 'short',
                                    hour: '2-digit',
                                    minute: '2-digit'
                                })}
                            </Typography>
                        </Stack>
                    </CardContent>
                </Card>
            ))}
        </Stack>
    );
}
