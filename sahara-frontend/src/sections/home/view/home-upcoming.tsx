// "Upcoming matches" list for the cricket-only homepage: real upcoming
// cricket from GET /sports/events. Renders nothing while loading or on
// error — the homepage must never break.
import { useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
// @mui
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
// utils
import { endpoints, fetcher } from 'src/utils/axios';

// ----------------------------------------------------------------------

type UpcomingMatch = {
    id: string;
    home: string;
    away: string;
    league: string;
    startTime: string;
    status: string;
};

function formatStartTime(iso: string): string {
    try {
        return new Date(iso).toLocaleString('en-US', {
            weekday: 'short',
            day: '2-digit',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch {
        return iso;
    }
}

export default function HomeUpcoming() {
    const [matches, setMatches] = useState<UpcomingMatch[] | null>(null);

    useEffect(() => {
        let alive = true;
        fetcher(endpoints.sports.events)
            .then((data) => {
                if (!alive) {
                    return;
                }
                if (Array.isArray(data)) {
                    const upcoming = (data as UpcomingMatch[])
                        .filter((m) => m.status === 'upcoming')
                        .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())
                        .slice(0, 8);
                    setMatches(upcoming);
                } else {
                    setMatches([]);
                }
            })
            .catch(() => {
                if (alive) {
                    setMatches([]);
                }
            });
        return () => {
            alive = false;
        };
    }, []);

    if (!matches || matches.length === 0) {
        return null;
    }

    return (
        <Card
            sx={{
                mt: 2,
                mb: 2,
                p: 2,
                bgcolor: 'background.paper',
                border: (theme) => `1px solid ${theme.palette.divider}`
            }}
        >
            <Typography variant="h6" sx={{ fontWeight: 700, mb: 1 }}>
                Upcoming matches
            </Typography>
            <Stack spacing={1.5}>
                {matches.map((match) => (
                    <Stack
                        key={match.id}
                        direction={{ xs: 'column', sm: 'row' }}
                        spacing={1}
                        alignItems={{ sm: 'center' }}
                    >
                        <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                                {match.home} vs {match.away}
                            </Typography>
                            <Typography variant="body2" color="text.secondary">
                                {match.league ? `${match.league} • ` : ''}
                                {formatStartTime(match.startTime)}
                            </Typography>
                        </Box>
                        <Button
                            variant="outlined"
                            size="small"
                            component={RouterLink}
                            to={`/sports/market/${match.id}`}
                        >
                            View
                        </Button>
                    </Stack>
                ))}
            </Stack>
        </Card>
    );
}
