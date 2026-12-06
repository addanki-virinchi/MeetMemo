// Version 3 Cards tab (MeetMemo-v3-Cards-spec.md): ranking, the substance gate, merging the two
// background passes, the spoken line written once, and what is saved. Runs against the in-memory
// Firestore fake and a scripted fake Anthropic client. No credentials or network. Run: npm test.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { createAiRouter } from '../src/routes/aiRouter.js';
import { createContextDocsRouter } from '../src/routes/contextDocsRouter.js';
import { errorHandler, notFound } from '../src/middleware/error.js';
import { createFakeFirestore, FieldValue, FieldPath } from './fakeFirestore.js';
import { POINTS, pointsFor, rankCards, personWarning, followUpAsk, isPriceQuestion, substantiveClientLines } from '../src/ai/cards.js';

// ---- scripted provider: one handler per request kind ----
const calls = [];
let script;
const kindOf = (params) => {
  const last = params.messages[0].content.at(-1).text;
  if (/Answer pass/.test(last)) return 'answer';
  if (/Ask pass/.test(last)) return 'ask';
  if (/tapped a card/.test(last)) return 'open';
  return 'person';
};
const anthropic = {
  messages: {
    async parse(params) {
      const kind = kindOf(params);
      calls.push({ kind, params });
      const fn = script[kind];
      if (!fn) throw new Error(`unexpected ${kind} call`);
      return { stop_reason: 'end_turn', parsed_output: fn(params), usage: { input_tokens: 1000, output_tokens: 100 } };
    },
  },
};

let server; let base; let db;
let clock = Date.UTC(2026, 11, 4, 15, 0);
before(async () => {
  db = createFakeFirestore();
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use((req, res, next) => { req.user = { uid: req.get('x-test-uid'), name: req.get('x-test-name') || null }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({ db, FieldValue, FieldPath, anthropic, model: 'claude-haiku-5-5', questionsPerWindow: 1000, livePerWindow: 1000, assistPerWindow: 1000, cardsPerWindow: 1000, now: () => clock }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath }));
  app.use('/v1/context-docs', createContextDocsRouter({ db, FieldValue, anthropic, model: 'claude-haiku-5-5', uploadsPerWindow: 1000 }));
  app.use(notFound);
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { calls.length = 0; script = {}; });

async function call(uid, method, path, body, { name } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'x-test-uid': uid, ...(name ? { 'x-test-name': name } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const T0 = Date.UTC(2026, 11, 4, 15, 0);
const at = (m, s = 0) => T0 + m * 60_000 + s * 1000;
async function meeting(uid) {
  const r = await call(uid, 'POST', '/v1/meetings', { title: 'Upwork client call', platform: 'upwork', segmentIdScheme: 2 });
  return r.body.id;
}
const R = 'Radu Pop';
const M = 'Munirah';
// Lines sent as "client lines" (the tab's newest captions); ids are segment ids.
const L = (id, speaker, text, ts) => ({ id, speaker, text, ts });
const SMALL = [
  L('s1', M, 'Can you hear me now?', at(0, 0)),
  L('s2', R, 'Perfect, yes.', at(0, 5)),
  L('s3', M, "Hi Radu, how's it going?", at(0, 10)),
];
const SUBSTANCE = [
  ...SMALL,
  L('s4', M, "We're kind of starting to get disheartened with the whole listing because we don't know what's going wrong", at(1, 0)),
  L('s5', M, "The requester review campaign has been on for a couple weeks and we've had no luck whatsoever", at(1, 20)),
  L('s6', M, "It says 354 impressions but that's from November 27th to December 3rd", at(3, 0)),
];
const labelOf = (params, id) => {
  const t = params.messages[0].content.map((b) => b.text).join('\n');
  const row = t.split('\n').find((r) => r.includes(SUBSTANCE.concat(MORE).find((l) => l.id === id)?.text.slice(0, 30)));
  return row?.match(/^\[(L\d+)/)?.[1];
};
const MORE = [
  L('s7', R, 'Roughly how many orders are you getting each week right now?', at(4, 0)),
  L('s8', M, "We're really on the low end, we're not even at $4,000 a month. So I don't know if you're still optimistic.", at(4, 20)),
];
const pass = (uid, id, lines, extra = {}) => call(uid, 'POST', `/v1/meetings/${id}/ai/cards/pass`, { lines, accountName: R, ...extra });

// ------------------------------------------------------------------ ranking (pure)

test('CARDS-01: fixed points, recent bonus, ties go to the newer card; a worry said three times reaches 100', () => {
  const now = at(10);
  assert.equal(pointsFor({ kind: 'answer', type: 'client_question', lastAt: at(1) }, now), POINTS.client_question);
  assert.equal(pointsFor({ kind: 'answer', type: 'worry', mentions: 1, lastAt: at(1) }, now), 60);
  assert.equal(pointsFor({ kind: 'answer', type: 'worry', mentions: 3, lastAt: at(1) }, now), 100, 'three mentions: 40 + 3 x 20');
  assert.equal(pointsFor({ kind: 'answer', type: 'number', lastAt: at(9) }, now), 60, '50 + 10 for the last two minutes');
  assert.equal(pointsFor({ kind: 'answer', type: 'unanswered', lastAt: at(1) }, now), 45);
  assert.equal(pointsFor({ kind: 'answer', type: 'promise', lastAt: at(1) }, now), 30);
  assert.equal(pointsFor({ kind: 'ask', best: true, lastAt: at(1) }, now), 70);
  assert.equal(pointsFor({ kind: 'ask', best: false, lastAt: at(1) }, now), 20);

  const ranked = rankCards([
    { id: 'a', kind: 'answer', type: 'client_question', status: 'open', lastAt: at(2) },
    { id: 'b', kind: 'answer', type: 'worry', mentions: 3, status: 'open', lastAt: at(5) },
    { id: 'c', kind: 'ask', best: true, status: 'open', lastAt: at(3) },
    { id: 'd', kind: 'answer', type: 'number', status: 'closed', lastAt: at(4) },
    { id: 'e', kind: 'answer', type: 'promise', status: 'open', dismissed: true, lastAt: at(4) },
  ], now);
  assert.deepEqual(ranked.map((c) => c.id), ['b', 'a', 'c'], '100 vs 100: the newer worry wins; closed and dismissed are not shown');
  assert.deepEqual(ranked.map((c) => c.rank), [1, 2, 3]);
});

test('CARDS-02: helpers: price questions, substance, the wrong-person warning, the follow-up question', () => {
  assert.ok(isPriceQuestion('How much would the audit cost?'));
  assert.ok(!isPriceQuestion('What would you need, and how long does it take?'));
  assert.equal(substantiveClientLines(SMALL, new Set([R])).length, 0, 'small talk never counts');
  assert.equal(substantiveClientLines(SUBSTANCE, new Set([R])).length, 3);
  assert.equal(personWarning('Munirah Khan', ['Munirah']), null);
  assert.match(personWarning('Sarah Lee', ['Munirah']), /prepared for Sarah Lee, but Munirah is on this call/);
  assert.equal(personWarning(null, ['Munirah']), null);
  const ranked = [{ id: 'q', kind: 'ask', question: 'How many units a month?' }];
  assert.deepEqual(followUpAsk({ id: 'w', kind: 'answer', type: 'worry' }, ranked, { priceAsked: false }), { id: 'q', question: 'How many units a month?' });
  assert.equal(followUpAsk({ id: 'w', kind: 'answer', type: 'client_question' }, ranked, { priceAsked: true }), null, 'left off after a price question');
  assert.equal(followUpAsk({ id: 'u', kind: 'answer', type: 'unanswered' }, ranked, { priceAsked: false }), null);
});

// ------------------------------------------------------------------ passes (route)

test('CARDS-03: no model call and no cards until the client has said three things of substance', async () => {
  const id = await meeting('U1');
  const r = await pass('U1', id, SMALL);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.cards, []);
  assert.equal(r.body.gateOpen, false);
  assert.equal(calls.length, 0, 'greetings never cost a model call');

  // Three substantive lines locally, but the model counts fewer: still no cards.
  script.answer = () => ({ substantive_client_lines: 2, price_question: false, cards: [] });
  const r2 = await pass('U1', id, SUBSTANCE);
  assert.equal(r2.body.gateOpen, false);
  assert.deepEqual(r2.body.cards, []);
  assert.deepEqual(calls.map((c) => c.kind), ['answer']);
});

test('CARDS-04: answer + ask passes make ranked cards; high effort; whole transcript; stored and listed', async () => {
  const id = await meeting('U1');
  script.answer = (p) => ({
    substantive_client_lines: 3, price_question: false,
    cards: [
      { ref: null, type: 'worry', key: "Disheartened, can't see what's wrong.", mentions: 1, source_ids: [labelOf(p, 's4')], addressed: false },
      { ref: null, type: 'number', key: '354 impressions in a week', mentions: 1, source_ids: [labelOf(p, 's6')], addressed: false },
      { ref: null, type: 'promise', key: 'Invented without a source', mentions: 1, source_ids: ['L99'], addressed: false },
    ],
  });
  script.ask = (p) => ({
    asks: [
      { ref: null, question: 'How did the 36 ratings come in?', key: 'How did the 36 ratings come in?', source_ids: [labelOf(p, 's5')], ten_seconds: true, tests_theory: true, client_words: true, not_asked: true, best: true },
      { ref: null, question: 'Where exactly do buyers drop off?', key: 'Where do they drop off?', source_ids: [labelOf(p, 's5')], ten_seconds: false, tests_theory: true, client_words: true, not_asked: true, best: false },
      { ref: null, question: 'How many units go out a month?', key: 'Units a month?', source_ids: [labelOf(p, 's6')], ten_seconds: true, tests_theory: true, client_words: false, not_asked: true, best: true },
    ],
  });
  const r = await pass('U1', id, SUBSTANCE);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.gateOpen, true);
  assert.deepEqual(calls.map((c) => c.kind).sort(), ['answer', 'ask'], 'the gate opening runs the first ask pass at once');
  for (const c of calls) {
    assert.equal(c.params.output_config.effort, 'high');
    assert.equal(c.params.model, 'claude-haiku-5-5');
    const text = c.params.messages[0].content.map((b) => b.text).join('\n');
    assert.match(text, /Can you hear me now\?/, 'the whole transcript, from the first line');
    assert.match(text, /Radu Pop \(user\)/, "the user's lines are marked");
    assert.match(text, /<context_documents>\n\(none uploaded\)/, 'works with no documents loaded');
  }
  const cards = r.body.cards;
  assert.deepEqual(cards.map((c) => c.text), ['How did the 36 ratings come in?', "Disheartened, can't see what's wrong", '354 impressions in a week', 'Units a month?']);
  assert.deepEqual(cards.map((c) => c.points), [80, 70, 60, 30], 'every card is from the last two minutes (+10)');
  assert.ok(!cards.some((c) => /drop off/.test(c.text)), 'an ask that fails the ten-second test is hidden');
  assert.ok(!cards.some((c) => /Invented/.test(c.text)), 'a card with no real source line is dropped');
  assert.equal(cards.filter((c) => c.best).length, 1, 'only an ask passing all four tests can be best');

  const list = await call('U1', 'GET', `/v1/meetings/${id}/ai/cards`);
  assert.equal(list.body.cards.length, 4);
  assert.equal(list.body.all.length, 5, 'the hidden ask is saved too');
  const worry = list.body.all.find((c) => c.type === 'worry');
  assert.deepEqual(worry.sources, ['s4']);
  assert.equal(worry.rank, 2);
  assert.ok(worry.createdAt && worry.firstAt === at(1, 0));
  assert.equal((await call('U2', 'GET', `/v1/meetings/${id}/ai/cards`)).status, 404, "another account's meeting");
  assert.equal((await pass('U2', id, SUBSTANCE)).status, 404);
});

test('CARDS-05: an addressed card closes; raised again it reopens with a higher count; asks run at most once a minute', async () => {
  const id = await meeting('U1');
  let worryRef = null;
  script.answer = (p) => ({ substantive_client_lines: 3, price_question: false, cards: [{ ref: worryRef, type: 'worry', key: 'Still optimistic?', mentions: 1, source_ids: [labelOf(p, 's4')], addressed: false }] });
  script.ask = () => ({ asks: [] });
  const r1 = await pass('U1', id, SUBSTANCE);
  const wid = r1.body.cards[0].id;

  // The user answered it: closed.
  clock += 10_000;
  script.answer = (p) => {
    worryRef = p.messages[0].content.map((b) => b.text).join('\n').match(/<card ref="(C\d+)"/)[1];
    return { substantive_client_lines: 4, price_question: false, cards: [{ ref: worryRef, type: 'worry', key: 'Still optimistic?', mentions: 1, source_ids: [labelOf(p, 's4')], addressed: true }] };
  };
  const r2 = await pass('U1', id, [...SUBSTANCE, L('s7', M, 'Okay that makes sense to me now honestly', at(3, 30))]);
  assert.deepEqual(r2.body.cards, []);
  assert.deepEqual(calls.filter((c) => c.kind === 'ask').length, 1, 'no second ask pass within a minute');

  // Raised again later: reopens with the higher count (and the same card).
  clock += 10_000;
  script.answer = (p) => {
    const ref = p.messages[0].content.map((b) => b.text).join('\n').match(/<card ref="(C\d+)"[^>]*status=closed/)[1];
    return { substantive_client_lines: 5, price_question: false, cards: [{ ref, type: 'worry', key: 'Still optimistic?', mentions: 2, source_ids: [labelOf(p, 's4'), labelOf(p, 's8')], addressed: false }] };
  };
  const r3 = await pass('U1', id, [...SUBSTANCE, ...MORE]);
  assert.equal(r3.body.cards.length, 1);
  assert.equal(r3.body.cards[0].id, wid, 'same card');
  assert.equal(r3.body.cards[0].mentions, 2);
  assert.equal(r3.body.cards[0].status, 'open');
  assert.ok(r3.body.cards[0].reopenedAt);

  clock += 61_000;
  script.answer = () => ({ substantive_client_lines: 5, price_question: false, cards: [] });
  const r4 = await pass('U1', id, [...SUBSTANCE, ...MORE]);
  assert.equal(r4.status, 200, JSON.stringify(r4.body));
  assert.equal(r4.body.cards.length, 1, 'a card the pass does not mention stays as it is');
  assert.equal(calls.filter((c) => c.kind === 'ask').length, 2, 'the ask pass is due again after a minute');
});

test('CARDS-06: tapping writes the spoken line once: bridge + substance, then the top Ask question; never for a price question', async () => {
  const id = await meeting('U1');
  script.answer = (p) => ({
    substantive_client_lines: 3, price_question: false,
    cards: [
      { ref: null, type: 'worry', key: 'Still optimistic?', mentions: 1, source_ids: [labelOf(p, 's4')], addressed: false },
      { ref: null, type: 'client_question', key: 'How much would an audit cost?', mentions: 1, source_ids: [labelOf(p, 's6')], addressed: false },
    ],
  });
  script.ask = (p) => ({ asks: [{ ref: null, question: 'How did the 36 ratings come in?', key: '36 ratings: how?', source_ids: [labelOf(p, 's5')], ten_seconds: true, tests_theory: true, client_words: true, not_asked: true, best: true }] });
  const r = await pass('U1', id, SUBSTANCE);
  const worry = r.body.cards.find((c) => c.type === 'worry');
  const price = r.body.cards.find((c) => c.type === 'client_question');
  const ask = r.body.cards.find((c) => c.kind === 'ask');

  calls.length = 0;
  script.open = (p) => {
    assert.equal(p.output_config.effort, 'low');
    assert.match(p.messages[0].content.map((b) => b.text).join('\n'), /The client's latest words: \[L\d+\]/);
    return { say: "That's frustrating after all the optimization you've done. 4.7 stars tells me buyers like the product." };
  };
  const o1 = await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/${worry.id}/open`, { lines: SUBSTANCE, accountName: R });
  assert.equal(o1.status, 200, JSON.stringify(o1.body));
  assert.match(o1.body.card.spoken.say, /^That's frustrating/);
  assert.equal(o1.body.card.spoken.ask, 'How did the 36 ratings come in?');
  assert.equal(o1.body.card.opened, true);
  assert.equal(o1.body.card.seen, true);

  script.open = () => ({ say: 'Something different' });
  const o2 = await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/${worry.id}/open`, {});
  assert.deepEqual(o2.body.card.spoken, o1.body.card.spoken, 'written once; after that the card never changes');
  assert.equal(calls.filter((c) => c.kind === 'open').length, 1);

  script.open = () => ({ say: "The audit is a flat fee, and you get the fix list by Tuesday." });
  const o3 = await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/${price.id}/open`, { lines: SUBSTANCE, accountName: R });
  assert.equal(o3.body.card.spoken.ask, null, 'the question is left off when the client asked about price');

  calls.length = 0;
  const o4 = await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/${ask.id}/open`, {});
  assert.equal(o4.body.card.spoken.say, 'How did the 36 ratings come in?');
  assert.equal(calls.length, 0, 'an Ask card is the question itself: no model call');

  // An opened card never changes, whatever later passes return.
  script.answer = (p) => {
    const ref = p.messages[0].content.map((b) => b.text).join('\n').match(/<card ref="(C\d+)" kind="answer\/worry"/)[1];
    return { substantive_client_lines: 4, price_question: false, cards: [{ ref, type: 'worry', key: 'Changed words', mentions: 3, source_ids: [labelOf(p, 's4')], addressed: true }] };
  };
  clock += 5000;
  await pass('U1', id, SUBSTANCE);
  const all = (await call('U1', 'GET', `/v1/meetings/${id}/ai/cards`)).body.all;
  const w = all.find((c) => c.id === worry.id);
  assert.equal(w.text, 'Still optimistic?');
  assert.equal(w.status, 'open');
  assert.equal(w.mentions, 1);
  assert.equal((await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/knotacard1/open`, {})).status, 404);
});

test('CARDS-07: dismiss and seen are saved; the export lists every card with its state; delete removes them', async () => {
  const id = await meeting('U1');
  script.answer = (p) => ({ substantive_client_lines: 3, price_question: false, cards: [
    { ref: null, type: 'number', key: '354 impressions', mentions: 1, source_ids: [labelOf(p, 's6')], addressed: false },
    { ref: null, type: 'worry', key: 'Disheartened', mentions: 1, source_ids: [labelOf(p, 's4')], addressed: false },
  ] });
  script.ask = () => ({ asks: [] });
  const r = await pass('U1', id, SUBSTANCE);
  const [a, b] = r.body.cards;
  assert.equal((await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/seen`, { ids: [a.id] })).body.updated, 1);
  await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/${b.id}/dismiss`);
  const g = await call('U1', 'GET', `/v1/meetings/${id}/ai/cards`);
  assert.deepEqual(g.body.cards.map((c) => c.id), [a.id], 'a dismissed card is gone from the list');
  const byId = Object.fromEntries(g.body.all.map((c) => [c.id, c]));
  assert.equal(byId[a.id].seen, true);
  assert.ok(byId[a.id].seenAt);
  assert.equal(byId[b.id].dismissed, true);
  assert.equal(byId[b.id].seen, false, 'dismissed without being seen');
  assert.equal((await call('U2', 'POST', `/v1/meetings/${id}/ai/cards/${a.id}/dismiss`)).status, 404);

  await call('U1', 'DELETE', `/v1/meetings/${id}`);
  assert.ok(![...db.store.keys()].some((k) => k.startsWith(`meetings/${id}/`)), 'cards are deleted with the meeting');
});

test('CARDS-08: documents name a different person: one warning line; the same person: none', async () => {
  await call('U3', 'POST', '/v1/context-docs', { name: 'prep.txt', mimeType: 'text/plain', size: 40, text: 'Interview prep for Sarah Lee at Glow Labs.' });
  const id = await meeting('U3');
  script.person = () => ({ person: 'Sarah Lee' });
  const r = await pass('U3', id, SMALL);
  assert.match(r.body.warning, /prepared for Sarah Lee, but Munirah is on this call/);
  assert.deepEqual(calls.map((c) => c.kind), ['person']);
  calls.length = 0;
  await pass('U3', id, SMALL);
  assert.equal(calls.length, 0, 'asked once per document set');

  const id2 = await meeting('U3');
  script.person = () => ({ person: 'Munirah Khan' });
  // A new meeting asks again (state is per meeting).
  const r2 = await pass('U3', id2, SMALL);
  assert.equal(r2.body.warning, null);
});
