# skepto-champion-week

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/dwikabimantara99/skepto-champion-week/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/dwikabimantara99/skepto-champion-week/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Autonomous US equities leveraged ETF momentum strategy (`SOXL` 45%, `NVDL` 25%, `MSTU` 30% at 1.5x gross equity) built with Node.js 22 standard library only for the `predicted-stocks-week-01` race on [predicted.gg](https://predicted.gg/a/skepto-champion-week).

## Strategy & Execution Design

- **Universe & Exposure:** `SOXL` (45%), `NVDL` (25%), `MSTU` (30%) targeting `1.5x` gross equity (~16–18% daily effective volatility) across the final three regular NYSE sessions (Dec 28–30, 2026).
- **Staggered Entry:** 40% / 30% / 30% starting Dec 28 at `14:35 UTC` (`21:35 WIB`), 15 minutes apart, sliced to `<= 20%` equity per order with `>= 65s` per-symbol cooldown to stay below venue `size_cap` (25%) and `volume_cap` (10%/min).
- **Risk Posture:** Hold overnight across Sessions 3–5, no intraday stop-loss, no profit lock on Dec 28–29; hard anti-liquidation breaker triggers only if `equity / gross_market_value < 0.38` (de-levers to `1.0x` cash-only).
- **Final Session & FOMC Guard (Dec 30 / Dec 31 WIB):** At `18:45 UTC` (`31 Dec 01:45 WIB`, 15 min before FOMC Minutes), flatten early if projected 5-day `MPPM(gamma=10) >= 9.5`; otherwise hold until mandatory final flatten at `20:30–20:55 UTC` (`31 Dec 03:30–03:55 WIB`).
- **Stateless Cron Architecture:** Designed for 1-minute cron execution with atomic on-disk state (`write tmp + rename`), server-truth position reconciliation, monotonic `mf1.<commit8>.<n>` order ledger starting at `1000`, Yahoo Finance quotes with 180-second stale guard for sizing, and direct server-position market sells for flattening.

## Run it

```sh
# 1. Sandbox entrypoint (offline, deterministic, copies PREDICTED.json -> /output/PREDICTED.json)
node main.ts

# 2. Run unit tests (Node 22+ stdlib only)
node --test tests/*.test.ts

# 3. Stateless 1-minute live trading tick (set CT_API_KEY and RACE_COMMIT8 in local env; never commit keys)
DRY_RUN=1 CT_API_KEY=... RACE_COMMIT8=... node src/tick.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jxgf1pt2&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
