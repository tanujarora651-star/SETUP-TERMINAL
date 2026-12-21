# Great Terminal auto-trader (24/7)

Runs the same Claude engine as the app, on Binance USDⓈ-M Futures. Start on TESTNET. Real money only after you set LIVE=1.

## 1. Binance API key (never paste it in chat or in GitHub)
- Testnet first: https://testnet.binancefuture.com → log in → API Key. Use these keys while testing.
- Real: Binance → API Management → create key. Tick ONLY "Enable Futures". Leave "Enable Withdrawals" OFF. Restrict to your server's IP.
- Binance Futures must be in One-way Mode (the bot checks).

## 2. Run it (needs Node 18+, no installs)
```
git clone https://github.com/tanujarora651-star/SETUP-TERMINAL.git
cd SETUP-TERMINAL/bot
export BINANCE_KEY=your_key BINANCE_SECRET=your_secret
node bot.js
```
Keep it alive 24/7 with `pm2 start bot.js` (or `systemd`, or `screen`). A small VPS is enough.

## 3. Settings (environment variables)
| Name | Default | Meaning |
|---|---|---|
| LIVE | (off) | `1` = REAL MONEY. Otherwise testnet. |
| LEVERAGE | 50 | Leverage set on each coin (isolated margin). If Binance allows less, the bot uses less. |
| RISK_PCT | 1 | % of account lost if a stop is hit. Position size is calculated from this. |
| MAX_OPEN | 3 | Max trades open at once. |
| DAILY_LOSS_PCT | 6 | Pause new trades for the day after this loss. 0 = off. |
| COINS | BTC,ETH,SOL,DOGE | Add XAU for gold. |
| TIMEFRAMES | 15m,30m,1h | |
| STRATS | Claude | Also: Alpha, Infinity, Levels. |
| TELEGRAM_TOKEN, TELEGRAM_CHAT | | Optional: a message for every entry, TP1 and close. |

## What it does
1. Looks at each finished candle with the app's engines (it loads them from `../index.html`).
2. On a fresh signal: sets isolated margin and leverage, sizes the trade so a stop loses RISK_PCT of the account, buys/sells at market.
3. Immediately places a stop (Binance algo order), TP1 for half, TP2 for the rest. If the stop cannot be placed it closes the trade at once.
4. When TP1 hits, moves the stop to entry. When the position is gone it cancels leftover orders.
5. Skips any trade whose stop is further than 80% of the way to liquidation (at 50x liquidation is about 2% away).

## Honest limits
- At 50x a 2% move against you is liquidation. Small stops only; wide-stop signals are skipped.
- Not a guarantee of profit. Backtests are small and in-sample.
- Tested here only against a pretend exchange. Run testnet for days before LIVE=1.
