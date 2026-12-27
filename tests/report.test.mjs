// REPORT: the call log and the panel's "Report a problem" button (sync/report-dock.js, F29).
// The engine runs on a fake clock; the button runs the real file against a small fake page and the
// real bug tracker worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, runClassic, settle, read } from './harness.mjs';

const load = () => runClassic(['sync/report-dock.js'], {}).MeetMemoReport;
const ME = '@spaces/x/devices/me';
const THEM = '@spaces/x/devices/them';

// A call in 5-second steps. Each step: who makes sound, whose captions arrive, and extra facts.
function call({ self = true, facts = {} } = {}) {
  const { createRecorder } = load();
  let t = 1_800_000_000_000;
  let n = 0;
  const found = [];
  const r = createRecorder({ now: () => t, platform: 'Google Meet', onFinding: (c) => found.push(c) });
  const energy = { you: 0, others: 0 };
  if (self) r.onSelf({ deviceId: ME, deviceName: 'Dana Example' });
  const base = { meeting: 'abc-defg-hij', sync: { pending: 0, stopped: false, lastReceiptAt: 0 }, health: { peer: 'connected', channel: 'open' }, ...facts };
  function step({ sound = [], captions = [], ...more } = {}, times = 1) {
    let code;
    for (let i = 0; i < times; i += 1) {
      t += 5000;
      for (const who of sound) energy[who] += 0.1;
      r.onAudio({ ...energy });
      if (captions.length) r.onSpeech(captions.map((who) => ({ messageId: `${who}-${n += 1}`, deviceId: who === 'you' ? ME : THEM, text: `secret words number ${n} said aloud` })));
      code = r.tick({ ...base, ...more });
    }
    return code;
  }
  step();
  return { r, step, found, wait: (ms) => { t += ms; }, base };
}
const BOTH = { sound: ['you', 'others'], captions: ['you', 'others'] };

test('REPORT-01: a healthy call and genuine silence raise nothing', () => {
  const c = call();
  assert.equal(c.step(BOTH, 60), null);
  assert.equal(c.step({}, 60), null, 'five minutes of silence');
  assert.equal(c.step({ sound: ['others'], captions: ['others'] }, 60), null, 'one person talking, the other listening');
  assert.equal(c.r.verdict().code, 'none');
  assert.equal(c.found.length, 0);
});

test('REPORT-02: one side missing is found for each side, while the other side is still transcribed', () => {
  for (const [side, other] of [['you', 'others'], ['others', 'you']]) {
    const c = call();
    c.step(BOTH, 5);
    assert.equal(c.step({ sound: ['you', 'others'], captions: [other] }, 2), null, 'not after 10 s');
    assert.equal(c.step({ sound: ['you', 'others'], captions: [other] }, 4), `${side}-missing`);
    const v = c.r.verdict();
    assert.equal(v.active, true);
    assert.match(v.headline, side === 'you' ? /Your words/ : /other side/);
    assert.deepEqual([...c.found], [`${side}-missing`], 'logged once without a click');
  }
});

test('REPORT-03: a click minutes later still names the fault, its time and that it is over', () => {
  const c = call();
  c.step(BOTH, 5);
  c.step({ sound: ['you', 'others'], captions: ['others'] }, 12);
  c.step(BOTH, 120); // ten minutes of normal call
  const v = c.r.verdict();
  assert.equal(v.code, 'you-missing');
  assert.equal(v.active, false);
  assert.match(v.when, /From .+ to .+ working again now/);
  assert.match(c.r.report(), /you-missing/);
  c.wait(31 * 60000);
  assert.equal(c.r.verdict().code, 'none', 'too old to be what the click is about');
});

test('REPORT-04: sides are not judged when MeetMemo does not know which captions are yours', () => {
  const c = call({ self: false });
  assert.equal(c.step({ sound: ['you', 'others'], captions: ['others'] }, 40), null);
  assert.match(c.r.report(), /sides cannot be told apart/);
});

test('REPORT-05: short noises spread over a call never add up to a missing side', () => {
  const c = call();
  c.step(BOTH, 5);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(c.step({ sound: ['you', 'others'], captions: ['others'] }), null);
    assert.equal(c.step({ sound: ['others'], captions: ['others'] }, 5), null);
  }
});

test('REPORT-06: nobody transcribed while people talk is "stalled", with the cause when it is known', () => {
  const c = call();
  c.step(BOTH, 5);
  c.step({ sound: ['others'] }, 7);
  assert.equal(c.r.verdict().code, 'stalled');
  assert.match(c.r.verdict().detail, /sending MeetMemo no captions/);
  const cause = (health, re) => {
    const d = call({ facts: { health } });
    d.step({ sound: ['you', 'others'] }, 8);
    assert.equal(d.r.verdict().code, 'stalled');
    assert.match(d.r.verdict().detail, re);
  };
  cause({ peer: 'connected', channel: 'closed' }, /caption connection to Google Meet is closed/);
  cause({ peer: 'connected', channel: 'open', lastRawAt: 1_800_000_030_000, lastParsedAt: 1 }, /changed its caption format/);
  cause({ peer: 'disconnected', channel: 'open' }, /lost its connection/);
  const over = call({ facts: { health: { peer: 'closed', channel: 'closed' } } });
  assert.equal(over.step({}, 20), null, 'a call that ended is not a fault');
});

test('REPORT-07: captured lines missing from the panel are found; not being able to tell is not a fault', () => {
  const c = call();
  assert.equal(c.step({ ...BOTH, inStore: () => true, onScreen: () => true }, 10), null);
  assert.equal(c.step({ ...BOTH, inStore: () => null, onScreen: () => null }, 10), null);
  assert.equal(c.step({ ...BOTH, inStore: () => true, onScreen: () => false }, 6), 'display');
  assert.match(c.r.verdict().detail, /in the panel list but not visible/);
  assert.equal(c.step({ ...BOTH, inStore: () => true, onScreen: () => true }, 2), null, 'ends when lines show again');
  assert.equal(c.step({ ...BOTH, inStore: () => false }, 6), 'display');
  assert.match(c.r.verdict().detail, /not in the panel list/);
});

test('REPORT-08: saving, upload, reload and pause', () => {
  const c = call();
  c.step(BOTH, 3);
  assert.equal(c.step({ ...BOTH, sync: { pending: 12, stopped: false, lastReceiptAt: 1 } }, 8), 'saving');
  assert.equal(c.step(BOTH, 1), null);
  assert.equal(c.step({ ...BOTH, sync: { pending: 0, stopped: true, lastReceiptAt: 1 } }), 'saving');
  assert.match(c.r.verdict().detail, /reloaded/);
  assert.equal(c.step({ ...BOTH, upload: { state: 'error', message: 'Service unavailable' } }), 'upload');
  assert.match(c.r.verdict().detail, /Service unavailable/);
  assert.equal(c.step({ sound: ['you', 'others'], paused: true }, 20), 'paused');
  assert.equal(c.step(BOTH, 1), null, 'nothing is owed after a pause');
});

test('REPORT-09: without an audio signal (Zoom, Teams) it does not guess, and says so', () => {
  const { createRecorder } = load();
  let t = 1_800_000_000_000;
  const r = createRecorder({ now: () => t, platform: 'Zoom' });
  for (let i = 0; i < 60; i += 1) { t += 5000; assert.equal(r.tick({ meeting: '123456789' }), null); }
  assert.match(r.verdict().detail, /cannot hear the audio/);
  assert.match(r.report(), /not measurable/);
});

test('REPORT-10: the report and the saved record hold no caption text and no names, and fit the tracker', () => {
  const c = call();
  for (let i = 0; i < 60; i += 1) { c.step(BOTH, 20); c.step({ sound: ['you', 'others'], captions: ['others'] }, 6); }
  const text = c.r.report({ version: '1' });
  assert.ok(text.length <= 15000, String(text.length));
  assert.match(text, /State at the click/);
  assert.match(text, /Google Meet caption watchdog/);
  for (const s of [text, c.r.save()]) assert.ok(!/secret|Dana|spaces/i.test(s));
});

test('REPORT-11: a tab refresh keeps the record of the same meeting only', () => {
  const a = call();
  a.step(BOTH, 5);
  a.step({ sound: ['you', 'others'], captions: ['others'] }, 8);
  const saved = a.r.save();
  const b = call();
  b.wait(3 * 60000);
  assert.equal(b.r.restore(saved), true);
  assert.equal(b.r.verdict().code, 'you-missing');
  assert.equal(b.r.verdict().active, false);
  const other = call({ facts: { meeting: 'zzz-zzzz-zzz' } });
  assert.equal(other.r.restore(saved), false);
  assert.equal(other.r.restore('not json'), false);
});

// ---------------------------------------------------------------- the button, in a small fake page

const SW_SCOPE = class { static [Symbol.hasInstance]() { return true; } };
const quiet = () => ({ log() {}, info() {}, warn() {}, error() {}, debug() {} });

const sent = []; // every DOM event the page root received
function node(tag) {
  const n = {
    tag, children: [], parent: null, dataset: {}, style: {}, attrs: {}, on: {}, isConnected: true, offsetWidth: 316, offsetHeight: 200, textContent: '',
    setAttribute(k, v) { n.attrs[k] = String(v); }, getAttribute: (k) => n.attrs[k] ?? null,
    addEventListener(t, f) { (n.on[t] ??= []).push(f); }, dispatch(t, e = {}) { return Promise.all((n.on[t] || []).map((f) => f({ stopPropagation() {}, ...e }))); },
    append(...k) { for (const c of k) { c.parent = n; n.children.push(c); } },
    insertBefore(c, ref) { c.parent = n; const i = n.children.indexOf(ref); n.children.splice(i < 0 ? n.children.length : i, 0, c); },
    remove() { if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1); n.parent = null; },
    attachShadow() { n.shadow = node('#shadow'); return n.shadow; }, focus() {},
    dispatchEvent(e) { sent.push(e.type); for (const f of n.on[e.type] || []) f(e); return true; },
    getBoundingClientRect: () => ({ top: 90, bottom: 118, left: 460, right: 488 }),
    all() { return [n, ...n.children.flatMap((c) => c.all()), ...(n.shadow ? n.shadow.all() : [])]; },
  };
  return n;
}

async function tab({ host = 'meet.google.com', pathname = '/abc-defg-hij', tracker = true, find = () => null, style = () => ({}) } = {}) {
  const browser = createBrowser();
  const cfg = { ...runClassic(['meetmemo.config.js'], {}).MEETMEMO_CONFIG, internalBugTracker: tracker };
  runClassic(['debug/bug-tracker.js'], {
    MEETMEMO_CONFIG: cfg, chrome: browser.chromeFor(), ServiceWorkerGlobalScope: SW_SCOPE, addEventListener() {},
    location: { protocol: 'chrome-extension:', pathname: '/service-worker.js', origin: 'chrome-extension://ext' }, console: quiet(),
  });
  await settle();
  const html = node('html');
  const tools = node('div');
  const shot = node('span');
  tools.append(shot);
  shot.parentNode = tools;
  const document = {
    documentElement: html, body: node('body'), visibilityState: 'visible', createElement: node, createElementNS: (_, t) => node(t),
    querySelector: (s) => (s === '[data-meetmemo-shot]' ? shot : find(s)), querySelectorAll: () => [], addEventListener() {},
  };
  const chrome = browser.chromeFor({ url: `https://${host}${pathname}` });
  chrome.runtime.getManifest = () => ({ version: '9.9' });
  const copied = [];
  const timers = [];
  const store = new Map();
  const ctx = runClassic(['debug/bug-tracker.js', 'sync/platforms.js', 'sync/report-dock.js'], {
    CustomEvent, chrome, document, console: quiet(), addEventListener() {}, innerWidth: 1000, innerHeight: 800, getComputedStyle: style,
    location: { protocol: 'https:', host, pathname, origin: `https://${host}` },
    navigator: { userAgent: 'test', clipboard: { writeText: async (x) => { copied.push(x); } } },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    setInterval: (f) => { timers.push(f); return 1; },
    MEETMEMO_SYNC: { isPaused: () => false, stats: () => ({ pending: 0, stopped: false }), currentMeeting: () => ({ sessionId: 's1', meetingCode: 'abc-defg-hij' }) },
  });
  const run = async () => { timers.forEach((f) => f()); await settle(); };
  await run();
  return { browser, ctx, tools, shot, html, copied, run, store, bugs: () => browser.local.data.get('meetmemo_bugs')?.bugs || [] };
}

test('REPORT-12: one click on the header button saves a report, shows its id and copies it on request', async () => {
  const p = await tab();
  const [button, next] = p.tools.children;
  assert.equal(button.className, 'mm-report');
  assert.equal(next, p.shot, 'directly left of Screenshot');
  await p.run();
  assert.equal(p.tools.children.length, 2, 'mounted once');

  const click = button.dispatch('click');
  await settle(60);
  await click;
  assert.equal(p.bugs().length, 1);
  const bug = p.bugs()[0];
  assert.equal(bug.source, 'manual');
  assert.equal(bug.platform, 'googlemeet');
  assert.match(bug.logs, /MeetMemo call report/);
  const card = p.html.children[0];
  const texts = card.all().map((n) => n.textContent);
  assert.ok(texts.includes(`Report saved · ${bug.id}`), texts.join(' | '));
  const copy = card.all().find((n) => n.className === 'copy');
  await copy.dispatch('click');
  assert.match(p.copied[0], /MeetMemo call report/);
  assert.match(copy.textContent, /^Copied/);

  await button.dispatch('click');
  assert.equal(p.html.children.length, 0, 'a second click closes the card');
  assert.equal(p.bugs().length, 1, 'and does not file a second report');
  assert.ok(p.store.get('meetmemo_call_record'), 'record kept for a refresh');
});

test('REPORT-13: shown on Meet, Zoom and Teams; never on Upwork or in a build without the tracker', async () => {
  const has = (p) => p.tools.children.some((c) => c.className === 'mm-report');
  assert.ok(has(await tab({ host: 'app.zoom.us', pathname: '/wc/123456789/join' })));
  assert.ok(has(await tab({ host: 'teams.microsoft.com', pathname: '/v2/' })));
  assert.ok(!has(await tab({ host: 'www.upwork.com', pathname: '/nx/meeting/abcd1234' })));
  const off = await tab({ tracker: false });
  await off.run();
  assert.ok(!has(off));
});

test('REPORT-14: read-only: nothing is ever sent to Meet, and the audio script only reads loudness counters', async () => {
  sent.length = 0;
  const p = await tab();
  await p.run();
  assert.deepEqual([...new Set(sent)], ['MeetMemo-audio-probe'], 'no MeetMemo-rtc command');
  assert.doesNotMatch(read('sync/report-dock.js'), /MeetMemo-rtc|requestGoogleMeetCaptionsAgain|recoverGoogleMeetCaptionsChannel/);
  assert.doesNotMatch(read('sync/meet-audio.js'), /createDataChannel|\.send\(|MeetMemo-rtc/);

  const root = node('html');
  const stats = [
    { type: 'media-source', kind: 'audio', totalAudioEnergy: 0.25 }, { type: 'inbound-rtp', kind: 'audio', totalAudioEnergy: 1.5 },
    { type: 'inbound-rtp', kind: 'audio', totalAudioEnergy: 0.5 }, { type: 'inbound-rtp', kind: 'video' },
  ];
  const pc = { connectionState: 'connected', getStats: async () => new Map(stats.map((s, i) => [i, s])) };
  const levels = [];
  root.addEventListener('MeetMemo-audio-levels', (e) => levels.push({ ...e.detail }));
  const win = { MeetMemoRtc: { RTCPeerConnection: pc } };
  runClassic(['sync/meet-audio.js'], { document: { documentElement: root }, window: win, CustomEvent });
  const probe = async () => { root.dispatchEvent(new CustomEvent('MeetMemo-audio-probe')); await settle(3); };
  await probe();
  assert.deepEqual(levels, [{ you: 0.25, others: 2 }]);
  win.MeetMemoRtc = undefined;
  await probe();
  assert.equal(levels.length, 1, 'silent without a call');
  const m = JSON.parse(read('manifest.json')).content_scripts.find((s) => s.js.includes('sync/meet-audio.js'));
  assert.equal(m.world, 'MAIN');
  assert.deepEqual(m.matches, ['*://meet.google.com/*-*-*']);
});

test('REPORT-15: the panel still renders what the button and the display check rely on', () => {
  const c = read('content.js');
  assert.equal(c.split('"data-meetmemo-shot":""').length - 1, 1);
  assert.equal(c.split('className:"mm-transcript-scroll ').length - 1, 1, 'the list the display check reads');
  assert.equal(c.split('className:"mm-jump-live"').length - 1, 1);
});

// ---------------------------------------------------------------- screen space (F30)

const space = (panel, told = 1433, strip = 0) => ({ space: { panel, real: 1433, told, strip } });

test('SPACE-01: a collapsed panel that still narrows the meeting is found, an open one is not a fault', () => {
  const c = call();
  assert.equal(c.step({ ...BOTH, ...space('open', 1113, 352) }, 20), null, 'open: the strip is meant to be there');
  assert.match(c.r.verdict().space, /352 px on the right are kept for the open panel/);
  assert.equal(c.step({ ...BOTH, ...space('collapsed') }, 20), null);
  assert.match(c.r.verdict().space, /^Screen space: OK.* 1433 px/);
  // 3.1.7378: the strip rule was gone, but the page was still told 320px less.
  assert.equal(c.step({ ...BOTH, ...space('collapsed', 1113) }), null, 'not while the page is still changing');
  assert.equal(c.step({ ...BOTH, ...space('collapsed', 1113) }, 2), 'space');
  const v = c.r.verdict();
  assert.match(v.detail, /told the window is 1113 px wide; it is 1433 px/);
  assert.match(v.space, /NOT OK.*320 px too narrow \(1113 of 1433 px\)/);
  assert.match(c.r.report({ picture: { left: 75, right: 1040, window: 1433 } }), /from 75 to 1040 px across/);
  assert.equal(c.step({ ...BOTH, ...space('collapsed') }), null, 'over as soon as the width is back');
  assert.match(c.r.verdict().when, /working again now/, 'a click afterwards still names it');
  assert.deepEqual([...c.found], ['space']);
  assert.equal(c.r.halts().length, 0, 'not a caption halt');
  // Before 3.1.7377: the strip rule itself stayed.
  assert.equal(c.step({ ...BOTH, ...space('collapsed', 1433, 352) }, 3), 'space');
  assert.match(c.r.verdict().detail, /layout rule/);
});

test('SPACE-02: lost captions are reported first, and an unknown panel is not judged', () => {
  const c = call();
  c.step(BOTH, 5);
  assert.equal(c.step({ sound: ['others'], ...space('collapsed', 1113) }, 8), 'stalled');
  const d = call();
  assert.equal(d.step({ ...BOTH, space: null }, 10), null);
  assert.equal(d.r.verdict().space, '');
  assert.match(d.r.report(), /could not be measured/);
});

test('SPACE-03: every change is kept for the report and over a refresh', () => {
  const a = call();
  a.step({ ...BOTH, ...space('collapsed') }, 5);
  a.step({ ...BOTH, ...space('open', 1113, 352) }, 5);
  a.step({ ...BOTH, ...space('collapsed', 1113) }, 5);
  const log = a.r.report().split('## Screen space, every change')[1].split('##')[0].trim().split('\n');
  assert.equal(log.length, 3, 'one line per change, not per check');
  assert.match(log[2], /panel collapsed: window 1433 px, page told 1113 px, strip rule 0 px/);
  const b = call();
  b.r.restore(a.r.save());
  assert.match(b.r.report(), /panel open: window 1433 px/);
});

test('SPACE-04: in the tab, the card says whether the meeting has its full width', async () => {
  const seen = { '.mm-widget.mm-collapsed': {}, '.mm-widget': {}, '.crqnQb, .cNfpK': {} };
  let told = 1000;
  let maxWidth = 'none';
  const p = await tab({ find: (s) => seen[s] || null, style: () => ({ maxWidth }) });
  p.html.addEventListener('MeetMemo-audio-probe', () => { p.html.dispatchEvent(new CustomEvent('MeetMemo-page-width', { detail: { told } })); });
  const sample = () => p.ctx.MEETMEMO_REPORT.sample();
  const line = () => p.ctx.MEETMEMO_REPORT.recorder.verdict().space;
  sample();
  assert.match(line(), /OK\. The meeting has the full 1000 px/);
  told = 680;
  sample();
  assert.match(line(), /NOT OK.*320 px/);
  told = 1000; maxWidth = 'calc(100% - 352px)';
  sample();
  assert.match(line(), /NOT OK.*352 px/);
  maxWidth = 'none';
  await p.tools.children[0].dispatch('click');
  assert.ok(p.html.children[0].all().some((n) => /^Screen space: OK/.test(n.textContent)), 'shown on the card');
  // The rules it looks for are the ones the panel adds.
  const c = read('content.js');
  for (const rule of ['".crqnQb, .cNfpK"', 'max-width: calc(100% - 352px)', 'width: calc(100% - 356px)', '"margin-right: 352px !important;"', '"MeetMemo-sidebar-on"']) assert.ok(c.includes(rule), rule);
});

test('SPACE-05: the page script reports the width the meeting sees, also before the call connects', async () => {
  const root = node('html');
  const told = [];
  root.addEventListener('MeetMemo-page-width', (e) => told.push(e.detail.told));
  runClassic(['sync/meet-audio.js'], { document: { documentElement: root }, window: { innerWidth: 1113 }, CustomEvent });
  root.dispatchEvent(new CustomEvent('MeetMemo-audio-probe'));
  assert.deepEqual(told, [1113], 'at once, in the same step');
});

// ---------------------------------------------------------------- halts (F32)

const HEALTH = { peer: 'connected', channel: 'open', media: 'open', requests: 0, rebuilds: 0, failures: 0, lastRawAt: 0, lastParsedAt: 0, lastActionAt: 0 };

test('HALT-01: a short halt that repairs itself is logged with its length and ending, without raising a fault', () => {
  const c = call({ facts: { health: HEALTH } });
  c.step(BOTH, 5);
  c.step({ sound: ['others'] }, 3);
  c.step(BOTH, 3);
  const [h, ...more] = c.r.halts();
  assert.equal(more.length, 0);
  assert.equal(h.cause, 'meet-silent');
  assert.equal(h.end, 'back');
  assert.ok(h.to - h.from >= 10000 && h.to - h.from <= 25000, String(h.to - h.from));
  assert.ok(h.heardMs >= 10000);
  assert.equal(load().describeHalt(h).end, 'Came back by itself');
  assert.equal(c.found.length, 0, 'no bug filed, no dot');
  assert.match(c.r.report(), /Every caption halt[\s\S]*Google Meet stopped sending captions/);
});

test('HALT-02: normal calls, silence and pauses are not halts', () => {
  const c = call({ facts: { health: HEALTH } });
  c.step(BOTH, 60);
  c.step({}, 60);
  c.step({ sound: ['others'], captions: ['others'] }, 60);
  c.step({ sound: ['you', 'others'], paused: true }, 20);
  c.step(BOTH, 5);
  assert.equal(c.r.halts().length, 0);
});

test('HALT-03: the cause comes from the state of the connection, and the recovery attempts are counted', () => {
  const cause = (health) => {
    const c = call({ facts: { health: HEALTH } });
    c.step(BOTH, 5);
    c.step({ sound: ['others'], health: { ...HEALTH, ...health } }, 6);
    return c.r.halts()[0].cause;
  };
  assert.equal(cause({ peer: 'disconnected' }), 'offline');
  assert.equal(cause({ channel: 'closed' }), 'channel-closed');
  assert.equal(cause({ media: 'closed' }), 'control-closed');
  assert.equal(cause({}), 'meet-silent');
  assert.equal(cause({ lastRawAt: 1_800_000_040_000, lastParsedAt: 1_800_000_040_000 }), 'dropped');

  const c = call({ facts: { health: { ...HEALTH, requests: 7 } } });
  c.step(BOTH, 5);
  for (let i = 1; i <= 4; i += 1) c.step({ sound: ['others'], health: { ...HEALTH, requests: 7, lastRawAt: 1_800_000_030_000 + i * 5000 } });
  assert.equal(c.r.halts()[0].cause, 'unreadable', 'packets keep coming, none is a caption');

  const d = call({ facts: { health: { ...HEALTH, requests: 7 } } });
  d.step(BOTH, 5);
  d.step({ sound: ['others'], health: { ...HEALTH, requests: 9, rebuilds: 1, channel: 'missing', lastActionAt: 1_800_000_040_000 } }, 6);
  const h = d.r.halts()[0];
  assert.deepEqual([h.requests, h.rebuilds, h.cause, h.to], [2, 1, 'meet-silent', null], 'only this halt\'s attempts; a channel being rebuilt is not the cause');
  assert.match(load().describeHalt(h).end, /Had not come back.*2 caption requests, 1 reconnects/);
});

test('HALT-04: a frozen tab is logged, a throttled hidden tab is not, and a refresh ends an open halt', () => {
  const c = call({ facts: { health: HEALTH } });
  c.step(BOTH, 5);
  c.wait(50000);
  c.step({});
  assert.equal(c.r.halts().length, 0, 'hidden tabs tick once a minute');
  c.wait(10 * 60000);
  c.step({});
  assert.deepEqual([...c.r.halts()].map((h) => [h.cause, h.end]), [['asleep', 'woke']]);
  c.step({ sound: ['others'] }, 6);
  const next = call({ facts: { health: HEALTH } });
  assert.equal(next.r.restore(c.r.save()), true);
  assert.deepEqual([...next.r.halts()].map((h) => h.end), ['woke', 'reloaded']);
});

test('HALT-05: every call is written for the log page, without text or names, also without the bug tracker', async () => {
  for (const tracker of [true, false]) {
    const p = await tab({ tracker });
    await p.run();
    const e = p.browser.local.data.get('meetmemo_halts:s1');
    assert.equal(e.code, 'abc-defg-hij');
    assert.equal(e.platform, 'googlemeet');
    assert.deepEqual(e.items, []);
    assert.equal(e.uid, null);
  }
  const c = call({ facts: { health: HEALTH } });
  c.step(BOTH, 5);
  c.step({ sound: ['others'] }, 6);
  assert.doesNotMatch(JSON.stringify(c.r.halts()), /secret|Dana|spaces/);
});

test('HALT-06: the log page lists this account\'s calls with reason and ending, and every page links to it', async () => {
  const html = read('halts.html');
  const ids = {};
  for (const [, id] of html.matchAll(/\sid="([^"]+)"/g)) { ids[id] = node(id); ids[id].replaceChildren = (...k) => { ids[id].children = k; }; }
  const browser = createBrowser();
  const base = { v: 1, platform: 'googlemeet', version: '1', audio: true, startedAt: 1_800_000_000_000, seenAt: 1_800_000_600_000 };
  const halt = { from: 1_800_000_300_000, to: 1_800_000_330_000, end: 'back', cause: 'meet-silent', heardMs: 20000, requests: 2, rebuilds: 0, actionAt: 1_800_000_328_000 };
  await browser.local.set({
    meetmemo_session: { uid: 'A', email: 'a@example.com' },
    'meetmemo_halts:1': { ...base, uid: 'A', code: 'aaa-aaaa-aaa', items: [halt] },
    'meetmemo_halts:2': { ...base, uid: 'B', code: 'bbb-bbbb-bbb', items: [halt] },
    'meetmemo_halts:3': { ...base, uid: 'A', code: 'ccc-cccc-ccc', items: [] },
  });
  const copied = [];
  runClassic(['extension-auth/session.js', 'sync/platforms.js', 'sync/report-dock.js', 'halts.js'], {
    chrome: browser.chromeFor(), document: { getElementById: (id) => ids[id], createElement: node, documentElement: node('html') },
    location: { protocol: 'chrome-extension:', host: 'ext', hostname: 'ext', pathname: '/halts.html' },
    navigator: { clipboard: { writeText: async (x) => { copied.push(x); } } },
  });
  await settle();
  const text = ids.calls.children.flatMap((c) => c.all()).map((n) => n.textContent).join('|');
  assert.match(text, /aaa-aaaa-aaa/);
  assert.match(text, /30 s\|20 s of speech/);
  assert.match(text, /5 min 0 s into the call/);
  assert.match(text, /Google Meet stopped sending captions/);
  assert.match(text, /Came back 2 s after MeetMemo's last attempt \(2 caption requests\)/);
  assert.match(text, /No halts/);
  assert.doesNotMatch(text, /bbb-bbbb/, 'another account\'s call');
  assert.equal(ids.empty.hidden, true);
  await ids.copy.dispatch('click');
  assert.match(copied[0], /## Reasons\n- 1x Connected, but Google Meet stopped/);
  for (const page of ['history', 'transcript', 'settings', 'behaviour', 'help', 'privacy', 'unavailable']) {
    assert.match(read(`${page}.html`).match(/<nav[\s\S]*?<\/nav>/)[0], /href="halts\.html">Transcription log</, page);
  }
});
