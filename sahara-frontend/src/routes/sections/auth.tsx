import { lazy, Suspense } from 'react';
import { Outlet } from 'react-router-dom';
// auth
import { GuestGuard } from 'src/auth/guard';
// layouts
import AuthClassicLayout from 'src/layouts/auth/classic';
// components
import { SplashScreen } from 'src/components/loading-screen';

// ----------------------------------------------------------------------

// JWT
const JwtLoginPage = lazy(() => import('src/pages/auth/jwt/login'));

// LOGIN-ONLY (2026-11-30): the /auth/register route was removed — public
// registration is disabled (the backend returns 403 for POST
// /auth/register). Accounts are created by an administrator from the
// admin panel. The register page/view files still exist so this is
// reversible.

// ----------------------------------------------------------------------

export const authRoutes = [
    {
        path: 'auth',
        element: (
            <GuestGuard>
                <Suspense fallback={<SplashScreen />}>
                    <Outlet />
                </Suspense>
            </GuestGuard>
        ),
        children: [
            {
                path: 'login',
                element: (
                    <AuthClassicLayout>
                        <JwtLoginPage />
                    </AuthClassicLayout>
                )
            }
        ]
    }
];
