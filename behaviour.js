// AI behaviour instructions page: one document, in the user's own words, that steers how Claude
// communicates in the Claude tab's four buttons. Upload a file (read here, or by Claude on the
// server for PDFs and images), or write and edit the text directly; switch it on or off; restore
// the default by deleting it. Stored per account by the backend (/v1/ai-behaviour) and read on
// every click, so a saved change applies to the next answer.
//
// After every save the page shows an instruction check: what Claude will apply, how each source is
// set, and what it cannot follow (a conflict with a fixed rule, or a capability MeetMemo does not
// have). A quick pattern check comes back with the save; Claude's full review follows (POST
// /v1/ai-behaviour/check). The capability lists come from the server, the same ones the prompt uses.
//
// The upload box shows at once, also while a sleeping server wakes up (up to about 20 seconds). Until
// the server answers, the page shows what this browser remembers from the last visit (MEMORY_KEY: the
// file's name, size, date and on/off, never its text) and says so. Upload and Write work meanwhile; the
// switch, Restore default and the text wait for the latest, so an old copy never replaces a newer one.
import { settings, createAuthProvider, createClient } from './extension-auth/index.js';
import { readDocument, mimeFor } from './ui/docText.js';

const F = self.MeetMemoFormat;
const auth = createAuthProvider();
const api = createClient(auth);
const $ = (id) => document.getElementById(id);
const MEMORY_KEY = 'meetmemo_behaviour'; // chrome.storage.local: { uid, file: {...} | null }; removed at sign-out (sessionAuthority.js)
const PLACEHOLDER = $('text').placeholder;

let currentUser = null;
let gen = 0; // bumps on every identity change; stale async work compares against it
let saved = null; // the instructions as the server has them, or null; until `loaded`, what this browser remembers (no text)
let loaded = false; // the server has answered for this account
let loadFailed = false;
let known = false; // this browser remembers the last visit
let late = null; // the first load's answer when it came while a save was running
let limit = 20_000;
let busy = false;
let editing = false; // the editor is open without saved instructions ("Write instructions")
let capabilities = null; // what instructions can and cannot change (server)
let check = null; // the review of the saved text: { status: 'quick'|'done', ... } or null
let checking = false;
let checkError = '';
let activeDocs = null; // number of meeting documents switched on, or null when unknown

function friendly(e) {
  if (e instanceof TypeError || e?.name === 'TimeoutError') return `Can't reach the MeetMemo server (${settings.apiBaseUrl}).`;
  if (e?.code === 'route_not_found') return 'This MeetMemo server is out of date. Deploy the latest backend to use AI behaviour instructions.';
  if (e?.status >= 500 && e.code && e.code !== 'internal_error' && e.message) return e.message;
  if (e?.status >= 500) return 'The server hit an error. Try again in a moment.';
  return e?.message || 'Something went wrong.';
}

function status(msg, kind = '') {
  const s = $('status');
  s.textContent = msg || '';
  s.className = `notice${kind ? ` ${kind}` : ''}`;
  s.hidden = !msg;
}

const dirty = () => !$('editor').hidden && $('text').value.trim() !== (saved?.text || '').trim();
const badgeFor = (name) => ((String(name).match(/\.([a-z0-9]{1,4})$/i) || [])[1] || 'txt').toUpperCase();
const SOURCES = { editor: 'Written here', extracted: 'Read by Claude', text: 'Uploaded' };

function lock() {
  for (const id of ['replace', 'upload', 'write', 'discard']) $(id).disabled = busy;
  for (const id of ['enabled', 'restore']) $(id).disabled = busy || !loaded; // they act on the latest version
  $('recheck').disabled = busy || checking;
}
function setBusy(on) {
  busy = on;
  lock();
  updateEditor();
}

// What the next visit shows until the server answers. Never the text of the instructions.
function remember() {
  const file = saved && { name: saved.name, source: saved.source, chars: saved.chars, enabled: saved.enabled, updatedAt: saved.updatedAt };
  chrome.storage.local.set({ [MEMORY_KEY]: { uid: currentUser.uid, file } }).catch(() => {});
}

function render() {
  const has = !!saved;
  const on = has && saved.enabled;
  $('state-badge').textContent = !loaded && !known ? (loadFailed ? 'Not loaded' : 'Loading…') : !has ? 'Default behaviour' : on ? 'On' : 'Off';
  $('state-badge').className = `badge${on ? ' ok' : ' muted'}`;
  $('state-text').textContent = !loaded ? `${known ? 'From your last visit. ' : ''}${loadFailed ? 'The latest could not be loaded.' : 'Loading the latest…'}`
    : !has ? 'Claude uses its built-in behaviour.'
    : on ? 'Claude follows these instructions in Q, A, Concerns and Close.'
      : 'Switched off: Claude uses its built-in behaviour. Your instructions are kept for later.';
  $('toggle-wrap').hidden = !has;
  $('enabled').checked = on;

  $('file-row').hidden = !has;
  if (has) {
    $('file-badge').textContent = saved.source === 'editor' ? 'TXT' : badgeFor(saved.name);
    $('file-name').textContent = saved.name;
    $('file-name').title = saved.name;
    const meta = [`${saved.chars.toLocaleString()} characters`, SOURCES[saved.source] || 'Uploaded'];
    if (saved.updatedAt) meta.push(`Updated ${F.longDate(new Date(saved.updatedAt))}`);
    $('file-meta').replaceChildren(...meta.map((t) => Object.assign(document.createElement('span'), { textContent: t })));
    $('file-row').classList.toggle('off', !on);
  }
  $('empty').hidden = has || editing;
  $('empty-lead').textContent = loaded || known ? 'No instructions yet, so Claude uses its default behaviour. ' : '';
  $('editor').hidden = !has && !editing;
  $('text').disabled = has && !loaded;
  $('text').placeholder = !$('text').disabled ? PLACEHOLDER : loadFailed ? 'Your text could not be loaded. Reload the page to try again.' : 'Loading your text…';
  if (!dirty()) $('text').value = saved?.text || '';
  lock();
  updateEditor();
  renderCheck();
  renderCapabilities();
}

const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: text } : {});
const BUTTONS = { answer: 'A', next: 'Q', concerns: 'Concerns', close: 'Close' };
const SETTING = {
  only: 'Only this source', preferred: 'Used first', limited: 'Limited', excluded: 'Not used', requested: 'Asked for, not available', default: 'As usual',
};

// One group of findings: a heading and a list of rows.
function group(title, cls, rows) {
  if (!rows.length) return null;
  const box = el('div', `check-group ${cls}`);
  box.append(el('h3', 'cap-h', title));
  const ul = el('ul', 'cap-list');
  for (const row of rows) ul.append(row);
  box.append(ul);
  return box;
}
function item(main, sub, quote) {
  const li = el('li');
  if (quote) li.append(el('q', 'check-quote', quote));
  li.append(el('span', 'cap-main', main));
  if (sub) li.append(el('span', 'cap-sub', sub));
  return li;
}

function renderCheck() {
  const card = $('check-card');
  card.hidden = !saved || !loaded;
  if (card.hidden) return;
  const c = check;
  const problems = c ? c.conflicts.length + c.unsupported.length : 0;
  const badge = $('check-badge');
  badge.textContent = checking ? 'Checking…' : !c ? '' : problems ? `${problems} to review` : c.status === 'done' ? 'All supported' : 'Quick check';
  badge.className = `badge${!checking && c && !problems && c.status === 'done' ? ' ok' : problems ? ' warn' : ' muted'}`;
  $('check-summary').textContent = checking ? 'Claude is reading your instructions to confirm how it will follow them…'
    : checkError ? `The full review couldn't run: ${checkError} What you see below comes from a quick scan.`
      : c?.status === 'done' ? (c.summary || 'Claude reviewed your instructions.')
        : 'Quick scan done. Select Check again for Claude\'s full review.';
  $('recheck').disabled = busy || checking;
  $('recheck').hidden = checking || (c?.status === 'done' && !checkError); // a stored review is current
  const body = $('check-body');
  body.replaceChildren();
  if (!c) return;
  const parts = [
    group('Can\'t be followed as written', 'warn', c.conflicts.map((x) => item(x.resolution, x.rule ? `Fixed rule: ${x.rule}` : '', x.instruction))),
    group('Needs something MeetMemo doesn\'t have', 'warn', c.unsupported.map((x) => item(`${x.capability}: ${x.reason}`, '', x.instruction))),
    group('Unclear, so Claude follows the evident intent', 'muted', (c.unclear || []).map((x) => item(x.why, '', x.instruction))),
    group('Sources', '', (c.sources || []).map((x) => {
      const label = capabilities?.sources?.find((s) => s.id === x.source)?.label || x.source;
      return item(`${label}: ${SETTING[x.setting] || x.setting}`, x.detail);
    })),
    group('What Claude will do', '', (c.applied || []).map((x) => {
      const where = x.actions?.length && x.actions.length < Object.keys(BUTTONS).length ? `Only in ${x.actions.map((a) => BUTTONS[a] || a).join(' and ')}` : '';
      return item(`${x.area}: ${x.detail}`, where);
    })),
  ].filter(Boolean);
  if (!parts.length) body.append(el('p', 'muted small', c.status === 'done' ? 'Nothing to change: everything in your instructions is supported.' : 'The quick scan found nothing your instructions ask for that MeetMemo can\'t do.'));
  body.append(...parts);
}

function renderCapabilities() {
  const caps = capabilities;
  $('caps').hidden = !caps;
  $('caps-fallback').hidden = !!caps;
  if (!caps) return;
  $('cap-configurable').replaceChildren(...caps.configurable.map((c) => item(c.area, c.detail)));
  $('cap-sources').replaceChildren(...caps.sources.map((x) => {
    let state = x.available ? 'Available' : 'Not available';
    if (x.id === 'documents' && x.available) state = activeDocs == null ? 'Available' : activeDocs ? `${activeDocs} switched on` : 'None switched on';
    if (x.id === 'instructions') state = !saved ? 'None yet' : saved.enabled ? 'On' : 'Off';
    const li = item(x.label, x.detail);
    li.prepend(el('span', `badge${x.available ? (state.startsWith('None') || state === 'Off' ? ' muted' : ' ok') : ' warn'} cap-state`, state));
    return li;
  }));
  $('cap-fixed').replaceChildren(...caps.fixed.map((f) => item(f.rule, `${f.detail} Why: ${f.why}`)));
}

// Claude's full review of the saved text. Runs after every save; the result is stored on the
// server with the text it describes.
async function runCheck() {
  if (!saved || checking) return;
  const myGen = gen;
  checking = true;
  checkError = '';
  renderCheck();
  try {
    const r = await api.checkAiBehaviour({ expectUid: currentUser.uid });
    if (myGen !== gen) return;
    check = r.check;
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    checkError = e.code === 'route_not_found' ? 'this MeetMemo server is out of date.' : `${friendly(e)}`.replace(/([^.])$/, '$1.');
  } finally {
    if (myGen === gen) { checking = false; renderCheck(); }
  }
}

async function loadDocCount() {
  const myGen = gen;
  try {
    const r = await api.listContextDocs({ expectUid: currentUser.uid });
    if (myGen !== gen) return;
    activeDocs = (r.items || []).filter((d) => d.active !== false).length;
    renderCapabilities();
  } catch { /* the count is a nice-to-have */ }
}

function updateEditor() {
  const n = $('text').value.trim().length;
  const over = n > limit;
  $('counter').textContent = $('text').disabled ? '' : `${n.toLocaleString()} / ${limit.toLocaleString()} characters${over ? ' · too long' : ''}`;
  $('counter').classList.toggle('over', over);
  const changed = dirty();
  $('save').disabled = busy || !changed || !n || over;
  $('save').textContent = saved ? 'Save changes' : 'Save instructions';
  $('discard').hidden = !changed && !(editing && !saved);
  $('discard').textContent = saved ? 'Discard changes' : 'Cancel';
}

// First what this browser remembers, then the server's answer.
async function open() {
  const myGen = gen;
  const memory = await chrome.storage.local.get(MEMORY_KEY).then((r) => r[MEMORY_KEY], () => null);
  if (myGen !== gen) return;
  known = memory?.uid === currentUser.uid;
  saved = known ? memory.file || null : null;
  $('signed-in').hidden = false;
  render();
  load();
  loadDocCount();
}

function applyLoaded(r) {
  const typed = dirty(); // written before the answer came: kept, never replaced
  saved = r.instructions;
  limit = r.limit || limit;
  capabilities = r.capabilities || null;
  check = r.check || null;
  loaded = true;
  if (!typed) $('text').value = saved?.text || ''; // render() would see an empty editor as unsaved changes
  remember();
  render();
  if (check?.status === 'quick') runCheck(); // never reviewed (or edited elsewhere): review now
}

async function load() {
  const myGen = gen;
  try {
    const r = await api.getAiBehaviour({ expectUid: currentUser.uid });
    if (myGen !== gen || loaded) return; // a save finished first: its reply is newer
    if (busy) late = r; else applyLoaded(r);
  } catch (e) {
    if (myGen !== gen || loaded || e.code === 'account_changed') return;
    loadFailed = true;
    render();
    if (!busy) status(`Couldn't load your instructions. ${friendly(e)}`, 'error');
  }
}

// Saves text from the editor or an uploaded file; replaces whatever was saved before.
async function save(body, done) {
  const myGen = gen;
  setBusy(true);
  try {
    const r = await api.saveAiBehaviour(body, { expectUid: currentUser.uid });
    if (myGen !== gen) return;
    saved = r.instructions;
    limit = r.limit || limit;
    capabilities = r.capabilities || capabilities;
    check = r.check || null;
    loaded = true;
    editing = false;
    $('text').value = saved.text;
    remember();
    status(done(saved), 'ok');
    reviewAfterSave = true;
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    self.MeetMemoBugs?.report({ feature: 'document', error: e instanceof Error ? e : String(e), description: `AI behaviour save failed (${e?.code || e?.status || 'error'})` });
    status(`Couldn't save your instructions. ${friendly(e)}`, 'error');
  } finally {
    if (myGen === gen) {
      setBusy(false);
      if (late && !loaded) applyLoaded(late); else render();
      late = null;
    }
    if (myGen === gen && reviewAfterSave) { reviewAfterSave = false; runCheck(); }
  }
}
let reviewAfterSave = false;

async function uploadFile(file) {
  if (!file || busy) return;
  if (dirty() && !confirm('Replace the instructions with this file? Your unsaved changes will be lost.')) return;
  let doc;
  try {
    status(`Reading ${file.name}…`);
    doc = await readDocument(file);
  } catch (e) {
    status(e.message, 'error');
    return;
  }
  if (doc.kind === 'data') status(`Claude is reading ${file.name}. This can take a minute…`);
  else status(`Saving ${file.name}…${loaded ? '' : ' The server is waking up, so this can take up to a minute.'}`);
  await save({
    name: file.name.slice(0, 200),
    mimeType: mimeFor(file),
    size: file.size,
    ...(doc.kind === 'data' ? { data: doc.data } : { text: doc.text }),
  }, (s) => `Saved "${s.name}". ${s.enabled ? 'Claude will follow it from your next click in a meeting.' : 'It is switched off; turn it on to use it.'} Check the text below and edit anything Claude should read differently.`);
}

async function saveEditor() {
  const text = $('text').value;
  await save({ name: saved?.name || 'My instructions', source: 'editor', text }, (s) => (s.enabled
    ? 'Saved. Claude will follow the new instructions from your next click in a meeting.'
    : 'Saved. The instructions are switched off; turn them on to use them.'));
}

async function setEnabled(on) {
  const myGen = gen;
  setBusy(true);
  try {
    const r = await api.setAiBehaviourEnabled(on, { expectUid: currentUser.uid });
    if (myGen !== gen) return;
    saved = r.instructions;
    if (r.check !== undefined) check = r.check;
    remember();
    status(on ? 'On. Claude follows your instructions from the next click.' : 'Off. Claude is back to its built-in behaviour; your instructions are kept.', 'ok');
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    status(`Couldn't change this. ${friendly(e)}`, 'error');
  } finally {
    if (myGen === gen) { setBusy(false); render(); }
  }
}

async function restoreDefault() {
  if (!confirm('Restore the default behaviour? Your instructions will be deleted and Claude goes back to its built-in way of answering.')) return;
  const myGen = gen;
  setBusy(true);
  try {
    await api.deleteAiBehaviour({ expectUid: currentUser.uid });
    if (myGen !== gen) return;
    saved = null;
    check = null;
    editing = false;
    $('text').value = '';
    remember();
    status('Default behaviour restored.', 'ok');
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    status(`Couldn't restore the default. ${friendly(e)}`, 'error');
  } finally {
    if (myGen === gen) { setBusy(false); render(); }
  }
}

$('upload').addEventListener('click', () => $('file').click());
$('replace').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (ev) => {
  const [file] = ev.target.files;
  ev.target.value = ''; // the same file can be chosen again
  uploadFile(file);
});
$('write').addEventListener('click', () => { editing = true; status(''); render(); $('text').focus(); });
$('text').addEventListener('input', updateEditor);
$('save').addEventListener('click', saveEditor);
$('discard').addEventListener('click', () => { editing = false; $('text').value = saved?.text || ''; status(''); render(); });
$('enabled').addEventListener('change', (e) => setEnabled(e.target.checked));
$('restore').addEventListener('click', restoreDefault);
$('recheck').addEventListener('click', () => { check = check && { ...check, status: 'quick' }; runCheck(); });
// Ctrl/Cmd+S saves from the editor.
$('text').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (!$('save').disabled) saveEditor(); }
});
addEventListener('beforeunload', (e) => { if (dirty()) e.preventDefault(); });
$('sign-in').addEventListener('click', () => {
  chrome.windows.create({ url: chrome.runtime.getURL('auth.html'), type: 'popup', width: 380, height: 640 });
});

auth.onAuthStateChanged((user) => {
  const changed = !currentUser || !user || currentUser.uid !== user.uid || currentUser.sid !== user.sid;
  currentUser = user;
  if (!changed) return;
  gen += 1;
  saved = null; editing = false; $('text').value = ''; status('');
  check = null; checking = false; checkError = ''; activeDocs = null;
  loaded = false; loadFailed = false; known = false; late = null; busy = false;
  $('nav-who').textContent = user ? (user.email || user.displayName || '') : '';
  $('signed-out').hidden = !!user;
  $('signed-in').hidden = true; // open() shows it as soon as it has read this browser's memory
  if (user) open();
});
