// STRIP-01..06: the panel floats over the meeting and never takes width from it, open or collapsed.
//
// The layout code lives in the minified panel bundle (content.js). These tests cut that exact code out
// and run it with a small hooks runtime and the bundle's own style-sheet helper, so they test what ships.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './harness.mjs';

const content = read('content.js');

function cut(start, end) {
  const from = content.indexOf(start);
  const to = content.indexOf(end, from);
  assert.ok(from > 0 && to > from, `found ${start}`);
  assert.equal(content.split(start).length - 1, 1, `${start} occurs once`);
  return content.slice(from, to);
}

const LAYOUT = cut('function sRt(){', 'var JNe=sRt;');
const SHEET = cut('class{constructor(t){this.targetDocument=t??document;', ',h9={},Ry=');

function page({ platform, path = '/', stage = 'meeting' }) {
  const rules = [];
  const sheet = {
    cssRules: rules,
    insertRule(text, at = 0) { rules.splice(at, 0, text.replace(/\s+/g, ' ')); return at; },
    deleteRule(at) { rules.splice(at, 1); },
  };
  const classes = new Set();
  const document = {
    createElement: () => ({ appendChild() {}, sheet }),
    createTextNode: () => ({}),
    head: { appendChild() {} },
    body: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } },
    getElementById: () => null,
  };
  const window = new EventTarget();
  window.innerWidth = 1280;
  window.location = { pathname: path };

  // Just enough of React's hooks: state, refs, callbacks, and effects with deps and cleanup.
  const cells = [];
  let at = 0;
  let dirty = false;
  let queue = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const hooks = {
    useState(init) {
      const i = at++;
      cells[i] ??= { v: typeof init === 'function' ? init() : init };
      return [cells[i].v, (v) => { if (!Object.is(cells[i].v, v)) { cells[i].v = v; dirty = true; } }];
    },
    useRef(v) { const i = at++; cells[i] ??= { current: v }; return cells[i]; },
    useCallback(fn, deps) {
      const i = at++;
      if (!same(cells[i]?.deps, deps)) cells[i] = { fn, deps };
      return cells[i].fn;
    },
    useEffect(fn, deps) {
      const i = at++;
      const old = cells[i];
      if (old && same(old.deps, deps)) return;
      cells[i] = { deps };
      queue.push({ cell: cells[i], old, fn });
    },
  };
  hooks.default = { createElement: () => null };

  const Cb = Symbol('expanded');
  const Lw = Symbol('stage');
  const state = { [Cb]: true, [Lw]: stage };
  const Sheet = new Function('document', `return ${SHEET}`)(document);
  const styles = new Sheet();
  const dispatch = () => {};
  const names = {
    mc: hooks, Cb, Lw, n1: Symbol('locale'), window, document,
    W: (sel) => state[sel], Ge: () => dispatch, Ry: () => styles,
    XL: () => platform === 'meet', tm: () => platform === 'zoom', _n: () => platform === 'teams',
    em: () => null, qi: () => null, G() {}, rTe: null, XNe: null, QNe: null, self: {},
  };
  const sRt = new Function(...Object.keys(names), `${LAYOUT};return sRt;`)(...Object.values(names));

  const render = () => {
    do {
      dirty = false;
      at = 0;
      queue = [];
      sRt();
      const run = queue;
      for (const { old } of run) old?.clean?.();
      for (const { cell, fn } of run) cell.clean = fn();
    } while (dirty);
  };
  render();
  return {
    narrowed: () => classes.has('MeetMemo-sidebar-on'),
    css: () => rules.join('\n'),
    panelOpen(on) { state[Cb] = on; render(); },
    resizeWindow(w) { window.innerWidth = w; window.dispatchEvent(new Event('resize')); },
  };
}

const PLATFORMS = {
  'Google Meet': { platform: 'meet' },
  'Zoom web': { platform: 'zoom', path: '/wc/1/join' },
  Teams: { platform: 'teams', path: '/v2/' },
  'Teams light meetings': { platform: 'teams', path: '/light-meetings/launch' },
};

for (const [i, [name, options]] of Object.entries(PLATFORMS).entries()) {
  test(`STRIP-0${i + 1}: ${name} keeps its full width with the panel open`, () => {
    const p = page(options);
    const untouched = (when) => {
      // Every rule is about MeetMemo's own root, so the page itself is never restyled or narrowed.
      for (const rule of p.css().split('\n').filter(Boolean)) assert.match(rule, /^#MeetMemo-content-div[^,{]* \{/, when);
      assert.equal(p.narrowed(), false, `${when}: the page sees its real width`);
    };
    untouched('open');
    if (options.platform !== 'teams') assert.match(p.css(), /#MeetMemo-content-div \{ top: 16px/, 'the panel is placed');
    p.resizeWindow(900);
    untouched('after a window resize');
    p.panelOpen(false);
    assert.equal(p.css(), '', 'minimised widget: no rules left');
    p.panelOpen(true);
    untouched('opened again, as when someone joins');
  });
}

test('STRIP-05: nothing in the panel can take the strip any more, and Teams keeps its call toolbar', () => {
  assert.equal(page({ platform: 'meet', stage: 'lobby' }).css(), '');
  assert.doesNotMatch(content, /35[26]px|innerWidth-352|MeetMemo-sidebar-on|\.crqnQb|stage-layout/);
  const css = read('ui/widget-theme.css');
  assert.match(css, /\.mm-widget\.mm-collapsed \.mm-widget-inner \{ width: max-content !important/);
  // Leave is in the top right corner on Teams: the panel sits below it, open and collapsed, and still fits.
  assert.match(css, /#MeetMemo-content-div:has\(\.mm-widget\.mm-docked\) \{ top: 112px !important; \}/);
  assert.match(css, /\.mm-widget\.mm-docked \.mm-main \{ height: calc\(100vh - 160px\) !important; \}/);
  assert.ok(content.includes('_n()?window.innerHeight-160:'), 'the body height agrees with the CSS');
});

test('STRIP-06: the Meet and Zoom page scripts report the real window width unless the class is set', () => {
  for (const file of ['googlemeet.inline.js', 'zoom.inline.js']) {
    const src = read(file);
    const from = src.indexOf('window.__defineGetter__("innerWidth",function(){');
    const body = src.slice(from + 'window.__defineGetter__("innerWidth",'.length, src.indexOf('})', from) + 1);
    const native = body.match(/let \w+=(\w+)&&/)[1];
    for (const [on, width] of [[true, 1587], [false, 1907]]) {
      const get = new Function(native, 'document', `return ${body}`)(() => 1907, { body: { classList: { contains: (c) => on && c === 'MeetMemo-sidebar-on' } } });
      assert.equal(get(), width, `${file}, class ${on}`);
    }
  }
});
