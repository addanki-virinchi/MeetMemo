import Anthropic from '@anthropic-ai/sdk';
import { httpError } from '../middleware/error.js';
import { logger } from '../logger.js';
import { buildExtractRequest } from './assist.js';
import { AI_MESSAGES, mapAiError } from './errors.js';

// Turns an uploaded PDF or image into plain text with Claude, once, at upload time. Shared by the
// meeting documents (contextDocsRouter.js) and the AI behaviour instructions (aiBehaviourRouter.js).
// Returns { text, truncated }; throws httpErrors with user-facing messages.
export async function extractText({ anthropic, model, body, timeoutMs, what = 'Context document', onUsage = null }) {
  if (!anthropic) throw httpError(503, 'ai_unavailable', AI_MESSAGES.ai_unavailable);
  const startedAt = Date.now();
  try {
    const final = await anthropic.messages
      .stream(buildExtractRequest({ model, mimeType: body.mimeType, data: body.data, name: body.name }), { signal: AbortSignal.timeout(timeoutMs) })
      .finalMessage();
    onUsage?.(final.usage); // the cost counter (ai/spend.js)
    if (final.stop_reason === 'refusal') throw httpError(422, 'ai_declined', "Claude couldn't read this document.");
    const text = final.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    logger.info({ model, ms: Date.now() - startedAt, stopReason: final.stop_reason, usage: final.usage && { input: final.usage.input_tokens, output: final.usage.output_tokens } }, `${what} extracted`);
    return { text, truncated: final.stop_reason === 'max_tokens' };
  } catch (err) {
    if (err?.expose === true) throw err; // our own httpError
    if (err instanceof Anthropic.APIUserAbortError || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw httpError(504, 'ai_timeout', 'Reading this document took too long. Try a shorter file, or paste its text into a .txt file.');
    }
    const { code, log } = mapAiError(err);
    logger[log]({ err: { name: err?.name, status: err?.status, message: err?.message } }, `${what} extraction failed`);
    // A PDF the API cannot open (encrypted, corrupt, too many pages) comes back as a 400.
    if (err?.status === 400) throw httpError(422, 'unreadable_document', "Claude couldn't open this file. If it is password-protected or very long, export the text and upload that instead.");
    throw httpError(code === 'ai_busy' ? 503 : 502, code, AI_MESSAGES[code] || AI_MESSAGES.ai_failed);
  }
}
