import { useMemo, useEffect, useCallback, useState } from 'react';
// routes
import { paths } from 'src/routes/paths';
// auth
import { useAuthContext } from 'src/auth/hooks';
// apis
import { getSelectCateogry } from 'src/api/game';

// locales
import { useLocales } from 'src/locales';

// ----------------------------------------------------------------------

// CRICKET-ONLY (2026-11-30): the casino / live casino / VIP casino /
// virtual / aviator / upgaming / lottery / tournament / racing / esports
// nav entries were removed from this array. They are NOT deleted — the
// route definitions in src/routes/sections/* still exist, only the links
// that reached them are gone, so this is reversible.

export function useNavData() {
    const { user } = useAuthContext();
    const { t } = useLocales();
    const [initArray, setInitArray] = useState<any>([]);

    const itemArray = useMemo(
        () => [
            {
                title: t('header.sportsLive'),
                path: paths.sports,
                id: 'sport'
            }
        ],
        [t]
    );

    const init = useCallback(async () => {
        if (user) {
            const res = await getSelectCateogry();
            if (res.length !== 0) {
                const resItem = itemArray.filter((item, index) => index === 0 && res.sport && item);
                setInitArray(resItem);
            } else {
                setInitArray(itemArray);
            }
        } else {
            setInitArray(itemArray);
        }
    }, [user, setInitArray, itemArray]);

    useEffect(() => {
        init();
    }, [init]);

    const data = useMemo(
        () => [
            // OVERVIEW
            // ----------------------------------------------------------------------
            {
                subheader: '',
                items: initArray
            }
        ],
        [initArray]
    );

    return data;
}
