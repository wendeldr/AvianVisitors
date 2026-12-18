// Behaviour of the collage pipeline in a real browser, against a running
// preview:  node tests/perf/collage_behaviour.mjs [url]
// Checks that only the newest click commits, that remembered layouts skip the
// layout work, that the collage is never blank mid-change, the request
// counts, and that the page still works when the worker cannot be used.
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const url = process.argv[2] || 'http://127.0.0.1:8770/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function browser(setup) {
  const port = 9800 + Math.floor(Math.random() * 150);
  const profile = fs.mkdtempSync(os.tmpdir() + '/avian-beh-');
  const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile, '--window-size=1400,950', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 60 && !target; i++) { await sleep(250); try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(x => x.type === 'page'); } catch { } }
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const waiting = {}; const errors = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id) waiting[m.id](m);
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const cmd = (method, params = {}) => new Promise(r => { waiting[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
  const ev = async x => { const r = (await cmd('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result; if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  await cmd('Runtime.enable'); await cmd('Page.enable');
  if (setup) await cmd('Page.addScriptToEvaluateOnNewDocument', { source: setup });
  await cmd('Page.navigate', { url }); await sleep(6000);
  return { cmd, ev, errors, close() { ws.close(); chrome.kill(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { } } };
}
const W = h => `document.querySelector('#winPick [data-h="${h}"]').click()`;
const A = a => `document.querySelector('#artPick [data-art="${a}"]').click()`;
const state = `(()=>{const c=document.getElementById('collage');return {tiles:c.querySelectorAll('.gtile').length,busy:c.hasAttribute('aria-busy'),rev:+c.getAttribute('data-frame-revision'),
  win:(document.querySelector('#winPick [aria-current="true"],#winPick [aria-pressed="true"],#winPick .active')||{}).dataset?.h,
  perf:JSON.parse(JSON.stringify(window.__collagePerf)),cached:__collagePerf.cached(),
  recent:performance.getEntriesByType('resource').filter(e=>/action=recent/.test(e.name)).length,
  api:performance.getEntriesByType('resource').filter(e=>/birdnet-api/.test(e.name)).length}})()`;
let passed = 0; const ok = (name) => { passed++; console.log('ok  ' + name); };

{ // ---- with the worker ----
  const b = await browser(`window.__minTiles=1e9;addEventListener('DOMContentLoaded',()=>{const c=document.getElementById('collage');
    new MutationObserver(()=>{ if(window.__watch){const n=c.querySelectorAll('.gtile').length; if(n<window.__minTiles)window.__minTiles=n;} }).observe(c,{childList:true});});`);
  await b.ev(W(12)); await sleep(1200);
  const s12 = await b.ev(state);
  assert.ok(s12.tiles > 0 && !s12.busy, 'a collage is up');
  await b.ev(W(168)); await sleep(1200);
  const s168 = await b.ev(state);
  assert.ok(s168.tiles > s12.tiles, '7D shows more birds than 12H in this data');
  ok(`collage renders in a worker (12H ${s12.tiles} birds, 7D ${s168.tiles})`);

  // One recent request per ordinary range click.
  await b.ev(W(12)); await sleep(1500);
  const afterClick = await b.ev(state);
  assert.equal(afterClick.recent - s168.recent, 1, 'one recent request for one range click');
  ok('a range click makes one recent request');

  // Remembered layouts: going back and forth packs nothing and names nothing.
  const before = await b.ev(state);
  await b.ev(W(168)); await sleep(900); await b.ev(W(12)); await sleep(900);
  const after = await b.ev(state);
  assert.equal(after.perf.misses, before.perf.misses, 'no new layouts were worked out');
  assert.equal(after.perf.worker + after.perf.here, before.perf.worker + before.perf.here, 'the layout code did not run');
  assert.ok(after.perf.hits >= before.perf.hits + 1);
  ok('returning to a range reuses its layout (no pack, no label work)');

  // A -> B -> A in one breath: only the last one stands.
  await b.ev('__collagePerf.cold()');
  const r0 = await b.ev(state);
  await b.ev(`${W(168)};${W(24)};${W(168)}`); await sleep(2500);
  const r1 = await b.ev(state);
  assert.equal(r1.tiles, s168.tiles, 'the last click (7D) is what is shown');
  assert.equal(r1.busy, false, 'nothing is left marked busy');
  assert.ok(r1.rev - r0.rev <= 2, 'no backlog of commits: ' + (r1.rev - r0.rev));
  ok(`rapid 7D, 24H, 7D leaves 7D on screen (${r1.rev - r0.rev} commit(s), ${r1.perf.stale - r0.perf.stale} stale result(s) dropped)`);

  // Never blank while a new range is prepared.
  await b.ev('__collagePerf.cold(); window.__minTiles=1e9; window.__watch=true');
  await b.ev(W(12)); await sleep(1500);
  const min = await b.ev('window.__watch=false, window.__minTiles');
  assert.ok(min > 0, 'the collage was never empty during the change (min tiles ' + min + ')');
  ok('the old collage stays up until the new one is swapped in');

  // Style: no bird-data requests, and the round trip is remembered.
  await b.ev(W(168)); await sleep(1200);
  const hasArt = await b.ev(`!!document.querySelector('#artPick [data-art="woodblock"]') && !document.getElementById('artPick').hidden`);
  if (hasArt) {
    await b.ev(A('harper')); await sleep(1500); await b.ev(A('woodblock')); await sleep(1500);
    const a0 = await b.ev(state);
    await b.ev(A('harper')); await sleep(1200); await b.ev(A('woodblock')); await sleep(1200);
    const a1 = await b.ev(state);
    assert.equal(a1.api, a0.api, 'a style change asks the station for no bird data');
    assert.equal(a1.perf.misses, a0.perf.misses, 'both styles were remembered');
    ok('Harper <-> Woodblock: no bird-data requests, layouts reused');
    for (let i = 0; i < 20; i++) { await b.ev(A(i % 2 ? 'woodblock' : 'harper')); await sleep(120); }
    await sleep(800);
    const a2 = await b.ev(state);
    assert.ok(a2.cached <= 12, 'remembered layouts stay bounded: ' + a2.cached);
    assert.equal(a2.busy, false);
    ok(`20 quick style flips: ${a2.cached} layouts kept, nothing stuck`);
  } else console.log('--  style switch not offered here; skipped');

  // A resize that ends where it began does no layout work.
  const z0 = await b.ev(state);
  await b.ev(`dispatchEvent(new Event('resize'))`); await sleep(500);
  const z1 = await b.ev(state);
  assert.equal(z1.rev, z0.rev); assert.equal(z1.perf.misses, z0.perf.misses); assert.equal(z1.perf.hits, z0.perf.hits);
  ok('a resize to the same size changes nothing');

  // Hover and click still find the bird under the pointer.
  const hit = await b.ev(`(()=>{const c=document.getElementById('collage');const t=c.querySelector('.gtile');const r=t.getBoundingClientRect();
    let found=false;for(let y=r.top+2;y<r.bottom&&!found;y+=4)for(let x=r.left+2;x<r.right&&!found;x+=4){
      c.dispatchEvent(new MouseEvent('mousemove',{clientX:x,clientY:y,bubbles:true}));found=!!c.querySelector('.gtile.is-hover');}
    return found})()`);
  assert.ok(hit, 'hovering a silhouette highlights a bird');
  ok('hover hit-testing works on the committed collage');

  // Birds -> Other: the birds come down at once.
  const kind = await b.ev(`!!document.querySelector('#kindPick [data-kind="other"]')`);
  if (kind) {
    const names0 = await b.ev(`[...document.querySelectorAll('.gtile')].map(t=>t.dataset.sci)`);
    await b.ev(`document.querySelector('#kindPick [data-kind="other"]').click()`);
    await sleep(2500);
    const names1 = await b.ev(`[...document.querySelectorAll('.gtile')].map(t=>t.dataset.sci)`);
    assert.ok(!names1.some(n => names0.includes(n)), 'no bird is left in the Other collage');
    await b.ev(`document.querySelector('#kindPick [data-kind="bird"]').click()`); await sleep(2000);
    ok(`Birds -> Other shows only non-birds (${names1.length})`);
  }
  assert.deepEqual(b.errors, [], 'no page errors');
  b.close();
}

for (const [name, setup] of [
  ['a browser where workers cannot be created', `window.Worker=function(){throw new Error('blocked')};`],
  ['a worker that fails to load', `window.Worker=function(){const w={postMessage(){},terminate(){}};setTimeout(()=>w.onerror&&w.onerror(new Event('error')),30);return w;};`],
  ['a worker from an older release', `window.Worker=function(){const w={terminate(){},postMessage(m){setTimeout(()=>w.onmessage({data:{type:'done',id:m.id,v:-1,out:{tiles:[]}}}),5)}};return w;};`],
]) {
  const b = await browser(setup);
  await b.ev(W(168)); await sleep(2500);
  const s = await b.ev(state);
  assert.ok(s.tiles > 0, name + ': the collage still renders');
  assert.equal(s.busy, false, name + ': not left busy');
  assert.ok(s.perf.here > 0, name + ': the page did the layout itself');
  await b.ev(W(12)); await sleep(1500);
  assert.ok((await b.ev(state)).tiles > 0);
  assert.deepEqual(b.errors, [], 'no page errors');
  ok('fallback: ' + name + ` (${s.tiles} birds, laid out on the page)`);
  b.close();
}
console.log(passed + ' behaviour checks passed');
