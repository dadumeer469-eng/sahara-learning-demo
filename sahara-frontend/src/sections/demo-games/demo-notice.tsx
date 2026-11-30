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
                        {gameName ? `${gameName} — not available in demo` : 'Game not available in demo'}
                    </Typography>
                    <Alert severity="info">
                        This game comes from a provider (Pragmatic Play, Evolution, Riseup…) that is not connected to this learning demo. Real provider games require a commercial contract and an operator account — none is connected here, and no real money is involved.
                    </Alert>
                    <Typography variant="body2" color="text.secondary">
                        Meanwhile, try our built-in demo games (virtual credits, 100% in-browser) or bet on real matches:
                    </Typography>
                    <Stack direction="row" spacing={1} flexWrap="wrap">
                        <Button variant="contained" component={RouterLink} to="/aviator">
                            Aviator demo
                        </Button>
                        <Button variant="contained" component={RouterLink} to="/chicken">
                            Chicken demo
                        </Button>
                        <Button variant="contained" component={RouterLink} to="/racing">
                            Racing demo
                        </Button>
                        <Button variant="contained" component={RouterLink} to="/turbogame">
                            Turbo demo
                        </Button>
                        <Button variant="outlined" component={RouterLink} to="/sports">
                            Sports — live matches
                        </Button>
                    </Stack>
                </Stack>
            </CardContent>
        </Card>
    );
}
