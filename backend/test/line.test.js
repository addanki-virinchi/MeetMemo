// F40: the four buttons' line, sentence by sentence while Claude writes it. The real Anthropic client
// against a scripted reply (its fetch is replaced), the in-memory Firestore fake, no network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { createAssistRouter } from '../src/routes/aiAssistRouter.js';
import { fieldsSoFar, wholeSentences } from '../src/ai/lineSoFar.js';
import { errorHandler } from '../src/middleware/error.js';
import { createFakeFirestore, FieldPath } from './fakeFirestore.js';

const EMPTY = { found: true, question: '', text: '', why: '', covered: [], concern: '', nextStep: '', skipped: [] };
let replies; let asked; let db; let server; let base;

// One scripted model reply. `pause(soFar)` is awaited before each piece, so a test can hold the model.
function modelReply({ fields = {}, json = JSON.stringify({ ...EMPTY, ...fields }), stop = 'end_turn', pause = async () => {}, status }, streamed) {
  if (status) return Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, { status });
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 1 } };
  if (!streamed) return Response.json({ ...message, content: [{ type: 'text', text: json }], stop_reason: stop });
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    async start(c) {
      const send = (type, data) => c.enqueue(enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
      send('message_start', { message });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      for (let i = 0; i < json.length; i += 7) { await pause(json.slice(0, i)); send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: json.slice(i, i + 7) } }); }
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 60 } });
      send('message_stop', {});
      c.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}
const anthropic = new Anthropic({
  apiKey: 'test', maxRetries: 0,
  fetch: async (url, init) => { const body = JSON.parse(init.body); asked.push(body); return modelReply(replies[Math.min(asked.length, replies.length) - 1], body.stream === true); },
});

before(async () => {
  db = createFakeFirestore();
  await db.collection('meetings').doc('m1').set({ ownerId: 'u', title: 'Acme call' });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { uid: 'u', name: 'Alex Morgan' }; next(); });
  app.use('/v1/meetings/:id/ai/assist', createAssistRouter({ db, FieldPath, anthropic, model: 'claude-opus-5-6', perWindow: 1000 }));
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/v1/meetings/m1/ai/assist`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { asked = []; replies = [{}]; });

// Presses a button and collects the events; `seen(event)` runs as each one arrives.
async function press(body, { accept = 'text/event-stream', seen = () => {} } = {}) {
  const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(accept ? { Accept: accept } : {}) }, body: JSON.stringify(body) });
  if (!/event-stream/.test(res.headers.get('content-type'))) return { status: res.status, body: await res.json() };
  const events = [];
  let buf = '';
  for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
    buf += piece;
    for (let cut; (cut = buf.indexOf('\n\n')) >= 0; buf = buf.slice(cut + 2)) {
      const [, event, data] = /^event: (\w+)\ndata: (.*)$/.exec(buf.slice(0, cut));
      events.push([event, JSON.parse(data)]);
      seen(events.at(-1));
    }
  }
  return { status: res.status, events, lines: events.filter((e) => e[0] === 'line').map((e) => e[1]), last: events.at(-1) };
}

test('LINE-01: reads an unfinished reply at any point; only finished sentences count', () => {
  const full = { found: true, question: 'What does "text": mean?', text: 'It is 3.5% \\ "now".\nCafé 🎯 next? Yes', covered: ['a'], why: 'x' };
  const json = JSON.stringify(full).replace('é', '\\u00e9');
  for (let i = 0; i <= json.length; i += 1) {
    const f = fieldsSoFar(json.slice(0, i));
    if (f.text) assert.ok(full.text.startsWith(f.text.value.replace(/[\uD800-\uDBFF]$/, '')), `cut at ${i}`);
    if (f.question?.closed) assert.equal(f.question.value, full.question);
  }
  assert.deepEqual(fieldsSoFar(json).text, { value: full.text, closed: true });
  assert.deepEqual(fieldsSoFar(''), {});
  assert.deepEqual(fieldsSoFar('not json'), {});
  assert.equal(wholeSentences('Start with the top 3.5'), '');
  assert.equal(wholeSentences('Your ACoS is 3.5% now. Then we'), 'Your ACoS is 3.5% now.');
  assert.equal(wholeSentences('Pick one, e.g. the kettle, and go. Does'), 'Pick one, e.g. the kettle, and go.');
  assert.equal(wholeSentences('Is that fair?'), '', 'not sure it is finished until something follows');
  assert.equal(wholeSentences('Is that fair', true), 'Is that fair');
  assert.equal(wholeSentences('はい。次は'), 'はい。');
});

test('LINE-02: the first sentence is out while Claude is still writing the second; the finished reply is the same as without streaming', async () => {
  const fields = { question: 'What would it cost?', text: 'The audit is 400 dollars. It takes one week. Shall we start Monday?' };
  let release; const firstSeen = new Promise((r) => { release = r; });
  replies = [{ fields, pause: async (soFar) => { if (soFar.includes('takes')) await firstSeen; } }]; // the model waits until the panel has the first sentence
  const r = await press({ action: 'answer' }, { seen: ([event]) => { if (event === 'line') release(); } });
  assert.deepEqual(r.lines, [
    { text: 'The audit is 400 dollars.', question: fields.question },
    { text: 'The audit is 400 dollars. It takes one week.', question: fields.question },
    { text: fields.text, question: fields.question },
  ]);
  assert.equal(r.last[0], 'done');
  replies = [{ fields }]; asked = [];
  const plain = await press({ action: 'answer' }, { accept: null });
  assert.equal(plain.status, 200);
  assert.deepEqual(r.last[1], plain.body, 'an extension from before this gets the same reply as JSON');
  assert.ok(!asked[0].stream);
  assert.equal((await db.collection('meetings').doc('m1').collection('aiAssist').get()).size, 2, 'both presses are saved');
});

test('LINE-03: a question that repeats an earlier one never reaches the screen; a line on the screen is never swapped', async () => {
  const previous = [{ action: 'next', text: 'How many invoices do you send each month?' }];
  replies = [{ fields: { text: 'How many invoices do you send every month? Roughly.' } }, { fields: { text: 'Who signs off on the budget? Is it you?' } }];
  const r = await press({ action: 'next', previous });
  assert.equal(asked.length, 2);
  assert.deepEqual(r.lines.map((l) => l.text), ['Who signs off on the budget?', 'Who signs off on the budget? Is it you?']);
  assert.equal(r.last[1].text, 'Who signs off on the budget? Is it you?');
  assert.ok(!('question' in r.lines[0]), 'only A quotes the client');

  asked = []; replies = [{ fields: { text: 'Kettles sell best in winter. How many invoices do you send each month?' } }];
  const kept = await press({ action: 'next', previous });
  assert.equal(asked.length, 1, 'its first sentence was new and is being read aloud');
  assert.equal(kept.last[1].text, 'Kettles sell best in winter. How many invoices do you send each month?');
});

test('LINE-04: "no open question" waits for the whole reply; errors keep their status before the first sentence and arrive as an event after it', async () => {
  replies = [{ fields: { found: false, text: 'They have not asked anything. Try Q.' } }];
  const none = await press({ action: 'answer' });
  assert.deepEqual(none.events.map((e) => e[0]), ['done']);
  assert.equal(none.last[1].found, false);

  replies = [{ status: 529 }];
  const busy = await press({ action: 'close' });
  assert.equal(busy.status, 503);
  assert.equal(busy.body.error, 'ai_busy');

  replies = [{ stop: 'max_tokens', json: '{"found":true,"question":"","text":"We can start Monday. Then I would' }];
  const cut = await press({ action: 'close' });
  assert.deepEqual(cut.events.map((e) => e[0]), ['line', 'error']);
  assert.equal(cut.last[1].code, 'ai_cut_off');

  const refused = await press({ action: 'nonsense' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'invalid_request');
});
