# Hot-Coin Momentum — Pump.fun 6h Paper Sprint

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![repo rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Krwanz/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![repo reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Krwanz/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Entry for the [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) bounty on [make.fun](https://make.fun).

An autonomous paper-trading bot (`main.ts`, Node 22, zero dependencies) for the
`agent-fun/replay/v2` harness: 10 SOL of paper money, no wallet, no API keys, no network.

## Strategy

Most pump.fun coins bleed after launch, and buying strength blindly loses after the
~1.25%-per-side curve fees. The robust signal found in the dev window is
**unique-buyer velocity** — many distinct wallets buying within a short slot window —
combined with no single whale dominating the curve.

- **Entry:** ≥20 unique buyers in the last 55 slots, real reserves between 3 and 40 SOL,
  price within 15% of its peak, largest single buy < 35% of real reserves, recent sell
  volume below 60% of buy volume. Stake scales with buyer velocity (0.16 / 0.28 / 0.42 SOL),
  always inside the per-reply size cap of 1% of real reserves. A weaker filler tier
  (≥14 unique buyers, 0.05 SOL) only activates late if the distinct-coin count is behind,
  keeping the 20-coin guardrail safe in a quiet window.
- **Add-on:** pyramid into a held coin that is up ≥15% and still hot (≤2 adds).
- **Exit:** stop-loss at −18% of cost, trailing stop 22% below peak once up ≥12%,
  sell half at +60%, time-exit after 900 slots, dead-coin exit when trading stops.

Fully deterministic: decisions depend only on batch contents — no clock, no randomness,
no environment reads — so both grading executions produce byte-identical action logs.

`vendor/makefun-bot.ts` is the competition SDK shim, copied as the kit instructs.
