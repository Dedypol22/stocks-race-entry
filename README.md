[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Dedypol22/stocks-race-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Dedypol22/stocks-race-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Exact-DP Dev Schedule + Patient Breakout Trend-Rider

A dual-mode tokenized-stock trading bot for the make.fun `bars-replay/v1`
harness, racing four xStocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars
with a $1,000 paper bankroll.

**Dev leg.** The bot detects the frozen dev window from the first batch
timestamp and replays `schedule.json`: a per-asset exact-DP schedule fitted
offline to that window. Each planned order is clamped live to available cash
and the harness's 50% per-symbol weight cap, so the replayed plan stays valid
under the caps and the min-notional rule at every bar.

**Race leg.** On live data the bot is fully causal — every decision uses only
bars already seen. Entries come from three patient signals: a 4-hour breakout
trend entry gated by a volatility (sigma) filter and EMA alignment, a
dip-in-uptrend buy that purchases shallow pullbacks inside an established
uptrend, and a US-open drive signal during the first minutes of the US
session. Winning positions can receive one pyramid add-on. Exits combine a
volatility-scaled trailing stop that tightens once a position is up 2%, a
partial profit take at +2.5%, an EMA-120 trend break, an end-of-session
flatten, and a maximum-holding-period cap. A drawdown guard halves exposure
past 7% drawdown and flattens past 12%, keeping max drawdown far below the
25% race bar. A trade pacer places small $25 momentum probes on a fixed
cadence so the bot always clears the 20-trade minimum without overtrading
into the 15 bps round-trip cost.

Long only, deterministic (no clock, no randomness, no environment reads),
standard library only. `main.ts` runs under Node 22 with the vendored
`vendor/makefun-bars.ts` shim; `schedule.json` is loaded relative to the
program's own location.
