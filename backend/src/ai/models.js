import { z } from 'zod';

// The models and effort levels a user can pick in the extension (Claude tab or Settings, saved in
// meetmemo_prefs as aiModel / aiEffort). The client sends { model, effort }; anything else is
// rejected by the schemas below, so a request can never name an arbitrary model.
//
// Request rules differ per model (Claude API, December 2026; checked against GET /v1/models).
// All accept effort low / medium / high / xhigh / max; the extension offers low to xhigh ("Xhigh").
//   Haiku 5.5   thinking can be disabled only at effort high or below (400 at xhigh)
//   Sonnet 5.5  { type: 'disabled' } is a 400; { type: 'between_tools' } turns it off, only at
//               effort high or below (400 at xhigh)
//   Opus 5.5    its API default is medium: always sent explicitly; thinking can't be turned off
//               at any effort ({ type: 'disabled' } is a 400), so `thinking` is left out and it
//               thinks adaptively
//   Sonnet 5.6  only adaptive thinking: 'disabled' and 'between_tools' are both a 400, so
//   Opus 5.6    `thinking` is left out at every effort, like Opus 5.5 (2026-12-22)
// So a route that wants thinking off still thinks at xhigh (applyModelChoice).
export const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-opus-5-6'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

// Defaults when the user has not picked anything: Haiku 5.5 at low effort (fastest and cheapest)
// until the model comparison on the shared meeting examples (accuracy, speed, cost) says otherwise.
// The extension mirrors them in settings.js (DEFAULTS): change them together.
export const DEFAULT_MODEL = 'claude-haiku-5-5';
export const DEFAULT_EFFORT = 'low';

// Models an older extension build may still send. They are accepted and replaced by the server's
// default, so a user who once picked one keeps getting answers instead of a 400. (Opus 5.5 was
// retired here once and is offered again since 2026-12-08.)
export const RETIRED_MODELS = [];

export const modelField = z.enum([...MODELS, ...RETIRED_MODELS]).optional()
  .transform((m) => (RETIRED_MODELS.includes(m) ? undefined : m));
export const effortField = z.enum(EFFORTS).optional();

// Per-million-token prices (USD, prompts up to 100K tokens), for the cost line in logs only.
// The Haiku cache-read price assumes the same 0.05x ratio as Sonnet and Opus.
export const PRICES = {
  'claude-haiku-5-5': { input: 0.10, output: 0.50, cacheRead: 0.005 },
  'claude-sonnet-5-5': { input: 2.00, output: 10.00, cacheRead: 0.10 },
  'claude-opus-5-5': { input: 4.00, output: 20.00, cacheRead: 0.20 },
};

// Approximate cost of one request in USD from its usage, or null for an unknown model.
// Cache writes are billed at 1.25x input.
export function costOf(model, usage) {
  const p = PRICES[model];
  if (!p || !usage) return null;
  const usd = ((usage.input || 0) * p.input + (usage.cacheWrite || 0) * p.input * 1.25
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
  // Above high, Haiku refuses { type: 'disabled' } and Sonnet refuses 'between_tools': keep thinking on.
  if (thinkingOff && level !== 'xhigh') {
    if (chosen.startsWith('claude-haiku-')) { params.thinking = { type: 'disabled' }; thinks = false; }
    else if (chosen === 'claude-sonnet-5-5') { params.thinking = { type: 'between_tools' }; thinks = false; }
    // Opus 5.5 / 5.6 and Sonnet 5.6: no way to switch it off; leave `thinking` out.
  }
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
