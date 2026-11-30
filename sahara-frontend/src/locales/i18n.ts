import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
// utils
import { localStorageGetItem } from 'src/utils/storage-available';
//
import { allLangs, defaultLang } from './config-lang';
//
import translationEn from './langs/en.json';
import translationFr from './langs/fr.json';
import translationVi from './langs/vi.json';
import translationCn from './langs/cn.json';
import translationAr from './langs/ar.json';

// ----------------------------------------------------------------------

// Use the stored language only if it is still an offered language;
// otherwise fall back to the default (English), so a stale stored
// language (e.g. 'fr') can never bring French back.
const storedLng = localStorageGetItem('i18nextLng', defaultLang.value);
const lng = allLangs.some((lang) => lang.value === storedLng) ? storedLng : defaultLang.value;
console.log(lng, 'default language', defaultLang.value);
i18n.use(initReactI18next)
    .init({
        resources: {
            en: { translations: translationEn },
            fr: { translations: translationFr },
            vi: { translations: translationVi },
            cn: { translations: translationCn },
            ar: { translations: translationAr }
        },
        lng,
        fallbackLng: lng,
        debug: false,
        ns: ['translations'],
        defaultNS: 'translations',
        interpolation: {
            escapeValue: false
        }
    });

export default i18n;
