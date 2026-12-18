// Builds collage layout jobs the way apt.js does, from saved station data.
// Fixtures are private station data and live outside the repo: point
// AVIAN_PERF_FIXTURES at a folder holding base.json and harper.json (the
// bundle-assets responses) and r12.json / r168.json (recent responses).
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
export const L = require('../../avian/frontend/collage-layout.js');
export const DIR = process.env.AVIAN_PERF_FIXTURES || '';
const read = n => JSON.parse(fs.readFileSync(DIR + '/' + n + '.json', 'utf8'));
const slugify = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function tuning(n) {
  return {
    packingBudgetFrac: n <= 4 ? 0.46 : n <= 12 ? 0.40 : n <= 24 ? 0.34 : 0.28,
    countExp: 0.65,
    minTileAreaFrac: n <= 8 ? 0.0100 : n <= 20 ? 0.0075 : 0.0055,
    ellipseAspectBias: 2.1,
  };
}
let ems = null;
try { ems = read('ems'); } catch (e) { }
// Caveat's advance is close to 0.40em a character; real widths come from
// ems.json when the browser harness has saved them.
L.setMeasure(s => (ems && ems[s] !== undefined) ? ems[s] : s.length * 0.40);
let nextId = 1; const ids = new Map();
export function tables(style) {
  const base = read('base'); const dims = { ...base.dims }, masks = { ...base.masks };
  if (style === 'harper') { const h = read('harper'); Object.assign(dims, h.dims); Object.assign(masks, h.masks); }
  return { dims, masks };
}
export function species(name, count) {
  const all = read(name).species;
  return count ? all.slice(0, count) : all;
}
// Same arithmetic as renderCollage's steps 1-3.
export function makeJob(items, tab, W, H, labels = true) {
  const T = tuning(items.length), vp = W * H, budget = vp * T.packingBudgetFrac, minArea = vp * T.minTileAreaFrac;
  let tiles = items.map(s => {
    const slug = slugify(s.sci), rec = tab.masks[slug];
    if (!rec) return null;
    if (!ids.has(rec)) ids.set(rec, nextId++);
    const id = ids.get(rec); L.putMask(id, rec);
    const d = tab.dims[slug];
    return { maskId: id, name: s.com || s.sci, ar: d ? d[0] / d[1] : 1.4, score: Math.pow(Math.max(1, +s.n || 1), T.countExp) };
  }).filter(Boolean);
  const sum = tiles.reduce((a, t) => a + t.score, 0) || 1;
  tiles.forEach(t => { t.area = Math.max(minArea, budget * t.score / sum); });
  const sumA = tiles.reduce((a, t) => a + t.area, 0);
  if (sumA > budget) {
    const fixed = tiles.filter(t => t.area <= minArea + 1e-9).reduce((a, t) => a + t.area, 0);
    const flex = sumA - fixed, shrink = flex > 0 ? Math.min(1, Math.max(0, budget - fixed) / flex) : 1;
    tiles.forEach(t => { if (t.area > minArea + 1e-9) t.area *= shrink; });
  }
  tiles.forEach(t => { t.fullW = Math.sqrt(t.area * t.ar); t.fullH = t.fullW / t.ar; });
  const narrow = W <= 700;
  return {
    W, H, xBias: narrow ? 1 : T.ellipseAspectBias, yBias: narrow ? 1.7 : 1, pad: narrow ? 2 : 3, labels,
    tiles: tiles.map(t => ({ maskId: t.maskId, name: t.name, fullW: t.fullW, fullH: t.fullH })),
  };
}
// Independent check of a finished layout, at pixel resolution and sharing no
// code with the packer: every tile placed and on screen, no silhouette or
// name on top of another bird's silhouette or name.
export function audit(job, out) {
  const W = job.W, H = job.H, own = new Int16Array(W * H).fill(-1);
  let missing = 0, off = 0, overlapPx = 0, area = 0, minLabel = 99, L0 = 1e9, R = -1e9, T0 = 1e9, B = -1e9;
  out.tiles.forEach((t, n) => {
    if (t.x < -1000) { missing++; return; }
    const m = L.getMask(job.tiles[t.i].maskId), sx = t.fullW / m.w, sy = t.fullH / m.h;
    area += t.fullW * t.fullH;
    const claim = (x0, y0, x1, y1) => {
      if (x0 < -0.5 || y0 < -0.5 || x1 > W + 0.5 || y1 > H + 0.5) off++;
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(H, Math.ceil(y1)); y++)
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(W, Math.ceil(x1)); x++) {
          const k = y * W + x;
          if (own[k] >= 0 && own[k] !== n) overlapPx++; else own[k] = n;
        }
    };
    for (const c of m.cells) claim(t.x + c[0] * sx, t.y + c[1] * sy, t.x + (c[0] + 1) * sx, t.y + (c[1] + 1) * sy);
    L0 = Math.min(L0, t.x); R = Math.max(R, t.x + t.fullW); T0 = Math.min(T0, t.y); B = Math.max(B, t.y + t.fullH);
    if (t.labelRows) {
      minLabel = Math.min(minLabel, t.labelPx);
      // The lettering itself, without the packer's reserve around it.
      for (const b of L.labelCells(t.labelRows, t.labelPx)) claim(t.x + b.dx0 + 3, t.y + b.dy0 + 3, t.x + b.dx1 - 3, t.y + b.dy1 - 3);
    } else if (job.labels) minLabel = 0;
  });
  return {
    tiles: out.tiles.length, missing, off, overlapPx,
    fill: +(area / (W * H)).toFixed(3),                       // bird area as a share of the screen
    spread: +(((R - L0) * (B - T0)) / (W * H)).toFixed(3),    // cluster box as a share of the screen
    minLabel,
  };
}
