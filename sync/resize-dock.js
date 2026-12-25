// Panel resize (v3 spec, Tasks 1-2) — content-script side (classic; loaded last, after
// sync/cards-dock.js). Two drag handles on the bundled panel's own box (#MeetMemo-content-div
// .mm-widget-inner): a bottom edge to resize height, a left edge to resize width (so dragging it
// left reveals more of a shared screen without moving the panel itself, which still sits on the
// right in the default layout).
//
// No content.js edit: ui/widget-theme.css already keys every panel size off two custom
// properties, --mm-widget-h and --mm-widget-w, defined on #MeetMemo-content-div. This script only
// ever sets those two properties (inline style, so it always wins over the stylesheet) and leaves
// the bundle, its header drag (react-draggable) and its collapse button untouched.
//
// Persistence: chosen width/height are saved to chrome.storage.local under meetmemo_prefs
// (panelW/panelH), merged with whatever else lives there (the model pickers, screen prefs, ...),
// so a size holds across tab switches and reloads but never clobbers another feature's prefs.
//
// Clamping happens on every apply (drag, restore and window resize alike) against the CURRENT
// viewport, while the user's chosen size (prefW/prefH) is kept as-is: shrinking the browser window
// and growing it back returns the panel to the size the user picked, not a smaller one it was
// squeezed to in between.
(() => {
  const MIN_W = 300;
  const MIN_H = 320;
  const MARGIN_W = 16; // must match ui/widget-theme.css's own max-width margin
  const MARGIN_H = 24; // must match ui/widget-theme.css's own --mm-widget-h margin
  const DEFAULT_W = 360;
  const DEFAULT_H = 540;
  const PREFS_KEY = 'meetmemo_prefs';
  const INNER_SEL = '.mm-widget-inner';
  const ROOT_ID = 'MeetMemo-content-div';

  const vw = () => (typeof innerWidth === 'number' ? innerWidth : 1280);
  const vh = () => (typeof innerHeight === 'number' ? innerHeight : 800);
  const maxW = () => Math.max(MIN_W, vw() - MARGIN_W);
  const maxH = () => Math.max(MIN_H, vh() - MARGIN_H);
  const clampW = (w) => Math.min(Math.max(Math.round(w), MIN_W), maxW());
  const clampH = (h) => Math.min(Math.max(Math.round(h), MIN_H), maxH());
  // The size dragging starts from when there is no saved preference yet: the CSS default.
  const effectiveW = () => (prefW != null ? prefW : DEFAULT_W);
  const effectiveH = () => (prefH != null ? prefH : Math.min(DEFAULT_H, vh() - MARGIN_H));

  let prefW = null; // the user's chosen size in px, or null = follow the CSS default
  let prefH = null;
  let root = null; // #MeetMemo-content-div: the element carrying the two custom properties
  let restored = false;
  let saveTimer = null;

  function apply() {
    if (!root) return;
    root.style.setProperty('--mm-widget-w', prefW == null ? '' : `${clampW(prefW)}px`);
    root.style.setProperty('--mm-widget-h', prefH == null ? '' : `${clampH(prefH)}px`);
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        chrome.storage.local.get(PREFS_KEY).then((r) => {
          const prefs = { ...(r[PREFS_KEY] || {}) };
          if (prefW != null) prefs.panelW = Math.round(prefW); else delete prefs.panelW;
          if (prefH != null) prefs.panelH = Math.round(prefH); else delete prefs.panelH;
          chrome.storage.local.set({ [PREFS_KEY]: prefs }).catch(() => {});
        }, () => {});
      } catch { /* extension reloaded */ }
    }, 400);
  }

  function restore() {
    if (restored) return;
    restored = true;
    try {
      chrome.storage.local.get(PREFS_KEY).then((r) => {
        const p = r[PREFS_KEY] || {};
        if (typeof p.panelW === 'number') prefW = p.panelW;
        if (typeof p.panelH === 'number') prefH = p.panelH;
        apply();
      }, () => {});
    } catch { /* extension reloaded */ }
  }

  // One drag handle. `axis` is 'w' (left edge, width) or 'h' (bottom edge, height).
  function drag(handle, axis) {
    let active = false;
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;
    const move = (ev) => {
      if (!active) return;
      if (axis === 'w') prefW = clampW(startW - (ev.clientX - startX)); // left edge: drag left to grow
      else prefH = clampH(startH + (ev.clientY - startY));
      apply();
    };
    const up = () => {
      if (!active) return;
      active = false;
      try { document.removeEventListener('pointermove', move); } catch { /* ignore */ }
      try { document.removeEventListener('pointerup', up); } catch { /* ignore */ }
      try { document.body.style.userSelect = ''; } catch { /* ignore */ }
      save();
    };
    handle.addEventListener('pointerdown', (e) => {
      if (e.button != null && e.button !== 0) return;
      e.preventDefault?.();
      e.stopPropagation?.(); // never let the header's own drag handler see this as a drag start
      active = true;
      startX = e.clientX;
      startY = e.clientY;
      startW = effectiveW();
      startH = effectiveH();
      try { handle.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
      try { document.body.style.userSelect = 'none'; } catch { /* ignore */ }
      try { document.addEventListener('pointermove', move); } catch { /* ignore */ }
      try { document.addEventListener('pointerup', up); } catch { /* ignore */ }
    });
  }

  function mount(inner) {
    if (inner.querySelector('.mm-resize-h')) return;
    const h = document.createElement('div');
    h.className = 'mm-resize-h';
    h.setAttribute('aria-hidden', 'true');
    h.title = 'Drag to resize height';
    const w = document.createElement('div');
    w.className = 'mm-resize-w';
    w.setAttribute('aria-hidden', 'true');
    w.title = 'Drag to resize width';
    inner.append(h, w);
    drag(h, 'h');
    drag(w, 'w');
  }

  function scan() {
    const content = document.getElementById(ROOT_ID);
    if (!content) return;
    if (root !== content) { root = content; restored = false; restore(); }
    const inner = content.querySelector ? content.querySelector(INNER_SEL) : null;
    if (inner) mount(inner);
    apply();
  }

  let scanTimer = null;
  const schedule = () => { if (!scanTimer) scanTimer = setTimeout(() => { scanTimer = null; scan(); }, 150); };

  function start() {
    try { new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true }); } catch { /* fake DOM in tests */ }
    schedule();
    try { addEventListener('resize', apply); } catch { /* fake DOM in tests */ }
  }

  if (document.documentElement) start();
  else document.addEventListener('readystatechange', start, { once: true });
})();
