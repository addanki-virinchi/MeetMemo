// The real page adapter and watchdog run against simulated Meet and WebRTC events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { read, settle } from './harness.mjs';

test('MEET-CAPTURE-01: one meeting-scoped watchdog runs alongside the original capture path', () => {
  const c = read('content.js');
  assert.equal(c.split('captionsSilenceWatchdog=dPe(),').length - 1, 1, 'bundle starts dPe() unconditionally');
  assert.equal(c.split('MEETMEMO_MEET_HEALTH').length - 1, 0);
  const m = read('googlemeet.inline.js');
  for (const gone of ['mmCleared', 'meetmemoHealthProbe', 'meetmemoRebindCaptions']) assert.equal(m.includes(gone), false, gone);
  for (const kept of ['case"con":', 'case"setGoogleMeetLanguage":', 'case"requestGoogleMeetCaptionsAgain":', 'case"recoverGoogleMeetCaptionsChannel":']) {
    assert.equal(m.split(kept).length - 1, 1, kept);
  }
  const manifest = JSON.parse(read('manifest.json'));
  const recovery = manifest.content_scripts.find(entry => entry.js.includes('sync/meet-recovery.js'));
  assert.deepEqual(recovery.matches, ['*://meet.google.com/*-*-*']);
  assert.equal(recovery.run_at, 'document_start');
  assert.ok(read('background.js').includes('files:["sync/meet-recovery.js","content.js"]'));
  const all = manifest.content_scripts.flatMap((s) => s.js);
  assert.equal(all.includes('sync/meet-health.js'), false);
  const inj = manifest.content_scripts.find((s) => s.js.includes('rtcinjector.js'));
  assert.ok(inj.matches.includes('*://meet.google.com/*-*-*'), 'the injector loads the Meet adapter');
  assert.equal(inj.run_at, 'document_start', 'before Meet creates its peer connection');
});

function session() {
  const page = meetPage();
  const { win, document, pc, rtc } = page;
  let now = 1000000, timer, paused = false, speaking = true;
  win.location.hostname = 'meet.google.com';
  win.Date = class extends Date { static now() { return now; } };
  win.MutationObserver = class { disconnect() {} observe() {} };
  win.setInterval = fn => { timer = fn; return 1; };
  win.clearInterval = () => { timer = null; };
  document.querySelectorAll = () => [];
  win.MEETMEMO_PANEL = { currentTranscript: () => ({ isPaused: paused }) };
  pc.getStats = async () => new Map([['audio', {
    id: 'audio', kind: 'audio', type: 'inbound-rtp', audioLevel: speaking ? 0.1 : 0
  }]]);
  vm.runInContext(read('sync/meet-recovery.js'), win);
  rtc({ type: 'con' });
  rtc({ type: 'setGoogleMeetLanguage', languageCode: 'en-US', languageId: 1 });
  const recovery = win.MEETMEMO_MEET_RECOVERY;
  recovery.start();
  return {
    ...page, recovery, stats: recovery.stats,
    pause(value) { paused = value; },
    speak(value) { speaking = value; },
    packet() { document.dispatchEvent({ type: 'MeetMemo-captions-parsed' }); },
    async advance(seconds) {
      for (let i = 0; i < seconds; i += 2) {
        now += 2000;
        timer?.();
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  };
}

test('MEET-CAPTURE-02: missing first caption and prolonged outage still recover after three hours', async () => {
  const p = session();
  await p.advance(16);
  assert.ok(p.stats().requests > 0);
  await p.advance(3 * 3600);
  const { requests, rebuilds } = p.stats();
  assert.ok(requests > 50 && rebuilds > 10 && requests + rebuilds < 210);
  await p.advance(180);
  assert.ok(p.stats().requests > requests && p.stats().rebuilds > rebuilds);
  assert.equal(p.pc.channels.filter(c => c.readyState === 'open').length, 2);
  p.packet();
  const before = p.stats().requests;
  await p.advance(14);
  assert.ok(p.stats().requests > before, 'success resets backoff');
});

test('MEET-CAPTURE-05: quiet call, speech resumes, pause, resume and leave', async () => {
  const p = session();
  p.speak(false);
  p.packet();
  await p.advance(600);
  assert.equal(p.stats().rebuilds, 0);
  assert.ok(p.stats().requests <= 7);
  const before = p.stats().requests;
  p.speak(true);
  await p.advance(16);
  assert.ok(p.stats().requests > before);
  p.pause(true);
  const count = p.ms.sent.length;
  await p.advance(600);
  assert.equal(p.ms.sent.length, count);
  p.pause(false);
  await p.advance(12);
  assert.ok(p.ms.sent.length > count);
  p.recovery.stop();
  const stopped = p.stats();
  p.packet();
  await p.advance(120);
  assert.deepEqual(p.stats(), stopped);
  assert.equal(stopped.active, false);
});

test('MEET-CAPTURE-06: reconnect replaces missing channels without closing Meet-owned channels', async () => {
  const p = session();
  await p.advance(6);
  p.pc.connectionState = 'disconnected';
  await p.advance(30);
  const pc = new p.win.RTCPeerConnection();
  const media = new p.RTCDataChannel('media-session');
  pc.dispatchEvent({ type: 'datachannel', channel: media });
  pc.dispatchEvent({ type: 'datachannel', channel: new p.RTCDataChannel('collections') });
  await p.advance(26);
  assert.ok(media.sent.some(bytes => hasText(bytes, 'en-US')));
  assert.ok(pc.channels.some(c => c.label === 'captions'));
  const native = pc.createDataChannel('captions');
  p.rtc({ type: 'recoverGoogleMeetCaptionsChannel', attempt: 1 });
  p.recovery.stop();
  assert.equal(native.readyState, 'open');
});

test('MEET-CAPTURE-07: normal packets for three hours cause no retries even without backend or AI', async () => {
  const p = session();
  for (let i = 0; i < 2700; i++) {
    p.packet();
    await p.advance(4);
  }
  assert.equal(p.stats().requests + p.stats().rebuilds, 0);
});


// ---------------------------------------------------------------- the real page adapter

function meetPage() {
  class ET {
    constructor() { this.l = {}; }
    addEventListener(t, f) { (this.l[t] ??= []).push(f); }
    removeEventListener(t, f) { this.l[t] = (this.l[t] || []).filter(x => x !== f); }
    dispatchEvent(e) { (this.l[e.type] || []).slice().forEach((f) => f(e)); return true; }
  }
  class RTCDataChannel extends ET {
    constructor(label) { super(); this.label = label; this.readyState = 'open'; this.sent = []; this.id = 0; }
    close() { this.readyState = 'closed'; }
    send(d) { this.sent.push(new Uint8Array(d)); }
  }
  class RTCPeerConnection extends ET {
    constructor() { super(); this.connectionState = 'connected'; this.channels = []; }
    createDataChannel(l) { const c = new RTCDataChannel(l); this.channels.push(c); return c; }
    async getStats() { return new Map(); }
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
  const pc = new win.RTCPeerConnection();
  // Meet's call: its media-session and collections channels (the adapter keeps the peer connection
  // that carries "collections").
  const ms = new RTCDataChannel('media-session');
  const coll = new RTCDataChannel('collections');
  pc.dispatchEvent({ type: 'datachannel', channel: ms });
  pc.dispatchEvent({ type: 'datachannel', channel: coll });
  const rtc = (detail) => docEl.dispatchEvent(new win.CustomEvent('MeetMemo-rtc', { detail }));
  const runTimers = (maxMs) => { for (const t of timers.splice(0)) if (t.ms <= maxMs) t.f(); };
  return { pc, ms, events, rtc, runTimers, timers, win, document, RTCDataChannel };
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

test('MEET-CAPTURE-03: captions without CC: MeetMemo opens its own caption channels and subscribes on media-session', async () => {
  const page = meetPage();
  page.rtc({ type: 'con' });
  await settle(5);
  const labels = page.pc.channels.map((c) => c.label);
  assert.ok(labels.includes('captions') && labels.includes('captions_v2'), `caption channels opened (${labels})`);
  page.rtc({ type: 'setGoogleMeetLanguage', languageCode: 'en-US', languageId: 1 });
  await settle(5);
  assert.ok(page.ms.sent.some((b) => hasText(b, 'en-US')), 'subscribed with en-US');
});

test('MEET-CAPTURE-04: Meet clearing its caption config passes through and MeetMemo does not fight it; the watchdog messages restore captions', async () => {
  const page = meetPage();
  page.rtc({ type: 'con' });
  page.rtc({ type: 'setGoogleMeetLanguage', languageCode: 'en-US', languageId: 1 });
  await settle(5);
  const ours = page.ms.sent.find((b) => hasText(b, 'en-US'));
  const before = page.ms.sent.length;
  const timersBefore = page.timers.length;
  page.ms.send(dropString(ours, 'en-US')); // Meet's own client, native captions off
  await settle(5);
  assert.equal(page.ms.sent.length, before + 1, 'passed through untouched');
  assert.equal(page.timers.length, timersBefore, 'nothing scheduled to push the subscription back (no fight with Meet)');
  assert.equal(page.events.some((d) => d.type === 'captions-config-cleared'), false);
  // The bundle watchdog (fast level) asks for captions again:
  page.rtc({ type: 'requestGoogleMeetCaptionsAgain', silentSeconds: 5 });
  await settle(5);
  assert.ok(page.ms.sent.slice(before + 1).some((b) => hasText(b, 'en-US')), 'subscription re-sent');
  // ...and its slow level recreates the caption channels:
  const n = page.pc.channels.length;
  page.rtc({ type: 'recoverGoogleMeetCaptionsChannel', silentSeconds: 60, attempt: 1 });
  await settle(5);
  assert.ok(page.pc.channels.slice(n).some((c) => c.label === 'captions'), 'caption channel recreated');
});

test('MEET-CAPTURE-08: chat cannot mask lost speech and diagnostics separate panel and upload', async () => {
  const p = session();
  p.win.MEETMEMO_PANEL.currentTranscript = () => ({ blocks: [{ type: 'transcript' }] });
  p.win.MEETMEMO_SYNC = { currentMeeting: () => ({ sessionId: 'call' }), stats: () => ({ pending: 3 }) };
  p.win.MeetMemoSession = { KEY: 'user', STATUS_KEY: 'sync', toUser: x => x, statusFor: x => x };
  p.win.chrome = { storage: { local: { get: async () => ({
    sync: { meetings: { call: { state: 'saved', savedAt: 42, meetingCode: 'private' } } }
  }) } } };
  for (let i = 0; i < 10; i++) {
    p.document.documentElement.dispatchEvent({ type: 'MeetMemo-message', detail: {
      type: 'speech', messages: [{ type: 'chat', text: 'private' }]
    } });
    await p.advance(2);
  }
  const report = await p.recovery.diagnostics();
  assert.ok(report.requests > 0 && report.lastPanelUpdateAt > 0);
  assert.equal(report.sync.pending, 3);
  assert.equal(report.upload.savedAt, 42);
  assert.equal(JSON.stringify(report).includes('private'), false);
});
