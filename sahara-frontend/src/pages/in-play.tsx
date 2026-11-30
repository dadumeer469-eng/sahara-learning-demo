import { Helmet } from 'react-helmet-async';
// @mui
import Box from '@mui/material/Box';
// layouts
import SportsBottomNav from 'src/layouts/main/sports-bottom-nav';
// sections
import InPlayList from 'src/sections/sports/view/in-play-list';

// ----------------------------------------------------------------------

export default function InPlayPage() {
    return (
        <>
            <Helmet>
                <title> In-Play: Sahara Cricket Exchange - learning demo (virtual credits) </title>
            </Helmet>

            <Box sx={{ pb: 'calc(56px + env(safe-area-inset-bottom) + 16px)' }}>
                <InPlayList />
            </Box>

            <SportsBottomNav />
        </>
    );
}
