// Staircase-6H: a funnel-and-pyramid pump.fun paper bot.
//
// Thesis: in a six-hour replay the only coins that can pay for the funnel are
// the few that keep climbing toward curve completion, so probe many young
// coins cheaply while their early flow is broad and one-sided, cut every
// probe that stalls, and pyramid only into positions the market has already
// confirmed. Bleed per loser is capped by the tiny probe; the right tail is
// kept open with a wide trailing stop and no fixed take-profit.
//
// Pure function of the batches fed in: no clock, no randomness, no I/O.
// Amounts are lamports (bigint on the wire, plain numbers inside where the
// magnitudes are far below 2^53).

export interface Params {
  // entry funnel
  minAge: number; // slots since create before a first buy
  maxAge: number; // oldest age for a first buy
  minRealSol: number; // real SOL reserve window at entry
  maxRealSol: number;
  minTrades: number;
  minBuyers: number; // distinct non-creator buyers seen
  minBuySol: number; // cumulative buy SOL seen
  maxSellRatio: number; // sell SOL / buy SOL ceiling
  minRunup: number; // price / first price floor
  maxRunup: number; // price / first price ceiling (do not chase late)
  flowWindow: number; // slots for the recent-flow check
  minFlowSol: number; // recent net flow floor (SOL)
  maxDevBuySol: number; // creator buy in the create slot ceiling
  probeSol: number; // first-buy size target
  maxNewPerBatch: number;
  // pyramid
  maxStakeSol: number; // total committed per coin ceiling
  addStep: number; // price multiple over last buy price that arms an add
  addCooldown: number; // slots between adds
  addFrac: number; // add size as a fraction of committed so far
  minAddSol: number;
  maxAdds: number;
  // exits
  stopLoss: number; // sell when price <= entry * (1 - stopLoss)
  trailArm: number; // peak multiple that arms the trailing stop
  trailDrop: number; // sell when price <= peak * (1 - trailDrop)
  maxHold: number; // slots; time-stop unless well in profit
  holdKeepMult: number; // profit multiple that exempts the time stop
  fadeFlowSol: number; // recent net flow at/below this forces an exit
  addMinFlowSol: number; // recent net flow floor for a pyramid add
  takeMult: number; // average-cost multiple that triggers a partial sale
  takeFrac: number; // fraction sold at takeMult (0 disables)
  // guardrail pacing: distinct round trips the pace keeper aims for
  targetMints: number;
  paceSlots: number; // slots over which targetMints should be reached
  relaxProbeSol: number;
}

// Tuned on the kit dev window (24 h, 1-in-16 sample) with tools/sweep.ts;
// chosen for quarter-slice robustness, not the single best full-window row:
// broad-buyer funnel, tiny probes, fast time stop, pyramid into strength,
// half off at 3x the probe price, wide trail for the remainder.
export const DEFAULT_PARAMS: Params = {
  minAge: 4,
  maxAge: 900,
  minRealSol: 1.2,
  maxRealSol: 30,
  minTrades: 6,
  minBuyers: 12,
  minBuySol: 6.0,
  maxSellRatio: 0.35,
  minRunup: 1.12,
  maxRunup: 4.5,
  flowWindow: 70,
  minFlowSol: 0.4,
  maxDevBuySol: 4,
  probeSol: 0.015,
  maxNewPerBatch: 2,
  maxStakeSol: 1.6,
  addStep: 1.08,
  addCooldown: 10,
  addFrac: 0.9,
  minAddSol: 0.05,
  maxAdds: 14,
  stopLoss: 0.3,
  trailArm: 1.4,
  trailDrop: 0.42,
  maxHold: 450,
  holdKeepMult: 1.6,
  fadeFlowSol: -1.2,
  addMinFlowSol: 0.3,
  takeMult: 3,
  takeFrac: 0.5,
  targetMints: 36,
  paceSlots: 80000,
  relaxProbeSol: 0.012,
};

export interface OrderOut {
  side: 'buy' | 'sell';
  mint: string;
  quote_lamports?: bigint;
  token_amount?: bigint;
  max_slippage_bps: number;
}

interface Tick {
  slot: number;
  sol: number;
  isBuy: boolean;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  complete: boolean;
  price: number; // virtual SOL per virtual token, scaled by 1e9 for readability
  firstPrice: number;
  realSol: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  devBuySol: number;
  ticks: Tick[];
  creatorSold: boolean;
}

interface Held {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  lastBuyPrice: number;
  lastBuySlot: number;
  peakPrice: number;
  committedSol: number; // filled + pending buy SOL
  adds: number;
  exiting: boolean;
  relaxed: boolean;
  tookPartial: boolean;
}

const SOL = 1_000_000_000;

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const tradedMints = new Set<string>();
  let startSlot = -1;
  let cashSol = 10;
  let maxPositions = 5;
  let capBps = 100;

  function coin(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        mint, createdSlot: slot, creator: '', complete: false, price: 0,
        firstPrice: 0, realSol: 0, trades: 0, buyers: new Set(),
        buySol: 0, sellSol: 0, devBuySol: 0, ticks: [], creatorSold: false,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function recentFlow(c: Coin, slot: number): number {
    let net = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i];
      if (slot - t.slot > p.flowWindow) break;
      net += t.isBuy ? t.sol : -t.sol;
    }
    return net;
  }

  function onHello(hello: any): void {
    cashSol = Number(BigInt(hello.capital.lamports)) / SOL;
    maxPositions = hello.caps.max_open_positions;
    capBps = hello.caps.max_order_bps_of_real_reserve;
  }

  function ingest(batch: any): void {
    if (startSlot < 0) startSlot = batch.slot;
    cashSol = Number(BigInt(batch.account.cash_lamports)) / SOL;
    for (const m of batch.marks ?? []) {
      const c = coin(m.mint, batch.slot);
      const vt = Number(BigInt(m.virtual_token_reserves));
      if (vt > 0) c.price = (Number(BigInt(m.virtual_quote_reserves)) / vt) * SOL;
      c.realSol = Number(BigInt(m.real_quote_reserves)) / SOL;
    }
    for (const e of batch.events ?? []) {
      if (e.event === 'CreateEvent') {
        const c = coin(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.creator = e.creator;
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) {
          c.price = (Number(BigInt(e.virtual_quote_reserves)) / vt) * SOL;
          if (c.firstPrice === 0) c.firstPrice = c.price;
        }
      } else if (e.event === 'TradeEvent') {
        const c = coin(e.mint, e.slot);
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) {
          c.price = (Number(BigInt(e.virtual_quote_reserves)) / vt) * SOL;
          if (c.firstPrice === 0) c.firstPrice = c.price;
        }
        c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.trades += 1;
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        c.ticks.push({ slot: e.slot, sol, isBuy: e.is_buy });
        if (c.ticks.length > 400) c.ticks.splice(0, c.ticks.length - 400);
        if (e.is_buy) {
          c.buySol += sol;
          if (e.user !== c.creator) c.buyers.add(e.user);
          if (e.user === c.creator && e.slot === c.createdSlot) c.devBuySol += sol;
        } else {
          c.sellSol += sol;
          if (e.user === c.creator) c.creatorSold = true;
        }
      } else if (e.event === 'CompleteEvent') {
        coin(e.mint, e.slot).complete = true;
      }
    }
    // Positions the account no longer reports are gone (sold, completed,
    // written off); drop our bookkeeping for them unless a buy is pending.
    const live = new Set<string>((batch.account.positions ?? []).map((x: any) => x.mint));
    for (const f of batch.fills ?? []) {
      if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
    }
    for (const [mint, h] of held) {
      if (!live.has(mint) && batch.slot - h.entrySlot > 30 && h.exiting) held.delete(mint);
      else if (!live.has(mint) && batch.slot - h.entrySlot > 400) held.delete(mint);
    }
  }

  function qualifies(c: Coin, slot: number, relaxed: boolean): number {
    // Returns a score > 0 when the coin may be probed, else -1.
    const age = slot - c.createdSlot;
    if (c.complete || c.price <= 0 || c.firstPrice <= 0) return -1;
    if (held.has(c.mint)) return -1;
    const runup = c.price / c.firstPrice;
    const sellRatio = c.buySol > 0 ? c.sellSol / c.buySol : 1;
    const flow = recentFlow(c, slot);
    if (relaxed) {
      if (age < 2 || age > 6000) return -1;
      if (c.realSol < 2.5 || c.realSol > 70) return -1;
      if (c.buyers.size < 8 || sellRatio > 0.6) return -1;
      return flow + c.buyers.size / 100;
    }
    if (age < p.minAge || age > p.maxAge) return -1;
    if (c.realSol < p.minRealSol || c.realSol > p.maxRealSol) return -1;
    if (c.trades < p.minTrades || c.buyers.size < p.minBuyers) return -1;
    if (c.buySol < p.minBuySol || sellRatio > p.maxSellRatio) return -1;
    if (runup < p.minRunup || runup > p.maxRunup) return -1;
    if (flow < p.minFlowSol) return -1;
    if (c.devBuySol > p.maxDevBuySol) return -1;
    if (c.creatorSold) return -1;
    // Score: broad, one-sided, still-early flow wins the scarce slots.
    return flow * 2 + c.buyers.size * 0.05 + Math.min(runup, 3) - sellRatio * 2;
  }

  function onBatch(batch: any): OrderOut[] {
    ingest(batch);
    const slot: number = batch.slot;
    const orders: OrderOut[] = [];
    const positions = new Map<string, bigint>(
      (batch.account.positions ?? []).map((x: any) => [x.mint, BigInt(x.token_amount)]),
    );
    const costs = new Map<string, bigint>(
      (batch.account.positions ?? []).map((x: any) => [x.mint, BigInt(x.cost_lamports ?? '0')]),
    );
    let committedSol = 0;
    for (const h of held.values()) if (!h.exiting) committedSol += h.committedSol;

    // ---- exits first: free the scarce position slots -------------------
    for (const h of held.values()) {
      const c = coins.get(h.mint);
      const tokens = positions.get(h.mint);
      if (!c || tokens === undefined || tokens === 0n || h.exiting) continue;
      if (c.price > h.peakPrice) h.peakPrice = c.price;
      // Multiple over the probe price. (An average-cost stop was tested and
      // rejected: pyramid adds lift average cost near the market price, so
      // ordinary dips stopped out future climbers.)
      void costs;
      const mult = h.entryPrice > 0 ? c.price / h.entryPrice : 1;
      const peakMult = h.entryPrice > 0 ? h.peakPrice / h.entryPrice : 1;
      if (!h.tookPartial && p.takeFrac > 0 && mult >= p.takeMult && !c.complete) {
        const part = (tokens * BigInt(Math.round(p.takeFrac * 1000))) / 1000n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint: h.mint, token_amount: part, max_slippage_bps: 6000 });
          h.tookPartial = true;
          continue;
        }
      }
      const flow = recentFlow(c, slot);
      const stop = mult <= 1 - p.stopLoss;
      const trail = peakMult >= p.trailArm && c.price <= h.peakPrice * (1 - p.trailDrop);
      const timed = slot - h.entrySlot > p.maxHold && mult < p.holdKeepMult;
      const faded = flow <= p.fadeFlowSol && mult < 1.25;
      const creatorDump = c.creatorSold && mult < 1.1 && slot - h.entrySlot > 40;
      if (stop || trail || timed || faded || creatorDump || c.complete) {
        if (!c.complete) {
          orders.push({ side: 'sell', mint: h.mint, token_amount: tokens, max_slippage_bps: 9000 });
        }
        h.exiting = true;
      }
    }

    // ---- pyramid adds into confirmed climbers --------------------------
    for (const h of held.values()) {
      if (orders.length >= 14) break;
      const c = coins.get(h.mint);
      if (!c || h.exiting || c.complete || h.relaxed) continue;
      if (h.adds >= p.maxAdds || h.committedSol >= p.maxStakeSol) continue;
      if (slot - h.lastBuySlot < p.addCooldown) continue;
      if (c.price < h.lastBuyPrice * p.addStep) continue;
      if (recentFlow(c, slot) < p.addMinFlowSol) continue;
      const capSol = (c.realSol * capBps) / 10000;
      const want = Math.max(p.minAddSol, h.committedSol * p.addFrac);
      const size = Math.min(capSol, want, p.maxStakeSol - h.committedSol, cashSol * 0.5);
      if (size < 0.011) continue;
      orders.push({
        side: 'buy', mint: h.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: 4000,
      });
      h.committedSol += size;
      h.lastBuyPrice = c.price;
      h.lastBuySlot = slot;
      h.adds += 1;
      committedSol += size;
    }

    // ---- new probes ------------------------------------------------------
    const openCount = [...held.values()].filter((h) => !h.exiting).length;
    let slotsFree = maxPositions - openCount;
    if (slotsFree > 0 && committedSol < 7) {
      const elapsed = slot - startSlot;
      const paceTarget = Math.min(p.targetMints, (p.targetMints * elapsed) / p.paceSlots);
      const behindPace = tradedMints.size + openCount < paceTarget;
      const scored: { c: Coin; score: number; relaxed: boolean }[] = [];
      for (const c of coins.values()) {
        if (slot - c.createdSlot > 6500) continue;
        const s = qualifies(c, slot, false);
        if (s > 0) scored.push({ c, score: s, relaxed: false });
        else if (behindPace) {
          const r = qualifies(c, slot, true);
          if (r > 0) scored.push({ c, score: r - 100, relaxed: true });
        }
      }
      scored.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      let added = 0;
      for (const { c, relaxed } of scored) {
        if (slotsFree <= 0 || added >= p.maxNewPerBatch || orders.length >= 14) break;
        const capSol = (c.realSol * capBps) / 10000;
        const size = Math.min(capSol, relaxed ? p.relaxProbeSol : p.probeSol);
        if (size < 0.0105) continue; // guardrail round trip needs >= 0.01 SOL
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: 4000,
        });
        held.set(c.mint, {
          mint: c.mint, entrySlot: slot, entryPrice: c.price,
          lastBuyPrice: c.price, lastBuySlot: slot, peakPrice: c.price,
          committedSol: size, adds: 0, exiting: false, relaxed, tookPartial: false,
        });
        slotsFree -= 1;
        added += 1;
      }
    }
    return orders.slice(0, 16);
  }

  return { onHello, onBatch };
}
