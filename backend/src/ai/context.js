// Shared meeting context for both AI workflows: the background Cards passes (routes/aiCardsRouter.js)
// and the Claude tab (routes/aiAssistRouter.js). Three pieces:
//
//   CONTEXT_PRIORITY     the source order both system prompts follow
//   fitTranscript()      the whole call within a size budget: the recent part word for word, and
//                        from the earlier part only the lines that carry substance (the client's
//                        questions, numbers, concerns and objections, and the user's commitments).
//                        Extractive and deterministic: no model call, nothing invented, every kept
//                        line keeps its own speaker, time and text.
//   createSegmentCache() one per server process: the saved segments of a meeting, read once in full
//                        and then incrementally (only the newest few minutes again), so a pass every
//                        few seconds does not re-read thousands of Firestore documents.
//   meetingDocs()        the user's active context documents for one meeting: documents for every
//                        meeting plus those uploaded for this meeting only; documents before
//                        screenshots, so a size cut drops pictures first.

export const CONTEXT_PRIORITY = `Context priority (use it whenever sources disagree or something is missing):
1. The live meeting transcript. What is said on this call is the most current information and wins over everything else.
2. The uploaded documents and customer information in <context_documents>.
3. Screenshots and other visual context (documents marked type="screenshot": text and descriptions read from images).
4. General knowledge: only for general expertise and how things usually work, never for facts about this customer.
When a document or screenshot disagrees with what was said on the call, go with the call; where it matters, point out the difference (the document may be outdated). Never invent customer facts (names, numbers, dates, prices, decisions, commitments) that are not in the transcript or documents.`;

// ---- Transcript budget ----

const lineChars = (l) => String(l.text || '').length + String(l.speaker || '').length + 24; // + label, time, punctuation
const CLIENT_KEY = /\d|\?|\b(worr|concern|problem|issue|risk|afraid|doubt|hesitant|unsure|not sure|expensive|cost|price|pricing|budget|afford|deadline|timeline|by (monday|tuesday|wednesday|thursday|friday|next|end)|contract|competitor|alternative|cancel|churn|objection|blocker|block|urgent|priorit|must|need|require|decid|decision|approv|sign[- ]?off|agree|won't|can't|cannot|don't want|never|always|struggl|frustrat|fail|broke|slow|missing|wrong)/i;
const USER_KEY = /\b(i'll|i will|we'll|we will|i can send|let me (send|check|get back)|send you|follow up|get back to you|by (monday|tuesday|wednesday|thursday|friday|tomorrow|next|end))\b|\d/i;
const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

// Whether an earlier line is worth keeping when the call has to be condensed.
export function isKeyLine(line, isUser) {
  const text = String(line.text || '');
  if (words(text) < 4) return false;
  return isUser ? USER_KEY.test(text) : CLIENT_KEY.test(text);
}

// lines: oldest first. self: Set of the user's raw speaker labels.
// Returns { lines: kept lines (oldest first, a subset of the input), keptIndex: their indexes in the
// input, condensed: how many earlier lines were left out, recentFrom: index of the first verbatim line }.
export function fitTranscript(lines, { self = new Set(), maxChars = 240_000, recentChars = 160_000 } = {}) {
  const all = lines.map((l, i) => i);
  let total = 0;
  for (const l of lines) total += lineChars(l);
  if (total <= maxChars) return { lines, keptIndex: all, condensed: 0, recentFrom: 0 };
  // The recent part, word for word.
  let used = 0;
  let recentFrom = lines.length;
  while (recentFrom > 0 && used + lineChars(lines[recentFrom - 1]) <= recentChars) {
    recentFrom -= 1;
    used += lineChars(lines[recentFrom]);
  }
  // The earlier part: key lines only, the client's first, then those with numbers or questions,
  // then the newest; within the remaining budget.
  const isUser = (l) => self.has(String(l.speaker ?? '').trim());
  const candidates = [];
  for (let i = 0; i < recentFrom; i += 1) {
    const l = lines[i];
    const user = isUser(l);
    if (!isKeyLine(l, user)) continue;
    const text = String(l.text || '');
    const score = (user ? 0 : 4) + (/\d/.test(text) ? 2 : 0) + (text.includes('?') ? 1 : 0);
    candidates.push({ i, score });
  }
  candidates.sort((a, b) => b.score - a.score || b.i - a.i);
  let budget = Math.max(0, maxChars - used);
  const earlier = [];
  for (const c of candidates) {
    const n = lineChars(lines[c.i]);
    if (n > budget) continue;
    budget -= n;
    earlier.push(c.i);
  }
  earlier.sort((a, b) => a - b);
  const keptIndex = [...earlier];
  for (let i = recentFrom; i < lines.length; i += 1) keptIndex.push(i);
  return { lines: keptIndex.map((i) => lines[i]), keptIndex, condensed: recentFrom - earlier.length, recentFrom };
}

// The note a condensed transcript carries, so the model knows lines are missing on purpose.
export function condensedNote(condensed) {
  return condensed > 0
    ? `(This is a long call. ${condensed} routine line${condensed === 1 ? '' : 's'} from earlier in the call ${condensed === 1 ? 'is' : 'are'} left out. From the earlier part only the client's questions, numbers, concerns and objections, and the user's commitments are kept; the recent conversation follows word for word.)`
    : null;
}

// ---- Saved segments, cached per meeting ----

export const SEGMENT_PAGE = 1000;
export const SEGMENT_LOOKBACK_MS = 2 * 60_000; // re-read the newest minutes: late revisions land there
export const SEGMENT_TTL_MS = 10 * 60_000; // then a full re-read (late uploads, edits, deletions)

export function createSegmentCache({
  FieldPath, maxLines = 5000, page = SEGMENT_PAGE, ttlMs = SEGMENT_TTL_MS, lookbackMs = SEGMENT_LOOKBACK_MS,
  maxMeetings = 200, now = () => Date.now(),
} = {}) {
  const entries = new Map(); // ref.path -> { byId, fullAt }

  function cursorOf(entry) {
    // Restart just before the newest few minutes, so revised captions there are read again.
    let last = null;
    for (const l of entry.byId.values()) if (!last || l.ts > last.ts || (l.ts === last.ts && l.id > last.id)) last = l;
    if (!last) return null;
    const from = last.ts - lookbackMs;
    let best = null;
    for (const l of entry.byId.values()) {
      if (l.ts > from) continue;
      if (!best || l.ts > best.ts || (l.ts === best.ts && l.id > best.id)) best = l;
    }
    return best ? { ts: best.ts, id: best.id } : null;
  }

  // Every saved line of the meeting (unsorted objects { id, speaker, ts, text }).
  async function load(ref) {
    const key = ref.path || ref.id;
    let entry = entries.get(key);
    if (!entry || now() - entry.fullAt > ttlMs) entry = { byId: new Map(), fullAt: now() };
    entries.delete(key);
    entries.set(key, entry); // most recently used last
    while (entries.size > maxMeetings) entries.delete(entries.keys().next().value);
    let cursor = cursorOf(entry);
    for (let pages = 0; pages <= Math.ceil(maxLines / page); pages += 1) {
      let q = ref.collection('segments').orderBy('ts').orderBy(FieldPath.documentId()).limit(page);
      if (cursor) q = q.startAfter(cursor.ts, cursor.id);
      const snap = await q.get();
      for (const d of snap.docs) {
        const x = d.data();
        entry.byId.set(d.id, { id: d.id, speaker: x.speaker, ts: x.ts, text: x.text });
      }
      if (snap.size < page) break;
      const last = snap.docs[snap.size - 1];
      cursor = { ts: last.data().ts, id: last.id };
    }
    return [...entry.byId.values()];
  }

  return { load, forget: (ref) => entries.delete(ref.path || ref.id), clear: () => entries.clear(), _entries: entries };
}

// ---- Context documents for one meeting ----

const toMs = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : v instanceof Date ? v.getTime() : Number(v) || 0);
export const isImageDoc = (d) => d.kind === 'image' || /^image\//.test(String(d.mimeType || ''));

// Active, finished documents for this meeting: those for every meeting (no meetingId) and those for
// this meeting only. Order: this meeting's documents, every-meeting documents, then screenshots.
export async function meetingDocs(db, uid, meetingId) {
  const snap = await db.collection('users').doc(uid).collection('contextDocs').get();
  const rank = (d) => (isImageDoc(d) ? 2 : 0) + (d.meetingId ? 0 : 1);
  return snap.docs.map((d) => d.data())
    .filter((d) => d.active !== false && (!d.status || d.status === 'ready') && (!d.meetingId || d.meetingId === meetingId))
    .sort((a, b) => rank(a) - rank(b) || toMs(a.createdAt) - toMs(b.createdAt));
}
