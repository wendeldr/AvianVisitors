// Recordings play from the decoded clip, with the line on the sound's clock.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const apt = readFileSync(new URL('../avian/frontend/apt.js', import.meta.url), 'utf8');
const start = apt.indexOf('  var _decodedCache = {};');
const end = apt.indexOf('  // Clips are saved as quietly', start);
assert.ok(start > 0 && end > start);
const near = (actual, wanted) => assert.ok(Math.abs(actual - wanted) < 1e-6, `${actual} is not ${wanted}`);
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

let downloads = 0, ok = true;
const page = {
  louder: null, setTimeout, clearTimeout,
  fetch: async () => { downloads += 1; return { ok, status: ok ? 200 : 404, arrayBuffer: async () => 'mp3' }; },
  getSpecCtx: () => ({ decodeAudioData: async () => ({ duration: 6 }) }),
};
vm.runInNewContext(apt.slice(start, end), page);

const sources = [];
const ctx = {
  currentTime: 100, outputLatency: 0.05, createGain: () => ({}),
  createBufferSource() {
    const source = { connect() {}, disconnect() {}, stop() { this.stopped = true; }, start(when, offset) { this.offset = offset; } };
    sources.push(source);
    return source;
  },
};
const heard = [];
const clip = page.decodedClip('clip.mp3', 'a');
['loadedmetadata', 'playing', 'pause', 'ended'].forEach((name) => clip.addEventListener(name, () => heard.push(name)));
clip.addEventListener('loadedmetadata', () => clip.setLoop(true, 0, 1));

// The picture and the player share one download, and nothing starts before
// both the clip and the sound context are ready.
const drawn = page.decodeClip('clip.mp3', 'a');
const started = clip.play();
await drawn;
await settled();
assert.equal(downloads, 1);
assert.equal(sources.length, 0);
clip.attach(ctx);
await started;
assert.deepEqual(heard, ['loadedmetadata', 'playing']);
assert.equal(clip.paused, false);

// The line waits for the sound to leave the speakers, then follows it.
near(clip.currentTime, 0);
ctx.currentTime = 102.05;
near(clip.currentTime, 2);

// Moving the ends does not restart the sound; every repeat stays in step.
clip.setLoop(true, 1 / 6, 0.5);
assert.equal(sources.length, 1);
near(sources[0].loopStart, 1);
near(sources[0].loopEnd, 3);
ctx.currentTime = 110.05;
near(clip.currentTime, 2);
ctx.currentTime = 111.55;
near(clip.currentTime, 1.5);

// An end pulled in behind the sound sends it back to the start of the section.
clip.setLoop(true, 1 / 6, 0.2);
assert.equal(sources.length, 2);
assert.ok(sources[0].stopped);
near(sources[1].offset, 1);

// Pause keeps the place, and play carries on from it.
clip.setLoop(false, 1 / 6, 0.5);
clip.currentTime = 4;
ctx.currentTime += 1.05;
clip.pause();
near(clip.currentTime, 5);
assert.equal(clip.paused, true);
await clip.play();
near(sources.at(-1).offset, 5);

// With repeat off it stops at the end, and play starts over.
sources.at(-1).onended();
assert.equal(heard.at(-1), 'ended');
near(clip.currentTime, 6);
await clip.play();
near(sources.at(-1).offset, 0);

// Pausing before the clip has loaded means it never starts.
const count = sources.length;
const early = page.decodedClip('early.mp3', 'b');
early.attach(ctx);
early.play();
early.pause();
await settled();
await settled();
assert.equal(sources.length, count);

// A clip that cannot be loaded says so.
ok = false;
const missing = page.decodedClip('missing.mp3', 'c');
await assert.rejects(missing.play(), /404/);
assert.equal(missing.paused, true);
ok = true;
await page.decodeClip('missing.mp3', 'c');
console.log('decoded clip: ok');
