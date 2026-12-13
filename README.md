# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/maelaozera/pump-fun-paper-sprint-sharpest-6h-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/maelaozera/pump-fun-paper-sprint-sharpest-6h-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the make.fun bounty above: a deterministic paper-trading bot for
the 6-hour pump.fun curve replay (10 SOL bankroll, agent-fun/replay/v2).

## Strategy

Early-momentum sniper written from scratch in `main.ts` (no vendor SDK; the
replay protocol is spoken directly over stdin/stdout):

- Track every new curve: price path, distinct buyers/sellers, buy vs sell
  SOL flow (with a decaying recent-flow window), and real SOL reserve.
- Enter only after a visible crowd forms: at least 5 buys from 4 distinct
  buyers, buy/sell volume ratio above 2.5, price up 3%-45% from its first
  print, real reserve at least 0.7 SOL, and no single whale dominating flow.
  Dev-window grade-local: +0.058 SOL over 35 round-tripped coins.
- Stake 0.03-0.24 SOL scaled by a momentum score, capped by the harness
  order-size limit; at most 5 concurrent positions, at most 2 entries per
  mint, with a cooldown after each exit.
- Exit on hard stop (-30%), take profit (+160%), trailing stop (armed at
  +45%, fires 24% off the peak), time stop, stale curve, or a flow flip.
- Stop opening positions late in the window and flatten near the end so
  the guardrails (20+ round-tripped coins, drawdown under 50%) stay safe.

## Run

`node main.ts` speaks the replay protocol on stdin/stdout. Grade locally
with the competition kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo>`.

## License

MIT, see `LICENSE`.
