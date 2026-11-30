// Admin panel for the Sahara learning demo — REAL data from the demo
// backend SQLite DB via the /admin/* endpoints (admin JWT required).
// DEMO ONLY: virtual play credits, no real money, no payments.
// The backend enforces the admin role server-side (users.role = 'admin');
// this page only decides what to show — a non-admin token gets 403.
import { useCallback, useEffect, useRef, useState } from 'react';
// @mui
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Container from '@mui/material/Container';
import Divider from '@mui/material/Divider';
import Grid from '@mui/material/Grid';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
// utils
import axios, { endpoints } from 'src/utils/axios';
// auth
import { useAuthContext } from 'src/auth/hooks';

// ----------------------------------------------------------------------

type AdminStats = {
    users: number;
    openBets: number;
    settledBets: number;
    totalStaked: number;
    totalTopup: number;
    totalBalance: number;
    events: { live: number; upcoming: number; finished: number };
    poller: {
        running: boolean;
        lastOkAt?: string | null;
        lastCounts?: { matches?: number; upserted?: number; settled?: number };
        pollMs?: number;
        source?: string;
    };
};

type AdminUser = {
    id: string;
    email: string;
    username: string;
    balance: number;
    role: string;
    createdAt: string;
};

type AdminBet = {
    id: string;
    eventId: string;
    eventLabel: string;
    league?: string | null;
    userEmail?: string | null;
    market: string;
    selection: string;
    odds: number;
    stake: number;
    potentialReturn: number;
    status: string;
    createdAt: string;
    settledAt?: string | null;
};

type AdminTxn = {
    id: string;
    type: string;
    amount: number;
    balanceAfter: number;
    note?: string | null;
    userEmail?: string | null;
    createdAt: string;
};

type LiveData = {
    live?: { id: string; home: string; away: string; statusText?: string } | null;
    id?: string;
    home?: string;
    away?: string;
    statusText?: string;
};

const REFRESH_MS = 30000;

function formatDateTime(iso: string): string {
    try {
        return new Date(iso).toLocaleString('fr-FR', {
            day: '2-digit',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch {
        return iso;
    }
}

function formatCredits(n: number): string {
    return `${Number(n || 0).toLocaleString('fr-FR')} crédits`;
}

function errorMessage(error: unknown): string {
    if (error && typeof error === 'object' && 'error' in (error as Record<string, unknown>)) {
        return String((error as Record<string, unknown>).error);
    }
    if (typeof error === 'string') {
        return error;
    }
    if (error instanceof Error) {
        return error.message;
    }
    return 'Une erreur est survenue.';
}

function betStatusLabel(status: string): string {
    if (status === 'open') return 'Ouvert';
    if (status === 'won') return 'Gagné';
    if (status === 'lost') return 'Perdu';
    return status;
}

function betStatusColor(status: string): 'primary' | 'success' | 'default' {
    if (status === 'open') return 'primary';
    if (status === 'won') return 'success';
    return 'default';
}

// ----------------------------------------------------------------------

export default function AdminDashboard() {
    const { user, authenticated, loading, login, logout } = useAuthContext();

    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [loginBusy, setLoginBusy] = useState(false);
    const [loginError, setLoginError] = useState<string | null>(null);

    const [stats, setStats] = useState<AdminStats | null>(null);
    const [users, setUsers] = useState<AdminUser[]>([]);
    const [bets, setBets] = useState<AdminBet[]>([]);
    const [txns, setTxns] = useState<AdminTxn[]>([]);
    const [live, setLive] = useState<LiveData | null>(null);
    const [dataLoading, setDataLoading] = useState(false);
    const [dataError, setDataError] = useState<string | null>(null);
    const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

    const [topupAmounts, setTopupAmounts] = useState<Record<string, string>>({});
    const [topupBusy, setTopupBusy] = useState<string | null>(null);
    const [topupMsg, setTopupMsg] = useState<string | null>(null);

    const mountedRef = useRef(true);

    const isAdmin = authenticated && user?.role === 'admin';

    const loadData = useCallback(async (showSpinner: boolean) => {
        if (showSpinner) {
            setDataLoading(true);
        }
        setDataError(null);
        try {
            const [statsRes, usersRes, betsRes, txnsRes, liveRes] = await Promise.all([
                axios.get(endpoints.admin.stats),
                axios.get(endpoints.admin.users),
                axios.get(endpoints.admin.bets),
                axios.get(endpoints.admin.transactions),
                axios.get(endpoints.sports.live)
            ]);
            if (!mountedRef.current) return;
            setStats(statsRes.data);
            setUsers(Array.isArray(usersRes.data) ? usersRes.data : []);
            setBets(Array.isArray(betsRes.data) ? betsRes.data : []);
            setTxns(Array.isArray(txnsRes.data) ? txnsRes.data : []);
            setLive(liveRes.data);
            setLastUpdated(new Date());
        } catch (error) {
            if (!mountedRef.current) return;
            setDataError(errorMessage(error));
        } finally {
            if (mountedRef.current) {
                setDataLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        if (isAdmin) {
            loadData(true);
            const timer = setInterval(() => loadData(false), REFRESH_MS);
            return () => {
                mountedRef.current = false;
                clearInterval(timer);
            };
        }
        return () => {
            mountedRef.current = false;
        };
    }, [isAdmin, loadData]);

    const handleLogin = async () => {
        setLoginError(null);
        setLoginBusy(true);
        try {
            await login(email.trim(), password);
        } catch (error) {
            setLoginError(errorMessage(error));
        } finally {
            setLoginBusy(false);
        }
    };

    const handleTopup = async (target: AdminUser) => {
        const amount = Math.floor(Number(topupAmounts[target.id] || 0));
        if (!amount || amount <= 0 || amount > 100000) {
            setTopupMsg('Montant invalide — entre 1 et 100 000 crédits.');
            return;
        }
        setTopupBusy(target.id);
        setTopupMsg(null);
        try {
            const res = await axios.post(endpoints.admin.topup, { userId: target.id, amount });
            const newBalance = res.data?.balance;
            setUsers((prev) =>
                prev.map((u) => (u.id === target.id ? { ...u, balance: newBalance } : u))
            );
            setTopupAmounts((prev) => ({ ...prev, [target.id]: '' }));
            setTopupMsg(`${formatCredits(amount)} crédités à ${target.email} — nouveau solde : ${formatCredits(newBalance)}.`);
            loadData(false);
        } catch (error) {
            setTopupMsg(errorMessage(error));
        } finally {
            setTopupBusy(null);
        }
    };

    // ------------------------------------------------------------------
    // Login gate
    // ------------------------------------------------------------------

    if (loading) {
        return (
            <Container sx={{ py: 6, textAlign: 'center' }}>
                <CircularProgress />
            </Container>
        );
    }

    if (!authenticated) {
        return (
            <Container maxWidth="sm" sx={{ py: 6 }}>
                <Card>
                    <CardContent>
                        <Stack spacing={2}>
                            <Typography variant="h4">Panneau d&apos;administration</Typography>
                            <Typography variant="body2" color="text.secondary">
                                Connectez-vous avec un compte administrateur pour voir les utilisateurs, les
                                paris et les transactions de la démo.
                            </Typography>
                            <Alert severity="info">
                                Démo uniquement — crédits virtuels, aucun argent réel, aucun paiement.
                            </Alert>
                            {loginError && <Alert severity="error">{loginError}</Alert>}
                            <TextField
                                label="E-mail"
                                type="email"
                                value={email}
                                onChange={(e) => setEmail(e.target.value)}
                                fullWidth
                            />
                            <TextField
                                label="Mot de passe"
                                type="password"
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter') handleLogin();
                                }}
                                fullWidth
                            />
                            <Button
                                variant="contained"
                                size="large"
                                disabled={loginBusy || !email.trim() || !password}
                                onClick={handleLogin}
                            >
                                {loginBusy ? 'Connexion…' : 'Se connecter'}
                            </Button>
                        </Stack>
                    </CardContent>
                </Card>
            </Container>
        );
    }

    if (!isAdmin) {
        return (
            <Container maxWidth="sm" sx={{ py: 6 }}>
                <Card>
                    <CardContent>
                        <Stack spacing={2}>
                            <Typography variant="h4">Accès refusé</Typography>
                            <Alert severity="warning">
                                Ce compte ({String(user?.email || '')}) n&apos;est pas administrateur. Seul un
                                compte administrateur peut voir ce panneau.
                            </Alert>
                            <Box sx={{ display: 'flex', gap: 1 }}>
                                <Button variant="contained" href="/">
                                    Retour à l&apos;accueil
                                </Button>
                                <Button variant="outlined" onClick={() => logout()}>
                                    Se déconnecter
                                </Button>
                            </Box>
                        </Stack>
                    </CardContent>
                </Card>
            </Container>
        );
    }

    // ------------------------------------------------------------------
    // Dashboard (admin only — data comes from GET /admin/*)
    // ------------------------------------------------------------------

    const liveMatch = live && (live.live || (live.id ? live : null));

    const statCards = stats
        ? [
              { label: 'Utilisateurs inscrits', value: String(stats.users) },
              { label: 'Paris ouverts', value: String(stats.openBets) },
              { label: 'Paris réglés', value: String(stats.settledBets) },
              { label: 'Volume misé', value: formatCredits(stats.totalStaked) },
              { label: 'Crédits en circulation', value: formatCredits(stats.totalBalance) },
              { label: 'Crédits offerts (top-up)', value: formatCredits(stats.totalTopup) }
          ]
        : [];

    return (
        <Container sx={{ py: 4 }}>
            <Stack spacing={3}>
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
                    <Typography variant="h4">Panneau d&apos;administration</Typography>
                    <Stack direction="row" spacing={1} alignItems="center">
                        {lastUpdated && (
                            <Typography variant="caption" color="text.secondary">
                                Mis à jour à {lastUpdated.toLocaleTimeString('fr-FR')}
                            </Typography>
                        )}
                        <Button variant="outlined" size="small" onClick={() => loadData(true)} disabled={dataLoading}>
                            Actualiser
                        </Button>
                        <Button variant="outlined" size="small" onClick={() => logout()}>
                            Se déconnecter
                        </Button>
                    </Stack>
                </Box>

                <Alert severity="info">
                    Démo uniquement — tous les soldes sont des crédits virtuels. Aucun argent réel, aucun
                    paiement, aucun retrait. Connecté en tant que {String(user?.email || '')} (administrateur).
                </Alert>

                {dataError && <Alert severity="error">{dataError}</Alert>}
                {topupMsg && <Alert severity="success">{topupMsg}</Alert>}

                {dataLoading && !stats ? (
                    <Box sx={{ textAlign: 'center', py: 6 }}>
                        <CircularProgress />
                    </Box>
                ) : (
                    <>
                        <Grid container spacing={2}>
                            {statCards.map((card) => (
                                <Grid item xs={6} sm={4} md={2} key={card.label}>
                                    <Card>
                                        <CardContent>
                                            <Typography variant="h5">{card.value}</Typography>
                                            <Typography variant="body2" color="text.secondary">
                                                {card.label}
                                            </Typography>
                                        </CardContent>
                                    </Card>
                                </Grid>
                            ))}
                        </Grid>

                        <Grid container spacing={2}>
                            <Grid item xs={12} md={6}>
                                <Card>
                                    <CardContent>
                                        <Typography variant="h6" sx={{ mb: 1 }}>
                                            Données en direct (Cricbuzz)
                                        </Typography>
                                        {stats ? (
                                            <Stack spacing={0.5}>
                                                <Typography variant="body2">
                                                    Poller :{' '}
                                                    {stats.poller?.running ? (
                                                        <Chip label="En cours" color="success" size="small" />
                                                    ) : (
                                                        <Chip label="Arrêté" color="default" size="small" />
                                                    )}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Dernier succès :{' '}
                                                    {stats.poller?.lastOkAt ? formatDateTime(stats.poller.lastOkAt) : '—'}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Matchs suivis : {stats.poller?.lastCounts?.matches ?? '—'} — Source :{' '}
                                                    {stats.poller?.source || '—'}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Matchs : {stats.events.live} en direct · {stats.events.upcoming} à venir ·{' '}
                                                    {stats.events.finished} terminés
                                                </Typography>
                                            </Stack>
                                        ) : (
                                            <Typography variant="body2" color="text.secondary">
                                                Aucune donnée.
                                            </Typography>
                                        )}
                                    </CardContent>
                                </Card>
                            </Grid>
                            <Grid item xs={12} md={6}>
                                <Card>
                                    <CardContent>
                                        <Typography variant="h6" sx={{ mb: 1 }}>
                                            Match en direct
                                        </Typography>
                                        {liveMatch ? (
                                            <Stack spacing={0.5}>
                                                <Typography variant="body2">
                                                    {liveMatch.home} vs {liveMatch.away}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    {liveMatch.statusText || ''}
                                                </Typography>
                                            </Stack>
                                        ) : (
                                            <Typography variant="body2" color="text.secondary">
                                                Aucun match en direct pour le moment.
                                            </Typography>
                                        )}
                                    </CardContent>
                                </Card>
                            </Grid>
                        </Grid>

                        <Divider />

                        <Card>
                            <CardContent>
                                <Typography variant="h6" sx={{ mb: 2 }}>
                                    Utilisateurs ({users.length})
                                </Typography>
                                {users.length === 0 ? (
                                    <Typography variant="body2" color="text.secondary">
                                        Aucun utilisateur.
                                    </Typography>
                                ) : (
                                    <TableContainer>
                                        <Table size="small">
                                            <TableHead>
                                                <TableRow>
                                                    <TableCell>E-mail</TableCell>
                                                    <TableCell>Nom d&apos;utilisateur</TableCell>
                                                    <TableCell>Solde</TableCell>
                                                    <TableCell>Rôle</TableCell>
                                                    <TableCell>Inscrit le</TableCell>
                                                    <TableCell>Créditer (démo)</TableCell>
                                                </TableRow>
                                            </TableHead>
                                            <TableBody>
                                                {users.map((u) => (
                                                    <TableRow key={u.id}>
                                                        <TableCell>{u.email}</TableCell>
                                                        <TableCell>{u.username}</TableCell>
                                                        <TableCell>{formatCredits(u.balance)}</TableCell>
                                                        <TableCell>
                                                            <Chip
                                                                label={u.role === 'admin' ? 'Admin' : 'Utilisateur'}
                                                                color={u.role === 'admin' ? 'primary' : 'default'}
                                                                size="small"
                                                            />
                                                        </TableCell>
                                                        <TableCell>{formatDateTime(u.createdAt)}</TableCell>
                                                        <TableCell>
                                                            <Stack direction="row" spacing={1} alignItems="center">
                                                                <TextField
                                                                    size="small"
                                                                    type="number"
                                                                    placeholder="Montant"
                                                                    value={topupAmounts[u.id] || ''}
                                                                    onChange={(e) =>
                                                                        setTopupAmounts((prev) => ({
                                                                            ...prev,
                                                                            [u.id]: e.target.value
                                                                        }))
                                                                    }
                                                                    sx={{ width: 120 }}
                                                                    disabled={topupBusy === u.id}
                                                                />
                                                                <Button
                                                                    size="small"
                                                                    variant="contained"
                                                                    disabled={topupBusy === u.id}
                                                                    onClick={() => handleTopup(u)}
                                                                >
                                                                    Créditer
                                                                </Button>
                                                            </Stack>
                                                        </TableCell>
                                                    </TableRow>
                                                ))}
                                            </TableBody>
                                        </Table>
                                    </TableContainer>
                                )}
                            </CardContent>
                        </Card>

                        <Card>
                            <CardContent>
                                <Typography variant="h6" sx={{ mb: 2 }}>
                                    Paris ({bets.length})
                                </Typography>
                                {bets.length === 0 ? (
                                    <Typography variant="body2" color="text.secondary">
                                        Aucun pari.
                                    </Typography>
                                ) : (
                                    <TableContainer>
                                        <Table size="small">
                                            <TableHead>
                                                <TableRow>
                                                    <TableCell>Utilisateur</TableCell>
                                                    <TableCell>Match</TableCell>
                                                    <TableCell>Marché</TableCell>
                                                    <TableCell>Sélection</TableCell>
                                                    <TableCell>Mise</TableCell>
                                                    <TableCell>Cote</TableCell>
                                                    <TableCell>Gain potentiel</TableCell>
                                                    <TableCell>Statut</TableCell>
                                                    <TableCell>Date</TableCell>
                                                </TableRow>
                                            </TableHead>
                                            <TableBody>
                                                {bets.map((b) => (
                                                    <TableRow key={b.id}>
                                                        <TableCell>{b.userEmail || '—'}</TableCell>
                                                        <TableCell>{b.eventLabel}</TableCell>
                                                        <TableCell>{b.market}</TableCell>
                                                        <TableCell>{b.selection}</TableCell>
                                                        <TableCell>{formatCredits(b.stake)}</TableCell>
                                                        <TableCell>{b.odds}</TableCell>
                                                        <TableCell>{formatCredits(b.potentialReturn)}</TableCell>
                                                        <TableCell>
                                                            <Chip
                                                                label={betStatusLabel(b.status)}
                                                                color={betStatusColor(b.status)}
                                                                size="small"
                                                            />
                                                        </TableCell>
                                                        <TableCell>{formatDateTime(b.createdAt)}</TableCell>
                                                    </TableRow>
                                                ))}
                                            </TableBody>
                                        </Table>
                                    </TableContainer>
                                )}
                            </CardContent>
                        </Card>

                        <Card>
                            <CardContent>
                                <Typography variant="h6" sx={{ mb: 2 }}>
                                    Transactions du portefeuille ({txns.length})
                                </Typography>
                                {txns.length === 0 ? (
                                    <Typography variant="body2" color="text.secondary">
                                        Aucune transaction.
                                    </Typography>
                                ) : (
                                    <TableContainer>
                                        <Table size="small">
                                            <TableHead>
                                                <TableRow>
                                                    <TableCell>Utilisateur</TableCell>
                                                    <TableCell>Type</TableCell>
                                                    <TableCell>Montant</TableCell>
                                                    <TableCell>Solde après</TableCell>
                                                    <TableCell>Note</TableCell>
                                                    <TableCell>Date</TableCell>
                                                </TableRow>
                                            </TableHead>
                                            <TableBody>
                                                {txns.map((t) => (
                                                    <TableRow key={t.id}>
                                                        <TableCell>{t.userEmail || '—'}</TableCell>
                                                        <TableCell>{t.type}</TableCell>
                                                        <TableCell>{formatCredits(t.amount)}</TableCell>
                                                        <TableCell>{formatCredits(t.balanceAfter)}</TableCell>
                                                        <TableCell>{t.note || '—'}</TableCell>
                                                        <TableCell>{formatDateTime(t.createdAt)}</TableCell>
                                                    </TableRow>
                                                ))}
                                            </TableBody>
                                        </Table>
                                    </TableContainer>
                                )}
                            </CardContent>
                        </Card>
                    </>
                )}
            </Stack>
        </Container>
    );
}
