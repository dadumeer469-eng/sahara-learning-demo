// Honest notice shown when a provider casino game cannot be launched.
// Real provider games need a commercial contract + operator credentials —
// none is connected in this learning demo, so the launch endpoint only
// returns a demo notice. Links to the built-in demo games instead.
import { Link as RouterLink } from 'react-router-dom';
// @mui
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';

// ----------------------------------------------------------------------

export default function DemoNotice({ gameName }: { gameName?: string }) {
    return (
        <Card sx={{ bgcolor: 'background.paper', border: (theme) => `1px solid ${theme.palette.divider}` }}>
            <CardContent>
                <Stack spacing={2}>
                    <Typography variant="h6" sx={{ fontWeight: 700 }}>
                        {gameName ? `${gameName} — non disponible en démo` : 'Jeu non disponible en démo'}
                    </Typography>
                    <Alert severity="info">
                        Ce jeu vient d&apos;un fournisseur (Pragmatic Play, Evolution, Riseup…)
                        qui n&apos;est pas connecté à cette démo d&apos;apprentissage. Les vrais
                        jeux fournisseurs demandent un contrat commercial et un compte opérateur —
                        aucun n&apos;est branché ici, et aucun argent réel n&apos;est en jeu.
                    </Alert>
                    <Typography variant="body2" color="text.secondary">
                        En attendant, essayez nos jeux démo intégrés (crédits virtuels, 100 %
                        navigateur) ou pariez sur les matchs réels :
                    </Typography>
                    <Stack direction="row" spacing={1} flexWrap="wrap">
                        <Button variant="contained" component={RouterLink} to="/aviator">
                            Aviator démo
                        </Button>
                        <Button variant="contained" component={RouterLink} to="/chicken">
                            Chicken démo
                        </Button>
                        <Button variant="contained" component={RouterLink} to="/racing">
                            Course démo
                        </Button>
                        <Button variant="contained" component={RouterLink} to="/turbogame">
                            Turbo démo
                        </Button>
                        <Button variant="outlined" component={RouterLink} to="/sports">
                            Sports — matchs en direct
                        </Button>
                    </Stack>
                </Stack>
            </CardContent>
        </Card>
    );
}
