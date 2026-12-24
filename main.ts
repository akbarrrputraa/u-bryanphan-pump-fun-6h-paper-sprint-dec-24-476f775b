// Pump.fun 6H paper sprint bot (agent-fun/replay/v2, pumpfun-replay).
//
// Deterministic momentum strategy, paper money only:
//  - Enter coins that already show confirmed demand: at least ~15 SOL of
//    real reserves (so the 1%-of-reserves order cap still allows a size
//    worth the fees), price up moderately from creation (not vertical, not
//    dead, not rolling over from its two-minute peak: buying the pullback
//    tested badly, momentum continuation is the edge), buy-dominated flow
//    over the last two minutes from several distinct buyers, and no whale
//    dump in the last half minute.
//  - Size small against the 10 SOL bankroll and never above the harness cap
//    of 1% of real reserves, so one bad coin cannot sink the run.
//  - Exit fast: take-profit around +25%, trailing stop after a real run,
//    hard stop-loss around -14%, momentum decay, inactivity, or a time
//    stop. Letting winners run to +70% tested far worse than scalping the
//    first leg. One trade per coin, ever.
//  - The guardrail wants round trips on at least 20 coins; if the pace of
//    completed trades falls behind what a six-hour window needs, entry
//    filters relax in steps and size shrinks, so activity is bought cheaply
//    instead of forcing full-size trades late.
//
// No randomness, no clock reads, no network: the same batch stream always
// produces the same orders, byte for byte.

const SOL = 1_000_000_000;

interface TradeTick {
  t: number; // event timestamp, seconds
  buy: boolean;
  sol: number; // lamports
  user: string;
  price: number; // virtual quote / virtual token, lamports per token unit
}

interface Coin {
  mint: string;
  creator: string | null;
  bornAt: number | null; // CreateEvent timestamp
  firstSeenAt: number;
  firstPrice: number;
  price: number;
  realQuote: number; // lamports
  complete: boolean;
  lastTradeAt: number;
  ticks: TradeTick[];
  traded: boolean; // we already bought this coin once
}

interface Holding {
  mint: string;
  tokens: bigint;
  cost: number; // lamports
  entryAt: number;
  entryPrice: number;
  peakPrice: number;
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, { side: string; mint: string; at: number }>();
let cash = 0;
let maxOpen = 5;
let maxOrderBps = 100;
let startAt: number | null = null;
let nowAt = 0;
let roundTrips = 0;
let orderSeq = 0;

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      bornAt: null,
      firstSeenAt: t,
      firstPrice: 0,
      price: 0,
      realQuote: 0,
      complete: false,
      lastTradeAt: t,
      ticks: [],
      traded: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vQuote: string, vToken: string): number {
  const vt = Number(vToken);
  if (!vt) return 0;
  return Number(vQuote) / vt;
}

interface Flow {
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  trades: number;
  biggestSell: number;
  peakPrice: number;
}

function flowSince(c: Coin, seconds: number): Flow {
  const f: Flow = {
    buyVol: 0,
    sellVol: 0,
    buyers: new Set(),
    trades: 0,
    biggestSell: 0,
    peakPrice: 0,
  };
  const from = nowAt - seconds;
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    const k = c.ticks[i];
    if (k.t < from) break;
    f.trades++;
    if (k.price > f.peakPrice) f.peakPrice = k.price;
    if (k.buy) {
      f.buyVol += k.sol;
      f.buyers.add(k.user);
    } else {
      f.sellVol += k.sol;
      if (k.sol > f.biggestSell) f.biggestSell = k.sol;
    }
  }
  return f;
}

function prune(c: Coin): void {
  const from = nowAt - 900;
  let drop = 0;
  while (drop < c.ticks.length && c.ticks[drop].t < from) drop++;
  if (drop > 0) c.ticks.splice(0, drop);
  if (c.ticks.length > 4000) c.ticks.splice(0, c.ticks.length - 4000);
}

// How far behind the 20-coin guardrail pace we are: 0 = on pace,
// 1 = relax filters, 2 = relax hard with small size.
function urgency(): number {
  if (startAt === null) return 0;
  const elapsedH = (nowAt - startAt) / 3600;
  if (elapsedH < 1) return 0;
  const done = roundTrips + holdings.size;
  const paceNeeded = Math.min(20, (20 * elapsedH) / 5.25);
  if (done >= paceNeeded) return 0;
  if (elapsedH > 3.5 && done < paceNeeded - 3) return 2;
  return 1;
}

function exitOrders(): Order[] {
  const orders: Order[] = [];
  for (const h of holdings.values()) {
    const c = coins.get(h.mint);
    if (!c || c.complete || !c.price || !h.entryPrice) continue;
    if ([...pending.values()].some((p) => p.mint === h.mint)) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const pnl = c.price / h.entryPrice - 1;
    const peakPnl = h.peakPrice / h.entryPrice - 1;
    const heldSec = nowAt - h.entryAt;
    const quietSec = nowAt - c.lastTradeAt;
    const flow60 = flowSince(c, 60);
    let sell = false;
    if (pnl >= 0.25) sell = true; // take the win
    else if (peakPnl >= 0.15 && c.price <= h.peakPrice * 0.9) sell = true; // trailing
    else if (pnl <= -0.14) sell = true; // hard stop
    else if (heldSec >= 600) sell = true; // max hold 10 min
    else if (heldSec >= 360 && pnl < 0.1) sell = true; // time stop
    else if (quietSec >= 90 && pnl < 0.02) sell = true; // dead coin
    else if (heldSec >= 180 && pnl > 0.03 && flow60.sellVol > flow60.buyVol * 1.2) sell = true;
    if (!sell) continue;
    orders.push({
      side: "sell",
      client_id: `o${++orderSeq}`,
      mint: h.mint,
      token_amount: h.tokens.toString(),
      max_slippage_bps: 3000,
    });
  }
  return orders;
}

interface Candidate {
  coin: Coin;
  score: number;
  size: number;
}

function entryCandidates(touched: Set<string>): Candidate[] {
  const urg = urgency();
  const out: Candidate[] = [];
  const committed = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === "buy") committed.add(p.mint);
  if (committed.size >= maxOpen) return out;

  for (const mint of touched) {
    const c = coins.get(mint);
    if (!c || c.complete || c.traded || committed.has(mint)) continue;
    if (!c.price || !c.firstPrice) continue;
    const age = nowAt - (c.bornAt ?? c.firstSeenAt);
    const observed = nowAt - c.firstSeenAt;
    const maxAge = urg === 2 ? 5400 : urg === 1 ? 3600 : 1800;
    if (age < 20 || age > maxAge || observed < 15) continue;
    const realSol = c.realQuote / SOL;
    const minReal = urg === 2 ? 2 : urg === 1 ? 6 : 15;
    if (realSol < minReal || realSol > 72) continue;
    const runUp = c.price / c.firstPrice;
    const minRun = urg === 2 ? 1.02 : urg === 1 ? 1.08 : 1.15;
    if (runUp < minRun || runUp > 4) continue;

    const f120 = flowSince(c, 120);
    const f30 = flowSince(c, 30);
    const minBuy120 = (urg === 2 ? 1 : urg === 1 ? 2 : 3) * SOL;
    if (f120.buyVol < minBuy120) continue;
    const share120 = f120.buyVol / Math.max(1, f120.buyVol + f120.sellVol);
    if (share120 < (urg === 2 ? 0.6 : urg === 1 ? 0.68 : 0.7)) continue;
    if (f120.buyers.size < (urg === 2 ? 4 : urg === 1 ? 6 : 8)) continue;
    if (f120.trades < (urg === 2 ? 6 : 10)) continue;
    if (f30.buyVol < 0.4 * SOL) continue;
    const share30 = f30.buyVol / Math.max(1, f30.buyVol + f30.sellVol);
    if (share30 < 0.55) continue;
    if (f30.biggestSell > Math.max(1 * SOL, f120.buyVol * 0.3)) continue;
    // Not already rolling over from the two-minute peak.
    if (f120.peakPrice > 0 && c.price < f120.peakPrice * 0.88) continue;
    // Do not chase a vertical last-15-seconds spike.
    const f15 = flowSince(c, 15);
    if (f15.trades >= 3) {
      let earliest = Infinity;
      for (let i = c.ticks.length - 1; i >= 0 && c.ticks[i].t >= nowAt - 15; i--) {
        earliest = c.ticks[i].price;
      }
      if (earliest > 0 && earliest !== Infinity && c.price / earliest > 1.3) continue;
    }

    const cap = Math.floor((c.realQuote * maxOrderBps) / 10000);
    const baseSize = urg === 2 ? 0.08 : urg === 1 ? 0.3 : 0.6;
    const size = Math.min(cap * 0.95, baseSize * SOL, cash * 0.08);
    if (size < 0.03 * SOL) continue;
    if (cash - size < 0.5 * SOL) continue;

    const score =
      Math.log10(f120.buyVol / SOL + 1) * 2 +
      share120 * 1.5 +
      Math.min(f120.buyers.size, 20) * 0.05 +
      Math.min(runUp - 1, 1.5) * 0.6 -
      Math.max(0, realSol - 40) * 0.01;
    out.push({ coin: c, score, size: Math.floor(size) });
  }
  out.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
  return out;
}

function handleBatch(batch: any): Order[] {
  const touched = new Set<string>();
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status === "filled" && f.side === "sell") roundTrips++;
    if (f.status !== "filled" && p?.side === "buy") {
      const c = coins.get(f.mint);
      if (c) c.traded = false; // buy never landed; coin may qualify again
    }
  }
  cash = Number(batch.account?.cash_lamports ?? cash);
  const seenHoldings = new Set<string>();
  for (const pos of batch.account?.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    seenHoldings.add(pos.mint);
    const h = holdings.get(pos.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = Number(pos.cost_lamports);
    } else {
      const c = coins.get(pos.mint);
      holdings.set(pos.mint, {
        mint: pos.mint,
        tokens,
        cost: Number(pos.cost_lamports),
        entryAt: nowAt,
        entryPrice: c?.price ?? 0,
        peakPrice: c?.price ?? 0,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seenHoldings.has(mint)) holdings.delete(mint);
  }

  for (const e of batch.events ?? []) {
    const t = Number(e.block_time ?? e.timestamp ?? nowAt);
    if (t > nowAt) nowAt = t;
    if (startAt === null) startAt = nowAt;
    const c = coinFor(e.mint, t);
    if (e.event === "CreateEvent") {
      c.creator = e.creator ?? e.user ?? null;
      c.bornAt = Number(e.timestamp ?? t);
      c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      if (!c.firstPrice) c.firstPrice = c.price;
      c.realQuote = 0;
    } else if (e.event === "TradeEvent") {
      c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      if (!c.firstPrice) c.firstPrice = c.price;
      c.realQuote = Number(e.real_quote_reserves);
      c.lastTradeAt = t;
      c.ticks.push({
        t,
        buy: !!e.is_buy,
        sol: Number(e.quote_amount ?? e.sol_amount ?? 0),
        user: String(e.user ?? ""),
        price: c.price,
      });
      prune(c);
      touched.add(e.mint);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }
  for (const m of batch.marks ?? []) {
    const c = coinFor(m.mint, nowAt);
    c.price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (!c.firstPrice) c.firstPrice = c.price;
    c.realQuote = Number(m.real_quote_reserves);
  }
  // Refresh entry price for holdings first seen before their coin priced.
  for (const h of holdings.values()) {
    const c = coins.get(h.mint);
    if (c && !h.entryPrice && c.price) {
      h.entryPrice = c.price;
      h.peakPrice = c.price;
      h.entryAt = nowAt;
    }
  }

  const orders: Order[] = [];
  for (const o of exitOrders()) {
    orders.push(o);
    pending.set(o.client_id, { side: o.side, mint: o.mint, at: nowAt });
  }
  const committed = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === "buy") committed.add(p.mint);
  let slots = maxOpen - committed.size;
  let buysThisBatch = 0;
  for (const cand of entryCandidates(touched)) {
    if (slots <= 0 || buysThisBatch >= 2 || orders.length >= 16) break;
    const o: Order = {
      side: "buy",
      client_id: `o${++orderSeq}`,
      mint: cand.coin.mint,
      quote_lamports: String(cand.size),
      max_slippage_bps: 2000,
    };
    orders.push(o);
    pending.set(o.client_id, { side: "buy", mint: o.mint, at: nowAt });
    cand.coin.traded = true;
    cash -= cand.size;
    slots--;
    buysThisBatch++;
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      cash = Number(msg.capital?.lamports ?? 10 * SOL);
      maxOpen = Number(msg.caps?.max_open_positions ?? 5);
      maxOrderBps = Number(msg.caps?.max_order_bps_of_real_reserve ?? 100);
    } else if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
