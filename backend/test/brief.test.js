// Lower cost per call (F37): one saved copy for the four buttons, the transcript's finished blocks
// saved too, and one brief of at most 20K tokens instead of a long set of documents. In-memory
// Firestore, scripted Claude. No credentials or network. Run: npm test.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { createAiRouter } from '../src/routes/aiRouter.js';
import { createContextDocsRouter } from '../src/routes/contextDocsRouter.js';
import { errorHandler } from '../src/middleware/error.js';
import { ACTIONS, OUTPUT_SCHEMAS, BUTTON_OUTPUT, INTERIM_DOCS_CHARS, buildAssistRequest, buildDocsBlock, buttonReply, fitDocs } from '../src/ai/assist.js';
import { BRIEF_MAX_TOKENS, BRIEF_SYSTEM, CALLS_SYSTEM, SMALL_DOCS_CHARS, briefRequests, createBriefs, isCallTranscript } from '../src/ai/brief.js';
import { buildTranscriptContext } from '../src/ai/transcript.js';
import { createSpend } from '../src/ai/spend.js';
import { createFakeFirestore, FieldValue, FieldPath } from './fakeFirestore.js';

const HAIKU = 'claude-haiku-5-5';
const OPUS = 'claude-opus-5-6';
const HOUR = { type: 'ephemeral', ttl: '1h' };
const T0 = Date.UTC(2026, 11, 28, 15, 0);
// A long document: more than 20K tokens, with one passage about refunds near its end.
const filler = (n, word) => Array.from({ length: n }, (_, i) => `Paragraph ${i} about ${word}. ${'It describes the ordinary weekly routine of the team. '.repeat(6)}`).join('\n\n');
const LONG = `# Goal\nClose means: the client agrees to the audit.\n\n${filler(280, 'planning')}\n\n# Refund policy\nRefunds are paid within 14 days, minus the 90 dollar setup fee.`;
const BRIEF = `## Goal\nClose means: the client agrees to the audit.\n\n${'- The brief keeps this fact in plain words.\n'.repeat(60)}`;

const calls = []; // { kind, params }
let brief; // what Haiku answers: () => message, may wait or throw
const textOf = (p) => p.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ text: m.content }])).map((c) => c.text || '').join('\n');
const written = (text, stop = 'end_turn') => ({ stop_reason: stop, content: [{ type: 'text', text }], usage: { input_tokens: 25_000, output_tokens: 6000 } });
const usage = { input_tokens: 10, output_tokens: 10 };
const anthropic = {
  messages: {
    async parse(params) {
      const last = params.messages[0].content.at(-1).text;
      const kind = /Answer pass/.test(last) ? 'answer' : /Ask pass/.test(last) ? 'ask' : /tapped a card/.test(last) ? 'open' : 'button';
      calls.push({ kind, params });
      const out = {
        answer: { business_intent: true, substantive_client_lines: 2, price_question: false, cards: [{ ref: null, type: 'client_question', key: 'How do refunds work?', mentions: 1, source_ids: ['L2'], addressed: false, reply: '' }] },
        ask: { questions: [] },
        open: { say: 'We pay refunds within 14 days.' },
        button: { found: true, question: 'How do refunds work?', text: 'We pay them within 14 days.', why: 'w', covered: [], concern: 'c', nextStep: 'n', skipped: [] },
      }[kind];
      return { stop_reason: 'end_turn', parsed_output: out, usage };
    },
    stream(params) {
      const isBrief = [BRIEF_SYSTEM, CALLS_SYSTEM].includes(params.system[0].text);
      calls.push({ kind: isBrief ? 'brief' : 'question', params });
      return {
        abort() {},
        async *[Symbol.asyncIterator]() { yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }; },
        async finalMessage() { return isBrief ? brief(params) : { stop_reason: 'end_turn', content: [], usage }; },
      };
    },
  },
};

let server; let base; let db; let spend; let briefs;
let clock = T0;
before(async () => {
  db = createFakeFirestore();
  spend = createSpend({ db, now: () => clock });
  briefs = createBriefs({ db, anthropic, spend, now: () => clock });
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use((req, res, next) => { req.user = { uid: req.get('x-test-uid'), name: null }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({ db, FieldValue, FieldPath, anthropic, model: HAIKU, questionsPerWindow: 1000, assistPerWindow: 1000, cardsPerWindow: 1000, now: () => clock, spend, briefs }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath, briefs }));
  app.use('/v1/context-docs', createContextDocsRouter({ db, FieldValue, anthropic, model: HAIKU, uploadsPerWindow: 1000, spend, briefs }));
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { calls.length = 0; clock += 3_600_000; brief = () => written(BRIEF); });

async function call(uid, method, path, body) {
  const res = await fetch(`${base}${path}`, { method, headers: { 'x-test-uid': uid, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: /json/.test(res.headers.get('content-type') || '') ? JSON.parse(text) : text };
}
const meeting = async (uid) => (await call(uid, 'POST', '/v1/meetings', { title: 'Call', platform: 'googlemeet', segmentIdScheme: 2 })).body.id;
const upload = async (uid, text, name = 'Prep.md') => (await call(uid, 'POST', '/v1/context-docs', { name, mimeType: 'text/markdown', text })).body.id;
const save = (uid, id, segments) => call(uid, 'POST', `/v1/meetings/${id}/segments`, { segments });
const LINES = () => [{ id: 'r1', speaker: 'Dana', ts: clock, text: 'How does your refund policy work if we stop the audit?' }];
const press = (uid, id, action = 'answer') => call(uid, 'POST', `/v1/meetings/${id}/ai/assist`, { action, lines: LINES(), accountName: 'Radu Pop', model: OPUS, effort: 'low' });
const ask = (uid, id, question = 'What is the refund setup fee?') => call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question, context: 'meeting', model: OPUS, effort: 'low' });
const pass = (uid, id, lines = LINES()) => call(uid, 'POST', `/v1/meetings/${id}/ai/cards/pass`, { lines, accountName: 'Radu Pop' });
const of = (kind) => calls.filter((c) => c.kind === kind).map((c) => c.params);
const until = async (check) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => { setTimeout(r, 5); }); assert.ok(check(), 'waited too long'); };
const stored = async (uid) => (await db.collection('users').doc(uid).collection('aiBriefs').get()).docs.map((d) => d.data());
const marks = (p) => [...p.system, ...p.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))].filter((b) => b.cache_control);
const callLines = (n) => Array.from({ length: n }, (_, i) => ({ id: `l${i}`, speaker: i % 2 ? 'Dana' : 'Radu Pop', ts: T0 + i * 4000, text: `Spoken line number ${i}` }));

test('CACHE-02: the four buttons send the same start, so one saved copy of the documents and the older transcript serves all of them', () => {
  const docs = [{ id: 'd1', name: 'Prep.md', text: 'Target CPA 25 dollars.' }];
  const req = (action, n, extra = {}) => buildAssistRequest({ action, model: OPUS, docsBlock: buildDocsBlock(docs), docs, lines: callLines(n), meeting: { title: 'Call' }, userNames: ['Radu Pop'], ...extra });
  const saved = (r) => { const c = r.messages[0].content; return c.slice(0, c.findLastIndex((b) => b.cache_control) + 1); };
  const all = ACTIONS.map((a) => req(a, 250));
  for (const r of all) {
    assert.deepEqual(r.system, all[0].system);
    assert.deepEqual(saved(r), saved(all[0]), 'byte for byte the same');
    assert.deepEqual(marks(r).map((b) => b.cache_control), [HOUR, HOUR], 'the documents and the newest finished block');
  }
  assert.equal(saved(all[0]).length, 3, 'documents and two blocks of 100 lines');
  // The call goes on: what was saved is sent again unchanged, and only new blocks are added.
  const later = saved(req('next', 330)).map((b) => b.text);
  assert.deepEqual(later.slice(0, 3), saved(all[0]).map((b) => b.text));
  assert.equal(later.length, 4);
  // Nothing is lost or repeated by the split, and the newest lines are never saved: they still change.
  const text = all[0].messages[0].content.map((b) => b.text).join('');
  for (let i = 0; i < 250; i += 1) assert.equal(text.split(`: Spoken line number ${i}\n`).length, 2, `line ${i} once`);
  assert.equal(saved(req('answer', 104)).length, 1, 'line 104: the first 100 may still change');
  assert.equal(saved(req('answer', 105)).length, 2);
  // A very long call leaves out other lines each time: nothing to save but the documents.
  const long = Array.from({ length: 1500 }, (_, i) => ({ id: `x${i}`, speaker: 'Dana', ts: T0 + i * 4000, text: `Line ${i} ${'talk '.repeat(40)}` }));
  assert.equal(marks(req('answer', 0, { lines: long })).length, 1);
});

test('CACHE-02: all buttons are asked for one reply format, and each still answers with its own fields', async () => {
  const uid = 'F1'; const id = await meeting(uid);
  await upload(uid, 'Target CPA 25 dollars.');
  for (const action of ACTIONS) {
    const r = await press(uid, id, action);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const own = Object.keys(OUTPUT_SCHEMAS[action].shape);
    for (const k of Object.keys(BUTTON_OUTPUT.shape)) assert.equal(k in r.body, own.includes(k), `${action}: ${k}`);
  }
  const formats = of('button').map((p) => JSON.stringify([p.output_config, p.thinking]));
  assert.equal(formats.length, 4); assert.equal(new Set(formats).size, 1, 'another format or effort would be another copy');
  for (const action of ACTIONS) for (const k of Object.keys(OUTPUT_SCHEMAS[action].shape)) assert.ok(BUTTON_OUTPUT.shape[k], `${action} ${k}`);
  assert.deepEqual(buttonReply('close', { text: 'a', nextStep: 'b', skipped: [], why: 'not its own' }), { text: 'a', nextStep: 'b', skipped: [] });
});

test('CACHE-03: a typed question saves the finished blocks of the call; the transcript page still reads one text', async () => {
  const ctx = (n) => buildTranscriptContext({ title: 'Call', platform: 'googlemeet', startedAt: T0 }, callLines(n));
  const a = ctx(250); const b = ctx(331);
  assert.equal(a.parts.join(''), a.text);
  assert.equal(a.parts.length, 3); assert.equal(b.parts.length, 4);
  assert.deepEqual(b.parts.slice(0, 2), a.parts.slice(0, 2), 'later in the call the finished blocks are the same');
  assert.equal(ctx(20).parts.length, 1);

  const uid = 'F2'; const id = await meeting(uid);
  await upload(uid, 'Target CPA 25 dollars.');
  const segs = callLines(260).map((l, i) => ({ messageId: `m2_${i}`, speaker: l.speaker, text: l.text, ts: l.ts }));
  await save(uid, id, segs.slice(0, 240)); await ask(uid, id);
  await save(uid, id, segs.slice(240)); await ask(uid, id, 'And now?');
  const [one, two] = of('question');
  for (const p of [one, two]) assert.deepEqual(marks(p).map((m) => m.cache_control), [HOUR, HOUR], 'the documents and the newest finished block');
  assert.deepEqual(two.system, one.system);
  assert.deepEqual(two.messages[0].content.slice(0, 2), one.messages[0].content.slice(0, 2));
  assert.match(two.messages[0].content[2].text, /Spoken line number 259/);
  await call(uid, 'POST', `/v1/meetings/${id}/ai/ask`, { question: 'Who spoke?' });
  assert.deepEqual(marks(of('question')[2]).map((m) => m.cache_control), [{ type: 'ephemeral' }], 'the transcript page: as before');
});

test('BRIEF-01: documents that are already short are used as they are: no brief, no extra call', async () => {
  const uid = 'B1';
  await upload(uid, 'Client: Acme. Target CPA 25 dollars.');
  const id = await meeting(uid);
  await press(uid, id);
  assert.equal(of('brief').length, 0);
  assert.match(textOf(of('button')[0]), /<document name="Prep\.md">\nClient: Acme/);
  const text = 'x'.repeat(SMALL_DOCS_CHARS - 500);
  assert.equal((await briefs.docsFor(uid, [{ id: 'a', name: 'A', text }])).state, 'full');
  assert.equal(of('brief').length, 0);
});

test('BRIEF-02: a meeting with long documents has its brief written in the background; until then clicks get the passages that fit; then every feature reads the brief', async () => {
  const uid = 'B2';
  await upload(uid, LONG);
  let finish;
  brief = () => new Promise((r) => { finish = () => r(written(BRIEF)); });
  const id = await meeting(uid);
  await save(uid, id, [{ messageId: 'm2_1', speaker: 'Dana', text: 'Hello Radu, good to meet you.', ts: clock }]);
  await until(() => finish);
  const [b] = of('brief');
  assert.equal(b.model, HAIKU); assert.equal(b.max_tokens, BRIEF_MAX_TOKENS); assert.deepEqual(b.thinking, { type: 'disabled' });
  assert.match(textOf(b), /90 dollar setup fee/);

  // Not ready: nothing waits for it.
  assert.equal((await press(uid, id)).status, 200);
  const p1 = of('button')[0];
  const docs1 = p1.messages[0].content[0].text;
  assert.match(docs1, /partial="true"/); assert.match(docs1, /90 dollar setup fee/, 'the passage about the question');
  assert.ok(docs1.length < INTERIM_DOCS_CHARS + 2000 && LONG.length > INTERIM_DOCS_CHARS, String(docs1.length));
  assert.equal(marks(p1).length, 0, 'differs per click: not saved');
  assert.match(textOf(p1), /only the passages that fit this moment/);
  await ask(uid, id);
  assert.match(of('question')[0].system[1].text, /partial="true"[\s\S]*90 dollar setup fee/);
  await pass(uid, id);
  assert.match(textOf(of('answer')[0]), /Paragraph 279 about planning/, 'Cards read the full documents meanwhile');
  assert.equal(of('brief').length, 1, 'one brief, however many ask for it');

  finish(); await briefs.settled(uid); calls.length = 0; clock += 60_000;
  await press(uid, id); await press(uid, id, 'close'); await ask(uid, id);
  const [q1, q2] = of('button');
  assert.match(q1.messages[0].content[0].text, /^<context_documents>\n<document name="Brief of 1 document \(Prep\.md\)" condensed="true">\n## Goal/);
  assert.deepEqual(q1.messages[0].content[0], q2.messages[0].content[0]);
  assert.deepEqual(q1.messages[0].content[0].cache_control, HOUR);
  assert.doesNotMatch(textOf(q1), /Paragraph 200 about/, 'the full documents are no longer sent');
  assert.match(textOf(q1), /<relevant_excerpts>[\s\S]*quoted from the full documents[\s\S]*90 dollar setup fee/);
  const [t] = of('question');
  assert.match(t.system[1].text, /condensed="true"/); assert.deepEqual(t.system[1].cache_control, HOUR);
  assert.match(textOf(t), /<relevant_excerpts>[\s\S]*90 dollar setup fee/);

  const words = [...LINES(), { id: 'r2', speaker: 'Dana', ts: clock, text: 'And what does the refund setup fee cost us?' }];
  const cards = (await pass(uid, id, words)).body.cards;
  assert.match(textOf(of('answer')[0]), /condensed="true"/); assert.doesNotMatch(textOf(of('answer')[0]), /Paragraph 200 about/);
  await call(uid, 'POST', `/v1/meetings/${id}/ai/cards/${cards[0].id}/open`, { lines: words, accountName: 'Radu Pop' });
  assert.match(textOf(of('open')[0]), /condensed="true"[\s\S]*<relevant_excerpts>[\s\S]*90 dollar setup fee[\s\S]*<card>/);

  // Counted, stored without the full text, and used again by the next meeting, also after a restart.
  await spend.settled(uid);
  assert.equal((await spend.read(uid, id)).meeting.by.documents.calls, 1);
  assert.equal((await stored(uid)).length, 1);
  calls.length = 0;
  await meeting(uid); await briefs.settled(uid);
  const restarted = createBriefs({ db, anthropic, now: () => clock });
  const docs = (await db.collection('users').doc(uid).collection('contextDocs').get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  assert.equal((await restarted.docsFor(uid, docs)).state, 'brief');
  assert.equal(of('brief').length, 0);
});

test('BRIEF-03: a changed set of documents gets a new brief; a deleted document takes its briefs along, also one still being written', async () => {
  const uid = 'B3';
  const one = await upload(uid, LONG);
  await meeting(uid); await briefs.settled(uid);
  const two = await upload(uid, `# Prices\n${filler(20, 'prices')}`, 'Prices.md');
  const id = await meeting(uid); await until(() => of('brief').length === 2); await briefs.settled(uid);
  assert.deepEqual((await stored(uid)).map((b) => b.docIds.length).sort(), [1, 2]);
  await call(uid, 'DELETE', `/v1/context-docs/${two}`);
  assert.deepEqual((await stored(uid)).map((b) => b.docIds), [[one]], 'the brief without it stays');
  calls.length = 0;
  await press(uid, id);
  assert.match(textOf(of('button')[0]), /Brief of 1 document/); assert.equal(of('brief').length, 0);

  let finish;
  brief = () => new Promise((r) => { finish = () => r(written(BRIEF)); });
  const three = await upload(uid, `# Team\n${filler(20, 'team')}`, 'Team.md');
  await meeting(uid); await until(() => finish);
  await call(uid, 'DELETE', `/v1/context-docs/${three}`);
  finish(); await briefs.settled(uid);
  assert.deepEqual((await stored(uid)).map((b) => b.docIds), [[one]]);
  await call(uid, 'DELETE', `/v1/context-docs/${one}`);
  assert.deepEqual(await stored(uid), []);
});

test('BRIEF-04: a brief cut off at the limit ends on a whole line; a failed one is tried again after 5 minutes, at most 3 times, and never fails a click', async () => {
  const docs = [{ id: 'd', name: 'Prep.md', text: LONG }];
  brief = () => written(`${BRIEF}- half of a sent`, 'max_tokens');
  await briefs.docsFor('C1', docs); await briefs.settled('C1');
  const cut = await briefs.docsFor('C1', docs);
  assert.equal(cut.state, 'brief'); assert.doesNotMatch(cut.text, /half of a sent/); assert.equal((await stored('C1'))[0].cut, true);

  const uid = 'C2'; await upload(uid, LONG);
  const bad = [() => { throw new Error('overloaded'); }, () => written('', 'refusal'), () => written('Too short.')];
  let n = 0; brief = () => bad[n++ % 3]();
  const id = await meeting(uid); await until(() => n === 1); await briefs.settled(uid);
  assert.equal((await press(uid, id)).status, 200);
  await briefs.settled(uid); assert.equal(n, 1, 'not again right away');
  for (let i = 0; i < 4; i += 1) { clock += 5 * 60_000; assert.equal((await press(uid, id)).status, 200); await briefs.settled(uid); }
  assert.equal(n, 3); assert.deepEqual(await stored(uid), []);
  assert.match(textOf(of('button').at(-1)), /partial="true"/);
});

test('BRIEF-06: transcripts of earlier calls get their own notes, written at the same time as the rest; together they stay within the limit; both parts or none', async () => {
  const said = (n, name) => Array.from({ length: n }, (_, i) => `[10:${String(i % 60).padStart(2, '0')}:00] ${i % 2 ? name : 'Radu Pop'}: ${i % 2 ? 'We ship about 300 kitchen sets a month' : 'What does a set cost you'} number ${i}, ${'as we said before '.repeat(8)}`).join('\n');
  const old = { id: 'o', name: 'Call 1.txt', text: `Weekly call\nPlatform: Google Meet\n\n${said(300, 'Dana')}` };
  const prep = { id: 'p', name: 'Prep.md', text: LONG };
  assert.equal(isCallTranscript(old), true);
  for (const text of [LONG, 'Dana: hello\nRadu: hi', `# Notes\n${'- [10:00] Budget: 300 dollars\n'.repeat(5)}${'A plain line of notes.\n'.repeat(60)}`]) assert.equal(isCallTranscript({ text }), false, text.slice(0, 30));

  const alone = briefRequests({ model: HAIKU, docs: [prep] });
  assert.deepEqual([alone.length, alone[0].max_tokens, alone[0].system[0].text === BRIEF_SYSTEM], [1, BRIEF_MAX_TOKENS, true]);
  const onlyCalls = briefRequests({ model: HAIKU, docs: [old] });
  assert.deepEqual([onlyCalls.length, onlyCalls[0].max_tokens, onlyCalls[0].system[0].text === CALLS_SYSTEM], [1, BRIEF_MAX_TOKENS, true]);
  const both = briefRequests({ model: HAIKU, docs: [prep, old] });
  assert.equal(both.length, 2);
  assert.ok(both[0].max_tokens + both[1].max_tokens <= BRIEF_MAX_TOKENS);
  assert.doesNotMatch(textOf(both[0]), /kitchen sets a month/);
  assert.match(textOf(both[1]), /kitchen sets a month/); assert.doesNotMatch(textOf(both[1]), /90 dollar setup fee/);
  assert.match(CALLS_SYSTEM, /What they asked/); assert.match(CALLS_SYSTEM, /What the user said/);

  const NOTES = `## Earlier call, with Dana\nWhat they said\n${'- Dana ships about 300 kitchen sets a month.\n'.repeat(20)}`;
  const going = [];
  const answer = {}; // kind -> resolve
  brief = (p) => new Promise((r) => { const kind = p.system[0].text === CALLS_SYSTEM ? 'calls' : 'docs'; going.push(kind); answer[kind] = r; });
  const now = await briefs.docsFor('P1', [prep, old]);
  assert.equal(now.state, 'preparing');
  await until(() => going.length === 2);
  assert.deepEqual(going.sort(), ['calls', 'docs'], 'neither waits for the other');
  answer.calls(written(NOTES)); answer.docs(written(BRIEF));
  await briefs.settled('P1');
  const ready = await briefs.docsFor('P1', [prep, old]);
  assert.equal(ready.state, 'brief');
  assert.match(ready.text, /Close means: the client agrees to the audit[\s\S]*## Earlier call, with Dana/);

  brief = (p) => (p.system[0].text === CALLS_SYSTEM ? written('', 'refusal') : written(BRIEF));
  await briefs.docsFor('P2', [prep, old]); await briefs.settled('P2');
  assert.deepEqual(await stored('P2'), [], 'one part missing: no brief that hides it');
});

test('BRIEF-05: the passages stay within the limit for any document, also one without line breaks', () => {
  const lines = [{ id: 'a', speaker: 'Dana', ts: T0, text: 'What is the refund setup fee?' }];
  const flat = `${'word '.repeat(30_000)}The refund setup fee is 90 dollars. ${'word '.repeat(10_000)}`;
  const block = fitDocs([{ name: 'Flat.txt', text: flat }, { name: 'Empty.txt', text: ' ' }, { name: 'Small.txt', text: 'Hello there.' }], lines);
  assert.ok(block.text.length < INTERIM_DOCS_CHARS + 2000); assert.match(block.text, /90 dollars/); assert.equal(block.used, 2);
  assert.equal(block.partial, true);
});
