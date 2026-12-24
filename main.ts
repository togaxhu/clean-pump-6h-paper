// clean-pump-6h-paper: deterministic pump.fun paper-trading bot.
//
// Most fresh bonding curves dump soon after a buy climax, so chasing
// momentum pays the curve fees twice for the privilege of catching the top.
// This bot does the opposite on the smallest curves that still allow a
// guardrail-sized stake (real reserve roughly 2-3 SOL, where the harness's
// 1%-of-reserve cap puts stakes at 0.02-0.03 SOL): it buys a dip below the
// coin's short peak only while short-window flow is still net buying from
// several distinct wallets -- profit-taking absorbed, demand not gone.
//
//   entry  >=7 trades, >=4 distinct buyers, >=62% buy flow and >=0.4 SOL net
//          inflow over the last 150 slots; price >=3% under its peak and not
//          more than +50% over its first seen price while young;
//   exit   +5% take-profit, -4% stop, or 900 slots.
// A pace controller (one completed round trip per 6000 slots, enough for the
// 20-coin guardrail in a 6-hour final window) relaxes the entry bars only
// when behind schedule. One attempt per coin; a rejected/failed sell never
// wedges a position slot. No clock, no randomness, no network.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const WINDOW_SLOTS = 150;
const MIN_RESERVE = 1n * SOL;
const MAX_RESERVE = 3n * SOL;
const MIN_BUY = SOL / 50n; // 0.02 SOL (reserve >= 2 SOL under the 1% cap)
const MIN_TRADES = 7;
const MIN_BUYERS = 4;
const MIN_BUY_SHARE = 0.62;
const MIN_NET_FLOW = 0.4; // SOL
const MAX_RISE = 0.5;
const DIP = -0.03;
const TAKE_PROFIT = 0.05;
const STOP_LOSS = -0.04;
const TIME_STOP_SLOTS = 900;
const PACE_SLOTS = 6000;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface Flow { slot: number; sol: number; buy: boolean; user: string }
interface Coin {
  flow: Flow[];
  firstPrice: number;
  firstSlot: number;
  lastPrice: number;
  peakPrice: number;
  tried: boolean;
}
interface Held { entrySlot: number; selling: boolean; sellSlot: number }

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const closedCoins = new Set<string>();
let startSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

// SOL back from selling `tokens` now, constant-product on virtual reserves
// less ~1.25% curve fees (lamports converted to SOL).
function sellEstimate(vq: bigint, vt: bigint, tokens: bigint): number {
  if (tokens === 0n || vt === 0n) return 0;
  return (Number(vq) * Number(tokens)) / (Number(vt) + Number(tokens)) * 0.9875 / 1e9;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const f of batch.fills) {
      if (f.side !== 'sell') continue;
      if (f.status === 'filled') closedCoins.add(f.mint);
      else {
        const h = held.get(f.mint);
        if (h) h.selling = false;
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, { flow: [], firstPrice: p, firstSlot: slot, lastPrice: p, peakPrice: p, tried: false });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let c = coins.get(e.mint);
      if (!c) {
        c = { flow: [], firstPrice: p, firstSlot: slot, lastPrice: p, peakPrice: p, tried: false };
        coins.set(e.mint, c);
      }
      c.lastPrice = p;
      if (p > c.peakPrice) c.peakPrice = p;
      c.flow.push({ slot, sol: Number(BigInt(e.quote_amount)) / 1e9, buy: e.is_buy, user: e.user });
      touched.add(e.mint);
    }
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c) continue;
      let i = 0;
      while (i < c.flow.length && slot - c.flow[i].slot > WINDOW_SLOTS) i++;
      if (i > 0) c.flow.splice(0, i);
    }

    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) held.set(mint, { entrySlot: slot, selling: false, sellSlot: -1 });
    }

    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!h || !curve || curve.complete) continue;
      if (h.selling && slot - h.sellSlot < 60) continue;
      const est = sellEstimate(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      const gain = pos.cost_lamports > 0n ? est / (Number(pos.cost_lamports) / 1e9) - 1 : 0;
      if ((gain >= TAKE_PROFIT || gain <= STOP_LOSS || slot - h.entrySlot >= TIME_STOP_SLOTS) &&
          orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.selling = true;
        h.sellSlot = slot;
      }
    }

    const deficit = (slot - startSlot) / PACE_SLOTS - closedCoins.size;
    const relax = deficit > 6 ? 0.7 : deficit > 3 ? 0.85 : 1;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    interface Cand { mint: string; score: number; amount: bigint }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.tried) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      if (c.flow.length < Math.ceil(MIN_TRADES * relax)) continue;
      let buySol = 0;
      let sellSol = 0;
      const buyers = new Set<string>();
      for (const f of c.flow) {
        if (f.buy) { buySol += f.sol; buyers.add(f.user); } else sellSol += f.sol;
      }
      const total = buySol + sellSol;
      if (total <= 0 || buySol / total < MIN_BUY_SHARE * relax) continue;
      if (buySol - sellSol < MIN_NET_FLOW * relax) continue;
      if (buyers.size < Math.ceil(MIN_BUYERS * relax)) continue;
      if (c.peakPrice <= 0 || c.lastPrice / c.peakPrice - 1 > DIP) continue;
      const rise = c.firstPrice > 0 && slot - c.firstSlot <= WINDOW_SLOTS * 2
        ? c.lastPrice / c.firstPrice - 1
        : 0.2;
      if (rise > MAX_RISE) continue;
      const amount = cap * 98n / 100n;
      if (amount < MIN_BUY) continue;
      cands.push({ mint, score: (buySol - sellSol) / (Number(reserve) / 1e9) + buyers.size / 50, amount });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of cands) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < cand.amount + tx) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      const c = coins.get(cand.mint);
      if (c) c.tried = true;
      free -= cand.amount + tx;
      slotsFree -= 1;
    }
    return orders;
  },
});
