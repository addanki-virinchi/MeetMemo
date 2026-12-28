// EXPORT-01 (saved transcripts as .txt, ui/format.js + history.js) and PANEL-PAUSE-01 (the
// panel's pause button shows its state).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, runClassic, runModulePage, loadApiClient, settle, json, read } from './harness.mjs';

const loadFormat = (browser = createBrowser()) => runClassic(['ui/format.js'], { chrome: browser.chromeFor() }).MeetMemoFormat;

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
  F.chooseExport = async () => 'Transcript';
  const downloads = [];
  F.downloadText = (name, text) => downloads.push({ name, text }); // the real one needs a browser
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
  assert.equal(F.exportFileName('a/b:c?', new Date('2027-01-02T00:00:00Z')), 'MeetMemo a-b-c- 2027-01-02.txt');
  assert.equal(F.exportFileName('Standup', null, '(hi)'), 'MeetMemo Standup transcript (hi).txt');
});

// ---------------------------------------------------------------- Meetings page

test('EXPORT-01: each meeting card downloads its whole transcript as .txt', async () => {
  const backend = historyBackend([meeting('m1', 'Standup')], { m1: Array.from({ length: 1201 }, (_, i) => seg(i)) });
  const h = await openHistory(backend);
  const [btn] = cardButton(h.els, 'Download meeting files');
  assert.ok(btn, 'card has a download button');
  await btn.listeners.click();
  await settle(40);
  assert.equal(h.downloads.length, 1);
  assert.equal(h.downloads[0].name, `MeetMemo Standup ${new Date(1_790_000_000_000).toISOString().slice(0, 10)} Transcript.txt`);
  const body = h.downloads[0].text.split('\n').filter((l) => /^\[/.test(l));
  assert.equal(body.length, 1201, 'every page of segments is included');
  assert.match(h.downloads[0].text, /^Standup\n/);
  assert.match(h.downloads[0].text, /Exported from MeetMemo\n$/);
  assert.equal(btn.disabled, false);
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
  assert.equal(cardButton(h.els, 'Download meeting files').length, 2, 'only the first page is loaded on screen');
  await h.els['export-all'].listeners.click();
  await settle(120);
  assert.equal(h.downloads.length, 1);
  const { name, text } = h.downloads[0];
  assert.match(name, /^MeetMemo 5 meetings \d{4}-\d{2}-\d{2} Transcript\.txt$/);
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
  assert.match(h.downloads[0].text, /^One\n/);
  assert.doesNotMatch(h.downloads[0].text, /Two\n/);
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

test('Separate TXT files and bulk ZIP contain only their own sections', async () => {
  const F = runClassic(['ui/format.js'], { Blob }).MeetMemoFormat;
  const m = meeting('m1', 'Café');
  const api = {
    listCards: async () => ({ all: [{ id: 'a', text: 'Price?', kind: 'answer', opened: true,
      spoken: { say: 'Card reply' } }, { id: 'b', text: 'Untapped', kind: 'ask' }] }),
    getClaudeLog: async () => ({ entries: [{ kind: 'ask', question: 'How?', text: 'Claude reply' }] }),
    getCardsLog: async () => ({ entries: [
      { event: 'sort', at: 1, model: 'claude-haiku-5-5', madeBy: { model: 'claude-haiku-5-5', effort: 'medium' }, ms: 900, top: { text: 'Price?' }, cards: [
        { kind: 'answer', text: 'Price?', score: 9, from: 2, to: 1 }, { kind: 'ask', text: 'Untapped', score: 3, flag: 'covered', from: 1, to: 2 }] },
      { event: 'open', at: 2, kind: 'answer', text: 'Price?', position: 1, source: 'ready', ms: 40 },
      { event: 'copy', at: 3, kind: 'answer', text: 'Price?' }] }),
  };
  const p = await F.exportParts(api, m, [seg(1)], 'A', 'All', { texts: ['Transcript only'] });
  assert.match(p.Transcript, /Transcript only/);
  assert.doesNotMatch(p.Transcript, /Card reply|Claude reply/);
  assert.match(p.Cards, /Price\?[\s\S]*Card reply[\s\S]*Suggestions without saved answers[\s\S]*Untapped/);
  assert.doesNotMatch(p.Cards, /Claude reply|Transcript only/);
  assert.match(p.Claude, /How\?[\s\S]*Claude reply/);
  assert.doesNotMatch(p.Claude, /Card reply|Transcript only/);
  // LEARN-01: the Learning Log file (F27): sorts with scores, flags and moves, then what was used.
  assert.match(p['Learning log'], /Learning log \(3 entries\)/);
  assert.match(p['Learning log'], /Sorted 2 cards · Haiku 5\.5[\s\S]*Cards made on Haiku 5\.5, medium effort[\s\S]*Top card: Price\?[\s\S]*2 → 1\. \[Answer · score 9\] Price\?[\s\S]*1 → 2\. \[Ask · score 3 · already covered\] Untapped/);
  assert.match(p['Learning log'], /Opened \[Answer\] · shown at 1 · ready answer, 40 ms Price\?[\s\S]*Copied \[Answer\] Price\?/);
  assert.doesNotMatch(p['Learning log'], /Card reply|Claude reply|Transcript only/);
  const older = await F.exportParts({ getCardsLog: async () => { throw Object.assign(Error('x'), { code: 'route_not_found' }); } }, m, [], 'A', 'Learning log');
  assert.match(older['Learning log'], /No card sorting or card use was logged/);
  const archive = Buffer.from(await F.zipSections(p).arrayBuffer());
  let pos = 0;
  for (const name of ['Transcript', 'Cards', 'Claude', 'Learning log']) {
    assert.equal(archive.readUInt32LE(pos), 0x04034b50);
    const length = archive.readUInt32LE(pos + 18), n = archive.readUInt16LE(pos + 26);
    pos += 30;
    assert.equal(archive.toString('utf8', pos, pos + n), name + '.txt');
    pos += n;
    assert.equal(archive.toString('utf8', pos, pos + length), p[name]);
    pos += length;
  }
  assert.equal(archive.readUInt32LE(pos), 0x02014b50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.equal(archive.readUInt16LE(archive.length - 12), 4);
  await assert.rejects(F.exportParts({ listCards: async () => { throw Error('unavailable'); } }, m, [], 'A', 'Cards'), /unavailable/);
});
