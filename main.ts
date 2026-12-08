// Staircase-6H entrypoint: speaks agent-fun/replay/v2 on stdin/stdout.
// One JSON line in per hello/batch/done; exactly one reply line out per
// batch, echoing its seq. Deterministic: no clock, no randomness, no I/O
// beyond the wire. Diagnostics, if any, belong on stderr only.
// The strategy lives in strategy.ts so tools/sim.ts can replay it offline
// against the kit dev dataset with the exact same decision code.

import { createInterface } from 'node:readline';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);
let nextId = 1;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    strategy.onHello(msg);
    return;
  }
  if (msg.type === 'done') {
    rl.close();
    return;
  }
  if (msg.type !== 'batch') return;
  const orders = strategy.onBatch(msg).map((o) =>
    o.side === 'buy'
      ? {
          side: 'buy',
          client_id: `o${nextId++}`,
          mint: o.mint,
          quote_lamports: (o.quote_lamports ?? 0n).toString(),
          max_slippage_bps: o.max_slippage_bps,
        }
      : {
          side: 'sell',
          client_id: `o${nextId++}`,
          mint: o.mint,
          token_amount: (o.token_amount ?? 0n).toString(),
          max_slippage_bps: o.max_slippage_bps,
        },
  );
  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
});
