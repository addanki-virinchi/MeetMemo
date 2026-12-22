// "More" menu in the meeting panel's header. content.js calls
// MEETMEMO_PANEL_MENU.render(React, items) where the header used to show a row of icon buttons
// (All meetings, Delete, Settings, Help). Since 2026-12-22 (F25) the header shows only the MM
// mark, this menu and the collapse arrow: Pause / Resume transcription and Privacy (the popover
// with "Notify in chat") are items here, like Open transcript (F20). A paused transcript still
// shows an orange "Paused" pill in the header. The Screenshot button is in the Ask box's + menu.
//
// items: [{ id, label, onClick, hidden?, danger?, icon?, external?, confirm? }]. The callbacks
// come from the bundle.
//   icon      key into ICONS; defaults to the item's id.
//   external  shows a "opens in a new tab" arrow; defaults to true for meetings/settings/behaviour/help.
//   confirm   text for a second, in-menu confirmation step (used for Delete) instead of the
//             page-blocking window.confirm(). The first choice arms the item; choosing it again runs it.
// Danger items are always listed last, under a divider, so they are never next to navigation.
// Classic content script, loaded with the other bridge scripts (manifest.json).
(() => {
  const byReact = new WeakMap(); // React instance -> Menu component

  // 24px stroke icons (outline style, matching the widget's tab icons).
  const ICONS = {
    meetings: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
    settings: 'M10.3 4.3c.4-1.8 3-1.8 3.4 0a1.7 1.7 0 0 0 2.6 1c1.5-.9 3.3.8 2.4 2.4a1.7 1.7 0 0 0 1 2.6c1.8.4 1.8 3 0 3.4a1.7 1.7 0 0 0-1 2.6c.9 1.5-.8 3.3-2.4 2.4a1.7 1.7 0 0 0-2.6 1c-.4 1.8-3 1.8-3.4 0a1.7 1.7 0 0 0-2.6-1c-1.5.9-3.3-.8-2.4-2.4a1.7 1.7 0 0 0-1-2.6c-1.8-.4-1.8-3 0-3.4a1.7 1.7 0 0 0 1-2.6c-.9-1.5.8-3.3 2.4-2.4a1.7 1.7 0 0 0 2.6-1zM9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
    // sliders: how Claude behaves (behaviour.html)
    behaviour: 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4',
    help: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M12 17v.01M12 13.5a1.5 1.5 0 0 1 1-1.5a2.6 2.6 0 1 0-3-4',
    delete: 'M4 7h16M10 11v6M14 11v6M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3',
    external: 'M7 17L17 7M8 7h9v9',
    // Pause / Resume transcription and the privacy popover moved here from the header (2026-12-22).
    pause: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M10 9v6M14 9v6',
    resume: 'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M10 8.5v7l5.5-3.5z',
    privacy: 'M12 3l7 3v5c0 4.5-3 8.3-7 10c-4-1.7-7-5.5-7-10V6zM9.5 12l1.8 1.8L15 10',
    transcript: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h4',
  };
  const EXTERNAL = new Set(['meetings', 'settings', 'behaviour', 'help', 'transcript']);

  function component(React) {
    if (byReact.has(React)) return byReact.get(React);
    const h = React.createElement;
    const icon = (name, className) => (ICONS[name] ? h('svg', {
      className, viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
    }, h('path', { d: ICONS[name] })) : null);

    function Menu({ items }) {
      const [open, setOpen] = React.useState(false);
      const [armed, setArmed] = React.useState(null); // id of a confirm item waiting for its second click
      const wrap = React.useRef(null);
      const trigger = React.useRef(null);
      const visible = items.filter((i) => i && !i.hidden);
      // Navigation first, destructive actions last, in their original order within each group.
      const ordered = [...visible.filter((i) => !i.danger), ...visible.filter((i) => i.danger)];

      const close = (refocus) => {
        setArmed(null);
        setOpen(false);
        if (refocus) trigger.current?.focus();
      };

      React.useEffect(() => {
        if (!open) return undefined;
        const onDown = (e) => { if (wrap.current && !e.composedPath().includes(wrap.current)) close(false); };
        document.addEventListener('pointerdown', onDown, true);
        wrap.current?.querySelector('[role="menuitem"]')?.focus();
        return () => document.removeEventListener('pointerdown', onDown, true);
      }, [open]);

      const onKeyDown = (e) => {
        if (!open) return;
        const all = [...(wrap.current?.querySelectorAll('[role="menuitem"]') || [])];
        const at = all.indexOf(document.activeElement);
        const go = (i) => { e.preventDefault(); all[(i + all.length) % all.length]?.focus(); };
        if (e.key === 'Escape') { e.stopPropagation(); close(true); }
        else if (e.key === 'ArrowDown') go(at + 1);
        else if (e.key === 'ArrowUp') go(at - 1);
        else if (e.key === 'Home') go(0);
        else if (e.key === 'End') go(all.length - 1);
        else if (e.key === 'Tab') close(false);
        else if (e.key.length === 1 && /\S/.test(e.key)) {
          // Type-ahead: jump to the next item whose label starts with the typed letter.
          const k = e.key.toLowerCase();
          for (let n = 1; n <= all.length; n += 1) {
            const el = all[(at + n) % all.length];
            if (el?.dataset.label?.toLowerCase().startsWith(k)) { e.preventDefault(); el.focus(); break; }
          }
        }
      };

      const choose = (item) => {
        if (item.confirm && armed !== item.id) { setArmed(item.id); return; }
        close(false);
        item.onClick?.();
      };

      const row = (item) => {
        const isArmed = armed === item.id;
        const external = item.external ?? EXTERNAL.has(item.id);
        return h('button', {
          key: item.id,
          type: 'button',
          role: 'menuitem',
          'data-label': item.label,
          className: ['mm-more-item', item.danger && 'danger', isArmed && 'is-armed'].filter(Boolean).join(' '),
          onClick: () => choose(item),
        },
        icon(item.icon || item.id, 'mm-more-icon'),
        h('span', { className: 'mm-more-text' },
          h('span', { className: 'mm-more-label' }, item.label),
          isArmed ? h('span', { className: 'mm-more-sub', role: 'status' }, item.confirm) : null),
        external ? icon('external', 'mm-more-ext') : null);
      };

      if (!ordered.length) return null;
      const firstDanger = ordered.findIndex((i) => i.danger);
      const rows = [];
      ordered.forEach((item, i) => {
        if (i === firstDanger && i > 0) rows.push(h('div', { key: `sep-${i}`, className: 'mm-more-sep', role: 'separator' }));
        rows.push(row(item));
      });

      return h('div', { className: 'mm-more', ref: wrap, onKeyDown },
        h('button', {
          type: 'button',
          ref: trigger,
          className: 'mm-more-btn',
          title: 'More options',
          'aria-label': 'More options',
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          onClick: () => (open ? close(false) : setOpen(true)),
        }, h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'currentColor', 'aria-hidden': 'true' },
          h('circle', { cx: 5, cy: 12, r: 1.9 }), h('circle', { cx: 12, cy: 12, r: 1.9 }), h('circle', { cx: 19, cy: 12, r: 1.9 }))),
        open ? h('div', { className: 'mm-more-menu', role: 'menu', 'aria-label': 'More options' }, ...rows) : null);
    }

    byReact.set(React, Menu);
    return Menu;
  }

  function render(React, items) {
    return React.createElement(component(React), { items: Array.isArray(items) ? items : [] });
  }

  self.MEETMEMO_PANEL_MENU = { render, ICONS };
})();
