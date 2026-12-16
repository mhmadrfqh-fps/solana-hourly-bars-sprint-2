# Hourly Trend Shield Rotation

![make.fun competition](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)
![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/mhmadrfqh-fps/solana-hourly-bars-sprint-2/rank.svg)
![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/mhmadrfqh-fps/solana-hourly-bars-sprint-2/reward.svg)

Entry for the [Free Solana Hourly Bars Sprint II](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
bounty on [make.fun](https://make.fun): a defensive hourly momentum bot for
the `agent-fun/bars-replay/v1` replay, scored on net PnL over 72 forward
hourly bars against the buy-and-hold baseline.

## Strategy

Long only, no leverage, at most 24% of equity in any one symbol:

1. **Defensive start** — 85% invested, equal weight across the universe,
   with a cash buffer so an opening drop costs less than buy-and-hold.
2. **Trend filter** — from bar 18, every 12 bars each symbol must hold its
   close above its 24-bar EMA with its 8-bar EMA above the 24-bar EMA.
   Symbols whose trend breaks are sold to cash.
3. **Rotation** — eligible symbols that are underweight are topped up
   toward an equal share of a 95% exposure target. Holdings already at
   weight are left alone, keeping turnover and fees low.
4. **Completion pass** — because sell proceeds cannot fund buys in the same
   reply, one extra pass on the next bar finishes a rotation's buys.
5. **Guardrail safeguard** — a small late rotation guarantees the
   minimum-trades requirement even in a flat market.

On the kit's dev window the strategy loses far less than buy-and-hold in
the downtrend (roughly -4% vs -8.6% in local simulation) while still
participating when trends turn up.

## Running

`main.ts` is a single-file Node 22 bot speaking the bars-replay line
protocol on stdin/stdout. It is deterministic: no clock, no environment,
no randomness, no network.
