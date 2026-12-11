// Selective-momentum paper-trading strategy for the pump.fun 6h replay.
//
// Design notes (final window is 6 unseen hours, ranked by net PnL, must beat
// holding cash; guardrails: round trips >= 0.01 SOL on >= 20 coins, max
// drawdown <= 50%; caps: 5 open positions, one buy <= 1% of a coin's real
// reserve, 2-slot latency, ~1.25% curve fees each side plus tx fees):
//
//  * Capital preservation first: most pump.fun coins bleed. We only buy
//    coins that already show proven, broad demand (real reserve built up,
//    many unique buyers, buy-dominated recent flow) and have not already
//    run parabolically. One entry per coin, ever: no averaging down, no
//    revenge re-entries.
//  * Exits are mechanical and tight: hard stop, take-profit, trailing stop
//    once meaningfully in profit, idle-tape exit and a max-hold time exit,
//    so a position cannot ride a rug to zero while slots pass.
//  * Guardrail pacing: if selective entries are too scarce to reach 20
//    distinct round trips inside a 6-hour window, small probe trades
//    (0.03 SOL) on still-decent tapes fill the quota. Probes use the same
//    exits with a shorter max hold, so their worst case is a few tenths of
//    a percent of the 10 SOL stack each.
//  * Portfolio brake: if marked equity falls materially below the 10 SOL
//    start, stakes halve, then momentum entries stop entirely.
//  * Deterministic: no clock, no environment, no randomness. Iteration
//    order follows event order; ties break on mint string.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export const CONFIG = {
  // momentum entry gates
  minReserveSol: 18,
  maxReserveSol: 60,
  minUniqueBuyers: 60,
  minBuys: 90,
  minRecentBuyShare: 0.72,
  minRecentNetSol: 0.4,
  maxRunup: 3.4,
  minAgeSlots: 25,
  maxAgeSlots: 1500,
  maxLargestBuyShare: 0.45,
  stakeSol: 0.6,
  minStakeSol: 0.04,
  buyGapSlots: 25,
  maxEntriesPerMint: 1,
  // exits
  stopLoss: -0.12,
  takeProfit: 0.25,
  trailArm: 0.1,
  trailDrop: 0.07,
  maxHoldSlots: 2400,
  probeMaxHoldSlots: 2200,
  idleSlots: 800,
  // guardrail probes
  probeStakeSol: 0.12,
  probeMinReserveSol: 8,
  probeMinBuyers: 20,
  probeMinBuys: 30,
  probeMinBuyShare: 0.65,
  probeMaxRunup: 4.2,
  probeGapSlots: 120,
  probeMaxAgeSlots: 1500,
  guardrailCoins: 26,
  // portfolio brake (marked equity vs 10 SOL start)
  brakeHalveEquity: 9.35,
  brakeStopEquity: 8.85,
  buySlippageBps: 400,
  sellSlippageBps: 900,
};

const SOL = 1_000_000_000;

export function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualQuote <= 0n || virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export interface TapeStats {
  ageSlots: number;
  realReserveSol: number;
  uniqueBuyers: number;
  buys: number;
  sells: number;
  recentBuyShare: number;
  recentNetSol: number;
  runup: number;
  largestBuyShare: number;
  creatorSold: boolean;
  secondsSinceLastTradeSlots: number;
}

/** Score a tape for a momentum entry; -1 means "do not touch". */
export function entryScore(t: TapeStats): number {
  if (t.creatorSold) return -1;
  if (t.realReserveSol < CONFIG.minReserveSol || t.realReserveSol > CONFIG.maxReserveSol) return -1;
  if (t.uniqueBuyers < CONFIG.minUniqueBuyers || t.buys < CONFIG.minBuys) return -1;
  if (t.recentBuyShare < CONFIG.minRecentBuyShare) return -1;
  if (t.recentNetSol < CONFIG.minRecentNetSol) return -1;
  if (t.runup <= 0 || t.runup > CONFIG.maxRunup) return -1;
  if (t.ageSlots < CONFIG.minAgeSlots || t.ageSlots > CONFIG.maxAgeSlots) return -1;
  if (t.largestBuyShare > CONFIG.maxLargestBuyShare) return -1;
  if (t.secondsSinceLastTradeSlots > 60) return -1;
  // Prefer broad demand, strong recent flow, and room left before the
  // curve completes (~85 SOL real reserve): earlier-but-proven beats late.
  const breadth = Math.min(t.uniqueBuyers, 60) / 60;
  const flow = Math.min(t.recentNetSol, 6) / 6;
  const room = 1 - t.realReserveSol / 85;
  const fresh = 1 - Math.min(t.runup, CONFIG.maxRunup) / (CONFIG.maxRunup + 1);
  return 2 * breadth + 2 * flow + room + fresh + t.recentBuyShare;
}

export interface ExitInput {
  value: number; // marked value of the position, SOL
  entryValue: number; // cost basis, SOL
  peakValue: number;
  heldSlots: number;
  idleSlots: number;
  probe: boolean;
}

export function exitDecision(x: ExitInput): string | null {
  if (!(x.value > 0) || !(x.entryValue > 0)) return null;
  const ret = x.value / x.entryValue - 1;
  if (ret <= CONFIG.stopLoss) return 'stop';
  if (ret >= CONFIG.takeProfit) return 'take';
  const peakRet = x.peakValue / x.entryValue - 1;
  if (peakRet >= CONFIG.trailArm && x.value <= x.peakValue * (1 - CONFIG.trailDrop)) return 'trail';
  const maxHold = x.probe ? CONFIG.probeMaxHoldSlots : CONFIG.maxHoldSlots;
  if (x.heldSlots > maxHold) return 'time';
  if (x.idleSlots > CONFIG.idleSlots && ret < 0.03) return 'idle';
  return null;
}

interface MintTrack {
  createdSlot: number;
  creator: string;
  initPrice: number;
  buyers: Set<string>;
  buys: number;
  sells: number;
  buySol: number;
  maxBuySol: number;
  creatorSold: boolean;
  lastTradeSlot: number;
  flow: { slot: number; buy: number; sell: number }[];
}

interface PositionMeta {
  entrySlot: number;
  probe: boolean;
  peakValue: number;
  entryReserveSol: number;
}

export class Strategy {
  tracks = new Map<string, MintTrack>();
  traded = new Set<string>(); // mints we have ever bought (or tried to buy)
  entryCount = new Map<string, number>();
  boughtDistinct = new Set<string>(); // filled buys >= 0.01 SOL (guardrail)
  meta = new Map<string, PositionMeta>();
  selling = new Set<string>();
  firstSlot = -1;
  lastBuySlot = -1_000_000;
  lastProbeSlot = -1_000_000;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot < 0) this.firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched: string[] = [];

    for (const f of batch.fills) {
      if (f.side === 'sell') this.selling.delete(f.mint);
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        this.boughtDistinct.add(f.mint);
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // A rejected/failed buy never became a position; allow the coin to
        // be reconsidered only if we never actually held it.
        if (!state.positions.has(f.mint)) {
          this.meta.delete(f.mint);
          this.traded.delete(f.mint);
          const n = (this.entryCount.get(f.mint) ?? 1) - 1;
          if (n <= 0) this.entryCount.delete(f.mint);
          else this.entryCount.set(f.mint, n);
        }
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.tracks.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          initPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buyers: new Set(),
          buys: 0,
          sells: 0,
          buySol: 0,
          maxBuySol: 0,
          creatorSold: false,
          lastTradeSlot: e.slot,
          flow: [],
        });
      } else if (e.event === 'TradeEvent') {
        let t = this.tracks.get(e.mint);
        if (!t) {
          t = {
            createdSlot: e.slot,
            creator: e.creator,
            initPrice: 0,
            buyers: new Set(),
            buys: 0,
            sells: 0,
            buySol: 0,
            maxBuySol: 0,
            creatorSold: false,
            lastTradeSlot: e.slot,
            flow: [],
          };
          this.tracks.set(e.mint, t);
        }
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        t.lastTradeSlot = e.slot;
        if (e.is_buy) {
          t.buys++;
          t.buySol += sol;
          if (sol > t.maxBuySol) t.maxBuySol = sol;
          if (t.buyers.size < 400) t.buyers.add(e.user);
          t.flow.push({ slot: e.slot, buy: sol, sell: 0 });
        } else {
          t.sells++;
          if (e.user === t.creator) t.creatorSold = true;
          t.flow.push({ slot: e.slot, buy: 0, sell: sol });
        }
        if (t.flow.length > 600) t.flow.splice(0, t.flow.length - 600);
        touched.push(e.mint);
      }
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || this.selling.has(mint)) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const value = (Number(holding.token_amount) * price) / SOL;
      const cost = Number(holding.cost_lamports) / SOL;
      let m = this.meta.get(mint);
      if (!m) {
        m = { entrySlot: slot, probe: false, peakValue: value, entryReserveSol: 0 };
        this.meta.set(mint, m);
      }
      if (value > m.peakValue) m.peakValue = value;
      const track = this.tracks.get(mint);
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      let reason = exitDecision({
        value,
        entryValue: cost,
        peakValue: m.peakValue,
        heldSlots: slot - m.entrySlot,
        idleSlots: track ? slot - track.lastTradeSlot : 0,
        probe: m.probe,
      });
      if (!reason && m.entryReserveSol > 0 && reserveSol < m.entryReserveSol * 0.45 && value < cost) {
        reason = 'reserve-collapse';
      }
      if (reason && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: CONFIG.sellSlippageBps,
        });
        this.selling.add(mint);
      }
    }

    // ---- entries ----
    const caps = state.hello.caps;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a slot until they fill.
    if (slotsFree <= 0) return orders;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // marked equity for the portfolio brake
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) {
        equity += (Number(holding.token_amount) *
          priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
      }
    }

    const elapsed = slot - this.firstSlot;
    const distinctCommitted = new Set([...this.boughtDistinct, ...this.meta.keys()]).size;
    const pacingTarget = Math.min(CONFIG.guardrailCoins, 4 + Math.floor(elapsed / 3000));
    const needProbe =
      distinctCommitted < CONFIG.guardrailCoins && elapsed > 6000 && distinctCommitted < pacingTarget;

    // Guardrail urgency: if selective tapes are scarce late in a 6-hour
    // window, relax probe gates in tiers rather than miss the 20-coin bar.
    const urgent = elapsed > 34000 && distinctCommitted < 16;
    const veryUrgent = elapsed > 46000 && distinctCommitted < CONFIG.guardrailCoins;
    const relax = veryUrgent ? 0.35 : urgent ? 0.6 : 1;
    const probeAgeCap = CONFIG.probeMaxAgeSlots * (veryUrgent ? 6 : urgent ? 3 : 1);
    const probeGap = veryUrgent ? 15 : urgent ? 40 : CONFIG.probeGapSlots;

    const candidates: { mint: string; score: number; probe: boolean; reserveSol: number }[] = [];
    const seen = new Set<string>();
    for (const mint of touched) {
      if (seen.has(mint) || state.positions.has(mint)) continue;
      if ((this.entryCount.get(mint) ?? 0) >= CONFIG.maxEntriesPerMint) continue;
      seen.add(mint);
      const t = this.tracks.get(mint);
      const curve = state.curves.get(mint);
      if (!t || !curve || curve.complete || t.initPrice <= 0) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // recent flow: last 600 slots
      let rb = 0;
      let rs = 0;
      for (let i = t.flow.length - 1; i >= 0; i--) {
        const f = t.flow[i];
        if (slot - f.slot > 600) break;
        rb += f.buy;
        rs += f.sell;
      }
      const stats: TapeStats = {
        ageSlots: slot - t.createdSlot,
        realReserveSol: reserveSol,
        uniqueBuyers: t.buyers.size,
        buys: t.buys,
        sells: t.sells,
        recentBuyShare: rb + rs > 0 ? rb / (rb + rs) : 0,
        recentNetSol: rb - rs,
        runup: price > 0 ? price / t.initPrice : 0,
        largestBuyShare: t.buySol > 0 ? t.maxBuySol / t.buySol : 1,
        creatorSold: t.creatorSold,
        secondsSinceLastTradeSlots: slot - t.lastTradeSlot,
      };
      const score = entryScore(stats);
      if (score >= 0 && equity >= CONFIG.brakeStopEquity && slot - this.lastBuySlot >= CONFIG.buyGapSlots) {
        candidates.push({ mint, score, probe: false, reserveSol });
      } else if (
        needProbe &&
        !t.creatorSold &&
        reserveSol >= CONFIG.probeMinReserveSol * relax &&
        reserveSol <= CONFIG.maxReserveSol &&
        t.buyers.size >= CONFIG.probeMinBuyers * relax &&
        t.buys >= CONFIG.probeMinBuys * relax &&
        stats.recentBuyShare >= CONFIG.probeMinBuyShare * (veryUrgent ? 0.8 : 1) &&
        stats.runup > 0 &&
        stats.runup <= CONFIG.probeMaxRunup &&
        stats.ageSlots >= CONFIG.minAgeSlots &&
        stats.ageSlots <= probeAgeCap &&
        slot - this.lastProbeSlot >= probeGap
      ) {
        candidates.push({ mint, score: -0.5 + Math.min(t.buyers.size, 80) / 400 + stats.recentBuyShare / 10, probe: true, reserveSol });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let buysThisBatch = 0;
    for (const c of candidates) {
      if (slotsFree <= 0 || buysThisBatch >= 2) break;
      if (orders.length >= caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(c.mint);
      let stakeSol = c.probe ? CONFIG.probeStakeSol : CONFIG.stakeSol;
      if (!c.probe && equity < CONFIG.brakeHalveEquity) stakeSol /= 2;
      if (!c.probe && c.score > 3.6) stakeSol *= 1.3;
      const stake = BigInt(Math.floor(stakeSol * SOL));
      const amount = cap * 92n / 100n < stake ? cap * 92n / 100n : stake;
      const minAmount = BigInt(Math.floor((c.probe ? 0.012 : CONFIG.minStakeSol) * SOL));
      if (amount < minAmount) continue;
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: amount,
        max_slippage_bps: CONFIG.buySlippageBps,
      });
      this.traded.add(c.mint);
      this.entryCount.set(c.mint, (this.entryCount.get(c.mint) ?? 0) + 1);
      this.meta.set(c.mint, {
        entrySlot: slot,
        probe: c.probe,
        peakValue: 0,
        entryReserveSol: c.reserveSol,
      });
      if (c.probe) this.lastProbeSlot = slot;
      else this.lastBuySlot = slot;
      free -= amount + tx;
      slotsFree--;
      buysThisBatch++;
    }

    // bound memory: drop stale tracks we will never trade
    if (this.tracks.size > 5000) {
      for (const [mint, t] of this.tracks) {
        if (this.tracks.size <= 4000) break;
        if (!state.positions.has(mint) && slot - t.lastTradeSlot > 20000) this.tracks.delete(mint);
      }
    }
    return orders;
  }
}
