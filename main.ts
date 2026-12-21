// Rebound-after-cooldown paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Fresh pump.fun curves mostly bleed, and every round trip pays the curve fee
// twice, so this bot never chases a launch or a vertical candle. It waits for
// a curve that has already gathered real SOL from many distinct buyers, let
// its price cool well below its own peak, and then started to recover off its
// recent trough while recent flow is still buy-led and the creator has never
// sold. Candidates touched in a batch are scored (breadth, dip depth, flow
// balance, rebound strength) and only the best few are bought, one buy per
// coin ever, sized by the harness's 1%-of-real-reserve cap. Exits are
// mechanical: take-profit, hard stop, trailing stop, a breakeven floor
// once a position has been up 9%, reserve-drain cut, creator-sale exit,
// and a time stop so a dead coin cannot squat in one of
// the five position slots. If entries fall behind the pace the 20-coin
// round-trip guardrail needs over a 6-hour window, the entry net widens in
// steps; very late in the window new buys stop unless the guardrail is
// still unmet.
//
// Pure function of the hello/batch stream: slots are the only clock, no
// randomness, no network, no environment, no files. Paper money only.
// The grader runs `node /bot/main.ts`; stdout carries replies only.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000; // lamports, as a float for tape maths only
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, approximately

// ---- entry parameters (tuned on the kit's dev window) ----
const REAL_FLOOR = 6; // SOL of real reserve: proven curve, stake not dust
const REAL_CEILING = 60; // above this the coin is priced for completion
const DIP_SHARE = 0.88; // price at most this share of the coin's peak price
const REBOUND = 1.05; // price at least this multiple of the recent trough
const TROUGH_WINDOW = 1500; // slots of price history for the trough
const FLOW_WINDOW = 1500; // slots of flow history
const MIN_TOTAL_BUYERS = 25;
const MIN_RECENT_BUYERS = 6;
const MAX_SELL_TO_BUY = 0.7;
const STAKE_SOL = 0.7; // 1%-of-reserve cap binds below ~70 SOL real
const MIN_BUY_SOL = 0.011; // guardrail round trips need >= 0.01 SOL buys
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1500;
const MAX_BUYS_PER_BATCH = 2;

// ---- exit parameters, as shares of cost / best liquidation value ----
const TAKE_PROFIT = 0.12;
const STOP_LOSS = 0.45;
const TRAIL_ARM = 0.1;
const TRAIL_GIVEBACK = 0.08;
const BREAKEVEN_ARM = 0.09; // once up this much, do not let it round-trip
const BREAKEVEN_FLOOR = 0.02; // exit if it falls back to cost + this
const REAL_DROP = 0.28; // real reserve down this much from its held peak
const MAX_HOLD_SLOTS = 2500;
const HOLD_IF_UP = 0.03; // past the time stop, keep only clear winners

interface Tape {
  creator: string;
  peakPrice: number;
  creatorSold: boolean;
  attempted: boolean;
  buyers: Set<string>;
  flow: Array<[number, number, string]>; // slot, signed SOL, user
  flowHead: number;
  prices: Array<[number, number]>; // slot, price
  priceHead: number;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best liquidation value, lamports (float)
  peakReal: number; // best real reserve while held, SOL
  creatorSoldAtEntry: boolean;
  exiting: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
let firstSlot = -1;
let boughtCoins = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** What selling `tokens` into the curve would return now, fees included. */
function liquidationLamports(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const tok = Number(tokens);
  if (vq <= 0 || vt <= 0 || tok <= 0) return 0;
  const gross = vq - (vq * vt) / (vt + tok);
  return gross * FEE_KEEP;
}

function tapeFor(mint: string): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = {
      creator: '', peakPrice: 0, creatorSold: false, attempted: false,
      buyers: new Set(), flow: [], flowHead: 0, prices: [], priceHead: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // A refused/failed buy frees the coin to be reconsidered; a filled buy
  // starts the holding clock; a refused/failed sell may be retried.
  for (const f of batch.fills) {
    const t = tapes.get(f.mint);
    if (f.side === 'buy') {
      if (f.status === 'filled') {
        boughtCoins += 1;
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            entrySlot: batch.slot,
            peakValue: Number(f.quote_lamports),
            peakReal: 0,
            creatorSoldAtEntry: t?.creatorSold ?? false,
            exiting: false,
          });
        }
      } else if (t) {
        t.attempted = false;
      }
    } else if (f.status !== 'filled') {
      const h = held.get(f.mint);
      if (h) h.exiting = false;
    }
  }
  // Positions the harness closed (completion / flatten) leave the book.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
      held.delete(mint);
    }
  }

  // Fold this batch's events into the tapes.
  const touched: string[] = [];
  for (const e of batch.events) {
    const t = tapeFor(e.mint);
    if (e.event === 'CreateEvent') {
      t.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      if (e.user === t.creator && !e.is_buy) t.creatorSold = true;
      const sol = Number(e.quote_amount) / SOL;
      t.flow.push([e.slot, e.is_buy ? sol : -sol, e.user]);
      if (e.is_buy) t.buyers.add(e.user);
      const p = priceOf(state, e.mint);
      if (p > 0) {
        if (p > t.peakPrice) t.peakPrice = p;
        t.prices.push([e.slot, p]);
      }
      touched.push(e.mint);
    }
  }

  // ---- exits first: freeing a slot matters more than opening one ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    const h = held.get(mint);
    if (!h || h.exiting) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const value = liquidationLamports(state, mint, pos.token_amount);
    const cost = Number(pos.cost_lamports);
    if (value > h.peakValue) h.peakValue = value;
    const real = Number(curve.real_quote_reserves) / SOL;
    if (real > h.peakReal) h.peakReal = real;
    const age = batch.slot - h.entrySlot;
    const tape = tapes.get(mint);
    const creatorDumped = !!tape && tape.creatorSold && !h.creatorSoldAtEntry;
    const exit =
      value >= cost * (1 + TAKE_PROFIT) ||
      value <= cost * (1 - STOP_LOSS) ||
      (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL_GIVEBACK)) ||
      (h.peakValue >= cost * (1 + BREAKEVEN_ARM) && value <= cost * (1 + BREAKEVEN_FLOOR)) ||
      creatorDumped ||
      (age > 20 && h.peakReal > 0 && real <= h.peakReal * (1 - REAL_DROP)) ||
      (age >= MAX_HOLD_SLOTS && value < cost * (1 + HOLD_IF_UP));
    if (exit) {
      h.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  // ---- entries: proven curve, cooled price, rebounding, buy-led flow ----
  // Guardrail pacing against a 6-hour window (~54k slots): widen the net in
  // steps only when the coin count is truly behind the 20-coin bar, and stop
  // opening new positions very late unless the bar is still unmet.
  const elapsed = batch.slot - firstSlot;
  // Widen a little earlier than the bare 20-coin pace: finishing exactly
  // on the bar leaves no buffer for a rejected or failed buy late on.
  const behind1 = elapsed > 16_000 && boughtCoins < 6;
  const behind2 = elapsed > 26_000 && boughtCoins < 11;
  const behind3 = elapsed > 38_000 && boughtCoins < 16;
  const realFloor = behind3 ? 1.5 : behind2 ? 3 : behind1 ? 4.5 : REAL_FLOOR;
  const dipShare = behind3 ? 0.97 : behind2 ? 0.94 : behind1 ? 0.92 : DIP_SHARE;
  const minBuyers = behind3 ? 8 : behind2 ? 14 : MIN_TOTAL_BUYERS;
  const minRecent = behind3 ? 3 : behind2 ? 4 : MIN_RECENT_BUYERS;
  const maxSellToBuy = behind3 ? 1.2 : behind2 ? 0.95 : MAX_SELL_TO_BUY;
  const rebound = behind2 ? 1.0 : REBOUND;
  if (elapsed > 50_000 && boughtCoins >= 20) return orders;

  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();

  interface Cand { mint: string; amount: bigint; score: number }
  const cands: Cand[] = [];
  for (const mint of new Set(touched)) {
    const t = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (!t || !curve || curve.complete || t.attempted) continue;
    if (state.positions.has(mint) || t.creatorSold) continue;
    const real = Number(curve.real_quote_reserves) / SOL;
    if (real < realFloor || real > REAL_CEILING) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || t.peakPrice <= 0 || price > t.peakPrice * dipShare) continue;
    if (t.buyers.size < minBuyers) continue;
    // Recent trough: the rebound must be off a real local low, not a knife.
    while (t.priceHead < t.prices.length && t.prices[t.priceHead][0] < batch.slot - TROUGH_WINDOW) t.priceHead += 1;
    if (t.priceHead > 4096) { t.prices = t.prices.slice(t.priceHead); t.priceHead = 0; }
    let trough = Infinity;
    for (let i = t.priceHead; i < t.prices.length; i++) if (t.prices[i][1] < trough) trough = t.prices[i][1];
    if (!isFinite(trough) || trough <= 0 || price < trough * rebound) continue;
    // Recent flow: buy-led, broad, not one wallet.
    while (t.flowHead < t.flow.length && t.flow[t.flowHead][0] < batch.slot - FLOW_WINDOW) t.flowHead += 1;
    if (t.flowHead > 4096) { t.flow = t.flow.slice(t.flowHead); t.flowHead = 0; }
    let buySol = 0;
    let sellSol = 0;
    const recentBuyers = new Set<string>();
    for (let i = t.flowHead; i < t.flow.length; i++) {
      const [, signed, user] = t.flow[i];
      if (signed > 0) { buySol += signed; recentBuyers.add(user); } else sellSol -= signed;
    }
    if (recentBuyers.size < minRecent) continue;
    if (buySol <= 0 || sellSol > maxSellToBuy * buySol) continue;
    const cap = state.maxBuyLamports(mint);
    const stake = BigInt(Math.round(STAKE_SOL * SOL));
    const amount = cap < stake ? cap : stake;
    if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
    const score =
      Math.min(recentBuyers.size, 30) +
      Math.min(t.buyers.size, 120) / 6 +
      (1 - price / t.peakPrice) * 40 +
      (buySol / (buySol + sellSol)) * 20 +
      Math.min(price / trough - 1, 0.3) * 30;
    cands.push({ mint, amount, score });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let buys = 0;
  for (const c of cands) {
    if (orders.length >= maxOrders || slots <= 0 || buys >= MAX_BUYS_PER_BATCH) break;
    if (free < c.amount + tx) continue;
    const t = tapes.get(c.mint);
    if (t) t.attempted = true;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= c.amount + tx;
    slots -= 1;
    buys += 1;
  }
  return orders;
}

await runBot({ onBatch });
