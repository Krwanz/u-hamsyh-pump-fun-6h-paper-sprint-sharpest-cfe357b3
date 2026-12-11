// Sharpest paper sprint bot: hot-coin momentum with disciplined exits.
//
// Idea, from studying the dev window: most pump.fun coins bleed after launch, and buying
// strength blindly loses. The one robust signal is *unique-buyer velocity* — many distinct
// wallets buying within a short slot window — combined with no single whale dominating the
// curve (largest buy small versus real reserves). Those coins keep running often enough
// that a trailing-stop exit has positive expectancy after the ~1.25%-per-side curve fees.
//
// Rules:
//   entry   unique buyers in last 55 slots >= 20, real reserves 3-40 SOL, price within
//           15% of its peak, largest single
//           buy < 35% of real reserves, price not already crashed from its peak,
//           recent sell volume below recent buy volume. Stake scales with buyer velocity,
//           always inside the per-reply size cap (1% of real reserves).
//   add-on  pyramid into a held coin that is up >= 15% and still hot (<= 2 adds).
//   exit    stop-loss at -18% of cost, trailing stop 22% below peak once up >= 12%,
//           sell half at +60%, time-exit after 900 slots, dead-coin exit when trading
//           stops and the position is not winning.
//   filler  a weaker tier (unique buyers >= 14, tiny stake) keeps the distinct-coin
//           count comfortably above the 20-coin guardrail in a quiet 6h window.
//
// Deterministic: decisions depend only on batch contents; no clock, no randomness.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW = 55; // slots for unique-buyer velocity
const UB_MIN = 20, UB_HI = 32, UB_TOP = 48;
const RQ_MIN = 3, RQ_MAX = 40, MB = 0.35;
const DD_MIN = 0.85, SELL_RATIO = 0.6, AGE_MAX = 1e9;
const SL = 0.82, TRAIL = 0.78, ARM = 1.12, TIME_EXIT = 900;
const STAKE1 = 0.16, STAKE2 = 0.28, STAKE3 = 0.42;
const FILLER_UB = 14;
const KEEP = 500; // slots of trade history kept per mint

interface TradeRec { slot: number; user: string; buy: boolean; amt: number }
interface MintInfo {
  createdSlot: number;
  trades: TradeRec[];
  maxBuy: number;
  peakPrice: number;
  lastTradeSlot: number;
  entered: boolean;
  // position tracking (set on first fill sighting)
  entrySlot: number;
  peakRatio: number;
  adds: number;
  halved: boolean;
  lastAddSlot: number;
}

const infos = new Map<string, MintInfo>();
let firstSlot = -1;
let distinctBought = 0;
let orderSeq = 0;
const countedBought = new Set<string>();

function info(mint: string, slot: number): MintInfo {
  let m = infos.get(mint);
  if (!m) {
    m = { createdSlot: slot, trades: [], maxBuy: 0, peakPrice: 0, lastTradeSlot: slot,
          entered: false, entrySlot: -1, peakRatio: 0, adds: 0, halved: false, lastAddSlot: -1 };
    infos.set(mint, m);
  }
  return m;
}

function windowStats(m: MintInfo, slot: number): { ub: number; buyVol: number; sellVol: number } {
  const buyers = new Set<string>();
  let buyVol = 0, sellVol = 0;
  for (let i = m.trades.length - 1; i >= 0; i--) {
    const t = m.trades[i];
    if (t.slot < slot - WINDOW) break;
    if (t.buy) { buyers.add(t.user); buyVol += t.amt; } else sellVol += t.amt;
  }
  return { ub: buyers.size, buyVol, sellVol };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      const m = info(e.mint, e.slot);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') m.createdSlot = e.slot;
      if (e.event === 'TradeEvent') {
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        m.trades.push({ slot: e.slot, user: e.user, buy: e.is_buy, amt });
        if (e.is_buy && amt > m.maxBuy) m.maxBuy = amt;
        m.lastTradeSlot = e.slot;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) m.peakPrice = Math.max(m.peakPrice, vq / vt);
      }
    }
    // prune history of touched mints
    for (const mint of touched) {
      const m = infos.get(mint)!;
      let cut = 0;
      while (cut < m.trades.length && m.trades[cut].slot < slot - KEEP) cut++;
      if (cut > 0) m.trades.splice(0, cut);
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n
          && !countedBought.has(f.mint)) {
        countedBought.add(f.mint);
        distinctBought++;
      }
    }

    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
    }
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    const elapsed = slot - firstSlot;

    const tryBuy = (mint: string, stakeSol: number, tag = 'h'): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(stakeSol * SOL));
      if (amount > cap) amount = cap;
      if (amount < LAMPORTS_PER_SOL / 50n) return false; // < 0.02 SOL: not worth fees
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 900, client_id: `${tag}${++orderSeq}` });
      free -= amount + tx;
      return true;
    };

    // ---- exits first (free up position slots) ----
    for (const [mint, pos] of state.positions) {
      const m = info(mint, slot);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      if (m.entrySlot < 0) { m.entrySlot = slot; m.peakRatio = 0; }
      // current close value vs cost (curve sell quote, fees approx 1.25%)
      const tokens = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const closeVal = (tokens * vq) / (vt + tokens) * 0.9875;
      const ratio = pos.cost_lamports > 0n ? closeVal / Number(pos.cost_lamports) : 1;
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const held = slot - m.entrySlot;
      const quiet = slot - m.lastTradeSlot;
      let sellAll = false;
      if (ratio <= SL) sellAll = true;                                   // stop-loss
      else if (m.peakRatio >= ARM && ratio <= m.peakRatio * TRAIL) sellAll = true; // trailing
      else if (held >= TIME_EXIT) sellAll = true;                               // time exit
      else if (quiet >= 375 && ratio < 1.05) sellAll = true;               // dead coin
      if (sellAll && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        m.entrySlot = -1; m.peakRatio = 0; m.adds = 0; m.halved = false;
        openSlots++;
        continue;
      }
      if (!m.halved && ratio >= 1.6 && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 1200 });
        m.halved = true;
        continue;
      }
      // pyramid add-on into a still-hot winner
      if (m.adds < 2 && ratio >= 1.15 && slot - m.lastAddSlot >= 40 && !pendingBuy.has(mint)
          && Number(pos.cost_lamports) / SOL < 0.9 && touched.has(mint)) {
        const ws = windowStats(m, slot);
        if (ws.ub >= 30 && tryBuy(mint, 0.18, 'a')) { m.adds++; m.lastAddSlot = slot; }
      }
    }

    // ---- entries: strongest signals first ----
    if (openSlots > 0) {
      interface Cand { mint: string; ub: number; stake: number; tag: string }
      const cands: Cand[] = [];
      for (const mint of touched) {
        const m = infos.get(mint)!;
        if (m.entered || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < RQ_MIN || rq > RQ_MAX) continue;
        if (slot - m.createdSlot > AGE_MAX) continue;
        if (m.maxBuy >= MB * rq) continue;
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const price = vt > 0 ? vq / vt : 0;
        if (m.peakPrice > 0 && price < DD_MIN * m.peakPrice) continue;
        const ws = windowStats(m, slot);
        if (ws.sellVol > SELL_RATIO * ws.buyVol) continue;
        let stake = 0; let tag = 'h';
        if (ws.ub >= UB_TOP) stake = STAKE3;
        else if (ws.ub >= UB_HI) stake = STAKE2;
        else if (ws.ub >= UB_MIN) stake = STAKE1;
        else if (ws.ub >= FILLER_UB && distinctBought < 24 && elapsed > 20000) { stake = 0.05; tag = 'f'; }
        if (stake > 0) cands.push({ mint, ub: ws.ub, stake, tag });
      }
      cands.sort((a, b) => b.ub - a.ub || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (openSlots <= 0) break;
        if (tryBuy(c.mint, c.stake, c.tag)) {
          infos.get(c.mint)!.entered = true;
          openSlots--;
        }
      }
    }
    return orders;
  },
});
