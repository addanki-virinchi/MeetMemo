// Markdown for Claude's answers: the Claude tab (sync/assist-dock.js), Ask Meet Memo
// (ai/askPanel.js) and live answers (ai/livePanel.js). Classic script: sets self.MeetMemoMarkdown.
//
// parse(text) turns the answer into a small block tree (pure, testable without a DOM); render()
// builds DOM from it with createElement/textContent only, so model text never becomes markup.
// Covered: paragraphs (line breaks and runs of spaces kept), headings, nested bullet / numbered
// lists, block quotes, GFM tables, rules, fenced code (language label, syntax colours, copy,
// indentation kept exactly), inline `code`, **bold**, *italic*, ~~strike~~, links, and LaTeX
// ($…$, \(…\), $$…$$, \[…\], \begin{aligned}…) shown with common commands as Unicode, with
// aligned rows kept in columns. While streaming, an unfinished fence or ** still renders sensibly.
(() => {
  // ---------------------------------------------------------------- block parser
  const indentOf = (line) => {
    let n = 0;
    for (const ch of line) { if (ch === ' ') n += 1; else if (ch === '\t') n += 4 - (n % 4); else break; }
    return n;
  };
  // Remove up to `cols` columns of leading indentation, keeping anything deeper.
  const unindent = (line, cols) => {
    let n = 0; let i = 0;
    while (i < line.length && n < cols) {
      if (line[i] === ' ') n += 1;
      else if (line[i] === '\t') { const w = 4 - (n % 4); if (n + w > cols) break; n += w; } else break;
      i += 1;
    }
    return line.slice(i);
  };
  const blank = (l) => !l.trim();

  const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
  const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
  const QUOTE = /^ {0,3}> ?/;
  // "+" is not a bullet here: in calculation steps "+ 34" is arithmetic, not a list.
  const ITEM = /^(\s*)([-*•]|\d{1,9}[.)])([ \t]+)(.*)$/;
  const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
  const MATH_OPEN = /^\s*(\$\$|\\\[|\\begin\{([a-zA-Z*]+)\})/;

  const isTableStart = (lines, i) => lines[i].includes('|') && i + 1 < lines.length
    && lines[i + 1].includes('-') && TABLE_SEP.test(lines[i + 1]) && (lines[i + 1].includes('|') || lines[i].trim().startsWith('|'));
  const startsBlock = (lines, i) => {
    const l = lines[i];
    return FENCE.test(l) || HR.test(l) || HEADING.test(l) || QUOTE.test(l) || ITEM.test(l) || MATH_OPEN.test(l) || isTableStart(lines, i);
  };

  const splitRow = (row) => {
    let s = row.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = ''; let code = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i += 1; continue; }
      if (ch === '`') code = !code;
      if (ch === '|' && !code) { cells.push(cur.trim()); cur = ''; } else cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  };

  function parseBlocks(lines) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) { i += 1; continue; }

      // fenced code: the body is kept byte for byte (minus the fence's own indentation)
      const f = line.match(FENCE);
      if (f) {
        const ind = indentOf(f[1]);
        const close = new RegExp(`^\\s*${f[2][0] === '`' ? '`' : '~'}{${f[2].length},}\\s*$`);
        const body = [];
        let j = i + 1;
        while (j < lines.length && !close.test(lines[j])) { body.push(unindent(lines[j], ind)); j += 1; }
        out.push({ t: 'code', lang: f[3].toLowerCase(), text: body.join('\n'), open: j >= lines.length });
        i = j + 1;
        continue;
      }

      // display math: $$ … $$, \[ … \], or a bare \begin{env} … \end{env}
      const m = line.match(MATH_OPEN);
      if (m) {
        const env = m[2];
        const end = env ? `\\end{${env}}` : m[1] === '$$' ? '$$' : '\\]';
        const first = line.trim().slice(env ? 0 : m[1].length);
        const body = [];
        let j = i;
        let rest = first;
        let closed = false;
        for (;;) {
          const at = rest.indexOf(end);
          if (at !== -1) { body.push(env ? rest.slice(0, at + end.length) : rest.slice(0, at)); closed = true; break; }
          body.push(rest);
          j += 1;
          if (j >= lines.length) break;
          rest = lines[j];
        }
        // "$$x$$ is the answer": text after the closing marker becomes its own paragraph.
        const tail = closed ? rest.slice(rest.indexOf(end) + end.length).trim() : '';
        out.push({ t: 'math', text: body.join('\n').trim(), display: true });
        i = j + 1;
        if (tail) { lines.splice(i, 0, tail); }
        continue;
      }

      if (HR.test(line)) { out.push({ t: 'hr' }); i += 1; continue; }

      const h = line.match(HEADING);
      if (h) { out.push({ t: 'h', level: h[1].length, text: h[2] }); i += 1; continue; }

      if (isTableStart(lines, i)) {
        const head = splitRow(lines[i]);
        const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
        const rows = [];
        let j = i + 2;
        while (j < lines.length && !blank(lines[j]) && lines[j].includes('|')) { rows.push(splitRow(lines[j])); j += 1; }
        out.push({ t: 'table', head, align, rows });
        i = j;
        continue;
      }

      if (QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && QUOTE.test(lines[i])) { body.push(lines[i].replace(QUOTE, '')); i += 1; }
        out.push({ t: 'quote', blocks: parseBlocks(body) });
        continue;
      }

      const it = line.match(ITEM);
      if (it) { i = parseList(lines, i, out); continue; }

      // paragraph: consecutive lines until a blank line or another block starts
      const para = [line.replace(/^\s+/, '')];
      i += 1;
      while (i < lines.length && !blank(lines[i]) && !startsBlock(lines, i)) { para.push(lines[i]); i += 1; }
      out.push({ t: 'p', text: para.join('\n') });
    }
    return out;
  }

  function parseList(lines, start, out) {
    const first = lines[start].match(ITEM);
    const base = indentOf(first[1]);
    const ordered = /\d/.test(first[2]);
    const list = { t: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [] };
    let i = start;
    while (i < lines.length) {
      const m = lines[i].match(ITEM);
      if (!m || indentOf(m[1]) > base + 1 || indentOf(m[1]) < base || /\d/.test(m[2]) !== ordered) break;
      // Content of this item: the text after the marker, then every line indented past `base`
      // (blank lines included while the item continues). Nested lists stay indented one level.
      const contentCol = Math.min(indentOf(m[1]) + m[2].length + Math.min(m[3].length, 4), base + 6);
      const body = [m[4]];
      let j = i + 1;
      let inFence = FENCE.test(m[4]);
      while (j < lines.length) {
        const l = lines[j];
        if (inFence) { body.push(unindent(l, contentCol)); if (FENCE.test(l)) inFence = false; j += 1; continue; }
        if (blank(l)) {
          let k = j + 1;
          while (k < lines.length && blank(lines[k])) k += 1;
          if (k < lines.length && indentOf(lines[k]) > base) { while (j < k) { body.push(''); j += 1; } continue; }
          break;
        }
        const ind = indentOf(l);
        if (ind > base) {
          body.push(unindent(l, contentCol));
          if (FENCE.test(l)) inFence = true;
          j += 1;
          continue;
        }
        // a lazy continuation line of the item's paragraph (no indentation, no new block)
        if (!ITEM.test(l) && !startsBlock(lines, j) && !blank(lines[j - 1])) { body.push(l); j += 1; continue; }
        break;
      }
      list.items.push({ blocks: parseBlocks(body) });
      i = j;
      // A blank line between items keeps the list going.
      let k = i;
      while (k < lines.length && blank(lines[k])) k += 1;
      if (k > i && k < lines.length) {
        const n = lines[k].match(ITEM);
        if (n && indentOf(n[1]) >= base && indentOf(n[1]) <= base + 1 && /\d/.test(n[2]) === ordered) i = k;
      }
    }
    out.push(list);
    return i;
  }

  function parse(text, { streaming = false } = {}) {
    const src = String(text ?? '').replace(/\r\n?/g, '\n');
    const blocks = parseBlocks(src.split('\n'));
    if (streaming) {
      // Mark the block still being written so dangling ** or ` close early instead of flashing.
      let b = blocks[blocks.length - 1];
      while (b && (b.t === 'list' || b.t === 'quote')) {
        const kids = b.t === 'list' ? b.items[b.items.length - 1]?.blocks : b.blocks;
        b = kids?.[kids.length - 1];
      }
      if (b && (b.t === 'p' || b.t === 'h')) b.tail = true;
    }
    return blocks;
  }

  // ---------------------------------------------------------------- LaTeX → readable Unicode
  const SYM = {
    times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
    approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝', infty: '∞', to: '→', rightarrow: '→',
    leftarrow: '←', gets: '←', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', leftrightarrow: '↔', iff: '⇔',
    implies: '⇒', mapsto: '↦', sum: 'Σ', prod: 'Π', int: '∫', iint: '∬', oint: '∮', partial: '∂', nabla: '∇',
    forall: '∀', exists: '∃', in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
    cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', setminus: '∖', circ: '∘', degree: '°', angle: '∠', perp: '⊥',
    parallel: '∥', ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', dots: '…', mid: '|', neg: '¬', lnot: '¬',
    land: '∧', wedge: '∧', lor: '∨', vee: '∨', oplus: '⊕', otimes: '⊗', star: '⋆', ast: '∗', prime: '′',
    lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', langle: '⟨', rangle: '⟩', vert: '|', Vert: '‖', lvert: '|',
    rvert: '|', ll: '≪', gg: '≫', therefore: '∴', because: '∵', hbar: 'ħ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ',
    checkmark: '✓', triangle: '△', square: '□', bullet: '•', backslash: '\\',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
    vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ', rho: 'ρ',
    sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
    Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ',
    Omega: 'Ω', quad: '  ', qquad: '    ', ',': ' ', ';': ' ', ':': ' ', '!': '', ' ': ' ',
    '{': '{', '}': '}', '%': '%', '$': '$', '&': '&', '#': '#', '_': '_', '|': '‖',
  };
  const FUNCS = new Set(['sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh',
    'log', 'ln', 'lg', 'exp', 'lim', 'max', 'min', 'sup', 'inf', 'det', 'gcd', 'deg', 'dim', 'ker', 'arg', 'mod', 'bmod', 'Pr']);
  const DROP = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'displaystyle',
    'textstyle', 'limits', 'nolimits', 'middle']);
  const WRAP = new Set(['text', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'boxed',
    'operatorname', 'mbox', 'hbox', 'bm', 'boldsymbol', 'mathcal', 'mathscr', 'emph']);
  const BB = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', E: '𝔼' };
  const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ', x: 'ˣ', y: 'ʸ', k: 'ᵏ', m: 'ᵐ', a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', t: 'ᵗ', T: 'ᵀ', '*': '*', '′': '′', '∘': '°', '°': '°' };
  const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎', a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ', o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ' };
  const ACCENT = { hat: '̂', bar: '̄', overline: '̅', vec: '⃗', dot: '̇', ddot: '̈', tilde: '̃', widehat: '̂', widetilde: '̃' };

  // Reads one argument at s[i]: a {group} (brace-matched) or a single character / \command.
  function arg(s, i) {
    while (s[i] === ' ') i += 1;
    if (s[i] === '{') {
      let depth = 0;
      for (let j = i; j < s.length; j += 1) {
        if (s[j] === '\\') { j += 1; continue; }
        if (s[j] === '{') depth += 1;
        else if (s[j] === '}' && --depth === 0) return { v: s.slice(i + 1, j), end: j + 1 };
      }
      return { v: s.slice(i + 1), end: s.length };
    }
    if (s[i] === '\\') { const m = s.slice(i).match(/^\\([a-zA-Z]+|.)/); return { v: m[0], end: i + m[0].length }; }
    return { v: s[i] ?? '', end: i + 1 };
  }
  // Needs no brackets: a plain number or one symbol ("1/2", "√x"; but "(2a)", "√(ab)").
  const simple = (t) => /^\d+(?:\.\d+)?$/.test(t) || [...t].length === 1;
  const script = (t, map, mark) => ([...t].every((c) => map[c]) ? [...t].map((c) => map[c]).join('') : `${mark}${simple(t) ? t : `(${t})`}`);

  function tex(s) {
    let out = '';
    for (let i = 0; i < s.length;) {
      const ch = s[i];
      if (ch === '\\') {
        if (s[i + 1] === '\\') { out += '\n'; i += 2; continue; }
        const m = s.slice(i).match(/^\\([a-zA-Z]+|.)/);
        if (!m) { out += ch; i += 1; continue; }
        const name = m[1];
        i += m[0].length;
        if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
          const a = arg(s, i); const b = arg(s, a.end); i = b.end;
          const n = tex(a.v); const d = tex(b.v);
          out += `${simple(n) ? n : `(${n})`}/${simple(d) ? d : `(${d})`}`;
        } else if (name === 'sqrt') {
          let root = '';
          if (s[i] === '[') { const e = s.indexOf(']', i); root = tex(s.slice(i + 1, e)); i = e + 1; }
          const a = arg(s, i); i = a.end;
          const v = tex(a.v);
          out += `${root ? script(root, SUP, '') : ''}√${simple(v) ? v : `(${v})`}`;
        } else if (name === 'mathbb') {
          const a = arg(s, i); i = a.end; out += [...a.v].map((c) => BB[c] || c).join('');
        } else if (WRAP.has(name)) {
          const a = arg(s, i); i = a.end; out += name.startsWith('text') || name === 'mbox' ? a.v : tex(a.v);
        } else if (ACCENT[name]) {
          const a = arg(s, i); i = a.end; const v = tex(a.v); out += `${v}${ACCENT[name]}`;
        } else if (name === 'begin' || name === 'end') {
          i = arg(s, i).end; // environment name; rows and & are handled by the renderer
          if (name === 'begin' && s[i] === '{') i = arg(s, i).end; // array column spec
        } else if (name === 'binom') {
          const a = arg(s, i); const b = arg(s, a.end); i = b.end; out += `C(${tex(a.v)}, ${tex(b.v)})`;
        } else if (DROP.has(name)) {
          // sizing commands: drop them, keep the delimiter that follows (\left( → "(", \left. → "")
          if (s[i] === '.') i += 1;
        } else if (SYM[name] !== undefined) out += SYM[name];
        else if (FUNCS.has(name)) out += name === 'bmod' ? ' mod ' : name;
        else out += `\\${name}`;
      } else if (ch === '^' || ch === '_') {
        const a = arg(s, i + 1); i = a.end;
        out += script(tex(a.v), ch === '^' ? SUP : SUB, ch);
      } else if (ch === '{' || ch === '}') i += 1;
      else if (ch === '~') { out += ' '; i += 1; } else { out += ch; i += 1; }
    }
    return out;
  }
  const texInline = (s) => tex(s).replace(/\n/g, ' ');

  // ---------------------------------------------------------------- inline parser
  // Earliest match wins; at the same position the first alternative wins.
  const INLINE = new RegExp([
    /(?<tick>`+)(?<code>[^`][\s\S]*?)\k<tick>(?!`)/.source,
    /\\\((?<pm>[\s\S]+?)\\\)|\\\[(?<bm>[\s\S]+?)\\\]/.source, // \( … \) and \[ … \] inside a line
    /\$\$(?<dm>[^$]+?)\$\$/.source,
    // $…$, but not prices: "$5 and $10" fails because the closing $ needs no space before it
    // and no digit after it.
    /\$(?=[^\s$])(?<sm>(?:\\\$|[^$\n])+?)(?<=[^\s\\])\$(?![\w$])/.source,
    /\\(?<esc>[\\`*_{}[\]()#+\-.!~|$<>])/.source,
    /\[\[cite:(?<cite>\d+)\]\]/.source,
    /\*\*(?=\S)(?<b1>[\s\S]+?)(?<=\S)\*\*(?!\*)/.source,
    /(?<![\w])__(?=\S)(?<b2>[\s\S]+?)(?<=\S)__(?![\w])/.source,
    /~~(?=\S)(?<del>[\s\S]+?)(?<=\S)~~/.source,
    /(?<![*\w\\])\*(?=[^\s*])(?<i1>[\s\S]*?[^\s*\\])\*(?![*\w])/.source,
    /(?<![\w\\])_(?=[^\s_])(?<i2>[\s\S]*?[^\s_\\])_(?![\w])/.source,
    /\[(?<lt>[^\]\n]+)\]\(\s*(?<lu>(?:https?:\/\/|mailto:)[^\s)]+)(?:\s+"[^"]*")?\s*\)/.source,
    /(?<url>https?:\/\/[^\s<>()[\]]+[^\s<>()[\].,;:!?'"*_])/.source,
  ].join('|'), 'g');

  // ---------------------------------------------------------------- syntax colours
  const KW = new Set(('abstract and as assert async await break case catch class const continue def default defer del delete do elif else enum '
    + 'except export extends final finally fn for foreach from func function global go goto if impl implements import in instanceof '
    + 'interface is lambda let loop match mod module mut namespace new nonlocal not of or package pass private protected pub public raise '
    + 'readonly return select self static struct super switch synchronized then this throw throws trait try type typeof unsafe use using '
    + 'var void volatile when where while with yield int long short float double char bool boolean byte string str void unsigned signed '
    + 'auto register sizeof typedef union extern inline template typename virtual override friend operator echo fi done esac local '
    + 'begin end proc require include println printf val object companion data sealed open internal lateinit by get set chan range '
    + 'map defer fallthrough crate dyn ref move where loop elsif unless until redo rescue ensure yield')
    .split(' '));
  const SQL_KW = new Set(('select from where and or not insert into values update set delete create table drop alter add primary key '
    + 'foreign references join left right inner outer full on group by order having limit offset as distinct union all exists in is '
    + 'null like between case when then else end index view with desc asc count sum avg min max default constraint unique check returning')
    .split(' '));
  const LIT = new Set(['true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'nil', 'NULL', 'nullptr', 'NaN', 'Infinity']);
  const HASH = new Set(['python', 'py', 'ruby', 'rb', 'bash', 'sh', 'shell', 'zsh', 'console', 'r', 'yaml', 'yml', 'toml', 'perl',
    'pl', 'powershell', 'ps1', 'dockerfile', 'makefile', 'make', 'ini', 'conf', 'nim', 'julia', 'elixir', 'ex', 'coffee']);
  const DASH = new Set(['sql', 'mysql', 'postgres', 'postgresql', 'psql', 'sqlite', 'plsql', 'lua', 'haskell', 'hs', 'elm']);
  const MARKUP = new Set(['html', 'xml', 'svg', 'vue', 'svelte', 'xhtml', 'jsx', 'tsx']);
  const PLAIN = new Set(['text', 'txt', 'plain', 'plaintext', 'output', 'log', 'math', 'csv']);

  function tokenRegex(lang) {
    const comment = HASH.has(lang) ? '#[^\\n]*' : DASH.has(lang) ? '--[^\\n]*' : lang === 'json' ? '(?!)' : '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?(?:\\*\\/|$)';
    const markup = MARKUP.has(lang) ? '|<!--[\\s\\S]*?(?:-->|$)|<\\/?[A-Za-z][\\w:.-]*' : '';
    const strs = (['python', 'py'].includes(lang) ? '"""[\\s\\S]*?(?:"""|$)|\'\'\'[\\s\\S]*?(?:\'\'\'|$)|' : '')
      + '"(?:\\\\.|[^"\\\\\\n])*"?'
      + (lang === 'rust' || lang === 'rs' ? '' : '|\'(?:\\\\.|[^\'\\\\\\n])*\'?') // Rust: 'a is a lifetime
      + (HASH.has(lang) || DASH.has(lang) ? '' : '|`(?:\\\\.|[^`\\\\])*`?');
    return new RegExp(`(${comment}${markup})|(${strs})|(\\b(?:0[xob][\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)[a-zA-Z]*\\b)|([A-Za-z_$][\\w$]*)(?=(\\s*\\()?)`, 'g');
  }

  // ---------------------------------------------------------------- DOM
  function create(doc, opts) {
    const el = (tag, cls, text) => {
      const e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };

    function inline(parent, text, tail) {
      let s = text;
      if (tail) {
        if ((s.match(/\*\*/g) || []).length % 2) s += '**';
        if ((s.replace(/\\`/g, '').match(/`/g) || []).length % 2) s += '`';
      }
      let i = 0;
      for (const m of s.matchAll(INLINE)) {
        const g = m.groups;
        if (m.index > i) parent.append(s.slice(i, m.index));
        i = m.index + m[0].length;
        const math = g.pm ?? g.bm ?? g.dm ?? g.sm;
        if (g.code !== undefined) {
          let c = g.code;
          if (/^ [\s\S]*\S[\s\S]* $/.test(c)) c = c.slice(1, -1);
          parent.append(el('code', 'md-ic', c.replace(/\n/g, ' ')));
        } else if (math !== undefined) {
          const e = el('span', 'md-math', texInline(math));
          e.title = math;
          parent.append(e);
        } else if (g.esc !== undefined) parent.append(g.esc);
        else if (g.cite !== undefined) {
          const n = opts.cite?.(Number(g.cite));
          if (n) parent.append(n);
        } else if (g.b1 !== undefined || g.b2 !== undefined) {
          const e = el('strong'); inline(e, g.b1 ?? g.b2); parent.append(e);
        } else if (g.del !== undefined) {
          const e = el('del'); inline(e, g.del); parent.append(e);
        } else if (g.i1 !== undefined || g.i2 !== undefined) {
          const e = el('em'); inline(e, g.i1 ?? g.i2); parent.append(e);
        } else {
          const a = el('a', 'md-a');
          a.href = g.lu ?? g.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          if (g.lt !== undefined) inline(a, g.lt); else a.textContent = g.url;
          parent.append(a);
        }
      }
      if (i < s.length) parent.append(s.slice(i));
    }

    function lines(parent, text, tail) {
      text.split('\n').forEach((line, n) => {
        if (n) parent.append(el('br'));
        // Two trailing spaces (a Markdown hard break) are layout, not content.
        inline(parent, line.replace(/ {2,}$/, ''), tail);
      });
    }

    function highlight(code, text, lang) {
      // Untagged blocks are usually program output or ASCII layouts: colouring them would guess.
      if (!lang || PLAIN.has(lang) || text.length > 60000) { code.textContent = text; return; }
      const re = tokenRegex(lang);
      const kw = DASH.has(lang) && lang !== 'lua' && lang !== 'haskell' && lang !== 'hs' && lang !== 'elm' ? SQL_KW : KW;
      let i = 0;
      for (const m of text.matchAll(re)) {
        if (!m[0]) continue;
        if (m.index > i) code.append(text.slice(i, m.index));
        i = m.index + m[0].length;
        let cls = '';
        if (m[1]) cls = m[1].startsWith('<') && !m[1].startsWith('<!--') ? 'md-t' : 'md-c';
        else if (m[2]) cls = 'md-s';
        else if (m[3]) cls = 'md-n';
        else if (m[4]) {
          const w = m[4];
          if (LIT.has(w)) cls = 'md-l';
          else if (kw.has(kw === SQL_KW ? w.toLowerCase() : w)) cls = 'md-k';
          else if (m[5]) cls = 'md-f';
          else if (/^[A-Z][a-z0-9]+[A-Za-z0-9]*$/.test(w)) cls = 'md-ty';
        }
        if (cls) code.append(el('span', cls, m[0])); else code.append(m[0]);
      }
      if (i < text.length) code.append(text.slice(i));
    }

    function codeBlock(b) {
      const box = el('div', 'md-code');
      const head = el('div', 'md-code-head');
      head.append(el('span', 'md-lang', b.lang || 'code'));
      const copy = el('button', 'md-copy', 'Copy');
      copy.type = 'button';
      copy.title = 'Copy code';
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(b.text); copy.textContent = 'Copied'; } catch { copy.textContent = 'Copy failed'; }
        setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
      });
      head.append(copy);
      const pre = el('pre');
      const code = el('code');
      if (b.lang) code.dataset.lang = b.lang;
      highlight(code, b.text, b.lang);
      pre.append(code);
      box.append(head, pre);
      return box;
    }

    function mathBlock(b) {
      const box = el('div', 'md-math-block');
      box.title = b.text;
      const env = b.text.match(/^\\begin\{([a-zA-Z*]+)\}/)?.[1] || '';
      const inner = b.text.replace(/^\\begin\{[a-zA-Z*]+\}(\{[^}]*\})?/, '').replace(/\\end\{[a-zA-Z*]+\}\s*$/, '');
      const rows = inner.split(/\\\\(?:\[[^\]]*\])?/).map((r) => r.replace(/\\hline/g, '').trim()).filter((r, n, a) => r || (n && n < a.length - 1));
      if (rows.some((r) => r.includes('&'))) {
        // aligned / cases / matrix rows: keep the columns lined up
        const t = el('table', `md-math-grid${/matrix|array/.test(env) ? ' matrix' : ''}`);
        for (const r of rows) {
          const tr = el('tr');
          r.split(/(?<!\\)&/).forEach((c, n) => tr.append(el('td', /align|eqnarray|split/.test(env) || !env ? (n % 2 ? 'l' : 'r') : '', texInline(c.trim()))));
          t.append(tr);
        }
        if (env === 'cases') { const w = el('div', 'md-cases'); w.append(t); box.append(w); } else box.append(t);
      } else box.append(rows.map((r) => texInline(r)).join('\n'));
      return box;
    }

    function blocks(parent, list, tight) {
      for (const b of list) {
        if (b.t === 'p') {
          if (tight) { lines(parent, b.text, b.tail); continue; }
          const p = el('p'); lines(p, b.text, b.tail); parent.append(p);
        } else if (b.t === 'h') {
          const h = el(`h${Math.min(6, b.level + 2)}`, `md-h md-h${b.level}`); inline(h, b.text, b.tail); parent.append(h);
        } else if (b.t === 'code') parent.append(codeBlock(b));
        else if (b.t === 'math') parent.append(mathBlock(b));
        else if (b.t === 'hr') parent.append(el('hr'));
        else if (b.t === 'quote') { const q = el('blockquote'); blocks(q, b.blocks); parent.append(q); } else if (b.t === 'list') {
          const l = el(b.ordered ? 'ol' : 'ul');
          if (b.ordered && b.start !== 1) l.start = b.start;
          for (const item of b.items) {
            const li = el('li');
            // A one-paragraph item renders inline; richer items keep their paragraphs.
            const only = item.blocks.length && item.blocks[0].t === 'p';
            blocks(li, item.blocks.slice(0, only ? 1 : 0), true);
            blocks(li, item.blocks.slice(only ? 1 : 0));
            l.append(li);
          }
          parent.append(l);
        } else if (b.t === 'table') {
          const wrap = el('div', 'md-table');
          const t = el('table');
          const head = el('thead');
          const hr = el('tr');
          b.head.forEach((c, n) => { const th = el('th'); if (b.align[n]) th.style.textAlign = b.align[n]; inline(th, c); hr.append(th); });
          head.append(hr);
          const body = el('tbody');
          for (const r of b.rows) {
            const tr = el('tr');
            b.head.forEach((_, n) => { const td = el('td'); if (b.align[n]) td.style.textAlign = b.align[n]; inline(td, r[n] ?? ''); tr.append(td); });
            body.append(tr);
          }
          t.append(head, body);
          wrap.append(t);
          parent.append(wrap);
        }
      }
    }
    return { blocks, el };
  }

  // render(text, { streaming, cite, className, doc }) → a <div class="md"> element.
  // cite(n) may return a node for a [[cite:N]] marker (or null to drop it).
  function render(text, opts = {}) {
    const doc = opts.doc || document;
    const { blocks, el } = create(doc, opts);
    const root = el('div', `md${opts.className ? ` ${opts.className}` : ''}`);
    blocks(root, parse(text, opts));
    if (opts.streaming && opts.caret !== false) {
      // The typing caret goes at the end of the text being written: walk down through block
      // containers to the last text block (paragraph, heading, list item, code, table cell).
      const CONTAINER = /^(DIV|UL|OL|LI|BLOCKQUOTE|PRE|TABLE|THEAD|TBODY|TR)$/;
      const LEAF = /^(P|H\d|CODE|TD|TH)$/;
      let n = root;
      for (let c = n.lastElementChild; c && (CONTAINER.test(c.tagName) || LEAF.test(c.tagName)); c = n.lastElementChild) {
        n = c;
        if (LEAF.test(c.tagName)) break;
      }
      n.append(el('span', opts.caretClass || 'caret'));
    }
    return root;
  }

  // Shared styles. Colours come from custom properties so each surface can theme them; the
  // defaults follow the page's light / dark scheme.
  const css = `
    .md { overflow-wrap: anywhere; }
    .md > :first-child { margin-top: 0; }
    .md > :last-child { margin-bottom: 0; }
    .md p { margin: 0 0 .7em; white-space: pre-wrap; font-variant-numeric: tabular-nums; }
    .md li { white-space: pre-wrap; }
    .md li > ul, .md li > ol { white-space: normal; }
    .md ul, .md ol { margin: 0 0 .7em; padding-inline-start: 1.4em; }
    .md li { margin: 0 0 .3em; }
    .md li > p { margin: .3em 0; }
    .md li > ul, .md li > ol, .md li > .md-code, .md li > .md-math-block, .md li > .md-table { margin-top: .35em; margin-bottom: .35em; }
    .md .md-h { margin: .9em 0 .4em; font-weight: 650; line-height: 1.3; color: var(--md-strong, inherit); }
    .md .md-h1 { font-size: 1.22em; } .md .md-h2 { font-size: 1.12em; } .md .md-h3 { font-size: 1.04em; }
    .md .md-h4, .md .md-h5, .md .md-h6 { font-size: 1em; }
    .md strong { font-weight: 650; color: var(--md-strong, inherit); }
    .md hr { margin: .9em 0; border: 0; border-top: 1px solid var(--md-line); }
    .md blockquote { margin: 0 0 .7em; padding: .1em 0 .1em .9em; border-inline-start: 3px solid var(--md-line); color: var(--md-muted); }
    .md a.md-a { color: var(--md-link); text-decoration: underline; text-underline-offset: 2px; }
    .md .md-ic { font: .88em/1.4 var(--md-mono); padding: .1em .35em; border-radius: 4px; background: var(--md-code-bg);
      border: 1px solid var(--md-line); white-space: break-spaces; }
    .md .md-code { margin: 0 0 .8em; border: 1px solid var(--md-line); border-radius: 9px; background: var(--md-code-bg);
      overflow: hidden; white-space: normal; }
    .md .md-code-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 6px 3px 11px;
      border-bottom: 1px solid var(--md-line); font: 11.5px/1.6 var(--md-mono); color: var(--md-muted); }
    .md .md-copy { padding: 1px 8px; border: 0; border-radius: 5px; background: none; color: inherit; font: inherit; cursor: pointer; }
    .md .md-copy:hover { background: var(--md-line); color: var(--md-strong, inherit); }
    .md pre { margin: 0; padding: 10px 12px; overflow-x: auto; white-space: pre; tab-size: 4; -moz-tab-size: 4;
      scrollbar-width: thin; }
    .md pre code { font: 12.5px/1.55 var(--md-mono); color: var(--md-code-fg, inherit); white-space: pre; background: none; padding: 0; border: 0; }
    .md .md-k { color: var(--md-k); } .md .md-s { color: var(--md-s); } .md .md-n, .md .md-l { color: var(--md-n); }
    .md .md-c { color: var(--md-c); font-style: italic; } .md .md-f { color: var(--md-f); } .md .md-ty, .md .md-t { color: var(--md-ty); }
    .md .md-math { font-family: var(--md-math-font); font-size: 1.05em; white-space: nowrap; }
    .md .md-math-block { margin: 0 0 .8em; padding: 8px 12px; overflow-x: auto; scrollbar-width: thin; border-radius: 8px; background: var(--md-code-bg);
      font: 1.05em/1.7 var(--md-math-font); white-space: pre; text-align: left; }
    .md .md-math-grid { border-collapse: collapse; }
    .md .md-math-grid td { padding: 0 .25em; white-space: pre; }
    .md .md-math-grid td.r { text-align: right; } .md .md-math-grid td.l { text-align: left; }
    .md .md-math-grid.matrix { border-inline: 1.5px solid currentColor; border-radius: 4px; }
    .md .md-math-grid.matrix td { padding: 0 .6em; text-align: center; }
    .md .md-cases { display: inline-block; padding-inline-start: .5em; border-inline-start: 1.5px solid currentColor; border-radius: 6px 0 0 6px; }
    .md .md-table { margin: 0 0 .8em; overflow-x: auto; scrollbar-width: thin; border: 1px solid var(--md-line); border-radius: 8px; }
    .md .md-table table { border-collapse: collapse; width: 100%; font-size: .93em; }
    .md .md-table th, .md .md-table td { padding: 5px 10px; border-bottom: 1px solid var(--md-line); text-align: left; vertical-align: top; white-space: normal; }
    .md .md-table th { font-weight: 650; background: var(--md-code-bg); color: var(--md-strong, inherit); }
    .md .md-table tr:last-child td { border-bottom: 0; }
    :where(.md) {
      --md-mono: ui-monospace, 'Cascadia Mono', Consolas, Menlo, monospace;
      --md-math-font: 'Cambria Math', 'STIX Two Math', 'Latin Modern Math', Cambria, 'Times New Roman', serif;
      --md-line: rgba(127, 127, 127, .28); --md-code-bg: rgba(127, 127, 127, .1); --md-muted: rgba(127, 127, 127, 1);
      --md-link: #5b3fd0; --md-k: #a626a4; --md-s: #50a14f; --md-n: #b76b01; --md-c: #8a8f98; --md-f: #4078f2; --md-ty: #c18401;
    }
    @media (prefers-color-scheme: dark) {
      :where(.md) { --md-link: #a594ff; --md-k: #c678dd; --md-s: #98c379; --md-n: #d19a66; --md-c: #7f848e; --md-f: #61afef; --md-ty: #e5c07b; }
    }
  `;

  // Adds the shared styles once to a document (or a shadow root).
  function ensureStyles(target = document.head) {
    if (!target || target.querySelector?.('style[data-mm-md]')) return;
    const s = (target.ownerDocument || document).createElement('style');
    s.dataset.mmMd = '';
    s.textContent = css;
    target.append(s);
  }

  self.MeetMemoMarkdown = { parse, render, ensureStyles, css, tex };
})();
