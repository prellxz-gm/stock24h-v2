// stock24h-v2 — "Drift core, staged entry, 120-bar z-fade adds".
//
// Idea (measured on the dev window before any of this was written):
//  - There is no tradeable 1-minute edge here. 1m vol is 1-9 bp/bar against
//    a ~42 bp full-size round trip, lag-1 autocorrelation (+0.04..+0.31) and
//    the QQQX 60-bar continuation (68.6%) are step-process artefacts of
//    52-68% flat bars, and every active kit baseline loses on dev
//    (momentum -$36.41, ema-cross -$64.77, adx -$54.51, rsi-bollinger
//    -$31.87). The only durable return in the window is the drift itself:
//    equal-weight buy-and-hold nets +$1.96, TSLAX +1.33% / QQQX +0.51% /
//    SPYX +0.22% / NVDAX +0.15% over 24h.
//  - So the bot is a drift carrier first: a core of TSLAX 42.5% / QQQX
//    21.25% / SPYX 21.25% of capital (85% invested, 15% held back as a
//    tactical reserve), bought in three staged tranches (50% at the first
//    batch, 25% at +90 bars, 25% at +180 bars) so one minute's price does
//    not decide the whole entry. NVDAX is left out of the core on purpose:
//    it is the most volatile asset and its regular/AH session returns in
//    the window were negative, while TSLAX drifted in every session.
//  - The tactical sleeve fades only genuinely stretched moves, on the two
//    assets whose 60-bar moves are big enough to clear the round-trip
//    cost (NVDAX, TSLAX): when the 120-bar z-score of the close falls
//    below -1.5, buy |z|/1.5 x $40 of it (min $50, cap $400, and never
//    past the 50% per-position weight cap). A fade is skipped when the
//    30-bar realised vol is running hot (>1.8x its 120-bar mean) —
//    stretching into an expansion is a trend, not a reversion — and the
//    lot is sold when z recovers past -0.5, or at +1.2% / -1.2% from its
//    fill, or after 120 bars, or when vol spikes >2x. NVDAX reverts at
//    60 bars (variance ratio 0.845); the 15-minute-forward win rate of
//    buying a z<-2 dip is only 13-45% per asset, which is why the sleeve
//    is small, sized by |z|, and gated by the vol regime instead of
//    firing on every dip.
//  - Risk: no new tactical entries once equity is 5% under its peak, and
//    all tactical lots are flattened at 10% drawdown. The core is never
//    sold by the bot (only the harness flattens it at the end).
//
// Everything is deterministic: float64 indicators in fixed order, bigint
// money math, no clock, no randomness, no files, no network.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- round, measured parameters (not tuned to the dev window's turns) ----
const Z_WINDOW = 120; // bars behind the z-score
const Z_ENTER = -1.5; // fade a close this far below its 120-bar mean
const Z_EXIT = -0.5; // sell the fade once the price has mean-reverted here
const SIZE_BASE_USDC = 40; // $40 per unit of |z| / |Z_ENTER|
const SIZE_MIN_USDC = 50; // smallest tactical add
const SIZE_MAX_USDC = 400; // largest tactical add
const TAKE_BPS = 120; // +1.2% from the fill
const STOP_BPS = 120; // -1.2% from the fill
const MAX_HOLD_BARS = 120;
const VOL_HOT_ENTER = 1.8; // skip entries while 30-bar vol > 1.8x 120-bar vol
const VOL_HOT_EXIT = 2.0; // cut a fade while 30-bar vol > 2.0x 120-bar vol
const DD_HALT_BPS = 500; // stop new tactical entries at 5% drawdown
const DD_FLATTEN_BPS = 1000; // flatten tactical lots at 10% drawdown
const MAX_SLIPPAGE_BPS = 200; // 2% past the close the order was decided on
const TACTICAL = ['NVDAX', 'TSLAX'];
// Core weights in basis points of starting capital (85% invested).
const CORE_BPS: Record<string, number> = { TSLAX: 4250, QQQX: 2125, SPYX: 2125 };
// Staged entry: 50% of the core at the first batch, 25% at +90, 25% at +180.
const TRANCHES: Array<{ atSeq: number; shareNum: number; shareDen: number }> = [
  { atSeq: 0, shareNum: 1, shareDen: 2 },
  { atSeq: 90, shareNum: 1, shareDen: 4 },
  { atSeq: 180, shareNum: 1, shareDen: 4 },
];

const QUOTE_UNIT = 1_000_000n; // 1 USDC in quote units

interface Series {
  closes: number[]; // raw closes (price_scale units), oldest first, max Z_WINDOW
  absLogRet: number[]; // |log return| per bar, oldest first, max Z_WINDOW
  lastClose: number | null;
}

interface TacticalLot {
  qty: bigint;
  entryPrice: bigint; // fill price, raw units
  entrySeq: number;
  exiting: string | null; // client_id of a sell order awaiting its fill report
}

const series = new Map<string, Series>();
// Tactical lots the bot itself holds, per symbol (the harness merges them
// with the core position, so the bot tracks its own lots separately).
const tactical = new Map<string, TacticalLot[]>();
// client_id -> { kind, symbol, notional } for buys not yet reported filled.
const pendingBuys = new Map<string, { kind: 'core' | 'tact'; symbol: string }>();
// client_id -> { symbol, qty } for sells not yet reported filled. A lot is
// only dropped from `tactical` once its sell fill is confirmed: a rejected
// sell leaves the lot held, so it is offered again on the next bar instead
// of being forgotten while still owned.
const pendingSells = new Map<string, { symbol: string; qty: bigint }>();
let peakEquity: bigint | null = null;
let trancheIdx = 0;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], absLogRet: [], lastClose: null };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(bar: Bar): void {
  const s = seriesFor(bar.symbol);
  const c = Number(bar.c);
  if (s.lastClose !== null && s.lastClose > 0 && c > 0) {
    s.absLogRet.push(Math.abs(Math.log(c / s.lastClose)));
    if (s.absLogRet.length > Z_WINDOW) s.absLogRet.shift();
  }
  s.closes.push(c);
  if (s.closes.length > Z_WINDOW) s.closes.shift();
  s.lastClose = c;
}

/** z-score of the latest close vs the last Z_WINDOW closes (population sd). */
function zScore(s: Series): number | null {
  if (s.closes.length < Z_WINDOW) return null;
  let mean = 0;
  for (const x of s.closes) mean += x;
  mean /= Z_WINDOW;
  let variance = 0;
  for (const x of s.closes) variance += (x - mean) * (x - mean);
  variance /= Z_WINDOW;
  const sd = Math.sqrt(variance);
  if (sd === 0) return null;
  return (s.closes[s.closes.length - 1] - mean) / sd;
}

function meanAbsRet(s: Series, n: number): number {
  const tail = s.absLogRet.slice(-n);
  if (tail.length === 0) return 0;
  let sum = 0;
  for (const x of tail) sum += x;
  return sum / tail.length;
}

/** Bps move of `price` vs `entry`, both raw units at the same scale. */
function moveBps(price: bigint, entry: bigint): bigint {
  return ((price - entry) * 10_000n) / entry;
}

function usdc(n: number): bigint {
  return BigInt(n) * QUOTE_UNIT;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    for (const bar of batch.bars) pushBar(bar);

    // Reconcile the fills this batch reports with the orders the bot sent.
    for (const fill of batch.fills) {
      if (fill.side === 'sell') {
        const sold = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (sold !== undefined && fill.status === 'filled') {
          const lots = tactical.get(fill.symbol) ?? [];
          const keep = lots.filter((lot) => lot.exiting !== fill.client_id);
          if (keep.length === 0) tactical.delete(fill.symbol);
          else tactical.set(fill.symbol, keep);
        } else if (sold !== undefined) {
          // Rejected sell: the lots stay held and their exiting mark clears,
          // so the exit is offered again on the next bar.
          for (const lot of tactical.get(fill.symbol) ?? []) {
            if (lot.exiting === fill.client_id) lot.exiting = null;
          }
        }
        continue;
      }
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.client_id);
        continue;
      }
      const sent = pendingBuys.get(fill.client_id);
      pendingBuys.delete(fill.client_id);
      if (sent === undefined || sent.kind !== 'tact' || fill.side !== 'buy') continue;
      const lots = tactical.get(fill.symbol) ?? [];
      lots.push({ qty: BigInt(fill.qty), entryPrice: BigInt(fill.price), entrySeq: fill.fill_bar, exiting: null });
      tactical.set(fill.symbol, lots);
    }

    const equity = state.equity;
    if (peakEquity === null || equity > peakEquity) peakEquity = equity;
    const drawdownBps = peakEquity > 0n ? Number(((peakEquity - equity) * 10_000n) / peakEquity) : 0;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: Array<BuyInput | SellInput> = [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));

    // ---- exits: tactical lots first (only lots with no sell outstanding) ----
    const flattenAll = drawdownBps >= DD_FLATTEN_BPS;
    for (const symbol of TACTICAL) {
      const lots = tactical.get(symbol);
      if (lots === undefined || lots.length === 0) continue;
      const s = series.get(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const z = s === undefined ? null : zScore(s);
      const rv30 = s === undefined ? 0 : meanAbsRet(s, 30);
      const rv120 = s === undefined ? 0 : meanAbsRet(s, 120);
      let qty = 0n;
      const doneLots: TacticalLot[] = [];
      for (const lot of lots) {
        if (lot.exiting !== null) continue;
        const done =
          flattenAll ||
          moveBps(close, lot.entryPrice) >= BigInt(TAKE_BPS) ||
          moveBps(close, lot.entryPrice) <= -BigInt(STOP_BPS) ||
          state.seq - lot.entrySeq >= MAX_HOLD_BARS ||
          (z !== null && z > Z_EXIT) ||
          (rv120 > 0 && rv30 > VOL_HOT_EXIT * rv120);
        if (done) {
          qty += lot.qty;
          doneLots.push(lot);
        }
      }
      if (qty > 0n) {
        const id = `x${state.seq}-${symbol}`;
        for (const lot of doneLots) lot.exiting = id;
        pendingSells.set(id, { symbol, qty });
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
    }

    // ---- entries ----
    let cash = state.cash;
    const spend = (amount: bigint): bigint => {
      if (amount < minNotional) return 0n;
      if (amount > cash) amount = cash;
      if (amount < minNotional) return 0n;
      cash -= amount;
      return amount;
    };

    // Core tranche due on this batch: staged entry of the drift core.
    if (trancheIdx < TRANCHES.length && state.seq >= TRANCHES[trancheIdx]!.atSeq) {
      const tranche = TRANCHES[trancheIdx]!;
      trancheIdx++;
      for (const symbol of Object.keys(CORE_BPS)) {
        if (state.close(symbol) === null) continue;
        const notional =
          (BigInt(CORE_BPS[symbol]!) * BigInt(state.hello.capital.quote_units) * BigInt(tranche.shareNum)) /
          (10_000n * BigInt(tranche.shareDen));
        const amount = spend(notional);
        if (amount > 0n) {
          const id = `c${trancheIdx}-${symbol}`;
          pendingBuys.set(id, { kind: 'core', symbol });
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    }

    // Tactical fade entries: stretched 120-bar z-score, vol regime calm.
    if (drawdownBps < DD_HALT_BPS) {
      for (const symbol of TACTICAL) {
        if (!fresh.has(symbol)) continue;
        const s = series.get(symbol);
        if (s === undefined) continue;
        const z = zScore(s);
        if (z === null || z >= Z_ENTER) continue;
        const lots = tactical.get(symbol);
        if (lots !== undefined && lots.length > 0) continue; // one fade at a time
        const rv30 = meanAbsRet(s, 30);
        const rv120 = meanAbsRet(s, 120);
        if (rv120 > 0 && rv30 > VOL_HOT_ENTER * rv120) continue;
        let size = (usdc(SIZE_BASE_USDC) * BigInt(Math.floor(Math.abs(z) * 1000))) / BigInt(Math.floor(Math.abs(Z_ENTER) * 1000));
        if (size < usdc(SIZE_MIN_USDC)) size = usdc(SIZE_MIN_USDC);
        if (size > usdc(SIZE_MAX_USDC)) size = usdc(SIZE_MAX_USDC);
        const room = state.weightRoom(symbol);
        if (size > room) size = room;
        const amount = spend(size);
        if (amount > 0n) {
          const id = `t${state.seq}-${symbol}`;
          pendingBuys.set(id, { kind: 'tact', symbol });
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
