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
    blocked: boolean;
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
        return new Date(iso).toLocaleString('en-US', {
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
    return `${Number(n || 0).toLocaleString('en-US')} credits`;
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
    return 'An error occurred.';
}

function betStatusLabel(status: string): string {
    if (status === 'open') return 'Open';
    if (status === 'won') return 'Won';
    if (status === 'lost') return 'Lost';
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
    const [rowBusy, setRowBusy] = useState<string | null>(null);
    const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

    // Create-user form (POST /admin/users)
    const [createEmail, setCreateEmail] = useState('');
    const [createPassword, setCreatePassword] = useState('');
    const [createName, setCreateName] = useState('');
    const [createCredits, setCreateCredits] = useState('');
    const [createBusy, setCreateBusy] = useState(false);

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
            setNotice({ kind: 'error', text: 'Invalid amount — between 1 and 100,000 credits.' });
            return;
        }
        setRowBusy(target.id);
        setNotice(null);
        try {
            const res = await axios.post(endpoints.admin.topup, { userId: target.id, amount });
            const newBalance = res.data?.balance;
            setUsers((prev) =>
                prev.map((u) => (u.id === target.id ? { ...u, balance: newBalance } : u))
            );
            setTopupAmounts((prev) => ({ ...prev, [target.id]: '' }));
            setNotice({
                kind: 'success',
                text: `${formatCredits(amount)} credited to ${target.email} — new balance: ${formatCredits(newBalance)}.`
            });
            loadData(false);
        } catch (error) {
            setNotice({ kind: 'error', text: errorMessage(error) });
        } finally {
            setRowBusy(null);
        }
    };

    const handleDeduct = async (target: AdminUser) => {
        const amount = Math.floor(Number(topupAmounts[target.id] || 0));
        if (!amount || amount <= 0) {
            setNotice({ kind: 'error', text: 'Invalid amount — enter a positive number of credits.' });
            return;
        }
        if (amount > target.balance) {
            setNotice({
                kind: 'error',
                text: `Cannot deduct ${formatCredits(amount)} — ${target.email} only has ${formatCredits(target.balance)}.`
            });
            return;
        }
        setRowBusy(target.id);
        setNotice(null);
        try {
            const res = await axios.post('/admin/deduct', { userId: target.id, amount });
            const newBalance = res.data?.balance;
            setUsers((prev) =>
                prev.map((u) => (u.id === target.id ? { ...u, balance: newBalance } : u))
            );
            setTopupAmounts((prev) => ({ ...prev, [target.id]: '' }));
            setNotice({
                kind: 'success',
                text: `${formatCredits(amount)} deducted from ${target.email} — new balance: ${formatCredits(newBalance)}.`
            });
            loadData(false);
        } catch (error) {
            setNotice({ kind: 'error', text: errorMessage(error) });
        } finally {
            setRowBusy(null);
        }
    };

    const handleBlockToggle = async (target: AdminUser) => {
        const blocked = !target.blocked;
        setRowBusy(target.id);
        setNotice(null);
        try {
            const res = await axios.patch(`/admin/users/${target.id}/block`, { blocked });
            const updated = res.data?.user;
            setUsers((prev) =>
                prev.map((u) =>
                    u.id === target.id ? { ...u, blocked: updated ? Boolean(updated.blocked) : blocked } : u
                )
            );
            setNotice({
                kind: 'success',
                text: blocked ? `${target.email} has been blocked.` : `${target.email} has been unblocked.`
            });
        } catch (error) {
            setNotice({ kind: 'error', text: errorMessage(error) });
        } finally {
            setRowBusy(null);
        }
    };

    const handleDelete = async (target: AdminUser) => {
        const confirmed = window.confirm(
            `Delete the account ${target.email}? This cannot be undone. ` +
                `Users with open bets cannot be deleted.`
        );
        if (!confirmed) {
            return;
        }
        setRowBusy(target.id);
        setNotice(null);
        try {
            await axios.delete(`/admin/users/${target.id}`);
            setUsers((prev) => prev.filter((u) => u.id !== target.id));
            setNotice({ kind: 'success', text: `Account ${target.email} deleted.` });
            loadData(false);
        } catch (error) {
            setNotice({ kind: 'error', text: errorMessage(error) });
        } finally {
            setRowBusy(null);
        }
    };

    const handleCreateUser = async () => {
        const newEmail = createEmail.trim();
        const newPassword = createPassword;
        const name = createName.trim();
        const creditsRaw = createCredits.trim();
        const initialBalance = creditsRaw === '' ? 0 : Math.floor(Number(creditsRaw));
        if (!newEmail || !newPassword) {
            setNotice({ kind: 'error', text: 'E-mail and password are required to create a user.' });
            return;
        }
        if (newPassword.length < 6) {
            setNotice({ kind: 'error', text: 'Password must be at least 6 characters.' });
            return;
        }
        if (creditsRaw !== '' && (!Number.isInteger(initialBalance) || initialBalance < 0 || initialBalance > 100000)) {
            setNotice({ kind: 'error', text: 'Initial credits must be a whole number between 0 and 100,000.' });
            return;
        }
        setCreateBusy(true);
        setNotice(null);
        try {
            const res = await axios.post('/admin/users', {
                email: newEmail,
                password: newPassword,
                name: name === '' ? undefined : name,
                initialBalance
            });
            const created = res.data?.user;
            setCreateEmail('');
            setCreatePassword('');
            setCreateName('');
            setCreateCredits('');
            setNotice({
                kind: 'success',
                text: `Account created for ${created?.email || newEmail} (username: ${created?.username || '—'}).`
            });
            loadData(false);
        } catch (error) {
            setNotice({ kind: 'error', text: errorMessage(error) });
        } finally {
            setCreateBusy(false);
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
                            <Typography variant="h4">Admin panel</Typography>
                            <Typography variant="body2" color="text.secondary">
                                Log in with an administrator account to see the demo users, bets and transactions.
                            </Typography>
                            <Alert severity="info">
                                Demo only — virtual credits, no real money, no payments.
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
                                label="Password"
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
                                {loginBusy ? 'Logging in…' : 'Log in'}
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
                            <Typography variant="h4">Access denied</Typography>
                            <Alert severity="warning">
                                This account ({String(user?.email || '')}) is not an administrator. Only an administrator account can view this panel.
                            </Alert>
                            <Box sx={{ display: 'flex', gap: 1 }}>
                                <Button variant="contained" href="/">
                                    Back to home
                                </Button>
                                <Button variant="outlined" onClick={() => logout()}>
                                    Log out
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
              { label: 'Registered users', value: String(stats.users) },
              { label: 'Open bets', value: String(stats.openBets) },
              { label: 'Settled bets', value: String(stats.settledBets) },
              { label: 'Total staked', value: formatCredits(stats.totalStaked) },
              { label: 'Credits in circulation', value: formatCredits(stats.totalBalance) },
              { label: 'Credits granted (top-up)', value: formatCredits(stats.totalTopup) }
          ]
        : [];

    return (
        <Container sx={{ py: 4 }}>
            <Stack spacing={3}>
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
                    <Typography variant="h4">Admin panel</Typography>
                    <Stack direction="row" spacing={1} alignItems="center">
                        {lastUpdated && (
                            <Typography variant="caption" color="text.secondary">
                                Updated at {lastUpdated.toLocaleTimeString('en-US')}
                            </Typography>
                        )}
                        <Button variant="outlined" size="small" onClick={() => loadData(true)} disabled={dataLoading}>
                            Refresh
                        </Button>
                        <Button variant="outlined" size="small" onClick={() => logout()}>
                            Log out
                        </Button>
                    </Stack>
                </Box>

                <Alert severity="info">
                    Demo only — all balances are virtual credits. No real money, no payments, no withdrawals. Logged in as {String(user?.email || '')} (administrator).
                </Alert>

                {dataError && <Alert severity="error">{dataError}</Alert>}
                {notice && <Alert severity={notice.kind}>{notice.text}</Alert>}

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
                                            Live data (Cricbuzz)
                                        </Typography>
                                        {stats ? (
                                            <Stack spacing={0.5}>
                                                <Typography variant="body2">
                                                    Poller :{' '}
                                                    {stats.poller?.running ? (
                                                        <Chip label="Running" color="success" size="small" />
                                                    ) : (
                                                        <Chip label="Stopped" color="default" size="small" />
                                                    )}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Last success: {' '}
                                                    {stats.poller?.lastOkAt ? formatDateTime(stats.poller.lastOkAt) : '—'}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Matches tracked: {stats.poller?.lastCounts?.matches ?? '—'} — Source: {' '}
                                                    {stats.poller?.source || '—'}
                                                </Typography>
                                                <Typography variant="body2" color="text.secondary">
                                                    Matches: {stats.events.live} live · {stats.events.upcoming} upcoming ·{' '}
                                                    {stats.events.finished} finished
                                                </Typography>
                                            </Stack>
                                        ) : (
                                            <Typography variant="body2" color="text.secondary">
                                                No data.
                                            </Typography>
                                        )}
                                    </CardContent>
                                </Card>
                            </Grid>
                            <Grid item xs={12} md={6}>
                                <Card>
                                    <CardContent>
                                        <Typography variant="h6" sx={{ mb: 1 }}>
                                            Live match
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
                                                No live matches right now.
                                            </Typography>
                                        )}
                                    </CardContent>
                                </Card>
                            </Grid>
                        </Grid>

                        <Divider />

                        <Card>
                            <CardContent>
                                <Typography variant="h6" sx={{ mb: 1 }}>
                                    Create user
                                </Typography>
                                <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                                    Public registration is disabled — new accounts are created here by an
                                    administrator. The new account is a regular user (never an admin) and starts
                                    with the initial credits below (0 by default). All balances are virtual demo
                                    credits.
                                </Typography>
                                <Grid container spacing={2}>
                                    <Grid item xs={12} sm={6} md={3}>
                                        <TextField
                                            label="E-mail"
                                            type="email"
                                            value={createEmail}
                                            onChange={(e) => setCreateEmail(e.target.value)}
                                            fullWidth
                                            disabled={createBusy}
                                        />
                                    </Grid>
                                    <Grid item xs={12} sm={6} md={3}>
                                        <TextField
                                            label="Password (min. 6 characters)"
                                            type="password"
                                            value={createPassword}
                                            onChange={(e) => setCreatePassword(e.target.value)}
                                            fullWidth
                                            disabled={createBusy}
                                        />
                                    </Grid>
                                    <Grid item xs={12} sm={6} md={3}>
                                        <TextField
                                            label="Name (optional)"
                                            value={createName}
                                            onChange={(e) => setCreateName(e.target.value)}
                                            fullWidth
                                            disabled={createBusy}
                                        />
                                    </Grid>
                                    <Grid item xs={12} sm={6} md={3}>
                                        <TextField
                                            label="Initial credits (optional, 0–100,000)"
                                            type="number"
                                            value={createCredits}
                                            onChange={(e) => setCreateCredits(e.target.value)}
                                            placeholder="0"
                                            fullWidth
                                            disabled={createBusy}
                                        />
                                    </Grid>
                                    <Grid item xs={12}>
                                        <Button
                                            variant="contained"
                                            onClick={handleCreateUser}
                                            disabled={createBusy || !createEmail.trim() || !createPassword}
                                        >
                                            {createBusy ? 'Creating…' : 'Create user'}
                                        </Button>
                                    </Grid>
                                </Grid>
                            </CardContent>
                        </Card>

                        <Card>
                            <CardContent>
                                <Typography variant="h6" sx={{ mb: 2 }}>
                                    Users ({users.length})
                                </Typography>
                                {users.length === 0 ? (
                                    <Typography variant="body2" color="text.secondary">
                                        No users.
                                    </Typography>
                                ) : (
                                    <TableContainer>
                                        <Table size="small">
                                            <TableHead>
                                                <TableRow>
                                                    <TableCell>E-mail</TableCell>
                                                    <TableCell>Username</TableCell>
                                                    <TableCell>Balance</TableCell>
                                                    <TableCell>Role</TableCell>
                                                    <TableCell>Status</TableCell>
                                                    <TableCell>Registered on</TableCell>
                                                    <TableCell>Actions</TableCell>
                                                </TableRow>
                                            </TableHead>
                                            <TableBody>
                                                {users.map((u) => {
                                                    const isAdminRow = u.role === 'admin';
                                                    const rowBusyNow = rowBusy === u.id;
                                                    return (
                                                        <TableRow key={u.id}>
                                                            <TableCell>{u.email}</TableCell>
                                                            <TableCell>{u.username}</TableCell>
                                                            <TableCell>{formatCredits(u.balance)}</TableCell>
                                                            <TableCell>
                                                                <Chip
                                                                    label={u.role === 'admin' ? 'Admin' : 'User'}
                                                                    color={u.role === 'admin' ? 'primary' : 'default'}
                                                                    size="small"
                                                                />
                                                            </TableCell>
                                                            <TableCell>
                                                                <Chip
                                                                    label={u.blocked ? 'Blocked' : 'Active'}
                                                                    color={u.blocked ? 'error' : 'success'}
                                                                    size="small"
                                                                />
                                                            </TableCell>
                                                            <TableCell>{formatDateTime(u.createdAt)}</TableCell>
                                                            <TableCell>
                                                                <Stack direction="row" spacing={1} alignItems="center">
                                                                    <TextField
                                                                        size="small"
                                                                        type="number"
                                                                        placeholder="Amount"
                                                                        value={topupAmounts[u.id] || ''}
                                                                        onChange={(e) =>
                                                                            setTopupAmounts((prev) => ({
                                                                                ...prev,
                                                                                [u.id]: e.target.value
                                                                            }))
                                                                        }
                                                                        sx={{ width: 110 }}
                                                                        disabled={rowBusyNow}
                                                                    />
                                                                    <Button
                                                                        size="small"
                                                                        variant="contained"
                                                                        disabled={rowBusyNow}
                                                                        onClick={() => handleTopup(u)}
                                                                    >
                                                                        Credit
                                                                    </Button>
                                                                    <Button
                                                                        size="small"
                                                                        variant="outlined"
                                                                        disabled={rowBusyNow || isAdminRow}
                                                                        onClick={() => handleDeduct(u)}
                                                                    >
                                                                        Deduct
                                                                    </Button>
                                                                    <Button
                                                                        size="small"
                                                                        variant="outlined"
                                                                        color={u.blocked ? 'success' : 'warning'}
                                                                        disabled={rowBusyNow || isAdminRow}
                                                                        onClick={() => handleBlockToggle(u)}
                                                                    >
                                                                        {u.blocked ? 'Unblock' : 'Block'}
                                                                    </Button>
                                                                    <Button
                                                                        size="small"
                                                                        variant="outlined"
                                                                        color="error"
                                                                        disabled={rowBusyNow || isAdminRow}
                                                                        onClick={() => handleDelete(u)}
                                                                    >
                                                                        Delete
                                                                    </Button>
                                                                </Stack>
                                                            </TableCell>
                                                        </TableRow>
                                                    );
                                                })}
                                            </TableBody>
                                        </Table>
                                    </TableContainer>
                                )}
                                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
                                    Block and Delete are disabled for the administrator account (the API refuses
                                    them). Internal bot accounts are not listed here. A user with open bets
                                    cannot be deleted.
                                </Typography>
                            </CardContent>
                        </Card>

                        <Card>
                            <CardContent>
                                <Typography variant="h6" sx={{ mb: 2 }}>
                                    Bets ({bets.length})
                                </Typography>
                                {bets.length === 0 ? (
                                    <Typography variant="body2" color="text.secondary">
                                        No bets.
                                    </Typography>
                                ) : (
                                    <TableContainer>
                                        <Table size="small">
                                            <TableHead>
                                                <TableRow>
                                                    <TableCell>User</TableCell>
                                                    <TableCell>Match</TableCell>
                                                    <TableCell>Market</TableCell>
                                                    <TableCell>Selection</TableCell>
                                                    <TableCell>Stake</TableCell>
                                                    <TableCell>Odds</TableCell>
                                                    <TableCell>Potential win</TableCell>
                                                    <TableCell>Status</TableCell>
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
                                    Wallet transactions ({txns.length})
                                </Typography>
                                {txns.length === 0 ? (
                                    <Typography variant="body2" color="text.secondary">
                                        No transactions.
                                    </Typography>
                                ) : (
                                    <TableContainer>
                                        <Table size="small">
                                            <TableHead>
                                                <TableRow>
                                                    <TableCell>User</TableCell>
                                                    <TableCell>Type</TableCell>
                                                    <TableCell>Amount</TableCell>
                                                    <TableCell>Balance after</TableCell>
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
