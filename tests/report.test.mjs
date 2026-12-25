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

async function tab({ host = 'meet.google.com', pathname = '/abc-defg-hij', tracker = true } = {}) {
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
    querySelector: (s) => (s === '[data-meetmemo-shot]' ? shot : null), addEventListener() {},
  };
  const chrome = browser.chromeFor({ url: `https://${host}${pathname}` });
  chrome.runtime.getManifest = () => ({ version: '9.9' });
  const copied = [];
  const timers = [];
  const store = new Map();
  const ctx = runClassic(['debug/bug-tracker.js', 'sync/platforms.js', 'sync/report-dock.js'], {
    CustomEvent, chrome, document, console: quiet(), addEventListener() {}, innerWidth: 1000, innerHeight: 800,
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
