// Sticky yellow top bar for the full-market (exchange) page, styled on the
// reference exchange layout: yellow bar, dark text, Bets button with an
// open-bets badge, Main balance + Exposure, refresh and settings actions.
// All numbers come from props fed by the page's backend fetches.
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import RefreshIcon from '@mui/icons-material/Refresh';
import SettingsIcon from '@mui/icons-material/Settings';
// routes
import { useNavigate } from 'react-router';

// ----------------------------------------------------------------------

type Props = {
    balance: number | null;
    exposure: number;
    openBetsCount: number;
    onRefresh: () => void;
    onBetsClick: () => void;
};

function formatCredits(value: number | null): string {
    if (value === null || value === undefined || !Number.isFinite(value)) {
        return '—';
    }
    return Math.round(value).toLocaleString('en-US');
}

export default function ExchangeTopBar({ balance, exposure, openBetsCount, onRefresh, onBetsClick }: Props) {
    const navigate = useNavigate();

    return (
        <Box
            sx={{
                position: 'sticky',
                top: 0,
                zIndex: 1100,
                bgcolor: '#FFC800',
                color: '#1A1A1A',
                mx: { xs: -2, sm: -3 },
                px: { xs: 2, sm: 3 },
                py: 1
            }}
        >
            <Stack direction="row" spacing={1} alignItems="center">
                <Badge badgeContent={openBetsCount} color="error" sx={{ '& .MuiBadge-badge': { fontWeight: 700 } }}>
                    <Button
                        variant="contained"
                        size="small"
                        onClick={onBetsClick}
                        sx={{
                            bgcolor: '#1A1A1A',
                            color: '#FFC800',
                            fontWeight: 700,
                            '&:hover': { bgcolor: '#333333' }
                        }}
                    >
                        Bets
                    </Button>
                </Badge>

                <Box sx={{ flexGrow: 1 }} />

                <Typography variant="body2" sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}>
                    Main {formatCredits(balance)} credits
                </Typography>
                <Typography variant="body2" sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                    Exposure {formatCredits(exposure)}
                </Typography>

                <IconButton
                    size="small"
                    aria-label="Refresh markets"
                    onClick={onRefresh}
                    sx={{ color: '#1A1A1A' }}
                >
                    <RefreshIcon fontSize="small" />
                </IconButton>
                <IconButton
                    size="small"
                    aria-label="Profile settings"
                    onClick={() => navigate('/user/profile')}
                    sx={{ color: '#1A1A1A' }}
                >
                    <SettingsIcon fontSize="small" />
                </IconButton>
            </Stack>
        </Box>
    );
}
