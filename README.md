# Pump.fun 6h Free Paper Replay: Second-Wind Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/shubings/makefun-pump-replay-20261215/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/shubings/makefun-pump-replay-20261215/reward.svg)

Competition: [Pump.fun 6h Free Paper Replay on make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the pump.fun replay template:
10 SOL of paper capital, a six-hour forward window, ranked by net
PnL. Paper money only — no real funds are traded, no wallet signs
anything.

The strategy buys the second wind: coins that proved demand, cooled
to 45–88% of their recent high, and are being bought again by
several distinct wallets, plus creator re-buys. It starts small
against roughly 1.25%-a-side curve fees, adds only into strength,
and exits on a +7% scalp, a -10% stop, a trailing stop, a creator
sell, a whale dump, or a 28-slot clock, riding near-complete
curves longer. Paced 0.011 SOL probes keep the 20-mint round-trip
guardrail satisfied without wasting capital on noise.

## Run

```bash
node main.ts
```

The grader drives `main.ts` over stdin/stdout with the replay
protocol; the bot is fully deterministic for a given tape.

## Files

- `main.ts` — protocol entry point.
- `strategy.ts` — the second-wind strategy.
- `vendor/` — harness types.
- `LICENSE` — MIT.
- `.makefun/owner.json` — entry wallet claim file.

Revised after a local replay run: exits and guardrail re-checked.
