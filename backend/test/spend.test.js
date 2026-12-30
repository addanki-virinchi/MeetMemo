// Cost and cut-off protection (F34): prices, the cost counter, the low-credit guard, documents that
// stay cached, and replies that hit their length limit. In-memory Firestore, scripted Claude; the
// CUT-01 test uses the real SDK against a local server. No credentials or network. Run: npm test.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod/v4';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { createAiRouter } from '../src/routes/aiRouter.js';
import { createContextDocsRouter } from '../src/routes/contextDocsRouter.js';
import { createSpendRouter } from '../src/routes/aiSpendRouter.js';
import { createCardsUseRouter } from '../src/routes/aiCardsUseRouter.js';
import { errorHandler } from '../src/middleware/error.js';
import { createSpend, entriesOf, defaultWarnAt, nextMonth } from '../src/ai/spend.js';
import { imageSize, imageTokens, FALLBACK, MAX_TOKENS } from '../src/ai/imageTokens.js';
import { outputFormat, isCutOff } from '../src/ai/outputFormat.js';
import { MODELS, PRICES, costOf } from '../src/ai/models.js';
import { createFakeFirestore, FieldValue, FieldPath } from './fakeFirestore.js';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-6';
const OPUS = 'claude-opus-5-6';
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg || ''} ${a} is not ${b}`);

const calls = [];
let script; let usage; let streamUsage;
const kindOf = (p) => {
  const last = p.messages[0].content.at(-1).text || '';
  if (/Answer pass/.test(last)) return 'answer';
  if (/Ask pass/.test(last)) return 'ask';
  if (/tapped a card/.test(last)) return 'open';
  if (/Score every card/.test(last)) return 'sort';
  return 'button';
};
const CUT = Symbol('cut off');
const anthropic = {
  messages: {
    async parse(params) {
      const kind = kindOf(params);
      calls.push({ kind, params });
      const out = await script[kind](params);
      return out === CUT
        ? { stop_reason: 'max_tokens', parsed_output: null, usage }
        : { stop_reason: 'end_turn', parsed_output: out, usage };
    },
    stream(params) {
      calls.push({ kind: 'question', params: structuredClone(params) });
      return {
        abort() {},
        async *[Symbol.asyncIterator]() { yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }; },
        async finalMessage() { return { stop_reason: 'end_turn', content: [], usage: streamUsage }; },
      };
    },
  },
};

let server; let base; let db; let spend;
let clock = Date.UTC(2026, 11, 28, 15, 0);
before(async () => {
  db = createFakeFirestore();
  spend = createSpend({ db, now: () => clock });
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use((req, res, next) => { req.user = { uid: req.get('x-test-uid'), name: null }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({ db, FieldValue, FieldPath, anthropic, model: HAIKU, questionsPerWindow: 1000, assistPerWindow: 1000, cardsPerWindow: 1000, now: () => clock, spend }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath }));
  app.use('/v1/context-docs', createContextDocsRouter({ db, FieldValue, anthropic, model: HAIKU, uploadsPerWindow: 1000, spend }));
  app.use('/v1/ai-spend', createSpendRouter({ spend }));
  app.use('/v1/ai-cards-use', createCardsUseRouter({ db }));
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  calls.length = 0; script = {}; clock += 3_600_000;
  usage = { input_tokens: 1000, output_tokens: 100 };
  streamUsage = { input_tokens: 1000, output_tokens: 100 };
});
async function call(uid, method, path, body) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'x-test-uid': uid, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: /json/.test(res.headers.get('content-type') || '') ? JSON.parse(text) : text };
}
const meeting = async (uid) => (await call(uid, 'POST', '/v1/meetings', { title: 'Call', platform: 'googlemeet', segmentIdScheme: 2 })).body.id;
const line = (id, speaker, text) => ({ id, speaker, text, ts: clock });
const CLIENT = () => [
  line('s1', 'Dana', 'We are getting worried about the new listing because nothing is working'),
  line('s2', 'Dana', 'How much would the audit cost us and how long does it take?'),
];
const NO_CARDS = { business_intent: true, substantive_client_lines: 2, price_question: false, cards: [] };
const passOf = (uid, id, lines, extra = {}) => call(uid, 'POST', `/v1/meetings/${id}/ai/cards/pass`, { lines, accountName: 'Radu Pop', ...extra });

test('SPEND-01: every offered model has a price; Haiku costs five times as much over 100K tokens; cache writes and reads are priced', () => {
  for (const m of MODELS) assert.ok(PRICES[m], `${m} has a price`);
  near(costOf(OPUS, { input: 1e6 }), 4);
  near(costOf(OPUS, { cacheWrite: 1e6 }), 5, 'kept 5 minutes');
  near(costOf(OPUS, { cacheWrite: 1e6, cacheWrite1h: 1e6 }), 8, 'kept an hour');
  near(costOf(OPUS, { cacheRead: 1e6 }), 0.2);
  near(costOf(HAIKU, { input: 1000, cacheRead: 99_000 }), 0.00109, 'exactly 100K: the normal price');
  near(costOf(HAIKU, { input: 1001, cacheRead: 99_000 }), 0.0054505, 'cached tokens count towards the 100K');
});

test('SPEND-02: a question\'s pictures are split out by their size; nothing is lost or counted twice', () => {
  const png = Buffer.alloc(40); png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(1568, 16); png.writeUInt32BE(882, 20);
  assert.deepEqual(imageSize(png.toString('base64')), { w: 1568, h: 882 });
  assert.equal(imageTokens(png.toString('base64')), 56 * 32);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x02, 0x58, 0x03, 0x20, 3, 0, 0, 0]);
  assert.deepEqual(imageSize(jpg.toString('base64')), { w: 800, h: 600 });
  assert.equal(imageTokens('bm90IGEgcGljdHVyZQ=='), FALLBACK, 'unreadable: an average');
  png.writeUInt32BE(9000, 16); png.writeUInt32BE(9000, 20);
  assert.equal(imageTokens(png.toString('base64')), MAX_TOKENS);

  const u = { input_tokens: 5000, output_tokens: 500, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_1h_input_tokens: 4000 } };
  const e = entriesOf({ feature: 'questions', model: OPUS, usage: u, pictureTokens: 2000 });
  near(e.find((x) => x.feature === 'pictures').usd, 0.008);
  near(e.reduce((n, x) => n + x.usd, 0), (5000 * 4 + 500 * 20 + 60_000 * 0.2 + 6000 * 5 + 4000 * 8) / 1e6);
  assert.deepEqual(entriesOf({ feature: 'cards', model: 'unknown', usage: u }), []);
});

test('SPEND-03: replies arriving together are all counted, a failed save is kept for the next one, and users are separate', async () => {
  const own = createFakeFirestore();
  let fail = false;
  const s = createSpend({ db: { collection: own.collection, runTransaction: (fn) => (fail ? Promise.reject(new Error('down')) : own.runTransaction(fn)) }, now: () => clock });
  const one = { feature: 'cards', model: SONNET, usage: { input_tokens: 100_000 } }; // $0.20
  for (let i = 0; i < 25; i += 1) s.record('A', 'm1', one);
  await s.settled('A');
  let r = await s.read('A', 'm1');
  near(r.total.usd, 5); assert.equal(r.total.by.cards.calls, 25); near(r.meeting.usd, 5); near(r.today.usd, 5);
  fail = true; s.record('A', 'm2', one); await s.settled('A');
  fail = false; s.record('A', 'm2', one); await s.settled('A');
  r = await s.read('A', 'm2');
  near(r.total.usd, 5.4); near(r.meeting.usd, 0.4);
  near((await s.read('B', null)).total.usd, 0);
  assert.equal(await createSpend({ db: { collection() { throw new Error('down'); } } }).low('A'), false, 'a counter that cannot be read holds nothing back');
});

test('SPEND-04: the credit: $25 left warns, a $20 credit warns at $5, a new amount starts counting again, wrong amounts are refused', async () => {
  assert.equal(defaultWarnAt(100), 25); assert.equal(defaultWarnAt(500), 25); assert.equal(defaultWarnAt(20), 5);
  let r = await call('C1', 'PUT', '/v1/ai-spend/credit', { amount: 100 });
  assert.equal(r.body.credit.warnAt, 25); assert.equal(r.body.low, false);
  spend.record('C1', null, { feature: 'questions', model: OPUS, usage: { input_tokens: 18_749_000 } }); // $74.996
  r = await call('C1', 'GET', '/v1/ai-spend');
  near(r.body.left, 25.004); assert.equal(r.body.low, false);
  spend.record('C1', null, { feature: 'questions', model: OPUS, usage: { input_tokens: 1000 } });
  r = await call('C1', 'GET', '/v1/ai-spend');
  near(r.body.left, 25); assert.equal(r.body.low, true); assert.equal(await spend.low('C1'), true);
  r = await call('C1', 'PUT', '/v1/ai-spend/credit', { amount: 50, warnAt: 10 });
  assert.equal(r.body.left, 50); assert.equal(r.body.low, false); near(r.body.total.usd, 75, 'the total is kept');
  for (const bad of [{ amount: -1 }, { amount: 5, warnAt: 9 }, { amount: 'x' }, {}]) assert.equal((await call('C1', 'PUT', '/v1/ai-spend/credit', bad)).status, 400);
  r = await call('C1', 'PUT', '/v1/ai-spend/credit', { amount: null });
  assert.equal(r.body.credit, null); assert.equal(r.body.low, false);
});

test('SPEND-07: changing only the warning or the renewal day keeps the count; the last meeting and a low credit are reported', async () => {
  const uid = 'C7'; const day = 86_400_000;
  await call(uid, 'PUT', '/v1/ai-spend/credit', { amount: 100 });
  spend.record(uid, 'm1', { feature: 'questions', model: OPUS, usage: { input_tokens: 7_500_000 } }); // $30
  await spend.settled(uid);
  assert.equal(await spend.lowLeft(uid), null, 'not low: nothing to show');
  let r = await call(uid, 'PUT', '/v1/ai-spend/credit', { amount: 100, warnAt: 80, renewsAt: clock + 3 * day });
  near(r.body.left, 70); assert.equal(r.body.low, true); near(r.body.since.usd, 30);
  near(await spend.lowLeft(uid), 70);
  near(r.body.last.usd, 30); near(r.body.last.by.questions.usd, 30);
  r = await call(uid, 'PUT', '/v1/ai-spend/credit', { amount: 120 });
  near(r.body.left, 120, 'a new amount starts again');
});

test('CARDS-USE-01: cards made and opened are counted over the newest 10 calls that had cards, for the signed-in user only', async () => {
  const add = async (id, ownerId, createdAt, opened) => {
    const ref = db.collection('meetings').doc(id);
    await ref.set({ ownerId, createdAt });
    for (let i = 0; i < opened.length; i += 1) await ref.collection('aiCards').doc(`k${i}`).set({ text: 'x', ...(opened[i] ? { opened: true } : {}) });
  };
  assert.deepEqual((await call('USE', 'GET', '/v1/ai-cards-use')).body, { calls: 0, made: 0, opened: 0 });
  await add('use-a', 'USE', 1, [1, 0, 0]);
  await add('use-b', 'USE', 2, []);
  await add('use-c', 'USE', 3, [1, 1, 0, 0]);
  await add('use-d', 'OTHER', 4, [1]);
  assert.deepEqual((await call('USE', 'GET', '/v1/ai-cards-use')).body, { calls: 2, made: 7, opened: 3 });
  for (let i = 0; i < 12; i += 1) await add(`use-n${i}`, 'USE', 10 + i, [0]);
  assert.deepEqual((await call('USE', 'GET', '/v1/ai-cards-use')).body, { calls: 10, made: 10, opened: 0 });
});

test('SPEND-06: a monthly credit is full again on its renewal day, also after months without use; short months use their last day', async () => {
  const D = (m, d, y = 2026) => Date.UTC(y, m - 1, d, 14, 47);
  assert.equal(nextMonth(D(12, 31), 31), D(1, 31, 2027));
  assert.equal(nextMonth(D(1, 31, 2027), 31), D(2, 28, 2027));
  assert.equal(nextMonth(D(2, 28, 2027), 31), D(3, 31, 2027), 'back to the 31st');
  let t = D(12, 28);
  const s = createSpend({ db: createFakeFirestore(), now: () => t });
  await s.setCredit('M', { amount: 100, renewsAt: D(12, 31) });
  const use = async (usd) => { s.record('M', null, { feature: 'cards', model: OPUS, usage: { input_tokens: usd * 250_000 } }); await s.settled('M'); };
  await use(80);
  assert.equal(await s.low('M'), true);
  t = D(12, 31);
  let r = await s.read('M', null);
  assert.equal(r.left, 100); assert.equal(r.low, false); assert.equal(await s.low('M'), false); near(r.total.usd, 80);
  await use(10);
  r = await s.read('M', null); near(r.left, 90); assert.equal(r.credit.renewsAt, D(1, 31, 2027));
  t = D(4, 2, 2027);
  r = await s.read('M', null); assert.equal(r.left, 100); assert.equal(r.credit.renewsAt, D(4, 30, 2027));
});

test('SPEND-05: low credit: every Cards request runs on Haiku at the chosen effort; the buttons and questions keep the picked model; costs land on the right feature', async () => {
  const uid = 'G1'; const id = await meeting(uid);
  script = {
    answer: () => ({ ...NO_CARDS, cards: [{ ref: 'new', type: 'client_question', text: 'Audit cost and time?', sources: ['L2'], action: 'add' }] }),
    ask: () => ({ cards: [] }), sort: () => ({ scores: [] }), open: () => ({ say: 'x' }), button: () => ({ reply: 'Yes.', text: 'Yes.' }),
  };
  const choice = { model: SONNET, effort: 'medium' };
  let r = await passOf(uid, id, CLIENT(), choice);
  assert.equal(r.status, 200); assert.equal(r.body.saver, false); assert.equal(r.body.creditLeft, null);
  assert.ok(calls.length && calls.every((c) => c.params.model === SONNET), 'enough credit: the picked model');

  await call(uid, 'PUT', '/v1/ai-spend/credit', { amount: 20, warnAt: 19.9999 });
  spend.record(uid, null, { feature: 'questions', model: OPUS, usage: { input_tokens: 1000 } });
  calls.length = 0; clock += 60_000;
  const more = [...CLIENT(), line('s3', 'Dana', 'And what would you need from us to start the audit this week?')];
  r = await passOf(uid, id, more, choice);
  assert.equal(r.body.saver, true, 'the panel can say so');
  for (const path of ['sort', 'ready', 'close']) await call(uid, 'POST', `/v1/meetings/${id}/ai/cards/${path}`, { lines: more, accountName: 'Radu Pop', ...choice });
  assert.ok(calls.length >= 2);
  assert.ok(calls.every((c) => c.params.model === HAIKU), `all Cards work on Haiku: ${calls.map((c) => `${c.kind}=${c.params.model}`)}`);
  assert.equal(calls.find((c) => c.kind === 'answer').params.output_config.effort, 'medium', 'effort kept');
  // Haiku picked already: nothing is switched, so nothing is said.
  clock += 60_000;
  assert.equal((await passOf(uid, id, [...more, line('s4', 'Dana', 'We also need help with the campaign budget')], { model: HAIKU, effort: 'high' })).body.saver, false);

  calls.length = 0;
  await call(uid, 'POST', `/v1/meetings/${id}/segments`, { segments: [{ messageId: 'm2_1', speaker: 'Dana', text: 'How much is it?', ts: clock }] });
  await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'What did they ask?', context: 'meeting', model: OPUS, effort: 'medium' });
  await call(uid, 'POST', `/v1/meetings/${id}/ai/assist`, { action: 'answer', lines: more, model: OPUS, effort: 'medium' });
  assert.equal(calls.length, 2, calls.map((c) => c.kind).join());
  assert.ok(calls.every((c) => c.params.model === OPUS), 'what the user clicks keeps the picked model');
  await spend.settled(uid);
  const by = (await call(uid, 'GET', `/v1/ai-spend?meeting=${id}`)).body.meeting.by;
  assert.ok(by.cards.calls >= 4 && by.questions.calls === 1 && by.buttons.calls === 1, JSON.stringify(by));
});

test('CACHE-01: the documents of a question stay cached for an hour on their own, unchanged by a new line or a picture; ready answers cache the older transcript', async () => {
  const uid = 'K1'; const id = await meeting(uid);
  await call(uid, 'POST', '/v1/context-docs', { name: 'Prep.md', mimeType: 'text/markdown', text: 'Client: Acme. Target CPA 25 dollars.', meetingId: id });
  const seg = (n) => call(uid, 'POST', `/v1/meetings/${id}/segments`, { segments: [{ messageId: `m2_${n}`, speaker: 'Dana', text: `Line number ${n}`, ts: clock + n }] });
  const ask = (extra = {}) => call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'What now?', context: 'meeting', model: OPUS, effort: 'medium', ...extra });
  await seg(1); await ask();
  clock += 20_000; await seg(2);
  await ask({ images: [{ mediaType: 'image/png', data: Buffer.from('picture'.repeat(30)).toString('base64') }] });
  const [a, b] = calls.map((c) => c.params);
  assert.match(a.system.at(-1).text, /Target CPA 25 dollars/);
  assert.deepEqual(a.system.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(b.system, a.system, 'byte for byte the same, so the second question reads the cache');
  assert.notDeepEqual(b.messages[0].content[0], a.messages[0].content[0], 'only the transcript changed');
  assert.equal(b.messages[0].content[0].cache_control, undefined, 'the newest lines still change: not saved (CACHE-03)');

  calls.length = 0;
  script.button = () => ({ reply: 'Yes.', text: 'Yes.' });
  await call(uid, 'POST', `/v1/meetings/${id}/ai/assist`, { action: 'answer', lines: CLIENT(), model: OPUS });
  assert.deepEqual(calls[0].params.messages[0].content[0].cache_control, { type: 'ephemeral', ttl: '1h' });
});

test('CUT-01: with the real SDK, a reply cut off by its length keeps its cost and its reason instead of throwing', async () => {
  let body;
  const api = http.createServer((req, res) => {
    req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); });
  });
  await new Promise((r) => { api.listen(0, '127.0.0.1', r); });
  const client = new Anthropic({ apiKey: 'test', baseURL: `http://127.0.0.1:${api.address().port}`, maxRetries: 0 });
  const reply = (text, stop) => ({ id: 'm', type: 'message', role: 'assistant', model: HAIKU, stop_reason: stop, content: text ? [{ type: 'text', text }] : [], usage: { input_tokens: 9, output_tokens: 6000 } });
  const send = () => client.messages.parse({ model: HAIKU, max_tokens: 10, messages: [{ role: 'user', content: 'x' }], output_config: { format: outputFormat(z.object({ a: z.string() })) } });
  try {
    body = reply('{"a":"half of an ans', 'max_tokens');
    let m = await send();
    assert.equal(m.parsed_output, null); assert.equal(m.usage.output_tokens, 6000); assert.equal(isCutOff(m), true);
    body = reply('', 'max_tokens'); // all of it went on thinking
    m = await send();
    assert.ok(!m.parsed_output); assert.equal(isCutOff(m), true);
    body = reply('{"a":"whole"}', 'end_turn');
    m = await send();
    assert.deepEqual(m.parsed_output, { a: 'whole' }); assert.equal(isCutOff(m), false);
  } finally { await new Promise((r) => { api.close(r); api.closeAllConnections(); }); }
});

test('CUT-02: a cut-off Cards pass shows no error, is counted, keeps the cards, and the same words are never paid for twice', async () => {
  const uid = 'X1'; const id = await meeting(uid);
  script = { answer: () => ({ ...NO_CARDS, cards: [{ ref: 'new', type: 'client_question', text: 'Audit cost and time?', sources: ['L2'], action: 'add' }] }), ask: () => ({ cards: [] }) };
  const first = await passOf(uid, id, CLIENT());
  const before = first.body.cards.length;
  assert.ok(calls[0].params.max_tokens >= 16_000, 'room to finish');
  const firstCalls = calls.length;

  clock += 60_000; calls.length = 0;
  script.answer = () => CUT;
  const more = [...CLIENT(), line('s3', 'Dana', 'And what would you need from us to start the audit this week?')];
  let r = await passOf(uid, id, more);
  assert.equal(r.status, 200); assert.equal(r.body.ran.cutOff, true); assert.equal(r.body.cards.length, before);
  const paid = calls.length;
  clock += 5000;
  r = await passOf(uid, id, more);
  assert.equal(r.body.ran.unchanged, true); assert.equal(calls.length, paid, 'not paid for again');
  clock += 60_000;
  script.answer = () => NO_CARDS;
  r = await passOf(uid, id, [...more, line('s4', 'Dana', 'We also need help with the campaign budget')]);
  assert.equal(r.body.ran.answer, true, 'the next words start a new pass');
  await spend.settled(uid);
  assert.equal((await spend.read(uid, id)).meeting.by.cards.calls, firstCalls + calls.length, 'every reply is counted, the cut-off one too');
});

test('COST-01: each meeting keeps its own cost and tokens, shown with the meeting and deleted with it', async () => {
  const id = await meeting('u-cost');
  const other = await meeting('u-other');
  const reply = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 };
  assert.equal((await call('u-cost', 'GET', `/v1/meetings/${id}`)).body.aiUsage, undefined, 'nothing counted yet');
  spend.record('u-cost', id, { feature: 'buttons', model: OPUS, usage: reply });
  spend.record('u-cost', id, { feature: 'questions', model: OPUS, usage: reply, pictureTokens: 400 });
  spend.record('u-cost', other, { feature: 'buttons', model: OPUS, usage: reply }); // not theirs: no meeting count
  await spend.settled('u-cost');
  const { aiUsage } = (await call('u-cost', 'GET', `/v1/meetings/${id}`)).body;
  near(aiUsage.usd, 2 * costOf(OPUS, { input: 1000, output: 100, cacheRead: 5000, cacheWrite: 200 }));
  assert.deepEqual(aiUsage.tokens, { input: 2000, output: 200, cacheRead: 10_000, cacheWrite: 400 }, 'pictures are not counted twice');
  assert.deepEqual(Object.keys(aiUsage.by).sort(), ['buttons', 'pictures', 'questions']);
  assert.equal((await call('u-cost', 'GET', '/v1/meetings')).body.items[0].aiUsage.usd, aiUsage.usd);
  assert.equal((await call('u-other', 'GET', `/v1/meetings/${other}`)).body.aiUsage, undefined);
  assert.equal((await call('u-cost', 'DELETE', `/v1/meetings/${id}`)).status, 204);
  spend.record('u-cost', id, { feature: 'recap', model: OPUS, usage: reply });
  await spend.settled('u-cost');
  assert.ok(![...db.store.keys()].some((k) => k.startsWith(`meetings/${id}`)), 'a late reply brings nothing back');
});

