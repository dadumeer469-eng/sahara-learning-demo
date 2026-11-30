// @mui
import Box from '@mui/material/Box';

import Typography from '@mui/material/Typography';

// config
import { ASSETS_API } from 'src/config-global';

import './view/style.css';

// ----------------------------------------------------------------------

const _carousels = [`${ASSETS_API}/bg/bg_italinlottery.png`];

const LiveCasinoCarousel = () => (
    <>
        <Box component="img" src={_carousels[0]} />
        <Box sx={{ bgcolor: 'white', p: 4 }}>
            <Box>
                <Typography
                    sx={{ color: 'black', border: '10px solid #034b91', borderRadius: 7, p: 4 }}
                >{`Home page: Welcome to the captivating world of 10eLotto! Explore the Italian tradition of games of chance with us and experience the magic of this unique experience. 10eLotto is not just a game, it's a fascinating ritual that has captured the imagination of Italians for years. Discover the tradition and luck surrounding this extraordinary game.
                        Who We Are: We are passionate about 10eLotto and want to share with you our enthusiasm for this game, which has deep roots in Italian culture. Our mission is to offer an immersive gaming experience, celebrating tradition and the chance to win big prizes.
                        The 10eLotto Tradition: 10eLotto is more than just a game: it is an integral part of popular Italian tradition. With daily draws and the chance to win even without guessing all the numbers, this game embodies the hope and luck that Italians seek in their daily lives. For generations, 10eLotto has been a way to dream big and dare a little more.
                        Why Play With Us:
                        Choose our platform for an unmatched gaming experience. We offer a safe and reliable environment to enjoy the excitement of 10eLotto. With captivating graphics, real-time draws and enticing prizes, we are here to make your journey through the world of 10eLotto unforgettable.
                        Dream Big with 10eLotto:
                        10eLotto is more than a game of chance, it's a chance to make your dreams come true. Join us and dive into popular Italian tradition, where luck smiles on those who dare to play. With 10eLotto, every draw is an opportunity to change your destiny. Play with us and start your journey to fortune today!`}</Typography>
            </Box>
        </Box>
    </>
);

export default LiveCasinoCarousel;
