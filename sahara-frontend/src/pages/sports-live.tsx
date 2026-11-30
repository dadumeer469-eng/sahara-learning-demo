import { Helmet } from 'react-helmet-async';
// sections
import LiveMatches from 'src/sections/sports/view/live-matches';

// ----------------------------------------------------------------------

export default function UserProfilePage() {
    return (
        <>
            <Helmet>
                <title> Live Sports: Betgold216 Sports betting and online casino </title>
            </Helmet>

            <LiveMatches liveOnly />
        </>
    );
}
