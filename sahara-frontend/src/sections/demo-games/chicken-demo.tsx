// Chicken demo — step game (client-side, session demo credits only).
// Advance step by step: each safe step raises the multiplier, but every
// step carries a ~22% hazard chance. Cash out any time to keep the winnings.
import { useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
// demo credits
import { useDemoCredits } from './use-demo-credits';

// ----------------------------------------------------------------------

const STEPS = 10;
const HAZARD_CHANCE = 0.22;
const MULTIPLIERS = [1.25, 1.5, 1.9, 2.4, 3.0, 3.8, 4.8, 6.0, 7.5, 10];

type Phase = 'idle' | 'playing' | 'lost' | 'won';

export default function ChickenDemo() {
    const { credits, spend, earn, reset } = useDemoCredits();

    const [phase, setPhase] = useState<Phase>('idle');
    const [step, setStep] = useState(0);
    const [stake, setStake] = useState('100');
    const [stakePlaced, setStakePlaced] = useState(0);
    const [message, setMessage] = useState<string | null>(null);

    const stakeNumber = Math.floor(Number(stake)) || 0;
    const currentMult = step > 0 ? MULTIPLIERS[step - 1] : 1;

    const startRound = () => {
        if (stakeNumber <= 0) {
            setMessage('The stake must be a positive number of credits.');
            return;
        }
        if (!spend(stakeNumber)) {
            setMessage('Not enough session credits — reset your demo balance.');
            return;
        }
        setStakePlaced(stakeNumber);
        setStep(0);
        setMessage(null);
        setPhase('playing');
    };

    const nextStep = () => {
        if (phase !== 'playing') {
            return;
        }
        if (Math.random() < HAZARD_CHANCE) {
            setPhase('lost');
            setMessage(`Lost at step ${step + 1} — stake of ${stakePlaced} credits lost.`);
            return;
        }
        const next = step + 1;
        setStep(next);
        if (next >= STEPS) {
            const payout = Math.floor(stakePlaced * MULTIPLIERS[STEPS - 1]);
            earn(payout);
            setPhase('won');
            setMessage(
                `Well done! You crossed all ${STEPS} steps — you won ${payout.toLocaleString('en-US')} credits.`
            );
        }
    };

    const cashOut = () => {
        if (phase !== 'playing' || step === 0) {
            return;
        }
        const payout = Math.floor(stakePlaced * currentMult);
        earn(payout);
        setPhase('won');
        setMessage(
            `Cashed out after ${step} step${step > 1 ? 's' : ''} at ${currentMult}x — you won ${payout.toLocaleString('en-US')} credits.`
        );
    };

    const playing = phase === 'playing';

    return (
        <Card sx={{ bgcolor: 'background.paper', border: (theme) => `1px solid ${theme.palette.divider}` }}>
            <CardContent>
                <Stack spacing={2}>
                    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                        <Typography variant="h6" sx={{ fontWeight: 700 }}>
                            Chicken — Demo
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
                        Guide the chicken across, step by step. Each step raises the multiplier, but every step carries a ~22% risk. Cash out whenever you like.
                    </Typography>

                    <Stack direction="row" spacing={1} flexWrap="wrap">
                        {MULTIPLIERS.map((m, i) => {
                            const done = i < step;
                            const current = playing && i === step;
                            const lostHere = phase === 'lost' && i === step;
                            let stepBg = 'background.neutral';
                            if (lostHere) {
                                stepBg = 'error.main';
                            } else if (done) {
                                stepBg = 'success.main';
                            } else if (current) {
                                stepBg = 'primary.main';
                            }
                            return (
                                <Box
                                    key={m}
                                    sx={{
                                        px: 1.5,
                                        py: 1,
                                        borderRadius: 1,
                                        bgcolor: stepBg,
                                        color: done || current || lostHere ? '#fff' : 'text.primary',
                                        fontWeight: 700,
                                        fontSize: 13
                                    }}
                                >
                                    {lostHere ? '✕' : `${m}x`}
                                </Box>
                            );
                        })}
                    </Stack>

                    <Typography variant="body2">
                        {playing && (
                            <>
                                Step {step}/{STEPS} • Current multiplier: {' '}
                                <Typography component="span" variant="body2" sx={{ fontWeight: 700 }}>
                                    {currentMult}x
                                </Typography>{' '}
                                • Win if you cash out: {' '}
                                <Typography
                                    component="span"
                                    variant="body2"
                                    sx={{ fontWeight: 700, color: 'primary.main' }}
                                >
                                    {Math.floor(stakePlaced * currentMult).toLocaleString('en-US')}{' '}
                                    credits
                                </Typography>
                            </>
                        )}
                        {phase === 'idle' && 'Place your stake to start.'}
                        {phase === 'lost' && 'Round lost — place a new stake to play again.'}
                        {phase === 'won' && 'Round won — place a new stake to play again.'}
                    </Typography>

                    {phase === 'idle' || phase === 'lost' || phase === 'won' ? (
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
                            <Button variant="contained" onClick={startRound}>
                                Place bet
                            </Button>
                        </Stack>
                    ) : (
                        <Stack direction="row" spacing={1} flexWrap="wrap">
                            <Button variant="contained" onClick={nextStep}>
                                Advance
                            </Button>
                            <Button
                                variant="contained"
                                color="success"
                                onClick={cashOut}
                                disabled={step === 0}
                            >
                                Cash out ({currentMult}x)
                            </Button>
                        </Stack>
                    )}

                    {message && (
                        <Alert
                            severity={phase === 'lost' ? 'error' : 'success'}
                            onClose={() => setMessage(null)}
                        >
                            {message}
                        </Alert>
                    )}

                    <Typography variant="caption" color="text.secondary">
                        100% in-browser demo game: every step is random, session credits are stored in your browser only and are not your account balance. No real money.
                    </Typography>
                </Stack>
            </CardContent>
        </Card>
    );
}
