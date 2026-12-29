// CARDS-* (version 3 Cards tab, MeetMemo-v3-Cards-spec.md): turn detection in the meeting tab,
// the tab -> worker -> backend pass pipeline, the Cards tab port (open / dismiss / seen), the
// bundle anchors that add the third tab, and the export. Real extension files, fake backend; no
// network, browser or account data. The backend's own rules are in backend/test/cards.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, runClassic, json, read, settle } from './harness.mjs';

// ---------------------------------------------------------------- detector: every finished turn

test('CARDS-DET-01: every settled turn is reported (statements too); history and paused captions are not', () => {
  let t = 1_000_000;
  const timers = new Map();
  let n = 0;
  const turns = [];
  let paused = false;
  const ctx = runClassic(['sync/live-detect.js'], {});
  const d = ctx.MeetMemoLiveDetect.createDetector({
    onCandidate() {},
    onTurn: (x) => turns.push(x),
    isPaused: () => paused,
    now: () => t,
    setTimer: (f, ms) => { const id = ++n; timers.set(id, { f, at: t + ms }); return id; },
    clearTimer: (id) => timers.delete(id),
  });
  const advance = (ms) => {
    const end = t + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      t = next[1].at;
      next[1].f();
    }
    t = end;
  };
  d.observe({ sourceId: 'h1', speaker: 'Dana', text: 'an old line replayed on reconnect', ts: t, history: true });
  d.observe({ sourceId: 'a', speaker: 'Dana', text: "We are getting worried about the new listing.", ts: t });
  advance(800);
  assert.equal(turns.length, 1, 'a statement is a turn');
  assert.equal(turns[0].sourceId, 'a');
  assert.equal(turns[0].speaker, 'Dana');
  d.observe({ sourceId: 'b', speaker: 'Radu', text: 'I hear you.', ts: t });
  d.observe({ sourceId: 'c', speaker: 'Dana', text: 'So are you still optimistic', ts: t }); // speaker change settles b
  assert.equal(turns.length, 2);
  paused = true;
  advance(800);
  assert.equal(turns.length, 2, 'nothing while paused');
});

// ---------------------------------------------------------------- tab -> worker -> backend

function backend() {
  const meetings = new Map();
  const st = { n: 0, requests: [], passGate: null, pass: null };
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    const uid = (opts.headers?.Authorization || '').replace('Bearer tok-', '');
    st.requests.push({ method: opts.method || 'GET', path: u.pathname, body, uid });
    if (u.pathname === '/healthz') return json(200, { ok: true, features: ['ai-live', 'ai-cards'] });
    if (!uid) return json(401, { error: 'unauthenticated' });
    if (u.pathname === '/v1/meetings' && opts.method === 'POST') {
      const id = `meeting-${++st.n}`;
      meetings.set(id, { ownerId: uid });
      return json(201, { id });
    }
    const m = u.pathname.match(/^\/v1\/meetings\/([^/]+)(\/.*)?$/);
    const tail = m?.[2] || '';
    if (tail === '/segments') return json(200, { written: body.segments.length, stale: 0 });
    if (tail === '/ai/cards/pass') {
      if (st.passGate) await st.passGate;
      if (st.passFail) return json(502, { error: st.passFail, message: 'Claude could not answer.' });
      return json(200, st.pass ? st.pass(body) : { enabled: true, gateOpen: true, warning: null, cards: [{ id: 'kw1', kind: 'answer', type: 'worry', text: 'Still optimistic?', mentions: 1, status: 'open', rank: 1, points: 70 }] });
    }
    if (tail === '/ai/cards' && !opts.method) return json(200, st.list || { enabled: true, gateOpen: false, cards: [], all: [] });
    if (tail === '/ai/cards/sort' || tail === '/ai/cards/ready') {
      const which = tail.endsWith('sort') ? 'sort' : 'ready';
      if (st[`no_${which}`]) return json(404, { error: 'route_not_found' });
      if (st[`${which}Gate`]) await st[`${which}Gate`];
      return json(200, st[which] ? st[which](body) : { enabled: true, gateOpen: true, cards: [], at: Date.now() });
    }
    if (/\/ai\/cards\/[^/]+\/used$/.test(tail)) return st.no_used ? json(404, { error: 'route_not_found' }) : json(200, { ok: true });
    const open = tail.match(/^\/ai\/cards\/([^/]+)\/open$/);
    if (open) return json(200, { card: { id: open[1], kind: 'answer', type: 'worry', text: 'Still optimistic?', opened: true, spoken: { say: "Yes, I'm still optimistic.", ask: 'How did the 24 ratings come in?' } } });
    if (/\/ai\/cards\/[^/]+\/dismiss$/.test(tail)) return json(200, { card: { dismissed: true } });
    if (tail === '/ai/cards/close') return st.close ? json(200, st.close(body)) : json(404, { error: 'not_found' });
    if (tail === '/ai/cards/seen') return json(200, { updated: body.ids.length });
    if (tail === '/ai/live/answer') return json(500, { error: 'should_not_be_called' });
    if (tail === '/ai/live') return json(200, { enabled: true, cards: [] });
    if (!tail) return json(200, { id: m[1] });
    throw new Error(`unexpected ${opts.method} ${u.pathname}`);
  };
  return { meetings, st, fetchImpl, passes: () => st.requests.filter((r) => r.path.endsWith('/ai/cards/pass')) };
}

const WORKER_FILES = ['meetmemo.config.js', 'extension-auth/session.js', 'extension-auth/sessionAuthority.js', 'sync/segment-id.js', 'sync/worker.js', 'sync/live-worker.js', 'sync/cards-worker.js'];
const WEB = { AbortController, TextDecoder, ReadableStream, Response, Headers, Intl };
const signIn = (w, uid) => w.MeetMemoSync.authority.commitLogin({ uid, email: `${uid.toLowerCase()}@x.test`, idToken: `tok-${uid}`, refreshToken: `r-${uid}`, expiresIn: 3600, displayName: 'Radu Pop' });

function meetTab(browser, { code = 'abc-defg-hij', sessionId = 'tab-1' } = {}) {
  const handlers = {};
  let interval;
  const ss = new Map();
  const ctx = runClassic(['extension-auth/session.js', 'extension-auth/localBridge.js', 'extension-auth/links.js', 'sync/live-detect.js', 'sync/platforms.js', 'sync/content.js'], {
    chrome: browser.chromeFor({ url: `https://meet.google.com/${code}`, tab: { id: 7, index: 2, windowId: 1 } }),
    location: { host: 'meet.google.com', pathname: `/${code}` },
    sessionStorage: { getItem: (k) => ss.get(k) ?? null, setItem: (k, v) => ss.set(k, v) },
    crypto: { randomUUID: () => sessionId, subtle: globalThis.crypto.subtle },
    document: { documentElement: { addEventListener: (n, f) => { handlers[n] = f; } } },
    addEventListener: (n, f) => { handlers[n] = f; },
    setInterval: (f) => { interval = f; return 1; },
    clearInterval() {},
  });
  return {
    ctx,
    speak: (id, text, version = 1, deviceName = 'Dana') => handlers['MeetMemo-message']({ detail: { type: 'speech', messages: [{ messageId: id, text, messageVersion: version, deviceName }] } }),
    flush: () => interval(),
  };
}

async function waitFor(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 15)); }
  return false;
}

// `prefs`: Cards are off unless Settings turned them on (F38), so most tests turn them on.
async function setup(prefs = { cardsEnabled: true }) {
  const browser = createBrowser();
  if (prefs) await browser.local.set({ meetmemo_prefs: prefs });
  const be = backend();
  const worker = runClassic(WORKER_FILES, { chrome: browser.chromeFor({ url: 'chrome-extension://ext/service-worker.js' }), fetch: be.fetchImpl, ...WEB });
  worker.MEETMEMO_CONFIG.cardsIntervalMs = 1000; // the real 7 s interval is covered by CARDS-INTERVAL-01 with a fake clock
  await signIn(worker, 'A');
  await new Promise((r) => setTimeout(r, 3100)); // past content.js's start-up replay window
  const tab = meetTab(browser);
  tab.speak('cap/0', 'Can you hear me now?', 1, 'Dana');
  tab.flush();
  await waitFor(() => be.meetings.size === 1);
  const meetingId = [...be.meetings.keys()][0];
  const state = () => browser.session.data.get(`meetmemo_cards:A:${meetingId}`);
  return { browser, be, worker, tab, meetingId, state };
}

test('CARDS-E2E-01: a finished turn runs a pass with segment ids and the account name; cards land in session storage', async () => {
  const s = await setup();
  s.tab.speak('cap/1', "We are getting worried about the new listing.", 1, 'Dana');
  assert.ok(await waitFor(() => s.be.passes().length >= 1), 'a pass ran');
  const req = s.be.passes()[0];
  assert.equal(req.path, `/v1/meetings/${s.meetingId}/ai/cards/pass`);
  assert.equal(req.body.accountName, 'Radu Pop');
  assert.ok(req.body.lines.length >= 1);
  assert.ok(req.body.lines.every((l) => /^m2_[0-9a-f]{32}$/.test(l.id)), 'caption ids become segment ids');
  assert.ok(req.body.lines.some((l) => /worried/.test(l.text)));
  assert.ok(await waitFor(() => s.state()?.cards?.length === 1));
  assert.equal(s.state().cards[0].text, 'Still optimistic?');
  assert.equal(s.state().running, false);
  // Version 3 retired live auto-answer: the question never reaches the old route.
  s.tab.speak('cap/2', 'So are you still optimistic about helping us?', 1, 'Dana');
  await waitFor(() => s.be.passes().length >= 2);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.be.st.requests.filter((r) => r.path.endsWith('/ai/live/answer')).length, 0);
});

test('CARDS-E2E-02: turns during a running pass coalesce into exactly one more pass; the Claude switch off stops them', async () => {
  const s = await setup();
  let release;
  s.be.st.passGate = new Promise((r) => { release = r; });
  s.tab.speak('cap/1', "We are getting worried about the new listing.", 1, 'Dana');
  assert.ok(await waitFor(() => s.be.passes().length === 1));
  s.tab.speak('cap/2', 'I feel like we have done all the optimization.', 1, 'Radu Pop');
  s.tab.speak('cap/3', 'The review request campaign has brought in no reviews.', 1, 'Dana');
  s.tab.speak('cap/4', 'So I do not know if you are still optimistic.', 1, 'Radu Pop');
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(s.be.passes().length, 1, 'one pass at a time per meeting');
  s.be.st.passGate = null;
  release();
  assert.ok(await waitFor(() => s.be.passes().length === 2, 6000), 'one more pass with the newest lines');
  assert.ok(s.be.passes()[1].body.lines.some((l) => /review request/.test(l.text)));
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(s.be.passes().length, 2, 'not one per queued turn');

  await s.browser.local.set({ [`meetmemo_autoanswer:A:${s.meetingId}`]: { on: false, at: Date.now() } });
  s.tab.speak('cap/5', 'Orders are really slow for us right now.', 1, 'Dana');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(s.be.passes().length, 2, 'Claude off for this meeting: no passes');
});

test('CARDS-E2E-03: the Cards tab port: watch, open (spoken line), dismiss, seen', async () => {
  const s = await setup();
  s.tab.speak('cap/1', "We are getting worried about the new listing.", 1, 'Dana');
  assert.ok(await waitFor(() => s.state()?.cards?.length === 1));
  const port = s.browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij', tab: { id: 7 } }).runtime.connect({ name: 'meetmemo-cards' });
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  port.postMessage({ type: 'watch', meeting: { sessionId: 'tab-1', platform: 'googlemeet', meetingCode: 'abc-defg-hij' } });
  assert.ok(await waitFor(() => got.some((m) => m.type === 'state' && m.cards?.length === 1)));
  const st = got.find((m) => m.type === 'state');
  assert.equal(st.signedIn, true);
  assert.equal(st.on, true);

  port.postMessage({ type: 'open', reqId: 1, cardId: 'kw1', lines: [], position: 3 });
  assert.ok(await waitFor(() => got.some((m) => m.type === 'result' && m.reqId === 1)));
  const opened = got.find((m) => m.reqId === 1);
  assert.equal(opened.ok, true);
  const openReq = s.be.st.requests.find((r) => r.path.endsWith('/ai/cards/kw1/open'));
  assert.equal(openReq.body.position, 3, 'where the card was shown goes to the Learning Log');
  assert.equal(openReq.body.model, 'claude-haiku-5-5', 'the Cards model');
  // Copy: the words were used (Learning Log only); an older server without the route is fine.
  port.postMessage({ type: 'used', reqId: 4, cardId: 'kw1', action: 'copy' });
  assert.ok(await waitFor(() => got.some((m) => m.reqId === 4)));
  assert.equal(got.find((m) => m.reqId === 4).ok, true);
  assert.deepEqual(s.be.st.requests.find((r) => r.path.endsWith('/ai/cards/kw1/used')).body, { action: 'copy' });
  s.be.st.no_used = true;
  port.postMessage({ type: 'used', reqId: 5, cardId: 'kw1', action: 'copy' });
  assert.ok(await waitFor(() => got.some((m) => m.reqId === 5)));
  assert.equal(got.find((m) => m.reqId === 5).ok, true, 'no route: ignored');
  port.postMessage({ type: 'prepare', reqId: 6, cardId: 'kw1' });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!got.some((m) => m.reqId === 6), 'the old tab-side prepare message is gone');
  assert.equal(opened.data.spoken.ask, 'How did the 24 ratings come in?');
  assert.ok(await waitFor(() => s.state().cards[0].spoken?.say === "Yes, I'm still optimistic."), 'the stored list keeps the spoken line');

  port.postMessage({ type: 'seen', reqId: 2, ids: ['kw1'] });
  assert.ok(await waitFor(() => got.some((m) => m.reqId === 2)));
  assert.deepEqual(s.be.st.requests.find((r) => r.path.endsWith('/ai/cards/seen')).body, { ids: ['kw1'] });

  port.postMessage({ type: 'dismiss', reqId: 3, cardId: 'kw1' });
  assert.ok(await waitFor(() => got.some((m) => m.reqId === 3)));
  assert.ok(await waitFor(() => s.state().cards.length === 0), 'a dismissed card leaves the list');
  assert.ok(s.be.st.requests.some((r) => r.path === `/v1/meetings/${s.meetingId}/ai/cards/kw1/dismiss`));
});

test('CARDS-E2E-04: the worker keeps the pass outcome, reports a failed pass as an error, and never passes on an old warning', async () => {
  const s = await setup();
  s.be.st.pass = () => ({ enabled: true, gateOpen: false, needed: 3, lastPass: { outcome: 'waiting', substance: 0, by: 'local', at: 1 }, cards: [] });
  s.tab.speak('cap/1', 'Hello, can you hear me okay?', 1, 'Dana');
  assert.ok(await waitFor(() => s.state()?.lastPass?.outcome === 'waiting'), 'greetings: waiting');
  assert.equal(s.state().needed, 3);
  assert.equal(s.state().error, null);

  s.be.st.pass = () => ({ enabled: true, gateOpen: true, needed: 3, lastPass: { outcome: 'complete', substance: 3, at: 2 }, cards: [] });
  s.tab.speak('cap/2', 'We want to understand how the rollout to the second warehouse will work.', 1, 'Dana');
  assert.ok(await waitFor(() => s.state()?.lastPass?.outcome === 'complete'), 'a completed pass with no cards');
  assert.deepEqual(s.state().cards, []);

  s.be.st.passFail = 'ai_failed';
  s.tab.speak('cap/3', 'Our main worry is downtime during the switch over weekend.', 1, 'Dana');
  assert.ok(await waitFor(() => s.state()?.error === 'ai_failed'), 'a failed pass is an error');
  assert.equal(s.state().running, false);
  assert.equal(s.state().lastPass.outcome, 'complete', 'the last good outcome is kept');

  // A session state saved by the older version, and an older server that still sends a warning.
  const key = `meetmemo_cards:A:${s.meetingId}`;
  await s.browser.session.set({ [key]: { ...s.state(), warning: 'The documents are prepared for Sarah Lee, but Dana is on this call.', restored: false } });
  s.be.st.list = { enabled: true, gateOpen: true, warning: 'The documents are prepared for Sarah Lee, but Dana is on this call.', cards: [], all: [] };
  const port = s.browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij', tab: { id: 7 } }).runtime.connect({ name: 'meetmemo-cards' });
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  port.postMessage({ type: 'watch', meeting: { sessionId: 'tab-1', platform: 'googlemeet', meetingCode: 'abc-defg-hij' } });
  assert.ok(await waitFor(() => got.some((m) => m.type === 'state')));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(got.filter((m) => m.type === 'state').every((m) => !('warning' in m)), 'the tab never gets a warning');
  assert.equal(got.at(-1).error, 'ai_failed');
  assert.equal(got.at(-1).lastPass.outcome, 'complete');
  s.be.st.passFail = null;
  s.tab.speak('cap/4', 'So what does the timeline for the rollout look like from here?', 1, 'Dana');
  assert.ok(await waitFor(() => s.state()?.error === null && s.state()?.cards?.length === 0 && s.state()?.lastPass?.outcome === 'complete'));
  assert.ok(!('warning' in s.state()), 'the old warning is dropped from the session state');
});

// ---------------------------------------------------------------- bundle anchors, manifest, export

test('CARDS-UI-01: the panel bundle has the Cards tab and its body placeholder exactly once; scripts are loaded', () => {
  const bundle = read('content.js');
  const count = (s) => bundle.split(s).length - 1;
  assert.equal(count('"data-meetmemo-cards-count":""'), 1, 'count placeholder in the tab button');
  assert.equal(count('if(i==="Cards"){'), 1, 'the tab body');
  assert.equal(count('"data-meetmemo-cards":""'), 1);
  assert.equal(count('m({},"Cards")'), 1, 'the tab switches the view');
  const manifest = JSON.parse(read('manifest.json'));
  const sync = manifest.content_scripts.find((c) => c.js.includes('sync/content.js'));
  assert.ok(sync.js.indexOf('sync/cards-dock.js') > sync.js.indexOf('sync/content.js'));
  assert.match(read('service-worker.js'), /'sync\/cards-worker\.js'/);
  assert.match(read('meetmemo.config.js'), /liveAutoAnswer: false/);
});

test('CARDS-UI-02: the export lists every card with its text, source lines, rank, times and state', () => {
  const F = runClassic(['ui/format.js'], { chrome: createBrowser().chromeFor() }).MeetMemoFormat;
  const items = [{ id: 's4', ts: Date.UTC(2026, 11, 4, 15, 1) }];
  const text = F.cardsText([
    { id: 'k1', kind: 'answer', type: 'worry', text: 'Still optimistic?', mentions: 3, status: 'open', rank: 1, points: 110, sources: ['s4'], createdAt: 1, opened: true, openedAt: 2, spoken: { say: "Yes, I'm still optimistic.", ask: 'How did the 24 ratings come in?' } },
    { id: 'k2', kind: 'ask', type: 'ask', best: true, text: '24 ratings: how?', question: 'How did the 24 ratings come in?', status: 'open', sources: [], seen: true, seenAt: 3 },
    { id: 'k3', kind: 'answer', type: 'number', text: '812 impressions', status: 'closed', sources: [], dismissed: true, dismissedAt: 4 },
    { id: 'k4', kind: 'answer', type: 'promise', text: 'Send the audit offer', status: 'open', sources: [] },
  ], items);
  assert.match(text, /Cards \(4\)/);
  assert.match(text, /1\. \[Answer · worry ×3\] Still optimistic\?\n {3}opened \(tap 1\) · status open · last rank 1 \(110 points\)/);
  // The tap itself, with what Claude wrote, is in the "Card taps" part (F22).
  assert.match(text, /Card taps \(1\): what you opened and what Claude wrote\n\n1\. \[[^\]]+\] Answer · worry card\n {3}Card: Still optimistic\?\n {3}Claude: Yes, I'm still optimistic\.\n {3}Then ask: How did the 24 ratings come in\?/);
  assert.match(text, /Source lines: \S/);
  assert.match(text, /\[Ask \(best\)\] 24 ratings: how\?\n {3}seen, not opened/);
  assert.match(text, /\[Answer · number\] 812 impressions\n {3}dismissed · status closed/);
  assert.match(text, /\[Answer · promise\] Send the audit offer\n {3}never seen/);
  assert.equal(F.cardsText([], items), '');
});

test('AI-LOG-EXT-01: the meeting TXT has a Claude section (every button answer and Ask question with its answer) and a Cards taps part, each with its model; both export paths include them', () => {
  const F = runClassic(['ui/format.js'], { chrome: createBrowser().chromeFor() }).MeetMemoFormat;
  const items = [{ id: 'm2_s1', ts: Date.UTC(2026, 11, 4, 15, 1) }];
  const t = (m) => Date.UTC(2026, 11, 4, 15, m);
  const text = F.claudeText([
    { kind: 'answer', at: t(2), model: 'claude-opus-5-5', effort: 'medium', question: 'Is the data kept in the EU?', found: true, text: 'Yes, in Frankfurt.\nAll of it.' },
    { kind: 'answer', at: t(3), model: 'claude-opus-5-5', effort: 'medium', question: '', found: false, text: 'No open question right now.' },
    { kind: 'next', at: t(4), model: 'claude-haiku-5-5', effort: 'low', text: 'Who signs off on the budget?', why: 'Budget owner unknown.' },
    { kind: 'close', at: t(5), text: 'Shall I send the proposal by Friday?', nextStep: 'Send a proposal' },
    { kind: 'ask', source: 'meeting', at: t(6), model: 'claude-sonnet-5-5', question: 'What price did they say?', images: 2, text: 'They said 1,200 EUR [[cite:0]].', citations: ['m2_s1'], status: 'complete' },
    { kind: 'ask', source: 'transcript', at: t(7), question: 'Summarise', text: '', status: 'no_answer' },
  ], items);
  assert.match(text, /^\nClaude \(6 interactions\)\n\n/);
  assert.match(text, /1\. \[[^\]]+\] Answer · Opus 5\.5, medium effort\n {3}Client asked: Is the data kept in the EU\?\n {3}Claude: Yes, in Frankfurt\.\n {6}All of it\./);
  assert.match(text, /2\. \[[^\]]+\] Answer · Opus 5\.5, medium effort\n {3}Client asked: \(no open client question found\)/);
  assert.match(text, /3\. \[[^\]]+\] Question to ask · Haiku 5\.5, low effort\n {3}Claude: Who signs off on the budget\?\n {3}Why: Budget owner unknown\./);
  assert.match(text, /4\. \[[^\]]+\] Close\n {3}Claude: Shall I send the proposal by Friday\?\n {3}Next step: Send a proposal/);
  assert.match(text, /5\. \[[^\]]+\] Ask me anything · Sonnet 5\.5\n {3}You asked: What price did they say\? \(with 2 pictures\)\n {3}Claude: They said 1,200 EUR \[[^\]]+\]\./);
  assert.doesNotMatch(text, /\[\[cite:/, 'citations become line times');
  assert.match(text, /6\. \[[^\]]+\] Ask Meet Memo \(transcript page\)\n {3}You asked: Summarise\n {3}Claude: \(no answer was saved\)/);
  assert.equal(F.claudeText([], items), '');
  assert.match(F.claudeText([{ kind: 'concerns', at: t(8), text: 'Start with the audit.', concern: 'Paying twice' }], items),
    /Concerns\n {3}Concern: Paying twice\n {3}Claude: Start with the audit\./);
});

// ---------------------------------------------------------------- the Cards tab UI (fake DOM)

function fakeDom() {
  const hosts = [];
  let observer = null;
  const make = (tag) => {
    const e = {
      tagName: tag.toUpperCase(), className: '', children: [], parent: null, attrs: {}, dataset: {}, style: {}, hidden: false, title: '', type: '',
      listeners: {}, _text: '', removed: false, shadowRoot: null,
      get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      get isConnected() { let n = this; while (n) { if (n.removed) return false; if (n.isRoot) return true; n = n.parent || n.host; } return false; },
      append(...cs) { for (const c of cs) { const node = typeof c === 'string' ? { textContent: c } : c; node.parent = this; this.children.push(node); } },
      replaceChildren(...cs) { this._text = ''; for (const c of this.children) if (c.parent === this) c.parent = null; this.children = []; this.append(...cs); },
      insertBefore(node, ref) {
        node.remove?.();
        const i = ref ? this.children.indexOf(ref) : -1;
        node.parent = this;
        if (i < 0) this.children.push(node); else this.children.splice(i, 0, node);
        return node;
      },
      remove() { if (this.parent) { this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; } },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener(n, f) { this.listeners[n] = f; },
      click() { this.listeners.click?.(); },
      attachShadow() { const r = make('#shadow'); r.host = this; this.shadowRoot = r; return r; },
      all() { return this.children.flatMap((c) => (c.children ? [c, ...c.all()] : [])); },
      querySelector(sel) { return this.all().find((c) => String(c.className).split(' ').includes(sel.slice(1))) || null; },
      querySelectorAllByClass(cls) { return this.all().filter((c) => String(c.className).split(' ').includes(cls)); },
    };
    return e;
  };
  const documentElement = make('html');
  documentElement.isRoot = true;
  const document = {
    documentElement,
    createElement: make,
    querySelectorAll: (sel) => hosts.filter((h) => h.sel === sel && h.isConnected),
    addEventListener() {},
  };
  return {
    document,
    MutationObserver: class { constructor(f) { observer = f; } observe() {} },
    addHost(sel) { const h = make('span'); h.sel = sel; documentElement.append(h); hosts.push(h); observer?.(); return h; },
    removeHost(h) { h.removed = true; observer?.(); },
  };
}

test('CARDS-UI-03: count while closed; new cards appear in the open list with no extra click; every card shows; the list keeps its nodes; tap opens once; Ask notes; dismiss', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  const sent = [];
  let workerPort = null;
  browser.connectListeners.add((p) => {
    if (p.name !== 'meetmemo-cards') return;
    workerPort = p;
    p.onMessage.addListener((m) => {
      sent.push(m);
      if (m.type === 'open' && m.cardId === 'k11') p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: { id: m.cardId, spoken: { say: 'You said 24 ratings. How did they come in?', ask: null, why: 'Organic or a review program changes the diagnosis.', listenFor: 'Organic: the listing converts.' } } });
      else if (m.type === 'open') p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: { id: m.cardId, spoken: { say: "Yes, I'm still optimistic.", ask: 'How did the 24 ratings come in?' } } });
      else if (m.reqId) p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: true });
    });
  });
  runClassic(['sync/cards-dock.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  const card = (id, text, extra = {}) => ({ id, kind: 'answer', type: 'worry', text, mentions: 1, status: 'open', ...extra });
  const push = async (cards) => { workerPort.postMessage({ type: 'state', signedIn: true, on: true, enabled: true, cards, warning: null }); await wait(50); };

  const count = dom.addHost('[data-meetmemo-cards-count]');
  await wait();
  assert.ok(workerPort, 'connected to the worker');
  assert.equal(sent[0].type, 'watch');
  await push([card('k1', 'Still optimistic?'), card('k2', '812 impressions', { type: 'number' })]);
  const badge = count.shadowRoot.querySelector('.badge');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '2', 'tab closed: only a count');

  const list = dom.addHost('[data-meetmemo-cards]');
  await wait();
  const rows = () => list.shadowRoot.querySelectorAllByClass('row');
  const keys = () => rows().map((r) => r.querySelector('.key').textContent);
  // Close the Conversation (reused from the Claude tab) is always reserved as the second card.
  assert.deepEqual(keys(), ['Still optimistic?', 'Close the Conversation', '812 impressions']);
  assert.equal(rows()[0].querySelector('.mark').textContent, 'Answer');
  assert.equal(badge.hidden, true, 'no count while the tab is open');
  assert.ok(sent.some((m) => m.type === 'seen' && m.ids.includes('k1') && m.ids.includes('k2')), 'shown cards are marked seen');

  // New and changed cards appear at once, in rank order: no "N new" marker to click.
  const byKey = (text) => list.shadowRoot.querySelectorAllByClass('card').find((c) => c.querySelector('.key')?.textContent === text);
  const k2Node = byKey('812 impressions');
  await push([card('k3', 'Is it price, or reviews?', { type: 'client_question' }), card('k1', 'Still optimistic?', { mentions: 2 }), card('k2', '812 impressions', { type: 'number' })]);
  assert.deepEqual(keys(), ['Is it price, or reviews?', 'Close the Conversation', 'Still optimistic?', '812 impressions']);
  assert.equal(list.shadowRoot.querySelector('.marker'), null, 'no marker');
  assert.equal(rows()[2].querySelector('.count').textContent, '×2');
  assert.equal(byKey('812 impressions'), k2Node, 'an unchanged card keeps its element, so the scroll position holds');
  assert.ok(sent.some((m) => m.type === 'seen' && m.ids.includes('k3')), 'the new card is seen');

  // Every card shows (the panel scrolls): no "N more" button.
  await push(Array.from({ length: 7 }, (_, i) => card(`k${i + 10}`, `Card ${i + 1}`, i % 2 ? { kind: 'ask', type: 'ask', question: `Question ${i + 1}?` } : {})));
  assert.equal(rows().length, 8, '7 real cards plus the reserved Close card');
  assert.equal(list.shadowRoot.querySelector('.more'), null, 'no "N more"');
  assert.equal(rows()[2].querySelector('.mark').textContent, 'Ask');

  // Tap: the spoken line is written once, then shown with "Then ask".
  rows()[0].click();
  await wait();
  const bodyOf = (i) => list.shadowRoot.querySelectorAllByClass('card')[i].querySelector('.body');
  assert.match(bodyOf(0).textContent, /Yes, I'm still optimistic\.Then ask How did the 24 ratings come in\?/);
  rows()[0].click(); // collapse
  rows()[0].click(); // open again: no second request
  await wait();
  assert.equal(sent.filter((m) => m.type === 'open').length, 1);

  // The open card stays on screen when a pass no longer lists it.
  await push(Array.from({ length: 7 }, (_, i) => card(`k${i + 10}`, `Card ${i + 1}`, i % 2 ? { kind: 'ask', type: 'ask', question: `Question ${i + 1}?` } : {})).slice(1));
  assert.equal(keys()[0], 'Card 1', 'the open card is kept where it was');
  assert.ok(list.shadowRoot.querySelectorAllByClass('card')[0].className.includes('closed'));

  // An Ask card: the question to say, then why to ask it and what to listen for.
  rows()[2].click();
  assert.match(bodyOf(0).textContent, /Question 2\?/, 'Ask is readable before the worker replies');
  await wait();
  assert.equal(keys()[0], 'Card 2', 'opening another card lets the closed one go');
  const ask = bodyOf(0).textContent;
  assert.match(ask, /You said 24 ratings\. How did they come in\?/);
  assert.match(ask, /Why ask Organic or a review program changes the diagnosis\./);
  assert.match(ask, /Listen for Organic: the listing converts\./);

  // Dismiss removes it.
  bodyOf(0).querySelectorAllByClass('act').find((b) => b.textContent === 'Dismiss').click();
  await wait();
  assert.ok(!keys().includes('Card 2'));
  assert.ok(sent.some((m) => m.type === 'dismiss' && m.cardId === 'k11'));

  // Closing the tab brings the count back.
  dom.removeHost(list);
  await wait();
  assert.equal(badge.hidden, false);
});

test('CARDS-CLOSE-01: Close the Conversation is always offered (alone at position 1 with no cards, reserved at position 2 with any), falls back to the Claude tab\'s close action over its own port on an older server, caches its reply, offers Refresh when stale, retries on error, and resets on a meeting switch', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  const sent = [];
  const assistSent = [];
  let workerPort = null;
  let assistPort = null;
  let closeReply = () => ({ ok: true, data: { text: 'Thanks for your time today.', nextStep: 'Send the proposal by Friday.' } });
  browser.connectListeners.add((p) => {
    if (p.name === 'meetmemo-cards') {
      workerPort = p;
      p.onMessage.addListener((m) => {
        sent.push(m);
        if (m.type === 'close') p.postMessage({ type: 'result', reqId: m.reqId, ok: false, error: { code: 'route_not_found' } }); // a server from before F31
        else if (m.reqId) p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: true });
      });
    } else if (p.name === 'meetmemo-assist') {
      assistPort = p;
      p.onMessage.addListener((m) => {
        assistSent.push(m);
        const r = closeReply();
        p.postMessage({ type: 'result', reqId: m.reqId, ...r });
      });
    }
  });
  let lines = [];
  let meeting = { sessionId: 'tab-1' };
  runClassic(['sync/cards-dock.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => meeting, recentLines: () => lines, userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  const push = async (cards) => { workerPort.postMessage({ type: 'state', signedIn: true, on: true, enabled: true, cards, warning: null }); await wait(50); };

  const list = dom.addHost('[data-meetmemo-cards]');
  await wait();
  const rows = () => list.shadowRoot.querySelectorAllByClass('row');
  const keys = () => rows().map((r) => r.querySelector('.key').textContent);

  // No cards yet: Close shown alone, no fake first card.
  await push([]);
  assert.deepEqual(keys(), ['Close the Conversation'], 'no real cards: Close alone, at position 1');

  // A real card arrives: Close holds position 2.
  await push([{ id: 'k1', kind: 'answer', type: 'worry', text: 'Still optimistic?', mentions: 1, status: 'open' }]);
  assert.deepEqual(keys(), ['Still optimistic?', 'Close the Conversation']);

  // Tap: fetches over the separate assist port with the existing close action.
  rows()[1].click();
  await wait();
  assert.equal(assistSent.length, 1);
  assert.equal(assistSent[0].type, 'assist');
  assert.equal(assistSent[0].action, 'close');
  assert.ok(!sent.some((m) => m.type === 'assist'), 'the cards port never carries the close request');
  const bodyOf = () => list.shadowRoot.querySelectorAllByClass('card')[1].querySelector('.body');
  assert.match(bodyOf().textContent, /Thanks for your time today\./);
  assert.match(bodyOf().textContent, /Next step Send the proposal by Friday\./);

  // Collapse and reopen: the cached reply shows at once, no second fetch.
  rows()[1].click();
  rows()[1].click();
  await wait();
  assert.equal(assistSent.length, 1, 'a cached reply is reused, not re-fetched');

  // The conversation moves on: a stale note plus a Refresh button appear.
  lines = [{ id: 'new-1', text: 'One more thing before we go.' }];
  rows()[1].click(); // collapse
  rows()[1].click(); // reopen
  await wait();
  assert.match(bodyOf().textContent, /moved on since this was written/);
  const refresh = bodyOf().querySelectorAllByClass('act').find((b) => b.textContent === 'Refresh');
  assert.ok(refresh, 'stale reply offers Refresh');
  refresh.click();
  await wait();
  assert.equal(assistSent.length, 2, 'Refresh makes exactly one more call');
  assert.equal(bodyOf().querySelectorAllByClass('act').find((b) => b.textContent === 'Refresh'), undefined, 'fresh again: no Refresh');

  // Copy works without logging to the server (unlike a real card's Copy).
  const before = sent.length;
  const cp = bodyOf().querySelectorAllByClass('act').find((b) => b.textContent === 'Copy');
  cp.click();
  await wait();
  assert.equal(sent.length, before, 'Close never sends a "used" log entry');

  // Error + Retry: make the saved reply stale again, then fail its refresh.
  lines = [{ id: 'new-2', text: 'Another new line.' }];
  closeReply = () => ({ ok: false, error: { code: 'failed' } });
  rows()[1].click(); // collapse
  rows()[1].click(); // reopen: stale, shows Refresh, no fetch yet
  await wait();
  bodyOf().querySelectorAllByClass('act').find((b) => b.textContent === 'Refresh').click();
  await wait();
  assert.match(bodyOf().textContent, /Couldn't write this yet\./);
  closeReply = () => ({ ok: true, data: { text: 'All set, thanks.' } });
  bodyOf().querySelectorAllByClass('act').find((b) => b.textContent === 'Retry').click();
  await wait();
  assert.match(bodyOf().textContent, /All set, thanks\./);

  // Switching meetings resets Close back to idle (no stale text carried over).
  meeting = { sessionId: 'tab-2' };
  dom.addHost('[data-meetmemo-cards-count]'); // triggers a scan, which notices the new sessionId
  await wait(400);
  await push([]);
  assert.deepEqual(keys(), ['Close the Conversation']);
  closeReply = () => ({ ok: true, data: { text: 'Fresh close for the new meeting.' } });
  rows()[0].click();
  await wait();
  const newBody = () => list.shadowRoot.querySelectorAllByClass('card')[0].querySelector('.body');
  assert.match(newBody().textContent, /Fresh close for the new meeting\./, 'a fresh tap fetches again (no stale cache leaking in)');
  assert.doesNotMatch(newBody().textContent, /All set, thanks\./);
});

test('CARDS-UI-04: an empty tab says why (waiting, reading, nothing to act on); failed passes and taps show no error; setup problems are a grey note; no old warning', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  let workerPort = null;
  const opens = [];
  browser.connectListeners.add((p) => {
    if (p.name !== 'meetmemo-cards') return;
    workerPort = p;
    p.onMessage.addListener((m) => {
      if (m.type === 'open') { opens.push(m); p.postMessage({ type: 'result', reqId: m.reqId, ok: false, error: { code: 'ai_failed' } }); }
      else if (m.reqId) p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: true });
    });
  });
  runClassic(['sync/cards-dock.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  const list = dom.addHost('[data-meetmemo-cards]');
  await wait();
  const base = { signedIn: true, on: true, enabled: true, cards: [], needed: 3, error: null, running: false };
  const push = async (st) => { workerPort.postMessage({ type: 'state', ...base, ...st }); await wait(50); };
  const statuses = () => list.shadowRoot.all().map((e) => e.getAttribute?.('data-status')).filter(Boolean);
  const text = () => list.shadowRoot.querySelector('.wrap').textContent;

  // Greetings and audio checks only (an older session also kept a warning: never shown).
  await push({ gateOpen: false, lastPass: { outcome: 'waiting', substance: 0, by: 'local' }, warning: 'The documents are prepared for Sarah Lee, but Dana is on this call.' });
  assert.deepEqual(statuses(), ['waiting']);
  assert.match(text(), /Waiting for the conversation to get going\. Cards start as soon as the client raises a question, concern or need; greetings and small talk don't count\./);
  assert.doesNotMatch(text(), /So far|of 3/, 'no count to reach');
  assert.doesNotMatch(text(), /prepared for/);

  // The gate opened and a pass is reading the conversation.
  await push({ gateOpen: true, running: true, lastPass: { outcome: 'waiting', substance: 2, by: 'local' } });
  assert.deepEqual(statuses(), ['processing']);
  assert.match(text(), /Reading the conversation…/);

  // The pass completed with nothing to act on.
  await push({ gateOpen: true, running: false, lastPass: { outcome: 'complete', substance: 3 } });
  assert.deepEqual(statuses(), ['none']);
  const none = text();
  assert.match(none, /No cards right now\. Claude read the conversation and found nothing to answer or ask yet/);

  // The pass failed: no error is shown; the last good outcome stands.
  await push({ gateOpen: true, running: false, lastPass: { outcome: 'complete', substance: 3 }, error: 'ai_failed' });
  assert.deepEqual(statuses(), ['none']);
  assert.equal(text(), none);
  assert.equal(list.shadowRoot.querySelector('.error'), null, 'no red error line');

  // A setup problem is a plain grey note.
  await push({ gateOpen: true, running: false, lastPass: { outcome: 'complete', substance: 3 }, error: 'route_not_found' });
  assert.deepEqual(statuses(), ['setup']);
  assert.equal(list.shadowRoot.querySelector('.note').getAttribute('data-status'), 'setup');

  // Cards hide every status line.
  await push({ gateOpen: true, lastPass: { outcome: 'complete', substance: 4 }, cards: [{ id: 'k1', kind: 'answer', type: 'worry', text: 'Downtime during the switch', mentions: 1, status: 'open' }] });
  assert.deepEqual(statuses(), [], 'a new card shows at once, with no status line');
  assert.match(text(), /Downtime during the switch/);

  // Cards stay when a later pass fails, with no error.
  await push({ gateOpen: true, error: 'ai_timeout', cards: [{ id: 'k1', kind: 'answer', type: 'worry', text: 'Downtime during the switch', mentions: 1, status: 'open' }] });
  assert.match(text(), /Downtime during the switch/);
  assert.equal(list.shadowRoot.querySelector('.error'), null);

  // A tap that fails is retried once, then the card folds again: no error message.
  list.shadowRoot.querySelectorAllByClass('row')[0].click();
  await wait();
  assert.equal(opens.length, 2, 'one quiet retry');
  assert.equal(list.shadowRoot.querySelector('.body'), null, 'the card folded again');
  assert.equal(list.shadowRoot.querySelector('.error'), null);
});

test('CARDS-PICK-01: the Cards tab has its own model and effort picker: default Haiku 5.5 / medium, saved as cardsModel / cardsEffort only, follows Settings, and leaves the cards list alone', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  let workerPort = null;
  browser.connectListeners.add((p) => { if (p.name === 'meetmemo-cards') workerPort = p; });
  await browser.local.set({ meetmemo_prefs: { aiModel: 'claude-opus-5-6', aiEffort: 'medium', readingLanguage: 'de' } });
  runClassic(['sync/cards-dock.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  const list = dom.addHost('[data-meetmemo-cards]');
  await wait();
  const root = list.shadowRoot;
  const pick = root.querySelector('.pick');
  assert.ok(pick, 'a model chip above the cards');
  assert.equal(pick.querySelector('b').textContent, 'Haiku 5.5', 'default: Haiku 5.5, not the Claude tab choice');
  assert.match(pick.title, /Haiku 5\.5 · Medium effort/);
  const menu = root.querySelector('.menu');
  assert.equal(menu.hidden, true);
  pick.click();
  assert.equal(menu.hidden, false, 'opens on click');
  const opts = root.querySelectorAllByClass('opt');
  assert.deepEqual(opts.map((b) => b.dataset.model), ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']);
  assert.equal(opts[0].getAttribute('aria-checked'), 'true');
  opts[1].click();
  root.querySelector('.seg').children.find((b) => b.dataset.effort === 'low').click();
  await wait();
  const prefs = browser.local.data.get('meetmemo_prefs');
  assert.equal(prefs.cardsModel, 'claude-sonnet-5-6');
  assert.equal(prefs.cardsEffort, 'low');
  assert.equal(prefs.aiModel, 'claude-opus-5-6', 'the Claude tab choice is untouched');
  assert.equal(prefs.aiEffort, 'medium');
  assert.equal(prefs.readingLanguage, 'de', 'other preferences are kept');
  assert.equal(pick.querySelector('b').textContent, 'Sonnet 5.6');

  // Settings (or another tab) changes it: the chip follows.
  await browser.local.set({ meetmemo_prefs: { ...prefs, cardsModel: 'claude-opus-5-6', cardsEffort: 'medium' } });
  await wait();
  assert.equal(pick.querySelector('b').textContent, 'Opus 5.6');
  assert.match(pick.title, /Opus 5\.6 · Medium effort/);

  // The cards list still works under it.
  workerPort.postMessage({ type: 'state', signedIn: true, on: true, enabled: true, cards: [{ id: 'k1', kind: 'answer', type: 'worry', text: 'Downtime', mentions: 1, status: 'open' }] });
  await wait(50);
  // Close the Conversation (reused from the Claude tab) always shows reserved as the second card.
  assert.equal(root.querySelector('.wrap').textContent, 'AnswerDowntime1CloseClose the Conversation2');

  const dock = read('sync/cards-dock.js');
  assert.doesNotMatch(dock, /aiModel|aiEffort/, 'Cards never read or write the Claude tab choice');
  for (const id of ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']) assert.match(dock, new RegExp(id));
  // F26: only the model and effort choices, no taglines or paragraphs; Extra high shows as "Xhigh".
  assert.doesNotMatch(dock, /hint: '|el\('p', ''/);
  assert.match(dock, /\{ id: 'xhigh', name: 'Xhigh' \}/);
  for (const e of ['low', 'medium', 'high']) assert.match(dock, new RegExp(`\\{ id: '${e}', name: `));
});

// ---------------------------------------------------------------- 7-second background cadence

test('CARDS-INTERVAL-01: passes run about every 7 s while turns arrive, never overlap, coalesce, and use the Cards model (not the Claude tab one)', async () => {
  let t = 1_000_000;
  const timers = [];
  const ctx = runClassic(['meetmemo.config.js', 'sync/cards-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true });
  assert.equal(ctx.MEETMEMO_CONFIG.cardsIntervalMs, 7000, 'the shipped interval is 7 s');
  const local = new Map([['meetmemo_prefs', { cardsEnabled: true, aiModel: 'claude-opus-5-6', aiEffort: 'medium' }]]);
  const store = (m) => ({ async get(k) { return m.has(k) ? { [k]: m.get(k) } : {}; }, async set(o) { for (const [k, v] of Object.entries(o)) m.set(k, v); } });
  const bodies = [];
  let release = null;
  const user = { uid: 'A', displayName: 'Radu Pop' };
  const engine = ctx.MeetMemoCards.createCardsEngine({
    storage: store(local),
    sessionStorage: store(new Map()),
    authority: { getUser: async () => user, getAuth: async () => ({ idToken: 'tok', user }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'M1', scheme: 2 }) },
    baseUrl: 'http://api.test',
    segmentDocId: async (id) => `m2_${id}`,
    fetchImpl: async (url, opts) => {
      bodies.push({ at: t, body: JSON.parse(opts.body) });
      await new Promise((r) => { release = r; });
      return new Response(JSON.stringify({ enabled: true, gateOpen: true, cards: [], lastPass: null }), { status: 200 });
    },
    now: () => t,
    setTimer: (f, ms) => { timers.push({ f, at: t + ms }); return timers.length; },
    minGapMs: () => ctx.MEETMEMO_CONFIG.cardsIntervalMs,
    log: { warn() {} },
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const advance = async (ms) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > end) break;
      const next = timers.shift();
      t = next.at;
      next.f();
      await settle();
    }
    t = end;
    await settle();
  };
  const turn = (i) => engine.onTurn({ tab: 'tab-1', meeting: { sessionId: 'tab-1', platform: 'googlemeet' }, lines: [{ sourceId: `c${i}`, speaker: 'Dana', text: `line ${i}`, ts: t }] });

  await turn(1);
  await advance(0);
  assert.equal(bodies.length, 1, 'the first turn runs a pass right away');
  assert.equal(bodies[0].body.model, 'claude-haiku-5-5', 'Cards model: Haiku 5.5 by default, whatever the Claude tab uses');
  assert.equal(bodies[0].body.effort, 'medium');
  // Turns while the pass runs: no second request in flight.
  for (let i = 2; i <= 6; i += 1) { await turn(i); await advance(500); }
  assert.equal(bodies.length, 1, 'never two passes at once');
  release();
  await settle();
  await advance(0);
  assert.equal(bodies.length, 1, 'the pass took 2.5 s: the next waits for the 7 s mark');
  await advance(4499);
  assert.equal(bodies.length, 1, 'not before 7 s');
  await advance(1);
  assert.equal(bodies.length, 2, 'the turns that arrived meanwhile become one more pass');
  assert.ok(bodies[1].at - bodies[0].at >= 7000, 'at least 7 s after the previous one started');
  assert.equal(bodies[1].body.lines.at(-1).text, 'line 6', 'with the newest lines');
  release();
  await settle();
  // A burst of turns right after: one pass, 7 s after the last start.
  await turn(7); await turn(8); await turn(9);
  await advance(1000);
  assert.equal(bodies.length, 2);
  await advance(6000);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2].body.lines.at(-1).text, 'line 9');
  release();
  await settle();

  // The user's own Cards choice is used, independent of the Claude tab's.
  local.set('meetmemo_prefs', { cardsEnabled: true, aiModel: 'claude-haiku-5-5', aiEffort: 'low', cardsModel: 'claude-sonnet-5-6', cardsEffort: 'medium' });
  await advance(8000);
  await turn(10);
  await advance(0);
  assert.equal(bodies.at(-1).body.model, 'claude-sonnet-5-6');
  assert.equal(bodies.at(-1).body.effort, 'medium');
  release();
});

// ---------------------------------------------------------------- F27: sort, ready answers, order hold

test('CARDS-SORT-EXT-01: after a pass that read new client words the worker sorts, then gets answers ready, on its own lane; an older reply never undoes a newer one; old servers and the opt-out are respected', async () => {
  const s = await setup();
  const card = (id, extra = {}) => ({ id, kind: 'answer', type: 'worry', text: `Card ${id}`, mentions: 1, status: 'open', ...extra });
  let at = 1000;
  s.be.st.pass = () => ({ enabled: true, gateOpen: true, ran: { answer: true }, at: ++at, cards: [card('ka'), card('kb')] });
  let releaseSort;
  s.be.st.sortGate = new Promise((r) => { releaseSort = r; });
  s.be.st.sort = () => ({ enabled: true, gateOpen: true, at: ++at, cards: [card('kb', { score: 9 }), card('ka', { score: 2, flag: 'covered' })] });
  s.be.st.ready = (b) => ({ enabled: true, gateOpen: true, at: ++at, model: b.model, cards: [card('kb', { score: 9, draft: { say: 'Ready words' } }), card('ka', { score: 2, flag: 'covered' })] });
  const calls = (name) => s.be.st.requests.filter((r) => r.path.endsWith(`/ai/cards/${name}`));

  s.tab.speak('cap/1', 'What would the budget look like for the second warehouse?', 1, 'Dana');
  assert.ok(await waitFor(() => calls('sort').length === 1), 'a sort follows the pass');
  assert.equal(calls('pass')[0].body.prepare, true, 'Prepare answers is on by default: the pass may start the top answer');
  assert.deepEqual(s.state().cards.map((c) => c.id), ['ka', 'kb'], 'the pass list is shown while the sort runs');
  // A pass while the sort is still running is not held up by it.
  s.tab.speak('cap/2', 'And how long does the switch over take?', 1, 'Dana');
  assert.ok(await waitFor(() => calls('pass').length === 2), 'passes keep their own lane');
  releaseSort();
  assert.ok(await waitFor(() => calls('ready').length >= 1), 'then the ready answers');
  assert.equal(calls('ready')[0].body.model, 'claude-haiku-5-5', 'ready answers use the Cards model');
  assert.equal(calls('sort')[0].body.model, 'claude-haiku-5-5', 'the Cards model ranks the cards');
  assert.ok(Array.isArray(calls('sort')[0].body.lines) && calls('sort')[0].body.lines.length >= 1);
  assert.ok(await waitFor(() => s.state().cards[0]?.draft?.say === 'Ready words'));
  assert.deepEqual(s.state().cards.map((c) => c.id), ['kb', 'ka'], 'sorted order');
  assert.equal(s.state().cards[1].flag, 'covered');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(calls('sort').length <= 2, 'the second pass coalesces into at most one more sort');

  // A reply older than what is stored (a slow sort after a newer pass) is ignored.
  const key = `meetmemo_cards:A:${s.meetingId}`;
  const before = s.state();
  s.be.st.sort = () => ({ enabled: true, gateOpen: true, at: 5, cards: [card('kz')] });
  s.be.st.ready = () => ({ enabled: true, gateOpen: true, at: 6, cards: [card('kz')] });
  s.be.st.pass = () => ({ enabled: true, gateOpen: true, ran: { answer: true }, at: before.viewAt, cards: before.cards });
  const sorts = calls('sort').length;
  s.tab.speak('cap/3', 'Could we start in March instead?', 1, 'Dana');
  assert.ok(await waitFor(() => calls('sort').length > sorts));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(s.browser.session.data.get(key).cards.map((c) => c.id), ['kb', 'ka'], 'stale view ignored');

  // Older server: no sort route, then not asked again; Prepare answers off: no ready answers.
  s.be.st.no_sort = true;
  await s.browser.local.set({ meetmemo_prefs: { cardsEnabled: true, cardsPrepare: false } });
  s.be.st.pass = () => ({ enabled: true, gateOpen: true, ran: { answer: true }, at: ++at, cards: [card('kc')] });
  const readies = calls('ready').length;
  s.tab.speak('cap/4', 'What happens to orders during the switch?', 1, 'Dana');
  assert.ok(await waitFor(() => s.state().cards[0]?.id === 'kc'));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(calls('pass').at(-1).body.prepare, undefined, 'opt-out: the pass does not prepare');
  assert.equal(calls('ready').length, readies, 'opt-out: no ready answers');
  const sortsNow = calls('sort').length;
  s.tab.speak('cap/5', 'Do we keep the same SKUs?', 1, 'Dana');
  await new Promise((r) => setTimeout(r, 1600));
  assert.equal(calls('sort').length, sortsNow, 'route_not_found: no sort again for this meeting');

  // A pass that read nothing new (ran.unchanged) never asks for a sort.
  s.be.st.pass = () => ({ enabled: true, gateOpen: true, ran: { unchanged: true }, at: ++at, cards: [card('kc')] });
  const passes = calls('pass').length;
  const requests = s.be.st.requests.length;
  s.tab.speak('cap/6', 'Okay.', 1, 'Dana');
  assert.ok(await waitFor(() => calls('pass').length > passes));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(s.be.st.requests.slice(requests).every((r) => !/\/ai\/cards\/(sort|ready)$/.test(r.path)), 'unchanged: no sort, no ready answers');
});

test('CARDS-READY-UI-01: a ready answer shows at once on tap (no waiting text), the open carries the card position, Copy is logged, flags show as a tag, and the order holds while a card is open or the list is in use', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  const sent = [];
  let workerPort = null;
  let answer = null;
  browser.connectListeners.add((p) => {
    if (p.name !== 'meetmemo-cards') return;
    workerPort = p;
    p.onMessage.addListener((m) => {
      sent.push(m);
      if (m.type === 'open') answer = () => p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: { id: m.cardId, spoken: { say: 'Ready words', ask: 'Then this?' } } });
      else if (m.reqId) p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: true });
    });
  });
  runClassic(['sync/cards-dock.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  const card = (id, extra = {}) => ({ id, kind: 'answer', type: 'worry', text: `Card ${id}`, mentions: 1, status: 'open', ...extra });
  const push = async (cards) => { workerPort.postMessage({ type: 'state', meetingId: 'M1', signedIn: true, on: true, enabled: true, cards }); await wait(50); };
  const list = dom.addHost('[data-meetmemo-cards]');
  await wait();
  const rows = () => list.shadowRoot.querySelectorAllByClass('row');
  const keys = () => rows().map((r) => r.querySelector('.key').textContent);
  const wrap = () => list.shadowRoot.querySelector('.wrap');

  await push([card('k1'), card('k2', { draft: { say: 'Ready words' } }), card('k3', { flag: 'duplicate' }), card('k4', { kind: 'ask', type: 'ask', question: 'Why now?', draft: { say: 'Bridge. Why now?', why: 'Timing tells urgency.', listenFor: 'A date.' } })]);
  // Close the Conversation (reused from the Claude tab) is always reserved as the second card.
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation', 'Card k2', 'Card k3', 'Card k4']);
  assert.equal(rows()[3].querySelector('.tag').textContent, 'Duplicate', 'a duplicate is tagged');
  assert.equal(rows()[0].querySelector('.tag'), null);

  // Tap a card with a ready answer: the words show before the worker replies, with no "Writing…".
  rows()[2].click();
  const body = () => list.shadowRoot.querySelector('.body');
  assert.match(body().textContent, /Ready words/);
  assert.doesNotMatch(body().textContent, /Writing what to say|Checking/);
  await wait(20);
  const open = sent.find((m) => m.type === 'open');
  assert.equal(open.cardId, 'k2');
  assert.equal(open.position, 2, 'the position it was shown at (real cards only; Close is never in this count)');

  // While it is open, a new order from the server does not move the cards; a new card slots in.
  await push([card('k3', { flag: 'duplicate' }), card('k5'), card('k2', { draft: { say: 'Ready words' } }), card('k1'), card('k4', { kind: 'ask', type: 'ask', question: 'Why now?' })]);
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation', 'Card k2', 'Card k3', 'Card k5', 'Card k4'], 'old cards keep their order; the new one goes right after the card ranked above it (k3)');
  answer();
  await wait(50);
  assert.match(body().textContent, /Ready wordsThen ask Then this\?/, 'the saved words add Then ask');

  // Copy is logged as used.
  body().querySelectorAllByClass('act').find((b) => b.textContent === 'Copy').click();
  await wait(20);
  assert.ok(sent.some((m) => m.type === 'used' && m.cardId === 'k2' && m.action === 'copy'));

  // Closing the card applies the new order.
  assert.equal(keys()[2], 'Card k2');
  rows()[2].click();
  await wait(20);
  assert.deepEqual(keys(), ['Card k3', 'Close the Conversation', 'Card k5', 'Card k2', 'Card k1', 'Card k4']);

  // Using the list (pointer) holds the order for a few seconds, then the new order applies.
  wrap().listeners.pointermove();
  await push([card('k4', { kind: 'ask', type: 'ask', question: 'Why now?', draft: { say: 'Bridge. Why now?', why: 'Timing tells urgency.', listenFor: 'A date.' } }), card('k1'), card('k2'), card('k3'), card('k5')]);
  assert.deepEqual(keys(), ['Card k3', 'Close the Conversation', 'Card k5', 'Card k2', 'Card k1', 'Card k4'], 'held while the reader uses the list');
  await wait(4300);
  assert.deepEqual(keys(), ['Card k4', 'Close the Conversation', 'Card k1', 'Card k2', 'Card k3', 'Card k5'], 'applied once they stop');

  // An Ask card with a ready answer shows the bridge, why and listen-for at once.
  rows()[0].click();
  assert.match(body().textContent, /Bridge\. Why now\?Why ask Timing tells urgency\.Listen for A date\./);
  assert.doesNotMatch(body().textContent, /Adding guidance/);

  const dock = read('sync/cards-dock.js');
  assert.doesNotMatch(dock, /type: 'prepare'|prepareNext|setInterval\(prepare/, 'no tab-side preview requests');
});

test('CARDS-HIDE-EXT-01: hidden cards fold under one "N hidden" line, a tap shows them, the count leaves them out, and nothing folds away while it is being read (F33)', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  const sent = [];
  let workerPort = null;
  browser.connectListeners.add((p) => {
    if (p.name !== 'meetmemo-cards') return;
    workerPort = p;
    p.onMessage.addListener((m) => {
      sent.push(m);
      if (m.reqId) p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: m.type === 'open' ? { id: m.cardId, spoken: { say: `Words for ${m.cardId}` } } : true });
    });
  });
  runClassic(['sync/cards-dock.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  const card = (id, extra = {}) => ({ id, kind: 'answer', type: 'worry', text: `Card ${id}`, mentions: 1, status: 'open', ...extra });
  const covered = (id) => card(id, { flag: 'covered', hidden: true });
  const push = async (cards) => { workerPort.postMessage({ type: 'state', meetingId: 'M1', signedIn: true, on: true, enabled: true, gateOpen: true, cards }); await wait(50); };

  // Tab closed: the count is what the list will show.
  const count = dom.addHost('[data-meetmemo-cards-count]');
  await wait();
  await push([card('k1'), card('k2'), covered('k3')]);
  assert.equal(count.shadowRoot.querySelector('.badge').textContent, '2');

  const list = dom.addHost('[data-meetmemo-cards]');
  await wait();
  const rows = () => list.shadowRoot.querySelectorAllByClass('row');
  const keys = () => rows().map((r) => r.querySelector('.key').textContent);
  const more = () => list.shadowRoot.querySelector('.more');
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation', 'Card k2']);
  assert.equal(more().textContent, '1 hidden');
  assert.ok(!sent.some((m) => m.type === 'seen' && m.ids.includes('k3')), 'a folded card was not seen');

  // One tap shows them, tagged, after the others; the words still open; one more tap folds them.
  more().click();
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation', 'Card k2', 'Card k3']);
  assert.equal(rows()[3].querySelector('.tag').textContent, 'Covered');
  assert.equal(rows()[3].querySelector('.rank').textContent, '4');
  rows()[3].click();
  await wait(50);
  assert.match(list.shadowRoot.querySelector('.body').textContent, /Words for k3/);
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation', 'Card k2', 'Card k3'], 'opening one does not move it');
  more().click();
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation', 'Card k2']);
  assert.equal(list.shadowRoot.querySelector('.body'), null);

  // The card being read is covered now: it stays until it is folded.
  rows()[2].click();
  await wait(50);
  await push([card('k1'), covered('k2'), covered('k3')]);
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation', 'Card k2']);
  assert.match(list.shadowRoot.querySelector('.body').textContent, /Words for k2/);
  assert.equal(more().textContent, '1 hidden');
  rows()[2].click();
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation']);
  assert.equal(more().textContent, '2 hidden');

  // A list in use does not move; the card folds away once the reader stops.
  list.shadowRoot.querySelector('.wrap').listeners.pointermove();
  await push([covered('k1'), covered('k2'), covered('k3')]);
  assert.deepEqual(keys(), ['Card k1', 'Close the Conversation'], 'held');
  await wait(4300);
  assert.deepEqual(keys(), ['Close the Conversation']);
  assert.equal(list.shadowRoot.querySelector('.empty').getAttribute('data-status'), 'covered', 'not "found nothing"');
  assert.equal(more().textContent, '3 hidden');

  // Raised again: the card is back in the list by itself. An older server never sends `hidden`.
  await push([card('k3'), covered('k1'), covered('k2')]);
  assert.deepEqual(keys(), ['Card k3', 'Close the Conversation']);
  await push([card('k3'), card('k1', { flag: 'covered' })]);
  assert.deepEqual(keys(), ['Card k3', 'Close the Conversation', 'Card k1']);
  assert.equal(more(), null);
});

test('CARDS-OFF-01: Settings turns Cards on and off for every meeting, the meeting switch for one (F25, F38)', async () => {
  const s = await setup();
  const port = s.browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij', tab: { id: 7 } }).runtime.connect({ name: 'meetmemo-cards' });
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  const last = () => [...got].reverse().find((m) => m.type === 'state');
  port.postMessage({ type: 'watch', meeting: { sessionId: 'tab-1', platform: 'googlemeet', meetingCode: 'abc-defg-hij' } });
  s.tab.speak('cap/1', "We are getting worried about the new listing.", 1, 'Dana');
  assert.ok(await waitFor(() => s.be.passes().length === 1), 'on in Settings: a pass runs');
  assert.ok(await waitFor(() => last()?.on === true && last()?.offBy === null));

  // Settings off: no more passes, and the tab is told it was Settings (it links there).
  await s.browser.local.set({ meetmemo_prefs: { cardsEnabled: false } });
  assert.ok(await waitFor(() => last()?.on === false && last()?.offBy === 'settings'), 'a Settings change reaches open tabs');
  s.tab.speak('cap/2', 'Orders are really slow for us right now.', 1, 'Dana');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(s.be.passes().length, 1, 'Cards off in Settings: no passes');

  // Settings back on, this meeting switched off: the tab shows the meeting's own switch.
  await s.browser.local.set({ meetmemo_prefs: { cardsEnabled: true }, [`meetmemo_autoanswer:A:${s.meetingId}`]: { on: false, at: Date.now() } });
  assert.ok(await waitFor(() => last()?.on === false && last()?.offBy === 'meeting'));
  await s.browser.local.set({ [`meetmemo_autoanswer:A:${s.meetingId}`]: { on: true, at: Date.now() } });
  assert.ok(await waitFor(() => last()?.on === true));
  s.tab.speak('cap/3', 'The review request campaign has brought in no reviews.', 1, 'Dana');
  assert.ok(await waitFor(() => s.be.passes().length === 2, 8000), 'passes resume');

  // The Cards tab: the Settings link, or the meeting switch (claude-dock) while off for one meeting.
  const dock = read('sync/cards-dock.js');
  assert.match(dock, /if \(state\.offBy === 'settings'\) \{[\s\S]*?openPage\('settings'\)/);
  assert.match(dock, /self\.MEETMEMO_CLAUDE_DOCK\?\.mountToggle\(offToggle\)/);
  const html = read('settings.html');
  assert.match(html, /<input type="checkbox" id="cards-enabled">/);
  assert.match(read('settings.js'), /\$\('cards-enabled'\)\.checked = prefs\.cardsEnabled === true;/);
});

// ---------------------------------------------------------------- F38: Cards off by default

test('CARDS-OFF-02: with nothing chosen Cards are off: no pass, sort or ready answer; the closing check still runs on client words and brings the "!" and the credit left; the meeting switch stops it too', async () => {
  const s = await setup(null);
  const port = s.browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij', tab: { id: 7 } }).runtime.connect({ name: 'meetmemo-cards' });
  const got = [];
  port.onMessage.addListener((m) => got.push(m));
  const last = () => got.findLast((m) => m.type === 'state');
  s.be.st.close = () => ({ close: { alert: true, text: 'Shall we start?', at: Date.now() }, ran: { source: 'live' }, saver: true, creditLeft: 24.4 });
  port.postMessage({ type: 'watch', meeting: { sessionId: 'tab-1', platform: 'googlemeet', meetingCode: 'abc-defg-hij' } });
  s.tab.speak('cap/1', 'When could you start with us?', 1, 'Dana');
  assert.ok(await waitFor(() => last()?.close?.alert === true), 'the sign reaches the tab');
  assert.deepEqual([last().on, last().offBy, last().creditLeft, last().saver], [false, 'settings', 24.4, true]);
  await new Promise((r) => setTimeout(r, 1300));
  const paths = s.be.st.requests.map((r) => r.path).filter((p) => /\/ai\/cards\/(pass|sort|ready)$/.test(p));
  assert.deepEqual(paths, [], 'nothing else runs in the background');
  assert.equal(s.be.st.requests.filter((r) => r.path.endsWith('/ai/cards/close')).length, 1);

  const off = await setup(null);
  off.be.st.close = s.be.st.close;
  await off.browser.local.set({ [`meetmemo_autoanswer:A:${off.meetingId}`]: { on: false, at: Date.now() } });
  off.tab.speak('cap/1', 'When could you start with us?', 1, 'Dana');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(off.be.st.requests.filter((r) => r.path.endsWith('/ai/cards/close')).length, 0, 'Claude off for this meeting');
});

test('CARDS-OFF-03: the closing check does not make the client wait for a check that cost nothing (the user spoke)', async () => {
  let t = 1_000_000;
  const timers = [];
  const ctx = runClassic(['meetmemo.config.js', 'sync/cards-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true });
  const store = () => ({ async get() { return {}; }, async set() {} });
  const user = { uid: 'A' };
  const at = [];
  const ran = [{ skipped: 'waiting' }, { source: 'live' }, { source: 'live' }];
  const engine = ctx.MeetMemoCards.createCardsEngine({
    storage: store(), sessionStorage: store(), authority: { getUser: async () => user, getAuth: async () => ({ idToken: 'tok', user }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'M1', scheme: 2 }) }, baseUrl: 'http://api.test', segmentDocId: async (id) => id,
    fetchImpl: async () => { at.push(t); return new Response(JSON.stringify({ close: null, ran: ran.shift() }), { status: 200 }); },
    now: () => t, setTimer: (f, ms) => { timers.push(ms); f(); return 0; }, log: { warn() {} },
  });
  const turn = async () => { await engine.onTurn({ tab: 'x', meeting: { sessionId: 'x' }, lines: [{ sourceId: 'c', speaker: 'Dana', text: 'hi', ts: t }] }); await new Promise((r) => setTimeout(r, 5)); };
  await turn(); t += 1000; await turn(); t += 1000; await turn();
  assert.deepEqual(timers, [0, 6000, 29000], 'after a free check 7 s; after a real one 30 s');
});

test('CARDS-OFF-04: while Cards are off their tab is hidden and the "!" sits on the Claude tab; the collapsed bar opens the Claude tab; the low-credit line moves there', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  let workerPort = null;
  browser.connectListeners.add((p) => { if (p.name === 'meetmemo-cards') workerPort = p; });
  const row = dom.document.createElement('div');
  const brand = dom.document.createElement('span');
  row.append(brand);
  dom.document.documentElement.append(row);
  Object.defineProperty(brand, 'nextSibling', { get: () => null });
  Object.defineProperty(brand, 'parentNode', { get: () => row });
  const clicks = [];
  const flags = new Set();
  const tabs = { toggleAttribute: (n, on) => (on ? flags.add(n) : flags.delete(n)) };
  const count = dom.addHost('[data-meetmemo-cards-count]');
  count.closest = () => ({ click: () => clicks.push('cards'), parentNode: tabs, previousElementSibling: { querySelector: () => ({ click: () => clicks.push('claude') }) } });
  dom.document.querySelector = (sel) => (sel === '.mm-widget .mm-brand' ? brand : sel === '[data-meetmemo-cards-count]' ? count : sel.endsWith('.mm-collapse-btn') ? { click: () => clicks.push('expand') } : null);
  const told = [];
  const ctx = runClassic(['sync/cards-dock.js'], {
    Event: class { constructor(type) { this.type = type; } },
    window: { dispatchEvent: () => told.push([ctx.MEETMEMO_CARDS.closeAlert(), ctx.MEETMEMO_CARDS.creditLine()]) },
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document, MutationObserver: dom.MutationObserver, navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  await wait();
  const push = async (m) => { workerPort.postMessage({ type: 'state', meetingId: 'M1', signedIn: true, on: false, offBy: 'settings', cards: [], ...m }); await wait(50); };
  const bar = () => row.children.find((c) => c.className === 'mm-close-bang');
  await push({ close: { alert: false, at: 1 } });
  assert.deepEqual([...flags], [], 'no Cards tab, no sign');
  await push({ close: { alert: true, text: 'Shall we start?', at: 2 }, creditLeft: 24.4, saver: true });
  assert.deepEqual([...flags], ['data-mm-bang']);
  assert.equal(bar().hidden, false);
  bar().onclick();
  assert.deepEqual(clicks, ['expand', 'claude']);
  assert.deepEqual(told.at(-1), [true, '$24 left.']);
  ctx.MEETMEMO_CARDS.closeSeen();
  assert.deepEqual([...flags], [], 'Close pressed: the sign goes');
  await push({ offBy: 'meeting', close: { alert: true, text: 'x', at: 3 } });
  assert.deepEqual([...flags], [], 'Claude off for this meeting: no sign');

  await browser.local.set({ meetmemo_prefs: { cardsEnabled: true } });
  await push({ on: true, offBy: null, close: { alert: true, text: 'x', at: 4 }, creditLeft: 24.4 });
  assert.deepEqual([...flags], ['data-mm-cards'], 'on: the Cards tab is back and carries the sign itself');
  assert.equal(count.shadowRoot.querySelector('.bang').hidden, false);
  assert.deepEqual(told.at(-1), [true, ''], 'the Cards tab shows the credit');
  const css = read('ui/widget-theme.css');
  assert.match(css, /\.mm-tabs:not\(\[data-mm-cards\]\) > \.mm-tab:last-child \{ display: none/);
  assert.match(css, /\.mm-tabs\[data-mm-bang\] > :nth-last-child\(2\)::after \{\s*content: "!"/);
});

test('CARDS-USE-01: Settings says how many cards were opened, and stays quiet with no cards or on an older server', async () => {
  const js = read('settings.js');
  const src = js.slice(js.indexOf('async function loadCardsUse'), js.indexOf('// Every field is saved when it changes.'));
  const line = { hidden: false, textContent: '' };
  const user = { uid: 'A' };
  const run = async (reply) => {
    line.textContent = '';
    const load = new Function('$', 'api', 'costUser', `${src}; return loadCardsUse;`)(() => line, { getCardsUse: async () => { if (reply instanceof Error) throw reply; return reply; } }, user);
    await load(user);
    return line.hidden ? null : line.textContent;
  };
  assert.equal(await run({ calls: 3, made: 42, opened: 5 }), 'You opened 5 of 42 cards in your last 3 calls with Cards on.');
  assert.equal(await run({ calls: 1, made: 8, opened: 0 }), 'You opened 0 of 8 cards in your last call with Cards on.');
  assert.equal(await run({ calls: 0, made: 0, opened: 0 }), null);
  assert.equal(await run(new Error('route_not_found')), null);
  assert.match(read('settings.html'), /id="cards-enabled"/);
  assert.match(read('settings.html'), /id="cards-use" hidden/);
});

// ---------------------------------------------------------------- F31: time to close

test('CLOSE-EXT-01: the worker checks for the closing moment on its own lane with the Cards model, about every 30 s, and never asks an older server again', async () => {
  const s = await setup();
  let at = 1000;
  s.be.st.pass = () => ({ enabled: true, gateOpen: true, ran: { answer: true }, at: ++at, cards: [] });
  s.be.st.close = () => ({ close: { alert: true, text: 'Shall we start?', nextStep: 'Start the contract', at: ++at }, ran: { source: 'live' } });
  await s.browser.local.set({ meetmemo_prefs: { cardsEnabled: true, cardsModel: 'claude-sonnet-5-6', cardsEffort: 'low', aiModel: 'claude-opus-5-6' } });
  const checks = () => s.be.st.requests.filter((r) => r.path.endsWith('/ai/cards/close'));
  s.tab.speak('cap/1', 'When could you start with us?', 1, 'Dana');
  assert.ok(await waitFor(() => s.state()?.close?.alert === true), 'the alert reaches the stored state');
  assert.deepEqual([checks()[0].body.model, checks()[0].body.effort, checks()[0].body.open], ['claude-sonnet-5-6', 'low', undefined]);
  const passes = s.be.passes().length;
  s.tab.speak('cap/2', 'And what do you need from me to begin?', 1, 'Dana');
  assert.ok(await waitFor(() => s.be.passes().length > passes));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(checks().length, 1, 'the next check waits; passes do not');

  const old = await setup(); // no close route
  old.be.st.pass = () => ({ enabled: true, gateOpen: true, ran: { answer: true }, at: ++at, cards: [] });
  old.tab.speak('cap/1', 'When could you start with us?', 1, 'Dana');
  assert.ok(await waitFor(() => old.be.st.requests.some((r) => r.path.endsWith('/ai/cards/close'))));
  await new Promise((r) => setTimeout(r, 100));
  const lane = [...old.worker.MeetMemoSync.cards._closers.values()][0];
  assert.equal(lane.off, true);
  assert.equal(old.state().error ?? null, null, 'no error shown');
});

test('CLOSE-EXT-03: a sort and a closing check that end at the same moment both stay: the alert is never wiped out', async () => {
  const ctx = runClassic(['sync/cards-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, ...WEB });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const session = new Map();
  const slow = { async get(k) { await wait(4); return session.has(k) ? { [k]: session.get(k) } : {}; }, async set(o) { await wait(4); for (const [k, v] of Object.entries(o)) session.set(k, v); } };
  const user = { uid: 'A' };
  let release;
  const together = new Promise((r) => { release = r; });
  let waiting = 0;
  const view = (at, id) => ({ enabled: true, gateOpen: true, at, cards: [{ id, kind: 'answer', type: 'worry', text: 'Cost', status: 'open' }] });
  const engine = ctx.MeetMemoCards.createCardsEngine({
    storage: { get: async (k) => (k === 'meetmemo_prefs' ? { [k]: { cardsEnabled: true, cardsPrepare: false } } : {}) },
    sessionStorage: slow,
    authority: { getUser: async () => user, getAuth: async () => ({ idToken: 'tok', user }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'M1', scheme: 2 }) },
    baseUrl: 'http://api.test', segmentDocId: async (id) => id,
    fetchImpl: async (url) => {
      if (url.endsWith('/pass')) return json(200, { ...view(1, 'k1'), ran: { answer: true } });
      waiting += 1;
      if (waiting === 2) release();
      await together;
      return json(200, url.endsWith('/sort') ? view(2, 'k2') : { close: { alert: true, text: 'Shall we start?', at: 2 }, ran: { source: 'live' } });
    },
    log: { warn() {} },
  });
  await engine.onTurn({ tab: 'x', meeting: { sessionId: 'x' }, lines: [{ sourceId: 'c', speaker: 'Dana', text: 'When can we start?', ts: 1 }] });
  await waitFor(() => waiting === 2);
  await wait(120);
  const saved = [...session.values()][0];
  assert.equal(saved.close?.alert, true, 'the alert stays');
  assert.equal(saved.cards[0].id, 'k2', 'and so does the sorted list');
});

test('CLOSE-EXT-02: when it is time to close an orange "!" shows on the Cards tab and on the collapsed bar, Close moves to first place, its words are there on the tap, and the "!" goes once opened', async () => {
  const browser = createBrowser();
  const dom = fakeDom();
  const sent = [];
  let workerPort = null;
  browser.connectListeners.add((p) => {
    if (p.name !== 'meetmemo-cards') return;
    workerPort = p;
    p.onMessage.addListener((m) => { sent.push(m); if (m.reqId) p.postMessage({ type: 'result', reqId: m.reqId, ok: true, data: true }); });
  });
  const row = dom.document.createElement('div');
  const brand = dom.document.createElement('span');
  row.append(brand);
  dom.document.documentElement.append(row);
  const clicks = [];
  const told = [];
  Object.defineProperty(brand, 'nextSibling', { get: () => null });
  Object.defineProperty(brand, 'parentNode', { get: () => row });
  const count = dom.addHost('[data-meetmemo-cards-count]');
  count.closest = () => ({ click: () => clicks.push('cards') });
  dom.document.querySelector = (sel) => (sel === '.mm-widget .mm-brand' ? brand : sel === '[data-meetmemo-cards-count]' ? count : sel.endsWith('.mm-collapse-btn') ? { click: () => clicks.push('expand') } : null);
  const ctx = runClassic(['sync/cards-dock.js'], {
    Event: class { constructor(type) { this.type = type; } },
    window: { dispatchEvent: (e) => { if (e.type === 'meetmemo-close-alert') told.push(ctx.MEETMEMO_CARDS.closeAlert()); } },
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    navigator: { clipboard: { writeText: async () => {} } },
    MEETMEMO_SYNC: { currentMeeting: () => ({ sessionId: 'tab-1' }), recentLines: () => [], userName: () => null },
  });
  const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
  const cards = [{ id: 'k1', kind: 'answer', type: 'worry', text: 'Still optimistic?', mentions: 1, status: 'open' }];
  const push = async (close) => { workerPort.postMessage({ type: 'state', meetingId: 'M1', signedIn: true, on: true, enabled: true, cards, close }); await wait(50); };
  await wait();
  const bang = () => count.shadowRoot.querySelector('.bang');
  const bar = () => row.children.find((c) => c.className === 'mm-close-bang');

  await push({ alert: false, text: 'Written early.', nextStep: 'Audit', at: 5 });
  assert.equal(bang().hidden, true, 'words ready, not yet time: no alert');
  assert.equal(bar().hidden, true);
  await push({ alert: true, text: 'Shall we start with the audit?', nextStep: 'Agree to the audit', at: 9 });
  assert.equal(bang().hidden, false);
  assert.equal(bang().textContent, '!', 'only the sign, no words');
  assert.equal(count.shadowRoot.querySelector('.badge').textContent, '1', 'the count stays');
  assert.equal(bar().hidden, false);
  bar().onclick();
  assert.deepEqual(clicks, ['expand', 'cards'], 'the bar unfolds the panel on Cards');

  const list = dom.addHost('[data-meetmemo-cards]');
  await wait();
  const rows = () => list.shadowRoot.querySelectorAllByClass('row');
  const keys = () => rows().map((r) => r.querySelector('.key').textContent);
  assert.deepEqual(keys(), ['Close the Conversation', 'Still optimistic?'], 'first while it is time to close');
  assert.equal(list.shadowRoot.querySelector('.body'), null, 'it opens on the second click, not by itself');
  rows()[0].click();
  assert.match(list.shadowRoot.querySelector('.body').textContent, /Shall we start with the audit\?Next step Agree to the audit/, 'at once, nothing to wait for');
  await wait(20);
  assert.equal(sent.filter((m) => m.type === 'close').length, 1, 'the server records that it was opened');
  assert.equal(bang().hidden, true, 'opened: the sign goes');

  await push({ alert: true, text: 'A newer line.', nextStep: '', at: 12 });
  assert.match(list.shadowRoot.querySelector('.body').textContent, /Shall we start with the audit/, 'the open words never change while they are read');
  rows()[0].click();
  await push({ alert: false, text: '', nextStep: '', at: 15 }); // a new worry
  assert.deepEqual(keys(), ['Still optimistic?', 'Close the Conversation'], 'back to second place');
  await push({ alert: true, text: 'Ready again.', nextStep: '', at: 20 });
  assert.equal(bang().hidden, false, 'a later alert shows again');
  assert.equal(ctx.MEETMEMO_CARDS.closeAlert(), true);
  ctx.MEETMEMO_CARDS.closeSeen(); // Close pressed in the Claude tab
  assert.deepEqual([bang().hidden, bar().hidden, ctx.MEETMEMO_CARDS.closeAlert()], [true, true, false], 'pressing it there clears it here too');
  assert.deepEqual(told, [true, false, true, false], 'the Claude tab is told only when the sign comes or goes');
});
