// Internal bug tracker page (debug/bugs.html). Reads the bug list straight from
// chrome.storage.local and refreshes when it changes; every edit (manual report, status, notes,
// delete, import) goes to the service worker over the "meetmemo-bugs" port, because the worker
// is the only writer of the list (see debug/bug-tracker.js).
(() => {
  const B = self.MeetMemoBugs;
  const $ = (id) => document.getElementById(id);
  const buildEnabled = self.MEETMEMO_CONFIG?.internalBugTracker !== false;
  const version = (() => { try { return chrome.runtime.getManifest().version; } catch { return ''; } })();
  const STATUS_CLASS = { New: 's-new', 'Under Investigation': 's-investigating', Fixed: 's-fixed', Resolved: 's-resolved' };

  let bugs = [];
  let openId = decodeURIComponent(location.hash.slice(1)) || null;
  const drafts = new Map(); // bug id -> unsaved edits, survives re-renders
  let renderPending = false;

  // ------------------------------------------------------------------ worker channel

  let port = null;
  let seq = 0;
  const waiting = new Map();
  function rpc(op, args = {}) {
    return new Promise((resolve, reject) => {
      if (!port) {
        port = chrome.runtime.connect({ name: B.PORT_NAME });
        port.onMessage.addListener((m) => {
          const w = waiting.get(m?.reqId);
          if (!w) return;
          waiting.delete(m.reqId);
          clearTimeout(w.timer);
          if (m.ok) w.resolve(m.data); else w.reject(new Error(m.error || 'Failed'));
        });
        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          port = null;
          for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(new Error('The extension background restarted. Try again.')); }
          waiting.clear();
        });
      }
      const reqId = ++seq;
      const timer = setTimeout(() => { if (waiting.delete(reqId)) reject(new Error('No answer from the extension background.')); }, 15000);
      waiting.set(reqId, { resolve, reject, timer });
      try { port.postMessage({ reqId, op, args }); } catch (e) { waiting.delete(reqId); clearTimeout(timer); port = null; reject(e); }
    });
  }

  let flashTimer = null;
  function flash(text, kind = 'ok') {
    const el = $('flash');
    el.textContent = text;
    el.className = `notice ${kind}`;
    el.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 8000 : 3500);
  }

  // ------------------------------------------------------------------ helpers

  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('data-') || k.startsWith('aria-')) n.setAttribute(k, v);
      else n[k] = v;
    }
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const fmtTime = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '—');
  const fmtShort = (t) => (t ? new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  const platformName = (k) => B.PLATFORMS[k] || k || '—';
  const featureName = (k) => B.FEATURES[k] || k || '—';
  const statusDot = (s) => el('span', { class: `dot ${STATUS_CLASS[s] || 's-all'}`, 'aria-hidden': 'true' });

  function fillSelect(select, entries, first) {
    const opts = first ? [el('option', { value: '', text: first })] : [];
    for (const [v, label] of entries) opts.push(el('option', { value: v, text: label }));
    select.replaceChildren(...opts);
  }
  const statusEntries = () => B.STATUSES.map((s) => [s, s]);

  // ------------------------------------------------------------------ filtering

  function filters() {
    const day = (v, end) => (v ? new Date(`${v}T${end ? '23:59:59.999' : '00:00:00'}`).getTime() : null);
    return {
      q: $('f-search').value.trim().toLowerCase(),
      platform: $('f-platform').value,
      feature: $('f-feature').value,
      status: $('f-status').value,
      source: $('f-source').value,
      from: day($('f-from').value, false),
      to: day($('f-to').value, true),
      sort: $('f-sort').value,
    };
  }

  function shown() {
    const f = filters();
    const list = bugs.filter((b) => {
      if (f.platform && b.platform !== f.platform) return false;
      if (f.feature && b.feature !== f.feature) return false;
      if (f.status && b.status !== f.status) return false;
      if (f.source && b.source !== f.source) return false;
      // Any occurrence inside the range: first seen before its end, last seen after its start.
      if (f.from != null && (b.lastSeenAt || b.createdAt) < f.from) return false;
      if (f.to != null && b.createdAt > f.to) return false;
      if (f.q) {
        const hay = `${b.id} ${b.importedFrom || ''} ${b.description} ${b.error} ${b.notes} ${platformName(b.platform)} ${featureName(b.feature)}`.toLowerCase();
        if (!hay.includes(f.q)) return false;
      }
      return true;
    });
    const by = {
      last: (a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0),
      first: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
      count: (a, b) => (b.occurrences || 1) - (a.occurrences || 1) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0),
      id: (a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }),
    }[f.sort] || ((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    return list.sort(by);
  }

  // ------------------------------------------------------------------ rendering

  function renderStats() {
    const current = $('f-status').value;
    const tile = (label, n, status) => el('button', {
      type: 'button', class: 'stat', 'aria-pressed': String(current === status),
      onclick: () => { $('f-status').value = current === status ? '' : status; render(); },
    }, el('span', { class: 'n', text: String(n) }), el('span', { class: 'l' }, statusDot(status), label));
    $('stats').replaceChildren(
      tile('All bugs', bugs.length, ''),
      ...B.STATUSES.map((s) => tile(s, bugs.filter((b) => b.status === s).length, s)),
    );
  }

  function renderRecurring() {
    const top = bugs.filter((b) => (b.occurrences || 1) > 1 && b.status !== 'Resolved')
      .sort((a, b) => b.occurrences - a.occurrences).slice(0, 5);
    $('recurring-card').hidden = !top.length;
    $('recurring').replaceChildren(...top.map((b) => el('li', {},
      el('button', { type: 'button', text: `${b.id} · ${b.description}`, onclick: () => openBug(b.id) }),
      el('span', { class: 'meta', text: ` — ${b.occurrences}× · ${featureName(b.feature)} · ${platformName(b.platform)}${b.regressions ? ` · reopened ${b.regressions}×` : ''}` }),
    )));
  }

  function row(b) {
    const tr = el('tr', { class: 'bug', tabIndex: 0, 'aria-expanded': String(openId === b.id), 'data-id': b.id });
    tr.addEventListener('click', () => openBug(openId === b.id ? null : b.id));
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tr.click(); } });
    const desc = el('td', { class: 'desc' }, b.description,
      b.source === 'manual' ? el('span', { class: 'tag manual', text: 'manual' }) : null,
      b.regressions ? el('span', { class: 'tag regressed', text: 'reopened' }) : null,
      b.error && !b.error.includes(b.description) ? el('span', { class: 'err', text: b.error.split('\n')[0], title: b.error }) : null);
    tr.append(
      el('td', { class: 'id', text: b.id }),
      el('td', { class: 'when', text: fmtShort(b.lastSeenAt), title: `First seen ${fmtTime(b.createdAt)}\nLast seen ${fmtTime(b.lastSeenAt)}` }),
      el('td', { class: 'plat', text: platformName(b.platform) }),
      el('td', { class: 'feat', text: featureName(b.feature) }),
      desc,
      el('td', { class: 'num', text: String(b.occurrences || 1) }),
      el('td', {}, el('span', { class: 'status' }, statusDot(b.status), b.status)),
    );
    return tr;
  }

  function detail(b) {
    const frag = $('detail-tpl').content.cloneNode(true);
    const tr = frag.querySelector('tr');
    const q = (sel) => tr.querySelector(sel);
    const facts = {
      id: b.importedFrom ? `${b.id} (imported, was ${b.importedFrom})` : b.id,
      createdAt: fmtTime(b.createdAt),
      lastSeenAt: fmtTime(b.lastSeenAt),
      occurrences: `${b.occurrences || 1}${b.regressions ? ` · reopened ${b.regressions}×` : ''}`,
      source: b.source === 'manual' ? 'Reported manually' : 'Captured automatically',
      where: [b.context?.where, b.context?.url].filter(Boolean).join(' · ') || '—',
    };
    for (const [k, v] of Object.entries(facts)) q(`[data-f="${k}"]`).textContent = v;
    q('[data-f="history"]').replaceChildren(...(b.history || []).slice().reverse().map((h) =>
      el('li', {}, el('time', { text: fmtShort(h.at) }), ` ${h.note || h.status}`)));

    fillSelect(q('[data-e="status"]'), statusEntries());
    fillSelect(q('[data-e="platform"]'), Object.entries(B.PLATFORMS));
    fillSelect(q('[data-e="feature"]'), Object.entries(B.FEATURES));
    const fields = [...tr.querySelectorAll('[data-e]')];
    const draft = drafts.get(b.id) || {};
    for (const f of fields) {
      const k = f.dataset.e;
      f.value = k in draft ? draft[k] : (b[k] ?? '');
      f.disabled = !buildEnabled;
      f.addEventListener('input', () => {
        const d = drafts.get(b.id) || {};
        d[k] = f.value;
        drafts.set(b.id, d);
      });
    }
    if (b.logs && (draft.logs != null || !b.logs.includes('\n') || b.logs.length < 400)) q('details.logs').open = true;

    const save = q('[data-a="save"]');
    const del = q('[data-a="delete"]');
    save.hidden = !buildEnabled;
    del.hidden = !buildEnabled;
    save.addEventListener('click', async () => {
      const patch = drafts.get(b.id);
      if (!patch) { flash('Nothing changed.', 'warn'); return; }
      save.disabled = true;
      try {
        await rpc('update', { id: b.id, patch });
        drafts.delete(b.id);
        flash(`${b.id} saved.`);
      } catch (e) {
        flash(`Couldn't save ${b.id}: ${e.message}`, 'error');
      } finally {
        save.disabled = false;
      }
    });
    q('[data-a="copy"]').addEventListener('click', () => copy(toMarkdown([b], { single: true }), `${b.id} copied as Markdown.`));
    del.addEventListener('click', async () => {
      if (!confirm(`Delete ${b.id}? This can't be undone.`)) return;
      try {
        await rpc('remove', { ids: [b.id] });
        drafts.delete(b.id);
        openBug(null);
        flash(`${b.id} deleted.`);
      } catch (e) {
        flash(`Couldn't delete ${b.id}: ${e.message}`, 'error');
      }
    });
    return tr;
  }

  function render() {
    // Don't rebuild under someone who is typing in an open bug; catch up when they leave it.
    const active = document.activeElement;
    if (active?.matches?.('.detail input, .detail textarea, .detail select')) { renderPending = true; return; }
    renderPending = false;

    renderStats();
    renderRecurring();
    const list = shown();
    const rows = [];
    for (const b of list) {
      rows.push(row(b));
      if (b.id === openId) rows.push(detail(b));
    }
    $('rows').replaceChildren(...rows);
    $('bugs').querySelector('thead').hidden = !list.length;
    $('empty').hidden = !!list.length;
    $('empty-text').textContent = bugs.length
      ? 'No bug matches these filters.'
      : 'Nothing has been recorded yet. Errors appear here automatically as you use MeetMemo; use “Report a bug” for anything it misses.';
    $('count').textContent = list.length === bugs.length
      ? `${bugs.length} bug${bugs.length === 1 ? '' : 's'}`
      : `Showing ${list.length} of ${bugs.length} bugs`;
    $('clear-shown').hidden = !buildEnabled || !list.length;
  }

  function openBug(id) {
    openId = id;
    history.replaceState(null, '', id ? `#${encodeURIComponent(id)}` : location.pathname);
    if (id && !shown().some((b) => b.id === id)) resetFilters(false); // make sure it is visible
    render();
    if (id) document.querySelector(`tr.bug[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  function resetFilters(rerender = true) {
    for (const id of ['f-search', 'f-platform', 'f-feature', 'f-status', 'f-source', 'f-from', 'f-to']) $(id).value = '';
    if (rerender) render();
  }

  document.addEventListener('focusout', () => {
    // Runs before focus lands elsewhere; check on the next tick.
    setTimeout(() => { if (renderPending) render(); }, 0);
  });

  // ------------------------------------------------------------------ export / share

  function fence(text) {
    const longest = Math.max(2, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
    const f = '`'.repeat(longest + 1);
    return `${f}text\n${text}\n${f}`;
  }

  function toMarkdown(list, { single = false } = {}) {
    const out = [];
    if (!single) {
      const count = (s) => list.filter((b) => b.status === s).length;
      out.push('# MeetMemo bug report', '');
      out.push(`Exported ${new Date().toISOString()} · extension ${version || 'unknown'} · ${list.length} bug${list.length === 1 ? '' : 's'}`, '');
      out.push('| Status | Bugs |', '| --- | --- |', ...B.STATUSES.map((s) => `| ${s} | ${count(s)} |`), '');
      const recurring = list.filter((b) => (b.occurrences || 1) > 1).sort((a, b) => b.occurrences - a.occurrences).slice(0, 10);
      if (recurring.length) {
        out.push('## Recurring problems', '');
        for (const b of recurring) out.push(`- **${b.id}** ${b.description} — ${b.occurrences}× (${featureName(b.feature)}, ${platformName(b.platform)})${b.regressions ? `, reopened ${b.regressions}×` : ''}`);
        out.push('');
      }
    }
    for (const b of list) {
      out.push(`${single ? '#' : '##'} ${b.id} · ${b.description}`, '');
      out.push(`- **Status:** ${b.status}`);
      out.push(`- **Platform:** ${platformName(b.platform)}`);
      out.push(`- **Affected feature:** ${featureName(b.feature)}`);
      out.push(`- **First seen:** ${new Date(b.createdAt).toISOString()} · **Last seen:** ${new Date(b.lastSeenAt || b.createdAt).toISOString()}`);
      out.push(`- **Occurrences:** ${b.occurrences || 1}${b.regressions ? ` (reopened ${b.regressions}× after a fix)` : ''}`);
      out.push(`- **Source:** ${b.source === 'manual' ? 'reported manually' : 'captured automatically'}${b.context?.where ? ` · ${b.context.where}` : ''}${b.context?.url ? ` · ${b.context.url}` : ''}${b.importedFrom ? ` · imported (was ${b.importedFrom})` : ''}`);
      out.push('');
      if (b.error) out.push('**Error details**', '', fence(b.error), '');
      if (b.notes) out.push('**Additional notes**', '', b.notes, '');
      if (b.logs) out.push('**Diagnostic logs**', '', fence(b.logs), '');
      if (b.history?.length) out.push('**History**', '', ...b.history.map((h) => `- ${new Date(h.at).toISOString()} — ${h.note || h.status}`), '');
    }
    return out.join('\n');
  }

  function toCsv(list) {
    const cols = [
      ['Bug ID', (b) => b.id], ['First seen', (b) => new Date(b.createdAt).toISOString()],
      ['Last seen', (b) => new Date(b.lastSeenAt || b.createdAt).toISOString()], ['Occurrences', (b) => b.occurrences || 1],
      ['Reopened', (b) => b.regressions || 0], ['Platform', (b) => platformName(b.platform)], ['Affected feature', (b) => featureName(b.feature)],
      ['Status', (b) => b.status], ['Source', (b) => b.source], ['Short description', (b) => b.description],
      ['Error details', (b) => b.error], ['Additional notes', (b) => b.notes], ['Where', (b) => [b.context?.where, b.context?.url].filter(Boolean).join(' ')],
      ['Diagnostic logs', (b) => b.logs],
    ];
    // Leading = + - @ would run as a formula in spreadsheet apps.
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
    return [cols.map(([h]) => cell(h)).join(','), ...list.map((b) => cols.map(([, f]) => cell(f(b))).join(','))].join('\r\n');
  }

  function download(name, type, text) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  async function copy(text, done) {
    try { await navigator.clipboard.writeText(text); flash(done); } catch (e) { flash(`Couldn't copy: ${e.message}`, 'error'); }
  }

  function exportAs(kind) {
    const list = shown();
    if (!list.length) { flash('No bugs to export with these filters.', 'warn'); return; }
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const what = `${list.length} bug${list.length === 1 ? '' : 's'}${list.length < bugs.length ? ' (current filters)' : ''}`;
    if (kind === 'md') download(`meetmemo-bugs-${stamp}.md`, 'text/markdown', toMarkdown(list));
    else if (kind === 'csv') download(`meetmemo-bugs-${stamp}.csv`, 'text/csv', `﻿${toCsv(list)}`);
    else if (kind === 'json') download(`meetmemo-bugs-${stamp}.json`, 'application/json', JSON.stringify({ format: 'meetmemo-bugs', version: 1, exportedAt: new Date().toISOString(), extensionVersion: version, bugs: list }, null, 2));
    else if (kind === 'copy') return copy(toMarkdown(list), `Copied ${what} as Markdown.`);
    flash(`Exported ${what}.`);
  }

  // ------------------------------------------------------------------ wiring

  function init() {
    $('version').textContent = version ? `v${version}` : '';
    fillSelect($('f-platform'), Object.entries(B.PLATFORMS), 'All platforms');
    fillSelect($('f-feature'), Object.entries(B.FEATURES), 'All features');
    fillSelect($('f-status'), statusEntries(), 'All statuses');
    for (const id of ['f-search', 'f-platform', 'f-feature', 'f-status', 'f-source', 'f-from', 'f-to', 'f-sort']) {
      $(id).addEventListener(id === 'f-search' ? 'input' : 'change', render);
    }
    $('f-reset').addEventListener('click', () => resetFilters());

    if (!buildEnabled) {
      $('disabled-notice').hidden = false;
      for (const id of ['new-bug', 'import']) $(id).hidden = true;
    }

    // Export menu
    const menu = $('export-menu');
    const setMenu = (open) => { menu.hidden = !open; $('export-btn').setAttribute('aria-expanded', String(open)); };
    $('export-btn').addEventListener('click', (e) => { e.stopPropagation(); setMenu(menu.hidden); });
    menu.addEventListener('click', (e) => { const k = e.target.closest('[data-export]')?.dataset.export; if (k) { setMenu(false); exportAs(k); } });
    document.addEventListener('click', () => setMenu(false));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });

    // Import
    $('import').addEventListener('click', () => $('import-file').click());
    $('import-file').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        const list = Array.isArray(data) ? data : data?.bugs;
        if (!Array.isArray(list)) throw new Error('This is not a MeetMemo bug export.');
        const added = await rpc('import', { bugs: list });
        flash(added ? `Imported ${added} bug${added === 1 ? '' : 's'}.` : 'Nothing new to import: every bug in that file is already here.', added ? 'ok' : 'warn');
      } catch (err) {
        flash(`Couldn't import ${file.name}: ${err.message}`, 'error');
      }
    });

    // Delete everything currently shown
    $('clear-shown').addEventListener('click', async () => {
      const list = shown();
      const all = list.length === bugs.length;
      if (!confirm(all ? `Delete all ${list.length} bugs? This can't be undone.` : `Delete the ${list.length} bugs shown with these filters? This can't be undone.`)) return;
      try {
        if (all) await rpc('clear'); else await rpc('remove', { ids: list.map((b) => b.id) });
        flash(`Deleted ${list.length} bug${list.length === 1 ? '' : 's'}.`);
      } catch (err) {
        flash(`Couldn't delete: ${err.message}`, 'error');
      }
    });

    // Manual report
    const dlg = $('new-dialog');
    const form = $('new-form');
    fillSelect(form.elements.status, statusEntries());
    fillSelect(form.elements.platform, Object.entries(B.PLATFORMS));
    fillSelect(form.elements.feature, Object.entries(B.FEATURES));
    $('new-bug').addEventListener('click', () => {
      form.reset();
      const d = new Date();
      d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
      form.elements.occurredAt.value = d.toISOString().slice(0, 16);
      form.elements.platform.value = 'googlemeet';
      form.elements.feature.value = 'transcription';
      dlg.showModal();
      form.elements.description.focus();
    });
    $('new-cancel').addEventListener('click', () => dlg.close());
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(form));
      const submit = form.querySelector('[type="submit"]');
      submit.disabled = true;
      try {
        const bug = await rpc('add', { bug: { ...v, occurredAt: new Date(v.occurredAt).getTime() } });
        dlg.close();
        flash(`${bug.id} added.`);
        openBug(bug.id);
      } catch (err) {
        flash(`Couldn't add the bug: ${err.message}`, 'error');
      } finally {
        submit.disabled = false;
      }
    });

    // Data
    const load = async () => {
      const db = (await chrome.storage.local.get(B.KEY))[B.KEY];
      bugs = Array.isArray(db?.bugs) ? db.bugs : [];
      if (openId && !bugs.some((b) => b.id === openId)) openId = null;
      render();
    };
    chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && B.KEY in changes) load(); });
    load().then(() => { if (openId) openBug(openId); });
  }

  init();
})();
