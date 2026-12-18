// Times collage interactions in headless Chrome.
//   node tests/perf/collage_browser.mjs <url> [runs] [desktop|phone]
// "phone" is a 390x800 viewport with the CPU slowed 4x - a simulation, not a
// handset. For each interaction it reports, median/p95 over the runs:
//   paint   ms from the click to the next painted frame (did the click register)
//   commit  ms from the click to the new collage being in the page
//   images  ms from the click to every collage picture being loaded
//   block   longest main-thread task while that happened
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
const url = process.argv[2] || 'http://127.0.0.1:8770/';
const runs = +process.argv[3] || 5;
const phone = process.argv[4] === 'phone';
const warm = process.argv.includes('warm');   // default: every timed click is a first-time layout
const port = 9340 + Math.floor(Math.random() * 400);
const profile = fs.mkdtempSync(os.tmpdir() + '/avian-perf-');
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile, '--window-size=1400,950', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let target;
for (let i = 0; i < 60 && !target; i++) { await sleep(250); try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(x => x.type === 'page'); } catch { } }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
let id = 0; const waiting = {}; const errors = [];
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id) waiting[m.id](m);
  else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'warning') errors.push('warn: ' + m.params.args.map(a => a.value || a.description).join(' '));
};
const cmd = (method, params = {}) => new Promise(r => { waiting[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
const ev = async x => { const r = (await cmd('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true })).result; return r.exceptionDetails ? ('EXC ' + r.exceptionDetails.exception?.description) : r.result.value; };
await cmd('Runtime.enable'); await cmd('Page.enable');
if (phone) { await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true }); }
await cmd('Page.addScriptToEvaluateOnNewDocument', { source: `window.__lt=[];new PerformanceObserver(l=>l.getEntries().forEach(e=>__lt.push([e.startTime,e.duration]))).observe({type:'longtask',buffered:true});` });
await cmd('Page.navigate', { url }); await sleep(7000);
if (phone) await cmd('Emulation.setCPUThrottlingRate', { rate: 4 });
const click = sel => `document.querySelector('${sel}').click()`;
async function measure(sel) {
  return ev(`new Promise(res=>{const c=document.getElementById('collage');const rev0=c.getAttribute('data-frame-revision');__lt.length=0;
    if(${!warm}&&window.__collagePerf&&__collagePerf.cold)__collagePerf.cold();
    const t0=performance.now();let paint=null,commit=null;
    ${click(sel)};
    requestAnimationFrame(()=>{const ch=new MessageChannel();ch.port1.onmessage=()=>{paint=performance.now()-t0};ch.port2.postMessage(0)});
    const iv=setInterval(()=>{const now=performance.now();
      if(commit===null&&c.getAttribute('data-frame-revision')!==rev0)commit=now-t0;
      const imgs=[...c.querySelectorAll('.gtile > img')];const done=imgs.length&&imgs.every(i=>i.complete);
      const settled=(commit!==null||now-t0>1500)&&done&&!c.hasAttribute('aria-busy');
      if((settled&&paint!==null)||now-t0>15000){clearInterval(iv);
        res({paint,commit,images:now-t0,tiles:imgs.length,block:Math.max(0,...__lt.filter(x=>x[0]>=t0-1).map(x=>x[1])),perf:window.__collagePerf?JSON.parse(JSON.stringify(window.__collagePerf)):null});}},8);});`);
}
const med = a => { const s = a.filter(x => x !== null).sort((x, y) => x - y); return s.length ? Math.round(s[s.length >> 1]) : '-'; };
const p95 = a => { const s = a.filter(x => x !== null).sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]) : '-'; };
// Each scenario: [label, set-up clicks, the click that is timed]
const W = h => `#winPick [data-h="${h}"]`, A = a => `#artPick [data-art="${a}"]`;
const scenarios = [
  ['12H -> 7D', [W(12)], W(168)],
  ['7D -> 12H', [W(168)], W(12)],
  ['Harper -> Woodblock (on 7D)', [W(168), A('harper')], A('woodblock')],
  ['Woodblock -> Harper (on 7D)', [W(168), A('woodblock')], A('harper')],
];
console.log(`${url}  ${phone ? 'phone 390x800, 4x CPU slowdown' : 'desktop 1400x950'}  ${warm ? 'warm (layouts remembered)' : 'cold (first-time layouts)'}  runs=${runs}`);
console.log('interaction | paint med/p95 | commit med/p95 | images med/p95 | longest task med/p95 | tiles');
let last = null;
for (const [label, setup, timed] of scenarios) {
  const rows = [];
  for (let i = 0; i < runs + 1; i++) {
    for (const s of setup) { await ev(click(s)); await sleep(phone ? 1800 : 900); }
    const r = await measure(timed); if (i) rows.push(r); last = r;   // first pass is the warm-up
    await sleep(phone ? 900 : 400);
  }
  const col = k => rows.map(r => r[k]);
  console.log([label, med(col('paint')) + '/' + p95(col('paint')), med(col('commit')) + '/' + p95(col('commit')),
    med(col('images')) + '/' + p95(col('images')), med(col('block')) + '/' + p95(col('block')), rows[0].tiles].join(' | '));
}
if (last && last.perf) console.log('counters', JSON.stringify(last.perf));
if (errors.length) console.log('page errors:\n  ' + [...new Set(errors)].slice(0, 12).join('\n  '));
ws.close(); chrome.kill(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { }
