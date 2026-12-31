// The four buttons' line while Claude is still writing it (F40). The reply is JSON (BUTTON_OUTPUT in
// assist.js), so what has arrived is an unfinished object: `found` and `question` come first, then
// `text`, the line to say.

// The string that starts at json[at] (its opening quote), as far as it has been written.
function stringAt(json, at) {
  let end = at + 1;
  while (end < json.length && json[end] !== '"') {
    if (json[end] !== '\\') { end += 1; continue; }
    const size = json[end + 1] === 'u' ? 6 : 2;
    if (end + size > json.length) break; // an escape cut in half
    end += size;
  }
  return { value: JSON.parse(`${json.slice(at, end)}"`), closed: json[end] === '"', next: end + 1 };
}

// { name: { value, closed } } for the fields written so far, up to the first list or unfinished field.
export function fieldsSoFar(json) {
  const out = {};
  const start = json.indexOf('{');
  if (start < 0) return out;
  try {
    for (let i = start + 1; ;) {
      while (/[\s,]/.test(json[i] ?? '')) i += 1;
      if (json[i] !== '"') return out;
      const name = stringAt(json, i);
      if (!name.closed) return out;
      i = name.next;
      while (/[\s:]/.test(json[i] ?? '')) i += 1;
      if (json[i] === '"') {
        const { value, closed, next } = stringAt(json, i);
        out[name.value] = { value, closed };
        if (!closed) return out;
        i = next;
      } else {
        const plain = /^(true|false|null)(?=[\s,}])/.exec(json.slice(i, i + 8));
        if (!plain) return out;
        out[name.value] = { value: JSON.parse(plain[1]), closed: true };
        i += plain[1].length;
      }
    }
  } catch {
    return out;
  }
}

// Only finished sentences: the user reads them aloud as they appear. A sentence is finished once
// something follows it, so "3.5" and "e.g." do not end one.
const SENTENCE_END = /(?<!\b(?:e\.g|i\.e|vs|approx|Mr|Mrs|Ms|Dr|No))[.!?…]+["'”’)\]]*(?=\s)|[。！？]+[」』）”]*/gi;
export function wholeSentences(text, finished = false) {
  if (finished) return text.trim();
  let end = 0;
  for (const m of text.matchAll(SENTENCE_END)) end = m.index + m[0].length;
  return text.slice(0, end).trim();
}
