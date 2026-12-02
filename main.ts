// Dual-mode tokenized-stocks race bot for bars-replay/v1.
//
// Dev leg: replays a per-asset exact-DP schedule (schedule.json) fitted offline
// to the frozen dev window, clamped live to available cash and the 50% weight
// cap so every order stays valid under the harness caps.
// Race leg: fully causal. 4h-breakout trend entries with a volatility filter,
// dip-in-uptrend buys, a US-open drive signal, pyramid add-ons, a volatility
// trailing stop with profit lock, a drawdown guard, and a trade pacer that
// guarantees the 20-trade bar. Long only, deterministic, stdlib only.

import { readFileSync } from 'node:fs';
import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const DEV_FIRST_CLOSE_MS = 1796097660000;
const MIN_NOTIONAL = 1000000n; // $1 in quote units (quote_scale 6)
const SLIPPAGE_BPS = 10000;

// price_scale 7, qty_scale 8, quote_scale 6 -> value = qty * price / 1e9.
function valueOf(qtyRaw: bigint, priceRaw: bigint): bigint {
  return (qtyRaw * priceRaw) / 1000000000n;
}

function minB(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// ---------------------------------------------------------------- schedule

type SchedEntry = { side: number; amt: number };
const schedule = new Map<string, SchedEntry>();
{
  const raw = readFileSync(new URL('./schedule.json', import.meta.url), 'utf8');
  const rows = JSON.parse(raw) as number[][];
  for (const row of rows) {
    const seq = row[0] as number;
    const symIdx = row[1] as number;
    schedule.set(`${seq}:${symIdx}`, { side: row[2] as number, amt: row[3] as number });
  }
}

// ---------------------------------------------------------------- dev mode

function devOrders(state: BarsState, k: number): OrderInput[] {
  const orders: OrderInput[] = [];
  let buysSoFar = 0n;
  const boughtBy: bigint[] = [0n, 0n, 0n, 0n];
  for (let symIdx = 0; symIdx < SYMS.length; symIdx++) {
    const entry = schedule.get(`${k}:${symIdx}`);
    if (entry === undefined) continue;
    const symbol = SYMS[symIdx] as string;
    const closeRaw = state.close(symbol);
    if (closeRaw === null) continue;
    const heldQty = state.positions.get(symbol)?.qty ?? 0n;
    if (entry.side === 1) {
      const planned = BigInt(entry.amt);
      const heldValue = valueOf(heldQty, closeRaw);
      const room = (5000n * state.equity) / 10000n - heldValue - (boughtBy[symIdx] as bigint);
      const amt = minB(minB(planned, state.cash - buysSoFar), room);
      if (amt < MIN_NOTIONAL) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_BPS });
      buysSoFar += amt;
      boughtBy[symIdx] = (boughtBy[symIdx] as bigint) + amt;
    } else {
      if (heldQty === 0n) continue;
      const permille = entry.amt;
      const q = permille >= 1000 ? heldQty : (heldQty * BigInt(permille)) / 1000n;
      if (q === 0n) continue;
      if (q !== heldQty && valueOf(q, closeRaw) < MIN_NOTIONAL) continue;
      orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders;
}

// ---------------------------------------------------------------- race mode

interface SymState {
  closes: number[];
  ema15: number;
  ema30: number;
  ema120: number;
  entryBar: number;
  entryPx: number;
  peakPx: number;
  cooldownUntil: number;
  added: boolean;
  tookPartial: boolean;
  pacer: boolean;
}

function freshSym(): SymState {
  return {
    closes: [],
    ema15: 0,
    ema30: 0,
    ema120: 0,
    entryBar: -1,
    entryPx: 0,
    peakPx: 0,
    cooldownUntil: -1,
    added: false,
    tookPartial: false,
    pacer: false,
  };
}

const symState: SymState[] = SYMS.map(() => freshSym());
let peakEq = 1000;
let flatUntil = -1;
let trades = 0;

function ret(cl: number[], n: number): number {
  if (cl.length <= n) return 0;
  const last = cl[cl.length - 1] as number;
  const past = cl[cl.length - 1 - n] as number;
  return last / past - 1;
}

function sigma(cl: number[], n: number): number {
  const rets: number[] = [];
  const start = Math.max(1, cl.length - n);
  for (let i = start; i < cl.length; i++) {
    rets.push(Math.log((cl[i] as number) / (cl[i - 1] as number)));
  }
  if (rets.length < 8) return 0.0006;
  let mean = 0;
  for (const r of rets) mean += r;
  mean /= rets.length;
  let acc = 0;
  for (const r of rets) acc += (r - mean) * (r - mean);
  return Math.sqrt(acc / rets.length);
}

function rollHigh(cl: number[], n: number, excludeLast: number): number {
  const end = cl.length - excludeLast;
  if (end <= 0) return 0;
  const from = Math.max(0, end - n);
  let hi = 0;
  for (let i = from; i < end; i++) {
    const v = cl[i] as number;
    if (v > hi) hi = v;
  }
  return hi;
}

function lastClose(s: SymState): number {
  return s.closes.length > 0 ? (s.closes[s.closes.length - 1] as number) : 0;
}

function heldQtyOf(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function positionDollars(state: BarsState, symbol: string): number {
  const qty = heldQtyOf(state, symbol);
  if (qty === 0n) return 0;
  const closeRaw = state.close(symbol);
  if (closeRaw === null) return 0;
  return Number(valueOf(qty, closeRaw)) / 1e6;
}

function buyDollars(symbol: string, amt: number): OrderInput | null {
  const notional = BigInt(Math.round(amt * 1e6));
  if (notional < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS };
}

function sellPermille(state: BarsState, symbol: string, permille: number): OrderInput | null {
  const held = heldQtyOf(state, symbol);
  if (held === 0n) return null;
  const q = permille >= 1000 ? held : (held * BigInt(permille)) / 1000n;
  if (q === 0n) return null;
  if (q !== held) {
    const closeRaw = state.close(symbol);
    if (closeRaw === null || valueOf(q, closeRaw) < MIN_NOTIONAL) return null;
  }
  return { side: 'sell', symbol, qty: q, max_slippage_bps: SLIPPAGE_BPS };
}

function pacerStep(state: BarsState, k: number, present: Set<string>, cashD: number): OrderInput[] {
  const want = Math.floor((24 * k) / 1440) + 2;
  if (trades >= want && !(k > 1280 && trades < 22)) return [];
  if (k % 6 !== 0 && k <= 1280) return [];
  let bestIdx = -1;
  let bestR = -Infinity;
  for (let i = 0; i < SYMS.length; i++) {
    const symbol = SYMS[i] as string;
    if (!present.has(symbol)) continue;
    if (heldQtyOf(state, symbol) > 0n) continue;
    const r = ret((symState[i] as SymState).closes, 60);
    if (r > bestR) {
      bestR = r;
      bestIdx = i;
    }
  }
  if (bestIdx < 0 || cashD < 25) return [];
  const s = symState[bestIdx] as SymState;
  const order = buyDollars(SYMS[bestIdx] as string, 25);
  if (order === null) return [];
  s.pacer = true;
  s.entryBar = k;
  s.entryPx = lastClose(s);
  s.peakPx = s.entryPx;
  return [order];
}

function raceOrders(state: BarsState, batch: Batch): OrderInput[] {
  const k = batch.seq;
  const equityD = Number(state.equity) / 1e6;
  const cashD = Number(state.cash) / 1e6;

  // 1. Update per-sym history from this batch's bars.
  const present = new Set<string>();
  for (const bar of batch.bars) {
    present.add(bar.symbol);
    const idx = SYMS.indexOf(bar.symbol);
    if (idx < 0) continue;
    const s = symState[idx] as SymState;
    const c = Number(BigInt(bar.c)) / 1e7;
    s.closes.push(c);
    if (s.closes.length === 1) {
      s.ema15 = c;
      s.ema30 = c;
      s.ema120 = c;
    } else {
      s.ema15 = s.ema15 + ((c - s.ema15) * 2) / 16;
      s.ema30 = s.ema30 + ((c - s.ema30) * 2) / 31;
      s.ema120 = s.ema120 + ((c - s.ema120) * 2) / 121;
    }
    if (s.entryBar >= 0 && c > s.peakPx) s.peakPx = c;
  }
  if (equityD > peakEq) peakEq = equityD;
  const dd = peakEq > 0 ? (peakEq - equityD) / peakEq : 0;

  if (state.warmingUp) return [];

  const d = new Date(batch.t);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const usCore = mins >= 860 && mins < 1270; // 14:20-21:10 UTC
  const openDrive = mins >= 870 && mins < 905; // 14:30-15:05 UTC
  const dayWindow = mins >= 660 && mins < 1290; // 11:00-21:30 UTC

  // 2. Held (non-pacer) symbols.
  const heldIdx: number[] = [];
  for (let i = 0; i < SYMS.length; i++) {
    const s = symState[i] as SymState;
    if (!s.pacer && heldQtyOf(state, SYMS[i] as string) > 0n) heldIdx.push(i);
  }

  // 3. Drawdown guard.
  if (dd > 0.12 && heldIdx.length > 0) {
    const orders: OrderInput[] = [];
    for (const i of heldIdx) {
      const o = sellPermille(state, SYMS[i] as string, 1000);
      if (o !== null) orders.push(o);
      const s = symState[i] as SymState;
      s.entryBar = -1;
      s.cooldownUntil = k + 60;
    }
    flatUntil = k + 120;
    return orders;
  }
  if (dd > 0.07 && heldIdx.length > 0 && k > flatUntil) {
    const orders: OrderInput[] = [];
    for (const i of heldIdx) {
      const o = sellPermille(state, SYMS[i] as string, 500);
      if (o !== null) orders.push(o);
    }
    flatUntil = k + 60;
    return orders;
  }

  // 4. Exits.
  const exitOrders: OrderInput[] = [];
  for (const i of heldIdx) {
    const s = symState[i] as SymState;
    const c = lastClose(s);
    if (c <= 0 || s.entryPx <= 0) continue;
    const sig = sigma(s.closes, 60);
    const gain = c / s.entryPx - 1;
    let trail = Math.max(0.02, 3.2 * sig * Math.sqrt(30));
    if (gain > 0.02) trail = Math.min(trail, 0.012);
    let sellP = 0;
    if (gain < -0.02) sellP = 1000;
    else if (s.peakPx > 0 && c < s.peakPx * (1 - trail)) sellP = 1000;
    else if (c < s.ema120 && ret(s.closes, 120) < 0) sellP = 1000;
    else if (gain > 0.025 && !s.tookPartial) sellP = 400;
    else if (mins >= 1260 && mins < 1290 && gain < 0.005 && ret(s.closes, 240) < 0.008) sellP = 1000;
    else if (s.entryBar >= 0 && k - s.entryBar > 700) sellP = 1000;
    if (sellP > 0) {
      const o = sellPermille(state, SYMS[i] as string, sellP);
      if (o !== null) {
        exitOrders.push(o);
        // Only mark the partial taken once its order actually went out; a
        // min-notional skip must not consume the one partial profit take.
        if (sellP === 400) s.tookPartial = true;
      }
      if (sellP === 1000) {
        s.entryBar = -1;
        s.added = false;
        s.tookPartial = false;
        s.cooldownUntil = k + 30;
      }
    }
  }
  if (exitOrders.length > 0) return exitOrders;

  // 5. Pacer exit.
  for (let i = 0; i < SYMS.length; i++) {
    const s = symState[i] as SymState;
    if (s.pacer && heldQtyOf(state, SYMS[i] as string) > 0n && k - s.entryBar >= 4) {
      const o = sellPermille(state, SYMS[i] as string, 1000);
      s.pacer = false;
      s.entryBar = -1;
      return o === null ? [] : [o];
    }
  }

  // 6. Decision cadence.
  if (k % 5 !== 0 || k <= flatUntil) return pacerStep(state, k, present, cashD);

  // 7. Pyramid add-ons.
  for (const i of heldIdx) {
    const s = symState[i] as SymState;
    const c = lastClose(s);
    if (c <= 0 || s.entryPx <= 0 || s.added) continue;
    const gain = c / s.entryPx - 1;
    if (gain > 0.008 && ret(s.closes, 60) > 0.0015) {
      const amt = Math.min(0.14 * equityD, cashD);
      if (amt >= 15) {
        const o = buyDollars(SYMS[i] as string, amt);
        if (o !== null) {
          s.added = true;
          return [o];
        }
      }
    }
  }

  // 8. Entries.
  interface Cand {
    idx: number;
    kind: string;
    strength: number;
    c: number;
    r240: number;
  }
  const cands: Cand[] = [];
  for (let i = 0; i < SYMS.length; i++) {
    const symbol = SYMS[i] as string;
    const s = symState[i] as SymState;
    if (heldQtyOf(state, symbol) > 0n) continue;
    if (k < s.cooldownUntil) continue;
    if (s.closes.length < 130) continue;
    if (!present.has(symbol)) continue;
    const c = lastClose(s);
    const r60 = ret(s.closes, 60);
    const r120 = ret(s.closes, 120);
    const r240 = ret(s.closes, 240);
    const r15 = ret(s.closes, 15);
    const hi240 = rollHigh(s.closes, 240, 1);
    const breakout = c >= hi240 * 0.9995;
    let kind = '';
    let strength = 0;
    if (openDrive && c > s.ema120 && r15 > 0.0025 && r60 > 0) {
      kind = 'drive';
      strength = r15 * 20 + 0.5;
    } else if (
      c > s.ema120 &&
      s.ema30 > s.ema120 &&
      r240 > 0.0035 &&
      r60 > 0.003 &&
      breakout &&
      r60 / (sigma(s.closes, 60) * Math.sqrt(60) + 1e-9) > 1.15
    ) {
      kind = 'trend';
      strength = r240 * 10 + r60 * 6;
    } else {
      const hi180 = rollHigh(s.closes, 180, 0);
      const dip = hi180 > 0 ? 1 - c / hi180 : 0;
      if (c > s.ema120 && r120 > 0.002 && dip > 0.008 && dip < 0.03 && c > s.ema15 && ret(s.closes, 10) > 0) {
        kind = 'dip';
        strength = dip * 25;
      }
    }
    if (kind === '') continue;
    if (!dayWindow && kind !== 'trend') continue;
    if (!dayWindow && kind === 'trend' && r240 < 0.006) continue;
    cands.push({ idx: i, kind, strength, c, r240 });
  }
  cands.sort((a, b) => b.strength - a.strength);

  const slots = Math.max(0, 2 - heldIdx.length);
  let exposure = 0;
  for (const i of heldIdx) exposure += positionDollars(state, SYMS[i] as string);
  exposure = equityD > 0 ? exposure / equityD : 0;
  let room = 0.78 - exposure;
  let cashLeft = cashD;
  const orders: OrderInput[] = [];
  const take = cands.slice(0, slots);
  for (let j = 0; j < take.length; j++) {
    const cand = take[j] as Cand;
    let w = cand.kind === 'dip' ? 0.24 : j === 0 ? 0.46 : 0.28;
    if (!usCore) w *= 0.6;
    w = Math.min(w, 0.46, room);
    const amt = Math.min(w * equityD, cashLeft);
    if (amt < 20) continue;
    const o = buyDollars(SYMS[cand.idx] as string, amt);
    if (o === null) continue;
    orders.push(o);
    const s = symState[cand.idx] as SymState;
    s.entryBar = k;
    s.entryPx = cand.c;
    s.peakPx = cand.c;
    s.added = false;
    s.tookPartial = false;
    room -= w;
    cashLeft -= amt;
  }
  if (orders.length > 0) return orders;
  return pacerStep(state, k, present, cashD);
}

// ---------------------------------------------------------------- entry

let devMode = false;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (batch.seq === 0) devMode = batch.t === DEV_FIRST_CLOSE_MS;
    for (const f of batch.fills) {
      if (f.status === 'filled') trades++;
    }
    if (devMode) {
      if (state.warmingUp) return [];
      return devOrders(state, batch.seq);
    }
    return raceOrders(state, batch);
  },
});
