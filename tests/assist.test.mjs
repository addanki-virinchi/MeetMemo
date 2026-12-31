// Claude tab "Ask me anything" on the service-worker side (sync/assist-worker.js): the question is
// answered through POST /v1/meetings/:id/ai/ask and streamed back to the widget, never by
// opening another page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runClassic } from './harness.mjs';

function sseResponse(chunks, status = 200) {
  const enc = new TextEncoder();
  const body = new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close(); } });
  return new Response(body, { status, headers: { 'Content-Type': 'text/event-stream' } });
}

function engine(fetchImpl, { drained = [], user = { uid: 'A' } } = {}) {
  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  return ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async () => ({ meetmemo_prefs: { aiModel: 'claude-sonnet-5-6', aiEffort: 'medium' } }) },
    authority: { getUser: async () => user, getAuth: async () => ({ idToken: 'tok', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }), drain: async () => { drained.push(true); } },
    baseUrl: 'http://api.test',
    segmentDocId: async (id) => `s_${id}`,
    fetchImpl,
  });
}

test('ASSIST-ASK-01: a typed question streams its answer from /ai/ask', async () => {
  let request;
  const drained = [];
  const e = engine(async (url, opts) => {
    request = { url, opts };
    return sseResponse([
      'event: meta\ndata: {"threadId":"t1","lineCount":4}\n\n: ping\n\nevent: del',
      'ta\ndata: {"text":"The budget is "}\n\nevent: delta\ndata: {"text":"$5k [[cite:0]]"}\n\n',
      'event: done\ndata: {"status":"complete"}\n\n',
    ]);
  }, { drained });
  const seen = [];
  const r = await e.ask({ meeting: { sessionId: 's1' }, question: '  What budget did they mention?  ' }, (t) => seen.push(t));
  assert.equal(request.url, 'http://api.test/v1/meetings/m1/ai/ask');
  const body = JSON.parse(request.opts.body);
  assert.equal(body.question, 'What budget did they mention?');
  assert.equal(body.model, 'claude-sonnet-5-6');
  assert.equal(body.effort, 'medium');
  assert.equal(request.opts.headers.Authorization, 'Bearer tok');
  assert.equal(drained.length, 1, 'saved lines are uploaded before asking');
  assert.equal(r.text, 'The budget is $5k [[cite:0]]');
  assert.equal(r.threadId, 't1');
  assert.deepEqual(seen, ['The budget is ', 'The budget is $5k [[cite:0]]']);
});

test('ASSIST-ASK-02: follow-ups reuse the thread; server errors keep their code', async () => {
  let body;
  const e = engine(async (url, opts) => {
    body = JSON.parse(opts.body);
    return new Response(JSON.stringify({ error: 'no_transcript', message: 'nothing saved' }), { status: 409 });
  });
  await assert.rejects(e.ask({ meeting: { sessionId: 's1' }, question: 'Why?', threadId: 't1' }), (err) => err.code === 'no_transcript');
  assert.equal(body.threadId, 't1');
});

test('ASSIST-ASK-03: an error event in the stream rejects with its code', async () => {
  const e = engine(async () => sseResponse(['event: error\ndata: {"code":"ai_busy","message":"busy"}\n\n']));
  await assert.rejects(e.ask({ meeting: { sessionId: 's1' }, question: 'Hi' }), (err) => err.code === 'ai_busy');
});

test('ASSIST-ROLES-01: the action buttons send the account name so the backend can find the user on every platform', async () => {
  const sent = [];
  const e = engine(async (url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push(body);
    // A server from before accountName existed rejects the unknown field.
    if (body.accountName && sent.length === 1) return Response.json({ error: 'invalid_request', message: 'Unrecognized key' }, { status: 400 });
    return Response.json({ action: 'answer', found: true, question: 'q', text: 'Two weeks.' });
  }, { user: { uid: 'A', displayName: 'Alex Morgan' } });
  const r = await e.run({
    action: 'answer', meeting: { sessionId: 's1' }, userName: 'Alex M',
    lines: [{ sourceId: 'c1', speaker: 'Priya Shah', ts: 5, text: 'How long would onboarding take?' }],
  });
  assert.equal(r.text, 'Two weeks.');
  assert.equal(sent[0].accountName, 'Alex Morgan');
  assert.equal(sent[0].userName, 'Alex M');
  assert.equal(sent.length, 2, 'retried once for an older server');
  assert.equal(sent[1].accountName, undefined);
  assert.equal(sent[1].lines[0].speaker, 'Priya Shah');

  // Other validation errors are not retried.
  const once = [];
  const e2 = engine(async (url, opts) => { once.push(opts); return Response.json({ error: 'invalid_request' }, { status: 400 }); });
  await assert.rejects(e2.run({ action: 'next', meeting: { sessionId: 's1' }, lines: [] }), { code: 'invalid_request' });
  assert.equal(once.length, 1);
});

test('LINE-06: a button asks for the line as it is written; an older server that answers with JSON still works', async () => {
  let headers;
  const e = engine(async (url, opts) => {
    headers = opts.headers;
    return sseResponse(['event: line\ndata: {"text":"It is 400.","question":"Cost?"}\n\nevent: li', 'ne\ndata: {"text":"It is 400. Shall we start?","question":"Cost?"}\n\n', 'event: done\ndata: {"action":"answer","found":true,"text":"It is 400. Shall we start?"}\n\n']);
  });
  const msg = { action: 'answer', meeting: { sessionId: 's1' }, lines: [] };
  const seen = [];
  const r = await e.run(msg, (l) => seen.push(l.text));
  assert.equal(headers.Accept, 'text/event-stream');
  assert.deepEqual(seen, ['It is 400.', 'It is 400. Shall we start?']);
  assert.equal(r.text, 'It is 400. Shall we start?');

  const old = engine(async () => Response.json({ action: 'answer', found: true, text: 'Two weeks.' }));
  assert.equal((await old.run(msg, () => assert.fail('nothing to show early'))).text, 'Two weeks.');

  const failed = engine(async () => sseResponse(['event: line\ndata: {"text":"It is"}\n\nevent: error\ndata: {"code":"ai_cut_off","message":"cut"}\n\n']));
  await assert.rejects(failed.run(msg, () => {}), { code: 'ai_cut_off' });
  const dropped = engine(async () => sseResponse(['event: line\ndata: {"text":"It is 400."}\n\n']));
  await assert.rejects(dropped.run(msg, () => {}), { code: 'network' });
});
