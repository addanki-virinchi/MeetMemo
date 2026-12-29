// Image input, screen intelligence and caching (2026-12-11): the /ai/screen route, screen context
// in the Cards / Claude-tab / Ask requests, pictures in Ask, and the cache counters.
// No credentials or network: in-memory Firestore and a scripted Anthropic client.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createFakeFirestore, FieldPath, FieldValue } from './fakeFirestore.js';
import { createAiRouter, MEETING_ASK_NOTE } from '../src/routes/aiRouter.js';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { createContextDocsRouter } from '../src/routes/contextDocsRouter.js';
import { errorHandler, notFound } from '../src/middleware/error.js';
import { screenBlock, screensMark, meetingDocs, SCREEN_CURRENT_MS } from '../src/ai/context.js';
import { hamming, sameScreen, observationOf, SIMILAR_BITS, buildScreenRequest } from '../src/ai/screen.js';
import { buildPassRequest, buildOpenRequest, transcriptBlock } from '../src/ai/cards.js';
import { buildAssistRequest, buildDocsBlock } from '../src/ai/assist.js';
import { cacheStats, resetCacheStats } from '../src/ai/cacheStats.js';

// ---- scripted provider ----
const parses = [];
const streams = [];
let screenOut;
const anthropic = {
  messages: {
    async parse(params) {
      parses.push(params);
      const out = typeof screenOut === 'function' ? screenOut(params) : screenOut;
      return { stop_reason: 'end_turn', parsed_output: out, usage: { input_tokens: 1500, output_tokens: 200 } };
    },
    stream(params) {
      streams.push(params);
      return {
        abort() {},
        async *[Symbol.asyncIterator]() { yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The chart shows 12% growth [[cite:1]].' } }; },
        async finalMessage() { return { stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10 } }; },
      };
    },
  },
};

let server; let base; let db;
let clock = Date.UTC(2026, 11, 11, 15, 0);
before(async () => {
  db = createFakeFirestore();
  const app = express();
  app.use('/v1/meetings/:id/ai', express.json({ limit: '24mb' }));
  app.use(express.json({ limit: '15mb' }));
  app.use((req, res, next) => { req.user = { uid: req.get('x-test-uid'), name: null }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({ db, FieldValue, FieldPath, anthropic, model: 'claude-haiku-5-5', questionsPerWindow: 1000, cardsPerWindow: 1000, now: () => clock }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath }));
  app.use('/v1/context-docs', createContextDocsRouter({ db, FieldValue, anthropic, model: 'claude-haiku-5-5', uploadsPerWindow: 1000 }));
  app.use(notFound);
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { parses.length = 0; streams.length = 0; screenOut = null; });

async function call(uid, method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'x-test-uid': uid, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') && text ? JSON.parse(text) : text };
}
async function meeting(uid, lines = []) {
  const r = await call(uid, 'POST', '/v1/meetings', { title: 'Pricing review', platform: 'googlemeet', segmentIdScheme: 2 });
  const id = r.body.id;
  if (lines.length) {
    await call(uid, 'POST', `/v1/meetings/${id}/segments`, {
      segments: lines.map((text, i) => ({ messageId: `m2_${i}`, speaker: i % 2 ? 'Sam' : 'Dana', text, ts: clock - (lines.length - i) * 5000 })),
    });
  }
  return id;
}

const img = (seed) => Buffer.from(`frame-${seed}-`.repeat(40)).toString('base64');
const hash = (bits) => { // 64 hex chars with the first `bits` bits set
  const b = '1'.repeat(bits).padEnd(256, '0');
  return b.match(/.{4}/g).map((n) => parseInt(n, 2).toString(16)).join('');
};
const slide = (title, facts = ['Q3 revenue 1.2M'], numbers = [{ label: 'Q3 revenue', value: '1.2M' }]) => ({
  shared_content: true, kind: 'slides', title, summary: `Slide: ${title}`, facts, numbers, text: `${title} ${facts.join(' ')}`,
});

test('SCREEN-01: changed frames are read once; repeats, near-repeats, quick frames and video tiles cost nothing', async () => {
  const id = await meeting('S1');
  const post = (seed, phash, extra = {}) => call('S1', 'POST', `/v1/meetings/${id}/ai/screen`, { image: img(seed), mediaType: 'image/jpeg', phash, ...extra });

  screenOut = slide('Pricing tiers', ['Starter 49 per month', 'Pro 199 per month'], [{ label: 'Pro', value: '199/mo' }]);
  let r = await post('a', hash(0));
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'added');
  assert.equal(r.body.observation.title, 'Pricing tiers');
  assert.equal(parses.length, 1);
  // The image goes to the vision model as an image block, at low effort, thinking off.
  const req = parses[0];
  assert.equal(req.model, 'claude-haiku-5-5');
  assert.equal(req.messages[0].content[0].type, 'image');
  assert.equal(req.output_config.effort, 'low');

  // The same bytes again: cached. A picture that hardly changed: similar. Neither calls Claude.
  r = await post('a', hash(0));
  assert.equal(r.body.status, 'cached');
  r = await post('b', hash(SIMILAR_BITS - 2));
  assert.equal(r.body.status, 'similar');
  // A real change, but sooner than the minimum gap: throttled (the extension sends a newer frame).
  r = await post('c', hash(120));
  assert.equal(r.body.status, 'throttled');
  assert.equal(parses.length, 1);

  // Later: the same slide with more detail is merged into one observation.
  clock += 10_000;
  screenOut = slide('Pricing tiers', ['Starter 49 per month', 'Pro 199 per month', 'Enterprise custom'], [{ label: 'Pro', value: '199/mo' }]);
  r = await post('d', hash(120));
  assert.equal(r.body.status, 'merged');
  assert.equal(r.body.observation.seen, 2);
  assert.equal(r.body.observation.facts.length, 3);

  // A different slide: a new observation.
  clock += 10_000;
  screenOut = slide('Implementation timeline', ['Kickoff in January', 'Go-live in March'], []);
  r = await post('e', hash(200));
  assert.equal(r.body.status, 'added');

  // Nothing shared (video tiles only): nothing stored.
  clock += 10_000;
  screenOut = { shared_content: false, kind: 'other', title: '', summary: '', facts: [], numbers: [], text: '' };
  r = await post('f', hash(30));
  assert.equal(r.body.status, 'none');

  const g = await call('S1', 'GET', `/v1/meetings/${id}/ai/screen`);
  assert.equal(g.status, 200);
  assert.deepEqual(g.body.observations.map((o) => o.title), ['Pricing tiers', 'Implementation timeline']);
  assert.ok(g.body.observations.every((o) => !('sha' in o) && !('image' in o)), 'no image or hash is returned');
  assert.equal(g.body.stats.added, 2);
  assert.equal(g.body.stats.cached, 1);
  assert.equal(g.body.stats.similar, 1);
  assert.equal(g.body.stats.throttled, 1);
  assert.equal(g.body.stats.merged, 1);
  assert.equal(g.body.stats.none, 1);
  // The image itself is never stored.
  const stored = JSON.stringify(db.dump ? db.dump() : (await db.collection('meetings').doc(id).collection('aiScreens').get()).docs.map((d) => d.data()));
  assert.ok(!stored.includes(img('a')));
});

test('SCREEN-02: screens are private to their meeting owner, deleted on request and with the meeting', async () => {
  const id = await meeting('S2');
  screenOut = slide('Roadmap');
  assert.equal((await call('S2', 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('r'), mediaType: 'image/png' })).body.status, 'added');
  // Another account: 404 for every route, and no model call.
  const n = parses.length;
  assert.equal((await call('X', 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('x'), mediaType: 'image/png' })).status, 404);
  assert.equal((await call('X', 'GET', `/v1/meetings/${id}/ai/screen`)).status, 404);
  assert.equal((await call('X', 'DELETE', `/v1/meetings/${id}/ai/screen`)).status, 404);
  assert.equal(parses.length, n);
  // Bad input is refused before anything is read.
  assert.equal((await call('S2', 'POST', `/v1/meetings/${id}/ai/screen`, { image: 'not base64!!', mediaType: 'image/png' })).status, 400);
  assert.equal((await call('S2', 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('y'), mediaType: 'image/bmp' })).status, 400);

  assert.equal((await call('S2', 'DELETE', `/v1/meetings/${id}/ai/screen`)).status, 204);
  assert.deepEqual((await call('S2', 'GET', `/v1/meetings/${id}/ai/screen`)).body.observations, []);
  clock += 10_000;
  assert.equal((await call('S2', 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('z'), mediaType: 'image/png' })).body.status, 'added');
  assert.equal((await call('S2', 'DELETE', `/v1/meetings/${id}`)).status, 204);
  assert.equal((await db.collection('meetings').doc(id).collection('aiScreens').get()).size, 0);
});

test('SCREEN-03: the screen block marks the current screen, keeps the newest few, and the helpers compare readings', () => {
  const t = Date.UTC(2026, 11, 11, 15, 0);
  const list = [
    { id: 'a', kind: 'slides', title: 'Old agenda', summary: 'Agenda', facts: ['Intro'], numbers: [], firstSeenAt: t - 600_000, lastSeenAt: t - 500_000 },
    { id: 'b', kind: 'spreadsheet', title: 'Budget "2027"', summary: 'Budget sheet', facts: ['Ads 40k'], numbers: [{ label: 'Ads', value: '40k' }], text: 'Ads 40k', firstSeenAt: t - 60_000, lastSeenAt: t - 10_000 },
  ];
  const now = screenBlock(list, { timeZone: 'UTC', latestTs: t });
  assert.match(now, /<screen_observations>/);
  assert.match(now, /<screen seen="14:50:00–14:51:40" kind="slides" title="Old agenda">/);
  assert.match(now, /kind="spreadsheet" title="Budget '2027'" current="true"/);
  assert.match(now, /Numbers: Ads: 40k/);
  // Seen long before the newest line: no longer marked current.
  assert.doesNotMatch(screenBlock(list, { latestTs: t + SCREEN_CURRENT_MS + 20_000 }), /current="true"/);
  assert.equal(screenBlock([], {}), null);
  assert.equal(screenBlock(list, { max: 1 }).match(/<screen /g).length, 1);
  assert.equal(screensMark(list), `b:${t - 10_000}`);
  assert.equal(screensMark([]), null);

  assert.equal(hamming('0'.repeat(64), 'f'.repeat(64)), 256);
  assert.equal(hamming('0'.repeat(64), `1${'0'.repeat(63)}`), 1);
  assert.ok(sameScreen({ kind: 'slides', title: 'Pricing', facts: ['a b c', 'd e f'] }, { kind: 'slides', title: 'pricing ', facts: ['a b c', 'd e f'] }));
  assert.ok(!sameScreen({ kind: 'slides', title: 'Pricing', facts: ['a'] }, { kind: 'slides', title: 'Timeline', facts: ['a'] }));
  const obs = observationOf({ shared_content: true, kind: 'chart', title: 'x'.repeat(500), summary: 's', facts: Array(50).fill('f'), numbers: [], text: '' });
  assert.ok(obs.title.length <= 200 && obs.facts.length <= 30);
  const sr = buildScreenRequest({ model: 'm', mediaType: 'image/jpeg', data: 'abcd' });
  assert.equal(sr.messages[0].content[0].source.media_type, 'image/jpeg');
});

test('SCREEN-04: Cards passes, tapped cards and the Claude tab read the screen block after their cached blocks', () => {
  const lines = [{ id: 'm2_1', speaker: 'Dana', ts: 1, text: 'Here is our budget sheet' }];
  const transcript = transcriptBlock(lines, { names: ['Sam'] });
  const screens = '<screen_observations>\nBudget\n</screen_observations>';
  const docsBlock = buildDocsBlock([]);
  const pass = buildPassRequest({ pass: 'answer', model: 'm', docsBlock, transcript, screens, cardsBlock: { text: '' }, asked: '' });
  const pc = pass.messages[0].content;
  const at = pc.findIndex((c) => c.text === screens);
  assert.ok(at > 0, 'pass includes the screen block');
  assert.ok(pc.slice(at).every((c) => !c.cache_control), 'changing screens never break the cached prefix');
  assert.equal(pc.filter((c) => c.cache_control).length <= 2, true);
  const open = buildOpenRequest({ model: 'm', docsBlock, transcript, screens, card: { kind: 'answer', type: 'number', text: 'Budget', sources: ['m2_1'] }, segmentToLabel: transcript.segmentToLabel, latest: lines[0] });
  assert.ok(open.messages[0].content.some((c) => c.text === screens));
  const none = buildPassRequest({ pass: 'answer', model: 'm', docsBlock, transcript, cardsBlock: { text: '' }, asked: '' });
  assert.ok(!none.messages[0].content.some((c) => /screen_observations/.test(c.text)), 'no block when nothing was read');
  const assist = buildAssistRequest({ action: 'answer', model: 'm', docsBlock, lines, meeting: { title: 'x' }, screens });
  assert.ok(assist.messages[0].content.some((c) => c.text === screens));
  assert.match(assist.system.map((s) => s.text).join('\n'), /<screen_observations>/);
});

test('SCREEN-05: the Cards pass sees the screen, and a new screen reading counts as news for the unchanged check', async () => {
  const uid = 'S5';
  const id = await meeting(uid);
  const client = (i, text) => ({ id: `m2_c${i}`, speaker: 'Dana', text, ts: clock - 10_000 + i });
  const lines = [
    client(1, 'We spend about forty thousand a month on ads right now'),
    client(2, 'Our biggest worry is the cost per acquisition going up again'),
    client(3, 'The board wants a plan before the end of the quarter please'),
  ];
  screenOut = (params) => {
    const last = params.messages[0].content.at(-1).text || '';
    if (/Answer pass/.test(last)) return { substantive_client_lines: 3, price_question: false, cards: [] };
    if (/Ask pass/.test(last)) return { questions: [] };
    return slide('Ad spend by month', ['March 40k'], [{ label: 'March', value: '40k' }]);
  };
  const pass = () => call(uid, 'POST', `/v1/meetings/${id}/ai/cards/pass`, { lines, userName: 'Sam' });
  let r = await pass();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await pass();
  assert.equal(r.body.ran.unchanged, true, 'nothing new: no model call');
  const before = parses.length;
  // The shared screen changes: the next pass runs and reads it.
  clock += 10_000;
  assert.equal((await call(uid, 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('ads'), mediaType: 'image/jpeg' })).body.status, 'added');
  const afterScreen = parses.length;
  r = await pass();
  assert.ok(!r.body.ran.unchanged);
  const passReqs = parses.slice(afterScreen);
  assert.ok(passReqs.length >= 1);
  assert.ok(passReqs.every((p) => p.messages[0].content.some((c) => /Ad spend by month/.test(c.text || ''))));
  assert.ok(afterScreen > before);
  r = await pass();
  assert.equal(r.body.ran.unchanged, true, 'the same screen again: skipped');
});

test('ASK-IMG-01: Ask me anything takes pictures with the question and reads documents and the screen in meeting context', async () => {
  const uid = 'S6';
  const id = await meeting(uid, ['Can you look at our funnel chart?', 'Sure, share it.']);
  await call(uid, 'POST', '/v1/context-docs', { name: 'Prep.md', mimeType: 'text/markdown', text: 'Client: Acme. Target CPA 25 dollars.', meetingId: id });
  clock += 10_000;
  screenOut = slide('Funnel', ['Visits 10k', 'Signups 1.2k']);
  await call(uid, 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('funnel'), mediaType: 'image/jpeg' });

  const pics = [{ mediaType: 'image/png', data: img('p1') }, { mediaType: 'image/jpeg', data: img('p2') }];
  const r = await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'What does this chart say about conversion?', images: pics, context: 'meeting' });
  assert.equal(r.status, 200);
  assert.match(r.body, /event: done/);
  const req = streams.at(-1);
  const content = req.messages.at(-1).content;
  assert.deepEqual(content.filter((c) => c.type === 'image').map((c) => c.source.media_type), ['image/png', 'image/jpeg']);
  assert.equal(content.at(-1).text, 'What does this chart say about conversion?');
  assert.ok(content.some((c) => /<screen_observations>[\s\S]*Funnel/.test(c.text || '')), 'screen observations');
  assert.match(content[0].text, /<transcript>/, 'the transcript comes first');
  assert.equal(content[0].cache_control, undefined, 'a short call has no finished block to save yet (CACHE-03)');
  const system = req.system.map((s) => s.text).join('\n');
  assert.ok(system.includes(MEETING_ASK_NOTE.slice(0, 60)));
  assert.match(system, /Target CPA 25 dollars/, 'meeting documents');

  // Saved: the question with a count of pictures, never the pictures.
  const threads = await call(uid, 'GET', `/v1/meetings/${id}/ai/threads`);
  const thread = await call(uid, 'GET', `/v1/meetings/${id}/ai/threads/${threads.body.items[0].id}`);
  assert.equal(thread.body.messages[0].images, 2);
  assert.ok(!JSON.stringify(thread.body).includes(img('p1')));

  // Text only, without meeting context: exactly as before (no documents, no screen, no images).
  await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'Who asked about the chart?' });
  const plain = streams.at(-1);
  assert.equal(plain.system.length, 1);
  assert.ok(!plain.messages.at(-1).content.some((c) => c.type === 'image' || /screen_observations/.test(c.text || '')));
});

test('CHAT-01: a follow-up gets the chat\'s earlier pictures with the question they came with; they are counted, limited and never stored', async () => {
  const uid = 'S6B';
  const id = await meeting(uid, ['Sales are flat.']);
  const ask = (body) => { clock += 5000; return call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { context: 'meeting', ...body }); };
  const pic = (n) => ({ mediaType: 'image/png', data: img(n) });
  const meta = (r) => JSON.parse(r.body.match(/event: meta\ndata: (.*)/)[1]);
  const one = meta(await ask({ question: 'What stands out?', images: [pic('one')] }));
  const two = meta(await ask({ question: 'And here?', threadId: one.threadId, images: [pic('two')], earlier: [{ questionId: one.questionId, images: [pic('one')] }] }));
  let msgs = streams.at(-1).messages;
  const pics = (m) => (Array.isArray(m.content) ? m.content : []).filter((c) => c.type === 'image').map((c) => c.source.data);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(pics(msgs[0]), [img('one')], 'with its own question');
  assert.equal(msgs[0].content.at(-1).text, 'What stands out?');
  assert.deepEqual(pics(msgs[2]), [img('two')]);
  // Regenerate: the same question again, its old answer gone, the picture before it still there.
  await ask({ threadId: one.threadId, regenerate: true, images: [pic('two')], earlier: [{ questionId: one.questionId, images: [pic('one')] }, { questionId: 'unknown', images: [pic('x')] }] });
  msgs = streams.at(-1).messages;
  assert.equal(msgs.length, 3);
  assert.equal(msgs[2].content.at(-1).text, 'And here?');
  assert.ok(!JSON.stringify(msgs).includes(img('x')), 'a picture of an unknown question is left out');
  const thread = await call(uid, 'GET', `/v1/meetings/${id}/ai/threads/${one.threadId}`);
  assert.equal(thread.body.messages.length, 4, 'two questions, two answers');
  assert.equal(thread.body.messages[2].id, two.questionId);
  assert.ok(!JSON.stringify(thread.body).includes(img('one')) && !JSON.stringify(thread.body).includes(img('two')));
  const nine = [1, 2, 3].map((n) => ({ questionId: `q${n}`, images: [pic('a'), pic('b'), pic('c')] }));
  assert.equal((await ask({ question: 'x', threadId: one.threadId, earlier: nine })).status, 400);
});

test('ASK-IMG-02: a picture alone can be asked about, even before anyone spoke; limits are enforced', async () => {
  const uid = 'S7';
  const id = await meeting(uid);
  const r = await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { images: [{ mediaType: 'image/png', data: img('only') }], context: 'meeting' });
  assert.equal(r.status, 200);
  assert.match(streams.at(-1).messages.at(-1).content.at(-1).text, /attached picture/);
  // Still no question and no picture: refused. Five pictures: refused. A bad type: refused.
  assert.equal((await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { context: 'meeting' })).status, 400);
  const five = Array.from({ length: 5 }, (_, i) => ({ mediaType: 'image/png', data: img(`f${i}`) }));
  assert.equal((await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'x', images: five })).status, 400);
  assert.equal((await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'x', images: [{ mediaType: 'application/pdf', data: img('d') }] })).status, 400);
  // Text without a transcript is still refused as before.
  assert.equal((await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'x' })).status, 409);
  // Another account's meeting: 404, and nothing is sent to Claude.
  const n = streams.length;
  assert.equal((await call('X', 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'x', images: [{ mediaType: 'image/png', data: img('o') }] })).status, 404);
  assert.equal(streams.length, n);
});

test('CACHE-01: document lists are cached per user and dropped on every change; counters record hits and savings', async () => {
  resetCacheStats();
  const uid = 'S8';
  const id = await meeting(uid);
  const up = await call(uid, 'POST', '/v1/context-docs', { name: 'Notes.txt', mimeType: 'text/plain', text: 'Renewal date is June 1.' });
  assert.equal(up.status, 201);
  assert.equal((await meetingDocs(db, uid, id)).length, 1);
  await meetingDocs(db, uid, id);
  // Same content again: no second extraction, counted as a hit.
  const dup = await call(uid, 'POST', '/v1/context-docs', { name: 'Notes copy.txt', mimeType: 'text/plain', text: 'Renewal date is June 1.' });
  assert.equal(dup.body.duplicate, true);
  // Switched off: gone from the very next read (the cached list was dropped).
  await call(uid, 'PATCH', `/v1/context-docs/${up.body.id}`, { active: false });
  assert.equal((await meetingDocs(db, uid, id)).length, 0);
  await call(uid, 'PATCH', `/v1/context-docs/${up.body.id}`, { active: true });
  assert.equal((await meetingDocs(db, uid, id)).length, 1);
  await call(uid, 'DELETE', `/v1/context-docs/${up.body.id}`);
  assert.equal((await meetingDocs(db, uid, id)).length, 0);
  // Another user never sees this user's documents.
  assert.equal((await meetingDocs(db, 'other', id)).length, 0);

  // A repeated screenshot is a hit that saved one model call.
  clock += 10_000;
  screenOut = slide('Stats');
  await call(uid, 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('st'), mediaType: 'image/png' });
  await call(uid, 'POST', `/v1/meetings/${id}/ai/screen`, { image: img('st'), mediaType: 'image/png' });
  const s = cacheStats();
  assert.ok(s.kinds.docsList.hits >= 1);
  assert.ok(s.kinds.documents.hits >= 1);
  assert.equal(s.kinds.screen.hits, 1);
  assert.equal(s.kinds.screen.misses, 1);
  assert.equal(s.kinds.screen.savedCalls, 1);
  assert.equal(s.kinds.screen.hitRate, 0.5);
  assert.ok(Number.isFinite(s.since));
});

test('SCREEN-06: charts, screen state and presenter focus are read, stored, merged and given to Claude', async () => {
  // The prompt asks for them, and the structured output requires them.
  const sr = buildScreenRequest({ model: 'm', mediaType: 'image/png', data: 'abcd' });
  assert.match(sr.system[0].text, /Read charts as charts/);
  assert.match(sr.messages[0].content[1].text, /- charts: /);
  assert.match(sr.messages[0].content[1].text, /- ui: /);
  assert.match(sr.messages[0].content[1].text, /- focus: /);

  const id = await meeting('S6');
  const post = (seed, phash) => call('S6', 'POST', `/v1/meetings/${id}/ai/screen`, { image: img(seed), mediaType: 'image/jpeg', phash });
  const chart = { type: 'line', title: 'Weekly signups', measures: 'Signups per week, Jan to Jun 2026', trend: 'Rising from 120 to 410, dip in April' };
  screenOut = {
    ...slide('Growth dashboard', ['Signups up 3x since January'], [{ label: 'Signups (Jun)', value: '410' }]),
    kind: 'dashboard',
    charts: [chart, { type: 'pie', title: '', measures: '', trend: '' }],
    ui: 'Looker dashboard, Overview tab, date range Jan to Jun 2026, segment: EU',
    focus: 'The cursor is on the April dip',
  };
  let r = await post('g1', hash(0));
  assert.equal(r.body.status, 'added');
  assert.deepEqual(r.body.observation.charts, [chart], 'an empty chart entry is dropped');
  assert.match(r.body.observation.ui, /Overview tab/);
  assert.match(r.body.observation.focus, /April dip/);

  // The same dashboard a bit later: merged; the newest screen state and focus win.
  clock += 10_000;
  screenOut = { ...screenOut, charts: [chart], ui: 'Looker dashboard, Overview tab, segment: US', focus: '' };
  r = await post('g2', hash(120));
  assert.equal(r.body.status, 'merged');
  assert.match(r.body.observation.ui, /segment: US/);
  assert.match(r.body.observation.focus, /April dip/, 'an empty focus keeps the previous one');
  assert.equal(r.body.observation.charts.length, 1);

  const block = screenBlock((await call('S6', 'GET', `/v1/meetings/${id}/ai/screen`)).body.observations, { timeZone: 'UTC', latestTs: clock });
  assert.match(block, /Charts:\n- line "Weekly signups" Signups per week, Jan to Jun 2026\. Trend: Rising from 120 to 410, dip in April/);
  assert.match(block, /Screen state: Looker dashboard, Overview tab, segment: US/);
  assert.match(block, /Presenter focus: The cursor is on the April dip/);

  // Older observations (and older model output) without the new fields still work.
  const old = observationOf({ shared_content: true, kind: 'slides', title: 't', summary: 's', facts: [], numbers: [], text: '' });
  assert.deepEqual([old.charts, old.ui, old.focus], [[], '', '']);
  assert.doesNotMatch(screenBlock([{ id: 'x', kind: 'slides', title: 't', summary: 's', firstSeenAt: clock, lastSeenAt: clock }], { latestTs: clock }), /Charts:|Screen state:|Presenter focus:/);
});
