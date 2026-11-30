import { Helmet } from 'react-helmet-async';
// sections
import AdminDashboard from 'src/sections/admin/view/admin-dashboard';

// ----------------------------------------------------------------------

export default function AdminPage() {
    return (
        <>
            <Helmet>
                <title> Administration : Betgold216 Sports betting and online casino </title>
            </Helmet>

            <AdminDashboard />
        </>
    );
}
