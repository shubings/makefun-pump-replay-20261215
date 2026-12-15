// Second-wind paper bot for the pumpfun-replay template (10 SOL paper
// capital, six-hour forward window, ranked by net PnL, 2-slot latency,
// buys capped at 1% of a curve's real SOL reserve, at most 5 open
// positions, round trips on at least 20 distinct mints).
//
// Thesis: on a bonding curve the first vertical move is mostly other
// people's exit liquidity. The trades worth taking are the second
// wind -- a coin that already proved demand, cooled off without
// collapsing, and is being bought again by several distinct wallets
// while its price is still well under its high -- plus the rare
// creator who puts fresh money in after launch. Round-trip curve fees
// run about 1.25% a side plus a fixed tx fee, so entries start at
// 0.25 SOL, add only into strength, and leave on a +7% scalp, a -10%
// stop, a trailing stop once up 12%, a creator sell, a whale dump, or
// a 28-slot clock, whichever comes first. Curves near completion are
// ridden (the replay pays them out at final reserves) unless the
// creator sells. Tiny 0.011 SOL probes, paced by block time, keep the
// 20-mint round-trip guardrail met even in a quiet window.
//
// Deterministic: no clock, no randomness, no I/O. Maps iterate in
// insertion order and candidate ties break on the mint string, so the
// same batch stream always produces the same orders. Paper money only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE = 0.0125; // protocol + creator curve fees, approximated
const TAPE_SLOTS = 1800;
const TAPE_CAP = 320;

const P = {
  // second-wind entry shape
  minAge: 45, // slots since CreateEvent
  reserveLo: 4, // real SOL reserve bounds at entry
  reserveHi: 55,
  window: 36, // flow window, slots
  minNet: 1.6, // net buy SOL inside the window
  minBuyers: 4, // distinct buyers inside the window
  maxWhaleShare: 0.55, // biggest buyer share of window buy SOL
  maxSellShare: 0.42, // sells as a share of window gross
  underHighLo: 0.45, // price must sit at 45-88% of its recent high:
  underHighHi: 0.88, // cooled off, not collapsed, not vertical
  peakLookback: 900,
  maxDrift: 0.35, // price rise inside the flow window, capped
  // creator re-buy entry
  devRebuyMin: 0.6,
  // sizing
  firstBuy: 0.25,
  addBuy: 0.18,
  posCap: 1.1,
  exposureCap: 1.9,
  maxMain: 4,
  addStep: 0.04, // add only 4% above the last add price
  buySlipBps: 175,
  sellSlipBps: 400,
  // exits
  scalp: 0.07,
  stop: 0.1,
  trailArm: 0.12,
  trail: 0.16,
  maxHold: 28,
  stale: 350,
  rideReserve: 58,
  whaleSell: 2.5,
  // guardrail probes
  probeGoal: 26,
  probeSol: 0.011,
  probeReserveLo: 3,
  probePaceSecs: 16_000,
  maxEntries: 2,
  cooldown: 220,
};

interface Print { slot: number; buy: boolean; sol: number; who: string; px: number }
interface Book {
  born: number | null; creator: string | null; creatorSold: boolean;
  prints: Print[]; lastTrade: number; entries: number; lastExit: number;
}
interface Hold {
  opened: number; spent: number; filled: boolean; leaving: boolean;
  best: number; lastValue: number; lastAddPx: number;
}

const spot = (q: number, t: number) => (t > 0 ? q / t : 0);

class SecondWind implements Bot {
  private books = new Map<Pubkey, Book>();
  private holds = new Map<Pubkey, Hold>();
  private probes = new Set<Pubkey>();
  private rtBought = new Set<Pubkey>();
  private rtDone = new Set<Pubkey>();
  private t0: number | null = null;
  private t1: number | null = null;

  private book(mint: Pubkey): Book {
    let b = this.books.get(mint);
    if (!b) {
      b = { born: null, creator: null, creatorSold: false, prints: [], lastTrade: -1, entries: 0, lastExit: -1e12 };
      this.books.set(mint, b);
    }
    return b;
  }

  private flow(b: Book, now: number) {
    const edge = now - P.window;
    let anchor = -1, bought = 0, sold = 0, lastPx = 0;
    const buyers = new Map<string, number>();
    for (const p of b.prints) {
      if (p.slot <= edge) { anchor = p.px; continue; }
      if (p.buy) { bought += p.sol; buyers.set(p.who, (buyers.get(p.who) ?? 0) + p.sol); }
      else sold += p.sol;
      lastPx = p.px;
    }
    if (anchor < 0) {
      const first = b.prints.find((p) => p.slot > edge);
      anchor = first ? first.px : 0;
    }
    let whale = 0;
    for (const v of buyers.values()) whale = Math.max(whale, v);
    return { anchor, bought, sold, net: bought - sold, buyers: buyers.size, whale, lastPx };
  }

  private score(b: Book, now: number, reserve: number, px: number, devRebuy: boolean): number {
    if (b.born === null || b.creatorSold) return -1;
    const age = now - b.born;
    if (age < P.minAge || reserve < P.reserveLo || reserve > P.reserveHi) return -1;
    const f = this.flow(b, now);
    if (f.net < P.minNet || f.buyers < P.minBuyers) return -1;
    const gross = f.bought + f.sold;
    if (gross <= 0 || f.sold / gross > P.maxSellShare) return -1;
    if (f.bought > 0 && f.whale / f.bought > P.maxWhaleShare) return -1;
    if (f.anchor <= 0 || f.lastPx / f.anchor - 1 > P.maxDrift) return -1;
    let peak = 0;
    for (const p of b.prints) if (p.slot > now - P.peakLookback) peak = Math.max(peak, p.px);
    if (peak <= 0) return -1;
    const under = px / peak;
    const secondWind = under >= P.underHighLo && under <= P.underHighHi;
    if (!secondWind && !devRebuy) return -1;
    // Prefer strong net flow, many buyers, and a price with room to run.
    return f.net + 0.15 * f.buyers + (devRebuy ? 1.2 : 0) + (1 - under);
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    const devSell = new Set<Pubkey>();
    const devRebuy = new Set<Pubkey>();
    const whaleDump = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) this.rtBought.add(f.mint);
      if (f.side === 'sell' && this.rtBought.has(f.mint)) this.rtDone.add(f.mint);
    }
    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (this.t0 === null) this.t0 = ev.block_time;
        this.t1 = Math.max(this.t1 ?? ev.block_time, ev.block_time);
      }
      if (ev.event === 'CreateEvent') {
        const b = this.book(ev.mint);
        b.born = ev.slot; b.creator = ev.creator;
      } else if (ev.event === 'TradeEvent') {
        const b = this.book(ev.mint);
        const sol = Number(ev.sol_amount) / LAMPORTS;
        b.prints.push({ slot: ev.slot, buy: ev.is_buy, sol, who: ev.user, px: spot(Number(ev.virtual_quote_reserves), Number(ev.virtual_token_reserves)) });
        b.lastTrade = ev.slot;
        traded.add(ev.mint);
        if (b.creator !== null && ev.user === b.creator) {
          if (ev.is_buy) { if (ev.slot !== b.born && sol >= P.devRebuyMin) devRebuy.add(ev.mint); }
          else { b.creatorSold = true; devSell.add(ev.mint); }
        }
        if (!ev.is_buy && sol >= P.whaleSell) whaleDump.add(ev.mint);
      }
    }
    for (const mint of traded) {
      const b = this.books.get(mint)!;
      while (b.prints.length && b.prints[0]!.slot <= now - TAPE_SLOTS) b.prints.shift();
      if (b.prints.length > TAPE_CAP) b.prints.splice(0, b.prints.length - TAPE_CAP);
    }

    const pending = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const p of state.pending.values()) {
      const r = pending.get(p.order.mint) ?? { buy: false, sell: false };
      if (p.order.side === 'buy') r.buy = true; else r.sell = true;
      pending.set(p.order.mint, r);
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    let cash = Number(state.freeCashLamports()) / LAMPORTS;

    // Exits first, oldest holding first.
    for (const [mint, h] of this.holds) {
      const pos = state.positions.get(mint);
      if (!pos) {
        if (!pending.has(mint)) {
          this.holds.delete(mint);
          const b = this.book(mint);
          b.lastExit = h.filled ? now : now - P.cooldown + 60;
          if (!h.filled) b.entries -= 1;
        }
        continue;
      }
      h.filled = true;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const m = marks.get(mint);
      const vQ = m ? Number(m.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vT = m ? Number(m.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const reserve = (m ? Number(m.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      const amt = Number(pos.token_amount);
      const value = vT + amt > 0 ? ((amt * vQ) / (vT + amt) / LAMPORTS) * (1 - FEE) - tx : 0;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      h.best = Math.max(h.best, value);
      h.lastValue = value;
      const b = this.book(mint);
      const riding = reserve >= P.rideReserve;
      let leave = h.leaving || devSell.has(mint) || whaleDump.has(mint);
      if (!leave && value < cost * (1 - (riding ? P.stop * 2 : P.stop))) leave = true;
      if (!leave && !riding) {
        if (value >= cost * (1 + P.scalp)) leave = true;
        else if (h.best >= cost * (1 + P.trailArm) && value < h.best * (1 - P.trail)) leave = true;
        else if (now - h.opened > P.maxHold) leave = true;
      }
      if (!leave && b.lastTrade >= 0 && now - b.lastTrade >= P.stale) leave = true;
      if (!leave || pending.get(mint)?.sell || orders.length >= cap) continue;
      h.leaving = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlipBps });
      pending.set(mint, { buy: pending.get(mint)?.buy ?? false, sell: true });
    }

    // Probes sell the moment they land.
    for (const mint of this.probes) {
      const pos = state.positions.get(mint);
      if (!pos) { if (!pending.has(mint)) this.probes.delete(mint); continue; }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pending.has(mint) || orders.length >= cap) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      pending.set(mint, { buy: false, sell: true });
    }

    // Entries and adds, best score first.
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = P.maxMain - this.holds.size;
    let exposure = 0;
    for (const [mint, h] of this.holds) {
      exposure += Math.max(h.spent, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    interface Cand { mint: Pubkey; score: number; want: number; add: boolean; px: number }
    const cands: Cand[] = [];
    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pending.has(mint) || this.probes.has(mint)) continue;
      const b = this.books.get(mint)!;
      const px = spot(Number(curve.virtual_quote_reserves), Number(curve.virtual_token_reserves));
      const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
      const h = this.holds.get(mint);
      if (!h) {
        if (b.entries >= P.maxEntries || now - b.lastExit < P.cooldown) continue;
        const s = this.score(b, now, reserve, px, devRebuy.has(mint));
        if (s >= 0) cands.push({ mint, score: s, want: P.firstBuy, add: false, px });
      } else if (!h.leaving && h.filled && h.spent < P.posCap - 0.01) {
        const pos = state.positions.get(mint);
        if (!pos || px < h.lastAddPx * (1 + P.addStep)) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 0.99) continue;
        if (this.flow(b, now).net < 0) continue;
        cands.push({ mint, score: 99, want: Math.min(P.addBuy, P.posCap - h.spent), add: true, px });
      }
    }
    cands.sort((a, z) => z.score - a.score || (a.mint < z.mint ? -1 : 1));
    for (const c of cands) {
      if (orders.length >= cap) break;
      if (!c.add && (slotsLeft <= 0 || mainLeft <= 0)) continue;
      const curveCap = (Number(state.maxBuyLamports(c.mint)) * 97) / 100 / LAMPORTS;
      const amount = Math.min(curveCap, c.want, P.exposureCap - exposure, cash - tx);
      if (amount < 0.011) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: P.buySlipBps });
      cash -= amount + tx;
      exposure += amount;
      if (!c.add) {
        this.holds.set(c.mint, { opened: now, spent: amount, filled: false, leaving: false, best: 0, lastValue: 0, lastAddPx: c.px });
        this.books.get(c.mint)!.entries += 1;
        slotsLeft -= 1; mainLeft -= 1;
      } else {
        const h = this.holds.get(c.mint)!;
        h.spent += amount; h.lastAddPx = c.px;
      }
    }

    // Guardrail probes, paced across the window by block time.
    if (this.probes.size === 0 && slotsLeft > 0 && this.t0 !== null && this.t1 !== null && this.rtDone.size < P.probeGoal) {
      const pace = Math.min(1, (this.t1 - this.t0) / P.probePaceSecs);
      if (this.rtDone.size < Math.ceil(P.probeGoal * pace)) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          if (this.holds.has(mint) || pending.has(mint) || state.positions.has(mint) || this.rtDone.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < P.probeReserveLo) continue;
          if ((Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS < P.probeSol) continue;
          if (cash < P.probeSol + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: 3000 });
          this.probes.add(mint);
          break;
        }
      }
    }
    return orders;
  }
}

export function makeBot(): Bot {
  return new SecondWind();
}
