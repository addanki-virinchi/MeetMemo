// Shared meeting context for the Claude tab and the Cards passes (src/ai/context.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createFakeFirestore, FieldPath, FieldValue } from './fakeFirestore.js';
import { createAiRouter } from '../src/routes/aiRouter.js';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { errorHandler, notFound } from '../src/middleware/error.js';
import { fitTranscript, isKeyLine, createSegmentCache, CONTEXT_PRIORITY, condensedNote } from '../src/ai/context.js';
import { transcriptBlock, buildPassRequest, CARDS_SYSTEM, STABLE_CHUNK } from '../src/ai/cards.js';
import { buildAssistRequest, buildDocsBlock } from '../src/ai/assist.js';

const T0 = Date.UTC(2026, 11, 10, 15, 0);
const line = (i, speaker, text) => ({ id: `m2_${String(i).padStart(5, '0')}`, speaker, ts: T0 + i * 4000, text });

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf'];
// A long call: routine chatter, with a few facts early on that must survive.
function longCall(n = 3000) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    if (i === 10) out.push(line(i, 'Dana', 'Our budget for this is 45,000 dollars for the whole year.'));
    else if (i === 20) out.push(line(i, 'Dana', "I'm worried the migration will break our invoicing during peak season."));
    else if (i === 30) out.push(line(i, 'Sam', "I'll send you the security questionnaire by Friday."));
    else out.push(line(i, i % 2 ? 'Sam' : 'Dana', `okay so we were just going over the general flow of things here, part ${WORDS[i % WORDS.length]}`));
  }
  return out;
}

test('CONTEXT-01: a short call is sent whole; a long one keeps the recent part word for word and the earlier key facts', () => {
  const short = longCall(50);
  const s = fitTranscript(short, { self: new Set(['Sam']), maxChars: 1e6 });
  assert.equal(s.lines.length, 50);
  assert.equal(s.condensed, 0);

  const call = longCall(3000);
  const f = fitTranscript(call, { self: new Set(['Sam']), maxChars: 60_000, recentChars: 40_000 });
  assert.ok(f.condensed > 0, 'routine earlier lines are left out');
  assert.ok(f.lines.length < call.length);
  const texts = f.lines.map((l) => l.text);
  assert.ok(texts.some((t) => t.includes('45,000 dollars')), 'an early number survives');
  assert.ok(texts.some((t) => t.includes('worried the migration')), 'an early concern survives');
  assert.ok(texts.some((t) => t.includes('security questionnaire')), "the user's early commitment survives");
  // The recent part is complete and in order.
  const tail = call.slice(f.recentFrom);
  assert.deepEqual(f.lines.slice(-tail.length), tail);
  // Kept lines are the original objects (nothing rewritten or invented), oldest first.
  for (let k = 1; k < f.keptIndex.length; k += 1) assert.ok(f.keptIndex[k] > f.keptIndex[k - 1]);
  assert.ok(f.lines.every((l, k) => l === call[f.keptIndex[k]]));
  assert.equal(isKeyLine({ text: 'yes' }, false), false);
  assert.match(condensedNote(3), /3 routine lines/);
});

test('CONTEXT-02: Cards labels stay the same on a condensed call, and the older chunks go in a cached block', () => {
  const call = longCall(1500);
  const a = transcriptBlock(call, { names: ['Sam'], maxChars: 60_000, recentChars: 40_000 });
  assert.ok(a.condensed > 0);
  assert.match(a.text, /routine lines from earlier in the call are left out/);
  // The early budget line keeps its own label (L11), so a card's sources map back correctly.
  assert.equal(a.labelToSegment.get('L11'), call[10].id);
  assert.match(a.text, /\[L11 [^\]]+\] Dana: Our budget for this is 45,000/);
  // Not condensed: complete chunks of lines form the first part; one more line leaves it unchanged
  // (a prompt cache hit) and only the newest part differs.
  const full = longCall(1550);
  const c = transcriptBlock(full, { names: ['Sam'] });
  assert.equal(c.condensed, 0);
  assert.equal(c.parts.length, 2);
  assert.equal(c.parts.join('\n'), c.text, 'the two parts are exactly the transcript');
  const b = transcriptBlock([...full, line(1550, 'Dana', 'One more thing about the 45,000 budget')], { names: ['Sam'] });
  assert.equal(b.parts[0], c.parts[0]);
  assert.notEqual(b.parts[1], c.parts[1]);
  const lastStableLabel = (t) => [...t.matchAll(/\[L(\d+) /g)].at(-1)[1];
  assert.equal(Number(lastStableLabel(c.parts[0])), Math.floor(1550 / STABLE_CHUNK) * STABLE_CHUNK);
  const req = buildPassRequest({ pass: 'answer', model: 'm', docsBlock: buildDocsBlock([]), transcript: b, cardsBlock: { text: '<current_cards>\n(none yet)\n</current_cards>' }, asked: '' });
  const content = req.messages[0].content;
  assert.deepEqual(content[0].cache_control, { type: 'ephemeral' }, 'documents cached');
  assert.deepEqual(content[1].cache_control, { type: 'ephemeral' }, 'older transcript chunks cached');
  assert.equal(content.filter((c) => c.cache_control).length, 2);
  // A call shorter than one chunk is a single block, as before.
  const small = transcriptBlock(longCall(40), { names: ['Sam'] });
  assert.deepEqual(small.parts, [small.text]);
});

test('CONTEXT-03: both workflows follow the same context priority', () => {
  assert.match(CONTEXT_PRIORITY, /1\. The live meeting transcript/);
  assert.match(CONTEXT_PRIORITY, /3\. Screenshots/);
  assert.match(CONTEXT_PRIORITY, /Never invent customer facts/);
  assert.ok(CARDS_SYSTEM.includes(CONTEXT_PRIORITY), 'Cards');
  const r = buildAssistRequest({ action: 'answer', model: 'm', docsBlock: buildDocsBlock([]), lines: longCall(3000), meeting: {}, userNames: ['Sam'] });
  assert.match(r.system[0].text, /transcript wins over the documents/);
  assert.match(r.system[0].text, /type="screenshot"/);
  const transcript = r.messages[0].content.find((b) => b.text.startsWith('<transcript>')).text;
  assert.match(transcript, /45,000 dollars/, 'the Claude tab sees the start of a long call');
  assert.ok(transcript.includes(longCall(3000).at(-1).text), '... and its newest line');
  assert.match(transcript, /routine lines from earlier/);
});

test('CONTEXT-04: the segment cache reads a meeting once, then only its newest minutes', async () => {
  const db = createFakeFirestore();
  const ref = db.collection('meetings').doc('mt1');
  const seed = longCall(2500);
  for (const l of seed) await ref.collection('segments').doc(l.id).set({ speaker: l.speaker, ts: l.ts, text: l.text });
  let clock = T0;
  const cache = createSegmentCache({ FieldPath, now: () => clock });
  const docsRead = () => db.stats.queries.length;
  const first = await cache.load(ref);
  assert.equal(first.length, 2500);
  const q1 = docsRead();
  assert.equal(q1, 3, 'paged: three pages of 1000');

  // Two new lines and a revised newest caption: one query, from just before the newest minutes.
  await ref.collection('segments').doc(seed[2499].id).set({ speaker: 'Dana', ts: seed[2499].ts, text: 'revised caption' });
  for (const l of [line(2500, 'Dana', 'new one'), line(2501, 'Sam', 'new two')]) await ref.collection('segments').doc(l.id).set({ speaker: l.speaker, ts: l.ts, text: l.text });
  const second = await cache.load(ref);
  assert.equal(second.length, 2502);
  assert.equal(second.find((l) => l.id === seed[2499].id).text, 'revised caption');
  assert.equal(docsRead() - q1, 1, 'one small query');
  const after = db.stats.queries.at(-1).after;
  assert.ok(after && after[0] >= seed[2499].ts - 2 * 60_000 - 4000, 'starts within the newest two minutes');

  // After the TTL: read in full again (late uploads, edits and deletions are picked up).
  await ref.collection('segments').doc(seed[0].id).delete();
  clock += 11 * 60_000;
  const third = await cache.load(ref);
  assert.equal(third.length, 2501);
});

test('CONTEXT-05: the Claude tab and Cards have separate server defaults (Opus 5.6 medium / Haiku 5.5 medium)', async () => {
  const calls = [];
  const anthropic = { messages: { async parse(params) { calls.push(params); return { stop_reason: 'end_turn', parsed_output: { found: true, question: 'q', text: 'Answer.' }, usage: {} }; } } };
  const db = createFakeFirestore();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { uid: 'U1', name: null }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({
    db, FieldValue, FieldPath, anthropic, model: 'claude-haiku-5-5', assistPerWindow: 1000,
    assistModel: 'claude-opus-5-6', assistOptions: { defaultEffort: 'medium' },
    cardsModel: 'claude-haiku-5-5', cardsOptions: { defaultEffort: 'medium' },
  }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath }));
  app.use(notFound);
  app.use(errorHandler);
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (path, body) => (await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  try {
    const { id } = await post('/v1/meetings', { title: 'Call', platform: 'googlemeet', segmentIdScheme: 2 });
    const r = await post(`/v1/meetings/${id}/ai/assist`, { action: 'answer' });
    assert.equal(r.model, 'claude-opus-5-6');
    assert.equal(r.effort, 'medium');
    assert.equal(calls[0].model, 'claude-opus-5-6');
    assert.equal(calls[0].output_config.effort, 'medium');
    const picked = await post(`/v1/meetings/${id}/ai/assist`, { action: 'answer', model: 'claude-haiku-5-5', effort: 'low' });
    assert.equal(picked.model, 'claude-haiku-5-5', "the user's own choice wins");
    assert.equal(calls[1].output_config.effort, 'low');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
