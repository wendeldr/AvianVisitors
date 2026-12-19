// "Usually heard": the shortest run of hours holding most of a bird's activity.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const apt = readFileSync(new URL('../avian/frontend/apt.js', import.meta.url), 'utf8');
const start = apt.indexOf('  function usualHeard(usual) {');
const end = apt.indexOf('  function whenToday()', start);
assert.ok(start > 0 && end > start);
const page = {};
vm.runInNewContext(apt.slice(start, end), page);
const slots = (byHour) => Array.from({ length: 288 }, (_, i) => (i % 12 ? 0 : byHour[i / 12] || 0));
const usual = (byHour, days = 10) => page.usualHeard({
  days, slots: slots(byHour),
});
const span = (from, to, n = 5) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [from + i, n]));

assert.equal(usual({ 7: 9, 8: 10, 9: 8, 15: 2 }), 'Usually heard 7–10 AM');
assert.equal(usual({ 11: 10, 12: 10, 13: 10 }), 'Usually heard 11 AM–2 PM');
assert.equal(usual({ 23: 10, 0: 10, 1: 10 }), 'Usually heard 11 PM–2 AM', 'runs across midnight');
assert.equal(usual(span(6, 18)), 'Usually heard throughout the day');
assert.equal(usual({ ...span(18, 24), ...span(0, 6) }), 'Usually heard throughout the night');
assert.equal(usual(span(0, 24)), 'Usually heard day and night');
assert.equal(usual({ 7: 50 }, 2), '', 'two days is not a habit');
assert.equal(usual({ 7: 7 }), '', 'nor is a handful of detections');
assert.equal(page.usualHeard(undefined), '', 'an older station sends nothing');

const heights = (markup) => [...markup.matchAll(/height:([\d.]+)%/g)].map((m) => +m[1]);
const graph = (size) => heights(page.usualBars({ days: 9, slots: slots({ 7: 5, 8: 10 }) }, size));
assert.equal(graph(12).length, 24);
assert.deepEqual(graph(12).slice(6, 9), [0, 50, 100], 'the busiest bar fills the graph');
assert.equal(graph(6).length, 48, 'half-hour bars');
assert.equal(graph(60).length, 5, 'a size that does not divide the day keeps its last bar');
assert.equal(page.usualBars({ days: 1, slots: Array(288).fill(1) }, 12), '', 'no graph without the line above it');

for (const [typed, size] of [['1', 12], ['.5', 6], ['0.25', 3], ['2', 24], ['.01', 1], ['99', 288], ['0', 0], ['-1', 0], ['abc', 0], ['', 0]]) {
  assert.equal(page.usualBarSlots(typed), size, `"${typed}" hours`);
}
assert.equal(page.usualBarSlots(page.USUAL_BAR_DEFAULT), 4, 'bars start at 20 minutes');
