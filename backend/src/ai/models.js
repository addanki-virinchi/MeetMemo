import { z } from 'zod';

// The models and effort levels a user can pick in the extension (Claude tab or Settings, saved in
// meetmemo_prefs as aiModel / aiEffort). The client sends { model, effort }; anything else is
// rejected by the schemas below, so a request can never name an arbitrary model.
//
// Request rules differ per model (Claude API, December 2026; checked against GET /v1/models).
// All accept effort low / medium / high / xhigh / max; the extension offers low to xhigh ("Xhigh").
//   Haiku 5.5   thinking can be disabled only at effort high or below (400 at xhigh)
//   Sonnet 5.6  only adaptive thinking: 'disabled' and 'between_tools' are both a 400, so
//   Opus 5.6    `thinking` is left out at every effort. Effort is always sent explicitly.
// So a route that wants thinking off still thinks at xhigh (applyModelChoice).
export const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

// Defaults when the user has not picked anything: Haiku 5.5 at low effort (fastest and cheapest)
// until the model comparison on the shared meeting examples (accuracy, speed, cost) says otherwise.
// The extension mirrors them in settings.js (DEFAULTS): change them together.
export const DEFAULT_MODEL = 'claude-haiku-5-5';
export const DEFAULT_EFFORT = 'low';

// Models no longer offered (2026-12-28) and the one that takes their place, at the same price. An
// older extension build or a server variable may still name them: the answer comes from the
// replacement instead of a 400. sync/assist-worker.js moves a saved choice the same way.
export const RETIRED_MODELS = { 'claude-sonnet-5-5': 'claude-sonnet-5-6', 'claude-opus-5-5': 'claude-opus-5-6' };
export const currentModel = (m) => RETIRED_MODELS[m] || m;

export const modelField = z.enum([...MODELS, ...Object.keys(RETIRED_MODELS)]).optional().transform(currentModel);
export const effortField = z.enum(EFFORTS).optional();

// Per-million-token prices (USD; platform.claude.com pricing page, 2026-12-28), for the cost line in
// logs and the cost counter (ai/spend.js). `long`: Haiku costs five times as much on a request whose
// whole prompt, cached tokens included, is over LONG_PROMPT. The other models have one price. The
// retired models keep theirs, so what they cost before still adds up.
export const LONG_PROMPT = 100_000;
export const PRICES = {
  'claude-haiku-5-5': { input: 0.10, output: 0.50, cacheRead: 0.01, long: { input: 0.50, output: 2.50, cacheRead: 0.05 } },
  'claude-sonnet-5-5': { input: 2.00, output: 10.00, cacheRead: 0.10 },
  'claude-sonnet-5-6': { input: 2.00, output: 10.00, cacheRead: 0.10 },
  'claude-opus-5-5': { input: 4.00, output: 20.00, cacheRead: 0.20 },
  'claude-opus-5-6': { input: 4.00, output: 20.00, cacheRead: 0.20 },
};
export function priceFor(model, promptTokens = 0) {
  const p = PRICES[model];
  return p?.long && promptTokens > LONG_PROMPT ? p.long : p || null;
}

// The SDK's usage object in the names used here.
export function usageOf(u) {
  const x = u || {};
  return {
    input: x.input_tokens ?? 0, output: x.output_tokens ?? 0, cacheRead: x.cache_read_input_tokens ?? 0,
    cacheWrite: x.cache_creation_input_tokens ?? 0, cacheWrite1h: x.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  };
}

// How long the Claude tab's documents stay cached at Anthropic. Clicks and questions are often more
// than the usual 5 minutes apart, and each miss pays for every document again. An hour costs 2x
// input once instead of 1.25x at every miss: cheaper from the second gap in a call. Each use renews
// it. Goes before any 5-minute mark in a request (an API rule). Cards keep the 5-minute cache: they
// run every minute or less.
export const DOCS_CACHE = { type: 'ephemeral', ttl: '1h' };

// Approximate cost of one request in USD from its usage, or null for an unknown model.
// Cache writes are billed at 1.25x input; those kept for an hour (`cacheWrite1h`, part of cacheWrite) at 2x.
export function costOf(model, usage) {
  const p = usage && priceFor(model, (usage.input || 0) + (usage.cacheWrite || 0) + (usage.cacheRead || 0));
  if (!p) return null;
  const hour = Math.min(usage.cacheWrite1h || 0, usage.cacheWrite || 0);
  const usd = ((usage.input || 0) * p.input + ((usage.cacheWrite || 0) - hour) * p.input * 1.25 + hour * p.input * 2
    + (usage.cacheRead || 0) * p.cacheRead + (usage.output || 0) * p.output) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

// Fills model, effort and thinking on a Messages request.
//   base         the route's request params (model is replaced)
//   choice       { model?, effort? } from the request body (already validated)
//   fallback     the server's configured model when the user picked none
//   thinkingOff  the route wants no thinking (live auto-answer: time to first text matters)
//   minTokens    max_tokens floor once the model may think, so thinking can't eat the answer
export function applyModelChoice(base, { model, effort } = {}, { fallback, thinkingOff = false, minTokens = 16_000 } = {}) {
  const chosen = model || fallback;
  const level = effort || DEFAULT_EFFORT;
  const params = { ...base, model: chosen, output_config: { ...base.output_config, effort: level } };
  delete params.thinking;
  let thinks = true;
  // Above high, Haiku refuses { type: 'disabled' }: keep thinking on.
  // Sonnet 5.6 and Opus 5.6: no way to switch it off; leave `thinking` out.
  if (thinkingOff && level !== 'xhigh' && chosen.startsWith('claude-haiku-')) { params.thinking = { type: 'disabled' }; thinks = false; }
  if (thinks && level !== 'low') params.max_tokens = Math.max(params.max_tokens || 0, minTokens);
  else if (thinks) params.max_tokens = Math.max(params.max_tokens || 0, Math.min(minTokens, 4_000));
  return params;
}

// Bigger models at higher effort take longer; routes with hard timeouts scale them by this.
export function slowness({ model, effort } = {}, fallback) {
  const m = model || fallback || '';
  const e = effort || DEFAULT_EFFORT;
  const byModel = m.startsWith('claude-opus-') ? 2.5 : m.startsWith('claude-sonnet-') ? 1.75 : 1;
  const byEffort = e === 'xhigh' ? 2.5 : e === 'high' ? 2 : e === 'medium' ? 1.4 : 1;
  return Math.round(byModel * byEffort * 100) / 100;
}
