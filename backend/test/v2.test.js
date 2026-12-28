// V2 AI features: model list, the calculator tool in Ask Meet Memo (tool loop, sources, storage)
// and the editable meeting recap (generate, read, edit, Upwork follow-up). Fake Anthropic client
// and in-memory Firestore; no credentials or network. Run with: npm test (from backend/).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { createAiRouter } from '../src/routes/aiRouter.js';
import { errorHandler, notFound } from '../src/middleware/error.js';
import { createFakeFirestore, FieldValue, FieldPath } from './fakeFirestore.js';
import { evaluate, formatNumber, numbersIn, runCalculation, CalcError } from '../src/ai/calculator.js';
import { MODELS, modelField, costOf } from '../src/ai/models.js';
import { FEATURES } from '../src/ai/prompts.js';

// ---- calculator ----

test('V2-CALC-01: evaluates arithmetic with precedence, powers, functions and unary minus', () => {
  assert.equal(evaluate('2 + 3 * 4'), 14);
  assert.equal(evaluate('(2 + 3) * 4'), 20);
  assert.equal(evaluate('2 ^ 3 ^ 2'), 512, 'right-associative power');
  assert.equal(evaluate('-2 ^ 2'), -4);
  assert.equal(evaluate('1500 / 12000 * 100'), 12.5);
  assert.equal(evaluate('round(10 / 3, 2)'), 3.33);
  assert.equal(evaluate('max(4, 9, 2) - min(4, 9, 2)'), 7);
  assert.equal(evaluate('sqrt(16) + abs(-1) + floor(2.7) + ceil(2.1)'), 10);
  assert.equal(evaluate('3 × 4 ÷ 2 − 1'), 5, 'typographic operators');
  assert.equal(evaluate('1.5e3 + .5'), 1500.5);
});

test('V2-CALC-02: rejects anything that is not plain arithmetic', () => {
  for (const bad of ['', '12,000 + 1', '$5 + 1', 'process.exit(1)', '2 +', '(1 + 2', '1 / 0', 'foo(1)', '1 2', 'round()', '10 ** 400']) {
    assert.throws(() => evaluate(bad), CalcError, bad);
  }
});

test('V2-CALC-03: formats results and finds numbers in caption text', () => {
  assert.equal(formatNumber(7500), '7500');
  assert.equal(formatNumber(0.1 + 0.2), '0.3');
  assert.equal(formatNumber(1 / 3), '0.3333333333');
  assert.deepEqual(numbersIn('We have 12,000 dollars, $1.5k for design and 40% left'), [12000, 1.5, 1500, 40]);
  assert.ok(numbersIn('about 3 million users').includes(3e6));
});

test('V2-CALC-04: records inputs with their line, time and whether the number was said there', () => {
  const ctx = {
    lineToSegment: new Map([[1, 'm2_a'], [2, 'm2_b']]),
    segments: new Map([['m2_a', { time: '10:00', speaker: 'Priya', text: 'The budget is 12,000.' }], ['m2_b', { time: '10:01', speaker: 'Marcus', text: 'Design takes 4500.' }]]),
  };
  const ok = runCalculation({ label: 'Left after design', expression: '12000 - 4500', inputs: [
    { value: 12000, label: 'Budget', line: 'L1' }, { value: 4500, label: 'Design', line: 'L2' },
  ] }, ctx);
  assert.equal(ok.isError, false);
  assert.equal(ok.record.result, 7500);
  assert.equal(ok.record.resultText, '7500');
  assert.deepEqual(ok.record.inputs.map((i) => [i.segmentId, i.time, i.speaker, i.found, i.inExpression]), [
    ['m2_a', '10:00', 'Priya', true, true], ['m2_b', '10:01', 'Marcus', true, true],
  ]);
  assert.deepEqual(JSON.parse(ok.content), { result: '7500' });

  const wrongLine = runCalculation({ label: 'x', expression: '9000 - 4500', inputs: [{ value: 9000, label: 'Budget', line: 'L2' }, { value: 4500, label: 'Design', line: 'L9' }] }, ctx);
  assert.equal(wrongLine.record.inputs[0].found, false, '9000 is not on L2');
  assert.equal(wrongLine.record.inputs[1].found, null, 'L9 does not exist');
  assert.equal(JSON.parse(wrongLine.content).warnings.length, 2);

  const bad = runCalculation({ label: 'x', expression: '12,000 - 1', inputs: [] }, ctx);
  assert.equal(bad.isError, true);
  assert.equal(bad.record, null);
  assert.match(bad.content, /Could not evaluate/);
  assert.equal(runCalculation({ expression: 5 }, ctx).isError, true, 'schema-invalid input');
});

// ---- models ----

test('V2-MOD-01: Haiku 5.5, Sonnet 5.6 and Opus 5.6 are offered; the retired 5.5 ones become 5.6', () => {
  assert.deepEqual(MODELS, ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']);
  assert.equal(modelField.parse('claude-sonnet-5-6'), 'claude-sonnet-5-6', 'Sonnet 5.6 is offered (2026-12-22)');
  assert.equal(modelField.parse('claude-opus-5-6'), 'claude-opus-5-6', 'Opus 5.6 is offered (2026-12-22)');
  assert.equal(modelField.parse('claude-sonnet-5-5'), 'claude-sonnet-5-6');
  assert.equal(modelField.parse('claude-opus-5-5'), 'claude-opus-5-6');
  assert.equal(modelField.safeParse('claude-fable-5-2').success, false);
  assert.equal(costOf('claude-haiku-5-5', { input: 100_000, output: 1_000_000 }), 0.51);
  assert.equal(costOf('claude-haiku-5-5', { input: 1_000_000, output: 1_000_000 }), 3, 'five times the price over 100K tokens');
  assert.equal(costOf('unknown', { input: 1 }), null);
});

test('V2-PROMPT-01: prompts cover the calculator, writing requests and the Upwork follow-up', () => {
  const qa = FEATURES.qa.system();
  assert.match(qa, /calculate tool/);
  assert.match(qa, /ready to copy and paste/);
  assert.doesNotMatch(FEATURES.recap.system(), /followUp/);
  assert.match(FEATURES.recap.system({ upwork: true }), /followUp[\s\S]*scope[\s\S]*access[\s\S]*nextStep[\s\S]*draft/);
  assert.match(FEATURES.recap.system({ answerLanguage: 'de' }), /German/);
});

// ---- routes ----

// Scripted rounds: each stream() call takes the next round { chunks, stopReason, content }.
const calls = [];
let rounds = [];
let parseResult = null;
function fakeStream(params) {
  calls.push(structuredClone(params));
  const r = rounds.shift() || { chunks: ['Done.'], stopReason: 'end_turn' };
  return {
    abort() {},
    async *[Symbol.asyncIterator]() {
      for (const text of r.chunks || []) yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
    },
    async finalMessage() {
      return { stop_reason: r.stopReason, content: r.content || [], usage: { input_tokens: 50, output_tokens: 5 } };
    },
  };
}
const anthropic = {
  messages: {
    stream: fakeStream,
    async parse(params) { calls.push(JSON.parse(JSON.stringify(params))); return parseResult; },
  },
};

let server;
let base;
let db;
before(async () => {
  db = createFakeFirestore();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { uid: req.get('x-test-uid') }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({ db, FieldValue, FieldPath, anthropic, model: 'claude-haiku-5-5', questionsPerWindow: 1000 }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath }));
  app.use(notFound);
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { calls.length = 0; rounds = []; parseResult = null; });

async function call(uid, method, path, body) {
  const res = await fetch(`${base}/v1/meetings${path}`, {
    method,
    headers: { 'x-test-uid': uid, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const type = res.headers.get('content-type') || '';
  return { status: res.status, type, body: type.includes('json') && text ? JSON.parse(text) : text };
}
const parseSse = (text) => text.split('\n\n').filter((b) => b.startsWith('event:')).map((b) => {
  const [ev, data] = b.split('\n');
  return { event: ev.slice(7), data: JSON.parse(data.slice(6)) };
});

async function meeting(uid = 'A', platform = 'googlemeet', lines = ['The total budget is 12,000.', 'Design will cost 4500.']) {
  const r = await call(uid, 'POST', '/', { title: 'Budget sync', platform, segmentIdScheme: 2 });
  await call(uid, 'POST', `/${r.body.id}/segments`, {
    segments: lines.map((text, i) => ({ messageId: `m2_${i}`, speaker: i % 2 ? 'Marcus' : 'Priya', text, ts: Date.UTC(2026, 10, 24, 10, i) })),
  });
  return r.body.id;
}

const toolUse = (id, input) => ({ type: 'tool_use', id, name: 'calculate', input });

test('V2-ASK-01: the calculator tool runs server-side, streams calc events and is saved with the answer', async () => {
  const id = await meeting();
  const content = [
    { type: 'thinking', thinking: '', signature: 'sig' },
    toolUse('tu_1', { label: 'Left after design', expression: '12000 - 4500', inputs: [{ value: 12000, label: 'Budget', line: 'L1' }, { value: 4500, label: 'Design', line: 'L2' }] }),
    toolUse('tu_2', { label: 'Bad', expression: '12,000 / 0', inputs: [] }),
  ];
  rounds = [
    { chunks: [], stopReason: 'tool_use', content },
    { chunks: ['**7,500** is left after design [L1][L2].'], stopReason: 'end_turn' },
  ];
  const r = await call('A', 'POST', `/${id}/ai/ask`, { question: 'How much is left?', timeZone: 'UTC' });
  assert.equal(r.status, 200);
  const events = parseSse(r.body);
  assert.deepEqual(events.map((e) => e.event), ['meta', 'calc', 'cite', 'cite', 'delta', 'done']);
  const calc = events[1].data.calc;
  assert.equal(calc.resultText, '7500');
  assert.deepEqual(calc.inputs.map((i) => [i.time, i.speaker, i.found]), [['10:00', 'Priya', true], ['10:01', 'Marcus', true]]);

  // Request 1 offers the tool; request 2 replays the assistant turn unchanged plus both results.
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tools[0].name, 'calculate');
  assert.equal(calls[0].tool_choice, undefined, 'auto: forced tool use is a 400 on Sonnet 5.5');
  const [, assistantTurn, resultsTurn] = calls[1].messages;
  assert.deepEqual(assistantTurn, { role: 'assistant', content });
  assert.deepEqual(resultsTurn.content.map((b) => [b.tool_use_id, !!b.is_error]), [['tu_1', false], ['tu_2', true]]);
  assert.deepEqual(JSON.parse(resultsTurn.content[0].content), { result: '7500' });
  assert.deepEqual(calls[1].messages[0], calls[0].messages[0], 'cached transcript block unchanged');

  const thread = await call('A', 'GET', `/${id}/ai/threads/${events[0].data.threadId}`);
  const answer = thread.body.messages[1];
  assert.equal(answer.calcs.length, 1);
  assert.equal(answer.calcs[0].label, 'Left after design');
  assert.equal(answer.text, '**7,500** is left after design [[cite:0]][[cite:1]].');
});

test('V2-ASK-02: tool rounds are capped; the last round must answer in text', async () => {
  const id = await meeting();
  const loop = { chunks: [], stopReason: 'tool_use', content: [toolUse('t', { label: 'x', expression: '1+1', inputs: [] })] };
  rounds = Array.from({ length: 5 }, () => structuredClone(loop)).concat([{ chunks: ['It is 2.'], stopReason: 'end_turn' }]);
  const r = await call('A', 'POST', `/${id}/ai/ask`, { question: 'Add one and one' });
  assert.equal(r.status, 200);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[5].tool_choice, { type: 'none' });
  assert.equal(parseSse(r.body).filter((e) => e.event === 'calc').length, 5);
  assert.equal(parseSse(r.body).at(-1).event, 'done');
});

test('V2-RECAP-01: generates a recap with structured output, maps lines to timestamps and stores it', async () => {
  const id = await meeting();
  assert.deepEqual((await call('A', 'GET', `/${id}/ai/recap`)).body, { enabled: true, recap: null });
  parseResult = {
    stop_reason: 'end_turn',
    usage: { input_tokens: 900, output_tokens: 120 },
    parsed_output: {
      summary: 'Budget review. ',
      decisions: [{ text: 'Keep the 12,000 budget', lines: ['L1', 'L7'] }, { text: ' ', lines: [] }],
      actionItems: [{ task: 'Send the design quote', owner: 'Marcus', due: 'Friday', lines: ['L2'] }],
      openQuestions: [],
    },
  };
  const r = await call('A', 'POST', `/${id}/ai/recap`, { model: 'claude-sonnet-5-6', effort: 'medium', timeZone: 'UTC' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const recap = r.body.recap;
  assert.equal(recap.summary, 'Budget review.');
  assert.deepEqual(recap.decisions, [{ text: 'Keep the 12,000 budget', refs: ['m2_0'] }], 'unknown L7 and empty items dropped');
  assert.deepEqual(recap.actionItems[0], { task: 'Send the design quote', owner: 'Marcus', due: 'Friday', refs: ['m2_1'] });
  assert.equal(recap.followUp, null);
  assert.equal(recap.edited, false);
  assert.equal(recap.model, 'claude-sonnet-5-6');
  const req = calls[0];
  assert.equal(req.model, 'claude-sonnet-5-6');
  assert.equal(req.output_config.effort, 'medium');
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.doesNotMatch(JSON.stringify(req.output_config.format.schema), /followUp/);
  assert.deepEqual(req.messages[0].content[0].cache_control, { type: 'ephemeral' });

  // Edit: text changes are kept, refs Claude never cited are dropped, the recap is marked edited.
  const put = await call('A', 'PUT', `/${id}/ai/recap`, {
    summary: 'Budget review, edited.',
    decisions: [{ text: 'Keep the budget', refs: ['m2_0', 'other_meeting_line'] }, { text: '', refs: [] }],
    actionItems: [{ task: 'Send the quote', owner: 'Marcus', due: '', refs: ['m2_1'] }],
    openQuestions: [{ text: 'Who approves?', refs: [] }],
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.recap.edited, true);
  assert.deepEqual(put.body.recap.decisions, [{ text: 'Keep the budget', refs: ['m2_0'] }]);
  assert.equal(put.body.recap.openQuestions[0].text, 'Who approves?');
  assert.equal((await call('A', 'GET', `/${id}/ai/recap`)).body.recap.summary, 'Budget review, edited.');

  // Ownership: another account sees 404 everywhere.
  assert.equal((await call('B', 'GET', `/${id}/ai/recap`)).status, 404);
  assert.equal((await call('B', 'PUT', `/${id}/ai/recap`, { summary: 'x' })).status, 404);
  assert.equal((await call('B', 'POST', `/${id}/ai/recap`, {})).status, 404);
  // Deleting the meeting deletes its recap.
  assert.equal((await call('A', 'DELETE', `/${id}`)).status, 204);
  assert.equal((await call('A', 'GET', `/${id}/ai/recap`)).status, 404);
});

test('V2-RECAP-02: Upwork meetings get the follow-up draft (scope, access, next step)', async () => {
  const id = await meeting('A', 'upwork');
  parseResult = {
    stop_reason: 'end_turn',
    usage: {},
    parsed_output: {
      summary: 'Interview for a Shopify build.', decisions: [], actionItems: [], openQuestions: [],
      followUp: { scope: 'Build the store.', access: ['Shopify admin', ' '], nextStep: 'Send a proposal', draft: 'Thanks for the call...' },
    },
  };
  const r = await call('A', 'POST', `/${id}/ai/recap`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.recap.upwork, true);
  assert.deepEqual(r.body.recap.followUp, { scope: 'Build the store.', access: ['Shopify admin'], nextStep: 'Send a proposal', draft: 'Thanks for the call...' });
  assert.match(JSON.stringify(calls[0].output_config.format.schema), /followUp/);
  assert.match(calls[0].system[0].text, /Upwork/);

  const put = await call('A', 'PUT', `/${id}/ai/recap`, { summary: 'S', followUp: { scope: 'Edited scope', access: [], nextStep: '', draft: 'Hi' } });
  assert.equal(put.body.recap.followUp.scope, 'Edited scope');
});

test('V2-RECAP-03: refusals, empty transcripts and bad bodies are reported, not stored', async () => {
  const id = await meeting();
  parseResult = { stop_reason: 'refusal', usage: {}, parsed_output: null };
  const refused = await call('A', 'POST', `/${id}/ai/recap`, {});
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error, 'ai_declined');
  assert.equal((await call('A', 'GET', `/${id}/ai/recap`)).body.recap, null);

  const empty = await call('A', 'POST', '/', { title: 'Empty', platform: 'googlemeet', segmentIdScheme: 2 });
  assert.equal((await call('A', 'POST', `/${empty.body.id}/ai/recap`, {})).body.error, 'no_transcript');
  assert.equal((await call('A', 'POST', `/${id}/ai/recap`, { model: 'gpt' })).status, 400);
  assert.equal((await call('A', 'PUT', `/${id}/ai/recap`, { summary: 'x', extra: 1 })).status, 400);
});
