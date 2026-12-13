# Breakout Ladder — Pump.fun 6h Paper Sprint

[![competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/gshop0164-commits/pump-sprint-14dec-c/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/gshop0164-commits/pump-sprint-14dec-c/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A breakout paper-trading bot for the make.fun Pump.fun replay sprint.
It tracks each coin's pre-break high, buys when price trades through
that high on expanding buy volume from several wallets, then ladders
out: 40% banked at +60%, the runner kept behind a multiplicative
trailing stop so a genuine runner pays for the false breaks.

Entry point: `main.ts` (Node 22+, no dependencies), speaking the
agent-fun/replay/v2 protocol over stdin/stdout.
