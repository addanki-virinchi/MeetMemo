import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { asyncHandler, httpError } from '../middleware/error.js';
import { logger } from '../logger.js';
import { isValidSegmentDocId } from '../lib/segments.js';
import { resolveTimeZone } from '../ai/transcript.js';
import { AI_MESSAGES, mapAiError } from '../ai/errors.js';
import { modelField, effortField, applyModelChoice, slowness, costOf } from '../ai/models.js';
import { createSegmentCache, meetingDocs, meetingScreens, screenBlock, screensMark } from '../ai/context.js';
import { hit, miss } from '../ai/cacheStats.js';
import { buildDocsBlock, mergeTranscript } from '../ai/assist.js';
import {
  MIN_SUBSTANCE, ANSWER_PASS_OUTPUT, ASK_PASS_OUTPUT, OPEN_OUTPUT, ASK_OPEN_OUTPUT, OPEN_EFFORT,
  transcriptBlock, currentCardsBlock, askedBlock, buildPassRequest, buildOpenRequest,
  meaningfulClientLines, mergeAnswerPass, mergeAskPass, rankCards, trimCards, followUpAsk,
  isPriceQuestion, publicCard, passOutcome, withoutRetired, latestClientMark,
} from '../ai/cards.js';

// Version 3: the Cards tab. Mounted at /v1/meetings/:id/ai/cards behind requireAuth; every route
// checks meeting ownership first (404 for someone else's meeting, before any model call).
//
//   GET  /                 every card of the meeting (for the panel's restore and the export)
//   POST /pass             one background pass (the extension asks about every 5 s while the call
//                          is active): the answer pass, plus the ask pass when it is due (at most
//                          once a minute). Skipped without a model call when the client has said
//                          nothing new since the last completed pass (`ran.unchanged`). Returns the
//                          ranked list.
//   POST /seen             { ids } cards the user has seen in the open tab
//   POST /:cardId/prepare  short-lived suggestion only, never writes an interaction
//   POST /:cardId/open     writes the card's spoken line once (later taps return the same line);
//                          for an Ask card also `why` (what it uncovers) and `listenFor`
//   POST /:cardId/dismiss  hides the card for good
//
// Storage (deleted with the meeting: DELETE /v1/meetings/:id is recursive):
//   meetings/{id}/aiCards/{cardId}      one card (see ai/cards.js publicCard for the fields)
//   meetings/{id}/aiCardsMeta/state     { gateOpen, substance, lastPass, priceAsked, lastAnswerAt,
//                                         lastAskAt, passes }
// Transcript text is never stored here; cards hold key words and segment ids only.
//
// Documents: every active Meeting document is context for every call, used by topic (see
// CARDS_SYSTEM in ai/cards.js). There is no check of who the documents were written for: an older
// version stored a wrong-person `warning` in the state; it is never returned and is dropped when the
// state is next written.

const PASS_TIMEOUT_MS = 90_000; // high effort thinks first
const OPEN_TIMEOUT_MS = 30_000; // scaled by slowness() for the model and effort
export const ASK_EVERY_MS = 60_000; // "the ask pass runs less often"
const CARD_ID = /^k[a-z0-9]{6,40}$/;

const lineSchema = z.object({
  id: z.string().refine(isValidSegmentDocId, 'invalid segment id'),
  speaker: z.string().max(200).optional(),
  ts: z.number().int().nonnegative(),
  text: z.string().max(4000),
});
const common = {
  lines: z.array(lineSchema).max(400).default([]),
  userName: z.string().max(200).optional(),
  accountName: z.string().max(200).optional(),
  answerLanguage: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/).optional(),
  timeZone: z.string().max(64).optional(),
};
const passSchema = z.object({ ...common, force: z.enum(['ask']).optional(), model: modelField, effort: effortField }).strict();
const openSchema = z.object({ ...common, model: modelField }).strict();
const seenSchema = z.object({ ids: z.array(z.string().regex(CARD_ID)).max(200) }).strict();


export function createCardsRouter({
  db, FieldPath, anthropic, model = 'claude-haiku-5-5',
  perWindow = 240, windowMs = 10 * 60_000, now = () => Date.now(),
  passTimeoutMs = PASS_TIMEOUT_MS, openTimeoutMs = OPEN_TIMEOUT_MS, askEveryMs = ASK_EVERY_MS,
  segments = createSegmentCache({ FieldPath, now }), // shared with the Claude tab (aiRouter.js)
  defaultEffort = 'high', // the passes' effort when the request names none (config: AI_CARDS_EFFORT)
}) {
  const router = Router({ mergeParams: true });
  const meetings = db.collection('meetings');
  const running = new Map(); // meetingId -> pass promise (one pass at a time per meeting)
  const opening = new Map(); // meetingId/cardId -> open promise (the spoken line is written once)
  const newId = () => `k${crypto.randomBytes(8).toString('hex')}`;

  const limiter = rateLimit({
    windowMs,
    limit: perWindow,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ai-cards:${req.user.uid}`,
    handler: (req, res) => res.status(429).json({ error: 'ai_rate_limited', message: 'Many requests in a short time. Try again in a few minutes.' }),
  });

  async function ownedMeeting(req) {
    const ref = meetings.doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().ownerId !== req.user.uid) throw httpError(404, 'not_found', 'Meeting not found');
    return { ref, snap };
  }

  async function loadCards(ref) {
    const snap = await ref.collection('aiCards').get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }
  async function loadState(ref) {
    const snap = await ref.collection('aiCardsMeta').doc('state').get();
    return snap.exists ? snap.data() : {};
  }
  // This meeting's documents: those for every meeting plus those uploaded for this one (ai/context.js).
  const activeDocs = (uid, meetingId) => meetingDocs(db, uid, meetingId);
  // The whole saved call (cached per meeting, read incrementally), merged with the client's newer
  // lines (same id: client wins).
  async function loadLines(ref, clientLines) {
    return mergeTranscript({ savedLines: await segments.load(ref), clientLines });
  }

  async function callModel(params, timeoutMs, what) {
    const started = now();
    let message;
    try {
      const factor = slowness({ model: params.model, effort: params.output_config?.effort });
      message = await anthropic.messages.parse(params, { signal: AbortSignal.timeout(Math.round(timeoutMs * factor)) });
    } catch (err) {
      if (err instanceof Anthropic.APIUserAbortError || err?.name === 'TimeoutError' || err?.name === 'AbortError') throw httpError(504, 'ai_timeout', AI_MESSAGES.ai_timeout);
      const { code, log } = mapAiError(err);
      logger[log]({ err: { name: err?.name, status: err?.status, message: err?.message }, what }, 'Cards request failed');
      throw httpError(code === 'ai_busy' ? 503 : 502, code, AI_MESSAGES[code] || AI_MESSAGES.ai_failed);
    }
    const u = message.usage || {};
    const usage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
    logger.info({ what, model: params.model, ms: now() - started, stopReason: message.stop_reason, usage, usd: costOf(params.model, usage) }, 'Cards model call');
    if (message.stop_reason === 'refusal') throw httpError(422, 'ai_declined', AI_MESSAGES.ai_declined);
    if (!message.parsed_output) throw httpError(502, 'empty_answer', AI_MESSAGES.empty_answer);
    return message.parsed_output;
  }

  const withFormat = (params, schema) => ({ ...params, output_config: { ...params.output_config, format: zodOutputFormat(schema) } });

  async function writeCards(ref, before, after) {
    const prev = new Map(before.map((c) => [c.id, JSON.stringify(c)]));
    const { keep, drop } = trimCards(after);
    const batch = db.batch();
    let n = 0;
    for (const c of keep) {
      if (prev.get(c.id) === JSON.stringify(c)) continue;
      const { id, ...data } = c;
      batch.set(ref.collection('aiCards').doc(id), data);
      n += 1;
    }
    for (const id of drop) { batch.delete(ref.collection('aiCards').doc(id)); n += 1; }
    if (n) await batch.commit();
    return keep;
  }

  // What the panel needs: the ranked open cards (with points and rank), and why the list is what it
  // is (`lastPass`: waiting for substance, or a completed pass; see passOutcome in ai/cards.js).
  function view(cards, state, latestTs) {
    const ranked = rankCards(cards, latestTs || now());
    return {
      enabled: !!anthropic,
      gateOpen: !!state.gateOpen,
      needed: MIN_SUBSTANCE,
      lastPass: state.lastPass || null,
      cards: ranked.map(publicCard),
      closed: cards.filter((c) => c.status !== 'open' || c.dismissed).length,
    };
  }

  router.get('/', asyncHandler(async (req, res) => {
    const { ref } = await ownedMeeting(req);
    const [cards, state] = await Promise.all([loadCards(ref), loadState(ref)]);
    const latest = Math.max(0, ...cards.map((c) => c.lastAt || 0));
    res.json({
      ...view(cards, state, latest),
      // Every card, ranked or not, oldest first: what is saved with the meeting and exported.
      all: cards.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).map(publicCard),
    });
  }));

  async function runPass(req, body, ref, snap) {
    const uid = req.user.uid;
    const [lines, cards, state, docs, shown] = await Promise.all([loadLines(ref, body.lines), loadCards(ref), loadState(ref), activeDocs(uid, ref.id), meetingScreens(db, ref, now())]);
    const names = [body.userName, body.accountName, req.user.name];
    const timeZone = resolveTimeZone(body.timeZone);
    const transcript = transcriptBlock(lines, { names, timeZone, title: snap.data().title });
    const docsBlock = buildDocsBlock(docs);
    const latest = lines[lines.length - 1];
    const latestTs = latest?.ts || now();
    // What the shared screen showed (F18): context for both passes, and a new reading counts as news.
    const screens = screenBlock(shown, { timeZone, latestTs });
    const screenMark = screensMark(shown);
    const tsOf = new Map(lines.map((l) => [l.id, l.ts]));
    const next = withoutRetired(state);
    const ran = { answer: false, ask: false };
    const chosen = { ...(body.model ? { model: body.model } : {}), effort: body.effort || defaultEffort };
    const thinkParams = (p) => applyModelChoice(p, chosen, { fallback: model, minTokens: 16_000 });

    // Cards start with the client's first business line, not after a number of them. The cheap
    // local check runs first (a client line that still says something once greetings and audio
    // checks are taken out); only then does the answer pass run, and its business_intent opens the
    // gate, in the same pass that makes the first cards. Once open, the gate stays open.
    const localSubstance = meaningfulClientLines(lines, transcript.self).length;
    const lastIsUser = latest && transcript.self.has(String(latest.speaker ?? '').trim());
    // Nothing new from the client since the last completed pass (the extension asks every few
    // seconds): the cards stand as they are, and no model call is paid for the same input again.
    // An ask pass that is due and has not yet seen the newest client line still runs.
    const clientMark = latestClientMark(lines, transcript.self);
    const askDueByTime = !next.lastAskAt || now() - next.lastAskAt >= askEveryMs;
    // With the gate still closed the same holds: the model already found no business intent in
    // exactly these lines.
    const unchanged = body.force !== 'ask' && !!clientMark && clientMark === next.clientMark
      && (next.screenMark ?? null) === screenMark
      && (!next.gateOpen || !askDueByTime || next.askMark === clientMark);
    let after = cards;
    if (unchanged) {
      ran.unchanged = true;
      hit('cards', { calls: 1 });
    } else if (localSubstance < MIN_SUBSTANCE && !next.gateOpen) {
      next.lastPass = passOutcome({ gateOpen: false, substance: localSubstance, by: 'local', at: now() });
    } else if (lastIsUser && next.gateOpen) {
      // The user is talking: nothing new from the client to act on. The last outcome stands.
    } else {
      const askDue = next.gateOpen && (body.force === 'ask' || askDueByTime);
      const answerCards = currentCardsBlock(cards, transcript.segmentToLabel, { kinds: ['answer'] });
      const askCards = currentCardsBlock(cards, transcript.segmentToLabel, { kinds: ['ask'] });
      const asked = askedBlock(cards);
      miss('cards');
      const base = { model, docsBlock, transcript, screens, asked, answerLanguage: body.answerLanguage };
      const [answerOut, askOut] = await Promise.all([
        callModel(withFormat(thinkParams(buildPassRequest({ ...base, pass: 'answer', cardsBlock: answerCards })), ANSWER_PASS_OUTPUT), passTimeoutMs, 'answer-pass'),
        askDue ? callModel(withFormat(thinkParams(buildPassRequest({ ...base, pass: 'ask', cardsBlock: askCards })), ASK_PASS_OUTPUT), passTimeoutMs, 'ask-pass').catch((err) => { logger.warn({ code: err.code }, 'Ask pass failed'); return null; }) : null,
      ]);
      ran.answer = true;
      next.clientMark = clientMark;
      next.screenMark = screenMark;
      next.lastAnswerAt = now();
      next.passes = (next.passes || 0) + 1;
      next.substance = answerOut.substantive_client_lines;
      next.priceAsked = !!answerOut.price_question;
      // A later pass that counts fewer lines (the model's count can wobble) never closes the gate
      // again or throws its cards away.
      // business_intent decides (an older model output without it falls back to the count).
      const intent = typeof answerOut.business_intent === 'boolean'
        ? answerOut.business_intent : answerOut.substantive_client_lines >= MIN_SUBSTANCE;
      if (next.gateOpen || intent) {
        const opening = !next.gateOpen;
        next.gateOpen = true;
        const ctx = { labelToSegment: transcript.labelToSegment, tsOf, now: now(), newId };
        after = mergeAnswerPass(after, answerOut, { ...ctx, refToId: answerCards.refToId });
        if (askOut) {
          after = mergeAskPass(after, askOut, { ...ctx, refToId: askCards.refToId });
          ran.ask = true;
          next.lastAskAt = now();
          next.askMark = clientMark;
        } else if (opening) {
          // The gate just opened: the first Ask cards come right after, not a minute later.
          const out = await callModel(withFormat(thinkParams(buildPassRequest({ ...base, pass: 'ask', cardsBlock: askCards })), ASK_PASS_OUTPUT), passTimeoutMs, 'ask-pass').catch(() => null);
          if (out) { after = mergeAskPass(after, out, { ...ctx, refToId: askCards.refToId }); ran.ask = true; next.lastAskAt = now(); next.askMark = clientMark; }
        }
      }
      next.lastPass = next.gateOpen
        ? passOutcome({ gateOpen: true, substance: Math.max(answerOut.substantive_client_lines, localSubstance), at: now() })
        : passOutcome({ gateOpen: false, substance: Math.min(answerOut.substantive_client_lines, localSubstance), by: 'model', at: now() });
    }
    if (ran.unchanged) return { ...view(cards, next, latestTs), ran }; // nothing written
    // Remember the points and rank each open card had at this ranking (saved and exported).
    const ranked = new Map(rankCards(after, latestTs).map((c) => [c.id, c]));
    after = after.map((c) => (ranked.has(c.id) ? { ...c, points: ranked.get(c.id).points, rank: ranked.get(c.id).rank } : c));
    const stored = await writeCards(ref, cards, after);
    await ref.collection('aiCardsMeta').doc('state').set(next);
    return { ...view(stored, next, latestTs), ran };
  }

  router.post('/pass', limiter, asyncHandler(async (req, res) => {
    const body = passSchema.parse(req.body);
    const { ref, snap } = await ownedMeeting(req);
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    const key = ref.id;
    if (running.has(key)) {
      // A pass is already running for this meeting: report the cards as they are (the caller runs
      // again once it finishes).
      const [cards, state] = await Promise.all([loadCards(ref), loadState(ref)]);
      res.json({ ...view(cards, state), busy: true, ran: { answer: false, ask: false } });
      return;
    }
    const job = runPass(req, body, ref, snap);
    running.set(key, job);
    try {
      res.json(await job);
    } finally {
      running.delete(key);
    }
  }));

  router.post('/seen', asyncHandler(async (req, res) => {
    const body = seenSchema.parse(req.body);
    const { ref } = await ownedMeeting(req);
    const at = now();
    const snaps = await Promise.all(body.ids.map((id) => ref.collection('aiCards').doc(id).get()));
    const batch = db.batch();
    let n = 0;
    for (const s of snaps) if (s.exists && !s.data().seen) { batch.update(s.ref, { seen: true, seenAt: at }); n += 1; }
    if (n) await batch.commit();
    res.json({ updated: n });
  }));

  async function cardOf(ref, cardId) {
    if (!CARD_ID.test(cardId)) throw httpError(404, 'card_not_found', 'Card not found');
    const snap = await ref.collection('aiCards').doc(cardId).get();
    if (!snap.exists) throw httpError(404, 'card_not_found', 'Card not found');
    return { cref: snap.ref, card: { id: snap.id, ...snap.data() } };
  }

  router.post('/:cardId/dismiss', asyncHandler(async (req, res) => {
    const { ref } = await ownedMeeting(req);
    const { cref, card } = await cardOf(ref, req.params.cardId);
    if (!card.dismissed) await cref.update({ dismissed: true, dismissedAt: now() });
    res.json({ card: publicCard({ ...card, dismissed: true, dismissedAt: card.dismissedAt || now() }) });
  }));

  // Share a generation with an overlapping click only when the actual model
  // inputs match (including merged captions, documents, screens and language).
  // Firestore remains the source of truth for user-opened cards.
  const drafts = new Map();
  function answerFor(key, params, preparing) {
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex');
    const cached = drafts.get(key);
    if (cached?.fingerprint === fingerprint && cached.expires > now()) return cached.job;
    if (!preparing) return callModel(params, openTimeoutMs, 'open');
    const entry = { fingerprint, expires: now() + 90_000 };
    const remove = () => { if (drafts.get(key) === entry) drafts.delete(key); };
    entry.job = callModel(params, openTimeoutMs, 'prepare').catch(err => { remove(); throw err; });
    drafts.set(key, entry);
    setTimeout(remove, 90_000).unref();
    if (drafts.size > 256) drafts.delete(drafts.keys().next().value);
    return entry.job;
  }

  async function writeSpoken(req, body, ref, snap, cref, card, preparing = false) {
    const cacheKey = JSON.stringify([req.user.uid, ref.id, card.id]);
    let say;
    let follow = null;
    let notes = {};
    const isAsk = card.kind === 'ask';
    if (isAsk && !anthropic) {
      say = card.question || card.text; // no Claude on this server: the question itself
    } else {
      const [lines, cards, state, docs, shown] = await Promise.all([loadLines(ref, body.lines), loadCards(ref), loadState(ref), activeDocs(req.user.uid, ref.id), meetingScreens(db, ref, now())]);
      const timeZone = resolveTimeZone(body.timeZone);
      const transcript = transcriptBlock(lines, { names: [body.userName, body.accountName, req.user.name], timeZone, title: snap.data().title });
      const screens = screenBlock(shown, { timeZone, latestTs: lines[lines.length - 1]?.ts || now() });
      const latest = [...lines].reverse().find((l) => !transcript.self.has(String(l.speaker ?? '').trim())) || null;
      const sourceText = (card.sources || []).map((id) => lines.find((l) => l.id === id)?.text || '').join(' ');
      const priceAsked = (card.type === 'client_question' && isPriceQuestion(`${card.text} ${sourceText}`)) || !!state.priceAsked;
      const params = withFormat(applyModelChoice(buildOpenRequest({
        model, docsBlock: buildDocsBlock(docs), transcript, screens, card, segmentToLabel: transcript.segmentToLabel, latest, answerLanguage: body.answerLanguage,
      }), { model: body.model, effort: OPEN_EFFORT }, { fallback: model }), isAsk ? ASK_OPEN_OUTPUT : OPEN_OUTPUT);
      const out = await answerFor(cacheKey, params, preparing);
      // Which model wrote it, for the interaction history (F22).
      notes = { model: params.model, effort: OPEN_EFFORT };
      say = String(out.say || '').trim() || (isAsk ? card.question || card.text : '');
      if (!say) throw httpError(502, 'empty_answer', AI_MESSAGES.empty_answer);
      if (isAsk) {
        const why = String(out.why || '').trim().slice(0, 1000);
        const listenFor = String(out.listen_for || '').trim().slice(0, 1000);
        notes = { ...notes, ...(why ? { why } : {}), ...(listenFor ? { listenFor } : {}) };
      } else {
        follow = followUpAsk(card, rankCards(cards, lines[lines.length - 1]?.ts || now()), { priceAsked });
      }
    }
    const at = now();
    const spoken = { say: say.slice(0, 2000), ask: follow?.question || null, askCardId: follow?.id || null, ...notes, at };
    if (preparing) return { id: card.id, spoken };
    drafts.delete(cacheKey);
    await cref.set({ spoken, opened: true, openedAt: at, seen: true, seenAt: card.seenAt || at }, { merge: true });
    return { ...card, spoken, opened: true, openedAt: at, seen: true, seenAt: card.seenAt || at };
  }

  router.post('/:cardId/prepare', limiter, asyncHandler(async (req, res) => {
    const body = openSchema.parse(req.body || {});
    const { ref, snap } = await ownedMeeting(req);
    const { cref, card } = await cardOf(ref, req.params.cardId);
    if (card.kind !== 'answer' || card.status !== 'open' || card.dismissed || card.spoken) {
      res.json({ draft: null });
      return;
    }
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    const key = [ref.id, card.id].join('/');
    if (opening.has(key)) { res.json({ draft: null }); return; }
    const draft = await writeSpoken(req, body, ref, snap, cref, card, true);
    res.json({ draft });
  }));

  router.post('/:cardId/open', limiter, asyncHandler(async (req, res) => {
    const body = openSchema.parse(req.body || {});
    const { ref, snap } = await ownedMeeting(req);
    const { cref, card } = await cardOf(ref, req.params.cardId);
    // Written once: after that the card never changes.
    if (card.spoken) { res.json({ card: publicCard(card) }); return; }
    if (!anthropic && card.kind !== 'ask') throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable); // an Ask card falls back to its question
    const key = `${ref.id}/${card.id}`;
    if (!opening.has(key)) opening.set(key, writeSpoken(req, body, ref, snap, cref, card).finally(() => opening.delete(key)));
    res.json({ card: publicCard(await opening.get(key)) });
  }));

  return router;
}
