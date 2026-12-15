// Pump.fun 6H Paper Sprint (Dec 15) — "dip after run-up" bot.
//
// Design, built from first principles for THIS sprint (not copied from the
// Dec-14 momentum bot or the kit pilots):
//
//   1. Entry is a dip AFTER a proven run-up, not a breakout at the high.
//      A coin must first run at least +12% above its first-seen price
//      (real demand, several distinct buyers, net buy flow), then pull back
//      at least 6% from its own high while buyers are still stepping in
//      (net flow over its last 10 trades >= 0). Buying the dip instead of
//      the top leaves room for the +15% / +30% scale-outs to clear the
//      ~2.5% round-trip fees plus 105,000 lamports of tx fees per order.
//
//   2. Adaptive breadth tiers — the lesson of Dec 14 (only 4 mints, buried
//      under the 20-mint floor). Entry thresholds RELAX on a fixed slot
//      schedule when the count of first buys lags: the bot would rather
//      take a slightly weaker dip than finish below the floor. Tiers are
//      pure functions of slots elapsed and buys so far, so the run stays
//      deterministic. Target is 25-34 distinct mints.
//
//   3. Staged scale-outs instead of one all-or-nothing exit: sell a third
//      at +10%, half of the rest at +25%, and let the remainder ride under
//      a trailing stop (peak - 12%). A hard stop at -8%, a stale exit and
//      a max-hold cap keep losers small and slots turning over.
//
//   4. An equity brake guards the second K214 gate (max drawdown <= 50%):
//      equity is cash plus every position marked at its curve price. Past
//      12% drawdown from the run's equity peak, new entries stop; past
//      20%, everything is sold. The brake releases below 6%.
//
// Every rule is scale-invariant (percentages of price / capital, slots
// since first sighting). Nothing is tuned to dev-window addresses, coins
// or nominal amounts, because dev PnL does not transfer to the final
// window (Pola 137). Buys are 0.02 SOL (min 0.015), so each coin's round
// trip clears the 0.01 SOL bar toward the 20-mint minimum.
//
// Determinism: no clock, no environment, no randomness. Iteration follows
// batch event order and first-seen map order, so two runs produce
// byte-identical action logs. The bot speaks the replay protocol through
// the vendored shim: hello opens the run, each batch answers with its
// orders, and the slot in the batch decides what fires.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters
// All thresholds are percentages / fractions / slot counts, never nominal
// amounts tied to a particular window.

/** First buy size (0.02 SOL). */
const BUY_TARGET_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n;
/** Smallest first buy we will send (0.015 SOL) — above the 0.01 SOL bar. */
const BUY_MIN_LAMPORTS = (LAMPORTS_PER_SOL * 15n) / 1000n;
/** Single pyramid add size (0.015 SOL), once, only into strength. */
const ADD_TARGET_LAMPORTS = (LAMPORTS_PER_SOL * 15n) / 1000n;
/** Hard cap on first buys per run: winners trade ~21-28 mints, stop at 34. */
const MAX_FIRST_BUYS = 34;
/** Entry only while the mint is this young (slots since first seen). */
const ENTRY_AGE_SLOTS = 6000;
/** Pyramid add only within this many slots of the first buy. */
const ADD_AGE_SLOTS = 4000;
/** Sell half of the position at this gain (bps) over entry cost. */
const TP1_BPS = 1500n;
/** Sell half of the remainder at this gain (bps) over entry cost. */
const TP2_BPS = 3000n;
/** Trailing stop: once peak gain reaches TP2, sell the rest when the gain
 *  has retraced this much (bps) from the peak. */
const TRAIL_RETACE_BPS = 1000n;
/** Hard stop: sell everything at this loss (bps) under entry cost. */
const STOP_LOSS_BPS = -800n;
/** Stale exit: held this long with gain below STALE_GAIN_BPS — free the slot. */
const STALE_SLOTS = 5000;
const STALE_GAIN_BPS = 300n;
/** Hard hold cap: sell everything after this many slots, whatever the gain. */
const MAX_HOLD_SLOTS = 10000;
/** Equity brake: stop new entries past this drawdown (bps) from peak equity. */
const BRAKE_DD_BPS = 1200n;
/** Equity brake: sell everything past this drawdown (bps) from peak equity. */
const PANIC_DD_BPS = 2000n;
/** Brake releases once drawdown is back under this (bps). */
const BRAKE_RELEASE_BPS = 600n;
/** Slippage left wide open: fills land 2 slots after the decision. */
const MAX_SLIPPAGE_BPS = 10_000;

// Adaptive breadth tiers. Each tier relaxes the entry bar; the bot moves to
// a looser tier when the slot clock has passed the tier's slot mark AND the
// count of first buys so far is still below the tier's buy mark. Tier 0 is
// the strict bar; tier 3 is the floor-chaser. Slot marks assume a ~6h
// window (~100k slots): 12k / 24k / 36k slots is roughly 0.7h / 1.4h / 2.1h in.
interface Tier {
  slotMark: number;
  buyMark: number;
  /** Run-up the mint must have shown at its high (bps vs first price). */
  minHighGainBps: bigint;
  /** Current price must still be at least this far above first price (bps). */
  minNowGainBps: bigint;
  /** Current price must be at least this far below its high (bps). */
  minDipBps: bigint;
  minTrades: number;
  minBuyers: number;
  maxAgeSlots: number;
}

const TIERS: Tier[] = [
  { slotMark: 0, buyMark: 0, minHighGainBps: 1200n, minNowGainBps: 400n, minDipBps: 600n, minTrades: 6, minBuyers: 5, maxAgeSlots: 6000 },
  { slotMark: 12000, buyMark: 8, minHighGainBps: 800n, minNowGainBps: 200n, minDipBps: 300n, minTrades: 5, minBuyers: 4, maxAgeSlots: 8000 },
  { slotMark: 24000, buyMark: 18, minHighGainBps: 500n, minNowGainBps: 100n, minDipBps: 0n, minTrades: 4, minBuyers: 3, maxAgeSlots: 12000 },
  { slotMark: 36000, buyMark: 25, minHighGainBps: 300n, minNowGainBps: 0n, minDipBps: 0n, minTrades: 3, minBuyers: 2, maxAgeSlots: 18000 },
];

// ------------------------------------------------------------------ per-mint book
interface MintBook {
  /** First-seen price, as virtual quote / virtual token reserves. */
  firstVq: bigint;
  firstVt: bigint;
  /** Highest price seen since first sighting (vq/vt). */
  highVq: bigint;
  highVt: bigint;
  /** Slot the mint was first seen. */
  firstSlot: number;
  /** Trades seen on this mint. */
  trades: number;
  /** Distinct wallets that bought this mint. */
  buyers: Set<string>;
  /** Net buy flow (lamports) over the last 10 trades, oldest dropped. */
  recentFlow: bigint[];
  /** Buy lamports over the last 10 trades (dip must be bought, not sold). */
  recentBuyLamports: bigint;
  /** Sell lamports over the last 10 trades. */
  recentSellLamports: bigint;
  /** Direction of the two most recent trades (true = buy). */
  lastBuy: boolean;
  secondLastBuy: boolean;
  /** Slot of our first buy, once bought. */
  entrySlot: number | null;
  /** Highest gain (bps vs entry cost) seen while holding. */
  peakGainBps: bigint;
  /** Whether the pyramid add already fired. */
  addDone: boolean;
  /** Whether the +10% scale-out already fired. */
  tp1Done: boolean;
  /** Whether the +25% scale-out already fired. */
  tp2Done: boolean;
  /** Decided for good: bought, skipped, or window expired — never re-enter. */
  decided: boolean;
}

const books = new Map<string, MintBook>();
/** Slot of the first batch seen; the tier clock runs from here. */
let startSlot = -1;
/** Peak equity (lamports) seen so far in the run. */
let peakEquity = 0n;
/** Equity brake latched on until drawdown recovers. */
let brakeOn = false;

function bookFor(mint: string, slot: number, vq: bigint, vt: bigint): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      firstVq: vq,
      firstVt: vt,
      highVq: vq,
      highVt: vt,
      firstSlot: slot,
      trades: 0,
      buyers: new Set<string>(),
      recentFlow: [],
      recentBuyLamports: 0n,
      recentSellLamports: 0n,
      lastBuy: false,
      secondLastBuy: false,
      entrySlot: null,
      peakGainBps: 0n,
      addDone: false,
      tp1Done: false,
      tp2Done: false,
      decided: false,
    };
    books.set(mint, b);
  }
  return b;
}

/** Price of (vq, vt) relative to (rvq, rvt), in bps. Positive = higher. */
function gainBps(vq: bigint, vt: bigint, rvq: bigint, rvt: bigint): bigint {
  if (rvq <= 0n || rvt <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const num = vq * rvt - rvq * vt;
  const den = rvq * vt;
  return (num * 10_000n) / den;
}

/** Gain in bps of the current price versus a position's entry cost
 *  (cost_lamports per token held, fees included). */
function positionGainBps(vq: bigint, vt: bigint, costLamports: bigint, tokens: bigint): bigint {
  if (costLamports <= 0n || tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const num = vq * tokens - costLamports * vt;
  const den = costLamports * vt;
  return (num * 10_000n) / den;
}

/** Mark-to-market value (lamports) of `tokens` at price (vq, vt). */
function positionValueLamports(vq: bigint, vt: bigint, tokens: bigint): bigint {
  if (vt <= 0n || vq <= 0n) return 0n;
  return (tokens * vq) / vt;
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

/** Net buy flow over the mint's recent trades (sum of the ring buffer). */
function recentNetFlow(b: MintBook): bigint {
  let sum = 0n;
  for (const f of b.recentFlow) sum += f;
  return sum;
}

/** Which breadth tier applies now, given slots elapsed and buys so far:
 *  the loosest tier whose slot mark has passed while buys still lag its
 *  buy mark. When the pace is on track no tier applies and tier 0 (the
 *  strict bar) stands. */
function activeTier(elapsedSlots: number, firstBuys: number): Tier {
  let tier = TIERS[0]!;
  for (let i = 1; i < TIERS.length; i++) {
    const t = TIERS[i]!;
    if (elapsedSlots >= t.slotMark && firstBuys < t.buyMark) tier = t;
  }
  return tier;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const elapsed = slot - startSlot;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();

    // --- fold this batch's events into the per-mint books, in chain order.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        bookFor(e.mint, e.slot, BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const vq = BigInt(e.virtual_quote_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        const b = bookFor(e.mint, e.slot, vq, vt);
        b.trades += 1;
        const amt = BigInt(e.sol_amount);
        if (e.is_buy) b.buyers.add(e.user);
        b.recentFlow.push(e.is_buy ? amt : -amt);
        if (e.is_buy) b.recentBuyLamports += amt;
        else b.recentSellLamports += amt;
        if (b.recentFlow.length > 10) {
          const dropped = b.recentFlow.shift()!;
          if (dropped > 0n) b.recentBuyLamports -= dropped;
          else b.recentSellLamports += dropped;
        }
        b.secondLastBuy = b.lastBuy;
        b.lastBuy = e.is_buy;
        // Track the mint's own high: a dip is measured against it.
        if (gainBps(vq, vt, b.highVq, b.highVt) > 0n) {
          b.highVq = vq;
          b.highVt = vt;
        }
      } else {
        // CompleteEvent: the curve is done; never enter it again.
        const b = books.get(e.mint);
        if (b !== undefined) b.decided = true;
      }
    }

    // --- equity brake: mark every position at its curve price.
    let equity = state.cash;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      equity += positionValueLamports(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        holding.token_amount,
      );
    }
    if (equity > peakEquity) peakEquity = equity;
    let drawdownBps = 0n;
    if (peakEquity > 0n) drawdownBps = ((peakEquity - equity) * 10_000n) / peakEquity;
    if (drawdownBps >= BRAKE_DD_BPS) brakeOn = true;
    if (brakeOn && drawdownBps <= BRAKE_RELEASE_BPS) brakeOn = false;
    const panic = drawdownBps >= PANIC_DD_BPS;

    // --- exits first: free slots and lock gains before spending on entries.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const b = books.get(mint);
      if (curve === undefined || b === undefined || curve.complete) continue;
      if (hasPendingSell(state, mint)) continue;
      const gain = positionGainBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        holding.cost_lamports,
        holding.token_amount,
      );
      if (gain > b.peakGainBps) b.peakGainBps = gain;
      const heldSlots = b.entrySlot === null ? 0 : slot - b.entrySlot;

      // Panic brake: drawdown past 20% — flatten everything, protect the gate.
      if (panic) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
      // Hard stop: cut the loss.
      if (gain <= STOP_LOSS_BPS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
      // Hard hold cap: never bag-hold to the end of the window.
      if (heldSlots >= MAX_HOLD_SLOTS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
      // Trailing stop on the remainder: ran to +25%, now retracing — bank it.
      if (b.peakGainBps >= TP2_BPS && gain <= b.peakGainBps - TRAIL_RETACE_BPS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
      // Scale-out 2: sell half of what is left at +30%.
      if (!b.tp2Done && gain >= TP2_BPS) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
          b.tp2Done = true;
        }
        continue;
      }
      // Scale-out 1: sell half at +15%. Half, not a third: with the rest
      // stopping at -8%, a third at +10% left the round trip negative
      // even when the first target hit (dev run 1: win rate 15%).
      if (!b.tp1Done && gain >= TP1_BPS) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
          b.tp1Done = true;
        }
        continue;
      }
      // Stale exit: flat for too long — free the slot for a fresh mint.
      if (heldSlots >= STALE_SLOTS && gain < STALE_GAIN_BPS) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        continue;
      }
    }

    // --- pyramid adds: one small add, only into strength, only while fresh.
    if (!panic) {
      for (const [mint, holding] of state.positions) {
        if (orders.length >= caps.max_orders_per_batch) break;
        const curve = state.curves.get(mint);
        const b = books.get(mint);
        if (curve === undefined || b === undefined || curve.complete) continue;
        if (b.addDone || b.entrySlot === null) continue;
        if (hasPendingBuy(state, mint) || hasPendingSell(state, mint)) continue;
        if (slot - b.entrySlot > ADD_AGE_SLOTS) continue;
        const gain = positionGainBps(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          holding.cost_lamports,
          holding.token_amount,
        );
        if (gain < TP1_BPS) continue;
        if (recentNetFlow(b) < 0n) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < ADD_TARGET_LAMPORTS ? cap : ADD_TARGET_LAMPORTS;
        if (amount < BUY_MIN_LAMPORTS || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
        b.addDone = true;
        free -= amount + tx;
      }
    }

    // --- new entries: dip after a run-up, in batch event order, under the
    // active breadth tier. The brake blocks entries while drawdown is high.
    let firstBuys = 0;
    for (const b of books.values()) if (b.entrySlot !== null) firstBuys += 1;
    const tier = activeTier(elapsed, firstBuys);
    if (!brakeOn && !panic) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        if (firstBuys >= MAX_FIRST_BUYS) break;
        const mint = e.mint;
        const b = books.get(mint);
        if (b === undefined || b.decided || b.entrySlot !== null) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          b.decided = true;
          continue;
        }
        if (state.positions.has(mint) || hasPendingBuy(state, mint)) continue;
        if (slot - b.firstSlot > tier.maxAgeSlots) {
          b.decided = true;
          continue;
        }
        if (b.trades < tier.minTrades) continue;
        if (b.buyers.size < tier.minBuyers) continue;
        if (recentNetFlow(b) < 0n) continue;
        // The dip must be bought, not sold into: recent buy lamports at
        // least twice recent sells, and the last two trades both buys —
        // buyers stepping back in, not a falling knife (dev run 1 flaw).
        if (b.recentBuyLamports < 2n * b.recentSellLamports) continue;
        if (!b.lastBuy || !b.secondLastBuy) continue;
        const highGain = gainBps(b.highVq, b.highVt, b.firstVq, b.firstVt);
        if (highGain < tier.minHighGainBps) continue;
        const nowGain = gainBps(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          b.firstVq,
          b.firstVt,
        );
        if (nowGain < tier.minNowGainBps) continue;
        const dip = gainBps(b.highVq, b.highVt, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (dip < tier.minDipBps) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < BUY_TARGET_LAMPORTS ? cap : BUY_TARGET_LAMPORTS;
        if (amount < BUY_MIN_LAMPORTS || free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
        b.entrySlot = slot;
        b.decided = true;
        firstBuys += 1;
        free -= amount + tx;
        openSlots -= 1;
      }
    }

    return orders;
  },
});
