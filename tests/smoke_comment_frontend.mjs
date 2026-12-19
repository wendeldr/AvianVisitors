import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const apt = fs.readFileSync(new URL('../avian/frontend/apt.js', import.meta.url), 'utf8');
function between(start, end) {
  const offset = apt.indexOf(start);
  assert.ok(offset >= 0);
  return apt.slice(offset, apt.indexOf(end, offset));
}

const sliders = { v: { SF_THRESH: 0.0005 } };
vm.createContext(sliders);
vm.runInContext(between('  function settingsSlider(', '  function settingsSegmented('), sliders);
const call = apt.match(/settingsSlider\('SF_THRESH'[^\n]+\)/)[0];
const html = vm.runInContext(call, sliders);
assert.match(html, /min="0.0005"/);
assert.match(html, /step="0.0005"/);
assert.match(html, /value="0.0005"/);
assert.match(html, /data-value-for="SF_THRESH">0.0005</);

let children = [];
const attrs = {};
const bird = { sci: 'Corvus brachyrhynchos', com: 'Crow" onerror="bad()', n: 2 };
const collage = {
  clientWidth: 600, clientHeight: 800,
  classList: { add() {}, remove() {} },
  removeAttribute(name) { delete attrs[name]; },
  setAttribute(name, value) { attrs[name] = String(value); },
  set textContent(value) { children = []; },
  set innerHTML(value) { children = []; },
  appendChild(fragment) { children.push(...fragment.children); },
};
function element() {
  const el = { style: {}, attrs: {}, children: [], html: '',
    setAttribute(name, value) { el.attrs[name] = String(value); },
    appendChild(child) { el.children.push(child); el.firstChild = el.children[0]; },
    insertAdjacentHTML(where, html) { el.html += html; } };
  return el;
}
// The layout itself is tested on its own; here it places every tile it is
// given, or (when `unplaced`) none of them.
let unplaced = false;
const render = {
  collage, collageRenderRevision: 0, collagePlaced: [], collageHovered: null,
  DATA: { recent: { species: [bird], frame_capture_id: 3 } },
  tablesReady: true, labelFontReady: true, collagePose: {}, labelEmEpoch: 1,
  DIMS: { 'corvus-brachyrhynchos': [100, 100] },
  FLY_PROB: 0, COLLAGE_PAD: 1, currentHours: 24, speciesKind: 'bird', currentPlace: '', educatorScopeGeneration: 0,
  EMPTY_WINDOW_COPY: 'No birds heard',
  window: { __avianFrameCapture: true }, location: { search: '' }, console,
  performance: { now() { return 0; }, measure() {} },
  setTimeout() { return 0; }, clearTimeout() {},
  LAYOUT: { VERSION: 1, emFor() {}, layout(job) {
    return { tiles: job.tiles.map((t, i) => ({ i, x: unplaced ? -99999 : 30, y: unplaced ? -99999 : 30,
      fullW: t.fullW, fullH: t.fullH, labelPx: 0, labelRows: null, labelBox: null })) };
  } },
  labelsOn() { return false; }, loadMask(slug) { return { id: slug, rec: {} }; },
  slugify(sci) { return sci.toLowerCase().replaceAll(' ', '-'); },
  tuning() { return { packingBudgetFrac: 0.3, minTileAreaFrac: 0.01, countExp: 0.4 }; },
  collageImageSrc() { return '/crow.png'; },
  educatorScopeId() { return ''; }, windowLabel() { return 'today'; }, fmtN(n) { return String(n); },
  document: { activeElement: null, createElement: element, createDocumentFragment: element },
};
vm.createContext(render);
vm.runInContext(between('  function escHtml(', '\n  }') + '\n  }', render);
vm.runInContext(between('  function finishFrameRender(', '\n  // Staggered centre-out entrance:'), render);
render.renderCollage(render.DATA.recent.species, false);
// The name reaches the page as a property of the image, never as markup, so
// there is no attribute for it to break out of.
assert.equal(children[0].firstChild.alt, bird.com);
assert.equal(children[0].firstChild.src, '/crow.png');
assert.equal(children[0].html, '', 'a name cannot create a second HTML attribute');
assert.equal(attrs['data-frame-count'], '1');
assert.equal(attrs['data-frame-token'], '3');
const firstRevision = attrs['data-frame-revision'];
render.DATA.recent = { species: [], frame_capture_id: 4 };
render.renderCollage(render.DATA.recent.species, false);
assert.equal(attrs['data-frame-count'], '0');
assert.equal(attrs['data-frame-token'], '4');
assert.notEqual(attrs['data-frame-revision'], firstRevision);
render.renderCollage([bird], false);
assert.equal(attrs['data-frame-token'], undefined, 'stale data cannot claim the current response token');
for (const name of ['Anna\'s Hummingbird', 'Mésange & mésange', 'Crow "visitor"']) {
  bird.com = name;
  render.DATA.recent = { species: [bird], frame_capture_id: 5 };
  render.renderCollage(render.DATA.recent.species, false);
  assert.equal(children[0].firstChild.alt, name);
  assert.equal(children[0].attrs['aria-label'], name);
}
const unknown = { sci: 'Unknown example', com: 'Unknown', n: 1 };
render.loadMask = slug => slug === 'corvus-brachyrhynchos' ? { id: slug, rec: {} } : null;
render.DATA.recent = { species: [bird, unknown], frame_capture_id: 6 };
render.renderCollage(render.DATA.recent.species, false);
assert.equal(attrs['data-frame-count'], '1', 'individual missing illustrations stay excluded');
assert.equal(attrs['data-frame-token'], '6');
render.DATA.recent = { species: [unknown], frame_capture_id: 7 };
render.renderCollage(render.DATA.recent.species, false);
assert.equal(attrs['data-frame-token'], undefined, 'no drawable birds is not a completed empty window');
unplaced = true;
collage.clientWidth = 640;   // a different screen, so this is a new layout and not a remembered one
render.DATA.recent = { species: [bird], frame_capture_id: 8 };
render.renderCollage(render.DATA.recent.species, false);
assert.equal(attrs['data-frame-token'], undefined, 'unplaced tiles cannot acknowledge a completed capture');
console.log('comment frontend tests passed');
