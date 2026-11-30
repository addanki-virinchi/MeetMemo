// UPWORK-01..05: Upwork video meetings (www.upwork.com/nx/meeting/<id>) are captured from
// Upwork's live captions feed like the other platforms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, runClassic, settle, read, json } from './harness.mjs';

const MEETING = 'https://www.upwork.com/nx/meeting/UVM_2126402354085493400';

// ---------------------------------------------------------------- fake Upwork caption feed

const txt = (t) => ({ nodeType: 3, textContent: t });
const elem = (tag, ...childNodes) => ({ nodeType: 1, tagName: tag, childNodes });
// Shaped like Upwork's feed item: li > div(header: [avatar] name, time) + div(text).
function item(speaker, time, text, { avatar = null } = {}) {
  const head = [];
  if (avatar) head.push(elem('SPAN', txt(avatar)));
  if (speaker) head.push(elem('DIV', txt(speaker)));
  if (time) head.push(elem('SPAN', txt(time)));
  const li = elem('LI', elem('DIV', elem('DIV', ...head), elem('DIV', txt(text))));
  li.setText = (t) => { li.childNodes[0].childNodes[1].childNodes[0].textContent = t; };
  return li;
}

function upworkMeetingPage(url = MEETING, { feed = [], files = ['sync/platforms.js', 'sync/upwork-captions.js'], extra = {}, chromeApi } = {}) {
  const events = [];
  const listeners = [];
  const loc = (() => { const u = new URL(url); return { host: u.host, hostname: u.hostname, pathname: u.pathname }; })();
  const page = { feed, events, location: loc };
  const documentElement = {
    addEventListener: (n, f) => listeners.push([n, f]),
    dispatchEvent: (e) => { events.push(e.detail); for (const [n, f] of listeners) if (n === e.type) f(e); return true; },
  };
  const ctx = runClassic(files, {
    chrome: chromeApi || createBrowser().chromeFor({ url, tab: { id: 7 } }),
    location: loc,
    document: { readyState: 'complete', documentElement, querySelectorAll: () => page.feed, addEventListener() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    MutationObserver: class { constructor(f) { page.mutate = f; } observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval() {},
    ...extra,
  });
  page.ctx = ctx;
  page.scan = () => ctx.MEETMEMO_UPWORK._scan();
  page.speech = () => events.filter((e) => e.type === 'speech').flatMap((e) => e.messages);
  return page;
}

// ---------------------------------------------------------------- UPWORK-01 reading the feed

test('UPWORK-01: feed items become speech with speaker, text and a stable id; avatars and follow-ups handled', () => {
  const p = upworkMeetingPage(MEETING, {
    feed: [
      item('Addanki Virinchi', '7:16 PM', 'I opened the meeting', { avatar: 'AV' }),
      item('Client Ada', '7:19 PM', 'Can you do it now?'),
      item('', '', 'and the budget is fixed'), // follow-up line without a header
    ],
  });
  p.scan();
  const msgs = p.speech();
  assert.deepEqual(msgs.map((m) => [m.deviceName, m.text]), [
    ['Addanki Virinchi', 'I opened the meeting'],
    ['Client Ada', 'Can you do it now?'],
    ['Client Ada', 'and the budget is fixed'],
  ]);
  assert.equal(msgs[0].messageId, 'upw:7:16 PM|Addanki Virinchi#0');
  assert.equal(new Set(msgs.map((m) => m.messageId)).size, 3);
  assert.deepEqual(p.events.filter((e) => e.type === 'deviceinfo').map((e) => e.deviceName), ['Addanki Virinchi', 'Client Ada'], 'each speaker announced once');
  assert.equal(p.ctx.MEETMEMO_UPWORK.meetingId(), 'UVM_2126402354085493400');
});

test('UPWORK-01: in-place revisions update the same caption; unchanged items are not re-sent', () => {
  const a = item('Ada', '7:20 PM', 'Speaking');
  const b = item('Bo', '7:20 PM', 'Hello');
  const p = upworkMeetingPage(MEETING, { feed: [a, b] });
  p.scan();
  a.setText('Speaking about the scope of phase two');
  p.scan();
  p.scan(); // nothing changed
  const msgs = p.speech();
  assert.equal(msgs.length, 3);
  assert.equal(msgs[2].messageId, msgs[0].messageId);
  assert.equal(msgs[2].text, 'Speaking about the scope of phase two');
  assert.ok(msgs[2].messageVersion > msgs[0].messageVersion, 'newer revision wins');
});

test('UPWORK-01: the same speaker twice in one minute gets two lines; a re-rendered feed or a reload creates no duplicates', () => {
  const feed = () => [item('Ada', '7:20 PM', 'First thing'), item('Ada', '7:20 PM', 'Second thing')];
  const p = upworkMeetingPage(MEETING, { feed: feed() });
  p.scan();
  const ids = p.speech().map((m) => m.messageId);
  assert.deepEqual(ids, ['upw:7:20 PM|Ada#0', 'upw:7:20 PM|Ada#1']);
  p.feed = feed(); // Upwork re-rendered the list: new elements, same content
  p.scan();
  assert.equal(p.speech().length, 2, 'nothing re-sent');
  const reloaded = upworkMeetingPage(MEETING, { feed: feed() }); // tab reloaded, feed shown again
  reloaded.scan();
  assert.deepEqual(reloaded.speech().map((m) => m.messageId), ids, 'same ids: the saved lines are updated, not duplicated');
});

test('UPWORK-01: in-app navigation away from the meeting stops capture; a new meeting starts fresh', () => {
  const p = upworkMeetingPage(MEETING, { feed: [item('Ada', '7:20 PM', 'Hello')] });
  p.scan();
  p.location.pathname = '/nx/messages/rooms/room_1';
  p.feed = [item('Ada', '7:21 PM', 'Not a meeting page any more')];
  p.scan();
  assert.equal(p.ctx.MEETMEMO_UPWORK.meetingId(), null, 'the panel sees the meeting end');
  assert.equal(p.speech().length, 1);
  p.location.pathname = '/nx/meeting/UVM_99999999/';
  p.feed = [item('Ada', '7:20 PM', 'Hello')];
  p.scan();
  assert.equal(p.ctx.MEETMEMO_UPWORK.meetingId(), 'UVM_99999999');
  assert.equal(p.speech().length, 2, 'the next meeting\'s captions are sent even if they look the same');
});

test('UPWORK-01: the adapter does nothing on other sites or on non-meeting Upwork pages', () => {
  const other = upworkMeetingPage('https://meet.google.com/abc-defg-hij', { feed: [item('Ada', '7:20 PM', 'Hello')] });
  assert.equal(other.ctx.MEETMEMO_UPWORK, undefined, 'the panel does not treat Meet as Upwork');
  const messages = upworkMeetingPage('https://www.upwork.com/nx/find-work/', { feed: [item('Ada', '7:20 PM', 'Hello')] });
  messages.scan();
  assert.equal(messages.speech().length, 0);
  assert.equal(messages.ctx.MEETMEMO_UPWORK.meetingId(), null);
});

// ---------------------------------------------------------------- UPWORK-02 saved like any meeting

function meetingsBackend() {
  const meetings = new Map();
  let n = 0;
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (!(opts.headers?.Authorization || '').startsWith('Bearer tok-')) return json(401, { error: 'unauthenticated' });
    if (u.pathname === '/v1/meetings' && opts.method === 'POST') { const id = `meeting-${++n}`; meetings.set(id, { body, segments: new Map() }); return json(201, { id }); }
    const m = u.pathname.match(/^\/v1\/meetings\/([^/]+)\/segments$/);
    if (m && opts.method === 'POST') {
      const mt = meetings.get(decodeURIComponent(m[1]));
      for (const s of body.segments) mt.segments.set(s.messageId, s);
      return json(200, { written: body.segments.length, stale: 0 });
    }
    throw new Error(`unexpected ${opts.method} ${u.pathname}`);
  };
  return { fetchImpl, created: () => [...meetings.values()].map((m) => m.body), segments: () => [...meetings.values()].flatMap((m) => [...m.segments.values()]) };
}

test('UPWORK-02: an Upwork meeting\'s captions are saved to the account as an Upwork meeting, latest revision kept', async () => {
  const browser = createBrowser(); const backend = meetingsBackend();
  const w = runClassic(['meetmemo.config.js', 'extension-auth/session.js', 'extension-auth/sessionAuthority.js', 'sync/segment-id.js', 'sync/worker.js'], {
    chrome: browser.chromeFor({ url: 'chrome-extension://ext/service-worker.js' }), fetch: backend.fetchImpl,
  });
  await w.MeetMemoSync.authority.commitLogin({ uid: 'A', email: 'a@x.test', idToken: 'tok-A', refreshToken: 'r-A', expiresIn: 3600 });

  let flush;
  const ss = new Map();
  const a = item('Client Ada', '7:20 PM', 'What is your');
  const p = upworkMeetingPage(MEETING, {
    feed: [a],
    chromeApi: browser.chromeFor({ url: MEETING, tab: { id: 7, index: 1, windowId: 1 } }),
    // Manifest order: platforms, the Upwork adapter, then the sync layer.
    files: ['extension-auth/session.js', 'extension-auth/localBridge.js', 'extension-auth/links.js', 'sync/live-detect.js', 'sync/platforms.js', 'sync/upwork-captions.js', 'sync/content.js'],
    extra: {
      sessionStorage: { getItem: (k) => ss.get(k) ?? null, setItem: (k, v) => ss.set(k, v) },
      crypto: { randomUUID: () => 'tab-1', subtle: globalThis.crypto.subtle },
      addEventListener() {},
      setInterval: (f) => { flush = f; return 1; },
    },
  });
  p.scan();
  a.setText('What is your timeline for the first milestone?');
  p.scan();
  flush();
  for (let i = 0; i < 50 && !backend.segments().length; i += 1) await settle(20); // upload is async (worker queue)
  const [created] = backend.created();
  assert.equal(created.platform, 'upwork');
  assert.equal(created.meetingCode, 'UVM_2126402354085493400');
  assert.match(created.title, /^Upwork client call — /);
  const segs = backend.segments();
  assert.equal(segs.length, 1, 'one line, revised in place');
  assert.equal(segs[0].text, 'What is your timeline for the first milestone?');
  assert.equal(segs[0].speaker, 'Client Ada');
  assert.equal(p.ctx.MEETMEMO_SYNC.currentMeeting().platform, 'upwork', 'Claude and the assist buttons address this meeting');
});

// ---------------------------------------------------------------- UPWORK-03 starting the scripts

function workerWith({ tabs = [], live = false } = {}) {
  const calls = [];
  const listeners = { message: [], installed: [] };
  const manifest = JSON.parse(read('manifest.json'));
  const chrome = {
    runtime: {
      id: 'ext',
      getManifest: () => manifest,
      onMessage: { addListener: (f) => listeners.message.push(f) },
      onInstalled: { addListener: (f) => listeners.installed.push(f) },
    },
    tabs: { query: async (q) => { calls.push(['query', q.url]); return tabs; } },
    scripting: {
      executeScript: async (o) => { calls.push(['js', o.target.tabId, o.files || 'probe']); return [{ result: o.func ? live : undefined }]; },
      insertCSS: async (o) => { calls.push(['css', o.target.tabId, o.files]); },
    },
  };
  runClassic(['sync/upwork-worker.js'], { chrome });
  return { calls, listeners, manifest };
}

test('UPWORK-03: in-app navigation into a meeting starts the same scripts the manifest declares, in order', async () => {
  const w = workerWith();
  w.listeners.message.forEach((f) => f({ type: 'meetmemo-upwork-meeting' }, { id: 'ext', tab: { id: 9 }, frameId: 0, url: `${MEETING}?ref=messages` }));
  await settle(10);
  const sync = w.manifest.content_scripts.find((c) => c.js.includes('sync/upwork-captions.js'));
  assert.deepEqual(w.calls, [
    ['js', 9, 'probe'],
    ['css', 9, ['content.css', 'ui/widget-theme.css']],
    ['js', 9, sync.js],
    ['js', 9, ['content.js']],
  ]);
});

test('UPWORK-03: no injection for other pages, other frames, other senders, or when already running', async () => {
  const w = workerWith();
  const send = (sender) => w.listeners.message.forEach((f) => f({ type: 'meetmemo-upwork-meeting' }, sender));
  send({ id: 'ext', tab: { id: 9 }, frameId: 0, url: 'https://www.upwork.com/nx/find-work/' });
  send({ id: 'ext', tab: { id: 9 }, frameId: 3, url: MEETING });
  send({ id: 'other-ext', tab: { id: 9 }, frameId: 0, url: MEETING });
  send({ id: 'ext', tab: { id: 9 }, frameId: 0, url: 'https://upwork.com.evil.test/nx/meeting/UVM_12345678' });
  await settle(10);
  assert.deepEqual(w.calls, []);
  const running = workerWith({ live: true });
  running.listeners.message.forEach((f) => f({ type: 'meetmemo-upwork-meeting' }, { id: 'ext', tab: { id: 9 }, frameId: 0, url: MEETING }));
  await settle(10);
  assert.deepEqual(running.calls, [['js', 9, 'probe']], 'a live copy is left alone');
});

test('UPWORK-03: meeting tabs already open when the extension is installed or updated are started', async () => {
  const w = workerWith({ tabs: [{ id: 4 }, { id: 5 }] });
  await w.listeners.installed[0]({ reason: 'update' });
  await settle(20);
  assert.deepEqual(JSON.parse(JSON.stringify(w.calls[0])), ['query', ['*://*.upwork.com/nx/meeting/*', '*://*.upwork.com/nx/UVM_*']]);
  assert.deepEqual(w.calls.filter((c) => c[2] === 'probe').map((c) => c[1]), [4, 5]);
  assert.equal(w.calls.filter((c) => c[0] === 'js' && c[2][0] === 'content.js').length, 2);
});

test('UPWORK-03: sync/upwork.js reports in-app navigation into a meeting once, and not when the scripts already run', async () => {
  const sent = [];
  const page = (url, extra = {}) => {
    const u = new URL(url);
    const location = { host: u.host, hostname: u.hostname, pathname: u.pathname };
    const ctx = runClassic(['sync/platforms.js', 'sync/upwork.js'], {
      chrome: { runtime: { sendMessage: async (m) => { sent.push(m); } }, storage: { local: { get: async () => ({}), set: async () => {} } } },
      location,
      document: { readyState: 'complete', documentElement: {}, querySelectorAll: () => [] },
      addEventListener() {},
      MutationObserver: class { observe() {} },
      setInterval: () => 1,
      ...extra,
    });
    return { ctx, location };
  };
  const p = page('https://www.upwork.com/nx/messages/rooms/room_1');
  assert.equal(sent.length, 0);
  p.location.pathname = '/nx/meeting/UVM_2126402354085493400';
  p.ctx.MeetMemoUpwork.checkMeeting();
  p.ctx.MeetMemoUpwork.checkMeeting();
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ type: 'meetmemo-upwork-meeting', code: 'UVM_2126402354085493400' }]);
  page(MEETING, { MEETMEMO_UPWORK: { alive: () => true } });
  assert.equal(sent.length, 1, 'opened directly: the manifest already started everything');
});

// ---------------------------------------------------------------- UPWORK-04 wiring

test('UPWORK-04: the panel bundle starts on Upwork meetings through the adapter (JL / xf patches)', () => {
  const content = read('content.js');
  const once = (s) => assert.equal(content.split(s).length - 1, 1, s.slice(0, 80));
  once('}else if(_n())return;if(self.MEETMEMO_UPWORK)return self.MEETMEMO_UPWORK.meetingId()??void 0}');
  once('function JL(){return XL()||tm()||_n()||!!self.MEETMEMO_UPWORK}');
});

test('UPWORK-04: manifest runs the panel and sync layer on Upwork meeting pages only, adapter before sync', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const UP = ['*://*.upwork.com/nx/meeting/*', '*://*.upwork.com/nx/UVM_*'];
  const panel = manifest.content_scripts.find((c) => c.js.includes('content.js'));
  const sync = manifest.content_scripts.find((c) => c.js.includes('sync/content.js'));
  const rtc = manifest.content_scripts.find((c) => c.js.includes('rtcinjector.js'));
  for (const h of UP) {
    assert.ok(panel.matches.includes(h) && sync.matches.includes(h), h);
    assert.ok(!rtc.matches.includes(h), 'Upwork captions are in the DOM: no page-world adapter');
  }
  assert.ok(!panel.matches.some((m) => m === '*://*.upwork.com/*'), 'not on the rest of Upwork');
  const order = (f) => sync.js.indexOf(f);
  assert.ok(order('sync/platforms.js') < order('sync/upwork-captions.js') && order('sync/upwork-captions.js') < order('sync/content.js'));
  assert.equal(sync.run_at, 'document_start', 'the adapter exists before the panel (document_idle) checks for it');
  assert.ok(read('service-worker.js').includes("'sync/upwork-worker.js'"));
  const war = manifest.web_accessible_resources.find((w) => w.resources.includes('auth.html'));
  assert.ok(war.matches.includes('*://*.upwork.com/*'), 'panel pages open from Upwork meetings');
});

test('UPWORK-05: meeting sub-pages keep the meeting id; other Upwork pages are not meetings', () => {
  const P = runClassic(['sync/platforms.js'], {}).MeetMemoPlatforms;
  const code = (url) => { const u = new URL(url); return P.meetingCode('upwork', { host: u.host, pathname: u.pathname }); };
  assert.equal(code('https://www.upwork.com/nx/meeting/UVM_2126402354085493400/lobby'), 'UVM_2126402354085493400');
  assert.equal(code('https://upwork.com/nx/meeting/abc123XYZ'), 'abc123XYZ');
  assert.equal(code('https://www.upwork.com/nx/meeting/'), null);
  assert.equal(code('https://www.upwork.com/nx/meetings-list/'), null);
});
