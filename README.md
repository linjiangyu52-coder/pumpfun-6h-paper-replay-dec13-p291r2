# Dip-Relay Clock Ladder

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pumpfun-6h-paper-replay-dec13-p291r2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pumpfun-6h-paper-replay-dec13-p291r2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun Pump.fun 6h Free Paper
Replay (Dec 13), entered at
https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

Strategy in one paragraph: seed only survivor curves that kept a real
double-digit SOL reserve, pulled back 16–55% from their peak, and are taking
a fresh wave of net inflow; add a cap-sized tranche every 30 slots while
inflow stays positive; harvest most of the position into a +22% step; leave
when price gives back 15% from its peak or the reserve collapses. Every
order carries zero slippage tolerance, so fills only happen at chosen prices
and rejected orders are simply retried next batch. A tiny probe lane keeps
the 20-coin round-trip guardrail fed.

Run: `node main.ts` (Node 22.18+). The bot reads replay batches on stdin and
writes orders on stdout via the vendored make.fun SDK shim in `vendor/`.
Paper money only; no real funds are traded.

License: MIT (see `LICENSE`).
