// "Match Odds" exchange card for the full-market page: one row per Match
// Winner selection with a steel-blue Back cell and a dusty-rose Lay cell,
// fed by GET /exchange/book/:eventId. Every number comes from the backend
// book (best available levels) or, when a side has no levels, from the
// backend model odds. Never shows "Ball Running" — we have no
// ball-by-ball state.
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
// @mui icons
import BarChartIcon from '@mui/icons-material/BarChart';

// ----------------------------------------------------------------------

export type BookLevel = {
    odds: number;
    amount: number;
};

export type ExchangeBook = {
    eventId: string;
    home: string;
    away: string;
    status: string;
    market: string;
    modelOdds?: Record<string, number>;
    book?: Record<string, { availableToBack: BookLevel[]; availableToLay: BookLevel[]; totalMatched: number }>;
    totalMatched?: number;
    currency?: string;
    virtual?: boolean;
};

export type MatchEventLite = {
    id: string;
    home: string;
    away: string;
    status: string;
    markets?: { name: string; kind?: string; status: string; selections: { name: string; odds: number }[] }[];
};

export type OddsSelection = {
    side: 'back' | 'lay';
    selection: string;
    odds: number;
};

type Props = {
    event: MatchEventLite;
    book: ExchangeBook | null;
    onSelect: (sel: OddsSelection) => void;
};

const BACK_BG = '#A9C6E8';
const BACK_BG_HOVER = '#8FB4DE';
const LAY_BG = '#E8B4B8';
const LAY_BG_HOVER = '#DFA0A6';

function formatOdds(odds: number | undefined | null): string {
    if (odds === undefined || odds === null || !Number.isFinite(odds)) {
        return '—';
    }
    return Number(odds).toFixed(2);
}

export default function MatchOddsCard({ event, book, onSelect }: Props) {
    const winnerMarket =
        event.markets?.find((m) => m.name === 'Match Winner' && m.status === 'open') ||
        event.markets?.find((m) => m.name === 'Match Winner');

    const isSuspended = event.status === 'finished' || !winnerMarket || winnerMarket.status !== 'open';

    const selections = winnerMarket?.selections ?? [];

    const cellSx = (bg: string, hoverBg: string, clickable: boolean) => ({
        flex: 1,
        minWidth: 0,
        borderRadius: 1,
        px: 1,
        py: 1,
        textAlign: 'center' as const,
        bgcolor: bg,
        color: '#1A1A1A',
        cursor: clickable ? 'pointer' : 'default',
        opacity: clickable ? 1 : 0.7,
        border: 'none',
        fontFamily: 'inherit',
        '&:hover': clickable ? { bgcolor: hoverBg } : undefined
    });

    return (
        <Card
            sx={{
                bgcolor: 'background.paper',
                border: (theme) => `1px solid ${theme.palette.divider}`,
                overflow: 'hidden'
            }}
        >
            <CardContent sx={{ p: 2 }}>
                <Stack spacing={1.5}>
                    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                        <Chip
                            label="Match Odds"
                            size="small"
                            sx={{ bgcolor: '#FF9800', color: '#1A1A1A', fontWeight: 700, borderRadius: 999, px: 1 }}
                        />
                        <BarChartIcon fontSize="small" sx={{ color: 'text.secondary' }} />
                        <Typography variant="body2" color="text.secondary">
                            Matched {(book?.totalMatched ?? 0).toLocaleString('en-US')} credits
                        </Typography>
                        <Box sx={{ flexGrow: 1 }} />
                        {isSuspended && (
                            <Chip label="Suspended" size="small" color="default" sx={{ fontWeight: 700 }} />
                        )}
                    </Stack>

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
                            No Match Winner market available for this match.
                        </Typography>
                    )}

                    {selections.map((sel) => {
                        const levels = book?.book?.[sel.name];
                        const bestBack = levels?.availableToBack?.[0];
                        const bestLay = levels?.availableToLay?.[0];
                        const modelOdds = book?.modelOdds?.[sel.name];
                        // Fall back to the model odds in the Back cell when
                        // the book has no back levels yet.
                        const backOdds = bestBack ? bestBack.odds : modelOdds ?? sel.odds;
                        const backAmount = bestBack ? bestBack.amount : null;

                        return (
                            <Stack key={sel.name} direction="row" spacing={1} alignItems="stretch">
                                <Box sx={{ flex: 1.4, minWidth: 0, display: 'flex', alignItems: 'center' }}>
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
                                    onClick={() => onSelect({ side: 'back', selection: sel.name, odds: backOdds })}
                                    sx={cellSx(BACK_BG, BACK_BG_HOVER, !isSuspended)}
                                >
                                    {isSuspended ? (
                                        <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2, color: '#FFFFFF' }}>
                                            Suspend
                                        </Typography>
                                    ) : (
                                        <>
                                            <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2 }}>
                                                {formatOdds(backOdds)}
                                            </Typography>
                                            <Typography variant="caption" sx={{ lineHeight: 1.2 }}>
                                                {backAmount !== null ? backAmount.toLocaleString('en-US') : '—'}
                                            </Typography>
                                        </>
                                    )}
                                </Box>
                                <Box
                                    component="button"
                                    type="button"
                                    disabled={isSuspended || !bestLay}
                                    onClick={() =>
                                        bestLay && onSelect({ side: 'lay', selection: sel.name, odds: bestLay.odds })
                                    }
                                    sx={cellSx(LAY_BG, LAY_BG_HOVER, !isSuspended && !!bestLay)}
                                >
                                    {isSuspended ? (
                                        <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2, color: '#FFFFFF' }}>
                                            Suspend
                                        </Typography>
                                    ) : (
                                        <>
                                            <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2 }}>
                                                {bestLay ? formatOdds(bestLay.odds) : '—'}
                                            </Typography>
                                            <Typography variant="caption" sx={{ lineHeight: 1.2 }}>
                                                {bestLay ? bestLay.amount.toLocaleString('en-US') : '—'}
                                            </Typography>
                                        </>
                                    )}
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
