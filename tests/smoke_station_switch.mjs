// The station switch opens on All, then on whichever station was last picked.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const apt = readFileSync(new URL('../avian/frontend/apt.js', import.meta.url), 'utf8');
const start = apt.indexOf("  var PLACES_KEY = 'bird:places:v1';");
const end = apt.indexOf('  // Remember the last confirmed illustration pose', start);
assert.ok(start > 0 && end > start);
const MILFORD = { home: 'milford', available: ['milford', 'vevay'] };

function visit(storage) {
  const timers = [];
  const page = {
    currentPlace: '', loads: [], activePostcardSci: null, statsContextSeq: 0, hourlyDate: null, DATA: {},
    readLS: (key, fallback) => storage[key] || fallback,
    writeLS: (key, value) => { storage[key] = value; },
    document: { getElementById: () => null },
    stopAtlasCardAudio() {}, stopModalAudio() {},
    setTimeout: (run) => timers.push(run),
    refreshAll() { page.loads.push(page.currentPlace); },
    settle() { timers.splice(0).forEach((run) => run()); },
  };
  vm.runInNewContext(apt.slice(start, end), page);
  return page;
}

const storage = {};
let page = visit(storage);
assert.deepEqual([page.placeShown, page.currentPlace], ['all', 'all'], 'a first visit opens on All');
page.applyPlaces(MILFORD);
page.settle();
assert.deepEqual(page.loads, [], 'learning the stations does not load All twice');
page.setPlace('milford');
assert.deepEqual(page.loads, [''], 'the serving station needs no place');

page = visit(storage);
assert.deepEqual([page.placeShown, page.currentPlace], ['milford', ''], 'a picked station is remembered');
page.setPlace('vevay');
page = visit(storage);
assert.deepEqual([page.placeShown, page.currentPlace], ['vevay', 'vevay']);
page.setPlace('all');
assert.equal(visit(storage).placeShown, 'all');

page = visit({});
page.setPlace('vevay');
page.applyPlaces(MILFORD);
page.settle();
assert.equal(page.currentPlace, 'vevay', 'a pick made before the stations are known still loads');

const alone = {};
page = visit(alone);
page.setPlace('milford');
assert.equal(visit(alone).placeShown, 'all', 'a station that is not set up is not remembered');
console.log('station switch: ok');
