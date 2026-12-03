// Calculator tool for Ask Meet Memo. Claude does not do arithmetic in its head: for every sum,
// difference, ratio, percentage, average or rate it calls `calculate` with the expression and the
// numbers it took from the transcript (each with the line id it came from). The server evaluates
// the expression with the small parser below (no eval), checks that each number really appears on
// the line it cites, and returns the result to Claude. The panel shows every calculation: the
// numbers used, the expression, the result and the transcript timestamps of its inputs.
import { z } from 'zod';

export const CALCULATOR_TOOL = {
  name: 'calculate',
  description: 'Evaluate an arithmetic expression exactly and record which transcript numbers it used. Call it for every calculation in your answer (sums, differences, products, ratios, percentages, averages, rates, unit or time conversions) instead of working the numbers out yourself, then use the returned result. The user sees each calculation next to your answer.',
  // Tiny inputs: streaming them as they are generated changes nothing, but it is the
  // recommended setting for client tools on a streamed request. Inputs are validated below.
  eager_input_streaming: true,
  input_schema: {
    type: 'object',
    properties: {
      label: { type: 'string', description: 'Short name for what is being calculated, e.g. "Total monthly budget".' },
      expression: {
        type: 'string',
        description: 'The calculation, using only plain numbers (no thousands separators, units or currency symbols), + - * / ^, parentheses and the functions round(x, digits), floor, ceil, abs, sqrt, min, max. Write percentages as division, e.g. 1500 / 12000 * 100.',
      },
      inputs: {
        type: 'array',
        description: 'Every number in the expression that comes from the meeting, in order. Leave out constants you supplied yourself (such as 12 months or 100 for a percentage).',
        items: {
          type: 'object',
          properties: {
            value: { type: 'number', description: 'The number exactly as it appears in the expression.' },
            label: { type: 'string', description: 'What the number is, e.g. "Design budget".' },
            line: { type: 'string', description: 'The transcript line id it was said on, like "L12".' },
          },
          required: ['value', 'label', 'line'],
          additionalProperties: false,
        },
      },
    },
    required: ['label', 'expression', 'inputs'],
    additionalProperties: false,
  },
};

export const calculatorInput = z.object({
  label: z.string().trim().min(1).max(200),
  expression: z.string().trim().min(1).max(500),
  inputs: z.array(z.object({
    value: z.number().finite(),
    label: z.string().max(200).default(''),
    line: z.string().max(20).default(''),
  })).max(40).default([]),
});

// ---- expression evaluator: numbers, + - * / ^, parentheses, a few functions ----

const FUNCS = {
  round: { min: 1, max: 2, fn: (x, d = 0) => { const k = 10 ** Math.max(0, Math.min(10, Math.trunc(d))); return Math.round(x * k) / k; } },
  floor: { min: 1, max: 1, fn: Math.floor },
  ceil: { min: 1, max: 1, fn: Math.ceil },
  abs: { min: 1, max: 1, fn: Math.abs },
  sqrt: { min: 1, max: 1, fn: Math.sqrt },
  min: { min: 1, max: 40, fn: Math.min },
  max: { min: 1, max: 40, fn: Math.max },
};

export class CalcError extends Error {}

function tokenize(src) {
  const tokens = [];
  const re = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([a-z]+)|(\*\*|[-+*/^(),×÷−]))/giy;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new CalcError(`Unexpected character "${src.slice(i).trim()[0]}". Use plain numbers without commas, units or currency symbols.`);
    i = re.lastIndex;
    if (m[1] !== undefined) tokens.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) tokens.push({ t: 'name', v: m[2].toLowerCase() });
    else {
      const op = { '**': '^', '×': '*', '÷': '/', '−': '-' }[m[3]] || m[3];
      tokens.push({ t: 'op', v: op });
    }
  }
  return tokens;
}

// Grammar: expr = term (("+"|"-") term)* ; term = unary (("*"|"/") unary)* ;
//          unary = ("-"|"+") unary | power ; power = atom ("^" unary)? ; atom = num | name "(" args ")" | "(" expr ")"
export function evaluate(expression) {
  const tokens = tokenize(String(expression));
  if (!tokens.length) throw new CalcError('The expression is empty.');
  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const isOp = (v) => peek()?.t === 'op' && peek().v === v;
  const expect = (v) => { if (!isOp(v)) throw new CalcError(`Expected "${v}".`); pos += 1; };

  function expr() {
    let v = term();
    while (isOp('+') || isOp('-')) { const op = tokens[pos++].v; const r = term(); v = op === '+' ? v + r : v - r; }
    return v;
  }
  function term() {
    let v = unary();
    while (isOp('*') || isOp('/')) {
      const op = tokens[pos++].v;
      const r = unary();
      if (op === '/' && r === 0) throw new CalcError('Division by zero.');
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function unary() {
    if (isOp('-')) { pos += 1; return -unary(); }
    if (isOp('+')) { pos += 1; return unary(); }
    return power();
  }
  function power() {
    const base = atom();
    if (isOp('^')) { pos += 1; return base ** unary(); }
    return base;
  }
  function atom() {
    if (++depth > 60) throw new CalcError('The expression is nested too deeply.');
    try {
      const tok = tokens[pos];
      if (!tok) throw new CalcError('The expression ends too early.');
      if (tok.t === 'num') { pos += 1; return tok.v; }
      if (tok.t === 'op' && tok.v === '(') { pos += 1; const v = expr(); expect(')'); return v; }
      if (tok.t === 'name') {
        const f = FUNCS[tok.v];
        if (!f) throw new CalcError(`Unknown function "${tok.v}". Use round, floor, ceil, abs, sqrt, min or max.`);
        pos += 1;
        expect('(');
        const args = [expr()];
        while (isOp(',')) { pos += 1; args.push(expr()); }
        expect(')');
        if (args.length < f.min || args.length > f.max) throw new CalcError(`${tok.v}() takes ${f.min === f.max ? f.min : `${f.min} to ${f.max}`} argument(s).`);
        return f.fn(...args);
      }
      throw new CalcError(`Unexpected "${tok.v}".`);
    } finally {
      depth -= 1;
    }
  }

  const value = expr();
  if (pos < tokens.length) throw new CalcError(`Unexpected "${tokens[pos].v}" after the end of the expression.`);
  if (!Number.isFinite(value)) throw new CalcError('The result is not a finite number.');
  return value;
}

// Plain, readable result: up to 10 significant digits, no exponent for everyday sizes.
export function formatNumber(n) {
  if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
  const r = Number(n.toPrecision(10));
  return Math.abs(r) >= 1e15 || (r !== 0 && Math.abs(r) < 1e-6) ? r.toExponential() : String(r);
}

// Numbers mentioned in a caption line: "12,000", "12000", "$1.5k", "3 million", "40%".
export function numbersIn(text) {
  const out = [];
  const re = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)\s*(k|thousand|m|mm|million|bn|b|billion)?\b/gi;
  for (const m of String(text || '').matchAll(re)) {
    const base = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(base)) continue;
    out.push(base);
    const unit = (m[2] || '').toLowerCase();
    const mult = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 }[unit];
    if (mult) out.push(base * mult);
  }
  return out;
}

const close = (a, b) => Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-9);

// Runs one tool call. ctx: { lineToSegment, segments: Map(segmentId -> { time, speaker, text }) }.
// Returns { record, content, isError }: `record` is what the panel shows (null on error) and
// `content` is the tool_result text Claude reads.
export function runCalculation(rawInput, ctx) {
  const parsed = calculatorInput.safeParse(rawInput);
  if (!parsed.success) {
    return { record: null, isError: true, content: 'Invalid input: send { label, expression, inputs: [{ value, label, line }] }.' };
  }
  const { label, expression, inputs } = parsed.data;
  let value;
  try {
    value = evaluate(expression);
  } catch (err) {
    if (err instanceof CalcError) return { record: null, isError: true, content: `Could not evaluate "${expression}": ${err.message}` };
    throw err;
  }
  const literals = tokenize(expression).filter((t) => t.t === 'num').map((t) => t.v);
  const used = inputs.map((inp) => {
    const lineNo = Number(String(inp.line).trim().replace(/^L/i, ''));
    const segmentId = Number.isInteger(lineNo) ? ctx.lineToSegment.get(lineNo) || null : null;
    const seg = segmentId ? ctx.segments.get(segmentId) : null;
    return {
      value: inp.value,
      label: inp.label,
      segmentId,
      time: seg?.time || null,
      speaker: seg?.speaker || null,
      // Was this number actually said on the cited line? null when no valid line was cited.
      found: seg ? numbersIn(seg.text).some((n) => close(n, inp.value) || close(n, Math.abs(inp.value))) : null,
      inExpression: literals.some((n) => close(n, Math.abs(inp.value))),
    };
  });
  const resultText = formatNumber(value);
  const record = { label, expression, result: value, resultText, inputs: used };
  const warnings = [];
  const unsourced = used.filter((u) => u.found === false).map((u) => `${u.value} (${u.label})`);
  if (unsourced.length) warnings.push(`These numbers do not appear on the line you cited: ${unsourced.join(', ')}. Check them before relying on the result.`);
  const noLine = used.filter((u) => u.found === null).map((u) => `${u.value} (${u.label})`);
  if (noLine.length) warnings.push(`These numbers have no valid line id: ${noLine.join(', ')}.`);
  return {
    record,
    isError: false,
    content: JSON.stringify({ result: resultText, ...(warnings.length ? { warnings } : {}) }),
  };
}
