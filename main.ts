// Dip-buy / washout-capitulation strategy for the Solana 1H Bar Paper Sprint.
// The dev window (136 hourly bars over 7 assets) is mostly bearish: buy-and-hold
// loses. Top entries stay mostly in cash, buy a "washout" dip bar (a down bar whose
// close falls far below its short rolling mean), and take profit quickly with tight
// stops, re-entering after a stop-out.
//
// All indicators run in float64 on + - * / and Math.sqrt alone, so the same bars
// give the same orders run after run. No clock, no env, no Math.random.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ parameters
const LOOKBACK = 8;            // rolling window (bars) for the mean/stdev baseline
const DIP_K = 1.35;            // close must be this many stdev below the rolling mean
const DIP_MIN_BAR_DROP = 0.004; // and the bar itself must be a real down bar (>= 0.4%)
const MAX_SLIPPAGE_BPS = 500;  // 5%: generous, fills through gap downs, still bounded
const TAKE_PROFIT = [103n, 100n]; // sell when value >= 103/100 of cost  (+3%)
const STOP_LOSS   = [975n, 1000n];// sell when value <= 975/1000 of cost (-2.5%)
const MAX_POSITIONS = 3;       // spread across at most 3 symbols
const SLICE_DIVISOR = 3n;      // each entry ~ equity / 3, capped by max_weight_bps

// ------------------------------------------------------------------ per-symbol state
interface Series {
  closes: number[];            // last LOOKBACK closes, oldest first
  open: number;                // this bar's open (to detect a down bar)
  last: number;                // this bar's close
}

const series = new Map<string, Series>();

/** Fold one bar into its symbol's series. */
function push(symbol: string, o: number, c: number): void {
  let s = series.get(symbol);
  if (s === undefined) series.set(symbol, (s = { closes: [], open: o, last: c }));
  s.open = o;
  s.last = c;
  s.closes.push(c);
  if (s.closes.length > LOOKBACK) s.closes.shift();
}

/** z-score of the latest close vs the rolling window, or null before LOOKBACK bars. */
function zScore(s: Series): number | null {
  if (s.closes.length < LOOKBACK) return null;
  let mean = 0;
  for (const x of s.closes) mean += x;
  mean /= LOOKBACK;
  let variance = 0;
  for (const x of s.closes) {
    const d = x - mean;
    variance += d * d;
  }
  variance /= LOOKBACK;
  const sd = Math.sqrt(variance);
  if (sd === 0) return null;
  return (s.last - mean) / sd;
}

/** True when this bar is a washout/dip: far below the rolling mean AND a down bar. */
function isDip(s: Series): boolean {
  if (s.closes.length < LOOKBACK) return false;
  const z = zScore(s);
  if (z === null || z > -DIP_K) return false;
  return s.last < s.open * (1 - DIP_MIN_BAR_DROP);
}

// ------------------------------------------------------------------ the bot
await runBars({
  onBatch(state, batch) {
    // 1. Fold this batch's bars into per-symbol series.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar.symbol, Number(bar.o), Number(bar.c));
      fresh.add(bar.symbol);
    }

    const { caps, fees } = state.hello;

    // 2. Exit checks first: take profit / stop loss on held positions.
    const sells: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      if (!fresh.has(symbol)) continue;
      const value = state.value(symbol, held.qty);
      const tp = value * TAKE_PROFIT[1] >= held.cost * TAKE_PROFIT[0];
      const sl = value * STOP_LOSS[1] <= held.cost * STOP_LOSS[0];
      if (tp || sl) sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    // 3. Entries: buy the deepest dip among symbols it does not hold.
    const candidates: { symbol: string; z: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined || !fresh.has(symbol)) continue;
      const z = zScore(s);
      if (z === null) continue;
      if (isDip(s)) candidates.push({ symbol, z });
    }
    // Deepest dip (most negative z) first.
    candidates.sort((a, b) => a.z - b.z);

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    let room = MAX_POSITIONS - state.positions.size;
    let cash = state.cash;
    for (const cand of candidates) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = state.equity / SLICE_DIVISOR;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      if (slice > byWeight) slice = byWeight;
      if (slice > cash) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }

    return orders;
  },
});
