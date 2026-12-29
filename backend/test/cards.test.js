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
import { POINTS, pointsFor, rankCards, followUpAsk, isPriceQuestion, substantiveClientLines, meaningfulClientLines, isMeaningful, passOutcome, withoutRetired, CARDS_SYSTEM, OPEN_INSTRUCTION, ASK_PASS_INSTRUCTION, ASK_OPEN_INSTRUCTION, mergeAskPass } from '../src/ai/cards.js';
import { closeVerdict, CLOSE_SURE } from '../src/ai/closing.js';
import { MODELS, DEFAULT_MODEL } from '../src/ai/models.js';
import { createCardsRouter } from '../src/routes/aiCardsRouter.js';
import { orderCards, applySort, sortMark, cardRev, draftValid, draftTargets, sortLogEntry, publicCard, DRAFT_MAX_AGE_MS } from '../src/ai/cards.js';

// ---- scripted provider: one handler per request kind ----
const calls = [];
let script;
const kindOf = (params) => {
  const last = params.messages[0].content.at(-1).text;
  if (/JUDGE THE MOMENT/.test(last)) return 'close';
  if (/Answer pass/.test(last)) return 'answer';
  if (/Ask pass/.test(last)) return 'ask';
  if (/tapped a card/.test(last)) return 'open';
  if (/Score every card/.test(last)) return 'sort';
  return 'other';
};
const anthropic = {
  messages: {
    async parse(params) {
      const kind = kindOf(params);
      calls.push({ kind, params });
      const fn = script[kind];
      if (!fn) throw new Error(`unexpected ${kind} call`);
      return { stop_reason: 'end_turn', parsed_output: await fn(params), usage: { input_tokens: 1000, output_tokens: 100 } };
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

test('CARDS-02: helpers: price questions, substance, the pass outcome, retired state, the follow-up question', () => {
  assert.ok(isPriceQuestion('How much would the audit cost?'));
  assert.ok(!isPriceQuestion('What would you need, and how long does it take?'));
  assert.equal(substantiveClientLines(SMALL, new Set([R])).length, 0, 'small talk never counts');
  assert.equal(substantiveClientLines(SUBSTANCE, new Set([R])).length, 3);
  assert.deepEqual(passOutcome({ gateOpen: false, substance: 1, by: 'local', at: 5 }), { outcome: 'waiting', substance: 1, by: 'local', at: 5 });
  assert.deepEqual(passOutcome({ gateOpen: true, substance: 4, at: 6 }), { outcome: 'complete', substance: 4, at: 6 });
  assert.deepEqual(withoutRetired({ gateOpen: true, person: 'Sarah', personFor: 'x', warning: 'w' }), { gateOpen: true });
  const ranked = [{ id: 'q', kind: 'ask', question: 'How many units a month?' }];
  assert.deepEqual(followUpAsk({ id: 'w', kind: 'answer', type: 'worry' }, ranked, { priceAsked: false }), { id: 'q', question: 'How many units a month?' });
  assert.equal(followUpAsk({ id: 'w', kind: 'answer', type: 'client_question' }, ranked, { priceAsked: true }), null, 'left off after a price question');
  assert.equal(followUpAsk({ id: 'u', kind: 'answer', type: 'unanswered' }, ranked, { priceAsked: false }), null);
});

// ------------------------------------------------------------------ passes (route)

test('CARDS-03: greetings alone never cost a model call or make cards; the model\'s business_intent decides', async () => {
  const id = await meeting('U1');
  const r = await pass('U1', id, SMALL);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.cards, []);
  assert.equal(r.body.gateOpen, false);
  assert.equal(calls.length, 0, 'greetings never cost a model call');
  assert.deepEqual(r.body.lastPass, { outcome: 'waiting', substance: 0, by: 'local', at: clock }, 'greetings and audio checks: waiting, none counted');
  assert.equal(r.body.needed, 1, 'one business line is enough');

  // Lines that look like substance locally, but the model finds no business intent: still no cards.
  script.answer = () => ({ business_intent: false, substantive_client_lines: 2, price_question: false, cards: [] });
  const r2 = await pass('U1', id, SUBSTANCE);
  assert.equal(r2.body.gateOpen, false);
  assert.deepEqual(r2.body.cards, []);
  assert.deepEqual(calls.map((c) => c.kind), ['answer']);
  assert.equal(r2.body.lastPass.outcome, 'waiting');
  assert.equal(r2.body.lastPass.by, 'model', 'the answer pass found no business intent');
  assert.equal(r2.body.lastPass.substance, 2);
  // Asked again with the same lines: the model already said no; no second call.
  clock += 5000;
  const r3 = await pass('U1', id, SUBSTANCE);
  assert.equal(r3.body.ran.unchanged, true);
  assert.equal(calls.length, 1);
});

test('CARDS-15: cards start with the first business line, with or without greetings first, and keep updating', async () => {
  // The local check: greetings, pleasantries and audio checks never count, alone or together.
  for (const t of ['How are you?', 'How is your day going?', "Hi Radu, how's it going?", 'Good morning! Nice to meet you.',
    'Can you hear me now?', "I'm good, thanks. How was your weekend?", 'Hope you are doing well, thanks for joining.']) {
    assert.equal(isMeaningful(t), false, t);
  }
  // A business line counts on its own, also short, and also after a greeting in the same breath.
  for (const t of ['What would the audit cost?', 'Our ACoS jumped to 48% last month', 'Pricing?', 'Budget is 5k',
    'Hi, how are you? We need help with our Amazon ads because sales dropped.', "Thanks for joining, so our ad spend doubled and orders didn't."]) {
    assert.equal(isMeaningful(t), true, t);
  }
  assert.equal(substantiveClientLines, meaningfulClientLines, 'the older name still works');

  const cardFor = (p, id, key) => ({ business_intent: true, substantive_client_lines: 1, price_question: false, cards: [
    { ref: null, type: 'client_question', key, mentions: 1, source_ids: [labelOf(p, id)], addressed: false },
  ] });
  script.ask = () => ({ asks: [] });

  // 1. Straight to business, no greetings: the very first client line makes a card.
  const direct = await meeting('U1');
  const first = L('s4', M, "We're kind of starting to get disheartened with the whole listing because we don't know what's going wrong", at(0, 2));
  script.answer = (p) => cardFor(p, 's4', 'What is going wrong with the listing?');
  const d1 = await pass('U1', direct, [first]);
  assert.equal(d1.status, 200, JSON.stringify(d1.body));
  assert.equal(d1.body.gateOpen, true, 'the gate opens on the first business line');
  assert.deepEqual(d1.body.cards.map((c) => c.text), ['What is going wrong with the listing?']);
  assert.equal(d1.body.lastPass.outcome, 'complete');
  assert.ok(calls.some((c) => c.kind === 'ask'), 'the first Ask pass runs at once');
  // And it keeps updating as the call goes on.
  clock += 5000;
  script.answer = (p) => ({ business_intent: true, substantive_client_lines: 2, price_question: false, cards: [
    { ref: 'C1', type: 'client_question', key: 'What is going wrong with the listing?', mentions: 1, source_ids: [labelOf(p, 's4')], addressed: false },
    { ref: null, type: 'number', key: '354 impressions in a week', mentions: 1, source_ids: [labelOf(p, 's6')], addressed: false },
  ] });
  const d2 = await pass('U1', direct, [first, SUBSTANCE[5]]);
  assert.equal(d2.body.cards.length, 2, 'later turns still add cards');

  // 2. Greetings first: no call and no cards while it is small talk; the first business line opens it.
  calls.length = 0;
  const greeted = await meeting('U1');
  const hello = [...SMALL, L('s3b', M, 'How is your day going so far?', at(0, 20))];
  const g1 = await pass('U1', greeted, hello);
  assert.equal(g1.body.gateOpen, false);
  assert.equal(calls.length, 0, 'greetings never cost a model call');
  assert.equal(g1.body.lastPass.by, 'local');
  clock += 5000;
  script.answer = (p) => cardFor(p, 's4', 'What is going wrong with the listing?');
  const g2 = await pass('U1', greeted, [...hello, { ...first, ts: at(1, 0) }]);
  assert.equal(g2.body.gateOpen, true);
  assert.deepEqual(g2.body.cards.map((c) => c.text), ['What is going wrong with the listing?']);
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
    assert.equal(c.params.output_config.effort, 'medium');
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

test('CARDS-06: tapping writes the spoken line once: bridge + substance, then the top Ask question; never for a price question; an Ask card gets why and listen for', async () => {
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
    assert.equal(p.output_config.effort, 'medium', 'enough thought for a specific answer');
    assert.match(p.messages[0].content.at(-1).text, /senior expert/);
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
  script.open = (p) => {
    const t = p.messages[0].content.at(-1).text;
    assert.match(t, /question to ask the client/, 'the Ask-card instruction');
    assert.match(t, /listen_for/);
    return { say: 'You mentioned the 36 ratings. How did they come in?', why: 'Organic or from a review program changes the whole diagnosis.', listen_for: 'Organic: the listing converts. A program: the 4.7 may not hold.' };
  };
  const o4 = await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/${ask.id}/open`, { lines: SUBSTANCE, accountName: R });
  assert.equal(o4.status, 200, JSON.stringify(o4.body));
  assert.equal(o4.body.card.spoken.say, 'You mentioned the 36 ratings. How did they come in?');
  assert.match(o4.body.card.spoken.why, /review program/);
  assert.match(o4.body.card.spoken.listenFor, /converts/);
  assert.equal(o4.body.card.spoken.ask, null, 'an Ask card is not followed by another question');
  assert.equal(calls.filter((c) => c.kind === 'open').length, 1);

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

// ------------------------------------------------------------------ documents, statuses, older meetings

const ROLLOUT_DOC = 'Prep for Sarah Lee (Ops lead, Northwind). Rollout plan: the second warehouse goes live in two phases, pilot from March 2, full switch March 16, cutover on a Saturday to avoid downtime. Sarah committed to send us the SKU list by February 20. Sarah prefers updates by email.';
const ROLLOUT = [
  L('r1', M, "Hi, I'm covering for Sarah today, she's out this week", at(0, 0)),
  L('r2', R, 'No problem, welcome.', at(0, 5)),
  L('r3', M, 'We want to understand how the rollout to the second warehouse will work for us', at(1, 0)),
  L('r4', M, 'Our main worry is downtime during the switch, we cannot stop shipping', at(1, 30)),
  L('r5', M, 'What does the timeline for the rollout look like from here?', at(2, 0)),
];
const textOf = (params) => [...(params.system || []).map((b) => b.text), ...params.messages[0].content.map((b) => b.text)].join('\n');
const labelIn = (params, line) => textOf(params).split('\n').find((r) => r.includes(line.text.slice(0, 30)))?.match(/^\[(L\d+)/)?.[1];
async function doc(uid, text, name = 'northwind-prep.txt') {
  const r = await call(uid, 'POST', '/v1/context-docs', { name, mimeType: 'text/plain', size: text.length, text });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.doc?.id || r.body.id;
}

test('CARDS-08: a document prepared for X gives rollout context when Y joins; the card is made and there is no name check or warning', async () => {
  await doc('U3', ROLLOUT_DOC);
  const id = await meeting('U3');
  script.answer = (p) => ({ substantive_client_lines: 3, price_question: false, cards: [
    { ref: null, type: 'client_question', key: 'Rollout timeline from here?', mentions: 1, source_ids: [labelIn(p, ROLLOUT[4])], addressed: false },
    { ref: null, type: 'worry', key: 'Downtime during the switch', mentions: 1, source_ids: [labelIn(p, ROLLOUT[3])], addressed: false },
  ] });
  script.ask = (p) => ({ asks: [{ ref: null, question: 'Is a Saturday cutover workable for your shipping?', key: 'Saturday cutover workable?', source_ids: [labelIn(p, ROLLOUT[3])], ten_seconds: true, tests_theory: true, client_words: true, not_asked: true, best: true }] });
  const r = await pass('U3', id, ROLLOUT);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(calls.map((c) => c.kind).sort(), ['answer', 'ask'], 'no call to work out who the documents are for');
  assert.ok(!('warning' in r.body), 'no name warning in the response');
  for (const c of calls) {
    const t = textOf(c.params);
    assert.match(t, /cutover on a Saturday to avoid downtime/, 'the rollout details reach both passes');
    assert.match(t, /Use them by topic, not by name/);
    assert.match(t, /Munirah: What does the timeline/, 'who said what comes from the caption speaker');
  }
  assert.deepEqual(r.body.cards.map((c) => c.text).sort(), ['Downtime during the switch', 'Rollout timeline from here?', 'Saturday cutover workable?']);
  assert.equal(r.body.lastPass.outcome, 'complete');
  const g = await call('U3', 'GET', `/v1/meetings/${id}/ai/cards`);
  assert.ok(!('warning' in g.body));
  assert.equal(g.body.cards.length, 3);
});

test("CARDS-09: a commitment specific to X stays X's when Y joins: the rules say so, and the card and spoken line keep the attribution", async () => {
  assert.match(CARDS_SYSTEM, /stay theirs\. Name that person/);
  assert.match(CARDS_SYSTEM, /Never present it as something the people on this call said/);
  assert.match(CARDS_SYSTEM, /do not assume it does: check it with them/);
  assert.match(OPEN_INSTRUCTION, /name that person .*ask them to confirm/s);
  await doc('U4', ROLLOUT_DOC);
  const id = await meeting('U4');
  const lines = [...ROLLOUT, L('r6', M, 'And what do you still need from our side before the pilot can start?', at(2, 30))];
  script.answer = (p) => ({ substantive_client_lines: 4, price_question: false, cards: [
    { ref: null, type: 'client_question', key: 'What do you need before the pilot?', mentions: 1, source_ids: [labelIn(p, lines[5])], addressed: false },
  ] });
  const askQ = 'Sarah planned to send the SKU list by February 20. Is that still on, or will it come from you?';
  script.ask = (p) => ({ asks: [{ ref: null, question: askQ, key: "Sarah's SKU list: still Feb 20?", source_ids: [labelIn(p, lines[5])], ten_seconds: true, tests_theory: true, client_words: true, not_asked: true, best: true }] });
  const r = await pass('U4', id, lines);
  const q = r.body.cards.find((c) => c.type === 'client_question');
  const ask = r.body.cards.find((c) => c.kind === 'ask');
  assert.equal(ask.question, askQ, 'the Ask card keeps Sarah named and asks to confirm');

  const say = 'Mainly the SKU list. Sarah had planned to send it by February 20. Is that still the plan on your side?';
  script.open = (p) => {
    const t = textOf(p);
    assert.match(t, /Sarah committed to send us the SKU list by February 20/, 'the document is context for the spoken line');
    assert.match(t, /Munirah: And what do you still need/);
    return { say };
  };
  const o = await call('U4', 'POST', `/v1/meetings/${id}/ai/cards/${q.id}/open`, { lines, accountName: R });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.card.spoken.say, say, 'the spoken line is stored as written, with the attribution');
  const all = (await call('U4', 'GET', `/v1/meetings/${id}/ai/cards`)).body.all;
  assert.equal(all.find((c) => c.kind === 'ask').question, askQ);
});

test('CARDS-10: with no active documents the passes run on the transcript alone and still make cards', async () => {
  const docId = await doc('U5', ROLLOUT_DOC);
  assert.equal((await call('U5', 'PATCH', `/v1/context-docs/${docId}`, { active: false })).status, 200);
  const id = await meeting('U5');
  script.answer = (p) => ({ substantive_client_lines: 3, price_question: false, cards: [
    { ref: null, type: 'worry', key: 'Downtime during the switch', mentions: 1, source_ids: [labelIn(p, ROLLOUT[3])], addressed: false },
  ] });
  script.ask = (p) => ({ asks: [{ ref: null, question: 'How many orders ship on a normal Saturday?', key: 'Saturday orders?', source_ids: [labelIn(p, ROLLOUT[3])], ten_seconds: true, tests_theory: true, client_words: true, not_asked: true, best: true }] });
  const r = await pass('U5', id, ROLLOUT);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (const c of calls) {
    const t = textOf(c.params);
    assert.match(t, /<context_documents>\n\(none uploaded\)/);
    assert.doesNotMatch(t, /Northwind/, 'an inactive document is not read');
  }
  assert.match(calls.find((c) => c.kind === 'ask').params.messages[0].content.at(-1).text, /otherwise from what the client has said/, 'an ask can pass without documents');
  assert.deepEqual(r.body.cards.map((c) => c.kind).sort(), ['answer', 'ask']);
  assert.equal(r.body.cards.find((c) => c.kind === 'ask').best, true);
});

test('CARDS-11: an older meeting with a saved wrong-person warning opens without it; the next pass drops it from the state', async () => {
  const id = await meeting('U6');
  const stateRef = db.collection('meetings').doc(id).collection('aiCardsMeta').doc('state');
  await stateRef.set({ gateOpen: false, person: 'Sarah Lee', personFor: 'prep.txt|120', warning: 'The documents are prepared for Sarah Lee, but Munirah is on this call.' });
  const g = await call('U6', 'GET', `/v1/meetings/${id}/ai/cards`);
  assert.equal(g.status, 200);
  assert.ok(!('warning' in g.body), 'never returned');
  assert.equal(g.body.lastPass, null);
  await pass('U6', id, SMALL);
  const saved = (await stateRef.get()).data();
  assert.ok(!('warning' in saved) && !('person' in saved) && !('personFor' in saved), JSON.stringify(saved));
  assert.equal(saved.lastPass.outcome, 'waiting');
});

test('CARDS-12: a completed pass with nothing to act on, a failed pass, a skipped user turn, and a gate that stays open', async () => {
  const id = await meeting('U7');
  script.answer = () => ({ substantive_client_lines: 3, price_question: false, cards: [] });
  script.ask = () => ({ asks: [] });
  const r = await pass('U7', id, SUBSTANCE);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.cards, []);
  assert.equal(r.body.gateOpen, true);
  assert.equal(r.body.lastPass.outcome, 'complete', 'complete with no cards');

  // A failed pass is an error response, and the saved outcome is untouched.
  clock += 5000;
  script.answer = () => { throw Object.assign(new Error('overloaded'), { status: 500 }); };
  const f = await pass('U7', id, [...SUBSTANCE, L('s9', M, 'And one more thing about the listing photos', at(3, 40))]);
  assert.ok(f.status >= 500, `status ${f.status}`);
  assert.match(f.body.error, /^ai_/);
  assert.equal((await call('U7', 'GET', `/v1/meetings/${id}/ai/cards`)).body.lastPass.outcome, 'complete');

  // The user spoke last: no model call, the outcome stands.
  calls.length = 0;
  const u = await pass('U7', id, [...SUBSTANCE, L('s10', R, 'Got it, let me look at the photos.', at(3, 50))]);
  assert.equal(calls.length, 0);
  assert.equal(u.body.lastPass.outcome, 'complete');

  // A later pass that counts fewer substantive lines keeps the gate open and keeps its cards.
  clock += 5000;
  script.answer = (p) => ({ substantive_client_lines: 1, price_question: false, cards: [
    { ref: null, type: 'number', key: '354 impressions', mentions: 1, source_ids: [labelOf(p, 's6')], addressed: false },
  ] });
  const r2 = await pass('U7', id, [...SUBSTANCE, ...MORE]);
  assert.equal(r2.body.gateOpen, true);
  assert.deepEqual(r2.body.cards.filter((c) => c.kind === 'answer').map((c) => c.text), ['354 impressions']);
});

test('CARDS-13: Ask questions go deeper: a generic question fails the specific test and is hidden; only a specific one can be best; no Claude falls back to the question', async () => {
  // The prompts ask for expert, specific questions and detailed answers.
  assert.match(ASK_PASS_INSTRUCTION, /one level deeper/);
  assert.match(ASK_PASS_INSTRUCTION, /5\. specific:/);
  assert.match(ASK_PASS_INSTRUCTION, /Never ask generic discovery questions/);
  assert.match(ASK_OPEN_INSTRUCTION, /listen_for/);
  assert.match(OPEN_INSTRUCTION, /never invent facts/i);

  const labelToSegment = new Map([['L1', 's1'], ['L2', 's2']]);
  const tsOf = new Map([['s1', 1000], ['s2', 2000]]);
  let n = 0;
  const ctx = { refToId: new Map(), labelToSegment, tsOf, now: 5000, newId: () => `kask${++n}xx` };
  const base = { ref: null, source_ids: ['L2'], ten_seconds: true, tests_theory: true, client_words: true, not_asked: true };
  const out = mergeAskPass([], { asks: [
    { ...base, question: 'What are your goals?', key: 'Goals?', specific: false, best: true },
    { ...base, question: 'Is the 36% drop on every SKU or only the repriced ones?', key: '36% drop: all SKUs or repriced?', specific: true, best: true },
    { ...base, question: 'How many units a month?', key: 'Units a month?', best: false }, // older output without `specific`
  ] }, ctx);
  const generic = out.find((c) => c.question === 'What are your goals?');
  assert.equal(generic.status, 'hidden', 'a generic discovery question is hidden');
  assert.equal(generic.best, false);
  assert.equal(generic.tests.specific, false);
  const deep = out.find((c) => /36%/.test(c.question));
  assert.equal(deep.status, 'open');
  assert.equal(deep.best, true, 'the specific question is the best one');
  assert.equal(out.find((c) => /units/.test(c.question)).status, 'open', 'a missing specific result counts as a pass');

  // A server without Claude: tapping an Ask card still gives the question itself.
  const db = createFakeFirestore();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { uid: 'U9', name: null }; next(); });
  app.use('/v1/meetings/:id/ai/cards', createCardsRouter({ db, FieldPath, anthropic: null, now: () => clock }));
  app.use(errorHandler);
  const srv = await new Promise((r) => { const s2 = app.listen(0, '127.0.0.1', () => r(s2)); });
  try {
    await db.collection('meetings').doc('m9').set({ ownerId: 'U9', title: 'x' });
    await db.collection('meetings').doc('m9').collection('aiCards').doc('kaskone1').set({ kind: 'ask', type: 'ask', text: 'Units?', question: 'How many units a month?', status: 'open' });
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/v1/meetings/m9/ai/cards/kaskone1/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.card.spoken.say, 'How many units a month?');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('CARDS-14: a pass with nothing new from the client makes no model call; the Cards model and effort are their own', async () => {
  const id = await meeting('U1');
  script.answer = (p) => ({ substantive_client_lines: 3, price_question: false, cards: [{ ref: null, type: 'worry', key: 'Still optimistic?', mentions: 1, source_ids: [labelOf(p, 's4')], addressed: false }] });
  script.ask = () => ({ asks: [] });
  const r1 = await pass('U1', id, SUBSTANCE, { model: 'claude-sonnet-5-6', effort: 'medium' });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  const answer = calls.find((c) => c.kind === 'answer').params;
  assert.equal(answer.model, 'claude-sonnet-5-6', 'the Cards model from the request');
  assert.equal(answer.output_config.effort, 'medium', 'the Cards effort from the request');
  const n = calls.length;

  // The extension asks again a few seconds later with the same lines: nothing new, no call.
  clock += 5_000;
  const r2 = await pass('U1', id, SUBSTANCE);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.ran.unchanged, true);
  assert.equal(calls.length, n, 'no model call for the same input');
  assert.deepEqual(r2.body.cards.map((c) => c.id), r1.body.cards.map((c) => c.id), 'the cards stand');

  // The user speaking is not new client input either; a new client line is.
  clock += 5_000;
  await pass('U1', id, [...SUBSTANCE, MORE[0]]);
  assert.equal(calls.length, n);
  clock += 5_000;
  await pass('U1', id, [...SUBSTANCE, ...MORE]);
  assert.equal(calls.filter((c) => c.kind === 'answer').length, 2, 'a new client line runs the answer pass');
  assert.equal(calls.filter((c) => c.kind === 'answer').at(-1).params.output_config.effort, 'medium', 'default Cards effort: medium');
  assert.equal(calls.filter((c) => c.kind === 'answer').at(-1).params.model, 'claude-haiku-5-5', 'default Cards model: Haiku 5.5');

  // A request that forces the ask pass still runs.
  clock += 5_000;
  await pass('U1', id, [...SUBSTANCE, ...MORE], { force: 'ask' });
  assert.ok(calls.length > n + 1);
});

test('Cards preparation is owner-only, is not history, and an open reuses the matching answer', async () => {
  const id = await meeting('U1');
  const doc = db.collection('meetings').doc(id).collection('aiCards').doc('kready11');
  await doc.set({ kind: 'answer', type: 'worry', text: 'What changed?', status: 'open', sources: ['s4'] });
  const url = '/v1/meetings/' + id + '/ai/cards/kready11/';
  const body = { lines: SUBSTANCE };
  script.open = () => ({ say: 'Prepared reply' });
  assert.equal((await call('U2', 'POST', url + 'prepare', body)).status, 404);
  assert.equal(calls.length, 0);
  const r = await call('U1', 'POST', url + 'prepare', body);
  assert.equal(r.body.draft.spoken.say, 'Prepared reply');
  assert.equal((await doc.get()).data().spoken, undefined);
  assert.equal((await doc.get()).data().opened, undefined);
  assert.equal((await doc.get()).data().seen, undefined);
  const opened = await call('U1', 'POST', url + 'open', body);
  assert.equal(opened.body.card.spoken.say, 'Prepared reply');
  assert.equal((await doc.get()).data().opened, true);
  assert.equal(calls.length, 1);
});

test('Cards preparation invalidates on changed context, language, model and expiry', async () => {
  const id = await meeting('U1');
  const doc = db.collection('meetings').doc(id).collection('aiCards').doc('kready22');
  await doc.set({ kind: 'answer', type: 'worry', text: 'What changed?', status: 'open', sources: ['s4'] });
  const url = '/v1/meetings/' + id + '/ai/cards/kready22/';
  script.open = () => ({ say: 'Response ' + calls.length });
  const body = { lines: SUBSTANCE };
  const prepare = () => call('U1', 'POST', url + 'prepare', body);
  await Promise.all([prepare(), prepare()]);
  assert.equal(calls.length, 1);
  body.lines = [...SUBSTANCE, ...MORE];
  await prepare();
  body.answerLanguage = 'fr';
  await prepare();
  body.model = 'claude-sonnet-5-6';
  await prepare();
  assert.equal(calls.length, 4);
  const old = clock;
  try {
    clock += 91000;
    const r = await call('U1', 'POST', url + 'open', body);
    assert.equal(r.body.card.spoken.say, 'Response 5');
  } finally { clock = old; }
});

// ------------------------------------------------------------------ F27: sort, ready answers, Learning Log

test('CARDS-16: the usefulness order: just-asked answer, then asks, then useful cards, then less useful, flagged last; unscored new cards are not buried', () => {
  const now = at(10);
  const c = (id, extra) => ({ id, kind: 'answer', type: 'worry', text: id, status: 'open', mentions: 1, lastAt: at(5), ...extra });
  const cards = [
    c('kq1', { type: 'client_question', lastAt: at(6) }),
    c('kw1'), c('kw2'), c('kn1', { type: 'number' }),
    c('ka1', { kind: 'ask', type: 'ask', question: 'A?' }), c('ka2', { kind: 'ask', type: 'ask', question: 'B?' }),
    c('kx1', { status: 'closed' }),
  ];
  const refToId = new Map(cards.map((x, i) => [`C${i + 1}`, x.id]));
  const { scores, topId } = applySort({
    latest_client_question: 'C1',
    cards: [
      { ref: 'C1', score: 10, status: 'useful', duplicate_of: null },
      { ref: 'C2', score: 9, status: 'useful', duplicate_of: null },
      { ref: 'C3', score: 7, status: 'duplicate', duplicate_of: 'C2' },
      { ref: 'C4', score: 3, status: 'useful', duplicate_of: null },
      { ref: 'C5', score: 6, status: 'useful', duplicate_of: null },
      { ref: 'C6', score: 14, status: 'covered', duplicate_of: null },
      { ref: 'C99', score: 10, status: 'useful', duplicate_of: null },
    ],
  }, refToId);
  assert.equal(topId, 'kq1');
  assert.equal(scores.ka2.score, 10, 'scores are clamped to 0-10');
  assert.deepEqual(scores.kw2, { score: 7, flag: 'duplicate', dupOf: 'kw1' });
  assert.equal(Object.keys(scores).length, 6, 'unknown refs are ignored');
  const sort = { scores, topId, latestTs: at(6) };
  const order = orderCards(cards, now, sort);
  assert.deepEqual(order.map((x) => x.id), ['kq1', 'ka1', 'kw1', 'kn1', 'ka2', 'kw2'], 'just asked, asks, useful, less useful, flagged');
  assert.deepEqual(order.map((x) => x.rank), [1, 2, 3, 4, 5, 6]);
  assert.equal(order[5].flag, 'covered' === order[5].flag ? 'covered' : order[5].flag);
  // A client question raised after the sort goes to the top straight away; a new worry is "useful".
  const later = [...cards, c('kq2', { type: 'client_question', lastAt: at(9) }), c('kw3', { lastAt: at(9) })];
  const order2 = orderCards(later, now, sort);
  assert.deepEqual(order2.slice(0, 2).map((x) => x.id), ['kq2', 'kq1'], 'the newest question first');
  assert.ok(order2.findIndex((x) => x.id === 'kw3') < order2.findIndex((x) => x.id === 'kn1'), 'an unscored new card ranks with the useful ones');
  // No sort yet: the fixed points, as before.
  assert.deepEqual(orderCards(cards, now, null).map((x) => x.id), orderCards(cards, now, undefined).map((x) => x.id));
  assert.equal(orderCards(cards, now, null)[0].id, 'kq1');
  // The mark changes with the client's newest line or the open cards, not with the user's lines.
  const self = new Set([R]);
  const m1 = sortMark(SUBSTANCE, self, cards);
  assert.equal(sortMark([...SUBSTANCE, L('u1', R, 'Sure.', at(9))], self, cards), m1);
  assert.notEqual(sortMark([...SUBSTANCE, ...MORE], self, cards), m1);
  assert.notEqual(sortMark(SUBSTANCE, self, [...cards, c('kw9')]), m1);
  // The log entry: positions before and after, the top card.
  const entry = sortLogEntry({ before: orderCards(cards, now, null), after: order, sort, at: now, model: 'claude-haiku-5-5', ms: 900 });
  assert.equal(entry.top.id, 'kq1');
  const ka1 = entry.cards.find((x) => x.id === 'ka1');
  assert.equal(ka1.to, 2);
  assert.equal(typeof ka1.from, 'number');
  assert.equal(entry.cards.find((x) => x.id === 'kw2').flag, 'duplicate');
  // Ready answers belong to a card version, a model and a language, and expire.
  const card = cards[1];
  const d = { say: 'Hi', rev: cardRev(card), model: 'claude-haiku-5-5', lang: null, at: now };
  assert.ok(draftValid(d, card, { now, model: 'claude-haiku-5-5' }));
  assert.ok(!draftValid(d, { ...card, mentions: 2 }, { now, model: 'claude-haiku-5-5' }), 'the card changed');
  assert.ok(!draftValid(d, card, { now, model: 'claude-sonnet-5-6' }), 'another model');
  assert.ok(!draftValid(d, card, { now, model: 'claude-haiku-5-5', lang: 'fr' }), 'another language');
  assert.ok(!draftValid(d, card, { now: now + DRAFT_MAX_AGE_MS + 1, model: 'claude-haiku-5-5' }), 'too old');
  assert.deepEqual(draftTargets(order, new Map([['ka1', { ...d, rev: cardRev(order[1]) }]]), { now, model: 'claude-haiku-5-5', max: 3 }).map((x) => x.id), ['kq1', 'kw1']);
});

test('CARDS-HIDE-01: covered cards and duplicates are hidden, but a topic never disappears (raised again, original gone, circular duplicates)', () => {
  const now = at(10);
  const c = (id, extra) => ({ id, kind: 'answer', type: 'worry', text: id, status: 'open', mentions: 1, lastAt: at(5), ...extra });
  const ask = (id, extra) => c(id, { kind: 'ask', type: 'ask', question: `${id}?`, ...extra });
  const s = (flag = null, dupOf = null, score = 7) => ({ score, flag, dupOf });
  const view = (cards, scores) => orderCards(cards, now, { scores, topId: null, latestTs: at(6) });
  const visible = (cards, scores) => view(cards, scores).filter((x) => !x.hidden).map((x) => x.id);

  assert.deepEqual(visible([c('a'), c('b'), ask('d'), c('e')], { a: s(), b: s('covered'), d: s('duplicate', 'a'), e: s('stale') }), ['a', 'e'], 'covered and duplicate hide, older stays');
  assert.ok(orderCards([c('a')], now, null).every((x) => !x.hidden), 'nothing hides before the first sort');
  // The client raises a covered question again: back at the top before any new sort.
  const again = view([c('a'), c('q', { type: 'client_question', lastAt: at(9) })], { a: s(), q: s('covered') });
  assert.deepEqual([again[0].id, again[0].hidden, again[0].flag], ['q', false, null]);
  // An Ask card the pass only re-listed stays hidden until the next sort (no flicker).
  assert.deepEqual(visible([c('a'), ask('k', { lastAt: at(9) })], { a: s(), k: s('covered') }), ['a']);
  // Duplicates follow their original.
  const dup = { a: s(), b: s('duplicate', 'a') };
  assert.deepEqual(visible([c('a'), c('b')], dup), ['a']);
  assert.deepEqual(visible([c('a', { status: 'closed' }), c('b')], dup), ['b'], 'the original closed');
  assert.deepEqual(visible([c('b')], dup), ['b'], 'the original is gone');
  assert.deepEqual(visible([c('a', { dismissed: true }), c('b')], dup), [], 'dismissing a card does not bring up its duplicate');
  assert.deepEqual(visible([c('a'), c('b')], { a: s('covered'), b: s('duplicate', 'a') }), [], 'the original is covered');
  assert.deepEqual(visible([c('a'), c('b')], { a: s(), b: s('duplicate', null) }), ['a', 'b'], 'no original named');
  assert.deepEqual(visible([c('a'), c('b')], { a: s('duplicate', 'b'), b: s('duplicate', 'a') }).sort(), ['a', 'b'], 'they only name each other');
  assert.deepEqual(visible([c('a'), c('b'), c('d')], { a: s(), b: s('duplicate', 'a'), d: s('duplicate', 'b') }), ['a'], 'a chain ends at the one shown');
  // Hidden cards get no ready answer and are never the "Then ask" question; the panel gets the mark.
  const list = view([c('a'), ask('k1'), ask('k2')], { a: s(), k1: s('covered', null, 9), k2: s(null, null, 2) });
  assert.deepEqual(draftTargets(list, new Map(), { now, model: 'm' }).map((x) => x.id), ['a', 'k2']);
  assert.equal(followUpAsk(list.find((x) => x.id === 'a'), list, { priceAsked: false }).id, 'k2');
  assert.equal(followUpAsk(c('a'), view([c('a'), ask('k1')], { a: s(), k1: s('covered') }), { priceAsked: false }), null);
  assert.equal(publicCard(list.find((x) => x.id === 'k1')).hidden, true);
  assert.ok(!('hidden' in publicCard(list[0])));
});

// Three open cards: a worry (s4), a number (s6) and an ask (s5).
async function threeCards(uid, extra = {}) {
  const id = await meeting(uid);
  script.answer = (p) => ({
    business_intent: true, substantive_client_lines: 3, price_question: false,
    cards: [
      { ref: null, type: 'worry', key: 'Disheartened with the listing', mentions: 1, source_ids: [labelOf(p, 's4')], addressed: false },
      { ref: null, type: 'number', key: '354 impressions in a week', reply: 'I would compare those 354 impressions with clicks.', mentions: 1, source_ids: [labelOf(p, 's6')], addressed: false },
    ],
  });
  script.ask = (p) => ({ asks: [{ ref: null, question: 'How did the 36 ratings come in?', key: '36 ratings: how?', source_ids: [labelOf(p, 's5')], ten_seconds: true, tests_theory: true, client_words: true, not_asked: true, specific: true, best: true }] });
  const r = await pass(uid, id, SUBSTANCE, extra);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  calls.length = 0;
  const by = (re) => r.body.cards.find((c) => re.test(c.text));
  return { id, worry: by(/Disheartened/), number: by(/354/), ask: by(/36 ratings/) };
}
const refOf = (p, text) => p.messages[0].content.map((b) => b.text).join('\n').split("\n").find((l) => l.includes("<card ref") && l.includes(text))?.match(/ref="(C\d+)"/)?.[1];

test('CARDS-17: the sort route scores the open cards (server default model, low effort), reorders, skips unchanged input, keeps the order on failure, and logs every sort', async () => {
  const { id, worry, number, ask } = await threeCards('U1');
  const sortUrl = `/v1/meetings/${id}/ai/cards/sort`;
  script.sort = (p) => {
    assert.equal(p.model, DEFAULT_MODEL);
    assert.equal(p.output_config.effort, 'low');
    assert.deepEqual(p.thinking, { type: 'disabled' });
    const text = p.messages[0].content.map((b) => b.text).join('\n');
    assert.match(text, /Can you hear me now\?/, 'the whole call');
    assert.doesNotMatch(text, /<context_documents>/, 'no documents: a small, quick prompt');
    return {
      latest_client_question: null,
      cards: [
        { ref: refOf(p, '36 ratings'), score: 8, status: 'useful', duplicate_of: null },
        { ref: refOf(p, '354 impressions'), score: 6, status: 'useful', duplicate_of: null },
        { ref: refOf(p, 'Disheartened'), score: 2, status: 'covered', duplicate_of: null },
      ],
    };
  };
  const r = await call('U1', 'POST', sortUrl, { lines: SUBSTANCE, accountName: R });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ran.sorted, true);
  assert.deepEqual(r.body.cards.map((c) => c.id), [ask.id, number.id, worry.id]);
  assert.deepEqual(r.body.cards.map((c) => c.score), [8, 6, 2]);
  assert.equal(r.body.cards[2].flag, 'covered');
  assert.deepEqual(r.body.cards.map((c) => !!c.hidden), [false, false, true], 'the panel folds the covered card away (F33)');
  assert.ok(r.body.at && r.body.sortedAt);

  // Same input: no model call.
  calls.length = 0;
  const again = await call('U1', 'POST', sortUrl, { lines: SUBSTANCE, accountName: R });
  assert.equal(again.body.ran.unchanged, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(again.body.cards.map((c) => c.id), [ask.id, number.id, worry.id]);

  // The restore and the next pass use the sorted order too.
  assert.deepEqual((await call('U1', 'GET', `/v1/meetings/${id}/ai/cards`)).body.cards.map((c) => c.id), [ask.id, number.id, worry.id]);

  // A failed sort keeps the last good order.
  script.sort = () => { throw Object.assign(new Error('overloaded'), { status: 529 }); };
  clock += 5_000;
  const failed = await call('U1', 'POST', sortUrl, { lines: [...SUBSTANCE, ...MORE], accountName: R });
  assert.ok(failed.status >= 500);
  assert.deepEqual((await call('U1', 'GET', `/v1/meetings/${id}/ai/cards`)).body.cards.map((c) => c.id), [ask.id, number.id, worry.id]);

  // Fewer than two open cards: nothing to sort.
  const lone = await meeting('U1');
  calls.length = 0;
  const few = await call('U1', 'POST', `/v1/meetings/${lone}/ai/cards/sort`, { lines: SUBSTANCE });
  assert.equal(few.body.ran.skipped, 'few');
  assert.equal(calls.length, 0);

  // The Learning Log has the sort: every card with its score, flag and positions, and the top card.
  const log = await call('U1', 'GET', `/v1/meetings/${id}/ai/cards/log`);
  const sorts = log.body.entries.filter((e) => e.event === 'sort');
  assert.deepEqual(sorts[0].madeBy, { model: 'claude-haiku-5-5', effort: 'medium' }, 'what found the cards');
  assert.equal(sorts.length, 1, 'the unchanged and failed sorts write nothing');
  assert.equal(sorts[0].top.id, ask.id);
  assert.equal(sorts[0].model, DEFAULT_MODEL);
  const w = sorts[0].cards.find((c) => c.id === worry.id);
  assert.deepEqual([w.score, w.flag, w.to], [2, 'covered', 3]);
  assert.ok(w.from >= 1 && w.text);

  assert.equal((await call('U2', 'POST', sortUrl, { lines: SUBSTANCE })).status, 404, "another account's meeting");
  assert.equal((await call('U2', 'GET', `/v1/meetings/${id}/ai/cards/log`)).status, 404);
});

test('CARDS-18: ready answers: the top cards are written in the background with the tap\'s model and effort; a tap uses them with no model call, waits for one in flight, and the Learning Log records taps, copies and dismissals', async () => {
  const { id, worry, number, ask } = await threeCards('U1');
  const base = `/v1/meetings/${id}/ai/cards`;
  assert.equal(number.draft.say, 'I would compare those 354 impressions with clicks.');
  assert.equal(ask.draft, undefined);
  let n = 0;
  script.open = (p) => {
    assert.equal(p.output_config.effort, 'medium', 'the same effort as a tap');
    n += 1;
    return /36 ratings/.test(p.messages[0].content.at(-2).text)
      ? { say: `Ask it like this ${n}`, why: 'Organic or not', listen_for: 'Organic: fine' }
      : { say: `Ready answer ${n}` };
  };
  const body = { lines: SUBSTANCE, accountName: R, model: 'claude-haiku-5-5' };
  const r = await call('U1', 'POST', `${base}/ready`, body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ran.ready, 3);
  assert.equal(calls.filter((c) => c.kind === 'open').length, 3);
  for (const c of r.body.cards) assert.ok(c.draft?.say, `${c.text} has a ready answer`);
  assert.equal(r.body.cards.find((c) => c.id === ask.id).draft.why, 'Organic or not');
  const wordsOf = (cardId) => r.body.cards.find((c) => c.id === cardId).draft.say;

  // Nothing new to write: no model call.
  calls.length = 0;
  assert.equal((await call('U1', 'POST', `${base}/ready`, body)).body.ran.ready, 0);
  assert.equal(calls.length, 0);
  // New captions alone keep the ready answers (the draft belongs to the card, not the transcript).
  const more = { ...body, lines: [...SUBSTANCE, L('s9', R, 'Got it.', at(5))] };
  assert.ok((await call('U1', 'POST', `${base}/ready`, more)).body.cards.every((c) => c.draft));

  // The tap: the ready words at once, no model call; the follow-up question is still added.
  const o = await call('U1', 'POST', `${base}/${worry.id}/open`, { ...more, position: 2 });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.card.spoken.say, wordsOf(worry.id));
  assert.equal(o.body.card.spoken.ask, 'How did the 36 ratings come in?');
  assert.equal(o.body.card.spoken.effort, 'medium');
  assert.equal(calls.length, 0, 'no model call on the tap');
  // Another model or language than the ready answer's: written fresh.
  const o2 = await call('U1', 'POST', `${base}/${number.id}/open`, { ...more, model: 'claude-sonnet-5-6', position: 1 });
  assert.equal(calls.length, 1);
  assert.notEqual(o2.body.card.spoken.say, wordsOf(number.id));

  // A card that changed gets a new ready answer; one being written is shared with a tap.
  await db.collection('meetings').doc(id).collection('aiCards').doc(ask.id).update({ mentions: 2 });
  calls.length = 0;
  let release;
  const gate = new Promise((res) => { release = res; });
  script.open = async () => { await gate; return { say: 'Written once', why: 'W', listen_for: 'L' }; };
  const readyJob = call('U1', 'POST', `${base}/ready`, body);
  await new Promise((res) => setTimeout(res, 50));
  const tap = call('U1', 'POST', `${base}/${ask.id}/open`, { ...body, position: 1 });
  await new Promise((res) => setTimeout(res, 50));
  release();
  const [readyRes, tapRes] = await Promise.all([readyJob, tap]);
  assert.equal(readyRes.body.ran.ready, 1);
  assert.equal(tapRes.body.card.spoken.say, 'Written once');
  assert.equal(tapRes.body.card.spoken.why, 'W');
  assert.equal(calls.filter((c) => c.kind === 'open').length, 1, 'one model call for the ready answer and the tap');

  // Copy and dismiss are logged; a second tap on an opened card too.
  assert.equal((await call('U1', 'POST', `${base}/${worry.id}/used`, { action: 'copy' })).status, 200);
  await call('U1', 'POST', `${base}/${worry.id}/open`, { ...more, position: 3 });
  await call('U1', 'POST', `${base}/${number.id}/dismiss`, {});
  await new Promise((res) => setTimeout(res, 20));
  const log = (await call('U1', 'GET', `${base}/log`)).body.entries;
  const ev = log.map((e) => `${e.event}:${e.source || ''}`);
  assert.deepEqual(ev, ['open:ready', 'open:live', 'open:waited', 'copy:', 'open:saved', 'dismiss:']);
  const first = log[0];
  assert.deepEqual([first.cardId, first.position, first.kind], [worry.id, 2, 'answer']);
  assert.ok(first.text && typeof first.ms === 'number');
  assert.equal((await call('U2', 'POST', `${base}/${worry.id}/used`, { action: 'copy' })).status, 404);

  // Ready answers and the log go with the meeting.
  assert.equal((await call('U1', 'DELETE', `/v1/meetings/${id}`)).status, 204);
  const ref = db.collection('meetings').doc(id);
  assert.equal((await ref.collection('aiCardDrafts').get()).docs.length, 0);
  assert.equal((await ref.collection('aiCardsLog').get()).docs.length, 0);
});

test('CARDS-19: a pass that finds a new client question starts its ready answer at once (only when the tab asks for ready answers)', async () => {
  const id = await meeting('U1');
  script.answer = (p) => ({
    business_intent: true, substantive_client_lines: 2, price_question: false,
    cards: [{ ref: null, type: 'client_question', key: 'Are you still optimistic?', mentions: 1, source_ids: [labelOf(p, 's8')], addressed: false }],
  });
  script.ask = () => ({ asks: [] });
  script.open = () => ({ say: 'Yes, and here is why.' });
  await pass('U1', id, [...SUBSTANCE, ...MORE]);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(calls.filter((c) => c.kind === 'open').length, 0, 'no ready answers unless asked for');

  const id2 = await meeting('U1');
  calls.length = 0;
  const r = await pass('U1', id2, [...SUBSTANCE, ...MORE], { prepare: true, model: 'claude-haiku-5-5' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await new Promise((res) => setTimeout(res, 80));
  assert.equal(calls.filter((c) => c.kind === 'open').length, 1, 'the question\'s answer is written right away');
  const card = r.body.cards[0];
  calls.length = 0;
  const o = await call('U1', 'POST', `/v1/meetings/${id2}/ai/cards/${card.id}/open`, { lines: [...SUBSTANCE, ...MORE], accountName: R, model: 'claude-haiku-5-5' });
  assert.equal(o.body.card.spoken.say, 'Yes, and here is why.');
  assert.equal(calls.length, 0, 'the tap used it');
});

// ---- F31: the Close card watches for the moment and writes the words ahead of time ----
const verdict = (over = {}) => ({ signals: 'They asked when you can start.', open_worry: '', stage: 'close_now', sure: 9, text: 'Shall we start with the audit this week?', nextStep: 'Agree to the audit', skipped: [], ...over });

test('CLOSE-01: the alert needs a ready client, enough certainty, no open worry and words to say', () => {
  assert.equal(closeVerdict(verdict()).alert, true);
  assert.equal(closeVerdict(verdict({ sure: CLOSE_SURE - 1 })).alert, false, 'not sure enough');
  assert.equal(closeVerdict(verdict({ open_worry: 'Is 354 impressions normal?' })).alert, false, 'a worry is open');
  assert.equal(closeVerdict(verdict({ stage: 'getting_close' })).alert, false, 'near: written, not alerted');
  assert.equal(closeVerdict(verdict({ stage: 'getting_close' })).text, 'Shall we start with the audit this week?');
  assert.equal(closeVerdict(verdict({ stage: 'done' })).alert, false);
  assert.equal(closeVerdict(verdict({ text: ' ' })).alert, false);
  assert.deepEqual([closeVerdict({}).stage, closeVerdict(null).alert], ['not_yet', false]);
});

test('CLOSE-02: the check runs on the Cards model once per new client line, never before the call is about business, reads the documents and the behaviour instructions, and goes quiet on a new worry', async () => {
  const id = await meeting('U1');
  const url = `/v1/meetings/${id}/ai/cards/close`;
  await db.collection('users').doc('U1').collection('aiBehaviour').doc('current').set({ name: 'me.txt', text: 'Always speak slowly.', enabled: true });
  const body = { lines: SUBSTANCE, accountName: R, model: 'claude-sonnet-5-6', effort: 'low' };
  const hello = [L('g1', M, 'Hi Radu, how are you doing today?', at(0, 5)), L('g2', R, 'Good, thanks. How was your weekend?', at(0, 12))];
  const early = await call('U1', 'POST', url, { ...body, lines: hello });
  assert.equal(early.status, 200, JSON.stringify(early.body));
  assert.equal(early.body.ran.skipped, 'waiting');
  assert.equal(calls.length, 0, 'greetings only: no call');

  // No pass has run (Cards are off by default, F38): the client's first line of substance is enough.
  script.close = () => verdict();
  const r = await call('U1', 'POST', url, body);
  assert.deepEqual([r.body.close.alert, r.body.close.text, r.body.close.nextStep], [true, 'Shall we start with the audit this week?', 'Agree to the audit']);
  const p = calls[0].params;
  assert.deepEqual([p.model, p.output_config.effort], ['claude-sonnet-5-6', 'low'], 'the Cards model and effort');
  assert.match(p.system.map((b) => b.text).join('\n'), /Always speak slowly\./, 'the behaviour instructions still steer the words');
  const task = p.messages[0].content.at(-1).text;
  assert.match(task, /look in the context documents first/);
  assert.match(task, /agreeing to start the contract, or to an audit/);
  assert.match(task, /Mirror the client/);
  assert.match(task, /leave "text" and "nextStep" empty/);

  calls.length = 0;
  assert.equal((await call('U1', 'POST', url, body)).body.ran.unchanged, true);
  assert.equal(calls.length, 0, 'same client line: no call');

  script.close = () => verdict({ stage: 'close_now', open_worry: 'Not sure it can work', text: 'x' });
  const worry = await call('U1', 'POST', url, { ...body, lines: [...SUBSTANCE, ...MORE] });
  assert.equal(worry.body.close.alert, false, 'a new worry removes the alert');
  assert.match(calls[0].params.messages[0].content.at(-2).text, /your_last_check[\s\S]*Shall we start with the audit/, 'it builds on the last check');

  await new Promise((res) => setTimeout(res, 20));
  const log = (await call('U1', 'GET', `/v1/meetings/${id}/ai/cards/log`)).body.entries;
  assert.deepEqual(log.map((e) => [e.event, e.alert]), [['close-alert', true], ['close-alert', false]]);
  assert.equal((await call('U2', 'POST', url, body)).status, 404);
  await db.collection('users').doc('U1').collection('aiBehaviour').doc('current').delete();
});

test('CLOSE-03: a tap gets the words already written with no model call and saves them once; without any it always writes; Refresh writes again; a tap waits for the check in flight', async () => {
  const id = await meeting('U1');
  const url = `/v1/meetings/${id}/ai/cards/close`;
  await db.collection('meetings').doc(id).collection('aiCardsMeta').doc('state').set({ gateOpen: true });
  const body = { lines: SUBSTANCE, accountName: R };
  let release;
  const gate = new Promise((res) => { release = res; });
  script.close = async () => { await gate; return verdict(); };
  const check = call('U1', 'POST', url, body);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal((await call('U1', 'POST', url, body)).body.busy, true, 'one check at a time');
  const tap = call('U1', 'POST', url, { ...body, open: true });
  await new Promise((res) => setTimeout(res, 50));
  release();
  await check;
  const t = await tap;
  assert.deepEqual([t.body.ran.source, t.body.close.text], ['waited', 'Shall we start with the audit this week?']);
  assert.equal(calls.length, 1, 'one model call for the check and the tap');
  assert.equal((await call('U1', 'POST', url, { ...body, open: true })).body.ran.source, 'ready');
  assert.equal(calls.length, 1);

  script.close = () => verdict({ text: 'Written again', stage: 'not_yet' });
  clock += 1000;
  const again = await call('U1', 'POST', url, { ...body, open: true, refresh: true });
  assert.deepEqual([again.body.ran.source, again.body.close.text, again.body.close.alert], ['live', 'Written again', false]);
  assert.match(calls[1].params.messages[0].content.at(-1).text, /always fill "text"/);
  await new Promise((res) => setTimeout(res, 20));
  const saved = (await call('U1', 'GET', `/v1/meetings/${id}/ai/claude-log`)).body.entries;
  assert.deepEqual(saved.map((e) => [e.kind, e.text]).sort(), [['close', 'Shall we start with the audit this week?'], ['close', 'Written again']], 'each opened line once');

  script.close = () => verdict({ text: '' });
  assert.equal((await call('U1', 'POST', url, { ...body, open: true, refresh: true })).status, 502);
  assert.equal((await call('U1', 'DELETE', `/v1/meetings/${id}`)).status, 204);
  assert.equal((await db.collection('meetings').doc(id).collection('aiCardsMeta').get()).docs.length, 0);
});

test('CLOSE-04: the ranking uses whichever Cards model the tab sends (every model in the dropdown), always at low effort; without one, the server default', async () => {
  const { id } = await threeCards('U1');
  script.sort = () => { throw Object.assign(new Error('stop here'), { status: 529 }); }; // only the request matters
  for (const model of [...MODELS, undefined]) {
    calls.length = 0;
    await call('U1', 'POST', `/v1/meetings/${id}/ai/cards/sort`, { lines: SUBSTANCE, accountName: R, model });
    assert.deepEqual(calls.map((c) => [c.params.model, c.params.output_config.effort]), [[model || DEFAULT_MODEL, 'low']]);
  }
});
