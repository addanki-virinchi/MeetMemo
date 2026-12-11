// Process-wide cache counters for the AI workflows (2026-12-11). No user data: only counts per
// cache kind, so they can be logged and returned by GET /v1/ai-stats.
//
//   hit          the cached result was used (no model call, no re-read)
//   miss         the work had to be done
//   savedCalls   model calls that a hit avoided
//   savedReads   Firestore documents that a hit avoided reading
//
// Kinds: 'documents' (upload dedup / reuse), 'docsList' (a meeting's document list),
// 'segments' (incremental transcript reads), 'screen' (unchanged or repeated screenshots),
// 'screenList' (a meeting's screen observations), 'cards' (passes skipped as unchanged).

const counters = new Map();
const startedAt = Date.now();

function entry(kind) {
  let e = counters.get(kind);
  if (!e) { e = { hits: 0, misses: 0, savedCalls: 0, savedReads: 0 }; counters.set(kind, e); }
  return e;
}

export function hit(kind, { calls = 0, reads = 0 } = {}) {
  const e = entry(kind);
  e.hits += 1;
  e.savedCalls += calls;
  e.savedReads += reads;
}

export function miss(kind) {
  entry(kind).misses += 1;
}

export function cacheStats() {
  const kinds = {};
  for (const [k, e] of counters) {
    const total = e.hits + e.misses;
    kinds[k] = { ...e, hitRate: total ? Math.round((e.hits / total) * 1000) / 1000 : null };
  }
  return { since: startedAt, kinds };
}

export function resetCacheStats() {
  counters.clear();
}
