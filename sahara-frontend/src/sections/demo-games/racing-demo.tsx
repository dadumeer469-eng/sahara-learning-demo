// Racing demo — pick-a-racer game (client-side, session demo credits only).
// Choose a racer, place your stake, watch the race. Winner pays stake x odds.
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
// demo credits
import { useDemoCredits } from './use-demo-credits';

// ----------------------------------------------------------------------

type Racer = {
    name: string;
    odds: number;
    color: 'primary' | 'secondary' | 'success' | 'warning';
};

const RACERS: Racer[] = [
    { name: 'Éclair', odds: 2.0, color: 'primary' },
    { name: 'Comète', odds: 3.0, color: 'secondary' },
    { name: 'Foudre', odds: 4.5, color: 'success' },
    { name: 'Tonnerre', odds: 7.0, color: 'warning' }
];

type Phase = 'idle' | 'racing' | 'done';

export default function RacingDemo() {
    const { credits, spend, earn, reset } = useDemoCredits();

    const [phase, setPhase] = useState<Phase>('idle');
    const [picked, setPicked] = useState(0);
    const [stake, setStake] = useState('100');
    const [stakePlaced, setStakePlaced] = useState(0);
    const [progress, setProgress] = useState<number[]>(RACERS.map(() => 0));
    const [winner, setWinner] = useState<number | null>(null);
    const [message, setMessage] = useState<string | null>(null);

    const pickedRef = useRef(0);
    const stakeRef = useRef(0);

    const stakeNumber = Math.floor(Number(stake)) || 0;

    useEffect(() => {
        if (phase !== 'racing') {
            return undefined;
        }
        const timer = setInterval(() => {
            setProgress((prev) => {
                const next = prev.map((p) => Math.min(100, p + Math.random() * 4));
                const winIndex = next.findIndex((p) => p >= 100);
                if (winIndex >= 0) {
                    setWinner(winIndex);
                    setPhase('done');
                    if (winIndex === pickedRef.current) {
                        const payout = Math.floor(stakeRef.current * RACERS[winIndex].odds);
                        earn(payout);
                        setMessage(
                            `${RACERS[winIndex].name} gagne ! Vous gagnez ${payout.toLocaleString('fr-FR')} crédits.`
                        );
                    } else {
                        setMessage(
                            `${RACERS[winIndex].name} gagne — votre mise de ${stakeRef.current} crédits est perdue.`
                        );
                    }
                }
                return next;
            });
        }, 100);
        return () => clearInterval(timer);
    }, [phase, earn]);

    const startRace = () => {
        if (stakeNumber <= 0) {
            setMessage('La mise doit être un nombre positif de crédits.');
            return;
        }
        if (!spend(stakeNumber)) {
            setMessage('Crédits de session insuffisants — réinitialisez votre solde démo.');
            return;
        }
        pickedRef.current = picked;
        stakeRef.current = stakeNumber;
        setStakePlaced(stakeNumber);
        setProgress(RACERS.map(() => 0));
        setWinner(null);
        setMessage(null);
        setPhase('racing');
    };

    const racing = phase === 'racing';
    const won = phase === 'done' && winner === picked;

    return (
        <Card sx={{ bgcolor: 'background.paper', border: (theme) => `1px solid ${theme.palette.divider}` }}>
            <CardContent>
                <Stack spacing={2}>
                    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                        <Typography variant="h6" sx={{ fontWeight: 700 }}>
                            Course — Démo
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
                        Choisissez votre coureur et misez. Le premier à 100 % gagne et paie mise
                        × cote.
                    </Typography>

                    <Stack spacing={1.5}>
                        {RACERS.map((racer, i) => (
                            <Stack key={racer.name} spacing={0.5}>
                                <Stack direction="row" spacing={1} alignItems="center">
                                    <Button
                                        size="small"
                                        variant={picked === i ? 'contained' : 'outlined'}
                                        color={racer.color}
                                        disabled={racing}
                                        onClick={() => setPicked(i)}
                                        sx={{ minWidth: 120 }}
                                    >
                                        {racer.name} • {racer.odds.toFixed(1)}
                                    </Button>
                                    <Typography variant="body2" color="text.secondary">
                                        {Math.floor(progress[i])} %
                                    </Typography>
                                    {winner === i && (
                                        <Chip
                                            label="Gagnant"
                                            size="small"
                                            color="success"
                                            sx={{ fontWeight: 700 }}
                                        />
                                    )}
                                </Stack>
                                <LinearProgress
                                    variant="determinate"
                                    value={progress[i]}
                                    color={racer.color}
                                />
                            </Stack>
                        ))}
                    </Stack>

                    {phase === 'idle' || phase === 'done' ? (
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
                            <Button variant="contained" onClick={startRace}>
                                {phase === 'done' ? 'Rejouer' : 'Lancer la course'}
                            </Button>
                            <Typography variant="body2" color="text.secondary">
                                Votre choix : {RACERS[picked].name} @ {RACERS[picked].odds.toFixed(1)}
                                {stakeNumber > 0 &&
                                    ` • Gain potentiel : ${Math.floor(
                                        stakeNumber * RACERS[picked].odds
                                    ).toLocaleString('fr-FR')} crédits`}
                            </Typography>
                        </Stack>
                    ) : (
                        <Typography variant="body2">
                            Course en cours… mise : {stakePlaced} crédits sur {RACERS[picked].name}.
                        </Typography>
                    )}

                    {message && (
                        <Alert severity={won ? 'success' : 'info'} onClose={() => setMessage(null)}>
                            {message}
                        </Alert>
                    )}

                    <Typography variant="caption" color="text.secondary">
                        Jeu démo 100 % côté navigateur : la course est aléatoire, les crédits de
                        session sont stockés dans votre navigateur uniquement et ne sont pas votre
                        solde de compte. Aucun argent réel.
                    </Typography>
                </Stack>
            </CardContent>
        </Card>
    );
}
