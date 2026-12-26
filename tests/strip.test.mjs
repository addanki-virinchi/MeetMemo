// STRIP-01..06: the strip MeetMemo reserves for its panel is given back while the panel is collapsed.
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

const LAYOUT = cut('var $Y="#MeetMemo-content-div"', 'var JNe=sRt;');
const SHEET = cut('class{constructor(t){this.targetDocument=t??document;', ',h9={},Ry=');

function page({ platform, path = '/', collapsed = false, appRoot = false }) {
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
    getElementById: (id) => (id === 'app' && appRoot ? {} : null),
  };
  const window = new EventTarget();
  window.innerWidth = 1280;
  window.location = { pathname: path };
  let resizes = 0;
  window.addEventListener('resize', () => { resizes += 1; });
  const sessionStorage = { getItem: () => (collapsed ? '1' : null) };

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
  const state = { [Cb]: true, [Lw]: 'meeting' };
  const Sheet = new Function('document', `return ${SHEET}`)(document);
  const styles = new Sheet();
  const dispatch = () => {};
  const names = {
    qA: hooks, mc: hooks, Cb, Lw, n1: Symbol('locale'), window, document, sessionStorage,
    W: (sel) => state[sel], Ge: () => dispatch, Ry: () => styles,
    XL: () => platform === 'meet', tm: () => platform === 'zoom', _n: () => platform === 'teams',
    kl: () => (path.startsWith('/light-meetings/') ? 'LightMeetings' : 'Teams'),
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
    resizes: () => resizes,
    panelOpen(on) { state[Cb] = on; render(); },
    collapse(on) {
      const e = new Event('meetmemo-collapsed');
      e.detail = on;
      window.dispatchEvent(e);
      render();
    },
    resizeWindow(w) { window.innerWidth = w; window.dispatchEvent(new Event('resize')); },
  };
}

const RESERVED = /35[26]px|\d{3,}px !important/;
const PLATFORMS = {
  'Google Meet': [{ platform: 'meet' }, /\.crqnQb, \.cNfpK \{ max-width: calc\(100% - 352px\)/],
  'Zoom web': [{ platform: 'zoom', path: '/wc/1/join' }, /#root \{ width: calc\(100% - 356px\)/],
  Teams: [{ platform: 'teams', path: '/v2/', appRoot: true }, /#app \{ margin-right: 352px/],
  'Teams light meetings': [{ platform: 'teams', path: '/light-meetings/launch' }, /stage-layout"\] \{ margin-right: 352px/],
};

for (const [i, [name, [options, strip]]] of Object.entries(PLATFORMS).entries()) {
  test(`STRIP-0${i + 1}: ${name} gives the strip back while collapsed and reserves it again on expand`, () => {
    const p = page(options);
    assert.match(p.css(), strip, 'open panel: strip reserved');
    const open = p.css();
    // On Meet and Zoom the page script takes 320px off window.innerWidth while this class is set.
    const narrows = ['meet', 'zoom'].includes(options.platform);
    assert.equal(p.narrowed(), narrows);

    const before = p.resizes();
    p.collapse(true);
    assert.doesNotMatch(p.css(), RESERVED, 'collapsed: nothing is reserved');
    assert.equal(p.narrowed(), false, 'collapsed: the page sees its real width');
    if (options.platform === 'meet') assert.doesNotMatch(p.css(), /body|crqnQb|cNfpK|R3Gmyc/, 'collapsed: no rule touches Meet itself');
    assert.ok(p.resizes() > before, 'the page is told to lay itself out again');
    assert.ok(p.css().length > 0, 'the panel itself stays placed');

    p.resizeWindow(900);
    assert.doesNotMatch(p.css(), RESERVED, 'a window resize does not bring it back');
    p.resizeWindow(1280);

    p.collapse(false);
    assert.deepEqual(p.css().split('\n').sort(), open.split('\n').sort(), 'expanded: exactly as before');
    assert.equal(p.narrowed(), narrows);

    p.panelOpen(false);
    assert.doesNotMatch(p.css(), RESERVED, 'minimised widget: nothing reserved, as before');
  });
}

test('STRIP-05: a panel that starts collapsed never reserves the strip, and the panel announces every change', () => {
  for (const [options] of Object.values(PLATFORMS)) {
    const p = page({ ...options, collapsed: true });
    assert.doesNotMatch(p.css(), RESERVED);
    assert.equal(p.narrowed(), false);
  }
  const says = '(0,Ln.useEffect)(()=>{window.dispatchEvent(new CustomEvent("meetmemo-collapsed",{detail:mmCol}))},[mmCol])';
  assert.equal(content.split(says).length - 1, 1, 'the panel announces its collapsed state');
  assert.equal(content.split('"meetmemo-collapsed"').length - 1, 3, 'one sender; one listener, added and removed');
  // Every rule that takes 352/356px from the page is one of the known, guarded ones.
  assert.equal((content.match(/- ?35[26]px|: ?352px !important|innerWidth-352/g) || []).length, 7);
  assert.match(read('ui/widget-theme.css'), /\.mm-widget\.mm-collapsed \.mm-widget-inner \{ width: max-content !important/);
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
