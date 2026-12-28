import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { asyncHandler, httpError } from '../middleware/error.js';
import { EXTRACTABLE } from '../ai/assist.js';
import Anthropic from '@anthropic-ai/sdk';
import { outputFormat } from '../ai/outputFormat.js';
import { NO_SPEND } from '../ai/spend.js';
import { extractText } from '../ai/extract.js';
import { publicCapabilities } from '../ai/capabilities.js';
import { CHECK_SCHEMA, buildCheckRequest, mergeCheck, quickCheck, textHash } from '../ai/behaviourCheck.js';
import { AI_MESSAGES, mapAiError } from '../ai/errors.js';
import { logger } from '../logger.js';
import { normalizeText } from './contextDocsRouter.js';

// AI behaviour instructions: one document per user, written in their own words, that steers HOW
// Claude communicates in the Claude tab's four buttons (Q, A, Concerns,
// Close): tone, length, structure, pacing, conversational strategy, rules. It is kept
// apart from the meeting documents (contextDocsRouter.js), which decide WHAT Claude knows.
// Mounted at /v1/ai-behaviour behind requireAuth. Read on every assist request, so a change
// applies to the next click without restarting anything.
//
// Storage: users/{uid}/aiBehaviour/current
//   { name, mimeType, size, source: 'text'|'extracted'|'editor', text, chars, enabled, createdAt, updatedAt }
// Only the plain text is kept; an uploaded file itself is never stored.
//
//   GET    /   -> { instructions: {...} | null, limit, capabilities, check }
//   PUT    /   { name?, mimeType?, size?, text | data, enabled? }  create or replace (upload or editor)
//   PATCH  /   { enabled }                                        switch on or off
//   DELETE /   -> 204                                              restore the default behaviour
//   POST   /check -> { check }                                     Claude reviews the saved text
//
// capabilities: what instructions can and cannot change, the information sources and whether they
// are available (capabilities.js, the same lists the prompt uses). check: feedback on the saved
// instructions. Saving returns a quick check at once (pattern findings, status "quick"); the page
// then asks for the full review (POST /check, status "done"), stored with a hash of the text so an
// edit never shows a stale review.

// Instructions are sent with every click, so they are kept to a size a person can actually write
// and Claude can follow closely (about 5K tokens). Longer text is refused, never silently cut:
// a dropped rule would change behaviour without anyone noticing.
export const MAX_BEHAVIOUR_CHARS = 20_000;
const MAX_UPLOAD_BASE64 = 14 * 1024 * 1024; // ~10 MB file, like meeting documents
const EXTRACT_TIMEOUT_MS = 170_000;

const putSchema = z.object({
  name: z.string().trim().min(1).max(200).default('My instructions'),
  mimeType: z.string().max(150).default('text/plain'),
  size: z.number().int().nonnegative().optional(),
  source: z.enum(['upload', 'editor']).default('upload'),
  text: z.string().max(2_000_000).optional(),
  data: z.string().max(MAX_UPLOAD_BASE64).regex(/^[A-Za-z0-9+/]+=*$/, 'data must be base64').optional(),
  enabled: z.boolean().optional(),
}).strict().refine((b) => (b.text === undefined) !== (b.data === undefined), { message: 'send exactly one of text or data' });

const patchSchema = z.object({ enabled: z.boolean() }).strict();

const toMillis = (v) => (v == null ? null : typeof v.toMillis === 'function' ? v.toMillis() : v instanceof Date ? v.getTime() : Number(v) || null);

export function publicBehaviour(d) {
  if (!d) return null;
  return {
    name: d.name,
    mimeType: d.mimeType,
    source: d.source,
    text: d.text,
    chars: d.chars ?? (d.text || '').length,
    enabled: d.enabled !== false,
    createdAt: toMillis(d.createdAt),
    updatedAt: toMillis(d.updatedAt),
  };
}

// The review of the saved text: the stored full review when it was made for exactly this text,
// otherwise the instant pattern findings.
export function currentCheck(d) {
  if (!d || !String(d.text || '').trim()) return null;
  const stored = d.check;
  if (stored && stored.hash === textHash(d.text)) return { status: 'done', ...stored, checkedAt: toMillis(stored.checkedAt) };
  return { status: 'quick', hash: textHash(d.text), ...quickCheck(d.text) };
}

// The instructions the assistant should follow right now, or null (none saved, switched off, empty).
export async function activeBehaviour(db, uid) {
  const snap = await db.collection('users').doc(uid).collection('aiBehaviour').doc('current').get();
  if (!snap.exists) return null;
  const d = snap.data();
  if (d.enabled === false || !String(d.text || '').trim()) return null;
  return { name: d.name, text: d.text };
}

export function createAiBehaviourRouter({
  db, FieldValue, anthropic, model = 'claude-haiku-5-5',
  uploadsPerWindow = 30, windowMs = 10 * 60_000, extractTimeoutMs = EXTRACT_TIMEOUT_MS, checkTimeoutMs = 60_000,
  spend = NO_SPEND, // the cost counter (ai/spend.js)
}) {
  const reply = (d) => ({ instructions: publicBehaviour(d), limit: MAX_BEHAVIOUR_CHARS, capabilities: publicCapabilities(), check: currentCheck(d) });
  const router = Router();
  const refOf = (uid) => db.collection('users').doc(uid).collection('aiBehaviour').doc('current');

  const limiter = rateLimit({
    windowMs,
    limit: uploadsPerWindow,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ai-behaviour:${req.user.uid}`,
    handler: (req, res) => res.status(429).json({ error: 'rate_limited', message: 'Many changes in a short time. Try again in a few minutes.' }),
  });

  router.get('/', asyncHandler(async (req, res) => {
    const snap = await refOf(req.user.uid).get();
    res.json(reply(snap.exists ? snap.data() : null));
  }));

  router.put('/', limiter, asyncHandler(async (req, res) => {
    const body = putSchema.parse(req.body);
    let raw;
    let source;
    if (body.data !== undefined) {
      if (!EXTRACTABLE[body.mimeType]) {
        throw httpError(415, 'unsupported_type', 'This file type cannot be read. Upload text, Word, PowerPoint, Excel, PDF or image files.');
      }
      const r = await extractText({ anthropic, model, body, timeoutMs: extractTimeoutMs, what: 'Behaviour instructions', onUsage: (usage) => spend.record(req.user.uid, null, { feature: 'documents', model, usage }) });
      if (r.truncated) throw httpError(422, 'instructions_too_long', `These instructions are too long. Keep them under ${MAX_BEHAVIOUR_CHARS.toLocaleString('en')} characters (about ${Math.round(MAX_BEHAVIOUR_CHARS / 1800)} pages).`);
      raw = r.text;
      source = 'extracted';
    } else {
      raw = body.text;
      source = body.source === 'editor' ? 'editor' : 'text';
    }
    const text = normalizeText(raw);
    if (!text) throw httpError(422, 'empty_document', 'No readable text was found. Write at least one instruction.');
    if (text.length > MAX_BEHAVIOUR_CHARS) {
      throw httpError(422, 'instructions_too_long', `These instructions are ${text.length.toLocaleString('en')} characters long. Keep them under ${MAX_BEHAVIOUR_CHARS.toLocaleString('en')} so Claude can follow every one of them.`);
    }
    const ref = refOf(req.user.uid);
    const prev = await ref.get();
    await ref.set({
      name: body.name,
      mimeType: body.mimeType,
      ...(body.size !== undefined ? { size: body.size } : {}),
      source,
      text,
      chars: text.length,
      // Saving keeps the current on/off choice unless the request sets it; new instructions start on.
      enabled: body.enabled ?? (prev.exists ? prev.data().enabled !== false : true),
      createdAt: prev.exists ? prev.data().createdAt : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    const snap = await ref.get();
    res.status(prev.exists ? 200 : 201).json(reply(snap.data()));
  }));

  router.patch('/', limiter, asyncHandler(async (req, res) => {
    const body = patchSchema.parse(req.body);
    const ref = refOf(req.user.uid);
    const snap = await ref.get();
    if (!snap.exists) throw httpError(404, 'not_found', 'No AI behaviour instructions saved yet.');
    await ref.update({ enabled: body.enabled, updatedAt: FieldValue.serverTimestamp() });
    res.json(reply((await ref.get()).data()));
  }));

  // Claude reads the saved instructions against the product's real capabilities and says what it
  // will apply, how each source is set, and what it cannot follow. Stored until the text changes.
  router.post('/check', limiter, asyncHandler(async (req, res) => {
    z.object({}).strict().parse(req.body || {});
    const ref = refOf(req.user.uid);
    const snap = await ref.get();
    if (!snap.exists || !String(snap.data().text || '').trim()) throw httpError(404, 'not_found', 'No AI behaviour instructions saved yet.');
    const d = snap.data();
    const hash = textHash(d.text);
    if (d.check?.hash === hash) return res.json({ check: currentCheck(d) });
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    const params = buildCheckRequest({ model, text: d.text });
    params.output_config = { ...params.output_config, format: outputFormat(CHECK_SCHEMA) };
    let message;
    try {
      message = await anthropic.messages.parse(params, { signal: AbortSignal.timeout(checkTimeoutMs) });
    } catch (err) {
      if (err instanceof Anthropic.APIUserAbortError || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw httpError(504, 'ai_timeout', AI_MESSAGES.ai_timeout);
      }
      const { code, log } = mapAiError(err);
      logger[log]({ err: { name: err?.name, status: err?.status, message: err?.message } }, 'Behaviour check failed');
      throw httpError(code === 'ai_busy' ? 503 : 502, code, AI_MESSAGES[code] || AI_MESSAGES.ai_failed);
    }
    spend.record(req.user.uid, null, { feature: 'documents', model: params.model, usage: message.usage });
    if (message.stop_reason === 'refusal' || !message.parsed_output) throw httpError(502, 'empty_answer', AI_MESSAGES.empty_answer);
    // The text may have changed while Claude was reading it: store only a review of the current text.
    const latest = await ref.get();
    const check = { ...mergeCheck(message.parsed_output, d.text), hash, checkedAt: Date.now() };
    if (latest.exists && textHash(latest.data().text) === hash) await ref.update({ check });
    res.json({ check: { status: 'done', ...check } });
  }));

  router.delete('/', asyncHandler(async (req, res) => {
    await refOf(req.user.uid).delete();
    res.status(204).end();
  }));

  return router;
}
