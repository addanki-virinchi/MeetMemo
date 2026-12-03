// "More" menu in the meeting panel's header. content.js calls
// MEETMEMO_PANEL_MENU.render(React, items) where the header used to show a row of icon buttons
// (All meetings, Delete, Settings, Help), so the header keeps only the privacy shield, this menu
// and the collapse arrow. Pause/Resume and Open transcript stay in the bottom toolbar.
//
// items: [{ id, label, onClick, hidden?, danger? }]. The callbacks come from the bundle.
// Classic content script, loaded with the other bridge scripts (manifest.json).
(() => {
  const byReact = new WeakMap(); // React instance -> Menu component

  function component(React) {
    if (byReact.has(React)) return byReact.get(React);
    const h = React.createElement;

    function Menu({ items }) {
      const [open, setOpen] = React.useState(false);
      const wrap = React.useRef(null);
      const trigger = React.useRef(null);
      const visible = items.filter((i) => i && !i.hidden);

      React.useEffect(() => {
        if (!open) return undefined;
        const onDown = (e) => { if (wrap.current && !e.composedPath().includes(wrap.current)) setOpen(false); };
        document.addEventListener('pointerdown', onDown, true);
        wrap.current?.querySelector('[role="menuitem"]')?.focus();
        return () => document.removeEventListener('pointerdown', onDown, true);
      }, [open]);

      const onKeyDown = (e) => {
        if (!open) return;
        const all = [...(wrap.current?.querySelectorAll('[role="menuitem"]') || [])];
        const at = all.indexOf(document.activeElement);
        if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); trigger.current?.focus(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); all[(at + 1) % all.length]?.focus(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); all[(at - 1 + all.length) % all.length]?.focus(); }
        else if (e.key === 'Tab') setOpen(false);
      };

      if (!visible.length) return null;
      return h('div', { className: 'mm-more', ref: wrap, onKeyDown },
        h('button', {
          type: 'button',
          ref: trigger,
          className: 'mm-more-btn',
          title: 'More options',
          'aria-label': 'More options',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          onClick: () => setOpen(!open),
        }, h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'currentColor', 'aria-hidden': 'true' },
          h('circle', { cx: 5, cy: 12, r: 1.9 }), h('circle', { cx: 12, cy: 12, r: 1.9 }), h('circle', { cx: 19, cy: 12, r: 1.9 }))),
        open ? h('div', { className: 'mm-more-menu', role: 'menu', 'aria-label': 'More options' },
          ...visible.map((item) => h('button', {
            key: item.id,
            type: 'button',
            role: 'menuitem',
            className: item.danger ? 'mm-more-item danger' : 'mm-more-item',
            onClick: () => { setOpen(false); item.onClick?.(); },
          }, item.label))) : null);
    }

    byReact.set(React, Menu);
    return Menu;
  }

  function render(React, items) {
    return React.createElement(component(React), { items: Array.isArray(items) ? items : [] });
  }

  self.MEETMEMO_PANEL_MENU = { render };
})();
