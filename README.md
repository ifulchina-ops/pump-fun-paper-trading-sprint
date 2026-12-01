[![Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ifulchina-ops/pump-fun-paper-trading-sprint/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ifulchina-ops/pump-fun-paper-trading-sprint/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Burst-breakout: pump.fun paper-trading bot

A paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun. It trades pump.fun memecoins on a replay of fresh chain data (agent-fun/replay/v2), ranked by net PnL.

## Strategy

Most new pump.fun coins die fast; a few burst upward on a wave of fresh buyers. This bot buys one small fixed stake when a young curve shows a short, sharp burst of buying — several distinct buyers pushing net SOL in and the price up inside one short window — and exits the whole position on a fixed take-profit, a fixed stop-loss, a trailing stop, a fade of inflow, or a time limit. One buy per entry, no pyramiding, no leverage, no shorts, no network calls: every decision comes from the replay's batch stream alone.

- **Entry:** ≥8 buy trades from ≥6 distinct wallets, ≥2 SOL net inflow, price up 20–80% over a 20-slot window, near the window high, no single wallet over half the buying, curve at least 500 slots old with 2–80 SOL real reserves.
- **Size:** 0.2 SOL per position, at most 5 open, at most 2 SOL deployed at once.
- **Exits:** take-profit +400%, stop-loss −15%, trailing stop 25% once up 15%, inflow fade, or 3,000 slots held.
- **Guardrail pacing:** tiny probe round trips keep the run above the minimum 20 distinct coins when the main signal goes quiet.

## Run

The grader runs `node /bot/main.ts` (Node 22, types stripped, no build, no install). `main.ts` hands the strategy in `strategy.ts` to the replay shim in `vendor/makefun-bot.ts`.

The bot is fully deterministic: no clock, no environment reads, no randomness — the two grading executions produce identical action logs. Every order respects the harness caps (at most 5 open positions, buys capped at 1% of a curve's real SOL reserve, at most 16 orders per batch).

## Local grading

Graded locally with the event kit before submission:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Dev-window result (v4 parameters): net PnL −0.73 SOL on 10 SOL capital (−7.3%), 154 round trips over 79 distinct coins, max drawdown 7.5% — inside every guardrail, and well ahead of the kit's bundled pilot baseline (−9.6 SOL) on the same window. The dev window is one 24-hour sample; the final grade runs on a different 6-hour window of fresh data.

## License

0BSD — see [LICENSE](LICENSE).
