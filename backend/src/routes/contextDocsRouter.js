import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import crypto from 'node:crypto';
import { asyncHandler, httpError } from '../middleware/error.js';
import { EXTRACTABLE } from '../ai/assist.js';
import { extractText } from '../ai/extract.js';
import { NO_SPEND } from '../ai/spend.js';
import { NO_BRIEFS } from '../ai/brief.js';
import { invalidateDocs } from '../ai/context.js';
import { hit, miss } from '../ai/cacheStats.js';

// Meeting context documents: anything the user wants Claude to know during their calls (client
// background, requirements, product details, agenda, prepared questions, notes, screenshots).
// Uploaded on the Meetings page; every *active* document is read by both AI workflows: the Claude
// tab (aiAssistRouter.js) and the Cards passes (aiCardsRouter.js), through ai/context.js meetingDocs.
// Mounted at /v1/context-docs behind requireAuth.
//
// Storage: users/{uid}/contextDocs/{docId}
//   { name, mimeType, size, kind: 'text'|'document'|'image', source: 'text'|'extracted', text,
//     chars, truncated, active, status: 'processing'|'ready', hash, meetingId, createdAt, updatedAt }
// Only the extracted plain text is kept; the original file is never stored.
//   meetingId  null: used in every meeting; a meeting id: used in that meeting only (the meeting
//              must be the user's; its documents are deleted with it)
//   hash       sha256 of the uploaded content: the same file uploaded again is not stored or read
//              by Claude again (same scope: the existing document is returned; another scope: its
//              text is reused without a new extraction)
//   status     'processing' while Claude reads a PDF or image (other views list it as such and the
//              AI ignores it); 'ready' after. A failed read removes the document.

export const MAX_DOCS_PER_USER = 20;
export const MAX_DOC_CHARS = 200_000; // about 50K tokens per document
const MAX_DOC_BYTES = 900_000; // Firestore documents are limited to 1 MiB
const MAX_UPLOAD_BASE64 = 14 * 1024 * 1024; // ~10 MB file; the route's JSON limit is 15 MB
const EXTRACT_TIMEOUT_MS = 170_000;

const DOC_ID = /^[A-Za-z0-9_-]{1,64}$/;

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  mimeType: z.string().max(150).default('application/octet-stream'),
  size: z.number().int().nonnegative().optional(),
  text: z.string().max(2_000_000).optional(),
  data: z.string().max(MAX_UPLOAD_BASE64).regex(/^[A-Za-z0-9+/]+=*$/, 'data must be base64').optional(),
  meetingId: z.string().regex(DOC_ID).nullable().optional(),
}).strict().refine((b) => (b.text === undefined) !== (b.data === undefined), { message: 'send exactly one of text or data' });

const patchSchema = z.object({
  active: z.boolean().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  meetingId: z.string().regex(DOC_ID).nullable().optional(),
}).strict();

const kindOf = (mimeType, extracted) => (/^image\//.test(String(mimeType || '')) ? 'image' : extracted ? 'document' : 'text');
export const contentHash = (body) => crypto.createHash('sha256').update(body.data !== undefined ? `data:${body.data}` : `text:${body.text}`).digest('hex');

const toMillis = (v) => (v == null ? null : typeof v.toMillis === 'function' ? v.toMillis() : v instanceof Date ? v.getTime() : Number(v) || null);

// Plain text tidied for storage: normalized newlines, no NULs or long blank runs.
export function normalizeText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

// Fits text into one Firestore document; says whether anything was cut.
export function fitText(text) {
  let out = text.length > MAX_DOC_CHARS ? text.slice(0, MAX_DOC_CHARS) : text;
  while (Buffer.byteLength(out, 'utf8') > MAX_DOC_BYTES) out = out.slice(0, Math.floor(out.length * 0.9));
  return { text: out, truncated: out.length < text.length };
}

export function publicDoc(id, d) {
  return {
    id,
    name: d.name,
    mimeType: d.mimeType,
    size: d.size ?? null,
    source: d.source,
    chars: d.chars ?? (d.text || '').length,
    truncated: !!d.truncated,
    active: d.active !== false,
    preview: String(d.text || '').slice(0, 280),
    kind: d.kind || kindOf(d.mimeType, d.source === 'extracted'),
    status: d.status || 'ready',
    meetingId: d.meetingId || null,
    hash: d.hash ? String(d.hash).slice(0, 16) : null,
    createdAt: toMillis(d.createdAt),
    uploadedAt: toMillis(d.createdAt),
    updatedAt: toMillis(d.updatedAt),
  };
}

export function createContextDocsRouter({
  db, FieldValue, anthropic, model = 'claude-haiku-5-5',
  uploadsPerWindow = 20, windowMs = 10 * 60_000, extractTimeoutMs = EXTRACT_TIMEOUT_MS,
  spend = NO_SPEND, // the cost counter (ai/spend.js)
  briefs = NO_BRIEFS, // the briefs written from these documents (ai/brief.js)
}) {
  const router = Router();
  const docsOf = (uid) => db.collection('users').doc(uid).collection('contextDocs');

  // A document can be tied to one of the user's own meetings only (404 otherwise, as everywhere).
  async function checkMeeting(uid, meetingId) {
    if (!meetingId) return;
    const snap = await db.collection('meetings').doc(meetingId).get();
    if (!snap.exists || snap.data().ownerId !== uid) throw httpError(404, 'not_found', 'Meeting not found');
  }

  async function ownedDoc(req) {
    if (!DOC_ID.test(req.params.docId)) throw httpError(404, 'not_found', 'Document not found');
    const ref = docsOf(req.user.uid).doc(req.params.docId);
    const snap = await ref.get();
    if (!snap.exists) throw httpError(404, 'not_found', 'Document not found');
    return { ref, snap };
  }

  const uploadLimiter = rateLimit({
    windowMs,
    limit: uploadsPerWindow,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `ctx-upload:${req.user.uid}`,
    handler: (req, res) => res.status(429).json({ error: 'rate_limited', message: 'Many uploads in a short time. Try again in a few minutes.' }),
  });

  router.get('/', asyncHandler(async (req, res) => {
    const snap = await docsOf(req.user.uid).get();
    const items = snap.docs.map((d) => publicDoc(d.id, d.data())).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    res.json({ items, limit: MAX_DOCS_PER_USER });
  }));

  // PDFs and images become text with Claude (ai/extract.js).
  const extract = (body, uid) => extractText({ anthropic, model, body, timeoutMs: extractTimeoutMs, onUsage: (usage) => spend.record(uid, null, { feature: 'documents', model, usage }) });

  router.post('/', uploadLimiter, asyncHandler(async (req, res) => {
    const body = createSchema.parse(req.body);
    const meetingId = body.meetingId || null;
    await checkMeeting(req.user.uid, meetingId);
    const col = docsOf(req.user.uid);
    const existing = await col.get();
    const hash = contentHash(body);
    const same = existing.docs.filter((d) => d.data().hash === hash && (d.data().status || 'ready') === 'ready');
    // The same file again for the same scope: nothing new to store or read.
    const twin = same.find((d) => (d.data().meetingId || null) === meetingId);
    if (twin) {
      hit('documents', { calls: body.data !== undefined ? 1 : 0 });
      res.status(200).json({ ...publicDoc(twin.id, twin.data()), duplicate: true });
      return;
    }
    if (existing.size >= MAX_DOCS_PER_USER) {
      throw httpError(409, 'too_many_documents', `You can keep up to ${MAX_DOCS_PER_USER} documents. Delete one you no longer need first.`);
    }
    if (body.data !== undefined && !EXTRACTABLE[body.mimeType]) {
      throw httpError(415, 'unsupported_type', 'This file type cannot be read. Upload text, Word, PowerPoint, Excel, PDF or image files.');
    }
    const extracted = body.data !== undefined;
    const ref = col.doc();
    const base = {
      name: body.name,
      mimeType: body.mimeType,
      ...(body.size !== undefined ? { size: body.size } : {}),
      kind: kindOf(body.mimeType, extracted),
      source: extracted ? 'extracted' : 'text',
      hash,
      meetingId,
      active: true,
      createdAt: FieldValue.serverTimestamp(),
    };
    let raw;
    let extractCut = false;
    const reuse = same[0]?.data();
    if (reuse) {
      // Read before (for another scope): reuse its text, no second extraction.
      hit('documents', { calls: extracted ? 1 : 0 });
      raw = reuse.text;
      extractCut = !!reuse.truncated;
    } else if (extracted) {
      miss('documents');
      invalidateDocs(db, req.user.uid); // other views see it as "processing"
      await ref.set({ ...base, status: 'processing', text: '', chars: 0, truncated: false, updatedAt: FieldValue.serverTimestamp() });
      try {
        const r = await extract(body, req.user.uid);
        raw = r.text;
        extractCut = r.truncated;
      } catch (err) {
        await ref.delete().catch(() => {});
        invalidateDocs(db, req.user.uid);
        throw err;
      }
    } else {
      raw = body.text;
    }
    const normalized = normalizeText(raw);
    if (!normalized) {
      await ref.delete().catch(() => {});
      throw httpError(422, 'empty_document', 'No readable text was found in this file.');
    }
    const { text, truncated } = fitText(normalized);
    await ref.set({
      ...base,
      status: 'ready',
      text,
      chars: text.length,
      truncated: truncated || extractCut,
      updatedAt: FieldValue.serverTimestamp(),
    });
    invalidateDocs(db, req.user.uid); // both AI workflows see the new document on their next call
    const snap = await ref.get();
    res.status(201).json(publicDoc(ref.id, snap.data()));
  }));

  router.patch('/:docId', asyncHandler(async (req, res) => {
    const body = patchSchema.parse(req.body);
    const { ref } = await ownedDoc(req);
    if (body.meetingId) await checkMeeting(req.user.uid, body.meetingId);
    await ref.update({ ...body, updatedAt: FieldValue.serverTimestamp() });
    invalidateDocs(db, req.user.uid); // switched off / moved: never used from a stale list
    const snap = await ref.get();
    res.json(publicDoc(ref.id, snap.data()));
  }));

  router.delete('/:docId', asyncHandler(async (req, res) => {
    const { ref } = await ownedDoc(req);
    await ref.delete();
    invalidateDocs(db, req.user.uid);
    await briefs.forget(req.user.uid, [ref.id]);
    res.status(204).end();
  }));

  return router;
}
