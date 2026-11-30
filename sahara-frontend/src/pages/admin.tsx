import { Helmet } from 'react-helmet-async';
// sections
import AdminDashboard from 'src/sections/admin/view/admin-dashboard';

// ----------------------------------------------------------------------

export default function AdminPage() {
    return (
        <>
            <Helmet>
                <title> Administration : Sahara Cricket Exchange - learning demo (virtual credits) </title>
            </Helmet>

            <AdminDashboard />
        </>
    );
}
