# PC par Sahara Rate Scraper chalane ka tareeqa — v3 (Roman Urdu)

Is naye version mein scraper **sirf ek match nahi, SAB live matches**
padhta hai — khud-ba-khud. Har live match ke liye alag tab khulta hai:
score, jeetne ke % (win probability), ball-by-ball, Match Odds (Matched
total + Back/Lay price aur amount), Bookmaker Market (ya Suspend), aur
Fancy Bet ki **har row** (No/Yes price + amount). Koi match shuru ho to
uski tab khul jati hai, koi match khatam ho to uski tab band ho jati hai.
Aur jab bhi kuch badle, wo data khud-ba-khud hamari site ke backend ko
bhej deta hai — aap ko kuch aur nahi karna.

## Pehle yeh check karein (zaroori)
1. PC par Chrome kholein.
2. Yeh link kholein: https://www.wbhbhks5x3.xyz/#/fullMarket/4-36377721?marketId=1.266219555
3. Agar match, score aur odds dikh rahe hain to theek hai — scraper chalega.
   Agar page nahi khulta to scraper bhi nahi chalega (network block hai).
4. In-Play list bhi check karein: site par "In-Play" dabayein — live
   matches ki list dikhni chahiye. Scraper usi list se saare matches
   dhoondhta hai.

## Setup (sirf pehli baar)
1. Node.js install karein: https://nodejs.org — **LTS** wala button dabayein,
   download karke install karein (sab Next, Next).
2. Is ZIP ko kisi folder mein extract karein (misal: Desktop par
   `Sahara-Scraper` folder). Purani v2 wali folder ki jagah yehi naya
   version use karein.
3. Folder mein `start.bat` par **double-click** karein.
   - Pehli baar thora waqt lagega (packages + Chromium download hoga).
   - Kaale rang ki window khul jayegi — usko band NA karein.

## Check karein ke chal raha hai
- Chrome mein kholein: http://localhost:4001/api/health
- `"status": "live"` likha ho to sab theek hai.
- `matches.total` mein kitne matches khule hain, ye bhi wahin dikhta hai.
- **Saare matches ek saath dekhne ke liye:** http://localhost:4001/api/get-all-rates
  (har live match ka score, win %, ball-by-ball, Match Odds, Bookmaker,
  Fancy Bet — sab ek hi page par)
- Ek match ka poora market dekhne ke liye: http://localhost:4001/api/get-market
- Rate (purana wala) dekhne ke liye: http://localhost:4001/api/get-live-rate
- Backend ko data ja raha hai ya nahi, yeh health page par
  `push.lastPushOk: true` se pata chalta hai.

## Band karna
- Kaali window mein `Ctrl+C` dabayein, ya window band kar dein.
- Dobara chalane ke liye phir `start.bat` double-click karein.

## Agar masla ho
- `"status": "blocked"` aaye to samjhein PC ki network ne site block ki hui hai.
- `matches.total` 1 hi dikhaye aur baaki matches na aayein to ho sakta hai
  In-Play list ka page na khul raha ho — kaali window mein likha hoga
  ("discovery failed" ya "In-Play list found at ..."). Uska screenshot
  bhej dein.
- Kisi match ka koi section missing ho (misal: Fancy Bet nazar na aaye) to
  kaali window mein likha hoga ke kaunse match ka kaunsa section mila aur
  kaunsa nahi — uska screenshot bhej dein.
- Koi error aaye to kaali window ka screenshot bhej dein.
