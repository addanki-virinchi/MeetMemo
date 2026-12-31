// The four buttons above the Ask box (F36): the real sync/assist-dock.js in a small fake page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, read, runClassic, settle } from './harness.mjs';

function page() {
  const hosts = [];
  const make = (tag) => {
    const e = {
      tagName: tag, className: '', childNodes: [], parentNode: null, attrs: {}, dataset: {}, style: {}, hidden: false, on: {}, _text: '', isConnected: true,
      get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.childNodes = []; },
      get lastChild() { return this.childNodes.at(-1); },
      classList: { toggle() {}, add() {} },
      append(...cs) { for (const c of cs) { const n = typeof c === 'string' ? { textContent: c } : c; if (n.parentNode) n.parentNode.childNodes = n.parentNode.childNodes.filter((x) => x !== n); n.parentNode = this; this.childNodes.push(n); } },
      replaceChildren(...cs) { this._text = ''; this.childNodes = []; this.append(...cs); },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      toggleAttribute(k, v) { if (v) this.attrs[k] = ''; else delete this.attrs[k]; },
      hasAttribute(k) { return k in this.attrs; },
      addEventListener(n, f) { this.on[n] = f; },
      focus() {},
      click() { if (!this.disabled) this.on.click?.({ stopPropagation() {} }); },
      attachShadow() { this.shadowRoot = make('#shadow'); this.shadowRoot.host = this; return this.shadowRoot; },
      all() { return this.childNodes.flatMap((c) => (c.childNodes ? [c, ...c.all()] : [])); },
      find(cls) { return this.all().find((c) => String(c.className).split(' ').includes(cls)); },
    };
    return e;
  };
  return {
    add(sel) { const h = make('div'); h.sel = sel; hosts.push(h); return h; },
    document: {
      documentElement: make('html'), createElement: make, createElementNS: (ns, t) => make(t), addEventListener() {}, getElementById: () => null,
      querySelectorAll: (sel) => hosts.filter((h) => h.sel === sel),
    },
  };
}

async function open(reply, extra = {}) {
  const browser = createBrowser();
  const dom = page();
  const sent = [];
  browser.connectListeners.add((p) => {
    if (p.name !== 'meetmemo-assist') return;
    p.onMessage.addListener((m) => {
      if (m.type === 'docs') { p.postMessage({ reqId: m.reqId, ok: true, data: { active: 0, total: 0 } }); return; }
      sent.push(JSON.parse(JSON.stringify(m)));
      const post = (x) => p.postMessage({ reqId: m.reqId, ...x });
      const r = reply(m, post);
      if (r) post(r); // none: the test answers later, through `post`
    });
  });
  const main = dom.add('[data-meetmemo-assist]');
  const row = dom.add('[data-meetmemo-quick]');
  runClassic(['sync/assist-dock.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: class { observe() {} },
    requestAnimationFrame() {},
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
    ...extra,
  });
  await new Promise((r) => setTimeout(r, 200));
  const buttons = row.shadowRoot.all().filter((e) => e.tagName === 'button');
  const tap = async (b) => { b.click(); await new Promise((r) => setTimeout(r, 30)); await settle(); };
  return { sent, buttons, tap, ui: main.shadowRoot, named: (t) => main.shadowRoot.all().find((e) => e.tagName === 'button' && e.textContent === t && !e.hidden), text: () => main.shadowRoot.find('md').textContent };
}

test('FOUR-01: Q, A, Concerns and Close: one press, one request, one line to say; the earlier answers stay above', async () => {
  const p = await open((m) => ({ ok: true, data: { text: `${m.action} line`, effort: 'low', ...(m.action === 'concerns' ? { concern: 'Paying twice' } : { why: 'Never asked', covered: ['Budget'] }) } }));
  assert.deepEqual(p.buttons.map((b) => b.textContent), ['Q', 'A', 'Concerns', 'Close']);
  assert.ok(p.buttons.every((b) => b.attrs['aria-label'].length > 10), 'each says what it does');
  assert.match(read('sync/assist-dock.js'), /QUICK_CSS = `[\s\S]*?button \{[^}]*height: 29px;/, 'one slim line: the room goes to the answers');
  await p.tap(p.buttons[0]);
  assert.equal(p.text(), 'next line');
  assert.equal(p.ui.find('note').hidden, true, 'Q shows only the question, no Why or Covered');
  for (const b of p.buttons.slice(1, 3)) await p.tap(b);
  assert.deepEqual(p.sent.map((m) => m.action), ['next', 'answer', 'concerns']);
  assert.equal(p.buttons[2].attrs['aria-pressed'], 'true');
  assert.equal(p.buttons[0].attrs['aria-pressed'], 'false');
  assert.equal(p.ui.find('past').childNodes.length, 2, 'the earlier answers stay above');
  assert.equal(p.text(), 'concerns line');
  assert.equal(p.ui.find('note').textContent, 'Their concern: Paying twice');
  assert.deepEqual(p.ui.find('foot').childNodes.filter((b) => !b.hidden).map((b) => b.textContent), ['Copy', 'Regenerate'], 'nothing else to choose');
  await p.tap(p.buttons[3]);
  assert.equal(p.sent[3].action, 'close');
  assert.deepEqual(p.sent[3].previous.at(-1), { action: 'concerns', text: 'concerns line' });
});

test('FOUR-02: a server that can answer neither Concerns nor questions says so; the row sits in the panel right above the Ask box', async () => {
  const p = await open(() => ({ ok: false, error: { code: 'concerns_unsupported' } }));
  await p.tap(p.buttons[2]);
  assert.match(p.ui.find('error').textContent, /does not have Concerns yet/);
  assert.equal(p.buttons.some((b) => b.disabled), false, 'the others can be used at once');

  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  const engine = ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async () => ({}) },
    authority: { getUser: async () => ({ uid: 'A' }), getAuth: async () => ({ idToken: 't', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }) },
    baseUrl: 'http://api.test', segmentDocId: async (id) => id,
    fetchImpl: async () => Response.json({ error: 'invalid_request' }, { status: 400 }),
  });
  const code = (action) => engine.run({ action, meeting: { sessionId: 's' }, lines: [] }).then(() => null, (e) => e.code);
  assert.equal(await code('concerns'), 'concerns_unsupported');
  assert.equal(await code('next'), 'invalid_request');

  const at = 'className:"mm-composer mt-auto shrink-0"},ie.default.createElement("div",{"data-meetmemo-quick":"",className:"mm-quick-host"}),';
  assert.equal(read('content.js').split(at).length - 1, 1);
  assert.match(read('ui/widget-theme.css'), /\.mm-quick-host\[data-tray\]/, 'room for attached pictures');
});

test('FOUR-06: on a server from before the Concerns button, one press still gives a line: it is asked as a question', async () => {
  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  const sent = [];
  let said = '';
  const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const engine = ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async () => ({}) },
    authority: { getUser: async () => ({ uid: 'A', displayName: 'Sam Lee' }), getAuth: async () => ({ idToken: 't', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }), drain: async () => { sent.push('drain'); } },
    baseUrl: 'http://api.test', segmentDocId: async (id) => id,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      sent.push({ path: new URL(url).pathname, body });
      if (url.endsWith('/ai/assist')) return Response.json({ error: 'invalid_request' }, { status: 400 });
      return new Response(sse('meta', { threadId: 't1' }) + sse('delta', { text: said }) + sse('done', { status: 'complete' }), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const press = () => engine.run({ action: 'concerns', meeting: { sessionId: 's' }, lines: [], userName: 'Sam' });
  said = 'Their concern: **Paying twice for the same work.**\n\nYou said the last team charged twice. [[cite:3]] I bill once a month.';
  const r = await press();
  assert.equal(r.concern, 'Paying twice for the same work');
  assert.equal(r.text, 'You said the last team charged twice. I bill once a month.', 'no citation, no label');
  assert.equal(sent.length, 3);
  assert.equal(sent[1], 'drain', 'the newest lines are saved before it reads the call');
  assert.equal(sent[2].path, '/v1/meetings/m1/ai/ask');
  assert.equal(sent[2].body.context, 'meeting', 'with the documents');
  assert.equal(sent[2].body.threadId, undefined, 'not part of the chat');
  assert.match(sent[2].body.question, /I am Sam;/);
  assert.ok(ctx.MeetMemoAssist.concernsQuestion('x'.repeat(200)).length < 2000, 'fits the question limit');
  const { MeetMemoFormat } = runClassic(['ui/format.js'], { chrome: createBrowser().chromeFor() });
  const saved = MeetMemoFormat.claudeText([{ kind: 'ask', source: 'meeting', at: 1, question: sent[2].body.question, text: 'Their concern: Cost\nI bill once.', status: 'complete' }]);
  assert.match(saved, /Concerns\n {3}Claude: Their concern: Cost/, 'the download says Concerns, without the long instruction');
  assert.doesNotMatch(saved, /You asked|Ask me anything/);
  said = 'Their concern: none\nIs there anything about this that still bothers you?';
  assert.deepEqual(JSON.parse(JSON.stringify(await press())), { action: 'concerns', concern: '', text: 'Is there anything about this that still bothers you?', skipped: [], model: 'claude-opus-5-6', effort: 'low' });
  said = 'I bill once a month.';
  assert.equal((await press()).text, 'I bill once a month.', 'an answer without the label is still shown');
});

test('FOUR-07: after a Concerns answer the other buttons still work on a server from before that button', async () => {
  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  const bodies = [];
  const engine = ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async () => ({}) },
    authority: { getUser: async () => ({ uid: 'A', displayName: 'Sam Lee' }), getAuth: async () => ({ idToken: 't', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }) },
    baseUrl: 'http://api.test', segmentDocId: async (id) => id,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.previous?.some((p) => p.action === 'concerns')) return Response.json({ error: 'invalid_request' }, { status: 400 });
      return Response.json({ text: 'What would a good first month look like?' });
    },
  });
  const lines = [{ sourceId: 'c/1', speaker: 'Dana', text: 'Our orders fell by half.', ts: 1000 }];
  const previous = [{ action: 'next', text: 'Earlier question?' }, { action: 'concerns', text: 'I bill once a month.' }];
  const r = await engine.run({ action: 'next', meeting: { sessionId: 's' }, lines, previous });
  assert.equal(r.text, 'What would a good first month look like?');
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].previous.map((p) => p.action), ['next'], 'only the Concerns answer is left out');
  assert.equal(bodies[1].lines[0].text, 'Our orders fell by half.', 'the conversation is still sent');
  assert.equal(bodies[1].accountName, 'Sam Lee');
});

test('FOUR-08: a press first takes over what the Transcript tab shows; Concerns also saves the newest lines', async () => {
  const steps = [];
  const p = await open(() => ({ ok: true, data: { text: 'x' } }), {
    MEETMEMO_SYNC: {
      currentMeeting: () => ({ sessionId: 'tab-1' }), userName: () => null,
      catchUp: () => { steps.push('catchUp'); }, flush: async () => { steps.push('flush'); }, recentLines: () => { steps.push('lines'); return []; },
    },
  });
  await p.tap(p.buttons[0]);
  assert.deepEqual(steps, ['catchUp', 'lines']);
  steps.length = 0;
  await p.tap(p.buttons[2]);
  assert.equal(p.sent.at(-1).action, 'concerns');
  assert.deepEqual(steps, ['catchUp', 'flush', 'lines']);
});

test('FOUR-03: a saved Sonnet 5.5 or Opus 5.5 moves to 5.6 for the Claude tab and Cards; everything else is kept', async () => {
  const { MeetMemoAssist } = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  const moved = async (prefs) => {
    let saved = null;
    await MeetMemoAssist.moveRetired({ get: async () => (prefs ? { meetmemo_prefs: prefs } : {}), set: async (o) => { saved = JSON.parse(JSON.stringify(o.meetmemo_prefs)); } });
    return saved;
  };
  assert.deepEqual(await moved({ aiModel: 'claude-opus-5-5', aiEffort: 'high', cardsModel: 'claude-sonnet-5-5' }), { aiModel: 'claude-opus-5-6', aiEffort: 'high', cardsModel: 'claude-sonnet-5-6' });
  assert.equal(await moved({ aiModel: 'claude-haiku-5-5' }), null, 'nothing to move, nothing written');
  assert.equal(await moved(null), null);
});

test('FOUR-05: with Cards off the Claude tab shows the low-credit line, with a way to the cost card', async () => {
  let line = '';
  const opened = [];
  const heard = {};
  const p = await open(() => ({ ok: true, data: { text: 'x' } }), {
    window: { addEventListener: (n, f) => { heard[n] = f; }, dispatchEvent() {} },
    MEETMEMO_CARDS: { closeAlert: () => false, closeSeen() {}, creditLine: () => line },
    MEETMEMO_LINKS: { openPage: (...a) => opened.push(a) },
  });
  const low = p.ui.find('low');
  assert.equal(low.hidden, true);
  line = '$24 left.';
  heard['meetmemo-close-alert']();
  assert.deepEqual([low.hidden, low.childNodes[0].textContent], [false, '$24 left.']);
  low.childNodes[1].click();
  assert.equal(JSON.stringify(opened), '[["settings",{"section":"cost"}]]');
});

test('FOUR-04: the Close button shows the "!" the Cards model raises; one press asks the Claude tab for the line and the sign is gone', async () => {
  let alert = false;
  let seen = 0;
  const heard = {};
  const p = await open((m) => ({ ok: true, data: { text: `${m.action} line`, effort: 'low' } }), {
    window: { addEventListener: (n, f) => { heard[n] = f; }, dispatchEvent() {} },
    MEETMEMO_CARDS: { closeAlert: () => alert, closeSeen: () => { seen += 1; alert = false; } },
  });
  const close = p.buttons[3];
  const bang = close.find('bang');
  assert.equal(bang.hidden, true);
  assert.ok(p.buttons.slice(0, 3).every((b) => !b.find('bang')), 'only on Close');
  alert = true;
  heard['meetmemo-close-alert']();
  assert.equal(bang.hidden, false);
  assert.equal(close.textContent, 'Close', 'no extra words');
  assert.match(close.attrs['aria-label'], /^Time to close\./);
  await p.tap(p.buttons[0]);
  assert.deepEqual([seen, bang.hidden], [0, false], 'another button leaves it');
  await p.tap(close);
  assert.deepEqual([seen, bang.hidden, p.sent.at(-1).action, p.text()], [1, true, 'close', 'close line']);
  assert.doesNotMatch(close.attrs['aria-label'], /Time to close/);
});

test('LINE-07: when an answer breaks off, what was on the screen stays, with one line under it', async () => {
  let post;
  const p = await open((m, send) => { post = send; });
  const show = async (x) => { post(x); await settle(); };
  const shown = () => p.ui.find('foot').childNodes.filter((b) => !b.hidden).map((b) => b.textContent);
  await p.tap(p.buttons[1]);
  await show({ type: 'progress', text: 'The audit is 400 dollars.', question: 'What would it cost?' });
  await show({ ok: false, error: { code: 'network' } });
  assert.equal(p.text(), 'The audit is 400 dollars.');
  assert.equal(p.ui.find('q').textContent, '“What would it cost?”');
  assert.equal(p.ui.find('error').textContent, 'The rest of this answer didn’t arrive.');
  assert.doesNotMatch(p.ui.find('label').textContent, /couldn’t answer/);
  assert.equal(p.ui.find('foot').hidden, false);
  assert.deepEqual(shown(), ['Try again']);
  await p.tap(p.named('Try again'));
  assert.equal(p.sent[1].action, 'answer');
  assert.deepEqual(p.sent[1].previous, [], 'half a line is not an earlier answer');
  assert.equal(p.ui.find('skeleton').hidden, false);
  await show({ ok: false, error: { code: 'network' } });
  assert.match(p.ui.find('error').textContent, /Can't reach the MeetMemo server/, 'nothing on the screen yet: the reason');
  assert.match(p.ui.find('label').textContent, /couldn’t answer/);
});

test('LINE-05: each finished sentence is on the screen while Claude still writes; the client\'s question stands above it from the start', async () => {
  let post;
  const p = await open((m, send) => { post = send; });
  const show = async (x) => { post(x); await settle(); };
  await p.tap(p.buttons[1]);
  assert.equal(p.ui.find('skeleton').hidden, false);
  await show({ type: 'progress', text: 'The audit is 400 dollars.', question: 'What would it cost?' });
  assert.equal(p.text(), 'The audit is 400 dollars.');
  assert.equal(p.ui.find('skeleton').hidden, true);
  assert.equal(p.ui.find('q').textContent, '“What would it cost?”', 'the line does not move down later');
  assert.equal(p.ui.find('foot').hidden, true, 'Copy waits for the whole line');
  await show({ ok: true, data: { found: true, question: 'What would it cost?', text: 'The audit is 400 dollars. Shall we start Monday?' } });
  assert.equal(p.text(), 'The audit is 400 dollars. Shall we start Monday?');
  assert.equal(p.ui.find('q').textContent, '“What would it cost?”');
  assert.equal(p.ui.find('foot').hidden, false);
  await p.tap(p.buttons[0]);
  assert.deepEqual(p.sent[1].previous, [{ action: 'answer', text: 'The audit is 400 dollars. Shall we start Monday?' }]);
  await show({ type: 'progress', text: 'Who signs off?' });
  assert.equal(p.ui.find('q').hidden, true);
  await show({ ok: false, error: { code: 'network' } });
  assert.equal(p.ui.find('error').hidden, false);
});
