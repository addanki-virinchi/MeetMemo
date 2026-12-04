// AI behaviour instructions page: one document, in the user's own words, that steers how Claude
// communicates in the Claude tab's three actions. Upload a file (read here, or by Claude on the
// server for PDFs and images), or write and edit the text directly; switch it on or off; restore
// the default by deleting it. Stored per account by the backend (/v1/ai-behaviour) and read on
// every click, so a saved change applies to the next answer.
import { settings, createAuthProvider, createClient } from './extension-auth/index.js';
import { readDocument, mimeFor } from './ui/docText.js';

const F = self.MeetMemoFormat;
const auth = createAuthProvider();
const api = createClient(auth);
const $ = (id) => document.getElementById(id);

let currentUser = null;
let gen = 0; // bumps on every identity change; stale async work compares against it
let saved = null; // the instructions as the server has them, or null
let limit = 20_000;
let busy = false;
let editing = false; // the editor is open without saved instructions ("Write instructions")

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

function setBusy(on) {
  busy = on;
  for (const id of ['enabled', 'replace', 'restore', 'upload', 'write', 'save', 'discard']) $(id).disabled = on;
  if (!on) updateEditor();
}

function render() {
  const has = !!saved;
  const on = has && saved.enabled;
  $('state-badge').textContent = !has ? 'Default behaviour' : on ? 'On' : 'Off';
  $('state-badge').className = `badge${on ? ' ok' : ' muted'}`;
  $('state-text').textContent = !has ? 'Claude uses its built-in behaviour.'
    : on ? 'Claude follows these instructions in Answer Client, Next Best Question and Close the Conversation.'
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
  $('editor').hidden = !has && !editing;
  if (!dirty()) $('text').value = saved?.text || '';
  updateEditor();
}

function updateEditor() {
  const n = $('text').value.trim().length;
  const over = n > limit;
  $('counter').textContent = `${n.toLocaleString()} / ${limit.toLocaleString()} characters${over ? ' · too long' : ''}`;
  $('counter').classList.toggle('over', over);
  const changed = dirty();
  $('save').disabled = busy || !changed || !n || over;
  $('save').textContent = saved ? 'Save changes' : 'Save instructions';
  $('discard').hidden = !changed && !(editing && !saved);
  $('discard').textContent = saved ? 'Discard changes' : 'Cancel';
}

async function load() {
  const myGen = gen;
  try {
    const r = await api.getAiBehaviour({ expectUid: currentUser.uid });
    if (myGen !== gen) return;
    saved = r.instructions;
    limit = r.limit || limit;
    render();
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    status(`Couldn't load your instructions. ${friendly(e)}`, 'error');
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
    editing = false;
    $('text').value = saved.text;
    status(done(saved), 'ok');
  } catch (e) {
    if (myGen !== gen || e.code === 'account_changed') return;
    self.MeetMemoBugs?.report({ feature: 'document', error: e instanceof Error ? e : String(e), description: `AI behaviour save failed (${e?.code || e?.status || 'error'})` });
    status(`Couldn't save your instructions. ${friendly(e)}`, 'error');
  } finally {
    if (myGen === gen) { setBusy(false); render(); }
  }
}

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
  else status(`Saving ${file.name}…`);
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
    editing = false;
    $('text').value = '';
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
  $('nav-who').textContent = user ? (user.email || user.displayName || '') : '';
  $('signed-out').hidden = !!user;
  $('signed-in').hidden = !user;
  if (!user) return;
  render();
  $('empty').hidden = true; // until the first load says whether there is anything
  load();
});
