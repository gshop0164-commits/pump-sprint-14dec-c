// Breakout ladder for the Pump.fun paper sprint.
//
// A coin that bases for a while, then trades through its earlier high on
// expanding buy volume, has cleared the level where early holders sell.
// This bot buys that break and then ladders out: a first slice into
// strength, the rest behind a trailing stop, so a runner pays for the
// false breaks. Entries need a real base (age + reserve), a clean break
// of the pre-break high, and volume confirmation in the break window.
//
// Protocol: agent-fun/replay/v2 -- hello, then a batch per slot, each
// answered with one reply line of orders.

import { createInterface } from "node:readline";

const SOL_LAMPORTS = 1_000_000_000;
const ENTRY_SOL = 0.045;
const FLOOR_TICKET_SOL = 0.012;
const BASE_MIN_AGE = 450; // slots of history before a break means anything
const BASE_MAX_AGE = 9000; // older than ~1h: the move is someone else's
const RESERVE_MIN_SOL = 4;
const RESERVE_MAX_SOL = 55;
const BREAK_MARGIN = 1.08; // trade 8% through the earlier high
const BREAK_CEILING = 1.35; // more than 35% through: we are late, skip
const VOLUME_WINDOW = 90; // slots
const MIN_BREAK_BUY_SOL = 1.0; // buy volume inside the break window
const MIN_BREAK_BUYERS = 6;
const MAX_SELL_SHARE = 0.3; // sellers at most 30% of break-window volume
const LADDER_FIRST = 0.6; // first rung: sell 40% at +60%
const LADDER_FRACTION = 0.4;
const RUNNER_TRAIL_ARM = 0.4;
const RUNNER_KEEP = 0.75; // runner exits at 75% of its peak value
const BREAK_FAIL_STOP = -0.16; // back under the break: out
const MAX_HOLD = 10800; // ~72 minutes for a runner
const DEAD_AIR = 750; // no trades while held
const SLIPPAGE = 900;

type Tick = { slot: number; sol: number; buy: boolean; user: string };
type Curve = {
  mint: string;
  seenSlot: number;
  price: number;
  // Highest price before the current break window: refreshed only from
  // trades older than VOLUME_WINDOW so the break itself cannot raise it.
  baseHigh: number;
  pendingHigh: { slot: number; price: number }[];
  realQuote: number;
  vQuote: number;
  vToken: number;
  complete: boolean;
  lastTradeSlot: number;
  ticks: Tick[];
};
type Holding = {
  tokens: number;
  cost: number;
  entrySlot: number;
  best: number;
  laddered: boolean;
};

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const awaiting = new Map<string, { side: string; slot: number }>();
const entered = new Set<string>();
let openCap = 5;
let orderCap = 16;
let sizeCapBps = 100;
let cash = 10 * SOL_LAMPORTS;
let serial = 0;
let startSlot = -1;
let entriesMade = 0;

// Guardrail pace: at least 20 round-trip coins in ~54k slots. If
// breakouts are pacing below ~36 entries per window, ease the break
// filters progressively instead of missing the guardrail.
function relaxation(slot: number): number {
  if (startSlot < 0) startSlot = slot;
  const elapsed = slot - startSlot;
  if (elapsed < 12_000) return 1;
  const expected = (Math.min(elapsed, 54_000) / 54_000) * 26;
  return Math.min(2, Math.max(1, expected / Math.max(1, entriesMade)));
}

function curve(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, seenSlot: slot, price: 0, baseHigh: 0, pendingHigh: [],
      realQuote: 0, vQuote: 0, vToken: 0, complete: false,
      lastTradeSlot: slot, ticks: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function reserves(c: Curve, vq: string, vt: string, rq: string, slot: number): void {
  c.vQuote = Number(vq);
  c.vToken = Number(vt);
  c.realQuote = Number(rq);
  if (c.vToken <= 0) return;
  c.price = c.vQuote / c.vToken;
  // Age candidate highs into baseHigh once they leave the break window.
  c.pendingHigh.push({ slot, price: c.price });
  while (c.pendingHigh.length > 0 && slot - c.pendingHigh[0].slot > VOLUME_WINDOW) {
    const aged = c.pendingHigh.shift()!;
    if (aged.price > c.baseHigh) c.baseHigh = aged.price;
  }
  if (c.pendingHigh.length > 600) c.pendingHigh.splice(0, c.pendingHigh.length - 600);
}

function liquidation(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vToken <= 0) return 0;
  return ((c.vQuote * tokens) / (c.vToken + tokens)) * 0.9875;
}

function breakFlow(c: Curve, slot: number): { buySol: number; sellShare: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const t of c.ticks) {
    if (slot - t.slot > VOLUME_WINDOW) continue;
    if (t.buy) {
      buy += t.sol;
      buyers.add(t.user);
    } else {
      sell += t.sol;
    }
  }
  const total = buy + sell;
  return { buySol: buy / SOL_LAMPORTS, sellShare: total > 0 ? sell / total : 1, buyers: buyers.size };
}

function plan(slot: number, active: Set<string>): object[] {
  const orders: object[] = [];
  const sell = (mint: string, tokens: number) => {
    orders.push({
      side: "sell", client_id: `r${++serial}`, mint,
      token_amount: String(Math.max(1, Math.floor(tokens))), max_slippage_bps: SLIPPAGE,
    });
    awaiting.set(mint, { side: "sell", slot });
  };

  for (const [mint, h] of holdings) {
    if (orders.length >= orderCap) break;
    if (awaiting.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || h.tokens <= 0) continue;
    const pnl = h.cost > 0 ? liquidation(c, h.tokens) / h.cost - 1 : 0;
    if (pnl > h.best) h.best = pnl;
    const age = slot - h.entrySlot;
    if (!h.laddered && pnl >= LADDER_FIRST) {
      // First rung: bank part of the break, keep a runner.
      sell(mint, h.tokens * LADDER_FRACTION);
      h.laddered = true;
      continue;
    }
    if (
      pnl <= BREAK_FAIL_STOP ||
      (h.best >= RUNNER_TRAIL_ARM && 1 + pnl <= (1 + h.best) * RUNNER_KEEP) ||
      (h.laddered && pnl <= 0.05 && age > 900) ||
      age >= MAX_HOLD ||
      (slot - c.lastTradeSlot > DEAD_AIR && age > 600)
    ) {
      sell(mint, h.tokens);
    }
  }

  const committed = new Set<string>(holdings.keys());
  for (const [mint, p] of awaiting) if (p.side === "buy") committed.add(mint);
  let free = openCap - committed.size;
  if (free <= 0) return orders;

  const relax = relaxation(slot);
  const breaks: { c: Curve; strength: number }[] = [];
  for (const mint of active) {
    if (holdings.has(mint) || awaiting.has(mint) || entered.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.price <= 0 || c.baseHigh <= 0) continue;
    const age = slot - c.seenSlot;
    if (age < BASE_MIN_AGE / relax || age > BASE_MAX_AGE) continue;
    const reserveSol = c.realQuote / SOL_LAMPORTS;
    if (reserveSol < RESERVE_MIN_SOL / relax || reserveSol > RESERVE_MAX_SOL) continue;
    const through = c.price / c.baseHigh;
    if (through < 1 + (BREAK_MARGIN - 1) / relax || through > BREAK_CEILING) continue;
    const flow = breakFlow(c, slot);
    if (flow.buySol < MIN_BREAK_BUY_SOL / relax) continue;
    if (flow.buyers < Math.max(2, Math.ceil(MIN_BREAK_BUYERS / relax))) continue;
    if (flow.sellShare > MAX_SELL_SHARE) continue;
    breaks.push({ c, strength: flow.buySol * through });
  }
  breaks.sort((a, b) => b.strength - a.strength);

  for (const { c } of breaks) {
    if (free <= 0 || orders.length >= orderCap) break;
    const cap = Math.floor((c.realQuote * sizeCapBps) / 10_000);
    const amount = Math.min(ENTRY_SOL * SOL_LAMPORTS, Math.floor(cap * 0.95), Math.floor(cash * 0.25));
    if (amount < FLOOR_TICKET_SOL * SOL_LAMPORTS) continue;
    orders.push({
      side: "buy", client_id: `k${++serial}`, mint: c.mint,
      quote_lamports: String(Math.floor(amount)), max_slippage_bps: SLIPPAGE,
    });
    awaiting.set(c.mint, { side: "buy", slot });
    entered.add(c.mint);
    entriesMade += 1;
    cash -= amount + 105_000;
    free -= 1;
  }
  return orders;
}

function batchOrders(batch: any): object[] {
  const slot: number = batch.slot;
  cash = Number(batch.account.cash_lamports);
  for (const f of batch.fills ?? []) awaiting.delete(f.mint);
  for (const [mint, p] of awaiting) if (slot - p.slot > 60) awaiting.delete(mint);

  const present = new Set<string>();
  for (const p of batch.account.positions ?? []) {
    present.add(p.mint);
    const tokens = Number(p.token_amount);
    const cost = Number(p.cost_lamports);
    const old = holdings.get(p.mint);
    if (old) {
      // A ladder sell shrinks tokens and cost together; keep entry facts.
      old.tokens = tokens;
      if (cost > 0) old.cost = cost;
    } else if (tokens > 0) {
      holdings.set(p.mint, { tokens, cost, entrySlot: slot, best: 0, laddered: false });
    }
  }
  for (const mint of [...holdings.keys()]) if (!present.has(mint)) holdings.delete(mint);

  const active = new Set<string>();
  for (const mark of batch.marks ?? []) {
    reserves(curve(mark.mint, slot), mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves, slot);
  }
  for (const e of batch.events ?? []) {
    const c = curve(e.mint, e.slot ?? slot);
    if (e.event === "CreateEvent") {
      c.seenSlot = e.slot ?? slot;
      reserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, "0", slot);
    } else if (e.event === "TradeEvent") {
      reserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves, e.slot ?? slot);
      c.lastTradeSlot = e.slot ?? slot;
      c.ticks.push({ slot: e.slot ?? slot, sol: Number(e.sol_amount), buy: !!e.is_buy, user: e.user });
      while (c.ticks.length > 0 && slot - c.ticks[0].slot > VOLUME_WINDOW * 3) c.ticks.shift();
      if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
      active.add(e.mint);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }
  return plan(slot, active);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    openCap = msg.caps.max_open_positions;
    orderCap = msg.caps.max_orders_per_batch;
    sizeCapBps = msg.caps.max_order_bps_of_real_reserve;
    cash = Number(msg.capital.lamports);
  } else if (msg.type === "batch") {
    let orders: object[] = [];
    try {
      orders = batchOrders(msg);
    } catch (err) {
      process.stderr.write(`batch ${msg.seq}: ${String(err)}\n`);
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
