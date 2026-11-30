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
    { name: 'Lightning', odds: 2.0, color: 'primary' },
    { name: 'Comet', odds: 3.0, color: 'secondary' },
    { name: 'Bolt', odds: 4.5, color: 'success' },
    { name: 'Thunder', odds: 7.0, color: 'warning' }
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
                            `${RACERS[winIndex].name} wins! You win ${payout.toLocaleString('en-US')} credits.`
                        );
                    } else {
                        setMessage(
                            `${RACERS[winIndex].name} wins — your stake of ${stakeRef.current} credits is lost.`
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
            setMessage('The stake must be a positive number of credits.');
            return;
        }
        if (!spend(stakeNumber)) {
            setMessage('Not enough session credits — reset your demo balance.');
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
                            Racing — Demo
                        </Typography>
                        <Chip label="Demo" color="info" size="small" variant="outlined" />
                        <Box sx={{ flexGrow: 1 }} />
                        <Typography variant="body2" color="text.secondary">
                            Session credits: {' '}
                            <Typography component="span" variant="body2" sx={{ fontWeight: 700 }}>
                                {credits.toLocaleString('en-US')}
                            </Typography>
                        </Typography>
                        <Button size="small" onClick={reset}>
                            Reset
                        </Button>
                    </Stack>

                    <Typography variant="body2" color="text.secondary">
                        Pick your racer and place your stake. The first to 100% wins and pays stake × odds.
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
                                            label="Winner"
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
                                label="Stake (credits)"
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
                                {phase === 'done' ? 'Play again' : 'Start the race'}
                            </Button>
                            <Typography variant="body2" color="text.secondary">
                                Your pick: {RACERS[picked].name} @ {RACERS[picked].odds.toFixed(1)}
                                {stakeNumber > 0 &&
                                    ` • Potential win: ${Math.floor(
                                        stakeNumber * RACERS[picked].odds
                                    ).toLocaleString('en-US')} credits`}
                            </Typography>
                        </Stack>
                    ) : (
                        <Typography variant="body2">
                            Race in progress… stake: {stakePlaced} credits on {RACERS[picked].name}.
                        </Typography>
                    )}

                    {message && (
                        <Alert severity={won ? 'success' : 'info'} onClose={() => setMessage(null)}>
                            {message}
                        </Alert>
                    )}

                    <Typography variant="caption" color="text.secondary">
                        100% in-browser demo game: the race is random, session credits are stored in your browser only and are not your account balance. No real money.
                    </Typography>
                </Stack>
            </CardContent>
        </Card>
    );
}
