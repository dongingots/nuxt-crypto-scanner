# Bybit Altcoin Scanner

Independent Nuxt 4 application for Vercel Hobby. It uses Bybit's public V5 API and has no account, database, queue, or private credentials.

## Run locally

```sh
npm install
npm run dev
```

Deploy the `vercel-nuxt-scanner` directory as the Vercel project root. No environment variables are required. The API uses Bybit mainnet public market data.

## Strategy parity notes

The calculations port the existing Laravel `IndicatorCalculator` and `TradingSignalService`: EMA is seeded with the first-period arithmetic mean then uses alpha `2/(period+1)`; Heikin Ashi starts with `(first open + first close)/2`; volume SMA includes the latest closed candle; RSI uses Wilder/RMA with an initial simple average, flat series RSI 50, one-sided values 0/100; RSI SMA is the last 14 generated RSI values. Qualification requires EMA100 > EMA200 when enabled, green latest closed Heikin Ashi, latest closed volume > 20-candle volume SMA, RSI14 <= configured maximum, and RSI14 > RSI-SMA14.

The Laravel market universe excludes BTC, ETH, and the stablecoin base coins DAI, FDUSD, PYUSD, TUSD, USDC, USDE, USDD, USDP, and USTC. Candle inputs are checked, ordered oldest-first, deduplicated, and restricted to candles whose close time is no later than the server's current time. At a 4H boundary, the candle ending at that boundary is closed, matching Laravel's clock.

## Vercel limits

Scanning is browser-orchestrated. `POST /api/scan/prepare` captures the full eligible market manifest, effective settings, scan ID, and one shared 4H cutoff. The browser then calls `POST /api/scan/batch` sequentially with at most eight symbols per request. Every batch uses the prepared snapshot and returns an explicit result for each requested symbol. The browser retries retryable failures, retains completed outcomes, and keeps the scan `INCOMPLETE` until every symbol has either been evaluated or classified as insufficient history. It never reports partial results as complete or truncates the eligible universe.

Batch endpoints validate manifest membership, request size, duplicate symbols, and scan hash. Process-local rate and overlap controls are best-effort only: Vercel function instances do not share state, and the application intentionally has no database, queue, or Redis. No cross-instance duplicate prevention is claimed. If the browser is closed, start a new scan to obtain a fresh manifest and cutoff.

Use Node.js 24.x for local development and Vercel deployment. No environment variables are required. The API uses Bybit mainnet public market data only; no private credentials or trading endpoints are used.
