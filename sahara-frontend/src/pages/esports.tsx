import { Helmet } from 'react-helmet-async';
import { Link as RouterLink } from 'react-router-dom';
// @mui
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Container from '@mui/material/Container';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
// routes
import { paths } from 'src/routes/paths';

// ----------------------------------------------------------------------

// NOTE: the old e-sports view was a third-party sportsbook iframe that
// never showed this demo backend's real matches. Until a real e-sports
// feed exists, this page shows an honest demo notice instead of a blank
// page — no fake e-sports data is invented.
export default function UserProfilePage() {
    return (
        <>
            <Helmet>
                <title> E-Sports: Betgold216 Sports betting and online casino </title>
            </Helmet>

            <Container maxWidth="md" sx={{ py: 6 }}>
                <Stack spacing={3} alignItems="flex-start">
                    <Typography variant="h4" sx={{ fontWeight: 700 }}>
                        E-Sports
                    </Typography>
                    <Alert severity="info" sx={{ width: 1 }}>
                        Learning demo: no real e-sports feed is connected yet. Real cricket matches are available on the Sports page.
                    </Alert>
                    <Button variant="contained" component={RouterLink} to={paths.sports}>
                        See the live matches
                    </Button>
                </Stack>
            </Container>
        </>
    );
}
