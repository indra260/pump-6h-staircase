// Offline replay of strategy.ts on the kit dev dataset.
//   node tools/sim.ts <kit dir> [params json] [--fee-mult 2] [--from 0.25] [--to 0.5]
// Approximation of the house harness: latency 2 slots, 1.25% curve fees,
// 0.000105 SOL tx fee per order, 2% seeded failed txs, 1%-of-real order cap,
// 5 open positions, constant-product fills against virtual reserves.
// grade-local on the kit remains the source of truth.

import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';

const SOL = 1_000_000_000;

export function loadEvents(kit: string): any[] {
  const dir = join(kit, 'dataset', 'events');
  const events: any[] = [];
  for (const f of readdirSync(dir).sort()) {
    const text = gunzipSync(readFileSync(join(dir, f))).toString('utf8');
    for (const line of text.split('\n')) if (line) events.push(JSON.parse(line));
  }
  events.sort((a, b) => a.slot - b.slot);
  return events;
}

interface Curve { vS: number; vT: number; rS: number; rT: number; complete: boolean }
interface Pos { tokens: number; cost: number }

export function simulate(events: any[], params: Params, feeMult = 1, from = 0, to = 1) {
  const s0 = events[0].slot;
  const s1 = events[events.length - 1].slot;
  const lo = s0 + (s1 - s0) * from;
  const hi = s0 + (s1 - s0) * to;
  const evs = events.filter((e) => e.slot >= lo && e.slot < hi);

  const strat = createStrategy(params);
  strat.onHello({
    capital: { lamports: String(10 * SOL) },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 },
  });

  const curves = new Map<string, Curve>();
  const positions = new Map<string, Pos>();
  const perMint = new Map<string, number>();
  const buyByMint = new Map<string, number>();
  let cash = 10;
  let fills = 0;
  let rejected = 0;
  let seq = 0;
  let orderSeq = 0;
  let peakEquity = 10;
  let maxDD = 0;
  const feeBps = 125 * feeMult;
  const txFee = 0.000105 * feeMult;
  const pending: { due: number; decided: number; o: any; id: string }[] = [];

  const curve = (mint: string): Curve => {
    let c = curves.get(mint);
    if (!c) { c = { vS: 0, vT: 0, rS: 0, rT: 0, complete: false }; curves.set(mint, c); }
    return c;
  };
  const priceOf = (mint: string) => {
    const c = curves.get(mint);
    return c && c.vT > 0 ? c.vS / c.vT : 0;
  };
  const equity = () => {
    let eq = cash;
    for (const [m, p] of positions) eq += p.tokens * priceOf(m) * (1 - feeBps / 10000);
    return eq;
  };

  let i = 0;
  while (i < evs.length) {
    const slot = evs[i].slot;
    const batchEvents: any[] = [];
    while (i < evs.length && evs[i].slot === slot) batchEvents.push(evs[i++]);

    // Execute due orders against reserves known before this slot's events.
    const fillList: any[] = [];
    for (let j = pending.length - 1; j >= 0; j--) {
      const q = pending[j];
      if (q.due > slot) continue;
      pending.splice(j, 1);
      const o = q.o;
      const c = curve(o.mint);
      orderSeq += 1;
      const failed = (orderSeq * 2654435761) % 100 < 2;
      cash -= txFee;
      if (failed || c.complete || c.vT <= 0) {
        fillList.push({ client_id: q.id, mint: o.mint, side: o.side, status: failed ? 'failed' : 'rejected', slot, decided_slot: q.decided, quote_lamports: '0', token_amount: '0' });
        if (!failed) rejected += 1;
        continue;
      }
      if (o.side === 'buy') {
        const quote = Number(o.quote_lamports) / SOL;
        const openMints = new Set([...positions.keys(), ...pending.filter((x) => x.o.side === 'buy').map((x) => x.o.mint)]);
        if ((!positions.has(o.mint) && openMints.size >= 5) || quote > cash || quote > c.rS * 0.01 + 1e-9) {
          fillList.push({ client_id: q.id, mint: o.mint, side: 'buy', status: 'rejected', slot, decided_slot: q.decided, quote_lamports: '0', token_amount: '0' });
          rejected += 1;
          continue;
        }
        const net = quote * (1 - feeBps / 10000);
        const tokens = (c.vT * net) / (c.vS + net);
        c.vS += net; c.rS += net; c.vT -= tokens; c.rT -= tokens;
        cash -= quote;
        const pos = positions.get(o.mint) ?? { tokens: 0, cost: 0 };
        pos.tokens += tokens; pos.cost += quote + txFee;
        positions.set(o.mint, pos);
        buyByMint.set(o.mint, (buyByMint.get(o.mint) ?? 0) + quote);
        perMint.set(o.mint, (perMint.get(o.mint) ?? 0) - quote - txFee);
        fills += 1;
        fillList.push({ client_id: q.id, mint: o.mint, side: 'buy', status: 'filled', slot, decided_slot: q.decided, quote_lamports: String(Math.floor(quote * SOL)), token_amount: String(Math.floor(tokens)) });
      } else {
        const pos = positions.get(o.mint);
        const tokens = Math.min(Number(o.token_amount), pos?.tokens ?? 0);
        if (!pos || tokens <= 0) {
          fillList.push({ client_id: q.id, mint: o.mint, side: 'sell', status: 'rejected', slot, decided_slot: q.decided, quote_lamports: '0', token_amount: '0' });
          rejected += 1;
          continue;
        }
        const gross = (c.vS * tokens) / (c.vT + tokens);
        const proceeds = gross * (1 - feeBps / 10000);
        c.vS -= gross; c.rS -= gross; c.vT += tokens; c.rT += tokens;
        cash += proceeds;
        perMint.set(o.mint, (perMint.get(o.mint) ?? 0) + proceeds - txFee);
        pos.tokens -= tokens;
        if (pos.tokens <= 1) positions.delete(o.mint);
        fills += 1;
        fillList.push({ client_id: q.id, mint: o.mint, side: 'sell', status: 'filled', slot, decided_slot: q.decided, quote_lamports: String(Math.floor(proceeds * SOL)), token_amount: String(Math.floor(tokens)) });
      }
    }

    // Chain events overwrite reserves with canonical state.
    for (const e of batchEvents) {
      const c = curve(e.mint);
      if (e.event === 'CreateEvent') {
        c.vS = Number(BigInt(e.virtual_quote_reserves)) / SOL;
        c.vT = Number(BigInt(e.virtual_token_reserves));
        c.rT = Number(BigInt(e.real_token_reserves));
        c.rS = 0;
      } else if (e.event === 'TradeEvent') {
        c.vS = Number(BigInt(e.virtual_quote_reserves)) / SOL;
        c.vT = Number(BigInt(e.virtual_token_reserves));
        c.rS = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.rT = Number(BigInt(e.real_token_reserves));
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
        const pos = positions.get(e.mint);
        if (pos && c.vT > 0) {
          const gross = (c.vS * pos.tokens) / (c.vT + pos.tokens);
          const proceeds = gross * (1 - feeBps / 10000);
          cash += proceeds;
          perMint.set(e.mint, (perMint.get(e.mint) ?? 0) + proceeds);
          positions.delete(e.mint);
        }
      }
    }

    const marks = [...positions.keys()].map((m) => {
      const c = curve(m);
      return {
        mint: m, slot,
        virtual_token_reserves: String(Math.floor(c.vT)),
        virtual_quote_reserves: String(Math.floor(c.vS * SOL)),
        real_token_reserves: String(Math.floor(Math.max(c.rT, 0))),
        real_quote_reserves: String(Math.floor(Math.max(c.rS, 0) * SOL)),
      };
    });
    const batch = {
      type: 'batch', seq: seq++, slot, events: batchEvents, marks, fills: fillList,
      account: {
        cash_lamports: String(Math.floor(cash * SOL)),
        positions: [...positions.entries()].map(([m, p]) => ({
          mint: m, token_amount: String(Math.floor(p.tokens)),
          cost_lamports: String(Math.floor(p.cost * SOL)),
        })),
      },
    };
    const orders = strat.onBatch(batch);
    for (const o of orders) {
      pending.push({ due: slot + 2, decided: slot, o, id: `s${seq}-${pending.length}` });
    }
    const eq = equity();
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? (peakEquity - eq) / peakEquity : 0;
    if (dd > maxDD) maxDD = dd;
  }

  // Flatten whatever is left at the last known price.
  for (const [m, p] of positions) {
    const c = curve(m);
    if (c.vT <= 0) continue;
    const gross = (c.vS * p.tokens) / (c.vT + p.tokens);
    const proceeds = gross * (1 - feeBps / 10000);
    cash += proceeds;
    perMint.set(m, (perMint.get(m) ?? 0) + proceeds);
  }
  const trips = [...buyByMint.entries()].filter(([, v]) => v >= 0.01).length;
  const mintPnls = [...perMint.values()].sort((a, b) => b - a);
  const wins = mintPnls.filter((v) => v > 0).length;
  return {
    net: cash - 10, fills, rejected, trips,
    mints: perMint.size, wins,
    winrate: perMint.size ? wins / perMint.size : 0,
    maxDD, top: mintPnls[0] ?? 0,
    exTop3: mintPnls.slice(3).reduce((a, b) => a + b, 0),
    perMint,
  };
}

if (process.argv[1]?.endsWith('sim.ts')) {
  const kit = process.argv[2];
  const params: Params = { ...DEFAULT_PARAMS, ...JSON.parse(process.argv[3] ?? '{}') };
  const arg = (k: string, d: number) => {
    const i = process.argv.indexOf(k);
    return i >= 0 ? Number(process.argv[i + 1]) : d;
  };
  const events = loadEvents(kit);
  const r = simulate(events, params, arg('--fee-mult', 1), arg('--from', 0), arg('--to', 1));
  const r2 = simulate(events, params, 2, arg('--from', 0), arg('--to', 1));
  console.log(
    `net ${r.net.toFixed(4)} SOL  net@2xfees ${r2.net.toFixed(4)}  fills ${r.fills}  ` +
    `trips ${r.trips}  mints ${r.mints}  winrate ${(r.winrate * 100).toFixed(1)}%  ` +
    `maxDD ${(r.maxDD * 100).toFixed(1)}%  top ${r.top.toFixed(4)}  exTop3 ${r.exTop3.toFixed(4)}  rejected ${r.rejected}`,
  );
}
