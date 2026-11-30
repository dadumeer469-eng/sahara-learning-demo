import { Helmet } from 'react-helmet-async';
// sections
import { HomeView } from 'src/sections/home/view';

// ----------------------------------------------------------------------

export default function HomePage() {
    return (
        <>
            <Helmet>
                <title> Home: Sahara Cricket Exchange - learning demo (virtual credits)</title>
            </Helmet>

            <HomeView />
        </>
    );
}
