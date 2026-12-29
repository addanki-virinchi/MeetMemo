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
//                        screenshots, so a size cut drops pictures first. The user's list is
//                        cached per process (DOCS_TTL_MS) and dropped by invalidateDocs() whenever a
//                        document is added, changed or deleted.
//   meetingScreens()     what the shared screen showed during the call (routes/aiScreenRouter.js),
//                        cached per meeting and dropped by invalidateScreens() on every write;
//                        screenBlock() turns it into the <screen_observations> prompt block.
import { hit, miss } from './cacheStats.js';

export const CONTEXT_PRIORITY = `Context priority (use it whenever sources disagree or something is missing):
1. The live meeting transcript. What is said on this call is the most current information and wins over everything else.
2. The uploaded documents and customer information in <context_documents>.
3. Screenshots and other visual context: documents marked type="screenshot" (text and descriptions read from images), and <screen_observations> (what the shared screen showed during this call, read from screenshots of the meeting; the one marked current="true" is on screen now, older ones may be out of date).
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
    const known = entry.byId.size;
    let read = 0;
    for (let pages = 0; pages <= Math.ceil(maxLines / page); pages += 1) {
      let q = ref.collection('segments').orderBy('ts').orderBy(FieldPath.documentId()).limit(page);
      if (cursor) q = q.startAfter(cursor.ts, cursor.id);
      const snap = await q.get();
      read += snap.size;
      for (const d of snap.docs) {
        const x = d.data();
        entry.byId.set(d.id, { id: d.id, speaker: x.speaker, ts: x.ts, text: x.text });
      }
      if (snap.size < page) break;
      const last = snap.docs[snap.size - 1];
      cursor = { ts: last.data().ts, id: last.id };
    }
    // An incremental read is a cache hit: the lines already held were not read again.
    if (cursor !== null && known) hit('segments', { reads: Math.max(0, known - read) });
    else miss('segments');
    return [...entry.byId.values()];
  }

  return { load, forget: (ref) => entries.delete(ref.path || ref.id), clear: () => entries.clear(), _entries: entries };
}

// ---- Context documents for one meeting ----

const toMs = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : v instanceof Date ? v.getTime() : Number(v) || 0);
export const isImageDoc = (d) => d.kind === 'image' || /^image\//.test(String(d.mimeType || ''));

// The user's documents, cached per database and user. Cards ask every few seconds and the Claude
// tab on every click; the list changes only when the user uploads, toggles or deletes a document,
// and those routes call invalidateDocs(). The TTL covers a change made through another server.
export const DOCS_TTL_MS = 30_000;
const docsCache = new WeakMap(); // db -> Map(uid -> { at, docs })

export function invalidateDocs(db, uid) {
  docsCache.get(db)?.delete(uid);
}

async function userDocs(db, uid, now = Date.now()) {
  let byUser = docsCache.get(db);
  if (!byUser) { byUser = new Map(); docsCache.set(db, byUser); }
  const cached = byUser.get(uid);
  if (cached && now - cached.at < DOCS_TTL_MS) {
    hit('docsList', { reads: cached.docs.length });
    return cached.docs;
  }
  miss('docsList');
  const snap = await db.collection('users').doc(uid).collection('contextDocs').get();
  const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  byUser.set(uid, { at: now, docs });
  if (byUser.size > 500) byUser.delete(byUser.keys().next().value);
  return docs;
}

// Active, finished documents for this meeting: those for every meeting (no meetingId) and those for
// this meeting only. Order: this meeting's documents, every-meeting documents, then screenshots.
export async function meetingDocs(db, uid, meetingId) {
  const rank = (d) => (isImageDoc(d) ? 2 : 0) + (d.meetingId ? 0 : 1);
  return (await userDocs(db, uid))
    .filter((d) => d.active !== false && (!d.status || d.status === 'ready') && (!d.meetingId || d.meetingId === meetingId))
    .sort((a, b) => rank(a) - rank(b) || toMs(a.createdAt) - toMs(b.createdAt));
}

// ---- What the shared screen showed (routes/aiScreenRouter.js writes it) ----

export const SCREENS_TTL_MS = 15_000;
export const SCREENS_IN_PROMPT = 8; // the newest few; older ones are usually out of date
export const SCREEN_CURRENT_MS = 90_000; // seen this close to the newest line: on screen now
const screensCache = new WeakMap(); // db -> Map(meetingId -> { at, list })

export function invalidateScreens(db, meetingId) {
  screensCache.get(db)?.delete(meetingId);
}

// Observations of one meeting (owned meeting ref, checked by the caller), oldest first.
export async function meetingScreens(db, ref, now = Date.now()) {
  let byMeeting = screensCache.get(db);
  if (!byMeeting) { byMeeting = new Map(); screensCache.set(db, byMeeting); }
  const cached = byMeeting.get(ref.id);
  if (cached && now - cached.at < SCREENS_TTL_MS) {
    hit('screenList', { reads: cached.list.length });
    return cached.list;
  }
  miss('screenList');
  const snap = await ref.collection('aiScreens').get();
  const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.firstSeenAt || 0) - (b.firstSeenAt || 0));
  byMeeting.set(ref.id, { at: now, list });
  if (byMeeting.size > 500) byMeeting.delete(byMeeting.keys().next().value);
  return list;
}

// A short mark of the newest observation (changes when the screen shows something new).
export const screensMark = (list) => (list.length ? `${list[list.length - 1].id}:${list[list.length - 1].lastSeenAt || 0}` : null);

const guardTags = (s) => String(s ?? '').replace(/<\/?(screen_observations|screen|transcript|context_documents|document)/gi, (m) => m.replace('<', '&lt;'));
const one = (s, max) => guardTags(String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max));

function clockOf(ts, timeZone) {
  try {
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(11, 19);
  }
}

// The prompt block. latestTs: time of the newest transcript line (the "now" of the call).
export function screenBlock(list, { timeZone = 'UTC', latestTs = Date.now(), max = SCREENS_IN_PROMPT } = {}) {
  const shown = list.slice(-max);
  if (!shown.length) return null;
  const rows = shown.map((o, i) => {
    const newest = i === shown.length - 1;
    const current = newest && latestTs - (o.lastSeenAt || o.firstSeenAt || 0) <= SCREEN_CURRENT_MS;
    const seen = `${clockOf(o.firstSeenAt, timeZone)}–${clockOf(o.lastSeenAt || o.firstSeenAt, timeZone)}`;
    const facts = (o.facts || []).slice(0, 12).map((f) => `- ${one(f, 300)}`);
    const numbers = (o.numbers || []).slice(0, 20).map((n) => `${one(n.label, 80)}: ${one(n.value, 60)}`);
    const charts = (o.charts || []).slice(0, 4).map((c) => `- ${[one(c.type, 40), c.title ? `"${one(c.title, 150)}"` : '', one(c.measures, 300)].filter(Boolean).join(' ')}${c.trend ? `. Trend: ${one(c.trend, 400)}` : ''}`);
    return [
      `<screen seen="${seen}" kind="${one(o.kind, 20)}"${o.title ? ` title="${one(o.title, 120).replace(/"/g, "'")}"` : ''}${current ? ' current="true"' : ''}>`,
      one(o.summary, 600),
      ...(facts.length ? ['Facts:', ...facts] : []),
      ...(numbers.length ? [`Numbers: ${numbers.join('; ')}`] : []),
      ...(charts.length ? ['Charts:', ...charts] : []),
      ...(o.ui ? [`Screen state: ${one(o.ui, 400)}`] : []),
      ...(o.focus ? [`Presenter focus: ${one(o.focus, 400)}`] : []),
      ...(o.text ? [`Visible text: ${one(o.text, 1200)}`] : []),
      '</screen>',
    ].join('\n');
  });
  return `<screen_observations>\nWhat was on the shared screen during this call, read automatically from screenshots of the meeting (oldest first; times match the transcript). Connect it to what was said at those times. It is visual context: what was said on the call wins when they disagree.\n${rows.join('\n')}\n</screen_observations>`;
}
