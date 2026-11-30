// Fixed bottom navigation bar for the sports / exchange app.
// Renders on every sports page that includes it; sits above page content.
import BottomNavigation from '@mui/material/BottomNavigation';
import BottomNavigationAction from '@mui/material/BottomNavigationAction';
import Box from '@mui/material/Box';
// @mui icons
import AccessTimeIcon from '@mui/icons-material/AccessTime';
import CasinoIcon from '@mui/icons-material/Casino';
import EmojiEventsIcon from '@mui/icons-material/EmojiEvents';
import HomeIcon from '@mui/icons-material/Home';
import PersonIcon from '@mui/icons-material/Person';
import PushPinIcon from '@mui/icons-material/PushPin';
// router
import { NavLink, useLocation } from 'react-router-dom';
// routes
import { paths } from 'src/routes/paths';

// ----------------------------------------------------------------------

const NAV_HEIGHT = 56;

const NAV_ITEMS = [
    { label: 'Games', icon: <CasinoIcon />, to: paths.casino },
    { label: 'Home', icon: <HomeIcon />, to: paths.home },
    { label: 'In-Play', icon: <AccessTimeIcon />, to: '/sports/in-play' },
    { label: 'Sports', icon: <EmojiEventsIcon />, to: paths.sports },
    { label: 'Multi', icon: <PushPinIcon />, to: paths.live_sports },
    { label: 'Account', icon: <PersonIcon />, to: paths.user.profile }
];

// ----------------------------------------------------------------------

export default function SportsBottomNav() {
    const { pathname } = useLocation();

    // Active item follows the current route. /sports/market/* counts as Sports.
    const activeValue = (() => {
        if (pathname === '/sports/in-play') {
            return '/sports/in-play';
        }
        if (pathname === paths.live_sports) {
            return paths.live_sports;
        }
        if (pathname === paths.casino) {
            return paths.casino;
        }
        if (pathname === paths.user.profile) {
            return paths.user.profile;
        }
        if (pathname === paths.home) {
            return paths.home;
        }
        if (pathname.startsWith('/sports')) {
            return paths.sports;
        }
        return pathname;
    })();

    return (
        <Box
            sx={{
                position: 'fixed',
                bottom: 0,
                left: 0,
                right: 0,
                zIndex: (theme) => theme.zIndex.appBar + 1,
                bgcolor: '#14181F',
                borderTop: (theme) => `1px solid ${theme.palette.divider}`,
                pb: 'env(safe-area-inset-bottom)'
            }}
        >
            <BottomNavigation
                showLabels
                value={activeValue}
                sx={{
                    height: NAV_HEIGHT,
                    bgcolor: 'transparent',
                    '& .MuiBottomNavigationAction-root': {
                        color: 'rgba(255, 255, 255, 0.55)',
                        minWidth: 0,
                        px: 0.5
                    },
                    '& .MuiBottomNavigationAction-root.Mui-selected': {
                        color: '#FFC107'
                    },
                    '& .MuiBottomNavigationAction-label': {
                        fontSize: 11,
                        '&.Mui-selected': {
                            fontSize: 11,
                            fontWeight: 700
                        }
                    }
                }}
            >
                {NAV_ITEMS.map((item) => (
                    <BottomNavigationAction
                        key={item.label}
                        label={item.label}
                        icon={item.icon}
                        value={item.to}
                        component={NavLink}
                        to={item.to}
                    />
                ))}
            </BottomNavigation>
        </Box>
    );
}
