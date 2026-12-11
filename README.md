# Pump Sprint — Selective Momentum Paper Bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/akhmad045/pump-sprint-20261211-2241/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/akhmad045/pump-sprint-20261211-2241/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Entry for the make.fun bounty
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
(referral code `4g7knchf`). Paper money only: the bot trades a simulated
10 SOL portfolio against the harness's pump.fun chain replay. It never
touches a real wallet, signs a real transaction, or uses the network.

## Strategy

Capital preservation with selective upside, built for a 6-hour unseen
replay ranked by net PnL where a paid place requires finishing above
holding cash:

- **Proven-demand entries only.** A coin must already have built a real
  reserve, attracted many unique buyers quickly (young, fast tapes are
  preferred: the strongest tier needs ≥60 unique buyers within ~1500
  slots), and show buy-dominated recent flow (≥65–72% of the last 600
  slots' volume, net positive) without having run up parabolically from
  launch. Creator sells, one-whale tapes, and stale tapes are rejected
  outright.
- **One entry per coin, ever.** No averaging down and no re-entries, so a
  single rug cannot compound.
- **Mechanical exits.** Hard stop-loss (−12%), take-profit (+25%),
  trailing stop armed at +10% (7% give-back), reserve-collapse exit,
  idle-tape exit, and a max-hold time exit. Positions cannot ride a dump
  to zero.
- **Guardrail pacing.** The bounty requires round trips of ≥0.01 SOL on
  at least 20 coins. Entries are paced across the window (small 0.12 SOL
  selective trades, larger stakes only on the strongest tapes), and if
  qualifying tapes are scarce late in the window the gates relax in tiers
  rather than miss the 20-coin bar.
- **Portfolio brake.** If marked equity falls below 9.35 SOL stakes
  halve; below 8.85 SOL momentum entries stop.
- **Deterministic.** No clock, environment, or randomness; identical
  inputs produce byte-identical orders.

## Layout

- `main.ts` — entrypoint (Node 22, type-stripped TypeScript, no build).
- `strategy.ts` — the strategy: tape tracking, entry scoring, exits.
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, unmodified.
- `test/strategy.test.ts` — self-tests: `node --test test/strategy.test.ts`.

## License

MIT — see [LICENSE](LICENSE).
