// Recap tab of the transcript reader's Claude panel (transcript.html, beside "Ask").
//
// The recap is written by Claude from the whole saved transcript (POST /v1/meetings/:id/ai/recap,
// backend/src/routes/aiRouter.js) and then belongs to the user: every field is editable and Save
// stores the edits (PUT). It holds a short summary, decisions, action items (task, owner, due) and
// open questions; Upwork interviews also get a follow-up draft with the scope, the access needed
// and the next step. Items keep the transcript lines they came from as time chips.
//
// Follows the page's identity like ai/askPanel.js: setUser() drops everything, and every async step
// checks the generation it started in. All text goes into the DOM as text, never as HTML.
const F = globalThis.MeetMemoFormat; // ui/format.js (classic script on the page)
const $ = (id) => document.getElementById(id);

const MODEL_NAMES = { 'claude-haiku-5-5': 'Haiku 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-sonnet-5-6': 'Sonnet 5.6', 'claude-opus-5-5': 'Opus 5.5', 'claude-opus-5-6': 'Opus 5.6' };
const ERRORS = {
  ai_unavailable: "Claude isn't set up on the MeetMemo server right now.",
  ai_busy: 'Claude is busy right now. Try again in a minute.',
  ai_unreachable: "Couldn't reach Claude. Try again in a moment.",
  ai_declined: "Claude couldn't write a recap of this meeting.",
  empty_answer: 'No recap came back. Try again.',
  ai_failed: 'Something went wrong while writing the recap. Try again.',
  ai_rate_limited: "You've used Claude a lot in a short time. Try again in a few minutes.",
  no_transcript: 'This meeting has no saved lines yet.',
  transcript_too_long: 'This transcript is too long for a recap.',
  route_not_found: "The MeetMemo server you're connected to doesn't have recaps yet. Deploy the latest backend, then try again.",
  unauthenticated: 'Signed out. Sign in from the MeetMemo popup, then try again.',
  network: "Can't reach the MeetMemo server. If it was idle it can take up to a minute to wake up.",
};
const errorText = (e) => ERRORS[e?.code] || (e instanceof TypeError || e?.name === 'TimeoutError' ? ERRORS.network : e?.message || ERRORS.ai_failed);

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const btn = (cls, text, title) => {
  const b = el('button', cls, text);
  b.type = 'button';
  if (title) { b.title = title; b.setAttribute('aria-label', title); }
  return b;
};

// The recap as plain text, for pasting into chat, email or a doc.
export function recapText(r) {
  const out = [];
  if (r.summary) out.push('Summary', r.summary, '');
  const list = (title, items, fmt) => {
    if (!items.length) return;
    out.push(title, ...items.map((i) => `- ${fmt(i)}`), '');
  };
  list('Decisions', r.decisions, (d) => d.text);
  list('Action items', r.actionItems, (a) => [a.task, a.owner && `Owner: ${a.owner}`, a.due && `Due: ${a.due}`].filter(Boolean).join(' · '));
  list('Open questions', r.openQuestions, (q) => q.text);
  if (r.followUp) {
    const f = r.followUp;
    out.push('Follow-up');
    if (f.scope) out.push(`Scope: ${f.scope}`);
    if (f.access.length) out.push('Access needed:', ...f.access.map((a) => `- ${a}`));
    if (f.nextStep) out.push(`Next step: ${f.nextStep}`);
    if (f.draft) out.push('', 'Draft message:', f.draft);
    out.push('');
  }
  return out.join('\n').trim();
}

const clone = (r) => JSON.parse(JSON.stringify(r));
const editable = (r) => ({
  summary: r.summary || '',
  decisions: (r.decisions || []).map((d) => ({ text: d.text || '', refs: d.refs || [] })),
  actionItems: (r.actionItems || []).map((a) => ({ task: a.task || '', owner: a.owner || '', due: a.due || '', refs: a.refs || [] })),
  openQuestions: (r.openQuestions || []).map((q) => ({ text: q.text || '', refs: q.refs || [] })),
  followUp: r.followUp ? { scope: r.followUp.scope || '', access: [...(r.followUp.access || [])], nextStep: r.followUp.nextStep || '', draft: r.followUp.draft || '' } : null,
});

export function createRecapPanel({ api, meetingId, lookup, onCite }) {
  const root = $('ai-recap');
  const thread = $('ai-thread');
  const composer = $('ai-composer');
  const newBtn = $('ai-new');
  const tabs = [...document.querySelectorAll('.ai-tabs [role="tab"]')];

  let user = null;
  let gen = 0;
  let ready = false;
  let lineCount = 0;
  let pane = 'ask';
  let state = 'idle'; // idle | loading | ready | generating | error
  let enabled = null;
  let meta = null; // stored recap without the editable fields
  let saved = null; // last saved editable recap
  let draft = null; // what the editor shows
  let error = null;
  let saving = false;
  let notice = '';

  const dirty = () => !!draft && JSON.stringify(draft) !== JSON.stringify(saved);

  // ---- tabs ----
  function showPane(next) {
    pane = next;
    for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.pane === next));
    const recap = next === 'recap';
    root.hidden = !recap;
    thread.hidden = recap;
    composer.hidden = recap;
    newBtn.hidden = recap;
    if (recap && state === 'idle' && ready) load();
    render();
  }
  for (const t of tabs) t.addEventListener('click', () => showPane(t.dataset.pane));
  window.addEventListener('beforeunload', (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });

  // ---- server ----
  async function load() {
    const myGen = gen;
    state = 'loading';
    render();
    try {
      const r = await api.getRecap(meetingId, { expectUid: user.uid });
      if (myGen !== gen) return;
      enabled = r.enabled;
      accept(r.recap);
      state = 'ready';
    } catch (e) {
      if (myGen !== gen) return;
      error = errorText(e);
      state = 'error';
    }
    render();
  }

  function accept(recap) {
    if (!recap) { meta = null; saved = null; draft = null; return; }
    const { summary, decisions, actionItems, openQuestions, followUp, ...rest } = recap;
    meta = rest;
    saved = editable(recap);
    draft = clone(saved);
  }

  async function generate() {
    if (dirty() || meta?.edited) {
      if (!confirm('Write a new recap? Your edits to this one will be replaced.')) return;
    }
    const myGen = gen;
    state = 'generating';
    error = null;
    render();
    try {
      const prefs = await F.getPrefs();
      const r = await api.generateRecap(meetingId, {
        ...(prefs.aiLanguage ? { answerLanguage: prefs.aiLanguage } : {}),
        ...(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-opus-5-6'].includes(prefs.aiModel) ? { model: prefs.aiModel } : {}),
        ...(['low', 'medium', 'high', 'xhigh'].includes(prefs.aiEffort) ? { effort: prefs.aiEffort } : {}),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, { expectUid: user.uid });
      if (myGen !== gen) return;
      enabled = true;
      accept(r.recap);
      state = 'ready';
    } catch (e) {
      if (myGen !== gen) return;
      error = errorText(e);
      state = saved ? 'ready' : 'error';
      if (e?.code === 'ai_unavailable') enabled = false;
    }
    render();
  }

  async function save() {
    if (!dirty() || saving) return;
    const myGen = gen;
    saving = true;
    error = null;
    render();
    try {
      const r = await api.saveRecap(meetingId, draft, { expectUid: user.uid });
      if (myGen !== gen) return;
      accept(r.recap);
      notice = 'Saved';
      setTimeout(() => { if (notice === 'Saved') { notice = ''; renderStatus(); } }, 2000);
    } catch (e) {
      if (myGen !== gen) return;
      error = errorText(e);
    } finally {
      if (myGen === gen) { saving = false; render(); }
    }
  }

  async function copy(text, b, label) {
    try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch { b.textContent = 'Copy failed'; }
    setTimeout(() => { b.textContent = label; }, 1500);
  }

  // ---- editor ----
  // Text areas grow with their content; edits update `draft` without re-rendering, so focus and
  // the caret stay where they are. Adding or removing a row re-renders.
  function area(value, onInput, { label, rows = 1, cls = '' } = {}) {
    const t = el('textarea', `recap-input ${cls}`.trim());
    t.rows = rows;
    t.value = value;
    t.setAttribute('aria-label', label);
    const size = () => { t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; };
    t.addEventListener('input', () => { onInput(t.value); size(); renderStatus(); });
    requestAnimationFrame(size);
    return t;
  }
  function field(value, onInput, { label, placeholder }) {
    const i = el('input', 'recap-input small');
    i.value = value;
    i.placeholder = placeholder;
    i.setAttribute('aria-label', label);
    i.addEventListener('input', () => { onInput(i.value); renderStatus(); });
    return i;
  }
  function chips(refs) {
    const wrap = el('span', 'recap-refs');
    for (const id of refs || []) {
      const seg = lookup(id);
      if (!seg) continue;
      const c = btn('cite', seg.time, `Go to line at ${seg.time}`);
      c.title = `${seg.speaker}: ${seg.text}`;
      c.addEventListener('click', () => onCite(id));
      wrap.append(c);
    }
    return wrap;
  }
  function removeBtn(onClick, what) {
    const b = btn('icon-btn recap-remove', '×', `Remove this ${what}`);
    b.addEventListener('click', () => { onClick(); render(); });
    return b;
  }
  function section(title, list, makeRow, makeNew, what) {
    const s = el('section', 'recap-section');
    s.append(el('h3', '', title));
    const ul = el('ul', 'recap-list');
    list.forEach((item, i) => {
      const li = el('li');
      li.append(...makeRow(item), chips(item.refs), removeBtn(() => list.splice(i, 1), what));
      ul.append(li);
    });
    if (!list.length) ul.append(el('li', 'recap-none', `No ${title.toLowerCase()}.`));
    const add = btn('btn ghost small recap-add', `+ Add ${what}`);
    add.addEventListener('click', () => {
      list.push(makeNew());
      render();
      const inputs = root.querySelectorAll(`.recap-section[data-key="${s.dataset.key}"] .recap-input`);
      inputs[inputs.length - (what === 'action item' ? 3 : 1)]?.focus();
    });
    s.append(ul, add);
    return s;
  }

  function renderEditor(box) {
    const d = draft;
    const summary = el('section', 'recap-section');
    summary.append(el('h3', '', 'Summary'), area(d.summary, (v) => { d.summary = v; }, { label: 'Summary', rows: 3 }));

    const decisions = section('Decisions', d.decisions,
      (item) => [area(item.text, (v) => { item.text = v; }, { label: 'Decision' })], () => ({ text: '', refs: [] }), 'decision');
    decisions.dataset.key = 'decisions';
    const actions = section('Action items', d.actionItems, (item) => {
      const row = el('div', 'recap-action');
      const meta2 = el('div', 'recap-action-meta');
      meta2.append(
        field(item.owner, (v) => { item.owner = v; }, { label: 'Owner', placeholder: 'Owner' }),
        field(item.due, (v) => { item.due = v; }, { label: 'Due', placeholder: 'Due' }),
      );
      row.append(area(item.task, (v) => { item.task = v; }, { label: 'Action item' }), meta2);
      return [row];
    }, () => ({ task: '', owner: '', due: '', refs: [] }), 'action item');
    actions.dataset.key = 'actions';
    const questions = section('Open questions', d.openQuestions,
      (item) => [area(item.text, (v) => { item.text = v; }, { label: 'Open question' })], () => ({ text: '', refs: [] }), 'question');
    questions.dataset.key = 'questions';
    box.append(summary, decisions, actions, questions);

    if (d.followUp) {
      const f = d.followUp;
      const s = el('section', 'recap-section recap-followup');
      s.append(el('h3', '', 'Upwork follow-up'));
      s.append(el('label', 'recap-label', 'Scope'), area(f.scope, (v) => { f.scope = v; }, { label: 'Scope', rows: 2 }));
      s.append(el('label', 'recap-label', 'Access needed (one per line)'),
        area(f.access.join('\n'), (v) => { f.access = v.split('\n'); }, { label: 'Access needed', rows: 2 }));
      s.append(el('label', 'recap-label', 'Next step'), area(f.nextStep, (v) => { f.nextStep = v; }, { label: 'Next step' }));
      const head = el('div', 'recap-label-row');
      const copyDraft = btn('btn ghost small', 'Copy draft', 'Copy the follow-up message');
      copyDraft.addEventListener('click', () => copy(f.draft, copyDraft, 'Copy draft'));
      head.append(el('label', 'recap-label', 'Follow-up message'), copyDraft);
      s.append(head, area(f.draft, (v) => { f.draft = v; }, { label: 'Follow-up message', rows: 6 }));
      box.append(s);
    }
  }

  // ---- rendering ----
  const status = el('span', 'recap-status');
  status.setAttribute('aria-live', 'polite');
  let saveBtn = null;
  function renderStatus() {
    const changed = dirty();
    status.textContent = saving ? 'Saving…' : changed ? 'Unsaved changes' : notice || (meta?.edited ? 'Edited' : '');
    if (saveBtn) saveBtn.disabled = !changed || saving;
  }

  function render() {
    if (pane !== 'recap') return;
    const box = el('div', 'recap');
    if (!ready) {
      box.append(el('p', 'recap-empty', 'The recap appears once the transcript has loaded.'));
    } else if (state === 'loading' || state === 'idle') {
      box.append(el('p', 'recap-empty', 'Loading the recap…'));
    } else if (state === 'generating') {
      const p = el('div', 'recap-empty thinking');
      const st = el('div', 'status');
      const dots = el('span', 'dots');
      dots.append(el('i'), el('i'), el('i'));
      st.append(dots, 'Claude is reading the whole meeting. This can take up to a minute…');
      p.append(st);
      box.append(p);
    } else if (enabled === false && !saved) {
      box.append(el('h3', '', "Recaps aren't available"), el('p', 'recap-empty', ERRORS.ai_unavailable));
    } else if (!draft) {
      const intro = el('div', 'ai-empty');
      intro.append(
        el('h3', '', 'Meeting recap'),
        el('p', '', 'Claude writes a short summary, the decisions, action items with owners, and open questions, each linked to the lines it came from. You can edit everything before you share it.'),
      );
      if (error) { const e = el('div', 'ai-error'); e.setAttribute('role', 'alert'); e.append(error); intro.append(e); }
      const go = btn('btn primary', 'Write recap');
      go.addEventListener('click', generate);
      intro.append(go);
      box.append(intro);
    } else {
      const bar = el('div', 'recap-bar');
      saveBtn = btn('btn primary small', 'Save');
      saveBtn.addEventListener('click', save);
      const copyAll = btn('btn ghost small', 'Copy', 'Copy the recap as plain text');
      copyAll.addEventListener('click', () => copy(recapText(draft), copyAll, 'Copy'));
      const again = btn('btn ghost small', 'Rewrite', 'Write a new recap from the transcript');
      again.addEventListener('click', generate);
      bar.append(saveBtn, copyAll, again, status);
      box.append(bar);
      if (error) { const e = el('div', 'ai-error'); e.setAttribute('role', 'alert'); e.append(error); box.append(e); }
      const newer = meta?.lineCountAtGenerate != null ? lineCount - meta.lineCountAtGenerate : 0;
      if (newer > 0) box.append(el('p', 'ai-flag', `${newer} line${newer === 1 ? '' : 's'} were saved after this recap was written. Rewrite to include them.`));
      renderEditor(box);
      const by = [MODEL_NAMES[meta?.model] || null, meta?.effort ? `${meta.effort} effort` : null].filter(Boolean).join(', ');
      box.append(el('p', 'recap-meta', `Written by Claude${by ? ` (${by})` : ''}. Check it against the linked lines before you share it.`));
      renderStatus();
    }
    root.replaceChildren(box);
  }

  return {
    setUser(next) {
      gen += 1;
      user = next;
      ready = false;
      state = 'idle';
      enabled = null;
      meta = null;
      saved = null;
      draft = null;
      error = null;
      saving = false;
      render();
    },
    transcriptReady(items, { openRecap = false } = {}) {
      if (!user) return;
      lineCount = items.length;
      const first = !ready && items.length > 0;
      ready = items.length > 0;
      if (first && openRecap) showPane('recap');
      else if (ready && pane === 'recap' && state === 'idle') load();
      else render();
    },
  };
}
