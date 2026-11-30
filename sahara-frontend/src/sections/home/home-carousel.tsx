// @mui
import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import ArrowRightIcon from '@mui/icons-material/ArrowRight';
// config
import { ASSETS_API } from 'src/config-global';
// auth
import { useAuthContext } from 'src/auth/hooks';
// components
import Image from 'src/components/image';
// import Carousel, { CarouselDots, CarouselArrows, useCarousel } from 'src/components/carousel';

import { useResponsive } from 'src/hooks/use-responsive';
import { useSportsContext } from '../casino/sportsbook';
// ----------------------------------------------------------------------

const HomeCarousel = () => {
    const isMobile = useResponsive('down', 'md');

    // const carousel = useCarousel({
    //     autoplay: true,
    //     ...CarouselDots({
    //         rounded: true,
    //         sx: {
    //             mt: {
    //                 xs: 1,
    //                 md: 3
    //             }
    //         }
    //     })
    // });

    const _carousels = !isMobile
        ? [`${ASSETS_API}/bg/home_banner.png`]
        : [`${ASSETS_API}/home/carousel/mobile/banner.png`];

    return (
        <Box
            sx={{
                mt: {
                    xs: -3,
                    lg: -5
                },
                position: 'relative',
                '& .component-image.MuiBox-root': {
                    width: '100%'
                }
            }}
        >
            {!isMobile
                ? _carousels.map((item) => <CarouselItem key={item} item={item} />)
                : _carousels.map((item) => <CarouselMobileItem key={item} item={item} />)}
        </Box>
    );
};

export default HomeCarousel;

// ----------------------------------------------------------------------

function CarouselItem({ item }: { item: string }) {
    const { setLogin } = useSportsContext();
    const { user } = useAuthContext();

    return (
        <Box>
            <Image
                alt={item}
                src={item}
                sx={{
                    borderRadius: 0,
                    '& img': { minHeight: 200, maxHeight: 480, objectFit: 'unset' }
                }}
            />
            <Box
                sx={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    justifyContent: 'center',
                    gap: 2,
                    position: 'absolute',
                    top: 30,
                    left: 50
                }}
                p={5}
            >
                <Stack direction="row" spacing={2}>
                    <Typography
                        variant="h1"
                        color="#D9B80B"
                        className="bannerBigText"
                        sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.75), 0 0 10px rgba(0, 0, 0, 0.75)' }}
                    >
                        LIVE
                    </Typography>
                    <Typography
                        variant="h1"
                        className="bannerBigText"
                        sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.75), 0 0 10px rgba(0, 0, 0, 0.75)' }}
                    >
                        CRICKET
                    </Typography>
                </Stack>

                <Stack>
                    <Typography
                        variant="h3"
                        className="bannerSmallText"
                        sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.7), 0 0 5px rgba(0, 0, 0, 0.7)' }}
                    >
                        Live scores and Match Odds on
                    </Typography>
                    <Typography
                        variant="h3"
                        className="bannerSmallText"
                        sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.7), 0 0 5px rgba(0, 0, 0, 0.7)' }}
                    >
                        the cricket exchange — demo credits only
                    </Typography>
                </Stack>
                {!user && (
                    <Stack direction="row" spacing={2}>
                        <Button
                            variant="contained"
                            size="large"
                            sx={{ height: 1, px: 2.5, borderRadius: 0.75, bgcolor: '#D9B80B', whiteSpace: 'nowrap' }}
                            onClick={() => {
                                setLogin('login');
                            }}
                        >
                            Log in
                        </Button>
                        {/* LOGIN-ONLY (2026-11-30): the "Sign up" button was removed —
                            public registration is disabled; accounts are created by an admin. */}
                    </Stack>
                )}
            </Box>
        </Box>
    );
}

function CarouselMobileItem({ item }: { item: string }) {
    const { setLogin } = useSportsContext();
    return (
        <Box mb={2}>
            <Image
                alt={item}
                src={item}
                sx={{
                    borderRadius: 0,
                    '& img': { minHeight: 136, maxHeight: 480, objectFit: 'unset' }
                }}
            />
            <Box
                sx={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    justifyContent: 'center',
                    gap: 1,
                    position: 'absolute',
                    top: 10,
                    left: 15
                }}
            >
                <Stack direction="row" spacing={1}>
                    <Typography
                        variant="h3"
                        color="#D9B80B"
                        sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.75), 0 0 10px rgba(0, 0, 0, 0.75)' }}
                    >
                        LIVE
                    </Typography>
                    <Typography
                        variant="h3"
                        sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.75), 0 0 10px rgba(0, 0, 0, 0.75)' }}
                    >
                        CRICKET
                    </Typography>
                </Stack>

                <Stack mt="-5px">
                    <Typography
                        fontSize="13px"
                        color="#FFFFFF"
                        fontWeight={500}
                        lineHeight="15.23px"
                    // sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.7), 0 0 5px rgba(0, 0, 0, 0.7)' }}
                    >
                        Live scores and Match Odds on
                    </Typography>
                    <Typography
                        fontSize="13px"
                        color="#FFFFFF"
                        fontWeight={500}
                        lineHeight="15.23px"
                    // sx={{ textShadow: '0 0 3px rgba(0, 0, 0, 0.7), 0 0 5px rgba(0, 0, 0, 0.7)' }}
                    >
                        the cricket exchange — demo credits only
                    </Typography>
                </Stack>

                <Stack direction="row" spacing={1}>
                    {/* LOGIN-ONLY (2026-11-30): the "Sign up" button was removed —
                        public registration is disabled; accounts are created by an admin. */}
                    <Button
                        variant="contained"
                        size="small"
                        sx={{
                            borderRadius: '3px',
                            bgcolor: 'transparent',
                            color: 'white',
                            whiteSpace: 'nowrap',
                            height: '25px'
                        }}
                        onClick={() => {
                            setLogin('login');
                        }}
                        endIcon={<ArrowRightIcon />}
                    >
                        Log in
                    </Button>
                </Stack>
            </Box>
        </Box>
    );
}
