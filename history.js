// Transcription history: every meeting saved to the signed-in account, grouped by day, one line
// each (F35); a button opens the first lines of its transcript under it. Read-only except for Delete (with confirmation).
// A download is a ZIP of Transcript.txt and Claude.txt: one meeting from its ⋯ menu, or every meeting
// in the account at once (Export all). Files are built on this device; nothing else is sent.
//
// Follows the local session like the other pages: on sign-out or an account switch the list is
// cleared and in-flight loads are discarded (each load carries the generation it started in).
import { settings, createAuthProvider, createClient } from './extension-auth/index.js';
import { readDocument, mimeFor } from './ui/docText.js';

const F = self.MeetMemoFormat;
const auth = createAuthProvider();
const api = createClient(auth);
const $ = (id) => document.getElementById(id);

const PREVIEW_LINES = 4;
const NAME_LINES = 40; // read per meeting for the people in it, its first lines and the search
const PREVIEW_CONCURRENCY = 4;

let currentUser = null;
let gen = 0;
let cursor = null;
let meetings = []; // { m, heading, created, updated, previewText, card }
let previewQueue = [];
let previewActive = 0;
// Opened from a meeting's Claude tab (history.html?meeting=<id>): uploads can be kept to that
// meeting. Documents for one meeting are used only in it (and deleted with it).
const scopeMeeting = (() => {
  const id = new URLSearchParams(globalThis.location?.search || '').get('meeting');
  return id && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
})();

function show(view) {
  for (const v of ['loading', 'signed-out', 'empty', 'list']) $(`view-${v}`).hidden = v !== view;
  $('search-wrap').hidden = view !== 'list';
}

function setError(msg) {
  $('error').textContent = msg || '';
  $('error').hidden = !msg;
}

function friendly(e) {
  if (e instanceof TypeError || e?.name === 'TimeoutError') return `Can't reach the MeetMemo server (${settings.apiBaseUrl}).`;
  if (e?.status >= 500) return 'The server hit an error loading your meetings. Try again in a moment.';
  return e?.message || 'Something went wrong.';
}

const svg = (paths) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = paths; // static markup only, never user data
  return s;
};
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const transcriptUrl = (id) => `transcript.html?id=${encodeURIComponent(id)}`;

// Who spoke, without the user: the title of a meeting that has no title of its own. "Only you" is
// said only when every line of the meeting was looked at.
const words = (s) => String(s || '').replace(/\s*[([][^)\]]*[)\]]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
function isUser(speaker) {
  const a = words(speaker);
  if (a.length === 1 && ['you', 'me'].includes(a[0])) return true;
  const b = words(currentUser?.displayName);
  if (!a.length || !b.length || a[0] !== b[0]) return false;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.every((w) => long.includes(w));
}
const isNobody = (speaker) => /^(unknown( speaker)?|speaker( \d+)?|participant|guest)?$/i.test(String(speaker || '').trim());
function peopleTitle(segments, complete) {
  const names = [...new Set(segments.map((s) => String(s.speaker || '').trim()).filter((n) => !isNobody(n)))];
  const others = names.filter((n) => !isUser(n));
  if (others.length) return others.slice(0, 3).join(', ') + (others.length > 3 ? ` +${others.length - 3}` : '');
  return names.length && complete ? 'Only you' : '';
}

// "1:01 – 1:54 PM": the half of the day is said once when both ends share it.
function timeRange(from, to) {
  const a = F.time(from);
  const b = F.time(to);
  const half = /\s?([AP]M)$/i;
  return `${half.test(a) && a.match(half)[1] === b.match(half)?.[1] ? a.replace(half, '') : a} – ${b}`;
}

// The ⋯ menu that is open, if any: one at a time, closed by Escape or a click elsewhere.
let openMenu = null;
function closeMenu(focus = false) {
  if (!openMenu) return;
  const { menu, button } = openMenu;
  openMenu = null;
  menu.hidden = true;
  button.setAttribute('aria-expanded', 'false');
  if (focus) button.focus?.();
}
document.addEventListener('click', (e) => { if (openMenu && !openMenu.wrap.contains(e.target)) closeMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(true); });

// One line per meeting (F35): who, where, when, how long. The transcript opens under it.
function buildCard(item) {
  const { m, heading, created, updated } = item;
  const card = el('article', 'card meeting-row');

  const link = el('a');
  link.href = transcriptUrl(m.id);
  const h3 = el('h3');
  h3.append(link);
  const head = el('div', 'head');
  head.append(el('span', 'dot'), h3, el('small', '', heading.platform));
  item.link = link;
  nameCard(item);

  const lasted = created && updated && updated - created > 60000;
  const when = el('span', 'meta', !created ? '' : lasted ? timeRange(created, updated) : F.time(created));
  when.title = F.longDate(created);
  const long = el('span', 'meta', lasted ? F.duration(updated - created) : '');

  const actions = el('div', 'actions');
  const open = el('button', 'btn small expand', 'Transcript');
  open.type = 'button';
  open.setAttribute('aria-expanded', 'false');
  open.append(svg('<path d="m6 9 6 6 6-6"/>'));
  open.addEventListener('click', () => toggleTranscript(item));
  const askAi = el('a', 'btn small ghost', 'Ask');
  askAi.href = `${transcriptUrl(m.id)}&ask=1`;
  askAi.title = 'Ask questions about this meeting';
  const recap = el('a', 'btn small ghost', 'Recap');
  recap.href = `${transcriptUrl(m.id)}&recap=1`;
  recap.title = 'Summary, decisions, action items and open questions, written by Claude and editable';

  const wrap = el('div', 'more-wrap');
  const more = el('button', 'btn small ghost');
  more.type = 'button';
  more.title = 'More';
  more.setAttribute('aria-label', 'Download or delete this meeting');
  more.setAttribute('aria-expanded', 'false');
  more.append(svg('<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>'));
  const menu = el('div', 'more-menu');
  menu.hidden = true;
  const dl = el('button', '', 'Download');
  dl.type = 'button';
  dl.title = 'Download the transcript and Claude answers (ZIP)';
  dl.addEventListener('click', () => { closeMenu(); return downloadMeeting(item, dl); });
  const del = el('button', 'danger', 'Delete');
  del.type = 'button';
  del.title = 'Delete this meeting and its transcript';
  del.addEventListener('click', () => { closeMenu(); return removeMeeting(item, del); });
  menu.append(dl, del);
  more.addEventListener('click', () => {
    const again = openMenu?.menu === menu;
    closeMenu();
    if (again) return;
    menu.hidden = false;
    more.setAttribute('aria-expanded', 'true');
    openMenu = { menu, button: more, wrap };
  });
  wrap.append(more, menu);
  actions.append(open, askAi, recap);
  // What Claude cost for this meeting, on the button; the breakdown opens under the row.
  // Without a count, a dash of the same width keeps the rows' columns in line.
  if (m.aiUsage) actions.append(costButton(item));
  else {
    const none = el('span', 'meta cost', '–');
    none.title = 'No AI cost was recorded for this meeting';
    actions.append(none);
  }
  actions.append(wrap);

  const preview = el('div', 'full');
  preview.hidden = true;
  card.append(head, when, long, actions, preview);
  if (item.cost) card.append(item.cost);
  item.card = card;
  item.open = open;
  item.preview = preview;
  return card;
}

function costButton(item) {
  const usage = item.m.aiUsage;
  const button = el('button', 'btn small ghost cost', F.usageLabel(usage));
  button.type = 'button';
  button.title = 'API cost and tokens for this meeting';
  button.setAttribute('aria-expanded', 'false');
  const { total, tokens, rows } = F.usageDetail(usage);
  const table = el('table', 'cost-table');
  table.append(...[...rows, ['Total', total]].map(([name, amount], i) => {
    const tr = el('tr', i === rows.length ? 'total' : '');
    tr.append(el('td', '', name), el('td', '', amount));
    return tr;
  }));
  const panel = el('div', 'full');
  panel.hidden = true;
  panel.append(table, el('div', 'foot', `${tokens}. Estimated from token counts; use before cost tracking began is not included.`));
  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-expanded', String(!panel.hidden));
  });
  item.cost = panel;
  return button;
}

// The meeting's own title, else the people in it, else its code.
function nameCard(item) {
  const { heading } = item;
  item.name = heading.isCustom ? heading.title : item.people || heading.title;
  item.link.textContent = item.name;
  item.link.title = [item.name, heading.code].filter((x, i, a) => x && a.indexOf(x) === i).join(' · ');
}

function toggleTranscript(item) {
  const show = item.preview.hidden;
  item.preview.hidden = !show;
  item.card.className = `card meeting-row${show ? ' open' : ''}`;
  item.open.setAttribute('aria-expanded', String(show));
  if (!show) return;
  renderPreview(item);
  countLines(item);
}

function renderPreview(item) {
  const box = item.preview;
  const lines = (item.lines || []).slice(0, PREVIEW_LINES);
  if (!lines.length) {
    box.replaceChildren(el('span', 'none', item.failed ? 'Preview unavailable. Open the transcript to read it.'
      : item.lines ? 'No transcript lines were saved for this meeting.' : 'Loading…'));
    if (!item.failed) return;
  } else {
    box.replaceChildren(...lines.map((s) => {
      const p = el('p');
      p.append(el('span', 'who', s.speaker || 'Unknown speaker'), s.text);
      return p;
    }));
  }
  const foot = el('div', 'foot');
  const n = item.count;
  foot.append(el('span', '', !lines.length ? '' : n > lines.length ? `Showing ${lines.length} of ${n.toLocaleString()} lines` : n ? '' : `Showing the first ${lines.length} lines`));
  const page = el('a', 'btn small ghost', 'Open full page');
  page.href = transcriptUrl(item.m.id);
  foot.append(page);
  box.append(foot);
}

// How many lines the meeting has: read once, the first time its transcript is opened.
async function countLines(item) {
  if (item.count !== undefined || item.counting || !currentUser) return;
  const myGen = gen;
  item.counting = true;
  try {
    const { items, complete } = await api.listAllSegments(item.m.id, { expectUid: currentUser.uid });
    if (myGen !== gen || !complete) return;
    item.count = spoken(items).length;
    if (!item.preview.hidden) renderPreview(item);
  } catch { /* the lines are shown without a total */ } finally { item.counting = false; }
}

const spoken = (segments) => segments.filter((s) => String(s.text || '').trim());

// The first lines are in: they name the row, make it searchable and fill its preview.
function gotLines(item, segments, complete) {
  item.lines = spoken(segments);
  if (complete) item.count = item.lines.length;
  item.people = peopleTitle(item.lines, complete);
  item.previewText = item.lines.map((s) => `${s.speaker || ''} ${s.text}`).join(' ').toLowerCase();
  nameCard(item);
  if (!item.preview.hidden) renderPreview(item);
  applySearch();
}

function queuePreview(item) {
  previewQueue.push(item);
  pumpPreviews();
}

function pumpPreviews() {
  while (previewActive < PREVIEW_CONCURRENCY && previewQueue.length) {
    const item = previewQueue.shift();
    const myGen = gen;
    const user = currentUser;
    if (!user) return;
    previewActive += 1;
    api.listSegmentsPage(item.m.id, { limit: NAME_LINES, expectUid: user.uid })
      .then((r) => { if (myGen === gen) gotLines(item, r.items || [], !r.next); })
      .catch(() => {
        if (myGen !== gen) return;
        item.failed = true;
        if (!item.preview.hidden) renderPreview(item);
      })
      .finally(() => { previewActive -= 1; pumpPreviews(); });
  }
}

function render() {
  const groups = new Map();
  for (const item of meetings) {
    const label = F.dayLabel(item.created);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(item);
  }
  const frag = document.createDocumentFragment();
  for (const [label, items] of groups) {
    const section = el('section', 'day-group');
    section.append(el('h2', 'day-label', label));
    const list = el('div', 'meeting-list');
    for (const item of items) list.append(item.card || buildCard(item));
    section.append(list);
    section.groupItems = items; // used by search filtering
    frag.append(section);
  }
  $('groups').replaceChildren(frag);
  $('count-line').textContent = `${meetings.length} meeting${meetings.length === 1 ? '' : 's'}${cursor ? ' loaded' : ''}`;
  show(meetings.length ? 'list' : 'empty');
  applySearch();
}

function applySearch() {
  const q = $('search').value.trim().toLowerCase();
  let visible = 0;
  for (const section of $('groups').children) {
    let any = false;
    for (const item of section.groupItems || []) {
      const hay = `${item.heading.title} ${item.heading.code} ${item.m.title || ''} ${item.previewText || ''}`.toLowerCase();
      const match = !q || hay.includes(q);
      item.card.hidden = !match;
      if (match) { any = true; visible += 1; }
    }
    section.hidden = !any;
  }
  $('no-results').hidden = !q || visible > 0;
}

async function load({ more = false } = {}) {
  const myGen = gen;
  const user = currentUser;
  if (!user) return;
  setError(null);
  $('more').disabled = true;
  try {
    const { items, next } = await api.listMeetings(more ? cursor : undefined, { expectUid: user.uid });
    if (myGen !== gen) return;
    $('backend-warning').hidden = true;
    cursor = next;
    const fresh = items.map((m) => ({ m, heading: F.meetingHeading(m), created: F.toDate(m.createdAt), updated: F.toDate(m.updatedAt) }));
    meetings = more ? meetings.concat(fresh) : fresh;
    render();
    fresh.forEach(queuePreview);
    $('more').hidden = !cursor;
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    if (e instanceof TypeError || e?.name === 'TimeoutError') {
      $('backend-warning').hidden = false;
      setTimeout(() => { if (myGen === gen) load({ more }); }, 15000);
    }
    setError(`Couldn't load meetings. ${friendly(e)}`);
    if (!meetings.length) show('empty');
  } finally {
    $('more').disabled = false;
  }
}

async function removeMeeting(item, button) {
  const label = item.name === item.heading.title && !item.heading.isCustom ? `meeting ${item.name}` : `the meeting "${item.name}" (${F.longDate(item.created)})`;
  if (!confirm(`Delete ${label}? The transcript is permanently removed from your account. This cannot be undone.`)) return;
  const myGen = gen;
  button.disabled = true;
  try {
    await api.deleteMeeting(item.m.id);
    // The backend deleted the meeting's AI cards with it; drop this device's copies and its
    // Auto-answer setting too.
    if (currentUser) {
      chrome.storage.local.remove(`meetmemo_autoanswer:${currentUser.uid}:${item.m.id}`).catch(() => {});
      chrome.storage.session?.remove(`meetmemo_live:${currentUser.uid}:${item.m.id}`).catch(() => {});
    }
    if (myGen !== gen) return;
    meetings = meetings.filter((x) => x !== item);
    render();
  } catch (e) {
    if (myGen !== gen) return;
    setError(`Couldn't delete the meeting. ${friendly(e)}`);
    button.disabled = false;
  }
}

// ---- Download saved meetings (ZIP of .txt files) ----
const EXPORT_CONCURRENCY = 3;
let exporting = false;

function exportStatus(msg, kind = '') {
  const s = $('export-status');
  s.textContent = msg || '';
  s.className = `notice${kind ? ` ${kind}` : ''}`;
  s.hidden = !msg;
}

// The whole saved transcript of one meeting as text. A transcript too long to load completely
// is exported with what loaded and says so in its header, never passed off as complete.
async function meetingFiles(m, uid) {
  const { items, complete } = await api.listAllSegments(m.id, { expectUid: uid });
  const note = complete ? '' : 'Incomplete: this transcript is too long to export completely; only the first part is included.';
  return { parts: await F.exportParts(api, m, items, uid, { note }), complete };
}

async function downloadMeeting(item, button) {
  const myGen = gen;
  const user = currentUser;
  if (!user) return;
  button.disabled = true;
  try {
    const { parts, complete } = await meetingFiles(item.m, user.uid);
    if (myGen !== gen) return;
    F.downloadParts(item.heading.title, item.created, [parts]);
    exportStatus(complete ? '' : `${item.heading.title}: only the first part of this long transcript was exported.`, complete ? '' : 'warn');
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    exportStatus(`Couldn't download the meeting. ${friendly(e)}`, 'error');
  } finally {
    button.disabled = false;
  }
}

// Every meeting in the account (not only the pages loaded so far), newest first, in one file.
async function exportAll() {
  if (exporting) return;
  const myGen = gen;
  const user = currentUser;
  if (!user) return;
  const stale = () => myGen !== gen;
  exporting = true;
  $('export-all').disabled = true;
  try {
    exportStatus('Finding your meetings…');
    const all = [];
    let next;
    do {
      const r = await api.listMeetings(next, { expectUid: user.uid });
      if (stale()) return;
      all.push(...r.items);
      next = r.next;
    } while (next);
    if (!all.length) { exportStatus('There are no saved meetings to export.'); return; }

    const texts = new Array(all.length);
    const failed = [];
    let partial = 0;
    let done = 0;
    let at = 0;
    const worker = async () => {
      while (at < all.length) {
        const i = at++;
        try {
          const r = await meetingFiles(all[i], user.uid);
          texts[i] = r.parts;
          if (!r.complete) partial += 1;
        } catch (e) {
          if (e.code === 'account_changed') throw e;
          failed.push(F.meetingHeading(all[i]).title);
        }
        done += 1;
        if (!stale()) exportStatus(`Preparing files… ${done} of ${all.length}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(EXPORT_CONCURRENCY, all.length) }, worker));
    if (stale()) return;
    const parts = texts.filter(Boolean);
    if (!parts.length) { exportStatus(`Couldn't export your meetings. Try again in a moment.`, 'error'); return; }
    F.downloadParts(`${parts.length} meeting${parts.length === 1 ? '' : 's'}`, new Date(), parts);
    const notes = [];
    if (partial) notes.push(`${partial} long transcript${partial === 1 ? ' was' : 's were'} only partly included (marked in the file)`);
    if (failed.length) notes.push(`couldn't load ${failed.length === 1 ? `"${failed[0]}"` : `${failed.length} meetings`}; try again to include ${failed.length === 1 ? 'it' : 'them'}`);
    exportStatus(`Exported ${parts.length} meeting${parts.length === 1 ? '' : 's'}.${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`, notes.length ? 'warn' : 'ok');
  } catch (e) {
    if (stale() || e.code === 'account_changed') return;
    exportStatus(`Couldn't export your meetings. ${friendly(e)}`, 'error');
  } finally {
    if (!stale()) { exporting = false; $('export-all').disabled = false; }
  }
}

// ---- Meeting documents: context for the Claude tab's assistant actions in the Meet panel ----
let docs = [];
let uploading = false;

function docStatus(msg, kind = '') {
  const s = $('doc-status');
  s.textContent = msg || '';
  s.className = `notice${kind ? ` ${kind}` : ''}`;
  s.hidden = !msg;
}

// Server errors with their own wording (Claude busy, timed out, unreadable file) are shown as is.
function docError(e) {
  if (e?.status >= 500 && e.code && e.code !== 'internal_error' && e.message) return e.message;
  if (e?.status >= 500) return 'The server hit an error. Try again in a moment.';
  return friendly(e);
}

const fmtChars = (n) => `${n.toLocaleString()} character${n === 1 ? '' : 's'}`;
const docBadge = (name) => ((String(name).match(/\.([a-z0-9]{1,4})$/i) || [])[1] || 'doc').toUpperCase();

// The documents panel is one line until Manage is pressed (F35).
function foldDocs(fold) {
  $('docs-body').hidden = fold;
  $('docs-fold').setAttribute('aria-expanded', String(!fold));
}
function docsLine() {
  const on = docs.filter((d) => d.active);
  const all = on.filter((d) => !d.meetingId).length;
  const one = on.length - all;
  $('docs-line').textContent = !docs.length ? 'None yet. Add a client profile, notes or a price list for Claude to use.'
    : !on.length ? `${docs.length} saved, none switched on`
      : [all ? `${all} on, used in every meeting` : '', one ? `${one} for one meeting only` : ''].filter(Boolean).join(' · ');
}

function renderDocs() {
  docsLine();
  const list = $('doc-list');
  list.replaceChildren(...docs.map((d) => {
    const li = el('li', `doc-item${d.active ? '' : ' off'}`);
    const icon = el('span', 'doc-icon', docBadge(d.name));
    icon.setAttribute('aria-hidden', 'true');
    const main = el('div', 'doc-main');
    const name = el('div', 'doc-name', d.name);
    name.title = d.name;
    const meta = el('div', 'doc-meta');
    meta.append(el('span', '', fmtChars(d.chars)));
    if (d.status === 'processing') meta.append(el('span', '', 'Claude is reading it…'));
    else if (d.kind === 'image') meta.append(el('span', '', 'Screenshot, read by Claude'));
    else if (d.source === 'extracted') meta.append(el('span', '', 'Read by Claude'));
    if (d.meetingId) {
      const m = meetings.find((x) => x.m.id === d.meetingId)?.m;
      meta.append(el('span', 'scope', d.meetingId === scopeMeeting ? 'This meeting only' : `One meeting only${m?.title ? `: ${m.title}` : ''}`));
    }
    if (d.createdAt) meta.append(el('span', '', `Added ${F.longDate(new Date(d.createdAt))}`));
    if (d.truncated) meta.append(el('span', 'warn', 'Long file: only the first part is used'));
    main.append(name, meta);

    const actions = el('div', 'doc-actions');
    const toggle = el('label', 'doc-toggle');
    const box = el('input');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = d.active;
    box.setAttribute('aria-label', `Use ${d.name} in meetings`);
    box.addEventListener('change', () => toggleDoc(d, box));
    toggle.append(box, el('span', '', 'Use in meetings'));
    const del = el('button', 'btn small ghost danger');
    del.type = 'button';
    del.title = 'Delete this document';
    del.setAttribute('aria-label', `Delete ${d.name}`);
    del.append(svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'));
    del.addEventListener('click', () => deleteDoc(d, del));
    actions.append(toggle, del);

    li.append(icon, main, actions);
    if (d.preview) li.append(el('p', 'doc-preview', d.preview));
    return li;
  }));
  $('doc-empty').hidden = docs.length > 0;
}

async function loadDocs() {
  const myGen = gen;
  const user = currentUser;
  if (!user) return;
  try {
    const r = await api.listContextDocs({ expectUid: user.uid });
    if (myGen !== gen) return;
    docs = r.items || [];
    renderDocs();
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    self.MeetMemoBugs?.report({ feature: 'document', error: e instanceof Error ? e : String(e), description: `Couldn't load context documents (${e.code || e.status || 'error'})` });
    if (e.code === 'route_not_found') docStatus('This MeetMemo server is out of date. Deploy the latest backend to upload meeting documents.', 'warn');
    else docStatus(`Couldn't load your documents. ${docError(e)}`, 'error');
  }
}

async function uploadFiles(files) {
  if (uploading || !files.length) return;
  const myGen = gen;
  const user = currentUser;
  if (!user) return;
  uploading = true;
  $('doc-upload').disabled = true;
  const failed = [];
  const dupes = [];
  let added = 0;
  for (const file of files) {
    try {
      docStatus(`Reading ${file.name}…`);
      const doc = await readDocument(file);
      if (doc.kind === 'data') docStatus(`Claude is reading ${file.name}. Long PDFs can take a minute or two…`);
      else docStatus(`Uploading ${file.name}…`);
      const forMeeting = scopeMeeting && $('doc-scope').value === 'meeting';
      const saved = await api.uploadContextDoc({
        name: file.name.slice(0, 200),
        mimeType: mimeFor(file),
        size: file.size,
        ...(doc.kind === 'data' ? { data: doc.data } : { text: doc.text }),
        ...(forMeeting ? { meetingId: scopeMeeting } : {}),
      }, { expectUid: user.uid });
      if (myGen !== gen) return;
      // The same file again: the server returns the document it already has (read once, never twice).
      if (saved.duplicate) dupes.push(file.name);
      else { docs.push(saved); added += 1; }
      renderDocs();
    } catch (e) {
      // Internal bug tracker (debug/bug-tracker.js); a no-op when it isn't loaded.
      self.MeetMemoBugs?.report({
        feature: 'document',
        error: e instanceof Error ? e : String(e),
        description: `Document upload failed (${e?.code || e?.status || e?.name || 'error'})`,
        logs: `File: ${mimeFor(file)}, ${file.size} bytes`,
      });
      if (myGen !== gen) return;
      failed.push(e instanceof TypeError || e?.name === 'TimeoutError' || e?.status ? `${file.name}: ${docError(e)}` : `${e.message}`);
    }
  }
  uploading = false;
  $('doc-upload').disabled = false;
  if (myGen !== gen) return;
  const already = dupes.length ? ` Already uploaded, not added again: ${dupes.join(', ')}.` : '';
  if (failed.length) docStatus(`${added ? `Added ${added}. ` : ''}Couldn't add ${failed.length === 1 ? 'a file' : `${failed.length} files`}: ${failed.join(' ')}${already}`, 'error');
  else if (!added && dupes.length) docStatus(already.trim(), 'ok');
  else docStatus(`Added ${added} document${added === 1 ? '' : 's'}. Claude and Cards will use ${added === 1 ? 'it' : 'them'} ${scopeMeeting && $('doc-scope').value === 'meeting' ? 'in this meeting' : 'in your meetings'}.${already}`, 'ok');
}

async function toggleDoc(d, box) {
  box.disabled = true;
  try {
    const updated = await api.updateContextDoc(d.id, { active: box.checked }, { expectUid: currentUser?.uid });
    Object.assign(d, updated);
    docStatus('');
  } catch (e) {
    box.checked = d.active;
    docStatus(`Couldn't change the document. ${docError(e)}`, 'error');
  } finally {
    box.disabled = false;
    renderDocs();
  }
}

async function deleteDoc(d, button) {
  if (!confirm(`Delete "${d.name}"? Claude will no longer use it in your meetings.`)) return;
  button.disabled = true;
  try {
    await api.deleteContextDoc(d.id, { expectUid: currentUser?.uid });
    docs = docs.filter((x) => x !== d);
    renderDocs();
    docStatus('');
  } catch (e) {
    button.disabled = false;
    docStatus(`Couldn't delete the document. ${docError(e)}`, 'error');
  }
}

$('docs-fold').addEventListener('click', () => foldDocs(!$('docs-body').hidden));
$('doc-upload').addEventListener('click', () => $('doc-file').click());
$('doc-file').addEventListener('change', (ev) => {
  const files = [...ev.target.files];
  ev.target.value = ''; // the same file can be chosen again
  uploadFiles(files);
});

$('search').addEventListener('input', applySearch);
$('export-all').addEventListener('click', exportAll);
$('more').addEventListener('click', () => load({ more: true }));
$('sign-in').addEventListener('click', () => {
  chrome.windows.create({ url: chrome.runtime.getURL('auth.html'), type: 'popup', width: 380, height: 640 });
});

auth.onAuthStateChanged((user) => {
  const changed = !currentUser || !user || currentUser.uid !== user.uid || currentUser.sid !== user.sid;
  currentUser = user;
  if (!changed) return;
  gen += 1;
  meetings = []; cursor = null; previewQueue = [];
  $('groups').replaceChildren();
  $('search').value = '';
  setError(null);
  exporting = false; $('export-all').disabled = false; exportStatus('');
  $('nav-who').textContent = user ? (user.email || user.displayName || '') : '';
  docs = []; $('doc-list').replaceChildren(); $('docs-line').textContent = ''; $('doc-empty').hidden = true; docStatus('');
  $('context-docs').hidden = !user;
  if (!user) { show('signed-out'); return; }
  $('doc-scope-wrap').hidden = !scopeMeeting;
  if (scopeMeeting) $('doc-scope').value = 'meeting';
  foldDocs(!scopeMeeting); // opened from a meeting to add documents: the panel is open
  loadDocs();
  if (scopeMeeting) setTimeout(() => $('context-docs').scrollIntoView?.({ block: 'start' }), 0);
  show('loading');
  load();
});
