# Enhancement backlog: 70 gaps against how investment banks trade

Written 2026-12-24 from an audit of the code at that date. Every item is something the platform
lacks or gets wrong today. The five marked **Bug** were confirmed by running the code; the rest come
from reading it. Phases and design decisions stay in
[t0-production-roadmap.md](t0-production-roadmap.md); some items appear in both. Items 6, 12 and 30
were built from [tick-store-roadmap.md](tick-store-roadmap.md).

✅ = done; its "Today" column describes how things were before. Options, futures, forwards and CFDs were
added at the same time.

**Do:** 1 = fix first, 2 = worth having, 3 = bank realism, optional for one person.
**Size:** S, M or L.

## Suggested order

1. **Fix wrong results:** 5, 13, 14, 15, 22, 23, 50, 51. Backtests and risk checks can mislead until
   these are done.
2. **Make it safe to use daily:** 1, 3, 4, 16–19, 43, 58, 61.
3. **Make it useful daily:** 24, 25, 27, 31–33, 40, 64.

**Skip for personal use:** 11, 39, 49, 57, 66.

## Orders and execution

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 1 | ✅ Cancel an order | No API or button | 1 | S |
| 2 | ✅ Amend price or quantity | Not possible | 2 | M |
| 3 | ✅ Expire `DAY` orders at the close | They wait forever | 1 | S |
| 4 | ✅ Respect market hours | Orders fill at any time, on any day | 1 | S |
| 5 | ✅ **Bug:** order routing | Every fill goes to the dark pool; fill probability is ignored | 1 | S |
| 6 | ✅ Realistic fill prices | Random ±0.05%; the cost model never affects the price | 1 | M |
| 7 | ✅ Partial fills limited by volume | Any size fills completely | 2 | M |
| 8 | TWAP/VWAP spread over the day | All slices fill at once | 2 | M |
| 9 | Stop, stop-limit and trailing orders | Only market and limit | 2 | M |
| 10 | Bracket orders (target plus stop) | None | 2 | M |
| 11 | Opening and closing auction orders | None | 3 | M |
| 12 | ✅ Post-trade cost report (fill vs arrival price) | Costs are estimated, never measured | 2 | M |

## Pre-trade risk

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 13 | ✅ **Bug:** can't reduce a large position | Selling part of a 90% holding is rejected | 1 | S |
| 14 | ✅ **Bug:** no price sanity check | A buy limit at 100x the market price is accepted | 1 | S |
| 15 | ✅ Concentration should count all holdings | Uses only cash plus the one stock | 1 | S |
| 16 | ✅ Kill switch: stop trading, cancel everything | None | 1 | S |
| 17 | Daily loss limit | None | 1 | M |
| 18 | ✅ Maximum order size and orders per minute | Only a 1-billion-share cap | 1 | S |
| 19 | ✅ Reject stale prices | A months-old close is accepted | 1 | S |
| 20 | Limits stored per account, with history | Hard-coded | 2 | M |
| 21 | ✅ Restricted list and duplicate-order warning | None | 2 | S |

## Market data and instruments

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 22 | ✅ **Bug:** bar sizes overwrite each other | A 5-minute bar replaces the daily bar with the same timestamp | 1 | M |
| 23 | ✅ **Bug:** simultaneous downloads fail | Two at once share one connection and break each other's transaction | 1 | S |
| 24 | ✅ Instrument master | A symbol is just text; typos are accepted | 1 | M |
| 25 | ✅ Splits and dividends | Neither adjusts positions or cash | 1 | L |
| 26 | ✅ Total-return prices | Dividends missing from history | 2 | S |
| 27 | ✅ Scheduled daily refresh | Manual download only | 1 | S |
| 28 | ✅ Data quality checks (gaps, spikes) | None | 2 | M |
| 29 | Backup data source, with source labels | Yahoo only, unlabelled | 2 | M |
| 30 | ✅ Quotes with bid and ask (synthetic) | Closing prices only | 3 | L |

## Portfolio, P&L and risk

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 31 | ✅ Real Portfolio and Dashboard pages | Mock data | 1 | M |
| 32 | ✅ Daily P&L, realised and unrealised | Realised only, in the ledger | 1 | M |
| 33 | ✅ End-of-day snapshots | No history of portfolio value | 1 | M |
| 34 | ✅ Time-weighted and money-weighted returns | Replay sessions only | 2 | M |
| 35 | ✅ Comparison with a benchmark | None | 2 | S |
| 36 | VaR and expected shortfall | A volatility stand-in | 2 | M |
| 37 | Stress tests (2008, 2020, rate shock) | None | 2 | M |
| 38 | Sector, factor and correlation exposure | None | 2 | M |
| 39 | P&L attribution | None | 3 | M |

## Settlement and books

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 40 | ✅ Tax lots (FIFO or specific lot) | Average cost only | 1 | M |
| 41 | ✅ Wash-sale and capital gains report | None | 2 | M |
| 42 | ✅ One fee model | Live pipeline charges a flat 0.05%; batch uses real fee types | 1 | S |
| 43 | ✅ Deposits and withdrawals in the ledger | Starting cash is a setting; changing it rewrites history | 1 | S |
| 44 | ✅ Choice of T+1 or T+0 | Live orders always settle at once | 2 | M |
| 45 | ✅ Daily reconciliation of live positions | Batch runs only | 1 | M |
| 46 | Import broker statements to reconcile | The custodian is simulated from our own books | 2 | M |
| 47 | Trade corrections and busts | No workflow | 2 | M |
| 48 | Interest on cash, margin cost | None | 3 | M |
| 49 | Month-end close with locked periods | None | 3 | M |

## Strategy research

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 50 | ✅ Remove look-ahead | Trades at the same close that gave the signal | 1 | S |
| 51 | ✅ Trading costs in backtests | None | 1 | S |
| 52 | Out-of-sample and walk-forward tests | None | 2 | M |
| 53 | Multi-asset portfolios with position sizing | One stock, all in or all out | 2 | L |
| 54 | Send strategy signals to the order pipeline | Not connected | 2 | M |

## Security and audit

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 55 | Real login | API key is embedded in the web page | 1 | M |
| 56 | Approvals tied to a real identity | The caller types any officer name | 2 | M |
| 57 | Read-only and trading roles | One key does everything | 3 | M |
| 58 | ✅ Tamper-proof order history | The ledger is protected; `order_events` isn't | 1 | S |
| 59 | ✅ Record of AI prompts and answers | Optional in traces, not stored | 2 | S |
| 60 | Automatic dependency and secret scanning | None | 1 | S |

## Operations

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 61 | ✅ Backups with a tested restore | None | 1 | S |
| 62 | Alerts that reach you | Rules exist, but nothing sends them | 1 | S |
| 63 | Clean-up of old events and keys | Tables grow forever | 2 | S |
| 64 | ✅ Scheduler for daily jobs | None | 1 | M |
| 65 | Handle more than 1,000 resting orders | Each sweep only sees the oldest 1,000 | 3 | S |
| 66 | Load test with a speed target | None | 3 | M |

## Interface

| # | Item | Today | Do | Size |
|---|---|---|---|---|
| 67 | ✅ Preview cost and risk before submitting | Shown only after rejection | 1 | S |
| 68 | Watchlist and price alerts | None | 2 | M |
| 69 | ✅ Blotter filters, paging and CSV export | Latest 200 orders, no filters | 2 | S |
| 70 | Browser test of the full order flow | None | 1 | M |

## Left out on purpose

- **Real-money trading.** The project is paper-only. Connecting a broker is a separate decision, and
  only after groups 1 and 2 above.
- **FIX connections, regulatory reporting and Kubernetes.** They add upkeep without helping one person.
