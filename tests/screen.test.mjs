// SCREEN-EXT-* and ASK-IMG-EXT-* (2026-12-11): shared-screen reading on the service-worker side
// (sync/screen-worker.js), pictures in the Claude tab's "Ask me anything" (sync/assist-worker.js,
// sync/assist-dock.js) and their wiring. Backend side: backend/test/screen.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read, runClassic } from './harness.mjs';

const screenCtx = () => runClassic(['sync/screen-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true });
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const hex = (bits) => '1'.repeat(bits).padEnd(256, '0').match(/.{4}/g).map((n) => parseInt(n, 2).toString(16)).join('');

function screenEngine({ prefs = { screenCapture: true }, tab = { id: 7, active: true, windowId: 1 }, win = { state: 'normal' }, frames = [], fetchImpl, captureFails = false } = {}) {
  const { MeetMemoScreen } = screenCtx();
  const log = { captures: 0, posts: [], tabsGet: 0 };
  let clock = 1_000_000;
  const tabState = { ...tab };
  const engine = MeetMemoScreen.createScreenEngine({
    storage: { get: async () => ({ meetmemo_prefs: prefs }) },
    authority: { getUser: async () => ({ uid: 'A' }), getAuth: async () => ({ idToken: 'tok', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }) },
    baseUrl: 'http://api.test',
    tabs: { get: async () => { log.tabsGet += 1; return { ...tabState }; } },
    windows: { get: async () => win },
    capture: async () => { log.captures += 1; if (captureFails) throw new Error('Missing activeTab permission'); return 'data:image/jpeg;base64,AAAA'; },
    encode: async () => frames.shift(),
    fetchImpl: fetchImpl || (async (url, opts) => { log.posts.push({ url, body: JSON.parse(opts.body) }); return json({ status: 'added', observation: { title: 'Pricing' }, stats: {} }); }),
    now: () => clock,
  });
  return { engine, log, tabState, advance: (ms) => { clock += ms; } };
}
const meeting = { sessionId: 'tab-7', platform: 'googlemeet' };
const frame = (bits) => ({ phash: hex(bits), data: 'QUJDREVGR0hJSktMTU5PUA==', mediaType: 'image/jpeg' });

test('SCREEN-EXT-01: the difference hash and distance are stable on plain pixels', () => {
  const { MeetMemoScreen: S } = screenCtx();
  const flat = new Array(17 * 16).fill(100);
  const ramp = Array.from({ length: 17 * 16 }, (_, i) => 255 - (i % 17) * 10);
  assert.equal(S.dhash(flat), '0'.repeat(64));
  assert.equal(S.dhash(ramp), 'f'.repeat(64));
  assert.equal(S.hamming(S.dhash(flat), S.dhash(ramp)), 256);
  assert.equal(S.hamming(hex(5), hex(0)), 5);
  assert.equal(S.hamming('ab', 'abc'), Infinity);
});

test('SCREEN-EXT-02: off by default, and nothing is captured unless the meeting tab is on screen', async () => {
  let s = screenEngine({ prefs: {} });
  assert.equal((await s.engine.tick(7, { meeting })).status, 'off');
  assert.equal(s.log.captures, 0);
  s = screenEngine({ prefs: { screenCapture: 'yes' } });
  assert.equal((await s.engine.tick(7, { meeting })).status, 'off', 'only an explicit true switches it on');
  s = screenEngine({ tab: { id: 7, active: false, windowId: 1 } });
  assert.equal((await s.engine.tick(7, { meeting })).status, 'hidden');
  s = screenEngine({ win: { state: 'minimized' } });
  assert.equal((await s.engine.tick(7, { meeting })).status, 'hidden');
  assert.equal(s.log.captures, 0);
  assert.equal(s.log.posts.length, 0);
  assert.equal((await screenEngine().engine.tick(7, {})).status, 'no_meeting');
});

test('SCREEN-EXT-03: changed frames are sent once; unchanged frames never leave the browser', async () => {
  const s = screenEngine({ frames: [frame(0), frame(3), frame(100), frame(101)] });
  let r = await s.engine.tick(7, { meeting });
  assert.equal(r.status, 'added');
  assert.equal(r.title, 'Pricing');
  assert.equal(s.log.posts.length, 1);
  assert.equal(s.log.posts[0].url, 'http://api.test/v1/meetings/m1/ai/screen');
  assert.deepEqual(Object.keys(s.log.posts[0].body).sort(), ['at', 'image', 'mediaType', 'phash']);
  r = await s.engine.tick(7, { meeting }); // 3 bits changed: the same picture
  assert.equal(r.status, 'same');
  assert.equal(s.log.posts.length, 1);
  r = await s.engine.tick(7, { meeting }); // a new slide
  assert.equal(r.status, 'added');
  assert.equal(s.log.posts.length, 2);
  r = await s.engine.tick(7, { meeting });
  assert.equal(r.status, 'same');
});

test('SCREEN-EXT-04: switching away mid-capture drops the frame; no permission, old servers and errors back off quietly', async () => {
  // The user switched tabs while the frame was taken: thrown away, never sent. tabs.get is asked
  // before and after the capture; the second answer says the meeting tab is no longer shown.
  let n = 0;
  const { MeetMemoScreen } = screenCtx();
  const posts = [];
  const e = MeetMemoScreen.createScreenEngine({
    storage: { get: async () => ({ meetmemo_prefs: { screenCapture: true } }) },
    authority: { getUser: async () => ({ uid: 'A' }), getAuth: async () => ({ idToken: 'tok', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1' }) },
    baseUrl: 'http://api.test',
    tabs: { get: async () => ({ id: 7, active: (n += 1) === 1, windowId: 1 }) },
    windows: { get: async () => ({ state: 'normal' }) },
    capture: async () => 'data:,',
    encode: async () => frame(0),
    fetchImpl: async (url, opts) => { posts.push(opts); return json({ status: 'added' }); },
  });
  assert.equal((await e.tick(7, { meeting })).status, 'hidden');
  assert.equal(posts.length, 0);

  let s = screenEngine({ captureFails: true, frames: [frame(0)] });
  assert.equal((await s.engine.tick(7, { meeting })).status, 'no_permission');
  assert.equal((await s.engine.tick(7, { meeting })).status, 'waiting', 'backs off instead of retrying every tick');
  s.advance(31_000);
  assert.equal((await s.engine.tick(7, { meeting })).status, 'no_permission');

  s = screenEngine({ frames: [frame(0), frame(90)], fetchImpl: async () => json({ error: 'route_not_found' }, 404) });
  assert.equal((await s.engine.tick(7, { meeting })).status, 'unsupported');
  assert.equal((await s.engine.tick(7, { meeting })).status, 'unsupported');
  assert.equal(s.log.captures, 1, 'an old server is not asked again');

  // Throttled by the server: the same frame is sent again later (its hash is not remembered).
  const replies = [{ status: 'throttled' }, { status: 'added' }];
  s = screenEngine({ frames: [frame(0), frame(0)], fetchImpl: async () => json(replies.shift()) });
  assert.equal((await s.engine.tick(7, { meeting })).status, 'throttled');
  assert.equal((await s.engine.tick(7, { meeting })).status, 'added');
});

test('SCREEN-EXT-05: wiring: worker loaded, 3 s cadence, switch in Settings and the Claude tab, attach placeholder in the panel', () => {
  assert.match(read('service-worker.js'), /'sync\/screen-worker\.js'/);
  const cfg = read('meetmemo.config.js');
  assert.match(cfg, /screenIntervalMs: 3000/);
  assert.match(cfg, /screenChangeBits: 20/);
  const html = read('settings.html');
  assert.match(html, /<input type="checkbox" id="screen-capture">/, 'unchecked until prefs load');
  assert.match(read('settings.js'), /\$\('screen-capture'\)\.checked = prefs\.screenCapture === true/);
  const dock = read('sync/assist-dock.js');
  assert.match(dock, /screenOn = p\.screenCapture === true/);
  assert.match(dock, /document\.hidden \|\| self\.MEETMEMO_SYNC\?\.isPaused\?\.\(\)/, 'no ticks while hidden or paused');
  assert.match(dock, /name: SCREEN_PORT/);
  assert.match(read('sync/screen-worker.js'), /const PORT_NAME = 'meetmemo-screen'/);
  assert.match(read('sync/content.js'), /self\.MEETMEMO_SYNC = \{\s*\/\/[^\n]*\n\s*isPaused,/);
  // Bundle: exactly one attach placeholder, right before the mic button.
  const bundle = read('content.js');
  const anchor = 'ie.default.createElement("span",{"data-meetmemo-attach":"",className:"mm-attach-host"}),ie.default.createElement(mmMic,{value:r,onText:i}),';
  assert.equal(bundle.split(anchor).length - 1, 1);
  assert.equal(bundle.split('data-meetmemo-attach').length - 1, 1);
  const css = read('ui/widget-theme.css');
  assert.match(css, /\.mm-composer textarea\.mm-input \{ padding-right: 132px !important; \}/);
  assert.match(css, /\.mm-composer \.mm-attach-host \{[^}]*pointer-events: none/);
});

function sseResponse(chunks) {
  const enc = new TextEncoder();
  const body = new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close(); } });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
function askEngine(fetchImpl) {
  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  return ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async () => ({}) },
    authority: { getUser: async () => ({ uid: 'A' }), getAuth: async () => ({ idToken: 'tok', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }), drain: async () => {} },
    baseUrl: 'http://api.test',
    segmentDocId: async (id) => `s_${id}`,
    fetchImpl,
  });
}
const answer = () => sseResponse(['event: meta\ndata: {"threadId":"t1"}\n\nevent: delta\ndata: {"text":"It shows 12% growth."}\n\nevent: done\ndata: {"status":"complete"}\n\n']);
const pic = (s) => ({ mediaType: 'image/jpeg', data: Buffer.from(`picture-${s}-picture`).toString('base64') });

test('ASK-IMG-EXT-01: Ask me anything sends pictures with the question, in meeting context, on Opus by default', async () => {
  const bodies = [];
  const e = askEngine(async (url, opts) => { bodies.push(JSON.parse(opts.body)); return answer(); });
  const r = await e.ask({ meeting, question: 'What does this chart show?', images: [pic(1), pic(2), { mediaType: 'text/html', data: 'PGI+' }, pic(3), pic(4), pic(5)] });
  assert.equal(r.text, 'It shows 12% growth.');
  assert.equal(r.images, 4);
  const b = bodies[0];
  assert.equal(b.context, 'meeting');
  assert.equal(b.images.length, 4, 'at most 4, and only pictures');
  assert.ok(b.images.every((im) => im.mediaType === 'image/jpeg'));
  assert.equal(b.model, 'claude-opus-5-5');
  // A picture without words is a question too; nothing at all is not.
  await e.ask({ meeting, images: [pic(9)] });
  assert.equal(bodies[1].question, undefined);
  assert.equal(bodies[1].images.length, 1);
  await assert.rejects(e.ask({ meeting, question: '  ' }), { code: 'empty_question' });
  // Text only: unchanged apart from the meeting context.
  await e.ask({ meeting, question: 'Who spoke first?' });
  assert.equal(bodies[2].images, undefined);
});

test('ASK-IMG-EXT-02: an older server: text questions are asked again without meeting context; pictures say why they cannot be read', async () => {
  const bodies = [];
  const e = askEngine(async (url, opts) => {
    const b = JSON.parse(opts.body);
    bodies.push(b);
    return b.context ? json({ error: 'invalid_request', message: 'Unrecognized key: context' }, 400) : answer();
  });
  const r = await e.ask({ meeting, question: 'Who spoke first?' });
  assert.equal(r.text, 'It shows 12% growth.');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].context, undefined);
  await assert.rejects(e.ask({ meeting, question: 'And this?', images: [pic(1)] }), { code: 'images_unsupported' });
});

test('ASK-IMG-EXT-03: the Claude tab attaches, previews, removes and sends pictures, and keeps text-only asks working', () => {
  const dock = read('sync/assist-dock.js');
  assert.match(dock, /const MAX_IMAGES = 4;/);
  assert.match(dock, /const ATTACH_SEL = '\[data-meetmemo-attach\]';/);
  assert.match(dock, /input\.accept = 'image\/\*';\s*input\.multiple = true;/);
  assert.match(dock, /function removeImage\(i\)/);
  assert.match(dock, /e\.target\?\.id !== 'MeetMemo-ai-chat-input'/, 'paste into the Ask box attaches');
  assert.match(dock, /async function ask\(question, images = takePending\(\)\)/);
  assert.match(dock, /ask\(current\.question, current\.images \|\| \[\]\)/, 'Regenerate resends the same pictures');
  assert.match(dock, /if \(busy \|\| \(!String\(question \|\| ''\)\.trim\(\) && !pending\.length\)\) return false;/);
  assert.match(dock, /img\.src = p\.url;/, 'previews are object URLs, never HTML');
  assert.doesNotMatch(dock, /innerHTML = (?!paths)/, 'no user data as HTML');
});

// ---- SCREENSHOT-* (F20): the header Screenshot button attaches a picture to Ask; nothing is sent
// until the user presses Send.

test('SCREENSHOT-01: a snapshot captures only the shown meeting tab, returns the picture to the tab and sends nothing', async () => {
  const shot = { phash: hex(0), data: 'U0hPVA==', mediaType: 'image/jpeg' };
  // Works with screen reading off (it is the user's own click), and calls no server.
  const fetches = [];
  const s = screenEngine({ prefs: {}, frames: [shot], fetchImpl: async (...a) => { fetches.push(a); return json({}); } });
  let captured = 0;
  const r = await s.engine.snapshot(7, { onCaptured: () => { captured += 1; } });
  assert.deepEqual({ ...r }, { ok: true, data: 'U0hPVA==', mediaType: 'image/jpeg' });
  assert.equal(s.log.captures, 1);
  assert.equal(captured, 1, 'the tab is told as soon as the frame is taken (to show its panel again)');
  assert.equal(fetches.length, 0, 'nothing leaves the browser: Claude only gets it with a sent question');

  // Not the active tab, or a minimised window: no capture.
  const bg = screenEngine({ prefs: {}, tab: { id: 7, active: false, windowId: 1 } });
  assert.deepEqual({ ...(await bg.engine.snapshot(7)) }, { ok: false, error: 'hidden' });
  assert.equal(bg.log.captures, 0);
  const min = screenEngine({ prefs: {}, win: { state: 'minimized' } });
  assert.equal((await min.engine.snapshot(7)).error, 'hidden');
  // Chrome refuses: the tab is asked to click the toolbar icon, and the panel is shown again.
  const denied = screenEngine({ prefs: {}, captureFails: true });
  let back = 0;
  const d = await denied.engine.snapshot(7, { onCaptured: () => { back += 1; } });
  assert.equal(d.error, 'no_permission');
  assert.equal(back, 1);
});

test('SCREENSHOT-02: the header button replaced Open transcript (now in the More menu) and fills the Ask attachments only', () => {
  const dock = read('sync/assist-dock.js');
  const worker = read('sync/screen-worker.js');
  const css = read('ui/widget-theme.css');
  // Mounted into the bundle's placeholder; a real <button>, so a click never starts a drag.
  assert.match(dock, /const SHOT_SEL = '\[data-meetmemo-shot\]'/);
  assert.match(dock, /for \(const host of document\.querySelectorAll\(SHOT_SEL\)\) mountShot\(host\)/);
  assert.match(dock, /button\('mm-shot', /);
  assert.match(css, /\.mm-shot \{/);
  // The picture goes into the same pending list as attached and pasted pictures, with the same limit.
  const take = dock.slice(dock.indexOf('async function takeShot()'), dock.indexOf('function mountShot('));
  assert.match(take, /pending\.push\(\{ mediaType, data: reply\.data, url: URL\.createObjectURL/);
  assert.match(take, /pending\.length >= MAX_IMAGES/);
  // Never sent by itself: takeShot neither asks nor talks to the assist port.
  assert.doesNotMatch(take, /\bask\(|postMessage\(\{ type: 'ask'|MEETMEMO_ASSIST\.ask/);
  assert.match(take, /showAsk\(\)/, 'it opens the Claude tab with the Ask box focused');
  // The panel is hidden while the frame is taken and always shown again.
  assert.match(take, /const show = hidePanel\(\);/);
  assert.match(take, /finally \{\s*show\(\);/);
  // Worker: the 'shot' message on the existing screen port, no new port or permission.
  assert.match(worker, /if \(msg\?\.type === 'shot'\)/);
  assert.match(worker, /engine\.snapshot\(tabId, \{ onCaptured/);
  const manifest = JSON.parse(read('manifest.json'));
  assert.ok(!(manifest.permissions || []).includes('<all_urls>') && !(manifest.permissions || []).includes('desktopCapture'), 'no new capture permission');
});
