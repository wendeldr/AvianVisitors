// Old packer against new, same inputs: time, collision tests, and the audit.
//   AVIAN_PERF_FIXTURES=/path/to/fixtures node tests/perf/collage_bench.mjs [runs]
import { L, tables, species, makeJob, audit } from './collage_fixture.mjs';
const runs = +process.argv[2] || 15;
const cases = [];
for (const style of ['woodblock', 'harper']) {
  const tab = tables(style);
  for (const [name, W, H] of [['desktop', 1400, 860], ['phone', 390, 700], ['tablet', 820, 1000]]) {
    cases.push([`${style} 7D 38 ${name}`, species('r168'), tab, W, H]);
    cases.push([`${style} 12H 18 ${name}`, species('r12'), tab, W, H]);
  }
}
const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
const p95 = a => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * 0.95))];
function time(job, pack) {
  const t = []; let out;
  for (let i = 0; i < runs; i++) { L.clearPlans(); const t0 = performance.now(); out = L.layout(job, pack); t.push(performance.now() - t0); }
  return { med: med(t), p95: p95(t), out };
}
console.log('case | old ms med/p95 | new ms med/p95 | old tests,passes | new tests,passes | old audit | new audit');
let bad = 0;
for (const [label, items, tab, W, H] of cases) {
  const job = makeJob(items, tab, W, H);
  const a = time(job, L.maskPackRef), b = time(job);
  const aa = audit(job, a.out), ab = audit(job, b.out);
  if (ab.missing || ab.off || ab.overlapPx || ab.minLabel < 9) bad++;
  console.log([label, a.med.toFixed(0) + '/' + a.p95.toFixed(0), b.med.toFixed(1) + '/' + b.p95.toFixed(1),
    a.out.stats.tests + ',' + a.out.stats.passes, b.out.stats.tests + ',' + b.out.stats.passes,
    JSON.stringify(aa), JSON.stringify(ab)].join(' | '));
}
if (bad) { console.error(bad + ' new layouts failed the audit'); process.exit(1); }
