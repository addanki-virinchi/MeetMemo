// MD-01: Claude answers keep their structure (ui/markdown.js): code indentation, lists, tables,
// headings and LaTeX survive parsing, including while an answer is still streaming.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runClassic } from './harness.mjs';

const M = runClassic(['ui/markdown.js']).MeetMemoMarkdown;
const plain = (v) => JSON.parse(JSON.stringify(v));

test('fenced code keeps its indentation exactly, also inside a list item', () => {
  const src = [
    'Steps:',
    '1. Loop:',
    '   ```python',
    '   def f(xs):',
    '       for x in xs:',
    '',
    '           print(x)',
    '   ```',
    '2. Done',
  ].join('\n');
  const [p, list] = plain(M.parse(src));
  assert.deepEqual(p, { t: 'p', text: 'Steps:' });
  assert.equal(list.t, 'list');
  assert.equal(list.ordered, true);
  assert.equal(list.items.length, 2);
  assert.deepEqual(list.items[0].blocks[1], {
    t: 'code', lang: 'python', text: 'def f(xs):\n    for x in xs:\n\n        print(x)', open: false,
  });
});

test('an unfinished fence while streaming is still a code block', () => {
  const blocks = plain(M.parse('Here:\n```js\nif (a) {\n\treturn 1;', { streaming: true }));
  assert.deepEqual(blocks[1], { t: 'code', lang: 'js', text: 'if (a) {\n\treturn 1;', open: true });
});

test('headings, nested lists, quotes, rules and tables', () => {
  const src = '## Plan\n\n- top\n  - nested\n- next\n\n---\n> note\n\n| a | b |\n|:--|--:|\n| 1 | 2 |';
  const b = plain(M.parse(src));
  assert.deepEqual(b.map((x) => x.t), ['h', 'list', 'hr', 'quote', 'table']);
  assert.equal(b[0].level, 2);
  assert.equal(b[1].items.length, 2);
  assert.equal(b[1].items[0].blocks[1].t, 'list');
  assert.deepEqual(b[4].align, ['left', 'right']);
  assert.deepEqual(b[4].rows, [['1', '2']]);
});

test('paragraph lines keep their line breaks and inner spacing', () => {
  const [p] = plain(M.parse('  12\n+ 34\n= 46'));
  assert.equal(p.text, '12\n+ 34\n= 46');
});

test('display math blocks are kept whole', () => {
  const src = 'Solve:\n$$\n\\begin{aligned}\nx &= 1 + 2 \\\\\n  &= 3\n\\end{aligned}\n$$\nSo x is 3.';
  const b = plain(M.parse(src));
  assert.deepEqual(b.map((x) => x.t), ['p', 'math', 'p']);
  assert.equal(b[1].text, '\\begin{aligned}\nx &= 1 + 2 \\\\\n  &= 3\n\\end{aligned}');
  assert.equal(plain(M.parse('\\[ a^2 + b^2 = c^2 \\]'))[0].text, 'a^2 + b^2 = c^2');
});

test('LaTeX commands read as Unicode', () => {
  assert.equal(M.tex('x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}'), 'x = (-b ± √(b²-4ac))/(2a)');
  assert.equal(M.tex('\\sum_{i=1}^{n} i^2 \\le 90^\\circ'), 'Σᵢ₌₁ⁿ i² ≤ 90°');
  assert.equal(M.tex('\\alpha \\times \\mathbb{R} \\to \\infty'), 'α × ℝ → ∞');
  assert.equal(M.tex('\\left( \\frac{1}{2} \\right)'), '( 1/2 )');
});

test('the block being streamed is marked so dangling markers close early', () => {
  const b = plain(M.parse('- one\n- two **bo', { streaming: true }));
  assert.equal(b[0].items[1].blocks[0].tail, true);
});
