// The collage layout on made-up silhouettes: every bird placed and on screen,
// nothing on top of anything else, names readable, as tight as the packer it
// replaced, and the same answer every time. Needs no station data.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { audit } from './perf/collage_fixture.mjs';
const L = createRequire(import.meta.url)('../avian/frontend/collage-layout.js');
L.setMeasure(s => s.length * 0.4);

let seed = 12345;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
// A blob with a concavity or two: a body, a head and a tail, so there is
// something to nest into and an outline worth writing along.
function blob(w, h) {
  const g = new Uint8Array(w * h);
  const parts = [[w * 0.5, h * 0.55, w * 0.3, h * 0.3], [w * (0.2 + rnd() * 0.15), h * 0.3, w * 0.14, h * 0.16],
    [w * (0.75 + rnd() * 0.1), h * (0.5 + rnd() * 0.3), w * 0.18, h * 0.08]];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    if (parts.some(([cx, cy, rx, ry]) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1)) g[y * w + x] = 1;
  const bytes = new Uint8Array(Math.ceil(w * h / 8));
  g.forEach((v, i) => { if (v) bytes[i >> 3] |= 1 << (7 - (i & 7)); });
  return { w, h, bits: Buffer.from(bytes).toString('base64') };
}
const NAMES = ['Wren', 'Tufted Titmouse', 'Red-bellied Woodpecker', 'Crow', 'Northern Cardinal', 'Black-capped Chickadee', 'Owl'];
let nextId = 1;
function job(n, W, H, labels = true, spread = 0.6) {
  const budget = W * H * (n <= 4 ? 0.60 : n <= 12 ? 0.52 : n <= 24 ? 0.44 : 0.36);
  const scores = Array.from({ length: n }, (_, i) => Math.pow(spread, i) * 100 + 1);
  const sum = scores.reduce((a, b) => a + b, 0);
  const tiles = scores.map((s, i) => {
    const w = 60 + Math.floor(rnd() * 40), h = 50 + Math.floor(rnd() * 45), id = nextId++;
    L.putMask(id, blob(w, h));
    const area = Math.max(W * H * 0.0055, budget * s / sum), ar = w / h, fullW = Math.sqrt(area * ar);
    return { maskId: id, name: NAMES[i % NAMES.length], fullW, fullH: fullW / ar };
  });
  const narrow = W <= 700;
  return { W, H, xBias: narrow ? 1 : 2.1, yBias: narrow ? 1.7 : 1, pad: narrow ? 2 : 3, labels, tiles };
}

let checked = 0;
for (const [W, H] of [[1400, 860], [390, 700], [699, 900], [700, 900], [701, 900], [820, 1100], [1920, 1000]]) {
  for (const n of [1, 2, 12, 24, 38, 60]) {
    for (const labels of [true, false]) {
      const j = job(n, W, H, labels), out = L.layout(j), a = audit(j, out);
      const where = `${n} birds at ${W}x${H}${labels ? '' : ', names off'}`;
      assert.equal(a.tiles, n, where);
      assert.equal(a.missing, 0, where + ': every bird is placed');
      assert.equal(a.off, 0, where + ': nothing leaves the screen');
      assert.equal(a.overlapPx, 0, where + ': nothing overlaps');
      if (labels) assert.ok(a.minLabel >= 9, where + ': every bird is named, legibly');
      // The same job again is the same layout, to the pixel.
      assert.deepEqual(L.layout(j).tiles, out.tiles, where + ': repeatable');
      // As tight as the packer it replaced: same birds, same sizes, and the
      // cluster no more than a fifth more spread out.
      const old = L.layout(j, L.maskPackRef), b = audit(j, old);
      assert.ok(a.fill >= b.fill - 0.005, where + `: bird sizes kept (${a.fill} vs ${b.fill})`);
      assert.ok(a.spread <= b.spread * 1.2 + 0.02, where + `: as compact (${a.spread} vs ${b.spread})`);
      checked++;
    }
  }
}
// Nothing drawable is an empty layout, not an error.
assert.deepEqual(L.layout({ W: 800, H: 600, xBias: 2.1, yBias: 1, pad: 3, labels: true, tiles: [] }).tiles, []);
// A screen far too small for its birds: the layout shrinks as far as it is
// allowed to, reports what it could not place, and overlaps nothing.
{
  const j = job(30, 120, 90, false, 1);
  j.tiles.forEach(t => { t.fullW *= 6; t.fullH *= 6; });
  const out = L.layout(j), a = audit(j, out);
  assert.equal(out.tiles.length, 30);
  assert.ok(a.missing > 0, 'the impossible case reports missing birds');
  assert.equal(a.overlapPx, 0, 'and still overlaps nothing');
  assert.ok(out.stats.aborted > 0, 'retryable passes stop at the first bird that does not fit');
}
// A phone held sideways: names give way before any bird does.
{
  const tight = job(50, 740, 150), out = L.layout(tight);
  assert.equal(audit(tight, out).missing, 0, 'every bird is shown sideways');
  assert.ok(out.tiles.every(t => !t.labelRows), 'without names, which would have cost some of them');
  const roomy = job(8, 740, 190);
  assert.ok(L.layout(roomy).tiles.every(t => t.labelRows), 'a few birds keep their names');
}
// A new width epoch throws away plans made from the old widths.
{
  const j = job(6, 900, 700); j.emEpoch = 1; j.em = {};
  j.tiles.forEach(t => L.emFor(t.name, j.em));
  const a = L.layout(j);
  const wide = { ...j, emEpoch: 2, em: Object.fromEntries(Object.entries(j.em).map(([k, v]) => [k, v * 1.6])) };
  L.setMeasure(null);
  const b = L.layout(wide);
  L.setMeasure(s => s.length * 0.4);
  assert.notDeepEqual(b.tiles.map(t => t.labelBox), a.tiles.map(t => t.labelBox), 'wider lettering is planned afresh');
  assert.equal(audit(wide, b).overlapPx, 0);
}
console.log(`collage layout: ${checked} layouts audited, all placed, on screen and clear of each other`);
