// Compact "live now" strip for the homepage: real live cricket from
// GET /sports/live (+ the demo jackpot from GET /casino/getJackpot).
// Renders nothing while loading or on error — the homepage must never break.
import { useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
// @mui
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
// utils
import { endpoints, fetcher } from 'src/utils/axios';
// routes
import { paths } from 'src/routes/paths';

// ----------------------------------------------------------------------

type LiveMatch = {
    id: string;
    home: string;
    away: string;
    league: string;
    statusText?: string;
    score?: {
        team1?: { runs: number; wickets: number; overs: number; isDeclared?: boolean }[];
        team2?: { runs: number; wickets: number; overs: number; isDeclared?: boolean }[];
        battingTeam?: string | null;
    };
};

function scoreLine(match: LiveMatch): string {
    const s = match.score;
    if (!s) {
        return '';
    }
    const fmt = (inn?: { runs: number; wickets: number; overs: number; isDeclared?: boolean }[]) =>
        inn && inn.length > 0
            ? inn.map((i) => `${i.runs}/${i.wickets}${i.isDeclared ? 'd' : ''} (${i.overs} ov)`).join(' & ')
            : '';
    const home = fmt(s.team1);
    const away = fmt(s.team2);
    if (!home && !away) {
        return '';
    }
    return `${match.home} ${home} — ${match.away} ${away}`;
}

export default function HomeLiveStrip() {
    const [live, setLive] = useState<LiveMatch | null>(null);
    const [jackpot, setJackpot] = useState<number | null>(null);
    const [ready, setReady] = useState(false);

    useEffect(() => {
        let alive = true;
        Promise.all([
            fetcher(endpoints.sports.live).catch(() => null),
            fetcher(endpoints.jackpot.get).catch(() => null)
        ]).then(([liveData, jackpotData]) => {
            if (!alive) {
                return;
            }
            if (liveData && typeof liveData === 'object' && 'id' in (liveData as Record<string, unknown>)) {
                setLive(liveData as LiveMatch);
            }
            if (jackpotData && typeof jackpotData.amount === 'number') {
                setJackpot(jackpotData.amount);
            }
            setReady(true);
        });
        return () => {
            alive = false;
        };
    }, []);

    if (!ready) {
        return null;
    }

    return (
        <Card
            sx={{
                mt: 2,
                p: 2,
                bgcolor: 'background.paper',
                border: (theme) => `1px solid ${theme.palette.divider}`
            }}
        >
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems="center">
                {live ? (
                    <>
                        <Chip label="En direct" color="error" size="small" sx={{ fontWeight: 700 }} />
                        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                                {live.home} vs {live.away}
                            </Typography>
                            <Typography variant="body2" color="text.secondary" noWrap>
                                {scoreLine(live)}
                                {live.statusText ? ` • ${live.statusText}` : ''}
                            </Typography>
                        </Box>
                        <Button
                            variant="contained"
                            size="small"
                            component={RouterLink}
                            to={paths.sports}
                        >
                            Parier
                        </Button>
                    </>
                ) : (
                    <>
                        <Chip label="Démo" color="info" size="small" variant="outlined" />
                        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                                Aucun match en direct pour le moment
                            </Typography>
                            <Typography variant="body2" color="text.secondary">
                                {jackpot !== null
                                    ? `Jackpot démo : ${jackpot.toLocaleString('fr-FR')} crédits virtuels. `
                                    : ''}
                                Consultez les matchs à venir et les paris démo.
                            </Typography>
                        </Box>
                        <Button
                            variant="contained"
                            size="small"
                            component={RouterLink}
                            to={paths.sports}
                        >
                            Voir les sports
                        </Button>
                    </>
                )}
            </Stack>
        </Card>
    );
}
