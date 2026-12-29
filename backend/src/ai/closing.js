import { z } from 'zod/v4';
import { buildAssistRequest } from './assist.js';

// The Close card (Cards tab, F31): is this the moment to close, and what does the user say?
//
// One request does both, on the Cards model and effort. The extension asks in the background after
// client turns, so the line is written before the user needs it. The words come from the same
// request the Claude tab's "Close the Conversation" makes (buildAssistRequest): the same speaking
// rules, documents, whole call, screen and the user's own AI behaviour instructions. This file only
// adds the judgement in front of it and the mirroring of the client.

export const CLOSE_STAGES = ['not_yet', 'getting_close', 'close_now', 'done'];
// Shown only when Claude is fairly sure: a false alarm in a call is worse than a late one.
export const CLOSE_SURE = 7;

export const CLOSING_INSTRUCTION = `Task: JUDGE THE MOMENT, THEN WRITE THE CLOSE.
This check runs quietly in the background during the call. First decide whether this is the moment for the user to close, then, if it is near, write the close so it is ready before the user needs it.

What counts as a close: look in the context documents first. They are written per client, and when one of them says what the user wants from this call (for example a section "What counts as a close", "Goal of the call" or "Desired outcome"), that is the close, exactly as described there. This is the user's own goal, so go by it. When several documents define it, the one for this meeting or this kind of client wins. When no document says, a close is the client agreeing to start the contract, or to an audit of what they have done so far. A close is never just saying goodbye.

Judge from what was said, never from how long the call has lasted. Read the whole call: the client's questions and the answers they got, their background, what the documents say about them and about the offer, and how their words have changed.
- Signs that it is near: the main questions have been answered and the client accepted the answers; they ask about price, terms, start dates, onboarding, who does what, or "what happens next"; they talk as if the work is already happening ("when you set this up for us"); they repeat the value in their own words; they agree several times in a row; their questions move from "whether" to "how" and "when".
- Signs that it is not: they are still explaining the problem; an important question of theirs has no answer yet; they just raised a worry, objection or doubt; the price or the scope is unclear to them; someone who must decide has not been heard from; polite agreement with nothing behind it ("sounds good", "okay") is not readiness on its own.

Return, in this order:
- signals: one short sentence naming what the client said that decides it.
- open_worry: a worry, objection or question that the client voiced themselves, that has had no answer yet, and that keeps them from saying yes to this step; in a few words. Otherwise an empty string, and that is the usual case once they agree. It alone stops the alert, so do not fill it to be complete. These are not open worries: something nobody has brought up (such as a price or terms the client did not ask about); a doubt they had before they agreed to the step; a question that the step itself will answer (an audit finds the cause); practical details of doing the step (access, an email address, a date).
- stage: "not_yet"; "getting_close" (most of it is in place, one thing is left: the close is written but the user is not alerted); "close_now" (the client is ready: the user is alerted); or "done" (they already agreed to the close in this call).
- sure: 0 to 10, how sure you are of the stage. Use 7 or more only when the client's own words show it. When in doubt, choose the earlier stage: an alert that comes a minute late is fine, a false one in the middle of a call is not.
- text and nextStep: the close itself, as described below. When the stage is "close_now", nextStep is what counts as a close for this call. Leave both empty when the stage is "not_yet" or "done".

Mirror the client in "text". People say yes more easily to someone who sounds like them: use the client's own words for their problem and their goal, and match their pace, their level of formality and the length of their sentences. Always stay professional. Never copy their mistakes, slang you would not say to a client, or an accent, never comment on how they talk, and never flatter them.

How to write the close:`;

const ASKED = 'The user has just tapped the Close card and is waiting to read it. Whatever the stage is, always fill "text" and "nextStep": when it is too early to close, write the smallest sensible next step; when a worry is still open, deal with it first in one sentence and then propose the step.';

export const CLOSING_OUTPUT = z.object({
  signals: z.string(),
  open_worry: z.string(),
  stage: z.enum(CLOSE_STAGES),
  sure: z.number().int(),
  text: z.string(),
  nextStep: z.string(),
  skipped: z.array(z.object({ instruction: z.string(), reason: z.string() })),
});

const oneLine = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

// The last judgement, so the next one is steady (no flicker) and improves the line it already has.
function earlierBlock(prev) {
  if (!prev?.stage) return null;
  return [
    '<your_last_check>',
    `stage: ${prev.stage}; why: ${oneLine(prev.signals, 400) || 'not given'}`,
    prev.text ? `the close you wrote: ${oneLine(prev.text, 1000)}` : null,
    'Change the stage only when something said since then changes it. Keep what is good in the close and improve it with what was said since.',
    '</your_last_check>',
  ].filter(Boolean).join('\n').replace(/<\/(transcript|context_documents|document)/gi, '<\\/$1');
}

// `asked`: the user tapped the card, so the words are always written.
export function buildClosingRequest({ prev = null, asked = false, ...rest }) {
  const params = buildAssistRequest({ ...rest, action: 'close' });
  const content = params.messages[0].content.slice();
  const last = content.pop(); // the Close action's own instruction (with the behaviour and language reminders)
  const before = earlierBlock(prev);
  content.push(
    ...(before ? [{ type: 'text', text: before }] : []),
    { type: 'text', text: `${CLOSING_INSTRUCTION}\n${last.text}${asked ? `\n\n${ASKED}` : '\n\nReminder: when the stage is "not_yet" or "done", leave "text" and "nextStep" empty.'}` },
  );
  return { ...params, messages: [{ ...params.messages[0], content }] };
}

// Model output -> what is stored. `alert` puts the orange "!" on the Cards tab: only at "close_now",
// only when sure, and never while a worry is open or without a line to say.
export function closeVerdict(out) {
  const stage = CLOSE_STAGES.includes(out?.stage) ? out.stage : 'not_yet';
  const text = String(out?.text || '').trim().slice(0, 4000);
  const worry = oneLine(out?.open_worry, 300);
  const sure = Math.max(0, Math.min(10, Math.round(Number(out?.sure) || 0)));
  return {
    stage, sure, worry, signals: oneLine(out?.signals, 500), text,
    nextStep: text ? String(out?.nextStep || '').trim().slice(0, 500) : '',
    alert: stage === 'close_now' && sure >= CLOSE_SURE && !worry && !!text,
  };
}

export const publicClose = (c) => (c ? {
  alert: !!c.alert, text: c.text || '', nextStep: c.nextStep || '', at: c.at || null, model: c.model || null, effort: c.effort || null,
} : null);
