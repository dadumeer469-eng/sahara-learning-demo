// "Fancy Bet" section for the full-market page: Over/Under session markets
// from GET /sports/events/:eventId. Every market, line and price comes from
// the backend — nothing is invented. Backend kinds (realdata.js):
//   currentOver — "Current Over Runs (Over N)"
//   nextOver    — "Next Over Runs (Over N+1)"
//   session     — "Session Runs — First N Overs (TEAM)"
//   inningsTotal — "Innings Total (TEAM)"
//   fallOfNextWicket — "Fall of Next Wicket (TEAM)"
// NO = Under, YES = Over. Settled markets carry no selections — only a
// result {actual, winningSelection} — and render greyed, not clickable.
import { useEffect, useMemo, useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import Typography from '@mui/material/Typography';
// @mui icons
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';

// ----------------------------------------------------------------------

export type FancyMarket = {
    name: string;
    kind?: string;
    status: string;
    line?: number;
    selections?: { name: string; odds: number }[];
    result?: { actual: number | null; winningSelection: string | null };
    settledAt?: string;
};

export type FancySelection = {
    market: string;
    selection: string;
    odds: number;
};

export type FancyTabId = 'all' | 'ballByBall' | 'session' | 'innings' | 'wicket';

type Props = {
    markets: FancyMarket[];
    onSelect: (sel: FancySelection) => void;
    // Optional controlled tab, driven by the page's Premium Cricket bar
    // (Innings / Over / Fancy). When set, it overrides the local tab.
    activeTab?: FancyTabId | null;
};

type FancyTab = FancyTabId;

const TAB_LABELS: { id: FancyTab; label: string; kinds: string[] }[] = [
    { id: 'all', label: 'All', kinds: [] },
    { id: 'ballByBall', label: 'Ball by Ball', kinds: ['currentOver', 'nextOver'] },
    { id: 'session', label: 'Session', kinds: ['session'] },
    { id: 'innings', label: 'Innings', kinds: ['inningsTotal'] },
    { id: 'wicket', label: 'Wicket', kinds: ['fallOfNextWicket'] }
];

const NO_BG = '#F8BBD0';
const NO_BG_HOVER = '#F48FB1';
const YES_BG = '#90CAF9';
const YES_BG_HOVER = '#64B5F6';

function formatOdds(odds: number | undefined | null): string {
    if (odds === undefined || odds === null || !Number.isFinite(odds)) {
        return '—';
    }
    return Number(odds).toFixed(2);
}

function selectionOdds(market: FancyMarket, namePrefix: string): number | undefined {
    return market.selections?.find((s) => s.name.startsWith(namePrefix))?.odds;
}

export default function FancyBet({ markets, onSelect, activeTab: activeTabProp = null }: Props) {
    const [tab, setTab] = useState<FancyTab>('all');

    // Sync with the page-level Premium Cricket bar when it drives the tab.
    useEffect(() => {
        if (activeTabProp) {
            setTab(activeTabProp);
        }
    }, [activeTabProp]);

    // Only offer tabs for kinds actually present in the data.
    const presentKinds = useMemo(() => new Set(markets.map((m) => m.kind).filter(Boolean) as string[]), [markets]);
    const visibleTabs = useMemo(
        () =>
            TAB_LABELS.filter(
                (t) => t.id === 'all' || t.kinds.some((k) => presentKinds.has(k))
            ),
        [presentKinds]
    );

    const activeTab = visibleTabs.some((t) => t.id === tab) ? tab : 'all';

    const filtered = useMemo(() => {
        if (activeTab === 'all') {
            return markets;
        }
        const def = TAB_LABELS.find((t) => t.id === activeTab);
        if (!def) {
            return markets;
        }
        return markets.filter((m) => m.kind && def.kinds.includes(m.kind));
    }, [markets, activeTab]);

    if (markets.length === 0) {
        return (
            <Card
                sx={{
                    bgcolor: 'background.paper',
                    border: (theme) => `1px solid ${theme.palette.divider}`
                }}
            >
                <Box sx={{ bgcolor: '#0F766E', px: 2, py: 1.25 }}>
                    <Typography variant="subtitle1" sx={{ fontWeight: 700, color: '#FFFFFF' }}>
                        Fancy Bet
                    </Typography>
                </Box>
                <CardContent sx={{ p: 2 }}>
                    <Alert severity="info" sx={{ py: 0 }}>
                        Fancy markets open when a limited-overs match is live.
                    </Alert>
                </CardContent>
            </Card>
        );
    }

    return (
        <Card
            sx={{
                bgcolor: 'background.paper',
                border: (theme) => `1px solid ${theme.palette.divider}`,
                overflow: 'hidden'
            }}
        >
            <Box sx={{ bgcolor: '#0F766E', px: 2, py: 1.25 }}>
                <Typography variant="subtitle1" sx={{ fontWeight: 700, color: '#FFFFFF' }}>
                    Fancy Bet
                </Typography>
            </Box>

            <CardContent sx={{ p: 2 }}>
                <Stack spacing={1.5}>
                    <Tabs
                        value={activeTab}
                        onChange={(_, value: FancyTab) => setTab(value)}
                        variant="scrollable"
                        scrollButtons="auto"
                        sx={{ minHeight: 36, '& .MuiTab-root': { minHeight: 36, py: 0.5 } }}
                    >
                        {visibleTabs.map((t) => (
                            <Tab key={t.id} value={t.id} label={t.label} />
                        ))}
                    </Tabs>

                    <Stack direction="row" spacing={1} alignItems="center">
                        <Box sx={{ flex: 1.6, minWidth: 0 }} />
                        <Typography variant="caption" sx={{ flex: 1, textAlign: 'center', fontWeight: 700 }}>
                            NO
                        </Typography>
                        <Typography variant="caption" sx={{ flex: 1, textAlign: 'center', fontWeight: 700 }}>
                            YES
                        </Typography>
                    </Stack>

                    {filtered.length === 0 && (
                        <Typography variant="body2" color="text.secondary">
                            No markets in this category yet.
                        </Typography>
                    )}

                    {filtered.map((market) => {
                        const isSettled = market.status === 'settled';
                        const overSel = market.selections?.find((s) => s.name.startsWith('Over '));
                        const underSel = market.selections?.find((s) => s.name.startsWith('Under '));
                        const overOdds = selectionOdds(market, 'Over ');
                        const underOdds = selectionOdds(market, 'Under ');

                        return (
                            <Stack key={market.name} spacing={0.5}>
                                {/* Market name on its own pale strip, like the reference */}
                                <Box
                                    sx={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 1,
                                        bgcolor: '#E8F0FE',
                                        borderRadius: 1,
                                        px: 1.5,
                                        py: 0.75
                                    }}
                                >
                                    <Typography
                                        variant="body2"
                                        sx={{
                                            fontWeight: 600,
                                            color: isSettled ? 'text.secondary' : 'text.primary',
                                            flex: 1,
                                            minWidth: 0
                                        }}
                                    >
                                        {market.name}
                                    </Typography>
                                    {market.line !== undefined && (
                                        <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
                                            Line {market.line.toFixed(1)}
                                        </Typography>
                                    )}
                                    <InfoOutlinedIcon fontSize="small" sx={{ color: 'text.secondary', flexShrink: 0 }} />
                                </Box>

                                {isSettled ? (
                                    <Stack direction="row" spacing={1} alignItems="stretch">
                                        <Box sx={{ flex: 1.6, minWidth: 0 }} />
                                        <Box
                                            sx={{
                                                flex: 2,
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'center',
                                                borderRadius: 1,
                                                bgcolor: 'background.neutral',
                                                px: 1,
                                                py: 1
                                            }}
                                        >
                                            <Chip label="Settled" size="small" />
                                        </Box>
                                    </Stack>
                                ) : (
                                    <Stack direction="row" spacing={1} alignItems="stretch">
                                        <Box sx={{ flex: 1.6, minWidth: 0 }} />
                                        <Box
                                            component="button"
                                            type="button"
                                            disabled={!underSel}
                                            onClick={() =>
                                                underSel &&
                                                onSelect({ market: market.name, selection: underSel.name, odds: underSel.odds })
                                            }
                                            sx={{
                                                flex: 1,
                                                minWidth: 0,
                                                borderRadius: 1,
                                                px: 1,
                                                py: 1,
                                                textAlign: 'center',
                                                bgcolor: NO_BG,
                                                color: '#1A1A1A',
                                                cursor: underSel ? 'pointer' : 'default',
                                                opacity: underSel ? 1 : 0.6,
                                                border: 'none',
                                                fontFamily: 'inherit',
                                                '&:hover': underSel ? { bgcolor: NO_BG_HOVER } : undefined
                                            }}
                                        >
                                            <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2 }}>
                                                {formatOdds(underOdds)}
                                            </Typography>
                                            <Typography variant="caption" sx={{ lineHeight: 1.2 }}>
                                                Under
                                            </Typography>
                                        </Box>
                                        <Box
                                            component="button"
                                            type="button"
                                            disabled={!overSel}
                                            onClick={() =>
                                                overSel &&
                                                onSelect({ market: market.name, selection: overSel.name, odds: overSel.odds })
                                            }
                                            sx={{
                                                flex: 1,
                                                minWidth: 0,
                                                borderRadius: 1,
                                                px: 1,
                                                py: 1,
                                                textAlign: 'center',
                                                bgcolor: YES_BG,
                                                color: '#1A1A1A',
                                                cursor: overSel ? 'pointer' : 'default',
                                                opacity: overSel ? 1 : 0.6,
                                                border: 'none',
                                                fontFamily: 'inherit',
                                                '&:hover': overSel ? { bgcolor: YES_BG_HOVER } : undefined
                                            }}
                                        >
                                            <Typography variant="body2" sx={{ fontWeight: 700, lineHeight: 1.2 }}>
                                                {formatOdds(overOdds)}
                                            </Typography>
                                            <Typography variant="caption" sx={{ lineHeight: 1.2 }}>
                                                Over
                                            </Typography>
                                        </Box>
                                    </Stack>
                                )}

                                {isSettled && (
                                    <Typography variant="caption" color="text.secondary" sx={{ px: 0.5 }}>
                                        Settled:{' '}
                                        {market.result?.actual !== null && market.result?.actual !== undefined
                                            ? market.result.actual
                                            : '—'}
                                        {market.result?.winningSelection ? ` — ${market.result.winningSelection} won` : ''}
                                    </Typography>
                                )}
                            </Stack>
                        );
                    })}
                </Stack>
            </CardContent>
        </Card>
    );
}
