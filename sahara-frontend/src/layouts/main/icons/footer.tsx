// config
import { ASSETS_API } from 'src/config-global';

// import footer icons

export const footerHeadIcons = [
    `/logo/logo.svg`,
    `${ASSETS_API}/footer/icons/apple.svg`,
    `${ASSETS_API}/footer/icons/android.svg`,
    `${ASSETS_API}/footer/icons/flag.svg`,
    `${ASSETS_API}/footer/icons/solution.svg`
];

// ----------------------------------------------------------------------

export const _carousels = [
    `${ASSETS_API}/footer/partners/amex.png`,
    `${ASSETS_API}/footer/partners/apple_pay.png`,
    `${ASSETS_API}/footer/partners/astropay.png`,
    `${ASSETS_API}/footer/partners/binance.png`,
    `${ASSETS_API}/footer/partners/bitcoin.png`,
    `${ASSETS_API}/footer/partners/coinbase.png`,
    `${ASSETS_API}/footer/partners/discover.png`,
    `${ASSETS_API}/footer/partners/ecopayz.png`,
    `${ASSETS_API}/footer/partners/ethereum.png`,
    `${ASSETS_API}/footer/partners/gpay.png`,
    `${ASSETS_API}/footer/partners/mastercard.png`,
    `${ASSETS_API}/footer/partners/neteller.png`,
    `${ASSETS_API}/footer/partners/paysafe.png`,
    `${ASSETS_API}/footer/partners/skrill.png`,
    `${ASSETS_API}/footer/partners/visa.png`
];

export const footerInfo = [
    `${ASSETS_API}/footer/info/digicert.svg`,
    `${ASSETS_API}/footer/info/cert.svg`,
    `${ASSETS_API}/footer/info/18_logo.svg`,
    `${ASSETS_API}/footer/info/curacao.svg`
];

export const footerMobileInfo = [
    `${ASSETS_API}/footer/info/mobile/digicert.svg`,
    `${ASSETS_API}/footer/info/mobile/cert.svg`,
    `${ASSETS_API}/footer/info/mobile/18_logo.svg`,
    `${ASSETS_API}/footer/info/mobile/curacao.svg`
];

// CRICKET-ONLY (2026-11-30): the CASINO, LIVE CASINO and VIRTUAL link
// groups were removed from this list. The routes still exist — only the
// footer links are gone, so this is reversible.
export const FooterLinks = [
    [
        { link: '#', title: 'GENERAL INFORMATION' },
        { link: '/contact-us/about-us', title: 'About us' },
        { link: '/contact-us/faq', title: 'FAQ' },
        { link: '/contact-us/contacts', title: 'Contact us' },
        { link: '/contact-us/affiliations', title: 'Affiliations' }
    ],
    [
        { link: '/contact-us/contacts', title: 'PAYMENTS' },
        { link: '#', title: 'Mastercard' },
        { link: '#', title: 'Visa' },
        { link: '#', title: 'Skrill' },
        { link: '#', title: 'Bitcoin' },
        { link: '#', title: 'Usdt' }
    ],
    [
        { link: '/contact-us/responsive-gameing', title: 'SECURITY AND PRIVACY' },
        { link: '/contact-us/privacy-policy', title: 'Privacy Policy' },
        { link: '/contact-us/terms', title: 'Terms and conditions' },
        { link: '/contact-us/responsive-gameing', title: 'Responsible gaming' },
        { link: '#', title: 'Anti-money laundering' },
        { link: '#', title: 'Cookies' }
    ]
];
