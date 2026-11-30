import { Helmet } from 'react-helmet-async';
// sections
import FullMarket from 'src/sections/sports/view/full-market';

// ----------------------------------------------------------------------

export default function MarketPage() {
    return (
        <>
            <Helmet>
                <title> Match Markets: Betgold216 Sports betting and online casino </title>
            </Helmet>

            <FullMarket />
        </>
    );
}
