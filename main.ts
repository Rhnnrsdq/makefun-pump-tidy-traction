// pump-tidy: a small, deterministic momentum bot for the pump.fun bonding-curve replay.
// It buys a fixed small size only into coins that already have traction and a confirmed upward
// move, then exits on take-profit, stop-loss or a hold-time limit. No clock, no randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput, TradeEventRecord } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const CFG = {
  /** SOL spent per entry (fees included). */
  buyLamports: LAMPORTS_PER_SOL / 20n,
  /** Smallest buy worth sending: the round-trip guardrail counts buys of at least 0.01 SOL. */
  minBuyLamports: LAMPORTS_PER_SOL / 50n,
  /** Coin must hold at least this much real SOL in its curve (dev run: 6 SOL let in thin curves whose fees ate the edge). */
  minRealSol: 12n * LAMPORTS_PER_SOL,
  /** And not be about to complete (migrate), which would close the position for us. */
  maxRealSol: 70n * LAMPORTS_PER_SOL,
  /** Slots since first seen before a coin counts as more than a fresh launch. */
  minAgeSlots: 150,
  minTrades: 40,
  minDistinctBuyers: 20,
  /** Momentum: price change over the lookback window must sit within these bounds (fraction). */
  lookbackSlots: 120,
  minRise: 0.08,
  maxRise: 0.6,
  /** Of the last `flowTrades` trades, at least this share must be buys. */
  flowTrades: 12,
  minBuyShare: 0.6,
  /** Exits, as a fraction of cost, on estimated net sale proceeds. */
  takeProfit: 0.22,
  stopLoss: -0.12,
  maxHoldSlots: 750,
  /** Risk caps. */
  maxPositions: 4,
  maxExposureLamports: LAMPORTS_PER_SOL / 4n,
  maxEntriesPerMint: 1,
  buySlippageBps: 300,
  sellSlippageBps: 2000,
  /** Estimated curve fee taken on a sell, in bps (protocol + creator fallback). */
  sellFeeBps: 125,
};

// ---------------------------------------------------------------- per-coin tape

interface Tape {
  firstSlot: number;
  trades: number;
  buyers: Set<string>;
  /** (slot, price) samples, oldest first, trimmed to a little over the lookback. */
  prices: { slot: number; price: number }[];
  /** Recent trade directions, newest last. */
  flow: boolean[];
}

const tapes = new Map<string, Tape>();
const entries = new Map<string, number>();
const stopped = new Set<string>();
const entrySlot = new Map<string, number>();

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { firstSlot: slot, trades: 0, buyers: new Set(), prices: [], flow: [] };
    tapes.set(mint, t);
  }
  return t;
}

function record(e: TradeEventRecord): void {
  const t = tapeFor(e.mint, e.slot);
  t.trades += 1;
  if (e.is_buy && t.buyers.size < 256) t.buyers.add(e.user);
  const vq = Number(BigInt(e.virtual_quote_reserves));
  const vt = Number(BigInt(e.virtual_token_reserves));
  if (vt > 0) {
    const price = vq / vt;
    const last = t.prices[t.prices.length - 1];
    if (last !== undefined && last.slot === e.slot) last.price = price;
    else t.prices.push({ slot: e.slot, price });
    const horizon = e.slot - CFG.lookbackSlots * 2;
    while (t.prices.length > 2 && t.prices[0].slot < horizon) t.prices.shift();
  }
  t.flow.push(e.is_buy);
  if (t.flow.length > CFG.flowTrades) t.flow.shift();
}

/** Price at or just before `slot`, from the tape; null if the tape does not reach back that far. */
function priceAt(t: Tape, slot: number): number | null {
  let found: number | null = null;
  for (const p of t.prices) {
    if (p.slot <= slot) found = p.price;
    else break;
  }
  return found;
}

// ---------------------------------------------------------------- decisions

function hasPending(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

/** Estimated SOL from selling `tokens` into the curve now, after the curve fee. */
function saleValue(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0n;
  const gross = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  return gross - (gross * BigInt(CFG.sellFeeBps)) / 10_000n;
}

function exits(state: BotState, orders: OrderInput[]): void {
  for (const [mint, h] of state.positions) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    if (hasPending(state, mint)) continue;
    const c = state.curves.get(mint);
    if (c === undefined || c.complete) continue;
    const value = saleValue(state, mint, h.token_amount) - state.txFeeLamports();
    const pnl = Number(value - h.cost_lamports) / Number(h.cost_lamports);
    const held = state.slot - (entrySlot.get(mint) ?? state.slot);
    let why: string | null = null;
    if (pnl <= CFG.stopLoss) why = 'stop';
    else if (pnl >= CFG.takeProfit) why = 'tp';
    else if (held >= CFG.maxHoldSlots) why = 'time';
    if (why === null) continue;
    if (why === 'stop') stopped.add(mint);
    orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: CFG.sellSlippageBps });
  }
}

function exposure(state: BotState): bigint {
  let total = 0n;
  for (const h of state.positions.values()) total += h.cost_lamports;
  for (const p of state.pending.values()) if (p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
  return total;
}

function qualifies(state: BotState, mint: string): boolean {
  if (stopped.has(mint) || (entries.get(mint) ?? 0) >= CFG.maxEntriesPerMint) return false;
  if (state.positions.has(mint) || hasPending(state, mint)) return false;
  const c = state.curves.get(mint);
  const t = tapes.get(mint);
  if (c === undefined || t === undefined || c.complete) return false;
  if (c.real_quote_reserves < CFG.minRealSol || c.real_quote_reserves > CFG.maxRealSol) return false;
  if (state.slot - t.firstSlot < CFG.minAgeSlots) return false;
  if (t.trades < CFG.minTrades || t.buyers.size < CFG.minDistinctBuyers) return false;
  if (t.flow.length < CFG.flowTrades) return false;
  const buys = t.flow.filter((b) => b).length;
  if (buys / t.flow.length < CFG.minBuyShare) return false;
  const now = t.prices[t.prices.length - 1]?.price;
  const then = priceAt(t, state.slot - CFG.lookbackSlots);
  const mid = priceAt(t, state.slot - Math.floor(CFG.lookbackSlots / 2));
  if (now === undefined || then === null || mid === null || then <= 0) return false;
  const rise = now / then - 1;
  // Confirmed, not a single spike: up over the whole window and still up over its second half.
  return rise >= CFG.minRise && rise <= CFG.maxRise && now > mid;
}

function entriesFor(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
    seen.add(e.mint);
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    if (state.committedPositionCount() + countBuys(orders) >= Math.min(CFG.maxPositions, state.hello.caps.max_open_positions)) return;
    if (exposure(state) + sumBuys(orders) + CFG.buyLamports > CFG.maxExposureLamports) return;
    if (!qualifies(state, e.mint)) continue;
    let size = CFG.buyLamports;
    const cap = state.maxBuyLamports(e.mint);
    if (size > cap) size = cap;
    if (size < CFG.minBuyLamports) continue;
    if (state.freeCashLamports() - sumBuys(orders) < size + state.txFeeLamports() * 4n) return;
    entries.set(e.mint, (entries.get(e.mint) ?? 0) + 1);
    orders.push({ side: 'buy', mint: e.mint, quote_lamports: size, max_slippage_bps: CFG.buySlippageBps });
  }
}

function countBuys(orders: OrderInput[]): number {
  return orders.filter((o) => o.side === 'buy').length;
}

function sumBuys(orders: OrderInput[]): bigint {
  let s = 0n;
  for (const o of orders) if (o.side === 'buy') s += BigInt(o.quote_lamports);
  return s;
}

// ---------------------------------------------------------------- wiring

await runBot({
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') entrySlot.set(f.mint, f.slot);
      if (f.side === 'buy' && f.status !== 'filled') entries.set(f.mint, (entries.get(f.mint) ?? 1) - 1);
    }
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') record(e);
      else if (e.event === 'CreateEvent') tapeFor(e.mint, e.slot);
    }
    const orders: OrderInput[] = [];
    exits(state, orders);
    entriesFor(state, batch, orders);
    return orders;
  },
  onDone(state, done) {
    console.error(`pump-tidy done: cash ${state.cash} lamports, ${tapes.size} coins seen, reason ${done.reason}`);
  },
});
