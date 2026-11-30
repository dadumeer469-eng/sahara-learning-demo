import { useContext, useEffect } from 'react';
import { Helmet } from 'react-helmet-async';
import { useLocation } from 'react-router-dom';
// sections
import LiveMatches from 'src/sections/sports/view/live-matches';
import { SportsContext } from 'src/sections/casino/sportsbook/sports-context';

// ----------------------------------------------------------------------

export default function UserProfilePage() {
    const { setActive } = useContext(SportsContext);
    const { pathname } = useLocation();

    // /sports/live-sports renders this same page — show live matches only there.
    const liveOnly = pathname.endsWith('/live-sports');

    useEffect(() => {
        setActive('sports');
        return () => {
            setActive('ALL');
        };
    }, [setActive]);

    return (
        <>
            <Helmet>
                <title> Sports: Betgold216 Sports betting and online casino </title>
            </Helmet>

            <LiveMatches liveOnly={liveOnly} />
        </>
    );
}
