// DUAL-* (2026-12-10): the two AI workflows are configured separately and share one meeting
// context. Claude tab = Immediate AI (default Opus 5.5, medium), Cards = Background AI (default
// Haiku 5.5, high; cadence covered by CARDS-INTERVAL-01). Context documents can be for every
// meeting or for one meeting; the Claude tab counts the ones its meeting uses. Backend side:
// backend/test/context.test.js (CONTEXT-*) and CTX-04/05, CARDS-14.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read, runClassic } from './harness.mjs';

function assistEngine(local, fetchImpl) {
  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  return ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async (k) => (k in local ? { [k]: local[k] } : {}) },
    authority: { getUser: async () => ({ uid: 'A' }), getAuth: async () => ({ idToken: 'tok', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }), drain: async () => {} },
    baseUrl: 'http://api.test',
    segmentDocId: async (id) => `s_${id}`,
    fetchImpl,
  });
}
const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('DUAL-01: the Claude tab sends Opus 5.5 at medium effort by default; the Cards choice never leaks into it', async () => {
  const bodies = [];
  const e = assistEngine({ meetmemo_prefs: { cardsModel: 'claude-haiku-5-5', cardsEffort: 'high' } }, async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return json({ action: 'answer', text: 'Sure.' });
  });
  await e.run({ action: 'answer', meeting: { sessionId: 'tab-1' }, lines: [] });
  assert.equal(bodies[0].model, 'claude-opus-5-5');
  assert.equal(bodies[0].effort, 'medium');
  const picked = assistEngine({ meetmemo_prefs: { aiModel: 'claude-sonnet-5-5', aiEffort: 'low', cardsModel: 'claude-opus-5-5' } }, async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return json({ action: 'answer', text: 'Sure.' });
  });
  await picked.run({ action: 'next', meeting: { sessionId: 'tab-1' }, lines: [] });
  assert.equal(bodies[1].model, 'claude-sonnet-5-5');
  assert.equal(bodies[1].effort, 'low');
});

test('DUAL-02: Settings has an independent model and effort for the Claude tab and for Cards, with the right defaults', () => {
  const html = read('settings.html');
  for (const id of ['ai-model', 'ai-effort', 'cards-model', 'cards-effort']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /id="cards-model"[\s\S]*claude-haiku-5-5[\s\S]*claude-sonnet-5-5[\s\S]*claude-opus-5-5/);
  const js = read('settings.js');
  assert.match(js, /\$\('ai-model'\)\.value = [^;]*'claude-opus-5-5'/);
  assert.match(js, /\$\('ai-effort'\)\.value = [^;]*'medium'/);
  assert.match(js, /\$\('cards-model'\)\.value = [^;]*'claude-haiku-5-5'/);
  assert.match(js, /\$\('cards-effort'\)\.value = [^;]*'high'/);
  assert.match(js, /setPrefs\(\{ cardsModel:/);
  assert.match(js, /setPrefs\(\{ cardsEffort:/);
  const dock = read('sync/assist-dock.js');
  assert.match(dock, /const DEFAULT_MODEL = 'claude-opus-5-5';/, 'the in-tab picker shows the same default');
  assert.match(dock, /const DEFAULT_EFFORT = 'medium';/);
  assert.match(read('sync/cards-worker.js'), /prefs\.cardsModel/);
  assert.doesNotMatch(read('sync/cards-worker.js'), /prefs\.aiModel/, 'Cards never read the Claude tab choice');
});

test('DUAL-03: the Claude tab counts the documents its meeting uses and can open them for this meeting', async () => {
  const items = [
    { id: 'a', active: true },
    { id: 'b', active: true, meetingId: 'm1' },
    { id: 'c', active: true, meetingId: 'other' },
    { id: 'd', active: false },
    { id: 'e', active: true, status: 'processing' },
  ];
  const e = assistEngine({ 'meetmemo_map:A:tab-1': { meetingId: 'm1', scheme: 2 } }, async (url) => (url.endsWith('/v1/context-docs') ? json({ items }) : json({ instructions: null })));
  const r = await e.docs({ meeting: { sessionId: 'tab-1' } });
  assert.equal(r.meetingId, 'm1');
  assert.equal(r.active, 2, 'every-meeting + this meeting; not another meeting, not off, not still processing');
  assert.equal(r.total, 4);
  const noMeeting = await e.docs({});
  assert.equal(noMeeting.meetingId, null);
  assert.equal(noMeeting.active, 1);

  const links = read('extension-auth/links.js');
  assert.match(links, /function openPage\(name, \{ meetingId \} = \{\}\)/);
  const worker = read('sync/worker.js');
  assert.match(worker, /\?meeting=\$\{encodeURIComponent\(msg\.meetingId\)\}#context-docs/);
  assert.match(worker, /\/\^\[A-Za-z0-9_-\]\{1,64\}\$\/\.test\(msg\.meetingId\)/, 'only a plain id goes into the URL');
  assert.match(read('sync/assist-dock.js'), /openPage\('history', \{ meetingId: docs\?\.meetingId \}\)/);
  const history = read('history.js');
  assert.match(history, /forMeeting \? \{ meetingId: scopeMeeting \} : \{\}/, 'uploads can be kept to the meeting');
  assert.match(history, /saved\.duplicate/, 'a re-upload is reported, not added twice');
  assert.match(read('history.html'), /accept="[^"]*\.pdf[^"]*\.docx[^"]*\.md[^"]*image\/\*/);
});
