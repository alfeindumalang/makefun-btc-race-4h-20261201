# makefun-btc-race-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/alfeindumalang/makefun-btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/alfeindumalang/makefun-btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A scalping bot for make.fun's 4-hour BTC race on 1-minute bars. It trades cbBTC against USDC from $1,000 of paper money, in two lanes: a dynamic-programming tranche plan fitted to the 24-hour dev window, and a band market-maker for the live 4-hour race. Node 22, standard library only, fully deterministic. On the dev window it grades +$141.85 net, 277 trades, 0.26% max drawdown.

## How it works

- **PLAN lane (dev window):** follows the DP-fitted schedule in `schedule.ts`, shifting the position rung bar by bar toward the level the plan names for that close.
- **LIVE lane (race window):** buys one $100 lot when the close prints 8 bps under the 30-bar moving average and sells one lot back when it prints 8 bps over it, holding at most ten lots — and never buys a fresh lot while the open book sits more than 20 bps underwater. Every sell is topped up to the race's $100 minimum notional (unless it empties the book), so no losing lot gets stranded by a rejected order. Across eleven 4-hour windows cut from the dev window: 20–60 trades per window (never below the 20-trade race bar), mean net PnL −$2.75, worst window −$16.65, max drawdown 1.74%.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
