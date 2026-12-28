// Model and effort picker: per-model request rules (backend/src/ai/models.js) and the assist
// route honouring a user's choice. No credentials or network are used. Run with: npm test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { applyModelChoice, slowness, EFFORTS, effortField, MODELS, modelField, currentModel, costOf } from '../src/ai/models.js';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { createAiRouter } from '../src/routes/aiRouter.js';
import { errorHandler, notFound } from '../src/middleware/error.js';
import { createFakeFirestore, FieldValue, FieldPath } from './fakeFirestore.js';

const base = { max_tokens: 400, messages: [] };

test('MOD-01: no choice keeps the server model at low effort', () => {
  const p = applyModelChoice(base, {}, { fallback: 'claude-haiku-5-5', thinkingOff: true });
  assert.equal(p.model, 'claude-haiku-5-5');
  assert.deepEqual(p.output_config, { effort: 'low' });
  assert.deepEqual(p.thinking, { type: 'disabled' });
  assert.equal(p.max_tokens, 400);
});

test('MOD-02: thinking-off routes use what each model accepts', () => {
  const haiku = applyModelChoice(base, { model: 'claude-haiku-5-5', effort: 'high' }, { fallback: 'claude-haiku-5-5', thinkingOff: true });
  assert.deepEqual(haiku.thinking, { type: 'disabled' });
  assert.equal(haiku.output_config.effort, 'high');
  assert.equal(haiku.max_tokens, 400);

  const opus = applyModelChoice(base, { model: 'claude-opus-5-6', effort: 'medium' }, { fallback: 'claude-haiku-5-5', thinkingOff: true });
  assert.equal(opus.thinking, undefined, 'Opus 5.6 cannot turn thinking off');
  assert.ok(opus.max_tokens >= 16_000, 'room for thinking before the answer');

  const opusLow = applyModelChoice(base, { model: 'claude-opus-5-6', effort: 'low' }, { fallback: 'claude-haiku-5-5', thinkingOff: true });
  assert.equal(opusLow.max_tokens, 4_000);
});

test('MOD-06: Sonnet 5.6 and Opus 5.6 only think adaptively: a thinking-off route leaves `thinking` out at every effort', () => {
  for (const model of ['claude-sonnet-5-6', 'claude-opus-5-6']) {
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      const p = applyModelChoice(base, { model, effort }, { fallback: 'claude-haiku-5-5', thinkingOff: true });
      assert.equal(p.model, model);
      assert.equal(p.thinking, undefined, `${model} ${effort}: disabled and between_tools are both a 400`);
      assert.equal(p.output_config.effort, effort, 'effort always sent');
      assert.ok(p.max_tokens >= (effort === 'low' ? 4_000 : 16_000), 'room for thinking');
    }
  }
  assert.ok(slowness({ model: 'claude-opus-5-6', effort: 'high' }) > slowness({ model: 'claude-sonnet-5-6', effort: 'high' }));
});

test('MOD-03: slower models and higher effort get longer timeouts', () => {
  assert.equal(slowness({}, 'claude-haiku-5-5'), 1);
  assert.ok(slowness({ model: 'claude-opus-5-6', effort: 'high' }) > slowness({ model: 'claude-sonnet-5-6', effort: 'medium' }));
  assert.ok(slowness({ model: 'claude-opus-5-6', effort: 'xhigh' }) > slowness({ model: 'claude-opus-5-6', effort: 'high' }));
});

test('MOD-05: Extra high (xhigh) is accepted, and thinking stays on there (Haiku and Sonnet refuse thinking-off above high)', () => {
  assert.deepEqual(EFFORTS, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(effortField.parse('xhigh'), 'xhigh');
  assert.throws(() => effortField.parse('max'), 'max is not offered');
  for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']) {
    const p = applyModelChoice(base, { model, effort: 'xhigh' }, { fallback: 'claude-haiku-5-5', thinkingOff: true });
    assert.equal(p.output_config.effort, 'xhigh', model);
    assert.equal(p.thinking, undefined, `${model}: no disabled / between_tools at xhigh`);
    assert.ok(p.max_tokens >= 16_000, `${model}: room for thinking`);
  }
  // At high, the thinking-off routes are unchanged.
  assert.deepEqual(applyModelChoice(base, { model: 'claude-haiku-5-5', effort: 'high' }, { thinkingOff: true }).thinking, { type: 'disabled' });
});

let server; let url; const calls = [];
before(async () => {
  const db = createFakeFirestore();
  const anthropic = {
    messages: {
      async parse(params) {
        calls.push(params);
        return { stop_reason: 'end_turn', parsed_output: { found: true, question: 'Price?', text: 'It is 1,200 EUR.' }, usage: {} };
      },
    },
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { uid: 'M1' }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({ db, FieldValue, FieldPath, anthropic, model: 'claude-haiku-5-5', assistPerWindow: 1000 }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath }));
  app.use(notFound);
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

const post = async (path, body) => {
  const res = await fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test('MOD-04: the assist route uses the picked model and effort and reports them back', async () => {
  const m = await post('/v1/meetings', { title: 'Pricing call', platform: 'googlemeet', segmentIdScheme: 2 });
  const r = await post(`/v1/meetings/${m.body.id}/ai/assist`, { action: 'answer', model: 'claude-sonnet-5-6', effort: 'medium' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.model, 'claude-sonnet-5-6');
  assert.equal(r.body.effort, 'medium');
  assert.equal(calls.at(-1).model, 'claude-sonnet-5-6');
  assert.equal(calls.at(-1).output_config.effort, 'medium');
  assert.equal(calls.at(-1).output_config.format.type, 'json_schema', 'structured output kept');

  const bad = await post(`/v1/meetings/${m.body.id}/ai/assist`, { action: 'answer', model: 'claude-fable-5-2' });
  assert.equal(bad.status, 400, 'models outside the picker are refused');
});

test('MOD-07: Sonnet 5.5 and Opus 5.5 are answered by their 5.6 version, in requests and in server settings', async () => {
  for (const [old, now] of Object.entries({ 'claude-sonnet-5-5': 'claude-sonnet-5-6', 'claude-opus-5-5': 'claude-opus-5-6' })) {
    assert.ok(!MODELS.includes(old));
    assert.equal(modelField.parse(old), now);
    assert.equal(currentModel(old), now);
    assert.equal(costOf(old, { output: 1_000_000 }), costOf(now, { output: 1_000_000 }), 'old answers keep their price, and it is the same');
  }
  assert.equal(currentModel('claude-haiku-5-5'), 'claude-haiku-5-5');
  assert.equal(currentModel(undefined), undefined);
  const m = await post('/v1/meetings', { title: 'Call', platform: 'googlemeet', segmentIdScheme: 2 });
  const r = await post(`/v1/meetings/${m.body.id}/ai/assist`, { action: 'answer', model: 'claude-opus-5-5' });
  assert.equal(r.status, 200);
  assert.equal(calls.at(-1).model, 'claude-opus-5-6');
});
