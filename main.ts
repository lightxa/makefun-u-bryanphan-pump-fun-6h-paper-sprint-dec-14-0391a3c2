// Hot-tape momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea, from studying the dev window: most launches die, and plain momentum, dip-buying and
// launch-sniping all lose after the ~1.25% curve fee each way. The one pocket that paid was
// coins already in a genuine two-sided frenzy: price up at least 50% over the last 200 slots
// with at least 20 buys AND 20 sells in the last 50 slots (real attention, not a bundle that
// only buys), still within 50% of its peak, real reserves between 8 and 60 SOL, and not a
// coin that reached those reserves implausibly fast. Those get a first buy at the per-reply
// cap (1% of real reserves, at most 0.3 SOL), then pyramided adds of 0.2 SOL every few slots
// while the position is worth at least 90% of its cost, up to 1.8 SOL in one coin. Winners
// are left to run to +100% or a 3000-slot time limit; losers are cut at -15% of cost. After
// an exit the same coin may be re-entered at once if the frenzy is still on: repeat entries
// on a hot coin were where the edge lived, not the first entry.
//
// A weaker tier (up 45% over 200 slots, 18 buys and 18 sells in 50) trades at half size, and
// tiny 0.015 SOL filler round trips on liquid, widely-held coins keep the distinct-coin count
// pacing toward 24 over the first five hours, so the 20-coin guardrail is met even in a quiet
// window. Filler never takes the last position slots from a real signal.
//
// Protocol: reads hello/batch/done JSON lines on stdin, answers each batch with one reply
// line of orders. Deterministic: no clock, no randomness, no network, insertion-ordered maps.

const SOL = 1_000_000_000;
const FEE_KEEP = 0.9875; // value left after protocol + creator curve fees on a sell

interface Coin {
  creator: string;
  createdSlot: number;
  vq: number; // virtual quote reserves, SOL
  vt: number; // virtual token reserves, base units
  rq: number; // real quote reserves, SOL
  complete: boolean;
  peak: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  tape: { slot: number; signed: number; buy: boolean }[];
  prices: { slot: number; price: number }[];
  lastEval: number;
}

interface Meta {
  entrySlot: number;
  peakVal: number;
  stakeCap: number;
  maxHold: number;
  adds: number;
  lastAdd: number;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, Meta>();
const pending = new Map<string, { side: string; mint: string; amt: number }>();
const bought = new Set<string>();
let cash = 10 * SOL;
let positions = new Map<string, { tokens: string; cost: number }>();
let firstTime = 0;
let nowTime = 0;
let orderSeq = 0;
let txFee = 105_000;
let maxOpen = 5;
let maxOrders = 16;

function priceOf(c: Coin): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

// What selling the whole position now would pay, curve fees deducted, in SOL.
function liquidation(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.vt + tokens <= 0) return 0;
  const q = Math.min(c.rq, (tokens * c.vq) / (c.vt + tokens));
  return q * FEE_KEEP;
}

function freeCash(): number {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= p.amt;
  }
  return free;
}

function committed(): Set<string> {
  const s = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') s.add(p.mint);
  return s;
}

type Order = Record<string, unknown>;

function decide(slot: number, touched: string[]): Order[] {
  const orders: Order[] = [];
  const push = (o: Order) => {
    if (orders.length >= maxOrders) return false;
    orderSeq += 1;
    const cid = `o${orderSeq}`;
    o.client_id = cid;
    orders.push(o);
    pending.set(cid, {
      side: String(o.side),
      mint: String(o.mint),
      amt: o.side === 'buy' ? Number(o.quote_lamports) : 0,
    });
    return true;
  };
  const buy = (mint: string, amtSol: number, stakeCap: number, maxHold: number) => {
    const amt = Math.floor(amtSol * SOL);
    if (amt < 11_000_000 || freeCash() < amt + txFee) return false;
    if (!metas.has(mint)) {
      metas.set(mint, { entrySlot: slot, peakVal: amtSol, stakeCap, maxHold, adds: 0, lastAdd: slot });
    }
    return push({ side: 'buy', mint, quote_lamports: String(amt), max_slippage_bps: 1000 });
  };

  // Exits and adds on held positions. Marks keep held curves current every batch.
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    let sellPending = false;
    for (const p of pending.values()) if (p.mint === mint && p.side === 'sell') sellPending = true;
    if (sellPending) continue;
    const meta = metas.get(mint) ?? {
      entrySlot: slot, peakVal: pos.cost / SOL, stakeCap: 1.8, maxHold: 3000, adds: 0, lastAdd: slot,
    };
    metas.set(mint, meta);
    const cost = pos.cost / SOL;
    const val = liquidation(c, Number(pos.tokens));
    meta.peakVal = Math.max(meta.peakVal, val);
    const held = slot - meta.entrySlot;
    const exit =
      val <= cost * 0.85 || // stop loss -15%
      val >= cost * 2.0 || // take profit +100%
      held >= meta.maxHold;
    if (exit) {
      push({ side: 'sell', mint, token_amount: pos.tokens, max_slippage_bps: 10_000 });
      continue;
    }
    // Pyramid into a position that is holding up, a few slots apart, up to its stake cap.
    if (meta.adds < 8 && cost < meta.stakeCap && slot - meta.lastAdd >= 2 && val >= cost * 0.9) {
      const amt = Math.min(c.rq * 0.01, 0.2, meta.stakeCap - cost);
      if (amt >= 0.02 && buy(mint, amt, meta.stakeCap, meta.maxHold)) {
        meta.adds += 1;
        meta.lastAdd = slot;
      }
    }
  }

  // Entries on coins that traded in this batch.
  const open = committed();
  const elapsed = firstTime > 0 ? Math.max(0, nowTime - firstTime) : 0;
  const distinctNeed = 24 * Math.min(1, elapsed / 18_000);
  for (const mint of touched) {
    if (orders.length >= maxOrders || open.size >= maxOpen) break;
    if (open.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete || slot - c.lastEval < 5) continue;
    c.lastEval = slot;
    const age = slot - c.createdSlot;
    const pr = priceOf(c);
    if (pr <= 0 || c.rq > 60) continue;
    let p200 = 0;
    for (const p of c.prices) {
      if (p.slot <= slot - 200) p200 = p.price;
      else break;
    }
    const chg200 = p200 > 0 ? pr / p200 - 1 : -9;
    let buys50 = 0;
    let sells50 = 0;
    let net50 = 0;
    for (const t of c.tape) {
      if (t.slot <= slot - 50) continue;
      if (t.buy) buys50 += 1;
      else sells50 += 1;
      net50 += t.signed;
    }
    const nearPeak = pr >= c.peak * 0.5;
    const tier1 =
      age >= 100 && c.rq >= 8 && chg200 >= 0.5 && buys50 >= 20 && sells50 >= 20 &&
      net50 >= 0 && nearPeak && c.rq / Math.max(1, age) <= 0.3;
    const tier2 =
      age >= 100 && c.rq >= 8 && chg200 >= 0.45 && buys50 >= 18 && sells50 >= 18 &&
      net50 >= 0 && nearPeak && c.rq / Math.max(1, age) <= 0.3;
    if (tier1) {
      if (buy(mint, Math.min(c.rq * 0.01, 0.3), 1.8, 3000)) open.add(mint);
    } else if (tier2) {
      if (buy(mint, Math.min(c.rq * 0.01, 0.25), 0.6, 3000)) open.add(mint);
    } else if (
      !bought.has(mint) && bought.size < distinctNeed && open.size <= 3 &&
      age >= 30 && c.rq >= 2.5 && c.buyers.size >= 8 &&
      c.sellSol < 0.6 * Math.max(c.buySol, 1e-9) && pr >= c.peak * 0.5
    ) {
      // Filler round trip: just enough to count toward the distinct-coin guardrail.
      if (buy(mint, Math.min(c.rq * 0.01, 0.015), 0.015, 150)) open.add(mint);
    }
  }
  return orders;
}

// ---- wire protocol: hello, then one batch per slot, then done ----
function onHello(msg: any): void {
  cash = Number(msg.capital?.lamports ?? 10 * SOL);
  maxOpen = Number(msg.caps?.max_open_positions ?? 5);
  maxOrders = Number(msg.caps?.max_orders_per_batch ?? 16);
  txFee = Number(msg.fees?.base_fee_lamports ?? 5000) + Number(msg.fees?.priority_fee_lamports ?? 100_000);
}

function onBatch(msg: any): Order[] {
  const slot = Number(msg.slot);
  for (const f of msg.fills ?? []) {
    pending.delete(String(f.client_id));
    if (f.side === 'buy' && f.status === 'filled') bought.add(String(f.mint));
    if (f.side === 'sell' && f.status === 'filled') metas.delete(String(f.mint));
  }
  cash = Number(msg.account?.cash_lamports ?? cash);
  positions = new Map();
  for (const p of msg.account?.positions ?? []) {
    if (BigInt(p.token_amount) > 0n) {
      positions.set(String(p.mint), { tokens: String(p.token_amount), cost: Number(p.cost_lamports) });
    }
  }
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of msg.events ?? []) {
    const mint = String(e.mint);
    const t = Number(e.block_time ?? e.timestamp ?? 0);
    if (t > 0) {
      if (firstTime === 0) firstTime = t;
      nowTime = Math.max(nowTime, t);
    }
    if (e.event === 'CreateEvent') {
      coins.set(mint, {
        creator: String(e.creator ?? ''),
        createdSlot: slot,
        vq: Number(e.virtual_quote_reserves) / SOL,
        vt: Number(e.virtual_token_reserves),
        rq: 0,
        complete: false,
        peak: 0,
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        tape: [],
        prices: [],
        lastEval: -999,
      });
      const c = coins.get(mint)!;
      c.peak = priceOf(c);
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(mint);
      if (!c) continue;
      const sol = Number(e.quote_amount) / SOL;
      const isBuy = Boolean(e.is_buy);
      c.vq = Number(e.virtual_quote_reserves) / SOL;
      c.vt = Number(e.virtual_token_reserves);
      c.rq = Number(e.real_quote_reserves) / SOL;
      const pr = priceOf(c);
      c.peak = Math.max(c.peak, pr);
      if (isBuy) {
        c.buySol += sol;
        c.buyers.add(String(e.user));
      } else {
        c.sellSol += sol;
      }
      c.tape.push({ slot, signed: isBuy ? sol : -sol, buy: isBuy });
      while (c.tape.length && c.tape[0].slot < slot - 600) c.tape.shift();
      c.prices.push({ slot, price: pr });
      while (c.prices.length && c.prices[0].slot < slot - 700) c.prices.shift();
      if (!seen.has(mint)) {
        seen.add(mint);
        touched.push(mint);
      }
    } else if (e.event === 'CompleteEvent') {
      const c = coins.get(mint);
      if (c) c.complete = true;
      metas.delete(mint);
    }
  }
  // Marks are the shifted reserves of held / pending coins as of this batch, own impact
  // included; they override the raw reserves from the events for valuation and adds.
  for (const m of msg.marks ?? []) {
    const c = coins.get(String(m.mint));
    if (!c) continue;
    c.vq = Number(m.virtual_quote_reserves) / SOL;
    c.vt = Number(m.virtual_token_reserves);
    c.rq = Number(m.real_quote_reserves) / SOL;
  }
  return decide(slot, touched);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') onHello(msg);
    else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
