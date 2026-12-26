// Transcription log (halts.html, F32): the caption halts of recent calls, with cause and ending.
// Reads the entries sync/report-dock.js writes during a call and follows them live. The wording
// comes from that same file, so this page and the panel's report always say the same.
(() => {
  const R = self.MeetMemoReport;
  const $ = (id) => document.getElementById(id);
  const LIVE_MS = 90000; // an entry is refreshed at least once a minute while its call runs
  let calls = [];

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  };
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const isLive = (c) => Date.now() - c.seenAt < LIVE_MS;
  const lasted = (c, h) => R.span((h.to ?? c.seenAt) - h.from);
  const ending = (c, h) => (!h.end && isLive(c) ? 'Happening now' : R.describeHalt(h).end);
  const heading = (c) => `${self.MeetMemoPlatforms.NAMES[c.platform] || 'Meeting'} ${c.code}`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  async function load() {
    // Not get(null): local storage also holds whole transcripts.
    const area = chrome.storage.local;
    const keys = area.getKeys ? (await area.getKeys()).filter((k) => k.startsWith(R.HALTS_PREFIX)) : null;
    const all = await area.get(keys && [...keys, self.MeetMemoSession.KEY]);
    const user = self.MeetMemoSession.toUser(all[self.MeetMemoSession.KEY]);
    // Calls of another account on this browser are not shown.
    calls = Object.entries(all)
      .filter(([k, c]) => k.startsWith(R.HALTS_PREFIX) && Array.isArray(c?.items) && (!c.uid || c.uid === user?.uid))
      .map(([key, c]) => ({ ...c, key }))
      .sort((a, b) => b.startedAt - a.startedAt);
    render();
  }

  function tally() {
    const by = new Map();
    for (const h of calls.flatMap((c) => c.items)) {
      const d = R.describeHalt(h);
      const row = by.get(h.cause) || { why: d.why, fix: d.fix, n: 0 };
      row.n += 1;
      by.set(h.cause, row);
    }
    return [...by.values()].sort((a, b) => b.n - a.n);
  }

  function callCard(c) {
    const card = el('section', 'card halt-call');
    const top = el('div', 'halt-call-top');
    top.append(el('h2', '', heading(c)));
    const live = isLive(c);
    top.append(el('span', `badge ${c.items.length ? 'warn' : 'ok'}`, c.items.length ? plural(c.items.length, 'halt') : 'No halts'));
    card.append(top, el('p', 'small muted', `${new Date(c.startedAt).toLocaleString()} · watched for ${R.span(c.seenAt - c.startedAt)}${live ? ' · call in progress' : ''} · version ${c.version || 'unknown'}`));
    if (!c.items.length) return card;
    const table = el('table', 'halt-table');
    const head = el('tr');
    for (const t of ['Started', 'Lasted', 'Reason', 'How it ended']) { const th = el('th', '', t); th.scope = 'col'; head.append(th); }
    const thead = el('thead');
    thead.append(head);
    const body = el('tbody');
    for (const h of [...c.items].reverse()) {
      const row = el('tr');
      const when = el('td', '', clock(h.from));
      when.append(el('span', 'small muted', `${R.span(h.from - c.startedAt)} into the call`));
      const why = el('td', '', R.describeHalt(h).why);
      const state = [h.never && 'before the first caption', h.state, h.hidden && 'tab hidden', h.detail].filter(Boolean).join(' · ');
      if (state) why.append(el('span', 'small muted', state));
      const long = el('td', '', lasted(c, h));
      if (h.heardMs) long.append(el('span', 'small muted', `${R.span(h.heardMs)} of speech`));
      row.append(when, long, why, el('td', '', ending(c, h)));
      body.append(row);
    }
    table.append(thead, body);
    const scroll = el('div', 'halt-scroll');
    scroll.append(table);
    card.append(scroll);
    return card;
  }

  function render() {
    $('empty').hidden = calls.length > 0;
    $('copy').disabled = $('clear').disabled = !calls.length;
    const rows = tally();
    $('causes').hidden = !rows.length;
    $('cause-list').replaceChildren(...rows.map((r) => {
      const li = el('li');
      li.append(el('strong', '', `${r.n}×`), el('span', '', r.why));
      if (r.fix) li.append(el('span', 'small muted', r.fix));
      return li;
    }));
    $('calls').replaceChildren(...calls.map(callCard));
  }

  // Markdown, made to be pasted to whoever fixes it.
  function report() {
    const out = ['# MeetMemo transcription log', '', '## Reasons', ...tally().map((r) => `- ${r.n}x ${r.why}.${r.fix ? ` ${r.fix}` : ''}`)];
    for (const c of calls) {
      out.push('', `## ${heading(c)}, ${new Date(c.startedAt).toLocaleString()}`, `Watched for ${R.span(c.seenAt - c.startedAt)}, version ${c.version || 'unknown'}, sound measurable: ${c.audio ? 'yes' : 'no'}`);
      out.push(...(c.items.length ? c.items.map((h) => `${R.haltLine(h, c.seenAt)} (${R.span(h.from - c.startedAt)} into the call)`) : ['- no halts']));
    }
    return out.join('\n');
  }

  const say = (t) => { $('status').textContent = t; };
  $('copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(report()); say('Report copied.'); } catch { say('Could not copy the report.'); }
  });
  let sure = false;
  $('clear').addEventListener('click', async () => {
    if (!sure) { sure = true; $('clear').textContent = 'Click again to clear'; setTimeout(() => { sure = false; $('clear').textContent = 'Clear log'; }, 4000); return; }
    await chrome.storage.local.remove(calls.map((c) => c.key));
    say('Log cleared.');
    load();
  });

  let timer = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !Object.keys(changes).some((k) => k.startsWith(R.HALTS_PREFIX) || k === self.MeetMemoSession.KEY)) return;
    clearTimeout(timer);
    timer = setTimeout(load, 200);
  });
  load();
})();
