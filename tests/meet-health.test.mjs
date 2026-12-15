// MEET-HEALTH-*, MEET-PAGE-*, MEET-GATE-01, MEET-UI-01 (F24): Google Meet live captions keep
// flowing for the whole meeting, with Meet's native captions on or off.
//
// MEET-HEALTH: the real recovery engine (sync/meet-health.js) driven by a simulated Meet call on a
//   fake clock (minutes to hours of meeting in milliseconds of test time). The simulated call
//   delivers a caption every second someone speaks while MeetMemo's caption subscription is alive;
//   "lapses" cancel the subscription the way Meet does when native captions are off.
// MEET-PAGE: the real page adapter (googlemeet.inline.js) in a fake page with fake WebRTC objects.
// These are simulations and integration tests; none of them is a live Google Meet test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { read, runClassic, settle } from './harness.mjs';

const loadEngine = () => runClassic(['sync/meet-health.js'], {}).MeetMemoMeetHealth;

test('MEET-HEALTH: prolonged missing peer retries, fresh connection bypasses backoff', () => {
  const r = call({ minutes: 7, events: {
    30: w => { w.pc = 'none'; w.cc = 'none'; w.subscribed = false; },
    330: w => { w.pc = 'connected'; },
  } });
  assert.ok(r.recoveries.some(x => x.at < 60000 && x.type === 'meetmemoRebindCaptions'));
  assert.ok(r.w.captions.includes(331));
  assert.equal(r.engine.status(), 'transcribing');
});

test('MEET-HEALTH: stale probes and parsed-only traffic do not mask a delivery failure', () => {
  let t = 1000;
  const e = loadEngine().createMeetHealth({ now: () => t });
  e.setMeeting('abc-defg-hij');
  e.onSpeech();
  const probe = () => e.onProbe({ pc: 'connected', cc: 'open', probeId: t, parsed: t });
  probe();
  for (let i = 0; i < 60; i++) { t += 5000; probe(); e.tick(); }
  assert.equal(e.status(), 'interrupted');
  assert.equal(e.snapshot().reason, 'transcript-stalled');
  e.onProbe({ pc: 'none', probeId: t - 5000 });
  assert.equal(e.snapshot().peerConnection, 'connected');
  e.onSpeech();
  assert.equal(e.tick(), 'transcribing');
  t += 20000;
  assert.equal(e.tick(), 'reconnecting');
  assert.equal(e.snapshot().reason, 'probe-timeout');
});

test('MEET-PAGE: recover the Meet peer without attaching to unrelated WebRTC', () => {
  const page = meetPage();
  const unrelated = new page.win.RTCPeerConnection();
  page.win.MeetMemoRtc.RTCPeerConnection = undefined;
  page.rtc({ type: 'meetmemoRebindCaptions' });
  assert.equal(page.win.MeetMemoRtc.RTCPeerConnection, page.pc);
  assert.ok(page.pc.channels.some(c => c.label === 'captions'));
  assert.equal(unrelated.channels.length, 0);
});

// ---------------------------------------------------------------- simulated Meet call

function call({
  minutes = 15,
  speaking = () => true, // (second) -> is anyone talking
  lapseEvery = 0, // seconds between subscription lapses (0 = never)
  lapses = [], // extra lapse times (seconds)
  energy = true, // getStats audio energy available (false = no speech signal at all)
  requestWorks = true, // re-sending the subscription restores captions
  recreateWorks = true,
  events = {}, // second -> (world) => void
  tickMs = 2000, probeMs = 5000,
  paused = () => false,
  config = {},
} = {}) {
  const { createMeetHealth } = loadEngine();
  const w = {
    t: 0, pc: 'connected', cc: 'open', ms: 'open', lang: true, subscribed: true,
    remote: 0, raw: 0, parsed: 0, rejected: 0, sent: [], captions: [], spoken: 0, interrupted: 0,
    decodeBroken: false,
  };
  const engine = createMeetHealth({
    now: () => w.t,
    config,
    onInterrupted: () => { w.interrupted += 1; },
    send: (type, extra) => {
      w.sent.push({ at: w.t, type, ...extra });
      if (type === 'requestGoogleMeetCaptionsAgain') { if (requestWorks && w.ms === 'open' && w.pc === 'connected') w.subscribed = true; }
      else if (type === 'recoverGoogleMeetCaptionsChannel') { if (recreateWorks && w.cc === 'open' && w.pc === 'connected') w.subscribed = true; }
      else if (type === 'meetmemoRebindCaptions') { if (w.pc === 'connected') { w.cc = 'open'; if (w.ms === 'open') w.subscribed = true; } }
    },
  });
  engine.setMeeting('abc-defg-hij');
  const probe = () => ({
    pc: w.pc, cc: w.cc, ms: w.ms, lang: w.lang,
    remoteEnergy: energy ? w.remote : -1, localEnergy: energy ? 0 : -1,
    raw: w.raw, parsed: w.parsed, rejected: w.rejected, drops: 0, cleared: 0, reasserts: 0,
  });
  const lapseSet = new Set(lapses);
  let nextTick = 0; let nextProbe = 0;
  const statuses = new Map();
  for (let sec = 0; sec < minutes * 60; sec += 1) {
    w.t = sec * 1000;
    events[sec]?.(w, engine);
    if ((lapseEvery && sec > 0 && sec % lapseEvery === 0) || lapseSet.has(sec)) w.subscribed = false;
    engine.setPaused(paused(sec));
    const talking = speaking(sec);
    if (talking) {
      w.remote += 0.02; // ~0.14 RMS: normal speech
      if (!paused(sec)) w.spoken += 1;
      if (w.subscribed && w.cc === 'open' && w.pc === 'connected') {
        w.raw += 1;
        if (w.decodeBroken) w.rejected += 1;
        else { w.parsed += 1; if (!paused(sec)) w.captions.push(sec); engine.onSpeech(); }
      }
    }
    if (w.t >= nextProbe) { nextProbe = w.t + probeMs; engine.onProbe(probe()); }
    if (w.t >= nextTick) { nextTick = w.t + tickMs; const st = engine.tick(); statuses.set(st, (statuses.get(st) || 0) + 1); }
  }
  // Longest stretch of speech with no caption, in seconds.
  let gap = 0; let run = 0;
  const got = new Set(w.captions);
  for (let sec = 0; sec < minutes * 60; sec += 1) {
    if (speaking(sec) && !paused(sec)) { run = got.has(sec) ? 0 : run + 1; gap = Math.max(gap, run); }
  }
  const recoveries = w.sent.filter((c) => !c.keepalive);
  return { w, engine, gap, coverage: w.captions.length / Math.max(1, w.spoken), statuses, recoveries, keepalives: w.sent.filter((c) => c.keepalive) };
}

// Conversation with natural pauses: 40 s talk, 5 s quiet.
const conversation = (sec) => sec % 45 < 40;

// ---------------------------------------------------------------- the reproduced failure

test('MEET-HEALTH-00: without recovery, a lapsed subscription (captions off) silences the rest of the meeting', () => {
  // The failure as reported: Meet cancels MeetMemo's caption subscription a few minutes in; the
  // channel stays open, nothing errors, and captions never come back. (Recovery disabled here by
  // pushing every timer out of reach, to show the gap the monitor closes.)
  const r = call({ minutes: 15, speaking: conversation, lapses: [6 * 60], config: { keepaliveMs: 1e12, stallMs: 1e12 } });
  assert.ok(r.coverage < 0.45, `most of the meeting is lost (${r.coverage.toFixed(2)})`);
  assert.ok(r.gap > 8 * 60 * 0.8, 'captions never return');
});

for (const [id, minutes] of [['01', 15], ['02', 30], ['03', 60]]) {
  test(`MEET-HEALTH-${id}: native captions off, subscription lapses every 6 min, ${minutes}-minute meeting keeps transcribing`, () => {
    const r = call({ minutes, speaking: conversation, lapseEvery: 6 * 60 });
    assert.ok(r.gap <= 14, `longest gap after a lapse is ${r.gap} s`);
    assert.ok(r.coverage >= 0.97, `coverage ${r.coverage.toFixed(3)}`);
    assert.equal(r.w.interrupted, 0, 'never reported as interrupted');
    assert.equal(r.engine.status(), 'transcribing');
    assert.ok(r.engine.snapshot().recoveries >= Math.floor((minutes * 60) / 360) - 1, 'each lapse was recovered and verified');
  });
}

test('MEET-HEALTH-04: native captions on (Meet keeps the subscription alive): no recovery, no keepalive', () => {
  const r = call({ minutes: 30, speaking: conversation });
  assert.equal(r.recoveries.length, 0);
  assert.equal(r.keepalives.length, 0, 'captions flowing: nothing extra is sent to Meet');
  assert.equal(r.coverage, 1);
});

test('MEET-HEALTH-05: captions switched on/off/on/off: every switch-off lapse is recovered', () => {
  // Each "off" cancels the subscription (Meet sends an empty caption config).
  // Worst case at this level: the page adapter normally re-subscribes 1.5 s after each switch-off by
  // itself (MEET-PAGE-01), so the monitor is only the safety net here.
  const r = call({ minutes: 12, speaking: conversation, lapses: [120, 240, 360, 480, 600] });
  assert.ok(r.gap <= 14, `gap ${r.gap}`);
  assert.ok(r.coverage >= 0.9, `coverage ${r.coverage.toFixed(3)}`);
  assert.equal(r.w.interrupted, 0);
});

test('MEET-HEALTH-06: five minutes of genuine silence trigger no recovery, only cheap keepalives; speech after it is captured', () => {
  const speaking = (sec) => sec < 60 || sec >= 6 * 60;
  const r = call({ minutes: 10, speaking });
  assert.equal(r.recoveries.length, 0, 'silence is not a stall');
  assert.ok(r.keepalives.length >= 2 && r.keepalives.length <= 4, `keepalives during 5 min of silence: ${r.keepalives.length}`);
  assert.equal(r.w.interrupted, 0);
  assert.ok(r.statuses.get('waiting') > 0, 'shown as waiting for speech, not as broken');
  assert.equal(r.gap, 0, 'speech after the silence is captured at once');
});

test('MEET-HEALTH-06b: a lapse during silence is repaired by the keepalive before anyone speaks', () => {
  const speaking = (sec) => sec < 60 || sec >= 5 * 60;
  const r = call({ minutes: 8, speaking, lapses: [90] });
  assert.equal(r.gap, 0);
  assert.equal(r.recoveries.length, 0);
});

test('MEET-HEALTH-07: no speaking signal at all (no audio stats, no CSS indicator): keepalive still restores captions', () => {
  const r = call({ minutes: 20, speaking: conversation, lapseEvery: 6 * 60, energy: false });
  assert.ok(r.gap <= 36, `bounded by the blind keepalive interval (gap ${r.gap} s)`);
  assert.ok(r.coverage >= 0.88, `coverage ${r.coverage.toFixed(2)}`);
  assert.equal(r.w.interrupted, 0, 'never claims a failure it cannot see');
});

test('MEET-HEALTH-08: the caption channel closes: rebind on the next tick', () => {
  const r = call({ minutes: 5, speaking: conversation, events: { 100: (w) => { w.cc = 'closed'; w.subscribed = false; } } });
  const rebind = r.w.sent.find((c) => c.type === 'meetmemoRebindCaptions');
  assert.ok(rebind && rebind.at - 100000 <= 7000, 'rebind within one probe + tick');
  assert.ok(r.gap <= 8);
});

test('MEET-HEALTH-09: open channel that stops delivering, where re-sending the subscription is not enough: ladder reaches recreate/rebind', () => {
  const r = call({ minutes: 6, speaking: conversation, lapses: [100], requestWorks: false, recreateWorks: false });
  const levels = r.recoveries.map((c) => c.type);
  assert.deepEqual(levels.slice(0, 4), ['requestGoogleMeetCaptionsAgain', 'requestGoogleMeetCaptionsAgain', 'recoverGoogleMeetCaptionsChannel', 'meetmemoRebindCaptions']);
  assert.ok(r.gap <= 45, `gap ${r.gap}`);
  assert.equal(r.engine.status(), 'transcribing');
});

test('MEET-HEALTH-10: Meet replaces its peer connection: rebind to the new one', () => {
  const r = call({
    minutes: 5, speaking: conversation,
    events: { 120: (w) => { w.pc = 'none'; w.subscribed = false; w.cc = 'closed'; }, 124: (w) => { w.pc = 'connected'; } },
  });
  assert.ok(r.w.sent.some((c) => c.type === 'meetmemoRebindCaptions' && c.at >= 124000));
  assert.ok(r.gap <= 12, `gap ${r.gap}`);
});

test('MEET-HEALTH-11: internet drops for 40 s: "reconnecting", no attempts while offline, rebind once Meet is back', () => {
  const r = call({
    minutes: 5, speaking: conversation,
    events: { 100: (w) => { w.pc = 'disconnected'; w.subscribed = false; }, 140: (w) => { w.pc = 'connected'; } },
  });
  assert.equal(r.recoveries.filter((c) => c.at > 100000 && c.at < 140000).length, 0, 'nothing sent while Meet itself is reconnecting');
  assert.ok(r.statuses.get('reconnecting') > 0);
  const after = r.recoveries.find((c) => c.at >= 140000);
  assert.equal(after.type, 'meetmemoRebindCaptions');
  assert.equal(r.engine.status(), 'transcribing');
});

test('MEET-HEALTH-12/13: background tab or minimised window: recovers with throttled timers', () => {
  // Hidden tabs run timers at most once a second, which does not slow the 2 s tick.
  const hidden = call({ minutes: 20, speaking: conversation, lapseEvery: 6 * 60, tickMs: 2000, probeMs: 5000 });
  assert.ok(hidden.gap <= 14, `hidden tab gap ${hidden.gap} s`);
  // Worst case, Chrome's intensive throttling (one wake-up a minute): still recovers each time.
  const worst = call({ minutes: 20, speaking: conversation, lapseEvery: 6 * 60, tickMs: 60000, probeMs: 60000 });
  assert.ok(worst.gap <= 130, `recovered within two throttled wake-ups (gap ${worst.gap} s)`);
  assert.ok(worst.coverage >= 0.7, `coverage ${worst.coverage.toFixed(2)}`);
});

test('MEET-HEALTH-17: many speakers, rapid conversation: no false stalls', () => {
  const r = call({ minutes: 20, speaking: () => true });
  assert.equal(r.recoveries.length, 0);
  assert.equal(r.coverage, 1);
});

test('MEET-HEALTH-18: pause stops all recovery; resume continues capture', () => {
  const paused = (sec) => sec >= 120 && sec < 300;
  const r = call({ minutes: 8, speaking: conversation, paused, lapses: [150] });
  assert.equal(r.recoveries.filter((c) => c.at > 120000 && c.at < 300000).length, 0, 'no recovery while paused');
  assert.ok(r.statuses.get('paused') > 0);
  // After resume the lapse that happened while paused is repaired quickly.
  assert.ok(r.gap <= 14, `gap ${r.gap}`);
  assert.equal(r.engine.status(), 'transcribing');
});

test('MEET-HEALTH-19: leaving one meeting and joining another starts from a clean state', () => {
  const { createMeetHealth } = loadEngine();
  let t = 0;
  const sent = [];
  const e = createMeetHealth({ now: () => t, send: (type) => sent.push(type) });
  e.setMeeting('aaa-bbbb-ccc');
  e.onPacket();
  e.onProbe({ pc: 'connected', cc: 'closed', ms: 'open', lang: true, remoteEnergy: 0, localEnergy: 0, raw: 0, parsed: 0, rejected: 0 });
  t = 3000; e.tick();
  assert.ok(e.snapshot().totalRecoveryAttempts >= 1);
  e.setMeeting('ddd-eeee-fff');
  const s = e.snapshot();
  assert.equal(s.totalRecoveryAttempts, 0);
  assert.equal(s.started, false);
  assert.equal(s.history.length, 0);
  e.setMeeting(null);
  assert.equal(e.tick(), 'idle');
});

test('MEET-HEALTH-22: two-hour meeting with a permanently broken feed: bounded attempts and memory, clear status, one report', () => {
  // Meet's media-session channel is gone for good: no level of recovery can re-subscribe.
  const broken = call({
    minutes: 120, speaking: conversation, lapses: [300], requestWorks: false, recreateWorks: false,
    events: { 300: (w) => { w.ms = 'closed'; } },
  });
  const n = broken.recoveries.length;
  assert.ok(n >= 20 && n <= 40, `attempts over 2 hours stay bounded (${n})`);
  assert.equal(broken.engine.status(), 'interrupted', 'the panel says captions stopped');
  assert.equal(broken.w.interrupted, 1, 'one bug report per failure episode, not one per attempt');
  const snap = broken.engine.snapshot();
  assert.ok(snap.history.length <= 20, 'diagnostic history is capped');
  assert.ok(JSON.stringify(snap).length < 6000);
});

test('MEET-HEALTH-23: packets arrive but none decode (Meet changed its format): reported as decode failure', () => {
  const r = call({ minutes: 4, speaking: conversation, events: { 60: (w) => { w.decodeBroken = true; } } });
  assert.equal(r.engine.snapshot().reason, 'decode-failing');
  assert.equal(r.engine.status(), 'interrupted');
});

test('MEET-HEALTH-24: retry now (header chip) sends a rebind at once; a verified caption clears the failure', () => {
  const { createMeetHealth } = loadEngine();
  let t = 0; const sent = [];
  const e = createMeetHealth({ now: () => t, send: (type) => sent.push(type) });
  e.setMeeting('abc-defg-hij');
  assert.equal(e.retryNow(), true);
  assert.deepEqual(sent, ['meetmemoRebindCaptions']);
  t = 1000; e.onPacket();
  assert.equal(e.snapshot().recoveryAttempts, 1);
  e.onSpeech();
  assert.equal(e.snapshot().recoveryAttempts, 0);
  e.setPaused(true);
  assert.equal(e.retryNow(), false, 'nothing is sent while paused');
});

test('MEET-HEALTH-25: diagnostics hold counts and states only, never caption text', () => {
  const r = call({ minutes: 3, speaking: conversation, lapses: [60] });
  const keys = Object.keys(r.engine.snapshot());
  for (const k of ['meetingDurationMs', 'lastCaptionAgeMs', 'peerConnection', 'captionChannel', 'packets', 'recoveryAttempts', 'reason']) assert.ok(keys.includes(k), k);
  assert.ok(!/text|transcript"/i.test(JSON.stringify(r.engine.snapshot()).replace('lastTranscriptEventAgeMs', '')));
});

// ---------------------------------------------------------------- the real page adapter

function meetPage() {
  class ET {
    constructor() { this.l = {}; }
    addEventListener(t, f) { (this.l[t] ??= []).push(f); }
    removeEventListener() {}
    dispatchEvent(e) { (this.l[e.type] || []).slice().forEach((f) => f(e)); return true; }
  }
  class RTCDataChannel extends ET {
    constructor(label) { super(); this.label = label; this.readyState = 'open'; this.sent = []; this.id = 0; }
    send(d) { this.sent.push(new Uint8Array(d)); }
  }
  class RTCPeerConnection extends ET {
    constructor() { super(); this.connectionState = 'connected'; this.channels = []; }
    createDataChannel(l) { const c = new RTCDataChannel(l); this.channels.push(c); return c; }
    async getStats() {
      return new Map([
        ['a', { type: 'inbound-rtp', kind: 'audio', totalAudioEnergy: 1.5 }],
        ['b', { type: 'inbound-rtp', kind: 'audio', totalAudioEnergy: 0.5 }],
        ['c', { type: 'media-source', kind: 'audio', totalAudioEnergy: 0.25 }],
        ['d', { type: 'inbound-rtp', kind: 'video' }],
      ]);
    }
  }
  class Storage { getItem() { return null; } setItem() {} }
  const docEl = new ET();
  const document = new ET();
  Object.assign(document, { documentElement: docEl, readyState: 'complete', head: { prepend() {} }, createElement: () => ({ setAttribute() {} }) });
  const timers = [];
  const win = new ET();
  Object.assign(win, {
    RTCPeerConnection, RTCDataChannel, Storage, localStorage: new Storage(), document,
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    XMLHttpRequest: class { open() {} send() {} }, fetch: async () => ({}), navigator: { userAgent: 'test' },
    location: { host: 'meet.google.com', pathname: '/abc-defg-hij', href: 'https://meet.google.com/abc-defg-hij' },
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    console: { ...console, log() {}, debug() {}, info() {}, warn() {} },
    TextDecoder, TextEncoder, Uint8Array, Promise, Date, Math, JSON, Object, Array, Map, Set, WeakSet, WeakMap, Number, String, Error,
    BigInt, Symbol, DataView, ArrayBuffer, Blob: class {}, Response: class {}, URL, atob, btoa, queueMicrotask, structuredClone, performance,
  });
  win.window = win; win.self = win; win.globalThis = win;
  vm.runInContext(read('googlemeet.inline.js'), vm.createContext(win), { filename: 'googlemeet.inline.js' });
  const events = [];
  docEl.addEventListener('MeetMemo-message', (e) => events.push(e.detail));
  // Meet's call: a peer connection whose media-session and collections channels come from Meet.
  const pc = new win.RTCPeerConnection();
  const ms = new RTCDataChannel('media-session');
  const coll = new RTCDataChannel('collections');
  pc.dispatchEvent({ type: 'datachannel', channel: ms });
  pc.dispatchEvent({ type: 'datachannel', channel: coll });
  const rtc = (detail) => docEl.dispatchEvent(new win.CustomEvent('MeetMemo-rtc', { detail }));
  const runTimers = (maxMs) => { for (const t of timers.splice(0)) if (t.ms <= maxMs) t.f(); };
  return { win, pc, ms, events, rtc, runTimers, timers };
}

// Minimal protobuf rewrite: drop every length-delimited field equal to `value`, fixing parent lengths.
function dropString(bytes, value) {
  const target = new TextEncoder().encode(value);
  const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const varint = (buf, i) => { let v = 0; let s = 0; let b; do { b = buf[i++]; v += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return [v, i]; };
  const enc = (v) => { const out = []; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v); return out; };
  function parse(buf) {
    const out = []; let i = 0;
    while (i < buf.length) {
      const [tag, j] = varint(buf, i); const wt = tag & 7;
      if (wt === 0) { const [, k] = varint(buf, j); out.push(...buf.slice(i, k)); i = k; } else if (wt === 2) {
        const [len, k] = varint(buf, j); const body = buf.slice(k, k + len);
        if (k + len > buf.length) throw new Error('bad');
        if (eq(body, target)) { i = k + len; continue; }
        let inner; try { inner = parse(body); } catch { inner = null; }
        const b = inner ?? [...body];
        out.push(...enc(tag), ...enc(b.length), ...b); i = k + len;
      } else throw new Error('wire type');
    }
    return out;
  }
  return Uint8Array.from(parse([...bytes]));
}
const hasText = (bytes, s) => Buffer.from(bytes).toString('latin1').includes(s);

test('MEET-PAGE-01: Meet clearing its caption config (native captions off) makes MeetMemo re-subscribe; Meet\'s own message still goes out', async () => {
  const page = meetPage();
  page.rtc({ type: 'setGoogleMeetLanguage', languageCode: 'en-US', languageId: 1 });
  await settle(5);
  const ours = page.ms.sent.find((b) => hasText(b, 'en-US'));
  assert.ok(ours, 'MeetMemo subscribed with en-US');
  // Meet's client now sends the same kind of caption command with no language.
  const cleared = dropString(ours, 'en-US');
  assert.ok(!hasText(cleared, 'en-US'));
  const before = page.ms.sent.length;
  page.ms.send(cleared);
  assert.equal(page.ms.sent.length, before + 1, 'Meet\'s own message is passed through untouched');
  assert.ok(page.events.some((d) => d.type === 'captions-config-cleared'));
  page.runTimers(1500);
  await settle(5);
  const resent = page.ms.sent.slice(before + 1).filter((b) => hasText(b, 'en-US'));
  assert.ok(resent.length >= 1, 'subscription re-sent 1.5 s later');
});

test('MEET-PAGE-02: Meet\'s own language messages and acks are not treated as a cleared config', async () => {
  const page = meetPage();
  page.rtc({ type: 'setGoogleMeetLanguage', languageCode: 'en-US', languageId: 1 });
  await settle(5);
  const ours = page.ms.sent.find((b) => hasText(b, 'en-US'));
  page.ms.send(ours); // Meet sending a language itself (e.g. the user picks one in Meet)
  for (const ack of page.ms.sent.filter((b) => !hasText(b, 'en-US'))) page.ms.send(ack);
  assert.equal(page.events.filter((d) => d.type === 'captions-config-cleared').length, 0);
});

test('MEET-PAGE-03: health probe reports states, packet counts and audio energy; rebind opens caption channels', async () => {
  const page = meetPage();
  page.rtc({ type: 'setGoogleMeetLanguage', languageCode: 'en-US', languageId: 1 });
  await settle(5);
  page.rtc({ type: 'meetmemoHealthProbe', probeId: 1 });
  await settle(10);
  const h = page.events.find((d) => d.type === 'capture-health');
  assert.ok(h, 'probe answered');
  assert.equal(h.pc, 'connected');
  assert.equal(h.ms, 'open');
  assert.equal(h.lang, true);
  assert.equal(h.remoteEnergy, 2, 'remote audio energy summed over inbound audio streams');
  assert.equal(h.localEnergy, 0.25, 'microphone energy');
  for (const k of ['raw', 'parsed', 'rejected', 'drops', 'cleared']) assert.equal(typeof h[k], 'number', k);
  assert.ok(!Object.values(h).some((v) => typeof v === 'string' && v.length > 40), 'no caption text in the probe');
  const nBefore = page.pc.channels.length;
  page.rtc({ type: 'meetmemoRebindCaptions' });
  await settle(5);
  const labels = page.pc.channels.slice(nBefore).map((c) => c.label);
  assert.ok(labels.includes('captions'), `rebind created ${labels}`);
  assert.ok(page.ms.sent.filter((b) => hasText(b, 'en-US')).length >= 2, 'and re-sent the subscription');
});

// ---------------------------------------------------------------- bundle gate and in-page glue

test('MEET-GATE-01: the bundle starts its old watchdog (CSS speaking indicator, fixed limits, CC-button toggle) only without the new monitor', () => {
  const c = read('content.js');
  assert.equal(c.split('captionsSilenceWatchdog=self.MEETMEMO_MEET_HEALTH?void 0:dPe(),').length - 1, 1);
  assert.equal(c.split('captionsSilenceWatchdog=dPe(),').length - 1, 0);
  const m = read('googlemeet.inline.js');
  for (const a of ['function mmCleared(', '}}else!Ve&&be&&mmCleared(J)}catch{}', 'case"meetmemoHealthProbe":', 'case"meetmemoRebindCaptions":']) {
    assert.equal(m.split(a).length - 1, 1, a);
  }
});

test('MEET-UI-01: on a Meet tab the monitor registers, probes the page and shows "Captions stopped" only when broken', async () => {
  const listeners = {};
  const rtcSent = [];
  let tickFn;
  const tools = { children: [], prepend(el) { this.children.unshift(el); el.isConnected = true; } };
  const documentElement = {
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f); },
    dispatchEvent: (e) => { if (e.type === 'MeetMemo-rtc') rtcSent.push(e.detail.type); return true; },
  };
  const document = {
    documentElement,
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f); },
    querySelector: (sel) => (sel === '.mm-header-tools' ? tools : null),
    createElement: () => ({ dataset: {}, hidden: false, isConnected: false, setAttribute(k, v) { this[k] = v; }, addEventListener(t, f) { this.onclick = f; } }),
  };
  let clock = 1_000_000;
  const ctx = runClassic(['sync/meet-health.js'], {
    location: { host: 'meet.google.com', pathname: '/abc-defg-hij' },
    document,
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    setInterval: (f) => { tickFn = f; return 1; },
    Date: { now: () => clock },
    console: { ...console, info() {} },
    MEETMEMO_SYNC: { isPaused: () => false, stats: () => ({ pending: 0 }) },
  });
  assert.ok(ctx.MEETMEMO_MEET_HEALTH, 'the bundle sees the monitor and skips its own watchdog');
  tickFn();
  assert.ok(rtcSent.includes('meetmemoHealthProbe'));
  assert.equal(tools.children.length, 0, 'nothing shown while healthy/idle');
  // The caption channel is closed and every recovery fails.
  const msg = (detail) => listeners['MeetMemo-message'].forEach((f) => f({ detail }));
  listeners['MeetMemo-captions-parsed'].forEach((f) => f());
  for (let i = 0; i < 400; i += 1) {
    clock += 2000;
    msg({ type: 'capture-health', pc: 'connected', cc: 'closed', ms: 'open', lang: true, remoteEnergy: i * 0.05, localEnergy: 0, raw: 0, parsed: 0, rejected: 0 });
    tickFn();
  }
  const chip = tools.children[0];
  assert.ok(chip, 'status chip shown');
  assert.equal(chip.dataset.state, 'interrupted');
  assert.equal(chip.textContent, 'Captions stopped');
  assert.equal(ctx.MEETMEMO_MEET_HEALTH.snapshot().sync.pending, 0, 'diagnostics include sync counters');
  // Captions come back: the chip hides.
  clock += 2000;
  msg({ type: 'capture-health', pc: 'connected', cc: 'open', ms: 'open', lang: true, remoteEnergy: 400 * 0.05, localEnergy: 0, raw: 1, parsed: 1, rejected: 0 });
  listeners['MeetMemo-captions-parsed'].forEach((f) => f());
  msg({ type: 'speech', messages: [{ type: 'chat', text: 'hello' }] });
  tickFn();
  assert.equal(chip.hidden, false, 'chat and packet counts cannot verify recovery');
  msg({ type: 'speech', messages: [{ messageId: 'a', text: 'spoken' }] });
  tickFn();
  assert.equal(chip.hidden, true);
  clock += 60000;
  listeners.visibilitychange.forEach(f => f());
  assert.equal(ctx.MEETMEMO_MEET_HEALTH.snapshot().delayedTicks, 1);
  assert.equal(rtcSent.at(-1), 'meetmemoHealthProbe');
});

test('MEET-UI-02: on Zoom and Teams the monitor does nothing', () => {
  const ctx = runClassic(['sync/meet-health.js'], { location: { host: 'app.zoom.us', pathname: '/wc/1' }, document: {} });
  assert.equal(ctx.MEETMEMO_MEET_HEALTH, undefined);
  assert.ok(ctx.MeetMemoMeetHealth.createMeetHealth, 'engine still loadable');
});
