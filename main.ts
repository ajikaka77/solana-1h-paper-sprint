// Dip-buy / washout-capitulation paper-trading bot for the Solana 1H Bar Paper Sprint.
// Strategy: buy a washout dip (a real down bar whose close is far below its short
// rolling mean) and exit quickly on take-profit or stop-loss; stay in cash otherwise.
//
// Deterministic: only + - * / and Math.sqrt on bar data. No clock, no env, no randomness.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ parameters
const LOOKBACK = 6;             // rolling window (bars) for mean/stdev baseline
const DIP_K = 2.0;              // close must be this many stdev below the rolling mean
const DOWN_BAR_RATIO = 0.996;   // and the bar must be a real down bar: close < open * 0.996
const MAX_SLIPPAGE_BPS = 500;   // 5% slippage cap (bounds move + impact)
const TAKE_PROFIT_NUM = 105n;   // sell when value * 100 >= cost * 105  (+5%)
const TAKE_PROFIT_DEN = 100n;
const STOP_LOSS_NUM = 965n;     // sell when value * 1000 <= cost * 965 (-3.5%)
const STOP_LOSS_DEN = 1000n;
const MAX_POSITIONS = 3;        // max simultaneous open positions
const SLICE_DIVISOR = 3n;       // each entry targets ~ equity / 3

// ------------------------------------------------------------------ per-symbol state
interface Series {
  closes: number[]; // last LOOKBACK closes, oldest first
  open: number;     // this bar's open
  close: number;    // this bar's close
}

const series = new Map<string, Series>();

function pushBar(symbol: string, o: number, c: number): void {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], open: o, close: c };
    series.set(symbol, s);
  }
  s.open = o;
  s.close = c;
  s.closes.push(c);
  if (s.closes.length > LOOKBACK) s.closes.shift();
}

/** Compute rolling mean and population standard deviation for a window of closes. */
function rollingMeanStdDev(values: number[]): { mean: number; sd: number } | null {
  if (values.length === 0) return null;
  let mean = 0;
  for (const x of values) mean += x;
  mean /= values.length;
  let variance = 0;
  for (const x of values) {
    const d = x - mean;
    variance += d * d;
  }
  variance /= values.length;
  const sd = Math.sqrt(variance);
  if (sd === 0) return null;
  return { mean, sd };
}

function zScore(s: Series): number | null {
  if (s.closes.length < LOOKBACK) return null;
  const stats = rollingMeanStdDev(s.closes);
  if (stats === null) return null;
  return (s.close - stats.mean) / stats.sd;
}

function isWashoutDip(s: Series): boolean {
  if (s.closes.length < LOOKBACK) return false;
  // Real down bar: close materially below open.
  if (!(s.close < s.open * DOWN_BAR_RATIO)) return false;
  const z = zScore(s);
  if (z === null) return false;
  return z <= -DIP_K;
}

/** Exit held positions that hit take-profit or stop-loss on this batch's fresh bars. */
function collectExitOrders(state: BarsState, fresh: Set<string>): SellInput[] {
  const sells: SellInput[] = [];
  for (const [symbol, held] of state.positions) {
    // Only evaluate symbols with a fresh bar this batch (no stale-bar decisions).
    if (!fresh.has(symbol)) continue;
    const value = state.value(symbol, held.qty);
    const takeProfit = value * TAKE_PROFIT_DEN >= held.cost * TAKE_PROFIT_NUM;
    const stopLoss = value * STOP_LOSS_DEN <= held.cost * STOP_LOSS_NUM;
    if (takeProfit || stopLoss) {
      sells.push({
        side: 'sell',
        symbol,
        qty: held.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return sells;
}

// ------------------------------------------------------------------ the bot
await runBars({
  onBatch(state: BarsState, batch) {
    // 1. Fold this batch's bars into per-symbol rolling history.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(bar.symbol, Number(bar.o), Number(bar.c));
      fresh.add(bar.symbol);
    }

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxOrders = caps.max_orders_per_bar;

    // 2. Exit checks first: free capital/risk before considering new entries.
    const sells = collectExitOrders(state, fresh);

    // 3. Entries: deepest washout dip first among symbols not currently held.
    const candidates: { symbol: string; z: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined) continue;
      if (!isWashoutDip(s)) continue;
      const z = zScore(s);
      if (z === null) continue;
      candidates.push({ symbol, z });
    }
    // Most negative z (deepest dip) first.
    candidates.sort((a, b) => a.z - b.z);

    const orders: (SellInput | BuyInput)[] = [];
    for (const sell of sells) {
      if (orders.length >= maxOrders) break;
      orders.push(sell);
    }

    // Count open positions after planned sells (a sell frees a slot once filled,
    // but conservatively only free slots for symbols we are selling now).
    const soldSymbols = new Set(sells.map((s) => s.symbol));
    let openCount = 0;
    for (const symbol of state.positions.keys()) {
      if (!soldSymbols.has(symbol)) openCount++;
    }
    let room = MAX_POSITIONS - openCount;
    let cash = state.cash;

    for (const cand of candidates) {
      if (room <= 0) break;
      if (orders.length >= maxOrders) break;

      // Size: min(equity/3, max_weight_bps*equity/10000, cash), skip below min notional.
      let slice = state.equity / SLICE_DIVISOR;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      if (slice > byWeight) slice = byWeight;
      if (slice > cash) slice = cash;
      if (slice < minNotional) break;

      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cash -= slice;
      room--;
    }

    return orders;
  },
});
