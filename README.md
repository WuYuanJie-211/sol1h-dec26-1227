# sol1h-dec26-1227

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounties/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/WuYuanJie-211/sol1h-dec26-1227/rank.svg)](https://make.fun/bounties/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/WuYuanJie-211/sol1h-dec26-1227/reward.svg)](https://make.fun/bounties/u-bryanphan-solana-1h-bar-paper-00ada55c)

Paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL). Paper money only; no real funds,
no network access, no environment secrets.

## Strategy

Cross-sectional washout rotation over the seven hourly Solana assets
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF):

- Every 12 bars, rank the universe by trailing 24h log return and hold the
  four weakest names at near-equal weight, gross exposure about 96% of
  equity, each name capped at 24.5% (inside the 2500 bps weight cap).
- Weakest-first rotation harvests mean reversion after a washout and
  laggard catch-up in an uptrend, while staying invested enough to keep
  pace with a buy-and-hold basket when the market rises.
- A 1.5%-of-equity rebalance band keeps fees and pool impact from being
  paid for noise; sells are emitted before buys and buys are sized against
  cash on hand.

Risk overlays, all causal and deterministic:

- **Equity lock** — once peak equity is up at least 4% on starting capital,
  a 1.5% give-back from that peak cuts gross exposure to about 25% for the
  rest of the run, banking most of a prize-scale gain.
- **Drawdown stop** — equity down 10% from start flattens everything, well
  inside the 25% guardrail.
- **Stale-bar watchdog** — a held symbol with no fresh bar for 3 batches is
  sold out at the next opportunity.

## Protocol

`main.ts` speaks `agent-fun/bars-replay/v1` directly: newline-delimited
JSON on stdin (`hello`, `batch`..., `done`), one reply per batch on stdout
echoing its `seq`. Orders decided on a batch fill at the next bar's open.
The bot reads no clock, environment, or randomness, so two runs on the same
input produce byte-identical replies.

Run it with Node 22.18 or later: `node main.ts`.
