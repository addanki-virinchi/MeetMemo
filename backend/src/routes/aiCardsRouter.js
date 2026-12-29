import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { outputFormat, isCutOff } from '../ai/outputFormat.js';
import { NO_SPEND, SAVER_MODEL } from '../ai/spend.js';
import { asyncHandler, httpError } from '../middleware/error.js';
import { logger } from '../logger.js';
import { isValidSegmentDocId } from '../lib/segments.js';
import { resolveTimeZone } from '../ai/transcript.js';
import { AI_MESSAGES, mapAiError } from '../ai/errors.js';
import { modelField, effortField, applyModelChoice, slowness, costOf } from '../ai/models.js';
import { createSegmentCache, meetingDocs, meetingScreens, screenBlock, screensMark } from '../ai/context.js';
import { hit, miss } from '../ai/cacheStats.js';
import { mergeTranscript, identifyUser, findExcerpts, excerptsBlock } from '../ai/assist.js';
import { NO_BRIEFS } from '../ai/brief.js';
import { ASSIST_LOG } from './aiAssistRouter.js';
import {
  MIN_SUBSTANCE, ANSWER_PASS_OUTPUT, ASK_PASS_OUTPUT, OPEN_OUTPUT, ASK_OPEN_OUTPUT, OPEN_EFFORT,
  transcriptBlock, currentCardsBlock, askedBlock, buildPassRequest, buildOpenRequest,
  meaningfulClientLines, mergeAnswerPass, mergeAskPass, rankCards, trimCards, followUpAsk,
  isPriceQuestion, publicCard, passOutcome, withoutRetired, latestClientMark,
  DRAFT_TOP, cardRev, draftValid, draftTargets, draftWords,
  SORT_OUTPUT, buildSortRequest, sortable, sortMark, applySort, orderCards, sortLogEntry,
} from '../ai/cards.js';
import { CLOSING_OUTPUT, buildClosingRequest, closeVerdict, publicClose } from '../ai/closing.js';
import { activeBehaviour } from './aiBehaviourRouter.js';

// Version 3: the Cards tab. Mounted at /v1/meetings/:id/ai/cards behind requireAuth; every route
// checks meeting ownership first (404 for someone else's meeting, before any model call).
//
//   GET  /                 every card of the meeting (for the panel's restore and the export)
//   POST /pass             one background pass (the extension asks about every 5 s while the call
//                          is active): the answer pass, plus the ask pass when it is due (at most
//                          once a minute). Skipped without a model call when the client has said
//                          nothing new since the last completed pass (`ran.unchanged`). Returns the
//                          ranked list.
//   POST /sort             usefulness sort (F27): Haiku scores every open card 0-10 and marks
//                          duplicates, covered and stale ones; the order is computed from that
//                          (orderCards). Skipped without a model call when neither the client's
//                          newest line nor the open cards changed. Every sort is logged.
//   POST /ready            ready answers (F27): writes the spoken line of the top DRAFT_TOP cards in
//                          the background, so a tap shows it at once and costs no model call
//   POST /close            the Close card (F31, ai/closing.js): is this the moment to close, and the
//                          words for it, on the Cards model and effort. In the background it runs once
//                          per new client line; { open: true } is a tap: the line already written, at
//                          once, or a new one ({ refresh: true } always writes a new one)
//   GET  /log              the Learning Log of this meeting: sorts and card taps, oldest first
//   POST /seen             { ids } cards the user has seen in the open tab
//   POST /:cardId/prepare  short-lived suggestion only, never writes an interaction (older tabs)
//   POST /:cardId/open     writes the card's spoken line once (later taps return the same line);
//                          for an Ask card also `why` (what it uncovers) and `listenFor`. Uses the
//                          ready answer when there is one (or waits for the one being written).
//   POST /:cardId/dismiss  hides the card for good
//   POST /:cardId/used     { action: 'copy' } logs that the user used the card's words
//
// Storage (deleted with the meeting: DELETE /v1/meetings/:id is recursive):
//   meetings/{id}/aiCards/{cardId}      one card (see ai/cards.js publicCard for the fields)
//   meetings/{id}/aiCardsMeta/state     { gateOpen, substance, lastPass, priceAsked, lastAnswerAt,
//                                         lastAskAt, passes }
//   meetings/{id}/aiCardsMeta/sort      { at, mark, latestTs, scores: { id: { score, flag, dupOf } },
//                                         topId, model } the latest successful sort
//   meetings/{id}/aiCardsMeta/close     { mark, stage, sure, worry, signals, alert, text, nextStep,
//                                         model, effort, lang, at, logged } the latest closing check
//   meetings/{id}/aiCardDrafts/{cardId} { say, why?, listenFor?, rev, model, effort, lang, at }
//   meetings/{id}/aiCardsLog/{auto}     Learning Log: { event: sort | open | copy | dismiss | close-alert, at, ... }
// Transcript text is never stored here; cards hold key words and segment ids only.
//
// Documents: every active Meeting document is context for every call, used by topic (see
// CARDS_SYSTEM in ai/cards.js). There is no check of who the documents were written for: an older
// version stored a wrong-person `warning` in the state; it is never returned and is dropped when the
// state is next written.

const PASS_TIMEOUT_MS = 90_000; // high effort thinks first
const SORT_TIMEOUT_MS = 25_000; // low effort, no thinking: a sort that takes longer keeps the old order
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
const passSchema = z.object({ ...common, force: z.enum(['ask']).optional(), model: modelField, effort: effortField, prepare: z.boolean().optional() }).strict();
const openSchema = z.object({ ...common, model: modelField, position: z.number().int().min(0).max(1000).optional() }).strict();
const sortSchema = z.object({ ...common, model: modelField }).strict(); // model: the Cards choice (F31); effort stays low
const readySchema = z.object({ ...common, model: modelField }).strict();
const closeSchema = z.object({ ...common, model: modelField, effort: effortField, open: z.boolean().optional(), refresh: z.boolean().optional() }).strict();
const usedSchema = z.object({ action: z.enum(['copy']) }).strict();
const seenSchema = z.object({ ids: z.array(z.string().regex(CARD_ID)).max(200) }).strict();


export function createCardsRouter({
  db, FieldPath, anthropic, model = 'claude-haiku-5-5',
  perWindow = 240, windowMs = 10 * 60_000, now = () => Date.now(),
  passTimeoutMs = PASS_TIMEOUT_MS, openTimeoutMs = OPEN_TIMEOUT_MS, askEveryMs = ASK_EVERY_MS,
  segments = createSegmentCache({ FieldPath, now }), // shared with the Claude tab (aiRouter.js)
  defaultEffort = 'medium', // the passes' effort when the request names none (config: AI_CARDS_EFFORT)
  sortModel = 'claude-haiku-5-5', sortTimeoutMs = SORT_TIMEOUT_MS, // config: AI_CARDS_SORT_MODEL
  spend = NO_SPEND, // the cost counter and low-credit guard (ai/spend.js)
  briefs = NO_BRIEFS, // one brief instead of a long set of documents (ai/brief.js)
}) {
  const router = Router({ mergeParams: true });
  const meetings = db.collection('meetings');
  const running = new Map(); // meetingId -> pass promise (one pass at a time per meeting)
  const opening = new Map(); // meetingId/cardId -> open promise (the spoken line is written once)
  const sorting = new Map(); // meetingId -> sort promise (one at a time per meeting)
  const readying = new Map(); // meetingId -> ready promise
  const closing = new Map(); // meetingId -> closing check or tapped close (one at a time per meeting)
  const drafting = new Map(); // meetingId/cardId -> { rev, model, lang, job } a ready answer being written
  const newId = () => `k${crypto.randomBytes(8).toString('hex')}`;

  const limiter = rateLimit({
    windowMs,
    limit: perWindow,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ai-cards:${req.user.uid}`,
    handler: (req, res) => res.status(429).json({ error: 'ai_rate_limited', message: 'Many requests in a short time. Try again in a few minutes.' }),
  });

  // The closing check has its own allowance: it can never use up the one the cards need.
  const closeLimiter = rateLimit({
    windowMs,
    limit: Math.max(60, Math.round(perWindow / 2)),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ai-cards-close:${req.user.uid}`,
    handler: (req, res) => res.status(429).json({ error: 'ai_rate_limited', message: 'Many requests in a short time. Try again in a few minutes.' }),
  });

  async function ownedMeeting(req) {
    const ref = meetings.doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().ownerId !== req.user.uid) throw httpError(404, 'not_found', 'Meeting not found');
    return { ref, snap };
  }

  // The low-credit guard (F34): at the user's warning amount or less, all Cards work, taps included,
  // runs on the cheapest model. Decided here, so it also holds for an extension that is out of date.
  async function thrifty(req, body) {
    if (!(await spend.low(req.user.uid)) || tabModel(body) === SAVER_MODEL) return body;
    return { ...body, model: SAVER_MODEL };
  }

  async function loadCards(ref) {
    const snap = await ref.collection('aiCards').get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }
  async function loadState(ref) {
    const snap = await ref.collection('aiCardsMeta').doc('state').get();
    return snap.exists ? snap.data() : {};
  }
  async function loadSort(ref) {
    const snap = await ref.collection('aiCardsMeta').doc('sort').get();
    return snap.exists ? snap.data() : null;
  }
  async function loadDrafts(ref) {
    const snap = await ref.collection('aiCardDrafts').get();
    return new Map(snap.docs.map((d) => [d.id, d.data()]));
  }
  // The Learning Log (F27). Never in the way: a failed write is logged and dropped.
  function learn(ref, entry) {
    ref.collection('aiCardsLog').doc().set(entry).catch((err) => logger.warn({ err: { message: err?.message }, event: entry.event }, 'Learning Log write failed'));
  }
  // This meeting's documents: those for every meeting plus those uploaded for this one (ai/context.js).
  const activeDocs = (uid, meetingId) => meetingDocs(db, uid, meetingId);
  // The whole saved call (cached per meeting, read incrementally), merged with the client's newer
  // lines (same id: client wins).
  async function loadLines(ref, clientLines) {
    return mergeTranscript({ savedLines: await segments.load(ref), clientLines });
  }

  // `who`: { uid, meetingId } the cost is counted for.
  async function callModel(params, timeoutMs, what, who) {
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
    spend.record(who.uid, who.meetingId, { feature: 'cards', model: params.model, usage: u });
    if (isCutOff(message)) throw httpError(502, 'ai_cut_off', AI_MESSAGES.ai_cut_off);
    if (message.stop_reason === 'refusal') throw httpError(422, 'ai_declined', AI_MESSAGES.ai_declined);
    if (!message.parsed_output) throw httpError(502, 'empty_answer', AI_MESSAGES.empty_answer);
    return message.parsed_output;
  }

  const withFormat = (params, schema) => ({ ...params, output_config: { ...params.output_config, format: outputFormat(schema) } });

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

  // What the panel needs: the open cards in display order (with points, rank and, once sorted, score
  // and flag), why the list is what it is (`lastPass`: waiting for substance, or a completed pass;
  // see passOutcome in ai/cards.js), the ready answers that match the tab's Cards model and language,
  // and `at`, so the extension keeps the newest of overlapping replies.
  function view(cards, state, latestTs, { sort = null, drafts = null, model: m = null, lang = null } = {}) {
    const at = now();
    const ordered = orderCards(cards, latestTs || at, sort);
    const withDraft = (c) => {
      const d = drafts?.get(c.id);
      if (d && draftValid(d, c, { now: at, model: m, lang })) return { ...c, draft: draftWords(d) };
      // Existing extensions paint draft.say synchronously. Only a full draft can
      // satisfy /open, so a short reply never suppresses the detailed answer.
      const p = c.preview;
      if (c.kind === 'answer' && p?.say && p.model === m && p.lang === lang) {
        return { ...c, draft: { say: p.say } };
      }
      return c;
    };
    return {
      enabled: !!anthropic,
      gateOpen: !!state.gateOpen,
      needed: MIN_SUBSTANCE,
      lastPass: state.lastPass || null,
      cards: ordered.map((c) => publicCard(withDraft(c))),
      closed: cards.filter((c) => c.status !== 'open' || c.dismissed).length,
      sortedAt: sort?.at || null,
      at,
    };
  }
  const tabModel = (body) => (body.model || model); // the Cards model a tap would use
  const tabLang = (body) => body.answerLanguage || null;

  router.get('/', asyncHandler(async (req, res) => {
    const { ref } = await ownedMeeting(req);
    const [cards, state, sort] = await Promise.all([loadCards(ref), loadState(ref), loadSort(ref)]);
    const latest = Math.max(0, ...cards.map((c) => c.lastAt || 0));
    res.json({
      ...view(cards, state, latest, { sort }),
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
    const docsBlock = await briefs.docsFor(uid, docs, ref.id);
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
      const who = { uid, meetingId: ref.id };
      const base = { model, docsBlock, transcript, screens, asked, answerLanguage: body.answerLanguage };
      const [answerOut, askOut] = await Promise.all([
        callModel(withFormat(thinkParams(buildPassRequest({ ...base, pass: 'answer', cardsBlock: answerCards })), ANSWER_PASS_OUTPUT), passTimeoutMs, 'answer-pass', who)
          .catch((err) => { if (err.code !== 'ai_cut_off') throw err; ran.cutOff = true; return null; }),
        askDue ? callModel(withFormat(thinkParams(buildPassRequest({ ...base, pass: 'ask', cardsBlock: askCards })), ASK_PASS_OUTPUT), passTimeoutMs, 'ask-pass', who).catch((err) => { logger.warn({ code: err.code }, 'Ask pass failed'); return null; }) : null,
      ]);
      // Also after a cut-off reply (ran.cutOff): the same words would be cut off, and paid for, again.
      // The client's next words start a new pass; the cards stand as they are until then.
      next.clientMark = clientMark;
      next.screenMark = screenMark;
      if (!answerOut) {
        if (askOut) {
          after = mergeAskPass(after, askOut, { labelToSegment: transcript.labelToSegment, tsOf, now: now(), newId, refToId: askCards.refToId });
          ran.ask = true;
          next.lastAskAt = now();
          next.askMark = clientMark;
        }
      } else {
        ran.answer = true;
        next.lastAnswerAt = now();
        next.passes = (next.passes || 0) + 1;
        next.madeBy = { model: chosen.model || model, effort: chosen.effort }; // for the Learning Log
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
          after = mergeAnswerPass(after, answerOut, { ...ctx, refToId: answerCards.refToId, model: tabModel(body), lang: tabLang(body) });
          if (askOut) {
            after = mergeAskPass(after, askOut, { ...ctx, refToId: askCards.refToId });
            ran.ask = true;
            next.lastAskAt = now();
            next.askMark = clientMark;
          } else if (opening) {
            // The gate just opened: the first Ask cards come right after, not a minute later.
            const out = await callModel(withFormat(thinkParams(buildPassRequest({ ...base, pass: 'ask', cardsBlock: askCards })), ASK_PASS_OUTPUT), passTimeoutMs, 'ask-pass', who).catch(() => null);
            if (out) { after = mergeAskPass(after, out, { ...ctx, refToId: askCards.refToId }); ran.ask = true; next.lastAskAt = now(); next.askMark = clientMark; }
          }
        }
        next.lastPass = next.gateOpen
          ? passOutcome({ gateOpen: true, substance: Math.max(answerOut.substantive_client_lines, localSubstance), at: now() })
          : passOutcome({ gateOpen: false, substance: Math.min(answerOut.substantive_client_lines, localSubstance), by: 'model', at: now() });
      }
    }
    const extra = { model: tabModel(body), lang: tabLang(body) };
    if (ran.unchanged) {
      const [sort, drafts] = await Promise.all([loadSort(ref), loadDrafts(ref)]);
      return { ...view(cards, next, latestTs, { sort, drafts, ...extra }), ran }; // nothing written
    }
    // Remember the points and rank each open card had at this ranking (saved and exported).
    const ranked = new Map(rankCards(after, latestTs).map((c) => [c.id, c]));
    after = after.map((c) => (ranked.has(c.id) ? { ...c, points: ranked.get(c.id).points, rank: ranked.get(c.id).rank } : c));
    const stored = await writeCards(ref, cards, after);
    await ref.collection('aiCardsMeta').doc('state').set(next);
    // Read just before answering, so a sort that finished during this pass is in the reply.
    const [sort, drafts] = await Promise.all([loadSort(ref), loadDrafts(ref)]);
    // The client just asked a new question: start writing its answer now, before the sort and before
    // the tap (the tab asks for the rest with /ready). Never awaited here.
    if (body.prepare && anthropic && ran.answer && next.gateOpen) {
      const first = orderCards(stored, latestTs, sort)[0];
      if (first?.kind === 'answer' && first.type === 'client_question' && !draftValid(drafts.get(first.id), first, { now: now(), ...extra })) {
        const ctx = { lines, cards: stored, docsBlock, transcript, screens, timeZone, latestTs };
        ensureDraft(uid, ref, ctx, body, first).catch(() => {});
      }
    }
    return { ...view(stored, next, latestTs, { sort, drafts, ...extra }), ran };
  }

  router.post('/pass', limiter, asyncHandler(async (req, res) => {
    const asked = passSchema.parse(req.body);
    const { ref, snap } = await ownedMeeting(req);
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    const body = await thrifty(req, asked);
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
      res.json({ ...(await job), saver: body !== asked, creditLeft: await spend.lowLeft(req.user.uid) });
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
    learn(ref, { event: 'dismiss', at: now(), cardId: card.id, kind: card.kind, type: card.type || null, text: card.kind === 'ask' ? card.question || card.text : card.text });
    res.json({ card: publicCard({ ...card, dismissed: true, dismissedAt: card.dismissedAt || now() }) });
  }));

  // The user used a card's words (Copy). Logged only.
  router.post('/:cardId/used', asyncHandler(async (req, res) => {
    const body = usedSchema.parse(req.body || {});
    const { ref } = await ownedMeeting(req);
    const { card } = await cardOf(ref, req.params.cardId);
    learn(ref, { event: body.action, at: now(), cardId: card.id, kind: card.kind, type: card.type || null, text: card.kind === 'ask' ? card.question || card.text : card.text });
    res.json({ ok: true });
  }));

  // Share a generation with an overlapping click only when the actual model
  // inputs match (including merged captions, documents, screens and language).
  // Firestore remains the source of truth for user-opened cards. (Used by /prepare, which tabs from
  // before ready answers still call.)
  const drafts = new Map();
  function answerFor(key, params, preparing, who) {
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex');
    const cached = drafts.get(key);
    if (cached?.fingerprint === fingerprint && cached.expires > now()) return cached.job;
    if (!preparing) return callModel(params, openTimeoutMs, 'open', who);
    const entry = { fingerprint, expires: now() + 90_000 };
    const remove = () => { if (drafts.get(key) === entry) drafts.delete(key); };
    entry.job = callModel(params, openTimeoutMs, 'prepare', who).catch(err => { remove(); throw err; });
    drafts.set(key, entry);
    setTimeout(remove, 90_000).unref();
    if (drafts.size > 256) drafts.delete(drafts.keys().next().value);
    return entry.job;
  }

  // Everything a tap (or a ready answer) is written from: the whole call, documents, screen.
  async function openContext(req, body, ref, snap) {
    const [lines, cards, state, docs, shown, sort] = await Promise.all([loadLines(ref, body.lines), loadCards(ref), loadState(ref), activeDocs(req.user.uid, ref.id), meetingScreens(db, ref, now()), loadSort(ref)]);
    const timeZone = resolveTimeZone(body.timeZone);
    const transcript = transcriptBlock(lines, { names: [body.userName, body.accountName, req.user.name], timeZone, title: snap.data().title });
    const latestTs = lines[lines.length - 1]?.ts || now();
    const screens = screenBlock(shown, { timeZone, latestTs });
    return { lines, cards, state, sort, docs, docsBlock: await briefs.docsFor(req.user.uid, docs, ref.id), transcript, screens, timeZone, latestTs };
  }
  async function followContext(body, ref) {
    const [lines, cards, state, sort] = await Promise.all([loadLines(ref, body.lines), loadCards(ref), loadState(ref), loadSort(ref)]);
    return { lines, cards, state, sort, latestTs: lines[lines.length - 1]?.ts || now() };
  }
  // The same request a tap makes: the Cards model at OPEN_EFFORT, so a ready answer is as good as
  // one written on the tap.
  function openParams(ctx, body, card) {
    const { transcript } = ctx;
    const latest = [...ctx.lines].reverse().find((l) => !transcript.self.has(String(l.speaker ?? '').trim())) || null;
    // With a brief above, the exact words of the documents about this card come along.
    const about = [...ctx.lines.filter((l) => (card.sources || []).includes(l.id)), { speaker: '', text: `${card.text || ''} ${card.question || ''}` }];
    const excerpts = ctx.docsBlock.state === 'brief' ? excerptsBlock(findExcerpts(ctx.docs, about), ctx.docsBlock) : null;
    return withFormat(applyModelChoice(buildOpenRequest({
      model, docsBlock: ctx.docsBlock, excerpts, transcript, screens: ctx.screens, card, segmentToLabel: transcript.segmentToLabel, latest, answerLanguage: body.answerLanguage,
    }), { model: body.model, effort: OPEN_EFFORT }, { fallback: model }), card.kind === 'ask' ? ASK_OPEN_OUTPUT : OPEN_OUTPUT);
  }
  function wordsFrom(out, card) {
    const isAsk = card.kind === 'ask';
    const say = String(out.say || '').trim() || (isAsk ? card.question || card.text : '');
    if (!say) throw httpError(502, 'empty_answer', AI_MESSAGES.empty_answer);
    const words = { say: say.slice(0, 2000) };
    if (isAsk) {
      const why = String(out.why || '').trim().slice(0, 1000);
      const listenFor = String(out.listen_for || '').trim().slice(0, 1000);
      if (why) words.why = why;
      if (listenFor) words.listenFor = listenFor;
    }
    return words;
  }

  // Writes one card's ready answer (once per card version; a second caller shares the same job).
  function ensureDraft(uid, ref, ctx, body, card) {
    const key = `${ref.id}/${card.id}`;
    const rev = cardRev(card);
    const lang = tabLang(body);
    const cur = drafting.get(key);
    if (cur && cur.rev === rev && cur.model === tabModel(body) && cur.lang === lang) return cur.job;
    const params = openParams(ctx, body, card);
    const job = callModel(params, openTimeoutMs, 'ready', { uid, meetingId: ref.id }).then(async (out) => {
      const draft = { ...wordsFrom(out, card), rev, model: params.model, effort: OPEN_EFFORT, lang, at: now() };
      await ref.collection('aiCardDrafts').doc(card.id).set(draft);
      return draft;
    });
    const entry = { rev, model: tabModel(body), lang, job };
    drafting.set(key, entry);
    job.then(() => {}, (err) => logger.warn({ code: err?.code }, 'Ready answer failed')).finally(() => { if (drafting.get(key) === entry) drafting.delete(key); });
    return job;
  }
  // A ready answer for this card that a tap can use now (stored), or one being written (to wait for).
  async function readyWords(ref, body, card) {
    const m = tabModel(body);
    const lang = tabLang(body);
    const cur = drafting.get(`${ref.id}/${card.id}`);
    const snap = await ref.collection('aiCardDrafts').doc(card.id).get();
    const stored = snap.exists ? snap.data() : null;
    if (draftValid(stored, card, { now: now(), model: m, lang })) return { words: draftWords(stored), source: 'ready', model: stored.model };
    if (cur && cur.rev === cardRev(card) && cur.model === m && cur.lang === lang) {
      const d = await cur.job.catch(() => null);
      if (d) return { words: draftWords(d), source: 'waited', model: d.model };
    }
    return null;
  }

  async function writeSpoken(req, body, ref, snap, cref, card, preparing = false) {
    const cacheKey = JSON.stringify([req.user.uid, ref.id, card.id]);
    let words;
    let follow = null;
    let notes = {};
    let source = 'live';
    const isAsk = card.kind === 'ask';
    const ready = !preparing && anthropic ? await readyWords(ref, body, card) : null;
    if (isAsk && !anthropic) {
      words = { say: card.question || card.text }; // no Claude on this server: the question itself
      source = 'question';
    } else {
      // With a ready answer only the follow-up question is left to pick: no documents or screen needed.
      const ctx = ready ? await followContext(body, ref) : await openContext(req, body, ref, snap);
      if (ready) {
        words = ready.words;
        source = ready.source;
        notes = { model: ready.model, effort: OPEN_EFFORT };
      } else {
        const params = openParams(ctx, body, card);
        words = wordsFrom(await answerFor(cacheKey, params, preparing, { uid: req.user.uid, meetingId: ref.id }), card);
        // Which model wrote it, for the interaction history (F22).
        notes = { model: params.model, effort: OPEN_EFFORT };
      }
      if (!isAsk) {
        const priceAsked = (card.type === 'client_question' && isPriceQuestion(`${card.text} ${(card.sources || []).map((id) => ctx.lines.find((l) => l.id === id)?.text || '').join(' ')}`)) || !!ctx.state.priceAsked;
        follow = followUpAsk(card, orderCards(ctx.cards, ctx.latestTs, ctx.sort), { priceAsked });
      }
    }
    const at = now();
    const spoken = { say: words.say, ask: follow?.question || null, askCardId: follow?.id || null, ...(words.why ? { why: words.why } : {}), ...(words.listenFor ? { listenFor: words.listenFor } : {}), ...notes, at };
    if (preparing) return { id: card.id, spoken };
    drafts.delete(cacheKey);
    await cref.set({ spoken, opened: true, openedAt: at, seen: true, seenAt: card.seenAt || at }, { merge: true });
    return { card: { ...card, spoken, opened: true, openedAt: at, seen: true, seenAt: card.seenAt || at }, source };
  }

  router.post('/:cardId/prepare', limiter, asyncHandler(async (req, res) => {
    const asked = openSchema.parse(req.body || {});
    const { ref, snap } = await ownedMeeting(req);
    const body = await thrifty(req, asked);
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

  // A tap. Logged in the Learning Log with where the card was shown and how its words were got.
  function logOpen(ref, card, body, source, started) {
    learn(ref, {
      event: 'open', at: now(), cardId: card.id, kind: card.kind, type: card.type || null,
      text: card.kind === 'ask' ? card.question || card.text : card.text,
      position: body.position ?? null, rank: card.rank ?? null, source, ms: now() - started,
    });
  }

  router.post('/:cardId/open', limiter, asyncHandler(async (req, res) => {
    const started = now();
    const asked = openSchema.parse(req.body || {});
    const { ref, snap } = await ownedMeeting(req);
    const body = await thrifty(req, asked);
    const { cref, card } = await cardOf(ref, req.params.cardId);
    // Written once: after that the card never changes.
    if (card.spoken) { logOpen(ref, card, body, 'saved', started); res.json({ card: publicCard(card) }); return; }
    if (!anthropic && card.kind !== 'ask') throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable); // an Ask card falls back to its question
    const key = `${ref.id}/${card.id}`;
    const mine = !opening.has(key);
    if (mine) opening.set(key, writeSpoken(req, body, ref, snap, cref, card).finally(() => opening.delete(key)));
    const done = await opening.get(key);
    if (mine) logOpen(ref, card, body, done.source, started);
    res.json({ card: publicCard(done.card) });
  }));

  // ---- Usefulness sort (F27) ----
  async function runSort(req, body, ref, snap) {
    const [lines, cards, prev] = await Promise.all([loadLines(ref, body.lines), loadCards(ref), loadSort(ref)]);
    const timeZone = resolveTimeZone(body.timeZone);
    const transcript = transcriptBlock(lines, { names: [body.userName, body.accountName, req.user.name], timeZone, title: snap.data().title });
    const latestTs = lines[lines.length - 1]?.ts || now();
    const open = sortable(cards);
    const mark = sortMark(lines, transcript.self, cards);
    const ran = {};
    let sort = prev;
    if (open.length < 2) ran.skipped = 'few';
    else if (prev?.mark === mark) { ran.unchanged = true; hit('cards', { calls: 1 }); }
    else {
      const cardsBlock = currentCardsBlock(open, transcript.segmentToLabel);
      const chosen = body.model || sortModel;
      const params = withFormat(applyModelChoice(buildSortRequest({ model: chosen, transcript, cardsBlock, asked: askedBlock(cards) }), { model: chosen, effort: 'low' }, { fallback: sortModel, thinkingOff: true, minTokens: 3000 }), SORT_OUTPUT);
      const started = now();
      const out = await callModel(params, sortTimeoutMs, 'sort', { uid: req.user.uid, meetingId: ref.id });
      const { scores, topId } = applySort(out, cardsBlock.refToId);
      sort = { at: now(), mark, latestTs, scores, topId, model: params.model };
      // Positions before and after, as the panel would show them.
      const before = orderCards(cards, latestTs, prev);
      const after = orderCards(cards, latestTs, sort);
      await ref.collection('aiCardsMeta').doc('sort').set(sort);
      // `cards`' own model and effort too, so calls on different settings can be compared later.
      const { madeBy = null } = await loadState(ref);
      learn(ref, { ...sortLogEntry({ before, after, sort, at: sort.at, model: params.model, ms: now() - started }), madeBy });
      ran.sorted = true;
    }
    // The cards as they are now (a pass may have finished meanwhile), in the new order.
    const [fresh, state, drafts] = await Promise.all([ran.sorted ? loadCards(ref) : cards, loadState(ref), loadDrafts(ref)]);
    return { ...view(fresh, state, latestTs, { sort, drafts, model: tabModel(body), lang: tabLang(body) }), ran };
  }

  router.post('/sort', limiter, asyncHandler(async (req, res) => {
    const asked = sortSchema.parse(req.body || {});
    const { ref, snap } = await ownedMeeting(req);
    const body = await thrifty(req, asked);
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    if (sorting.has(ref.id)) { res.json({ busy: true, ran: {} }); return; }
    const job = runSort(req, body, ref, snap);
    sorting.set(ref.id, job);
    try { res.json(await job); } finally { sorting.delete(ref.id); }
  }));

  // ---- Ready answers (F27) ----
  async function runReady(req, body, ref, snap) {
    const ctx = await openContext(req, body, ref, snap);
    const m = tabModel(body);
    const lang = tabLang(body);
    let drafts = await loadDrafts(ref);
    const ordered = orderCards(ctx.cards, ctx.latestTs, ctx.sort);
    const targets = ctx.state.gateOpen ? draftTargets(ordered, drafts, { now: now(), model: m, lang, max: DRAFT_TOP }) : [];
    const results = await Promise.allSettled(targets.map((c) => ensureDraft(req.user.uid, ref, ctx, body, c)));
    const made = results.filter((r) => r.status === 'fulfilled').length;
    if (targets.length) drafts = await loadDrafts(ref);
    const [cards, sort] = targets.length ? await Promise.all([loadCards(ref), loadSort(ref)]) : [ctx.cards, ctx.sort];
    return { ...view(cards, ctx.state, ctx.latestTs, { sort, drafts, model: m, lang }), ran: { ready: made, failed: targets.length - made } };
  }

  router.post('/ready', limiter, asyncHandler(async (req, res) => {
    const asked = readySchema.parse(req.body || {});
    const { ref, snap } = await ownedMeeting(req);
    const body = await thrifty(req, asked);
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    if (readying.has(ref.id)) { res.json({ busy: true, ran: {} }); return; }
    const job = runReady(req, body, ref, snap);
    readying.set(ref.id, job);
    try { res.json(await job); } finally { readying.delete(ref.id); }
  }));

  // ---- The Close card (F31) ----
  async function runClose(req, body, ref, snap, waited) {
    const startedAt = now();
    const closeRef = ref.collection('aiCardsMeta').doc('close');
    const [closeSnap, state, lines] = await Promise.all([closeRef.get(), loadState(ref), loadLines(ref, body.lines)]);
    const prev = closeSnap.exists ? closeSnap.data() : null;
    const m = tabModel(body);
    const effort = body.effort || defaultEffort;
    const lang = tabLang(body);
    const names = [body.accountName, req.user.name];
    const { self } = identifyUser(lines, [body.userName, ...names]);
    const mark = latestClientMark(lines, self);

    if (!body.open) {
      // A pass opens the gate. While Cards are off there are none: then the same local check decides.
      const started = state.gateOpen || meaningfulClientLines(lines, self).length >= MIN_SUBSTANCE;
      if (!started || !mark) return { close: publicClose(prev), ran: { skipped: 'waiting' } };
      if (prev && prev.mark === mark && prev.model === m && prev.effort === effort && (prev.lang ?? null) === lang) return { close: publicClose(prev), ran: { unchanged: true } };
    }
    let next = prev;
    let source = waited ? 'waited' : 'ready';
    if (!body.open || body.refresh || !prev?.text || (prev.lang ?? null) !== lang) {
      source = 'live';
      const [docs, behaviour, shown] = await Promise.all([activeDocs(req.user.uid, ref.id), activeBehaviour(db, req.user.uid), meetingScreens(db, ref, now())]);
      const timeZone = resolveTimeZone(body.timeZone);
      const params = withFormat(applyModelChoice(buildClosingRequest({
        prev, asked: !!body.open, model, docs, docsBlock: await briefs.docsFor(req.user.uid, docs, ref.id), behaviour, lines, meeting: snap.data(),
        userName: body.userName, userNames: names, timeZone, answerLanguage: body.answerLanguage,
        screens: screenBlock(shown, { timeZone, latestTs: lines[lines.length - 1]?.ts || now() }),
      }), { model: body.model, effort }, { fallback: model }), CLOSING_OUTPUT);
      const verdict = closeVerdict(await callModel(params, passTimeoutMs, body.open ? 'close-open' : 'close-check', { uid: req.user.uid, meetingId: ref.id }));
      if (body.open && !verdict.text) throw httpError(502, 'empty_answer', AI_MESSAGES.empty_answer);
      next = { ...verdict, mark, model: params.model, effort, lang, at: now(), logged: prev?.logged || null };
      // When the alert came on or went away, and why: to check its timing later.
      if (!!prev?.alert !== next.alert) learn(ref, { event: 'close-alert', at: next.at, kind: 'close', alert: next.alert, stage: next.stage, sure: next.sure, text: next.worry || next.signals, model: next.model });
    }
    if (body.open) {
      learn(ref, { event: 'open', at: now(), kind: 'close', type: null, text: next.nextStep || next.text, source, ms: now() - startedAt });
      // The interaction history (F22): each line the user opened, once.
      if (next.logged !== next.at) {
        next = { ...next, logged: next.at };
        ref.collection(ASSIST_LOG).doc().set({ action: 'close', at: now(), model: next.model, effort: next.effort, text: next.text, nextStep: next.nextStep })
          .catch((err) => logger.warn({ err: { message: err?.message } }, 'Close answer not saved'));
      }
    }
    if (next !== prev) await closeRef.set(next);
    return { close: publicClose(next), ran: { source } };
  }

  router.post('/close', closeLimiter, asyncHandler(async (req, res) => {
    const asked = closeSchema.parse(req.body || {});
    const { ref, snap } = await ownedMeeting(req);
    const body = await thrifty(req, asked);
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    if (closing.has(ref.id) && !body.open) { res.json({ busy: true, ran: {} }); return; }
    // A tap waits for the check in flight: it is probably writing the very line the tap needs.
    let waited = false;
    while (closing.has(ref.id)) { waited = true; await closing.get(ref.id).catch(() => {}); }
    const job = runClose(req, body, ref, snap, waited);
    closing.set(ref.id, job);
    try { res.json({ ...(await job), saver: body !== asked, creditLeft: await spend.lowLeft(req.user.uid) }); } finally { closing.delete(ref.id); }
  }));

  // ---- Learning Log (F27) ----
  router.get('/log', asyncHandler(async (req, res) => {
    const { ref } = await ownedMeeting(req);
    const snap = await ref.collection('aiCardsLog').orderBy('at').limit(5000).get();
    res.json({ entries: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
  }));

  return router;
}
