# makefun-pump-sprint-1221

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/theo1603/makefun-pump-sprint-1221/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/theo1603/makefun-pump-sprint-1221/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint
(`pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL after fees,
with a minimum bar of round trips of at least 0.01 SOL on at least 20 coins
and at most 50% drawdown). Paper only: no real funds, no wallet, no keys.

## Strategy: rebound after cooldown

Fresh pump.fun curves mostly bleed, and every round trip pays the bonding
curve fee twice, so this bot never chases a launch or a vertical candle. It
waits for a curve that has already gathered 6–60 SOL of real reserve from at
least 25 distinct buyers, let its price cool to at most 88% of its own peak,
and then recovered at least 5% off its recent trough while the last ~1,500
slots of flow stayed buy-led (at least 6 distinct recent buyers, sells at
most 70% of buys) and the creator has never sold. Candidates touched in a
batch are scored on breadth, dip depth, flow balance and rebound strength,
and only the best few are bought — one buy per coin ever, sized up to
0.7 SOL but bound by the harness's 1%-of-real-reserve order cap, at most
five positions open. Exits are mechanical: +12% take-profit, a wide −45%
hard stop (tight stops whipsaw out of dips that recover), a trailing stop
that arms at +10% and leaves on an 8-point give-back, a breakeven floor
that exits at cost +2% once a position has been up 9%, a cut if the real
reserve drains 28% from its held peak, an immediate exit on a creator sale,
and a 2,500-slot time stop so a dead coin cannot squat in a position slot.
If entries fall behind the pace the 20-coin guardrail needs over a 6-hour
window, the entry net widens in steps — starting a little earlier than
the bare pace, so a late rejected buy cannot strand the count exactly on
the bar; very late in the window new buys stop unless the guardrail is
still unmet. Slots are the only clock: no randomness, no network, no
environment reads, so two runs of the same
replay produce identical orders.

On the kit's dev window the tuned parameters grade at about +0.94 SOL net
PnL over 105 coins with the late-window stop disabled for tuning (the dev
window is far longer than the 6-hour final), versus −0.019 SOL for the
equal-weight house baseline and 0 for hold-cash.

## Layout

- `main.ts` — the whole strategy; the grader runs `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte
  for byte; it owns the `agent-fun/replay/v2` wire protocol.
- `LICENSE` — MIT.

## Run

The entrypoint speaks the replay protocol on stdin/stdout (one `hello`,
then a `batch` per slot answered with one reply of orders, then `done`).
Node 22.18 or later runs the TypeScript as it is:

```sh
node main.ts
```
