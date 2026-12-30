import { z } from 'zod';
import { priceFor, costOf, usageOf } from './models.js';

// What Claude costs, counted by feature (F34), and the low-credit guard.
//
// Claude has no way to read an individual account's balance, so MeetMemo counts for itself: every
// reply's token usage is priced (ai/models.js) and added to the user's own counter. The user says
// how much credit they loaded; "left" is that amount minus what was counted since. It is an
// estimate: it can't see other uses of the same API key, or a request that ended with no usage.
//
// Firestore users/{uid}/aiSpend/ledger (amounts in USD; no meeting text, titles or names):
//   total     { usd, by: { feature: { usd, calls } } }
//   since     the same shape, from when the credit was last entered
//   credit    { amount, warnAt, setAt, renewsAt, day } or null. With `renewsAt` the same amount comes
//             back every month (the $100 of API credit in a Claude Max plan) and "since" starts again.
//   days      { 'YYYY-MM-DD' (UTC): total shape }   the latest KEEP_DAYS
//   meetings  { meetingId: total shape + at }       the latest KEEP_MEETINGS
//
// Each meeting also keeps its own count for as long as it exists, with tokens, for the Meetings and
// transcript pages: meetings/{id}/aiUsage/total (deleted with the meeting). A separate document, so
// counting never locks the meeting document that caption saves update.
//
// The guard: at `warnAt` or less left, the background Cards work runs on SAVER_MODEL. What the user
// clicks in the Claude tab always keeps the model they picked.
export const FEATURES = ['cards', 'questions', 'pictures', 'buttons', 'screen', 'recap', 'documents', 'live'];
export const SAVER_MODEL = 'claude-haiku-5-5';
export const WARN_AT = 25;
const KEEP_DAYS = 31;
const KEEP_MEETINGS = 10;
const MAX_PENDING = 2000;

// $25, or a quarter of a smaller credit ($20 loaded: warn at $5).
export const defaultWarnAt = (amount) => Math.min(WARN_AT, Math.round(amount * 25) / 100);

export const creditSchema = z.object({
  amount: z.number().positive().max(100_000).nullable(),
  warnAt: z.number().min(0).max(100_000).optional(),
  renewsAt: z.number().int().positive().max(4_102_444_800_000).nullable().optional(), // next renewal, ms
}).strict().refine((b) => b.amount === null || b.warnAt === undefined || b.warnAt < b.amount, { message: 'warnAt must be below amount', path: ['warnAt'] });

const round = (n) => Math.round(n * 1e6) / 1e6;
const blank = () => ({ usd: 0, by: {} });
function add(sum, e) {
  const s = sum || blank();
  const f = s.by[e.feature] || { usd: 0, calls: 0 };
  return { ...s, usd: round(s.usd + e.usd), by: { ...s.by, [e.feature]: { usd: round(f.usd + e.usd), calls: f.calls + e.calls } } };
}
const newest = (map, n, key) => Object.fromEntries(Object.entries(map).sort((a, b) => (key(a) < key(b) ? 1 : -1)).slice(0, n));

// The same day next month, or the month's last day when it is shorter.
export function nextMonth(ms, day) {
  const d = new Date(ms);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).getUTCDate();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, Math.min(day, last), d.getUTCHours(), d.getUTCMinutes());
}
// A monthly credit whose renewal has passed: full again from that moment.
export function renew(d, at) {
  let c = d.credit;
  if (!c?.renewsAt || at < c.renewsAt) return d;
  while (at >= c.renewsAt) c = { ...c, setAt: c.renewsAt, renewsAt: nextMonth(c.renewsAt, c.day) };
  return { ...d, credit: c, since: blank() };
}

export function applyEntries(doc, entries) {
  let d = { total: blank(), since: blank(), credit: null, days: {}, meetings: {}, ...doc };
  for (const e of entries) {
    d = renew(d, e.at);
    d.total = add(d.total, e);
    if (d.credit && e.at >= d.credit.setAt) d.since = add(d.since, e);
    const day = new Date(e.at).toISOString().slice(0, 10);
    d.days = { ...d.days, [day]: add(d.days[day], e) };
    if (e.meetingId) d.meetings = { ...d.meetings, [e.meetingId]: { ...add(d.meetings[e.meetingId], e), at: e.at } };
  }
  d.days = newest(d.days, KEEP_DAYS, ([k]) => k);
  d.meetings = newest(d.meetings, KEEP_MEETINGS, ([, v]) => v.at);
  return d;
}

const leftOf = (d) => (d.credit ? round(d.credit.amount - d.since.usd) : null);
const isLow = (d) => !!d.credit && leftOf(d) <= d.credit.warnAt;

const noTokens = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export function addUsage(doc, entries) {
  return entries.reduce((d, e) => ({
    ...add(d, e),
    tokens: Object.fromEntries(Object.entries(d.tokens || noTokens()).map(([k, n]) => [k, n + (e.tokens?.[k] || 0)])),
    at: e.at,
  }), doc || { ...blank(), tokens: noTokens() });
}

// SDK usage -> the entries of one reply. `pictureTokens` are part of the uncached input.
export function entriesOf({ feature, model, usage, pictureTokens = 0, calls = 1 }) {
  const u = usageOf(usage);
  const total = costOf(model, u);
  if (total === null) return [];
  const pics = Math.min(pictureTokens, u.input);
  const pictures = (pics * priceFor(model, u.input + u.cacheWrite + u.cacheRead).input) / 1e6;
  const tokens = { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite };
  return [
    { feature, usd: Math.max(0, total - pictures), calls, tokens }, // the reply's tokens, counted once
    ...(pics ? [{ feature: 'pictures', usd: pictures, calls }] : []),
  ];
}

export function createSpend({ db, now = () => Date.now(), logger = null, cacheMs = 15_000 }) {
  const users = new Map(); // uid -> { doc, loadedAt, pending, job }
  const refOf = (uid) => db.collection('users').doc(uid).collection('aiSpend').doc('ledger');
  const of = (uid) => {
    let u = users.get(uid);
    if (!u) { u = { doc: null, loadedAt: -Infinity, pending: [], job: null }; users.set(uid, u); }
    return u;
  };

  const usageRef = (meetingId) => db.collection('meetings').doc(meetingId).collection('aiUsage').doc('total');
  // The entries' meetings that still exist and are the user's: a deleted meeting gets nothing back.
  async function ownMeetings(uid, entries) {
    const ids = [...new Set(entries.map((e) => e.meetingId).filter(Boolean))];
    const snaps = await Promise.all(ids.map((id) => db.collection('meetings').doc(id).get()));
    return ids.filter((_, i) => snaps[i].exists && snaps[i].data().ownerId === uid);
  }

  // Writes go one after another per user and take everything that is waiting, so several replies
  // arriving together cost one write. A failed write keeps its entries for the next one.
  function write(uid) {
    const u = of(uid);
    if (u.job) return u.job;
    u.job = (async () => {
      while (u.pending.length) {
        const batch = u.pending;
        const n = batch.length;
        const mine = batch.slice(0, n);
        const meetingIds = await ownMeetings(uid, mine);
        const doc = await db.runTransaction(async (tx) => {
          const snap = await tx.get(refOf(uid));
          const usages = await Promise.all(meetingIds.map((id) => tx.get(usageRef(id))));
          const next = applyEntries(snap.exists ? snap.data() : {}, mine);
          tx.set(refOf(uid), next);
          usages.forEach((s, i) => tx.set(usageRef(meetingIds[i]), addUsage(s.exists ? s.data() : null, mine.filter((e) => e.meetingId === meetingIds[i]))));
          return next;
        });
        u.pending = u.pending.slice(n);
        u.doc = doc;
        u.loadedAt = now();
      }
    })().catch((err) => logger?.warn({ err: { message: err?.message } }, 'Cost counter not saved')).finally(() => { u.job = null; });
    return u.job;
  }

  // Counts one reply. Never awaited by a route and never throws: an answer must not wait on it.
  function record(uid, meetingId, what) {
    try {
      const at = now();
      const entries = entriesOf(what).map((e) => ({ ...e, at, meetingId: meetingId || null }));
      if (!uid || !entries.length) return;
      const u = of(uid);
      u.pending.push(...entries);
      if (u.pending.length > MAX_PENDING) u.pending.splice(0, u.pending.length - MAX_PENDING);
      write(uid);
    } catch (err) {
      logger?.warn({ err: { message: err?.message } }, 'Cost not counted');
    }
  }

  async function current(uid, fresh = false) {
    const u = of(uid);
    if (u.job) await u.job;
    if (fresh || !u.doc || now() - u.loadedAt > cacheMs) {
      const snap = await refOf(uid).get();
      u.doc = applyEntries(snap.exists ? snap.data() : {}, []);
      u.loadedAt = now();
    }
    return renew(u.pending.length ? applyEntries(u.doc, u.pending) : u.doc, now());
  }

  // Is the credit running low? A counter that can't be read never holds a feature back.
  async function low(uid) {
    try { return isLow(await current(uid)); } catch { return false; }
  }

  // What is left, only while it is low: what the Cards tab shows.
  async function lowLeft(uid) {
    try { const d = await current(uid); return isLow(d) ? leftOf(d) : null; } catch { return null; }
  }

  function publicSpend(d, meetingId) {
    const today = d.days[new Date(now()).toISOString().slice(0, 10)] || blank();
    const strip = (s) => ({ usd: s.usd, by: s.by });
    const last = Object.values(d.meetings).sort((a, b) => b.at - a.at)[0];
    return {
      credit: d.credit, left: leftOf(d), low: isLow(d), saverModel: SAVER_MODEL,
      total: strip(d.total), since: d.credit ? strip(d.since) : null, today: strip(today),
      meeting: meetingId ? strip(d.meetings[meetingId] || blank()) : null,
      last: last ? { ...strip(last), at: last.at } : null, // the newest meeting that cost something
      estimate: true,
    };
  }

  return {
    record,
    low,
    lowLeft,
    async read(uid, meetingId) { return publicSpend(await current(uid, true), meetingId); },
    // The credit the user says they have now; counting "since" starts again,
    // unless only the warning or the renewal day changed. null switches the guard off.
    async setCredit(uid, { amount, warnAt, renewsAt = null }) {
      const u = of(uid);
      if (u.job) await u.job;
      u.doc = await db.runTransaction(async (tx) => {
        const snap = await tx.get(refOf(uid));
        const d = applyEntries(snap.exists ? snap.data() : {}, []);
        const credit = { amount, warnAt: warnAt ?? defaultWarnAt(amount), setAt: now(), renewsAt, day: renewsAt ? new Date(renewsAt).getUTCDate() : null };
        const same = !!d.credit && d.credit.amount === amount;
        if (same) credit.setAt = d.credit.setAt;
        const next = renew({ ...d, since: same ? d.since : blank(), credit: amount === null ? null : credit }, now());
        tx.set(refOf(uid), next);
        return next;
      });
      u.loadedAt = now();
      return publicSpend(u.doc, null);
    },
    settled: (uid) => of(uid).job || Promise.resolve(),
  };
}

// For routers built without a counter (tests).
export const NO_SPEND = { record() {}, low: async () => false, lowLeft: async () => null };
