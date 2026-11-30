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
                        Démo d&apos;apprentissage : aucun flux e-sport réel n&apos;est connecté
                        pour le moment. Les matchs de cricket réels sont disponibles sur la page
                        Sports.
                    </Alert>
                    <Button variant="contained" component={RouterLink} to={paths.sports}>
                        Voir les matchs en direct
                    </Button>
                </Stack>
            </Container>
        </>
    );
}
