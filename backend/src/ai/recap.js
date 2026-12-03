// Meeting recap: a short summary, decisions, action items and open questions, plus (for Upwork
// interviews) a follow-up draft covering scope, access needed and the next step.
//
// Generated once on request with structured output, then edited by the user. Stored at
// meetings/{id}/aiRecap/current, so deleting the meeting deletes it (recursive delete).
// Items keep the transcript lines they are based on as segment ids ("refs"), so the panel can show
// timestamps that survive edits and a live meeting gaining lines.
import { z as z4 } from 'zod/v4';
import { z } from 'zod';

// ---- what Claude returns (structured output) ----
const item = z4.object({ text: z4.string(), lines: z4.array(z4.string()) });
const recapShape = {
  summary: z4.string(),
  decisions: z4.array(item),
  actionItems: z4.array(z4.object({ task: z4.string(), owner: z4.string(), due: z4.string(), lines: z4.array(z4.string()) })),
  openQuestions: z4.array(item),
};
export const RECAP_OUTPUT = z4.object(recapShape);
export const UPWORK_RECAP_OUTPUT = z4.object({
  ...recapShape,
  followUp: z4.object({ scope: z4.string(), access: z4.array(z4.string()), nextStep: z4.string(), draft: z4.string() }),
});

export const isUpwork = (meeting) => meeting?.platform === 'upwork';

export function buildRecapRequest({ ctx, system, upwork }) {
  return {
    max_tokens: 16_000,
    system: [{ type: 'text', text: system }],
    messages: [{
      role: 'user',
      content: [
        // Same first block as Ask Meet Memo, so a recap right after a question reads the cache.
        { type: 'text', text: ctx.text, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: upwork ? 'Write the recap of this meeting, including the follow-up.' : 'Write the recap of this meeting.' },
      ],
    }],
  };
}

// Line ids -> segment ids; unknown ids are dropped, duplicates removed.
function refsOf(lines, lineToSegment) {
  const out = [];
  for (const l of lines || []) {
    const id = lineToSegment.get(Number(String(l).trim().replace(/^L/i, '')));
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

const trim = (s, max) => String(s ?? '').trim().slice(0, max);

// Claude's output -> the stored, editable recap.
export function fromModel(out, lineToSegment, { upwork }) {
  const recap = {
    summary: trim(out.summary, 4000),
    decisions: (out.decisions || []).map((d) => ({ text: trim(d.text, 1000), refs: refsOf(d.lines, lineToSegment) })).filter((d) => d.text),
    actionItems: (out.actionItems || []).map((a) => ({
      task: trim(a.task, 1000), owner: trim(a.owner, 200), due: trim(a.due, 200), refs: refsOf(a.lines, lineToSegment),
    })).filter((a) => a.task),
    openQuestions: (out.openQuestions || []).map((q) => ({ text: trim(q.text, 1000), refs: refsOf(q.lines, lineToSegment) })).filter((q) => q.text),
    followUp: null,
  };
  if (upwork && out.followUp) {
    recap.followUp = {
      scope: trim(out.followUp.scope, 4000),
      access: (out.followUp.access || []).map((a) => trim(a, 500)).filter(Boolean),
      nextStep: trim(out.followUp.nextStep, 1000),
      draft: trim(out.followUp.draft, 6000),
    };
  }
  return recap;
}

// ---- what the user saves after editing (PUT body) ----
const segRef = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const refs = z.array(segRef).max(50).default([]);
export const recapEditSchema = z.object({
  summary: z.string().max(4000).default(''),
  decisions: z.array(z.object({ text: z.string().max(1000), refs }).strict()).max(100).default([]),
  actionItems: z.array(z.object({
    task: z.string().max(1000), owner: z.string().max(200).default(''), due: z.string().max(200).default(''), refs,
  }).strict()).max(100).default([]),
  openQuestions: z.array(z.object({ text: z.string().max(1000), refs }).strict()).max(100).default([]),
  followUp: z.object({
    scope: z.string().max(4000).default(''),
    access: z.array(z.string().max(500)).max(50).default([]),
    nextStep: z.string().max(1000).default(''),
    draft: z.string().max(6000).default(''),
  }).strict().nullable().default(null),
}).strict();

// Drops empty rows the editor may leave behind.
export function cleanEdit(r) {
  return {
    summary: r.summary.trim(),
    decisions: r.decisions.map((d) => ({ ...d, text: d.text.trim() })).filter((d) => d.text),
    actionItems: r.actionItems.map((a) => ({ ...a, task: a.task.trim(), owner: a.owner.trim(), due: a.due.trim() })).filter((a) => a.task),
    openQuestions: r.openQuestions.map((q) => ({ ...q, text: q.text.trim() })).filter((q) => q.text),
    followUp: r.followUp ? {
      scope: r.followUp.scope.trim(),
      access: r.followUp.access.map((a) => a.trim()).filter(Boolean),
      nextStep: r.followUp.nextStep.trim(),
      draft: r.followUp.draft.trim(),
    } : null,
  };
}
