// Quiet clips are raised to one level, and low rumble does not count as sound.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const apt = readFileSync(new URL('../avian/frontend/apt.js', import.meta.url), 'utf8');
const start = apt.indexOf('  var LOUDER_TARGET');
const end = apt.indexOf('  var louder = null;', start);
assert.ok(start > 0 && end > start);
const page = {};
vm.runInNewContext(apt.slice(start, end), page);

const RATE = 48000;
const tone = (hz, level) => Float32Array.from({ length: RATE * 2 }, (_, i) => level * Math.SQRT2 * Math.sin(2 * Math.PI * hz * i / RATE));
const near = (actual, wanted) => assert.ok(Math.abs(actual / wanted - 1) < 0.05, `${actual} is not about ${wanted}`);

near(page.clipGain(tone(3000, 0.01), RATE), 10);
near(page.clipGain(tone(3000, 0.005), RATE), 20);
const rumble = tone(40, 0.05), bird = tone(3000, 0.01);
near(page.clipGain(bird.map((value, i) => value + rumble[i]), RATE), 10);
assert.equal(page.clipGain(tone(3000, 0.5), RATE), 1, 'a loud clip is not turned down or up');
assert.equal(page.clipGain(tone(3000, 0.00001), RATE), page.LOUDER_MAX, 'the boost has a limit');
assert.equal(page.clipGain(new Float32Array(RATE), RATE), 1, 'silence is left alone');
assert.equal(page.clipGain(new Float32Array(10), RATE), 1);

// The slider works on top of each clip's own boost, before and after the clip
// has been measured, and carries over to the next clip.
const playerEnd = apt.indexOf('  // Minimal in-place Cooley-Tukey', end);
assert.ok(playerEnd > end);
const gains = [];
const node = () => ({ connect(to) { return to; }, disconnect() {}, frequency: {}, Q: {}, threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} });
const contexts = [];
function Context() { contexts.push(this); }
Context.prototype = {
  state: 'running', close() { this.closed = true; return Promise.resolve(); }, currentTime: 0, destination: {},
  createBiquadFilter: node, createDynamicsCompressor: node,
  createGain() {
    const param = { value: 1, setTargetAtTime(value) { this.value = value; } };
    gains.push(param);
    return { ...node(), gain: param };
  },
};
const listeners = {};
const document = { hidden: false, addEventListener(name, run) { listeners[name] = run; } };
const clip = () => ({ paused: 0, attach: node, pause() { this.paused += 1; } });
let hidden = 0;
const player = { modalAudio: null, stopAtlasCardAudio() { hidden += 1; }, navigator: {}, document, window: { AudioContext: Context }, _decodedCache: {} };
vm.runInNewContext(apt.slice(start, playerEnd), player);
player.playLouder(clip(), 'a');
player.setPlaybackVolume(-6);
near(gains[0].value, 0.501);
player._decodedCache.a = { __louder: 10 };
player.louder.settle();
near(gains[0].value, 5.01);
player.setPlaybackVolume(99);
near(gains[0].value, 56.2);
player._decodedCache.b = { __louder: 2 };
player.playLouder(clip(), 'b');
near(gains[1].value, 11.25);
player.setPlaybackVolume(0);
near(gains[1].value, 2);

// Each clip has its own sound context and the last one is closed. After a
// trip to another app the context is not trusted again.
assert.equal(contexts.length, 2);
assert.ok(contexts[0].closed && !contexts[1].closed);
assert.equal(player.louder.stale, false);
document.hidden = true;
listeners.visibilitychange();
assert.equal(player.louder.stale, true);
assert.equal(hidden, 1, 'leaving the page stops a bird card');
player.playLouder(clip(), 'c');
assert.equal(player.louder.stale, false);
contexts[2].state = 'interrupted';
contexts[2].onstatechange();
assert.equal(player.louder.audio.paused, 1, 'a call shows the clip as paused');
assert.equal(player.louder.stale, true);
player.stopLouder();
assert.ok(contexts.every((context) => context.closed));

// Every clip starts out repeating from start to end.
assert.match(apt, /data-loop-enabled="true" data-loop-initialized="true" data-loop-start="0" data-loop-end="1"/);
console.log('playback boost: ok');
