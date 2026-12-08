// Grid sweep over tools/sim.ts. Usage:
//   node tools/sweep.ts <kit dir> '{"probeSol":[0.02,0.04]}' [--base '{}'] [--top 15]
// Ranks by full-window net and shows each quarter so a setting that wins in
// only one slice is visible as a fluke.

import { loadEvents, simulate } from './sim.ts';
import { DEFAULT_PARAMS, type Params } from '../strategy.ts';

const kit = process.argv[2];
const grid: Record<string, unknown[]> = JSON.parse(process.argv[3] ?? '{}');
const bi = process.argv.indexOf('--base');
const base: Params = { ...DEFAULT_PARAMS, ...(bi >= 0 ? JSON.parse(process.argv[bi + 1]) : {}) };
const ti = process.argv.indexOf('--top');
const top = ti >= 0 ? Number(process.argv[ti + 1]) : 15;

let combos: Record<string, unknown>[] = [{}];
for (const [k, vs] of Object.entries(grid)) {
  combos = combos.flatMap((c) => vs.map((v) => ({ ...c, [k]: v })));
}
const events = loadEvents(kit);
const rows = combos.map((c) => {
  const params = { ...base, ...c } as Params;
  const full = simulate(events, params);
  const fee2 = simulate(events, params, 2);
  const quarters = [0, 1, 2, 3].map((q) => simulate(events, params, 1, q / 4, (q + 1) / 4).net);
  return { c, full, fee2: fee2.net, quarters };
});
rows.sort((a, b) => b.full.net - a.full.net);
for (const r of rows.slice(0, top)) {
  console.log(
    `${JSON.stringify(r.c)} net ${r.full.net.toFixed(3)} fee2 ${r.fee2.toFixed(3)} ` +
    `q [${r.quarters.map((x) => x.toFixed(2)).join(' ')}] trips ${r.full.trips} ` +
    `win ${(r.full.winrate * 100).toFixed(0)}% dd ${(r.full.maxDD * 100).toFixed(0)}% top ${r.full.top.toFixed(2)}`,
  );
}
