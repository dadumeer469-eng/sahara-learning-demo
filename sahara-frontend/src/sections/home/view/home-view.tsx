// @mui
import Container from '@mui/material/Container';
// components
import { useSettingsContext } from 'src/components/settings';

import HomeCarousel from '../home-carousel';
import HomeLiveStrip from './home-live-strip';
import HomeUpcoming from './home-upcoming';

// ----------------------------------------------------------------------

// CRICKET-ONLY (2026-11-30): the casino / games sections (HomeNav provider
// carousel, CardGallery, CasnioGame, CardGame, LiveGame) are hidden from
// the home page. The component files still exist under src/sections/home/
// and are simply not rendered here, so this is reversible.
export default function HomeView() {
    const settings = useSettingsContext();

    return (
        <Container maxWidth={settings.themeStretch ? false : 'xl'} sx={{ mt: 2 }}>
            <HomeCarousel />
            <HomeLiveStrip />
            <HomeUpcoming />
        </Container>
    );
}
