import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { outputFormat } from '../ai/outputFormat.js';
import { NO_SPEND } from '../ai/spend.js';
import { asyncHandler, httpError } from '../middleware/error.js';
import { logger } from '../logger.js';
import { AI_MESSAGES, mapAiError } from '../ai/errors.js';
import { applyModelChoice, costOf } from '../ai/models.js';
import { invalidateScreens, meetingScreens } from '../ai/context.js';
import { hit, miss } from '../ai/cacheStats.js';
import {
  SCREEN_MEDIA, SCREEN_OUTPUT, PHASH, SIMILAR_BITS, buildScreenRequest, hamming, sameScreen, observationOf,
} from '../ai/screen.js';

// Customer-screen intelligence (2026-12-11). Mounted at /v1/meetings/:id/ai/screen behind
// requireAuth; every route checks meeting ownership first (404 otherwise).
//
//   POST /     { image (base64), mediaType, phash?, at? } (?tz=<IANA zone> for Drive names): one
//              changed frame of the meeting tab.
//              Answers { status, observation?, stats } where status is
//                cached     the same image was read before (sha256): nothing to do
//                similar    the picture hardly changed since the last reading (phash): nothing to do
//                busy       a frame of this meeting is being read right now
//                throttled  read less than minGapMs ago; the extension sends a newer frame later
//                none       nothing is being shared (video tiles only): nothing stored
//                merged     the same slide/sheet as the last observation: its lastSeenAt moves on
//                added      a new observation
//   GET /      { observations, stats } (newest last)
//   DELETE /   forgets every observation of the meeting (the user switched it off, or wants them gone)
//
// Company Drive (F23): when the server has Drive set up (drive.enabled), each "added" reading's
// image is also uploaded to the company Google Drive folder, in the background (drive/screenshots.js).
// Nothing else keeps the image, and frames with nothing shared ("none") are never uploaded.
//
// Storage (deleted with the meeting; never the image):
//   meetings/{id}/aiScreens/{obsId}      { kind, title, summary, facts, numbers, text, charts, ui, focus,
//                                          firstSeenAt, lastSeenAt, seen, sha }
//   meetings/{id}/aiScreensMeta/state    { recentShas, lastPhash, lastAnalyzedAt, stats }

export const MAX_SCREENS = 40; // per meeting; the oldest go first
export const MIN_GAP_MS = 6_000; // between two readings of one meeting
const RECENT_SHAS = 60;
const TIMEOUT_MS = 45_000;
const MAX_IMAGE_B64 = 7_000_000; // ~5 MB image; the extension sends ~150-400 KB JPEGs

const postSchema = z.object({
  image: z.string().min(16).max(MAX_IMAGE_B64).regex(/^[A-Za-z0-9+/]+=*$/, 'image must be base64'),
  mediaType: z.enum(SCREEN_MEDIA),
  phash: z.string().regex(PHASH).optional(),
  at: z.number().int().nonnegative().optional(),
}).strict();

const STAT_KEYS = ['frames', 'cached', 'similar', 'busy', 'throttled', 'none', 'merged', 'added', 'failed'];
const blankStats = () => Object.fromEntries(STAT_KEYS.map((k) => [k, 0]));

export function createScreenRouter({
  db, anthropic, model = 'claude-haiku-5-5', now = () => Date.now(), drive = null,
  perWindow = 240, windowMs = 10 * 60_000, minGapMs = MIN_GAP_MS, timeoutMs = TIMEOUT_MS,
  spend = NO_SPEND, // the cost counter (ai/spend.js)
}) {
  const router = Router({ mergeParams: true });
  const meetings = db.collection('meetings');
  const running = new Set(); // meeting ids being read right now

  const limiter = rateLimit({
    windowMs,
    limit: perWindow,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ai-screen:${req.user.uid}`,
    handler: (req, res) => res.status(429).json({ error: 'ai_rate_limited', message: 'Many screenshots in a short time.' }),
  });

  async function ownedMeeting(req) {
    const ref = meetings.doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists || snap.data().ownerId !== req.user.uid) throw httpError(404, 'not_found', 'Meeting not found');
    req.meeting = snap.data();
    return ref;
  }

  const stateRef = (ref) => ref.collection('aiScreensMeta').doc('state');
  async function loadState(ref) {
    const s = await stateRef(ref).get();
    const st = s.exists ? s.data() : {};
    return { recentShas: [], lastPhash: null, lastAnalyzedAt: 0, ...st, stats: { ...blankStats(), ...(st.stats || {}) } };
  }

  async function read(image, mediaType, who) {
    const params = applyModelChoice(buildScreenRequest({ model, mediaType, data: image }), { effort: 'low' }, { fallback: model, thinkingOff: true, minTokens: 2000 });
    params.output_config = { ...params.output_config, format: outputFormat(SCREEN_OUTPUT) };
    const started = now();
    let message;
    try {
      message = await anthropic.messages.parse(params, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (err instanceof Anthropic.APIUserAbortError || err?.name === 'TimeoutError' || err?.name === 'AbortError') throw httpError(504, 'ai_timeout', AI_MESSAGES.ai_timeout);
      const { code, log } = mapAiError(err);
      logger[log]({ err: { name: err?.name, status: err?.status, message: err?.message } }, 'Screen reading failed');
      throw httpError(code === 'ai_busy' ? 503 : 502, code, AI_MESSAGES[code] || AI_MESSAGES.ai_failed);
    }
    const u = message.usage || {};
    const usage = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0 };
    logger.info({ model: params.model, ms: now() - started, usage, usd: costOf(params.model, usage) }, 'Screen read');
    spend.record(who.uid, who.meetingId, { feature: 'screen', model: params.model, usage: u });
    if (message.stop_reason === 'refusal' || !message.parsed_output) return { shared_content: false };
    return message.parsed_output;
  }

  router.post('/', limiter, asyncHandler(async (req, res) => {
    const body = postSchema.parse(req.body);
    const ref = await ownedMeeting(req);
    if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
    const st = await loadState(ref);
    const at = body.at && Math.abs(body.at - now()) < 10 * 60_000 ? body.at : now();
    const sha = crypto.createHash('sha256').update(body.image).digest('hex');
    st.stats.frames += 1;
    const reply = async (status, extra = {}) => {
      if (status !== 'busy') st.stats[status] += 1;
      await stateRef(ref).set({ ...st, recentShas: st.recentShas.slice(-RECENT_SHAS) });
      res.json({ status, stats: st.stats, ...extra });
    };

    // Seen before: the exact same image, or a picture that hardly changed since the last reading.
    if (st.recentShas.includes(sha)) { hit('screen', { calls: 1 }); return reply('cached'); }
    if (body.phash && st.lastPhash && hamming(body.phash, st.lastPhash) <= SIMILAR_BITS) {
      hit('screen', { calls: 1 });
      st.recentShas.push(sha);
      return reply('similar');
    }
    if (running.has(ref.id)) { res.json({ status: 'busy', stats: st.stats }); return; }
    if (now() - (st.lastAnalyzedAt || 0) < minGapMs) return reply('throttled');

    running.add(ref.id);
    try {
      miss('screen');
      let out;
      try {
        out = await read(body.image, body.mediaType, { uid: req.user.uid, meetingId: ref.id });
      } catch (err) {
        st.stats.failed += 1;
        await stateRef(ref).set({ ...st, recentShas: st.recentShas.slice(-RECENT_SHAS) }).catch(() => {});
        throw err;
      }
      st.lastAnalyzedAt = now();
      st.recentShas.push(sha);
      if (body.phash) st.lastPhash = body.phash;
      if (!out.shared_content) return reply('none');

      const obs = observationOf(out);
      const list = await meetingScreens(db, ref, now());
      const last = list[list.length - 1];
      if (sameScreen(last, obs)) {
        // The same slide or sheet: keep the richer reading and move its time on.
        const merged = {
          ...last,
          ...(obs.facts.length >= (last.facts || []).length ? { facts: obs.facts } : {}),
          ...(obs.numbers.length >= (last.numbers || []).length ? { numbers: obs.numbers } : {}),
          ...(obs.charts.length >= (last.charts || []).length ? { charts: obs.charts } : {}),
          // UI state and focus describe this moment: the newest reading wins when it has one.
          ...(obs.ui ? { ui: obs.ui } : {}),
          ...(obs.focus ? { focus: obs.focus } : {}),
          lastSeenAt: Math.max(last.lastSeenAt || 0, at),
          seen: (last.seen || 1) + 1,
        };
        const { id, ...data } = merged;
        await ref.collection('aiScreens').doc(id).set(data);
        invalidateScreens(db, ref.id);
        return reply('merged', { observation: merged });
      }
      const doc = ref.collection('aiScreens').doc();
      const data = { ...obs, firstSeenAt: at, lastSeenAt: at, seen: 1, sha: sha.slice(0, 16) };
      await doc.set(data);
      // Keep the newest MAX_SCREENS.
      const extra = list.length + 1 - MAX_SCREENS;
      if (extra > 0) {
        const batch = db.batch();
        for (const o of list.slice(0, extra)) batch.delete(ref.collection('aiScreens').doc(o.id));
        await batch.commit();
      }
      invalidateScreens(db, ref.id);
      if (drive?.enabled) {
        // Background: the reply never waits for Drive, and upload() never rejects.
        const m = req.meeting || {};
        const started = m.createdAt?.toMillis?.() ?? (m.createdAt instanceof Date ? m.createdAt.getTime() : Number(m.createdAt) || at);
        void drive.upload({
          uid: req.user.uid, user: { name: req.user.name, email: req.user.email }, meetingId: ref.id,
          meetingTitle: m.title, meetingStartedAt: started, at, timeZone: typeof req.query.tz === 'string' ? req.query.tz : null,
          kind: obs.kind, title: obs.title, summary: obs.summary, image: body.image, mediaType: body.mediaType,
        });
      }
      return reply('added', { observation: { id: doc.id, ...data } });
    } finally {
      running.delete(ref.id);
    }
  }));

  router.get('/', asyncHandler(async (req, res) => {
    const ref = await ownedMeeting(req);
    const [list, st] = await Promise.all([meetingScreens(db, ref, now()), loadState(ref)]);
    res.json({ observations: list.map(({ sha, ...o }) => o), stats: st.stats });
  }));

  router.delete('/', asyncHandler(async (req, res) => {
    const ref = await ownedMeeting(req);
    const snap = await ref.collection('aiScreens').get();
    const batch = db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    batch.delete(stateRef(ref));
    await batch.commit();
    invalidateScreens(db, ref.id);
    res.status(204).end();
  }));

  return router;
}
