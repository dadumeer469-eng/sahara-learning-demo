import { lazy, Suspense } from 'react';
import { Outlet } from 'react-router-dom';
// layouts
import MainLayout from 'src/layouts/main';
// components
import { LoadingScreen } from 'src/components/loading-screen';

// ----------------------------------------------------------------------

const AdminPage = lazy(() => import('src/pages/admin'));

// ----------------------------------------------------------------------

export const adminRoutes = [
    {
        path: 'admin',
        element: (
            <MainLayout>
                <Suspense fallback={<LoadingScreen />}>
                    <Outlet />
                </Suspense>
            </MainLayout>
        ),
        children: [
            {
                index: true,
                element: <AdminPage />
            }
        ]
    }
];
