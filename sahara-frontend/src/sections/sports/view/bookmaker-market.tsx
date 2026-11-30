// "Bookmaker Market" card for the full-market page: Back bets only, priced
// at our own model odds (the same modelOdds the exchange book carries).
// Zero commission — neither the exchange nor the bookmaker charges any
// commission on this demo. Lay is not offered here; use Match Odds above.
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';

// ----------------------------------------------------------------------

type MarketLite = {
    name: string;
    kind?: string;
    status: string;
    selections: { name: string; odds: number }[];
};

type EventLite = {
    id: string;
    home: string;
    away: string;
    status: string;
    markets?: MarketLite[];
};

export type BookmakerSelection = {
    side: 'back';
    selection: string;
    odds: number;
};

type Props = {
    event: EventLite;
    modelOdds: Record<string, number> | undefined | null;
    onSelect: (sel: BookmakerSelection) => void;
};

const BACK_BG = '#A9C6E8';
const BACK_BG_HOVER = '#8FB4DE';
const LAY_BG = '#E8B4B8';

function formatOdds(odds: number | undefined | null): string {
    if (odds === undefined || odds === null || !Number.isFinite(odds)) {
        return '—';
    }
    return Number(odds).toFixed(2);
}

export default function BookmakerMarket({ event, modelOdds, onSelect }: Props) {
    const winnerMarket =
        event.markets?.find((m) => m.name === 'Match Winner' && m.status === 'open') ||
        event.markets?.find((m) => m.name === 'Match Winner');

    const isSuspended = event.status === 'finished' || !winnerMarket || winnerMarket.status !== 'open';

    const selections = winnerMarket?.selections ?? [];

    return (
        <Card
            sx={{
                bgcolor: 'background.paper',
                border: (theme) => `1px solid ${theme.palette.divider}`,
                overflow: 'hidden'
            }}
        >
            <Box sx={{ bgcolor: '#334155', px: 2, py: 1.25 }}>
                <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                    <Typography variant="subtitle1" sx={{ fontWeight: 700, color: '#FFFFFF' }}>
                        Bookmaker Market
                    </Typography>
                    <Chip
                        label="Zero Commission"
                        size="small"
                        sx={{ bgcolor: '#FFC800', color: '#1A1A1A', fontWeight: 700 }}
                    />
                    <Box sx={{ flexGrow: 1 }} />
                    {isSuspended && (
                        <Chip label="Suspended" size="small" sx={{ fontWeight: 700, bgcolor: '#64748B', color: '#FFFFFF' }} />
                    )}
                </Stack>
                <Typography variant="caption" sx={{ color: '#CBD5E1' }}>
                    Bookmaker takes Back bets only — use Match Odds above to Lay.
                </Typography>
            </Box>

            <CardContent sx={{ p: 2 }}>
                <Stack spacing={1.5}>
                    <Stack direction="row" spacing={1} alignItems="center">
                        <Box sx={{ flex: 1.4, minWidth: 0 }} />
                        <Typography variant="caption" sx={{ flex: 1, textAlign: 'center', fontWeight: 700 }}>
                            Back
                        </Typography>
                        <Typography variant="caption" sx={{ flex: 1, textAlign: 'center', fontWeight: 700 }}>
                            Lay
                        </Typography>
                    </Stack>

                    {selections.length === 0 && (
                        <Typography variant="body2" color="text.secondary">
                            No Bookmaker market available for this match.
                        </Typography>
                    )}

                    {selections.map((sel) => {
                        const odds = modelOdds?.[sel.name] ?? sel.odds;
                        return (
                            <Stack key={sel.name} direction="row" spacing={1} alignItems="stretch">
                                <Box
                                    sx={{
                                        flex: 1.4,
                                        minWidth: 0,
                                        display: 'flex',
                                        alignItems: 'center',
                                        bgcolor: '#FFFDE7',
                                        borderRadius: 1,
                                        px: 1
                                    }}
                                >
                                    <Typography
                                        variant="body2"
                                        sx={{
                                            fontWeight: 600,
                                            overflow: 'hidden',
                                            textOverflow: 'ellipsis',
                                            whiteSpace: 'nowrap'
                                        }}
                                    >
                                        {sel.name}
                                    </Typography>
                                </Box>
                                <Box
                                    component="button"
                                    type="button"
                                    disabled={isSuspended}
                                    onClick={() => onSelect({ side: 'back', selection: sel.name, odds })}
                                    sx={{
                                        flex: 1,
                                        minWidth: 0,
                                        borderRadius: 1,
                                        px: 1,
                                        py: 1,
                                        textAlign: 'center',
                                        bgcolor: BACK_BG,
                                        color: '#1A1A1A',
                                        cursor: isSuspended ? 'default' : 'pointer',
                                        border: 'none',
                                        fontFamily: 'inherit',
                                        '&:hover': isSuspended ? undefined : { bgcolor: BACK_BG_HOVER }
                                    }}
                                >
                                    {isSuspended ? (
                                        <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2, color: '#FFFFFF' }}>
                                            Suspend
                                        </Typography>
                                    ) : (
                                        <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2 }}>
                                            {formatOdds(odds)}
                                        </Typography>
                                    )}
                                </Box>
                                <Box
                                    sx={{
                                        flex: 1,
                                        minWidth: 0,
                                        borderRadius: 1,
                                        px: 1,
                                        py: 1,
                                        textAlign: 'center',
                                        bgcolor: LAY_BG,
                                        color: '#1A1A1A',
                                        opacity: isSuspended ? 1 : 0.55
                                    }}
                                >
                                    <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2, color: isSuspended ? '#FFFFFF' : undefined }}>
                                        {isSuspended ? 'Suspend' : '—'}
                                    </Typography>
                                </Box>
                            </Stack>
                        );
                    })}

                    {isSuspended && selections.length > 0 && (
                        <Typography variant="body2" color="text.secondary" align="center">
                            Suspended — betting is closed for this match.
                        </Typography>
                    )}
                </Stack>
            </CardContent>
        </Card>
    );
}
