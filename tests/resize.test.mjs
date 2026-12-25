// RESIZE-* (v3 spec, Tasks 1-2): the panel's resize handles (sync/resize-dock.js). Pure DOM/CSS
// custom-property wiring plus chrome.storage.local persistence; no network, browser or bundle
// edit involved (ui/widget-theme.css keys every panel size off --mm-widget-w/--mm-widget-h, which
// this script is the only thing that ever sets).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, runClassic, settle } from './harness.mjs';

// A tiny fake DOM, just enough for sync/resize-dock.js: one element by id
// (#MeetMemo-content-div), class-based querySelector on its descendants, a style object with
// setProperty/getPropertyValue, and addEventListener that keeps every listener (unlike real
// content scripts the script never needs to remove a 'resize' listener, so this never does either).
function fakeDom() {
  const make = (tag) => {
    const listeners = {};
    const e = {
      tagName: tag, className: '', children: [], parent: null, attrs: {}, title: '',
      style: { props: {}, setProperty(k, v) { this.props[k] = v; }, getPropertyValue(k) { return this.props[k] || ''; } },
      append(...cs) { for (const c of cs) { c.parent = this; this.children.push(c); } },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
      removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
      fire(type, ev) { (listeners[type] || []).slice().forEach((f) => f(ev)); },
      listenerCount(type) { return (listeners[type] || []).length; },
      setPointerCapture() {},
      querySelector(sel) {
        const cls = sel.replace('.', '');
        const all = (node) => node.children.flatMap((c) => [c, ...all(c)]);
        return all(this).find((c) => String(c.className).split(' ').includes(cls)) || null;
      },
    };
    return e;
  };
  const documentElement = make('html');
  const body = make('body');
  const registry = new Map();
  const document = {
    documentElement,
    body,
    createElement: make,
    getElementById: (id) => registry.get(id) || null,
    addEventListener: documentElement.addEventListener.bind(documentElement),
    removeEventListener: documentElement.removeEventListener.bind(documentElement),
    fire: documentElement.fire.bind(documentElement),
  };
  return {
    document,
    MutationObserver: class { observe() {} },
    register(id, el) { registry.set(id, el); },
    mountContentDiv() {
      const content = make('div');
      const inner = make('div');
      inner.className = 'mm-widget-inner';
      content.append(inner);
      registry.set('MeetMemo-content-div', content);
      return { content, inner };
    },
  };
}

function load(dom, extra = {}) {
  const resizeListeners = [];
  const ctx = runClassic(['sync/resize-dock.js'], {
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type, fn) => resizeListeners.push([type, fn]),
    ...extra,
  });
  ctx.fireResize = () => resizeListeners.filter(([t]) => t === 'resize').forEach(([, f]) => f());
  return ctx;
}

const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

test('RESIZE-01: handles are mounted once on .mm-widget-inner, with no saved size they track the CSS default', async () => {
  const dom = fakeDom();
  const { inner } = dom.mountContentDiv();
  const browser = createBrowser();
  const ctx = load(dom, { chrome: browser.chromeFor() });
  await wait();
  const h = inner.querySelector('.mm-resize-h');
  const w = inner.querySelector('.mm-resize-w');
  assert.ok(h && w, 'both handles are mounted');
  assert.equal(h.listenerCount('pointerdown'), 1);
  assert.equal(w.listenerCount('pointerdown'), 1);
  const countResizeHandles = () => inner.children.filter((c) => String(c.className).includes('mm-resize')).length;
  assert.equal(countResizeHandles(), 2, 'exactly one pair');
  void ctx;
});

test('RESIZE-02: dragging the bottom-edge handle grows --mm-widget-h; dragging the left-edge handle left grows --mm-widget-w; both clamp to a minimum and never reach the header\'s own drag handler', async () => {
  const dom = fakeDom();
  const { content, inner } = dom.mountContentDiv();
  const browser = createBrowser();
  load(dom, { chrome: browser.chromeFor() });
  await wait();
  const h = inner.querySelector('.mm-resize-h');
  const w = inner.querySelector('.mm-resize-w');
  let stopped = 0;
  const down = (handle, x, y) => handle.fire('pointerdown', { button: 0, clientX: x, clientY: y, preventDefault() {}, stopPropagation() { stopped += 1; }, pointerId: 1 });
  const move = (x, y) => dom.document.fire('pointermove', { clientX: x, clientY: y });
  const up = () => dom.document.fire('pointerup', {});

  // Height: default is min(540, 800-24) = 540. Drag the bottom edge down by 40px -> 580px.
  down(h, 0, 100);
  move(0, 140);
  assert.equal(content.style.getPropertyValue('--mm-widget-h'), '580px');
  up();
  assert.equal(stopped, 1, 'pointerdown never reaches the header\'s drag handler');

  // Width: default is 360. Drag the left edge left by 50px -> grows to 410px.
  down(w, 200, 0);
  move(150, 0);
  assert.equal(content.style.getPropertyValue('--mm-widget-w'), '410px');
  up();

  // Dragging far past the minimum clamps instead of going negative or tiny.
  down(w, 200, 0);
  move(5000, 0); // dragging the left edge far to the right: shrinks toward (and past) the minimum
  assert.equal(content.style.getPropertyValue('--mm-widget-w'), '300px', 'clamped to MIN_W');
  up();

  down(h, 0, 100);
  move(0, -5000);
  assert.equal(content.style.getPropertyValue('--mm-widget-h'), '320px', 'clamped to MIN_H');
  up();
});

test('RESIZE-03: a chosen size is saved to meetmemo_prefs (merged with other prefs already there), restored on the next load, and re-clamped on a window resize without losing the saved preference', async () => {
  const dom1 = fakeDom();
  const { content: content1, inner: inner1 } = dom1.mountContentDiv();
  const browser = createBrowser();
  await browser.local.set({ meetmemo_prefs: { cardsModel: 'claude-haiku-5-5', cardsEffort: 'high' } });
  load(dom1, { chrome: browser.chromeFor() });
  await wait();
  const h1 = inner1.querySelector('.mm-resize-h');
  h1.fire('pointerdown', { button: 0, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {}, pointerId: 1 });
  dom1.document.fire('pointermove', { clientX: 0, clientY: 60 }); // 540 + 60 = 600
  dom1.document.fire('pointerup', {});
  await wait(500); // the save is debounced

  const saved = (await browser.local.get('meetmemo_prefs')).meetmemo_prefs;
  assert.equal(saved.panelH, 600, 'the chosen height is saved');
  assert.equal(saved.cardsModel, 'claude-haiku-5-5', 'another feature\'s prefs are kept, not overwritten');
  assert.equal(saved.cardsEffort, 'high');
  assert.equal(content1.style.getPropertyValue('--mm-widget-h'), '600px');

  // A fresh load (another tab, or a reload) restores it.
  const dom2 = fakeDom();
  const { content: content2 } = dom2.mountContentDiv();
  const ctx2 = load(dom2, { chrome: browser.chromeFor() });
  await wait();
  assert.equal(content2.style.getPropertyValue('--mm-widget-h'), '600px', 'restored on load');

  // The window shrinks below the saved height: the applied size is clamped...
  ctx2.innerHeight = 500; // max height becomes 500 - 24 = 476
  ctx2.fireResize();
  assert.equal(content2.style.getPropertyValue('--mm-widget-h'), '476px', 'clamped to the smaller viewport');
  // ...and growing the window back returns to the saved preference, not the clamped value.
  ctx2.innerHeight = 800;
  ctx2.fireResize();
  assert.equal(content2.style.getPropertyValue('--mm-widget-h'), '600px', 'the preference itself was never lost');
});

test('RESIZE-04: a meeting with no saved size ever gets no inline --mm-widget-w/-h (the CSS default keeps working)', async () => {
  const dom = fakeDom();
  const { content } = dom.mountContentDiv();
  const browser = createBrowser();
  load(dom, { chrome: browser.chromeFor() });
  await wait();
  assert.equal(content.style.getPropertyValue('--mm-widget-w'), '');
  assert.equal(content.style.getPropertyValue('--mm-widget-h'), '');
});
