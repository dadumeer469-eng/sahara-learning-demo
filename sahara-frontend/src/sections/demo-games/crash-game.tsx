// Shared crash-game engine used by the Aviator and Turbo demo games.
// Client-side only, random crash point, session demo credits — no provider,
// no real money. The multiplier grows every tick until it hits the
// pre-drawn crash point; cash out any time before the crash to win
// stake x multiplier.
import { useEffect, useRef, useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import LinearProgress from '@mui/material/LinearProgress';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
// icons
import FlightTakeoffIcon from '@mui/icons-material/FlightTakeoff';
// demo credits
import { useDemoCredits } from './use-demo-credits';

// ----------------------------------------------------------------------

type CrashGameProps = {
    title: string;
    subtitle: string;
    /** ms between multiplier ticks */
    tickMs: number;
    /** multiplier growth per tick, e.g. 1.015 */
    growth: number;
    /** mean of (crashAt - 1); lower = crashes earlier on average */
    crashScale: number;
    /** max multiplier shown on the progress bar */
    maxMult: number;
};

type Phase = 'idle' | 'flying' | 'crashed' | 'cashedOut';

function drawCrashPoint(crashScale: number): number {
    const u = Math.random();
    const crash = 1 + -Math.log(1 - u) * crashScale;
    return Math.min(30, Math.round(crash * 100) / 100);
}

export default function CrashGame({ title, subtitle, tickMs, growth, crashScale, maxMult }: CrashGameProps) {
    const { credits, spend, earn, reset } = useDemoCredits();

    const [phase, setPhase] = useState<Phase>('idle');
    const [mult, setMult] = useState(1);
    const [stake, setStake] = useState('100');
    const [stakePlaced, setStakePlaced] = useState(0);
    const [history, setHistory] = useState<number[]>([]);
    const [message, setMessage] = useState<string | null>(null);

    const crashAtRef = useRef(1);
    const phaseRef = useRef<Phase>('idle');
    const stakeRef = useRef(0);

    const stakeNumber = Math.floor(Number(stake)) || 0;

    useEffect(() => {
        phaseRef.current = phase;
    }, [phase]);

    useEffect(() => {
        if (phase !== 'flying') {
            return undefined;
        }
        const timer = setInterval(() => {
            setMult((prev) => {
                const next = Math.round(prev * growth * 100) / 100;
                if (next >= crashAtRef.current) {
                    setHistory((h) => [crashAtRef.current, ...h].slice(0, 8));
                    setPhase('crashed');
                    setMessage(
                        `Crash à ${crashAtRef.current.toFixed(2)}x — mise de ${stakeRef.current} crédits perdue.`
                    );
                    return crashAtRef.current;
                }
                return next;
            });
        }, tickMs);
        return () => clearInterval(timer);
    }, [phase, growth, tickMs]);

    const startRound = () => {
        if (stakeNumber <= 0) {
            setMessage('La mise doit être un nombre positif de crédits.');
            return;
        }
        if (!spend(stakeNumber)) {
            setMessage('Crédits de session insuffisants — réinitialisez votre solde démo.');
            return;
        }
        stakeRef.current = stakeNumber;
        setStakePlaced(stakeNumber);
        crashAtRef.current = drawCrashPoint(crashScale);
        setMult(1);
        setMessage(null);
        setPhase('flying');
    };

    const cashOut = () => {
        if (phaseRef.current !== 'flying') {
            return;
        }
        const payout = Math.floor(stakeRef.current * mult * 100) / 100;
        earn(payout);
        setHistory((h) => [mult, ...h].slice(0, 8));
        setPhase('cashedOut');
        setMessage(`Encaissé à ${mult.toFixed(2)}x — gain de ${payout.toLocaleString('fr-FR')} crédits.`);
    };

    const flying = phase === 'flying';
    const crashed = phase === 'crashed';
    let multColor = 'text.primary';
    if (crashed) {
        multColor = 'error.main';
    } else if (flying) {
        multColor = 'success.main';
    }

    return (
        <Card sx={{ bgcolor: 'background.paper', border: (theme) => `1px solid ${theme.palette.divider}` }}>
            <CardContent>
                <Stack spacing={2}>
                    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                        <FlightTakeoffIcon color="primary" />
                        <Typography variant="h6" sx={{ fontWeight: 700 }}>
                            {title}
                        </Typography>
                        <Chip label="Démo" color="info" size="small" variant="outlined" />
                        <Box sx={{ flexGrow: 1 }} />
                        <Typography variant="body2" color="text.secondary">
                            Crédits de session :{' '}
                            <Typography component="span" variant="body2" sx={{ fontWeight: 700 }}>
                                {credits.toLocaleString('fr-FR')}
                            </Typography>
                        </Typography>
                        <Button size="small" onClick={reset}>
                            Réinitialiser
                        </Button>
                    </Stack>

                    <Typography variant="body2" color="text.secondary">
                        {subtitle}
                    </Typography>

                    <Box
                        sx={{
                            py: 4,
                            borderRadius: 1,
                            bgcolor: 'background.neutral',
                            textAlign: 'center'
                        }}
                    >
                        <Typography
                            variant="h2"
                            sx={{
                                fontWeight: 800,
                                color: multColor
                            }}
                        >
                            {mult.toFixed(2)}x
                        </Typography>
                        <Typography variant="body2" color="text.secondary">
                            {flying && 'En vol — encaissez avant le crash !'}
                            {crashed && 'Crash !'}
                            {phase === 'cashedOut' && 'Encaissé — bien joué !'}
                            {phase === 'idle' && 'Placez votre mise pour décoller.'}
                        </Typography>
                        <Box sx={{ px: 4, pt: 2 }}>
                            <LinearProgress
                                variant="determinate"
                                value={Math.min(100, (mult / maxMult) * 100)}
                                color={crashed ? 'error' : 'success'}
                            />
                        </Box>
                    </Box>

                    {history.length > 0 && (
                        <Stack direction="row" spacing={1} flexWrap="wrap" alignItems="center">
                            <Typography variant="caption" color="text.secondary">
                                Derniers crashs :
                            </Typography>
                            {history.map((h, i) => (
                                <Chip
                                    // eslint-disable-next-line react/no-array-index-key
                                    key={`${h}-${i}`}
                                    label={`${h.toFixed(2)}x`}
                                    size="small"
                                    color={h >= 2 ? 'success' : 'default'}
                                />
                            ))}
                        </Stack>
                    )}

                    {phase === 'idle' || crashed || phase === 'cashedOut' ? (
                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                            <TextField
                                label="Mise (crédits)"
                                type="number"
                                size="small"
                                value={stake}
                                onChange={(e) => setStake(e.target.value)}
                                inputProps={{ min: 1, step: 1 }}
                                sx={{ width: 160 }}
                            />
                            {[100, 500, 1000].map((q) => (
                                <Button
                                    key={q}
                                    size="small"
                                    variant={stakeNumber === q ? 'contained' : 'outlined'}
                                    onClick={() => setStake(String(q))}
                                >
                                    {q}
                                </Button>
                            ))}
                            <Button variant="contained" onClick={startRound}>
                                Placer le pari
                            </Button>
                        </Stack>
                    ) : (
                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                            <Typography variant="body2">
                                Mise : {stakePlaced} crédits • Gain potentiel :{' '}
                                <Typography component="span" variant="body2" sx={{ fontWeight: 700 }}>
                                    {Math.floor(stakePlaced * mult).toLocaleString('fr-FR')} crédits
                                </Typography>
                            </Typography>
                            <Button variant="contained" color="success" onClick={cashOut}>
                                Encaisser ({mult.toFixed(2)}x)
                            </Button>
                        </Stack>
                    )}

                    {message && (
                        <Alert severity={crashed ? 'error' : 'success'} onClose={() => setMessage(null)}>
                            {message}
                        </Alert>
                    )}

                    <Typography variant="caption" color="text.secondary">
                        Jeu démo 100 % côté navigateur : le point de crash est aléatoire, les
                        crédits de session sont stockés dans votre navigateur uniquement et ne
                        sont pas votre solde de compte. Aucun argent réel.
                    </Typography>
                </Stack>
            </CardContent>
        </Card>
    );
}
