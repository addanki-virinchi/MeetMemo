// EXPORT-01 (the meeting ZIP, ui/format.js + history.js), COST-UI-01 (per-meeting cost, F39) and PANEL-PAUSE-01 (the
// panel's pause button shows its state).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, runClassic, runModulePage, loadApiClient, settle, json, read } from './harness.mjs';

const loadFormat = (browser = createBrowser()) => runClassic(['ui/format.js'], { chrome: browser.chromeFor(), Blob }).MeetMemoFormat;

// ---------------------------------------------------------------- tiny DOM for history.js

function fakeDom(ids) {
  const make = (tag) => {
    const el = {
      tag, hidden: false, className: '', children: [], listeners: {}, _text: '', disabled: false, value: '', style: {}, attrs: {},
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      get lastChild() { return this.children[this.children.length - 1]; },
      set innerHTML(v) { this._html = v; },
      append(...c) { this.children.push(...c.map((x) => (typeof x === 'string' ? { textContent: x } : x))); },
      replaceChildren(...c) { this._text = ''; this.children = []; this.append(...c.flatMap((x) => (x?.isFragment ? x.children : [x]))); },
      addEventListener(n, f) { this.listeners[n] = f; },
      setAttribute(k, v) { this.attrs[k] = v; },
    };
    return el;
  };
  const els = Object.fromEntries(ids.map((id) => [id, make('div')]));
  const document = {
    title: '',
    getElementById: (id) => els[id],
    createElement: make,
    createElementNS: (_, tag) => make(tag),
    createDocumentFragment: () => Object.assign(make('#fragment'), { isFragment: true }),
    addEventListener() {},
  };
  return { els, document };
}

const HISTORY_IDS = ['view-loading', 'view-signed-out', 'view-empty', 'view-list', 'search-wrap', 'search', 'error', 'backend-warning',
  'groups', 'count-line', 'no-results', 'more', 'sign-in', 'nav-who', 'subtitle', 'context-docs', 'doc-upload', 'doc-file', 'doc-status', 'doc-scope-wrap', 'doc-scope',
  'doc-list', 'doc-empty', 'docs-line', 'docs-fold', 'docs-body', 'export-all', 'export-status'];

// Backend: `meetings` (paged 2 per page) with their segments; every request must carry A's token.
function historyBackend(meetings, segments) {
  const st = { requests: [], failSegmentsFor: new Set() };
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    st.requests.push(u.pathname + u.search);
    if (opts.headers.Authorization !== 'Bearer tok-A') return json(404, { error: 'not_found' });
    if (u.pathname === '/v1/context-docs') return json(200, { items: [] });
    if (u.pathname.endsWith('/ai/claude-log')) return json(200, { entries: [{ kind: 'ask', question: 'How?', text: `Claude reply ${u.pathname.split('/')[3]}` }] });
    if (u.pathname === '/v1/meetings') {
      const start = Number(u.searchParams.get('after') || 0);
      return json(200, { items: meetings.slice(start, start + 2), next: start + 2 < meetings.length ? String(start + 2) : null });
    }
    const m = u.pathname.match(/^\/v1\/meetings\/([^/]+)\/segments$/);
    if (m) {
      if (st.failSegmentsFor.has(m[1])) return json(500, { error: 'internal_error' });
      const all = segments[m[1]] || [];
      const limit = Number(u.searchParams.get('limit'));
      const start = Number(u.searchParams.get('after') || 0);
      return json(200, { items: all.slice(start, start + limit), next: start + limit < all.length ? String(start + limit) : null });
    }
    throw new Error(`unexpected ${u.pathname}`);
  };
  return { st, fetchImpl };
}

async function openHistory(backend) {
  const browser = createBrowser();
  const chromeApi = browser.chromeFor({ url: 'chrome-extension://ext/history.html' });
  const S = runClassic(['extension-auth/session.js'], { chrome: chromeApi }).MeetMemoSession;
  await browser.local.set({ meetmemo_session: { uid: 'A', sid: 's1', email: 'a@x.test', idToken: 'tok-A', refreshToken: 'r', expiresAt: Date.now() + 1e6 } });
  const provider = {
    onAuthStateChanged: (cb) => S.subscribe(cb, chromeApi),
    async getAuth() { const s = browser.local.data.get('meetmemo_session'); return s ? { idToken: `tok-${s.uid}`, user: S.toUser(s) } : null; },
  };
  const F = loadFormat(browser);
  const downloads = [];
  F.downloadBlob = (name, blob) => downloads.push({ name, blob }); // the real one needs a browser
  const { els, document } = fakeDom(HISTORY_IDS);
  const createApiClient = loadApiClient();
  const ctx = runModulePage('history.js', { chrome: chromeApi, MeetMemoFormat: F, document, confirm: () => true }, {
    settings: { apiBaseUrl: 'http://api.test' },
    createAuthProvider: () => provider,
    createClient: (p) => createApiClient({ baseUrl: 'http://api.test', authProvider: p, fetchImpl: backend.fetchImpl }),
    readDocument: async () => ({ kind: 'text', text: '' }),
    mimeFor: () => 'text/plain',
  });
  await settle(80);
  assert.equal(ctx.__error, undefined, String(ctx.__error?.stack));
  return { els, downloads, ctx };
}

const meeting = (id, title, platform = 'zoom') => ({ id, title, platform, meetingCode: id, createdAt: { _seconds: 1_790_000_000 } });
const seg = (i, speaker = 'Ada') => ({ id: `s${i}`, ts: 1_790_000_000_000 + i * 1000, text: `line ${i}`, speaker });

// The files inside a downloaded ZIP: { name: text }.
async function unzip(blob) {
  const zip = Buffer.from(await blob.arrayBuffer());
  const files = {};
  for (let pos = 0; zip.readUInt32LE(pos) === 0x04034b50;) {
    const length = zip.readUInt32LE(pos + 18), n = zip.readUInt16LE(pos + 26);
    const name = zip.toString('utf8', pos + 30, pos + 30 + n);
    files[name] = zip.toString('utf8', pos + 30 + n, pos + 30 + n + length);
    pos += 30 + n + length;
  }
  return files;
}
const DL = 'Download the transcript and Claude answers (ZIP)';

// Finds the card button with the given title.
function cardButton(els, title) {
  const out = [];
  const walk = (n) => { if (!n || typeof n !== 'object') return; if (n.title === title) out.push(n); (n.children || []).forEach(walk); };
  walk(els.groups);
  return out;
}

// ---------------------------------------------------------------- format helpers

test('EXPORT-01: a transcript exports as readable plain text with a header and one line per segment', () => {
  const F = loadFormat();
  const m = meeting('81234567890', 'Zoom 81234567890 — 1/1/2027', 'zoom');
  const text = F.transcriptText(m, [seg(1), seg(2, 'Bo')]);
  const lines = text.split('\n');
  assert.equal(lines[0], 'Zoom meeting 81234567890');
  assert.equal(lines[2], '');
  assert.match(lines[3], /^\[.+\] Ada: line 1$/);
  assert.match(lines[4], /^\[.+\] Bo: line 2$/);
  assert.match(F.transcriptText(meeting('x', 'Client kickoff'), []), /^Client kickoff\n.+\n\n\(No transcript lines were saved for this meeting\.\)\n$/);
  assert.match(F.transcriptText(m, [seg(1)], { texts: ['hola'], note: 'Translated' }), /Translated\n\n\[.+\] Ada: hola\n$/);
  const file = F.exportFile(['a\n', 'b\n']);
  assert.match(file, /^a\n\n={60}\n\nb\n\nExported from MeetMemo\n$/);
  assert.equal(F.exportFileName('a/b:c?', new Date(2027, 0, 2, 23, 30)), 'MeetMemo a-b-c- 2027-01-02.txt', 'the day on the user\'s own clock, also late in the evening');
  assert.equal(F.exportFileName('Standup', null, '(hi)'), 'MeetMemo Standup transcript (hi).txt');
});

// ---------------------------------------------------------------- Meetings page

test('EXPORT-01: each meeting downloads one ZIP with its whole transcript and its Claude answers', async () => {
  const backend = historyBackend([meeting('m1', 'Standup')], { m1: Array.from({ length: 1201 }, (_, i) => seg(i)) });
  const h = await openHistory(backend);
  const [btn] = cardButton(h.els, DL);
  assert.ok(btn, 'card has a download button');
  await btn.listeners.click();
  await settle(40);
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].name, loadFormat().exportFileName('Ada', new Date(1_790_000_000_000)).replace('.txt', '.zip'), 'named after who the call was with');
  const files = await unzip(h.downloads[0].blob);
  for (const f of Object.values(files)) assert.equal(f.split('\n')[2], 'With: Ada', 'after the title and the date');
  assert.deepEqual(Object.keys(files), ['Transcript.txt', 'Claude.txt'], 'no Cards or Learning log');
  const transcript = files['Transcript.txt'];
  assert.equal(transcript.split('\n').filter((l) => /^\[/.test(l)).length, 1201, 'every page of segments is included');
  assert.match(transcript, /^Standup\n/);
  assert.match(transcript, /Exported from MeetMemo\n$/);
  assert.doesNotMatch(transcript, /Claude reply/);
  assert.match(files['Claude.txt'], /How\?[\s\S]*Claude reply m1/);
  assert.doesNotMatch(files['Claude.txt'], /line 1\b/);
  assert.equal(btn.disabled, false);
});

test('EXPORT-NAME-01: a download is named after the client: everybody who spoke but the user', () => {
  const F = loadFormat();
  const user = { uid: 'A', displayName: 'Sam Lee' };
  const m = meeting('m1', 'Google Meet abc-defg-hij — 1/1/2027', 'googlemeet');
  const label = (...names) => F.downloadLabel(m, names.map((n, i) => seg(i, n)), user);
  assert.equal(label('Sam Lee', 'Dana Reed', 'Sam', 'Dana Reed'), 'Dana Reed');
  assert.equal(label('You', 'Dana Reed', 'Omar Vale'), 'Dana Reed, Omar Vale');
  assert.equal(label('Ann', 'Ben', 'Cy', 'Di', 'Ed'), 'Ann, Ben, Cy +2');
  for (const nobody of [['Sam Lee'], ['Speaker 1', 'You'], []]) assert.equal(label(...nobody), m.meetingCode || 'Untitled meeting', 'no name on the lines: the meeting code');
  assert.equal(F.downloadLabel(meeting('m2', 'Weekly review'), [seg(1, 'Sam Lee'), seg(2, 'Dana Reed')], user), 'Dana Reed', 'the client, also when the meeting has a title');
  assert.equal(F.downloadLabel(meeting('m2', 'Weekly review'), [seg(1, 'Sam Lee')], user), 'Weekly review');
});

test('MEETINGS-01: a row is named after the people in it, searchable by their words, and opens its first lines with the total', async () => {
  const ms = [meeting('m1', 'Google Meet abc-defg-hij — 1/1/2027', 'google-meet'), meeting('m2', 'Zoom 812 — 1/1/2027')];
  const backend = historyBackend(ms, {
    m1: Array.from({ length: 60 }, (_, i) => seg(i, i % 2 ? 'You' : 'Dana Reed (Acme)')), m2: [seg(1, 'You')],
  });
  const h = await openHistory(backend);
  const rows = h.els.groups.children.flatMap((s) => s.children[1].children);
  const name = (r) => r.children[0].children[1].textContent;
  assert.deepEqual(rows.map(name), ['Dana Reed (Acme)', 'Only you']);
  const full = rows[0].children.at(-1);
  const open = rows[0].children[3].children[0];
  assert.equal(full.hidden, true, 'the transcript is folded');
  open.listeners.click();
  await settle(40);
  assert.equal(full.hidden, false);
  assert.match(full.textContent, /line 0[\s\S]*line 3Showing 4 of 60 lines/);
  open.listeners.click();
  assert.equal(full.hidden, true);
  h.els.search.value = 'line 30'; h.els.search.listeners.input();
  assert.deepEqual(rows.map((r) => r.hidden), [false, true]);
  assert.equal(h.els['docs-body'].hidden, true, 'the documents are one line');
  h.els['docs-fold'].listeners.click();
  assert.equal(h.els['docs-body'].hidden, false);
});

test('EXPORT-01: Export all includes every meeting in the account, not only the loaded page', async () => {
  const meetings = [meeting('m1', 'One'), meeting('m2', 'Two'), meeting('m3', 'Three'), meeting('m4', 'Four'), meeting('m5', 'Five')];
  const segments = Object.fromEntries(meetings.map((m, k) => [m.id, [seg(k * 10), seg(k * 10 + 1, 'Bo')]]));
  const backend = historyBackend(meetings, segments);
  const h = await openHistory(backend);
  assert.equal(cardButton(h.els, DL).length, 2, 'only the first page is loaded on screen');
  await h.els['export-all'].listeners.click();
  await settle(120);
  assert.equal(h.downloads.length, 1);
  const { name, blob } = h.downloads[0];
  assert.match(name, /^MeetMemo 5 meetings \d{4}-\d{2}-\d{2}\.zip$/);
  const files = await unzip(blob);
  assert.equal(files['Claude.txt'].match(/Claude reply/g).length, 5);
  const text = files['Transcript.txt'];
  const titles = ['One', 'Two', 'Three', 'Four', 'Five'];
  const at = titles.map((t) => text.indexOf(`${t}\n`));
  assert.ok(at.every((i) => i >= 0), 'every meeting is in the file');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'newest first, as listed');
  assert.equal(text.split('Exported from MeetMemo').length - 1, 1);
  assert.equal(h.els['export-status'].className, 'notice ok');
  assert.match(h.els['export-status'].textContent, /Exported 5 meetings\./);
  assert.equal(h.els['export-all'].disabled, false);
});

test('EXPORT-01: Export all names a meeting it could not load instead of dropping it silently', async () => {
  const meetings = [meeting('m1', 'One'), meeting('m2', 'Two')];
  const backend = historyBackend(meetings, { m1: [seg(1)], m2: [seg(2)] });
  backend.st.failSegmentsFor.add('m2');
  const h = await openHistory(backend);
  await h.els['export-all'].listeners.click();
  await settle(120);
  assert.equal(h.downloads.length, 1);
  const text = (await unzip(h.downloads[0].blob))['Transcript.txt'];
  assert.match(text, /^One\n/);
  assert.doesNotMatch(text, /Two\n/);
  assert.equal(h.els['export-status'].className, 'notice warn');
  assert.match(h.els['export-status'].textContent, /Exported 1 meeting\..*couldn't load "Two"/);
});

test('EXPORT-01: the Meetings page has the Export all control', () => {
  const html = read('history.html');
  assert.match(html, /id="export-all"[^>]*>[\s\S]*?Export all/);
  assert.match(html, /id="export-status"[^>]*role="status"/);
});

// ---------------------------------------------------------------- panel pause button

test('PANEL-PAUSE-01: paused shows a resume (play) icon; transcribing shows the pause (||) icon', () => {
  const content = read('content.js');
  const once = (s) => assert.equal(content.split(s).length - 1, 1, s.slice(0, 80));
  once('function Hke({id:e,isPaused:t})');
  once('(t?vh.default.createElement("svg",{xmlns:"http://www.w3.org/2000/svg",height:"32px",viewBox:"0 0 24 24",width:"32px","data-meetmemo-paused":"","aria-label":"Transcript paused"}');
  once(':vh.default.createElement(Uke,{fill:"rgba(255, 140, 0, 0.9)"}))');
  assert.equal(content.split('createElement(Uke,').length - 1, 1, 'the || icon is only used while transcribing');
  // Paused keeps the orange filled circle and its tooltip.
  once('t?"border-[rgba(255,140,0,1)] bg-[rgba(255,140,0,0.9)]":""');
  once('defaultMessage:"Transcript is paused; click again to resume"');
});

test('EXPORT-01: a server without a Claude history still gives the transcript; other failures fail the download', async () => {
  const F = loadFormat();
  const fails = (code) => ({ getClaudeLog: async () => { throw Object.assign(Error(code), { code }); } });
  const older = await F.exportParts(fails('route_not_found'), meeting('m1', 'Café'), [seg(1)], { uid: 'A' }, { texts: ['Translated line'] });
  assert.match(older.Transcript, /Translated line/);
  assert.match(older.Claude, /No Claude interactions were saved/);
  await assert.rejects(F.exportParts(fails('internal_error'), meeting('m1', 'Café'), [], { uid: 'A' }), /internal_error/);
});

test('COST-UI-01: a meeting with a count shows its cost and tokens, with the breakdown under the row', async () => {
  const counted = { ...meeting('m1', 'Standup'), aiUsage: { usd: 0.4231, tokens: { input: 200_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 40_000 }, by: { buttons: { usd: 0.4, calls: 3 }, cards: { usd: 0.02, calls: 9 }, live: { usd: 0.0031, calls: 1 } } } };
  const h = await openHistory(historyBackend([counted, meeting('m2', 'Older')], {}));
  const buttons = cardButton(h.els, 'API cost and tokens for this meeting');
  assert.equal(buttons.length, 1, 'no button on a meeting with nothing counted');
  assert.equal(buttons[0].textContent, '$0.42 · 1.3M tokens');
  const row = h.els.groups.children[0].children[1].children[0];
  const panel = row.children.at(-1);
  assert.equal(panel.hidden, true);
  buttons[0].listeners.click();
  assert.equal(panel.hidden, false);
  assert.match(panel.textContent, /Buttons\$0\.40Cards and closing check\$0\.02Total\$0\.421,250,000 tokens: 200,000 input, 10,000 output/);
});
