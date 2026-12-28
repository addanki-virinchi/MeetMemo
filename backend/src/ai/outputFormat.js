import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

// The structured-output format for a request. The SDK throws when a reply can't be read, which
// loses what the reply cost and why it stopped. Here such a reply comes back with
// `parsed_output: null`, its `stop_reason` and its `usage`: the caller counts the cost and can tell
// a reply that hit max_tokens (`isCutOff`) from any other failure.
export function outputFormat(schema) {
  const format = zodOutputFormat(schema);
  return { ...format, parse: (text) => { try { return format.parse(text); } catch { return null; } } };
}

export const isCutOff = (message) => !message?.parsed_output
  && (message?.stop_reason === 'max_tokens' || message?.stop_reason === 'model_context_window_exceeded');
