import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import Anthropic from '@anthropic-ai/sdk';
import { outputFormat, isCutOff } from '../ai/outputFormat.js';
import { NO_SPEND } from '../ai/spend.js';
import { NO_BRIEFS } from '../ai/brief.js';
import { asyncHandler, httpError } from '../middleware/error.js';
import { logger } from '../logger.js';
import { isValidSegmentDocId } from '../lib/segments.js';
import { resolveTimeZone } from '../ai/transcript.js';
import { AI_MESSAGES, mapAiError } from '../ai/errors.js';
import { modelField, effortField, applyModelChoice, slowness, DEFAULT_EFFORT, costOf, usageOf } from '../ai/models.js';
import {
  ACTIONS, BUTTON_OUTPUT, MAX_CLIENT_LINES, buttonReply, docsNow, identifyUser, mergeTranscript, buildAssistRequest, isRepeatSuggestion,
} from '../ai/assist.js';
import { createSegmentCache, meetingDocs, meetingScreens, screenBlock } from '../ai/context.js';
import { fieldsSoFar, wholeSentences } from '../ai/lineSoFar.js';
import { activeBehaviour } from './aiBehaviourRouter.js';

// In-meeting assistant actions (the Claude tab in the Meet panel): the buttons Q (`next`),
// A (`answer`), Concerns (`concerns`) and Close (`close`). Mounted at /v1/meetings/:id/ai/assist behind
// requireAuth. Reads the meeting (ownership), the whole saved call (through the shared per-meeting
// segment cache, condensed for long calls by ai/context.js), and the user's active context
// documents for this meeting. Each answer is saved in meetings/{id}/aiAssist (ASSIST_LOG) for the
// meeting's interaction history (read by GET /ai/claude-log). The client sends its newest caption lines, which may not be
// saved yet, and the suggestions it already showed (so Q does not repeat itself).
//
// A client that accepts text/event-stream gets the line sentence by sentence while Claude writes it
// (F40): `line` { text so far, question? } after each finished sentence, then `done` with the same
// object the JSON reply has, or `error` { code, message }. Every other client gets the JSON reply. A
// request that fails before its first sentence is answered with the usual status and JSON error.

const TIMEOUT_MS = 45_000;
// meetings/{id}/aiAssist/{autoId}: { action, at, model, effort, text, question?, found?, why?, concern?, nextStep? }
export const ASSIST_LOG = 'aiAssist';

const lineSchema = z.object({
  id: z.string().refine(isValidSegmentDocId, 'invalid segment id'),
  speaker: z.string().max(200).optional(),
  ts: z.number().int().nonnegative(),
  text: z.string().max(4000),
});

const assistSchema = z.object({
  action: z.enum(ACTIONS),
  lines: z.array(lineSchema).max(MAX_CLIENT_LINES).default([]),
  previous: z.array(z.object({ action: z.enum(ACTIONS), text: z.string().max(2000) })).max(30).default([]),
  userName: z.string().max(200).optional(), // the platform's own name for the user (Google Meet)
  accountName: z.string().max(200).optional(), // the MeetMemo account's display name
  answerLanguage: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).optional(),
  timeZone: z.string().max(64).optional(),
  model: modelField,
  effort: effortField,
}).strict();

// The event stream of one press. Nothing is sent, not even the headers, before the first event.
function eventStream(res) {
  let open = true;
  res.on('close', () => { open = false; });
  return {
    get started() { return res.headersSent; },
    send(event, data) {
      if (!open) return;
      if (!res.headersSent) {
        res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() { if (open) res.end(); },
  };
}

export function createAssistRouter({
  db, FieldPath, anthropic, model = 'claude-haiku-5-5',
  perWindow = 40, windowMs = 10 * 60_000, timeoutMs = TIMEOUT_MS,
  segments = createSegmentCache({ FieldPath }), // shared with the Cards router (aiRouter.js)
  defaultEffort = DEFAULT_EFFORT, // when the request names none (config: AI_ASSIST_EFFORT)
  spend = NO_SPEND, // the cost counter (ai/spend.js)
  briefs = NO_BRIEFS, // one brief instead of a long set of documents (ai/brief.js)
}) {
  const router = Router({ mergeParams: true });
  const meetings = db.collection('meetings');

  async function ownedMeeting(req) {
    const ref = meetings.doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().ownerId !== req.user.uid) throw httpError(404, 'not_found', 'Meeting not found');
    return { ref, snap };
  }

  const limiter = rateLimit({
    windowMs,
    limit: perWindow,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ai-assist:${req.user.uid}`,
    handler: (req, res) => res.status(429).json({ error: 'ai_rate_limited', message: 'Many requests in a short time. Try again in a few minutes.' }),
  });

  router.post('/', limiter, asyncHandler(async (req, res) => {
    const live = /\btext\/event-stream\b/.test(req.get('accept') || '') ? eventStream(res) : null;
    try {
      const reply = await press(req, live);
      if (!live) { res.json(reply); return; }
      live.send('done', reply);
      live.end();
    } catch (err) {
      if (!live?.started) throw err;
      if (!err?.expose) logger.error({ err: { name: err?.name, message: err?.message } }, 'Assist stream failed');
      live.send('error', err?.expose ? { code: err.code, message: err.message } : { code: 'internal_error' });
      live.end();
    }
  }));

  // One press: the reply for the extension. `live`, when set, gets the line as it is written.
  async function press(req, live) {
    const body = assistSchema.parse(req.body);
    // Ownership first, before any other read or any model call.
    const { ref, snap } = await ownedMeeting(req);
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);

    // Read on every click: an edited or switched-off behaviour document applies immediately.
    const [savedLines, docs, behaviour, shown] = await Promise.all([
      segments.load(ref),
      meetingDocs(db, req.user.uid, ref.id),
      activeBehaviour(db, req.user.uid),
      meetingScreens(db, ref),
    ]);
    const lines = mergeTranscript({ savedLines, clientLines: body.lines });
    const { self } = identifyUser(lines, [body.userName, body.accountName, req.user.name]);
    const docsBlock = docsNow(await briefs.docsFor(req.user.uid, docs, ref.id), docs, lines, self);
    const timeZone = resolveTimeZone(body.timeZone);
    // What the shared screen showed (F18), if screen reading is on for this meeting.
    const screens = screenBlock(shown, { timeZone, latestTs: lines[lines.length - 1]?.ts || Date.now() });
    const usedEffort = body.effort || defaultEffort;
    let usedModel = model;

    // The finished sentences of the line so far. Once a sentence is out, the user may be reading it
    // aloud, so it is never taken back: a question that repeats an earlier one is held here instead
    // (and asked again below), and "there is no open question" waits for the whole reply.
    let onScreen = '';
    function show(json, retry) {
      const { found, question, text } = fieldsSoFar(json);
      if (!text || (body.action === 'answer' && found?.value === false)) return;
      const said = wholeSentences(text.value, text.closed);
      if (said.length <= onScreen.length) return;
      if (body.action === 'next' && !retry && isRepeatSuggestion(said, body.previous)) return;
      onScreen = said;
      live.send('line', { text: said, ...(body.action === 'answer' && question?.value ? { question: question.value } : {}) });
    }

    // One attempt at the model call; `avoid`, when set, names a reply just rejected as a repeat
    // (Q, F9) so the retry is told explicitly not to give it again.
    async function ask(avoid) {
      const params = applyModelChoice(buildAssistRequest({
        action: body.action,
        model,
        docsBlock,
        docs, // for the per-click relevant passages
        behaviour, // the user's AI behaviour instructions, or null for the default behaviour
        lines,
        meeting: snap.data(),
        userName: body.userName,
        // Every name the user may appear under in captions; assist.js matches them tolerantly.
        userNames: [body.accountName, req.user.name],
        previous: body.previous,
        avoid,
        screens,
        timeZone,
        answerLanguage: body.answerLanguage,
      }), { model: body.model, effort: usedEffort }, { fallback: model });
      usedModel = params.model;
      params.output_config = { ...params.output_config, format: outputFormat(BUTTON_OUTPUT) }; // one format for all four: one saved copy

      const startedAt = Date.now();
      let message;
      try {
        const options = { signal: AbortSignal.timeout(Math.round(timeoutMs * slowness({ model: usedModel, effort: usedEffort }, model))) };
        if (live) {
          const stream = anthropic.messages.stream(params, options);
          stream.on('text', (_, soFar) => show(soFar, !!avoid));
          message = await stream.finalMessage();
        } else {
          message = await anthropic.messages.parse(params, options);
        }
      } catch (err) {
        if (err instanceof Anthropic.APIUserAbortError || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw httpError(504, 'ai_timeout', AI_MESSAGES.ai_timeout);
        }
        const { code, log } = mapAiError(err);
        logger[log]({ err: { name: err?.name, status: err?.status, message: err?.message }, action: body.action }, 'Assist request failed');
        throw httpError(code === 'ai_busy' ? 503 : 502, code, AI_MESSAGES[code] || AI_MESSAGES.ai_failed);
      }
      const u = message.usage || {};
      logger.info({
        action: body.action, model: usedModel, effort: usedEffort, ms: Date.now() - startedAt, lines: lines.length, docs: docsBlock.used, docsState: docsBlock.state, behaviour: !!behaviour, retry: !!avoid,
        stopReason: message.stop_reason,
        usage: usageOf(u), usd: costOf(usedModel, usageOf(u)),
      }, 'Assist answered');

      spend.record(req.user.uid, ref.id, { feature: 'buttons', model: usedModel, usage: u });
      if (isCutOff(message)) throw httpError(502, 'ai_cut_off', AI_MESSAGES.ai_cut_off);
      if (message.stop_reason === 'refusal') throw httpError(422, 'ai_declined', AI_MESSAGES.ai_declined);
      const parsed = message.parsed_output;
      if (!parsed || !String(parsed.text || '').trim()) throw httpError(502, 'empty_answer', AI_MESSAGES.empty_answer);
      return buttonReply(body.action, parsed);
    }

    let out = await ask(null);
    // Q (F9): the prompt already says not to repeat <earlier_suggestions>, but a
    // fast, low-effort model sometimes does, especially when nothing new was said since the last
    // click. One retry, naming the rejected text, catches most of those; if it repeats again the
    // reply still goes out rather than failing the click. A line already on the screen stays.
    if (body.action === 'next' && !onScreen && isRepeatSuggestion(out.text, body.previous)) {
      try {
        const retried = await ask(out.text);
        if (!isRepeatSuggestion(retried.text, body.previous)) out = retried;
      } catch { /* keep the first reply: a repeat beats no answer */ }
    }

    // Instructions Claude could not follow on this click (rule A6), shown under the reply. Only the
    // user's own instructions can be "skipped"; without them the list is always empty.
    const skipped = behaviour && Array.isArray(out.skipped)
      ? out.skipped.filter((s) => String(s?.instruction || '').trim()).slice(0, 5)
        .map((s) => ({ instruction: String(s.instruction).trim().slice(0, 300), reason: String(s.reason || '').trim().slice(0, 300) }))
      : [];
    // Interaction history (F22): every answer is kept with the meeting, for the export and for
    // reviewing answer quality later. A failed write never costs the user the answer.
    try {
      await ref.collection(ASSIST_LOG).doc().set({
        action: body.action, at: Date.now(), model: usedModel, effort: usedEffort, text: String(out.text),
        ...(body.action === 'answer' ? { found: out.found !== false, question: String(out.question || '') } : {}),
        ...(body.action === 'next' ? { why: String(out.why || '') } : {}),
        ...(body.action === 'concerns' ? { concern: String(out.concern || '') } : {}),
        ...(body.action === 'close' ? { nextStep: String(out.nextStep || '') } : {}),
      });
    } catch (err) {
      logger.warn({ err: { name: err?.name, message: err?.message }, action: body.action }, 'Assist answer not saved');
    }
    return {
      action: body.action,
      ...out,
      skipped,
      model: usedModel,
      effort: usedEffort,
      context: { documents: docsBlock.used, omitted: docsBlock.omitted, cut: docsBlock.cut, lines: lines.length, behaviour: !!behaviour },
    };
  }

  return router;
}
