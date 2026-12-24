// The stats page: figures per station, the smooth rhythm curve, and sorting.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const apt = readFileSync(new URL('../avian/frontend/apt.js', import.meta.url), 'utf8');
const cut = (from, to) => {
  const start = apt.indexOf(from), end = apt.indexOf(to, start);
  assert.ok(start > 0 && end > start, from);
  return apt.slice(start, end);
};
const saved = {};
const page = vm.createContext({
  readLS: (key, fallback) => saved[key] || fallback, escHtml: String, fmtN: String,
  tablesReady: false, DIMS: {}, SKETCH_VERSION: 'r', defaultCutoutSrc: (sci) => `art/${sci}`,
  USUAL_BAR_KEY: 'bar', USUAL_BAR_DEFAULT: '0.333',
});
vm.runInContext(cut('  function usualBarSlots(', '  // Lined up with the daily rows'), page);
vm.runInContext(cut('  function whenShade(', '  function renderWhenHeard('), page);
vm.runInContext(cut('  function statsSort(', '  // Two stations on one line'), page);
const plain = (value) => JSON.parse(JSON.stringify(value));

// One detection is one detection wherever it falls, midnight included.
for (const minute of [0, 433, 720, 1439]) {
  const curve = page.rhythmCurve([[minute, 1]], 1, 20);
  assert.equal(curve.length, 289);
  const heard = curve.slice(0, 288).reduce((a, b) => a + b, 0) * 5 / 60;
  assert.ok(Math.abs(heard - 1) < 0.001, `minute ${minute} adds up to ${heard}`);
  assert.equal(curve[0], curve[288], 'midnight joins up');
}
const peak = page.rhythmCurve([[430, 5]], 1, 20);
assert.equal(peak.indexOf(Math.max(...peak)), 86);
assert.ok(Math.abs(page.rhythmCurve([[430, 5]], 5, 20)[86] - peak[86] / 5) < 1e-9, 'several days are averaged');

const at = (hours) => Array.from({ length: 24 }, (_, h) => hours[h] || 0);
const data = {
  stations: ['milford', 'vevay'], hours: 24, date: null, until: null, window_start: '2026-12-18 12:00:00',
  days: { milford: 1, vevay: 1 }, minutes: { milford: [[480, 4]], vevay: [[420, 9]] }, sun: [440, 470, 1030, 1060],
  species: [
    { sci: 'R', com: 'Robin', hours: { milford: at({ 8: 4 }), vevay: at({ 7: 9 }) }, first: { milford: '2026-12-11 08:00:00', vevay: '2026-12-18 13:00:00' } },
    { sci: 'J', com: 'Junco', hours: { vevay: at({ 8: 6 }) }, first: { vevay: '2026-12-19 08:00:00' } },
  ],
};
const birds = page.overviewBirds(data);
assert.deepEqual(plain(page.sortBirds(birds, 'count').map((b) => b.com)), ['Robin', 'Junco']);
assert.deepEqual(plain(page.sortBirds(birds, 'alpha').map((b) => b.com)), ['Junco', 'Robin']);
assert.deepEqual(plain(page.sortBirds(birds, 'life').map((b) => b.com)), ['Junco', 'Robin']);

// The comparison chart can follow one station; birds it has not heard go last.
const order = (sort, side) => plain(page.sortBirds(birds, sort, side).map((b) => b.com));
assert.deepEqual(order('count', 'milford'), ['Robin', 'Junco']);
assert.deepEqual(order('life', 'milford'), ['Robin', 'Junco']);
assert.deepEqual(order('life', 'vevay'), ['Junco', 'Robin']);
const pressed = () => [...page.overviewVersus(data, birds).matchAll(/data-stats-side="(\w*)"[^>]*aria-pressed="true"/g)].map((m) => m[1]);
assert.deepEqual(pressed(), ['']);
saved['bird:statsSide'] = 'milford';
assert.deepEqual(pressed(), ['milford']);
assert.equal(page.versusSide(['vevay']), '', 'one station has no side to pick');
saved['bird:statsSort:versus'] = 'alpha';
assert.deepEqual(pressed(), []);
delete saved['bird:statsSide']; delete saved['bird:statsSort:versus'];

const boxes = page.overviewBoxes(data, birds);
assert.deepEqual([...boxes.matchAll(/<b>(.*?)<\/b>/g)].map((m) => m[1]), ['19', '2', '1', '8 AM'],
  'a bird Milford already knew is not new overall');
assert.match(boxes, /Vevay 15<\/span><i>&middot;<\/i><span data-station="milford">Milford 4/);
assert.match(boxes, /Vevay 2<\/span>[\s\S]*Vevay 2<\/span>[\s\S]*Vevay 7 AM/);
assert.doesNotMatch(page.overviewBoxes({ ...data, stations: ['vevay'] }, birds), /<small>/, 'one station has nothing to split');

const when = page.overviewWhen(data, birds);
assert.equal(when.match(/class="ov-lane"/g).length, 3, 'a station that never heard the bird has no row');
assert.match(when, /--size:1\.000[\s\S]*--size:0\.667/, 'both stations share the bird\'s scale');
assert.match(when, /linear-gradient/);
assert.match(page.overviewVersus(data, birds), /data-station="milford"><small>&ndash;/);
const solo = page.overviewVersus({ ...data, stations: ['vevay'] }, birds);
assert.equal(solo.match(/class="ov-bar"/g).length, 2, 'one station still gets its bars');
assert.doesNotMatch(solo, /NaN|undefined|milford/);

const points = (markup) => [...markup.matchAll(/<path data-station="\w+" d="(.*?)"/g)].map((m) => m[1].split('L').length);
assert.deepEqual(points(page.overviewRhythm(data)), [289, 289]);
assert.deepEqual(points(page.overviewRhythm({ ...data, until: 600 })), [121, 121], 'a running day stops at now');
