// Pump.fun 6h Paper Sprint entry: selective-momentum paper-trading bot.
// Strategy and design notes live in strategy.ts; the wire shim is the kit's
// vendor/makefun-bot.ts. Paper money only: this bot only answers replay
// batches with buy/sell orders against the harness's simulated portfolio.
import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
