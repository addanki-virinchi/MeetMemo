// Version 3 Cards tab — content-script side (classic; loaded after sync/content.js and
// sync/claude-dock.js). Spec: MeetMemo-v3-Cards-spec.md. Look: the clickable prototype linked there.
//
// The bundled panel (content.js) renders two empty placeholders for the third tab:
//   [data-meetmemo-cards-count]  inside the "Cards" tab button: the count while the tab is closed
//   [data-meetmemo-cards]        the tab's body, only while the Cards tab is open
// React never touches their inside, so this script mounts its own UI there in shadow roots and
// re-mounts whenever React re-creates them. It shows and controls only: the service worker
// (sync/cards-worker.js) runs the passes and talks to the backend over the "meetmemo-cards" port.
//
// What Radu sees:
//   - one line per card: a one-word mark (Answer, Ask) with its colour, the key words, "×3" for a
//     worry said three times; every card shows, in rank order, and the panel scrolls;
//   - tab closed: only a count on the tab;
//   - tab open: new and changed cards appear in the list as they come, with no extra click. Card
//     elements are reused between updates, so the browser's scroll anchoring keeps the part being
//     read in place, and a card that is open stays on screen even if a pass closes it;
//   - tapping a card writes the spoken line once (bridge, substance, then "Then ask" with the top
//     Ask question; none after a price question). An Ask card shows the question to say, "Why ask"
//     and "Listen for". After that the card never changes;
//   - with no cards, one status line saying why (data-status on the element):
//       waiting     the client hasn't said 3 things of substance yet (greetings, audio checks and
//                   short lines don't count); "So far: N of 3" once a pass has counted
//       processing  a pass is reading the conversation (gate open, no outcome yet)
//       none        a pass completed and found nothing to answer or ask
//       error       the last pass failed (the existing error line, with the reason)
//   There is no check of who the documents were prepared for: a warning saved by an older version
//   is ignored.
(() => {
  const PORT_NAME = 'meetmemo-cards';
  const LIST_SEL = '[data-meetmemo-cards]';
  const COUNT_SEL = '[data-meetmemo-cards-count]';

  const MARKS = {
    answer: { label: 'Answer', bg: 'rgba(138,180,255,.16)', fg: '#8ab4ff' },
    ask: { label: 'Ask', bg: 'rgba(102,221,149,.14)', fg: '#66dd95' },
  };
  const ERRORS = {
    route_not_found: 'This MeetMemo server is out of date. Deploy the latest backend to get cards.',
    ai_unavailable: "Claude isn't set up on the MeetMemo server.",
    ai_rate_limited: 'Many requests in a short time, so cards paused for a few minutes.',
    ai_busy: 'Claude is busy. Cards will catch up on the next turn.',
    ai_timeout: 'Claude took too long. Cards will catch up on the next turn.',
    ai_failed: "Claude couldn't read the conversation this time. Cards will catch up on the next turn.",
    ai_declined: "Claude declined to make cards from this part of the call.",
    empty_answer: "Claude returned nothing usable this time. Cards will catch up on the next turn.",
    network: "Can't reach the MeetMemo server. If it was idle it can take up to a minute to wake up.",
    timeout: 'The MeetMemo server took too long. Cards will catch up on the next turn.',
    not_found: 'This meeting is no longer in your account.',
    card_not_found: 'This card is gone. It may have been replaced.',
  };

  const CSS = `
    :host { all: initial; display: block; color: var(--mm-text, #f2f3f5);
      font: 13.5px/1.4 var(--mm-font, 'Google Sans', 'Segoe UI', Roboto, system-ui, sans-serif);
      --g: var(--mm-green, #66dd95); --s1: var(--mm-surface, #26282c); --s3: var(--mm-surface-3, #34363c);
      --b2: var(--mm-border-strong, #45484e); --t1: var(--mm-text, #f2f3f5); --t2: var(--mm-text-2, #c4c7cc);
      --t3: var(--mm-text-3, #8f939a); --danger: var(--mm-danger, #ff8a7a); }
    :host([data-kind="count"]) { display: inline-flex; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button { font: inherit; color: inherit; margin: 0; cursor: pointer; }
    button:focus-visible { outline: 2px solid var(--g); outline-offset: 2px; }
    .badge { min-width: 20px; padding: 1px 6px; border-radius: 999px; background: var(--g); color: #10241a;
      font: 700 12px/1.4 var(--mm-font, system-ui, sans-serif); text-align: center; }
    .wrap { display: flex; flex-direction: column; gap: 8px; padding: 6px 0 8px; }
    .empty { margin: 16px 4px; color: var(--t2); font-size: 14px; line-height: 1.5; }
    .note { margin: 0 4px; color: var(--t3); font-size: 12px; }
    .error { margin: 0 4px; color: var(--danger); font-size: 12.5px; }
    .card { background: var(--s1); border: 1px solid var(--b2); border-radius: 14px; overflow: hidden;
      transition: border-color .12s; }
    .card.open { border-color: rgba(102,221,149,.45); }
    .card.closed { opacity: .55; }
    .row { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 46px; padding: 8px 12px; border: 0;
      background: none; color: var(--t1); text-align: left; font-size: 13.5px; line-height: 1.35; }
    .row:hover { background: rgba(255,255,255,.04); }
    .mark { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 56px; height: 22px;
      border-radius: 999px; font-size: 11.5px; font-weight: 700; }
    .key { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .count { flex: none; min-width: 24px; color: var(--t2); font-size: 12.5px; text-align: right; }
    .body { display: flex; flex-direction: column; gap: 10px; padding: 2px 12px 4px 78px; font-size: 14px; line-height: 1.5; }
    .say { color: var(--t1); white-space: pre-wrap; overflow-wrap: anywhere; }
    .then, .why { color: var(--t1); overflow-wrap: anywhere; }
    .then b, .why b { display: block; margin-bottom: 1px; color: var(--t3); font-size: 12px; font-weight: 500; }
    .why { color: var(--t2); font-size: 13px; }
    .writing { color: var(--t2); font-size: 13px; }
    .acts { display: flex; justify-content: flex-end; gap: 4px; margin: 0 -8px 0 0; padding-top: 4px; border-top: 1px solid var(--b2); }
    .act { min-height: 34px; padding: 0 12px; border: 0; border-radius: 8px; background: none; color: var(--t2); font-size: 13px; }
    .act:hover { background: var(--s3); color: var(--t1); }
    @media (max-width: 320px) { .body { padding-left: 12px; } }
    .signin { align-self: flex-start; min-height: 36px; padding: 0 14px; border: 1px solid var(--b2); border-radius: 10px; background: var(--s1); }
  `;

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const btn = (cls, text, label) => {
    const b = el('button', cls, text);
    b.type = 'button';
    if (label) { b.title = label; b.setAttribute('aria-label', label); }
    return b;
  };

  // ---- state ----
  let state = null; // from the worker; null = not known yet
  let port = null;
  let dead = false;
  let watching = null;
  let reconnectTimer = null;
  let seq = 0;
  const waiting = new Map(); // reqId -> resolve
  const mounts = new Set(); // { host, kind, root }
  let expanded = null; // card id
  let expandedCard = null; // the open card as last shown, kept on screen if a pass closes it
  let order = []; // card ids in the order last shown
  const nodes = new Map(); // card id -> { sig, node }: reused so the list does not jump
  const opening = new Set(); // card ids whose spoken line is being written
  const openErrors = new Map(); // card id -> error code
  const spoken = new Map(); // card id -> { say, ask } (kept even if the card leaves the list)
  const gone = new Set(); // dismissed here
  const seenSent = new Set();

  // ---- worker connection ----
  function connect() {
    if (port || dead) return port;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      dead = true; // the extension was reloaded; this page needs a refresh
      return null;
    }
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'state') { state = msg; render(); return; }
      if (msg?.type === 'result') { const done = waiting.get(msg.reqId); waiting.delete(msg.reqId); done?.(msg); }
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      port = null;
      watching = null;
      for (const done of waiting.values()) done({ ok: false, error: { code: 'network' } });
      waiting.clear();
      if (!dead && mounts.size && !reconnectTimer) reconnectTimer = setTimeout(() => { reconnectTimer = null; watch(); }, 1000);
    });
    return port;
  }
  function watch() {
    const meeting = self.MEETMEMO_SYNC?.currentMeeting?.();
    if (!meeting) return;
    const p = connect();
    if (!p || watching === meeting.sessionId) return;
    if (watching) { expanded = null; expandedCard = null; order = []; nodes.clear(); spoken.clear(); gone.clear(); seenSent.clear(); } // another meeting
    state = null;
    watching = meeting.sessionId;
    try { p.postMessage({ type: 'watch', meeting }); } catch { port = null; watching = null; }
    render();
  }
  function request(msg) {
    return new Promise((resolve) => {
      const p = connect();
      if (!p) { resolve({ ok: false, error: { code: 'reload' } }); return; }
      const reqId = ++seq;
      waiting.set(reqId, resolve);
      try { p.postMessage({ ...msg, reqId }); } catch { waiting.delete(reqId); resolve({ ok: false, error: { code: 'network' } }); }
    });
  }

  // ---- the list ----
  const tabOpen = () => [...mounts].some((m) => m.kind === 'list' && m.host.isConnected);
  const fresh = () => (state?.cards || []).filter((c) => !gone.has(c.id));
  const copy = (c) => ({ id: c.id, kind: c.kind, type: c.type, text: c.text, question: c.question, mentions: c.mentions || 1, status: c.status });

  async function toggle(card) {
    if (expanded === card.id) { expanded = null; expandedCard = null; render(); return; }
    expanded = card.id;
    expandedCard = copy(card);
    openErrors.delete(card.id);
    render();
    if (spoken.has(card.id) || opening.has(card.id)) return;
    opening.add(card.id);
    render();
    const r = await request({
      type: 'open', cardId: card.id,
      lines: self.MEETMEMO_SYNC?.recentLines?.(120) || [],
      userName: self.MEETMEMO_SYNC?.userName?.() || undefined,
    });
    opening.delete(card.id);
    if (r.ok && r.data?.spoken) spoken.set(card.id, words(r.data.spoken));
    else openErrors.set(card.id, r.error?.code || 'failed');
    render();
  }

  async function dismiss(card) {
    gone.add(card.id);
    if (expanded === card.id) { expanded = null; expandedCard = null; }
    render();
    await request({ type: 'dismiss', cardId: card.id });
  }

  function markSeen(ids) {
    const list = ids.filter((id) => !seenSent.has(id));
    if (!list.length) return;
    list.forEach((id) => seenSent.add(id));
    request({ type: 'seen', ids: list });
  }

  const words = (s) => ({ say: s.say, ask: s.ask || null, why: s.why || null, listenFor: s.listenFor || null });

  // A card element is rebuilt only when what it shows changed.
  function cardNode(c, latest) {
    const sig = JSON.stringify([c.kind, c.text, c.question || '', c.mentions || 1, latest, expanded === c.id,
      opening.has(c.id), spoken.get(c.id) || null, openErrors.get(c.id) || null]);
    const had = nodes.get(c.id);
    if (had && had.sig === sig) return had.node;
    const node = renderCard(c, latest);
    nodes.set(c.id, { sig, node });
    return node;
  }

  // Puts `list` into `parent` moving as few nodes as possible (nodes that stay keep their place, so
  // the scroll position and focus hold while cards arrive).
  function reconcile(parent, list) {
    list.forEach((n, i) => { const at = parent.children[i]; if (at !== n) parent.insertBefore(n, at || null); });
    while (parent.children.length > list.length) parent.children[parent.children.length - 1].remove();
  }

  function renderCard(c, latest) {
    const mark = MARKS[c.kind] || MARKS.answer;
    const box = el('div', `card${latest ? '' : ' closed'}${expanded === c.id ? ' open' : ''}`);
    const row = btn('row');
    row.setAttribute('aria-expanded', String(expanded === c.id));
    const pill = el('span', 'mark', mark.label);
    pill.style.background = mark.bg;
    pill.style.color = mark.fg;
    row.append(pill, el('span', 'key', c.text));
    if ((c.mentions || 1) >= 2) row.append(el('span', 'count', `×${c.mentions}`));
    row.title = c.kind === 'ask' ? (c.question || c.text) : 'Tap for what to say';
    row.addEventListener('click', () => toggle(c));
    box.append(row);
    if (expanded === c.id) {
      const body = el('div', 'body');
      const said = spoken.get(c.id);
      if (opening.has(c.id)) body.append(el('div', 'writing', c.kind === 'ask' ? 'Preparing the question…' : 'Writing what to say…'));
      else if (said) {
        body.append(el('div', 'say', said.say));
        const note = (cls, label, text) => { const t = el('div', cls); t.append(el('b', '', label), text); body.append(t); };
        if (said.ask) note('then', 'Then ask ', said.ask);
        if (said.why) note('why', 'Why ask ', said.why);
        if (said.listenFor) note('why', 'Listen for ', said.listenFor);
      } else if (openErrors.has(c.id)) {
        const code = openErrors.get(c.id);
        body.append(el('div', 'error', code === 'reload' ? 'MeetMemo was updated. Refresh this page to use cards.' : ERRORS[code] || "Couldn't write this one. Tap the card again."));
      }
      const acts = el('div', 'acts');
      if (said) {
        const cp = btn('act', 'Copy', 'Copy what to say');
        cp.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(said.ask ? `${said.say} ${said.ask}` : said.say); cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy'; }, 1500); } catch { /* blocked */ }
        });
        acts.append(cp);
      }
      const ds = btn('act', 'Dismiss', 'Dismiss this card');
      ds.addEventListener('click', () => dismiss(c));
      acts.append(ds);
      body.append(acts);
      box.append(body);
    }
    return box;
  }

  function renderList(root) {
    let wrap = root.querySelector('.wrap');
    if (!wrap) { wrap = el('section', 'wrap'); wrap.setAttribute('aria-label', 'Claude cards'); root.append(wrap); }
    const parts = [];
    if (!state) { wrap.replaceChildren(el('p', 'empty', 'Connecting…')); return []; }
    if (!state.signedIn) {
      const b = btn('signin', 'Sign in');
      b.addEventListener('click', () => self.MEETMEMO_LINKS?.signIn('claude-switch'));
      wrap.replaceChildren(el('p', 'empty', 'Sign in to MeetMemo to get cards during the call.'), b);
      return [];
    }
    if (!state.on) {
      parts.push(el('p', 'empty', 'Claude is off for this meeting. Turn it on with the switch in the Claude tab to get cards.'));
      wrap.replaceChildren(...parts);
      return [];
    }
    const problem = state.enabled === false ? ERRORS.ai_unavailable
      : state.error ? ERRORS[state.error] || 'Cards could not update. They will catch up on the next turn.' : null;
    if (problem) {
      const p = el('p', 'error', problem);
      p.setAttribute('role', 'alert');
      if (state.error) p.setAttribute('data-status', 'error');
      parts.push(p);
    }

    const live = fresh();
    const latest = new Map(live.map((c) => [c.id, c]));
    const shown = [...live];
    // The open card stays on screen where it was, even after a pass closed or replaced it.
    if (expanded && !latest.has(expanded) && expandedCard && !gone.has(expanded)) {
      shown.splice(Math.min(Math.max(order.indexOf(expanded), 0), shown.length), 0, expandedCard);
    } else if (expanded && latest.has(expanded)) expandedCard = copy(latest.get(expanded));
    order = shown.map((c) => c.id);
    for (const id of [...nodes.keys()]) if (!order.includes(id)) nodes.delete(id);
    if (!shown.length) parts.push(...emptyStatus(!!problem));
    for (const c of shown) parts.push(cardNode(c, latest.has(c.id)));
    reconcile(wrap, parts);
    return shown.map((c) => c.id).filter((id) => latest.has(id));
  }

  // Why the list is empty. With a failed pass the error line above is the status.
  function emptyStatus(failed) {
    const status = (cls, kind, text) => { const p = el('p', cls, text); p.setAttribute('data-status', kind); return p; };
    const needed = state.needed || 3;
    const last = state.lastPass || null;
    if (failed) return state.running ? [el('p', 'note', 'Trying again…')] : [];
    if (state.gateOpen && last?.outcome === 'complete' && !state.running) {
      return [status('empty', 'none', 'No cards right now. Claude read the conversation and found nothing to answer or ask yet. New cards appear as the client talks.')];
    }
    if (state.gateOpen) return [status('empty', 'processing', 'Reading the conversation…')];
    const out = [status('empty', 'waiting', `Waiting for the conversation to get going. Cards start once the client has said ${needed} things of substance; greetings and audio checks don't count.`)];
    if (last?.outcome === 'waiting') out.push(el('p', 'note', `So far: ${Math.min(last.substance || 0, needed)} of ${needed}.`));
    if (state.running) out.push(el('p', 'note', 'Reading the latest turn…'));
    return out;
  }

  function renderCount(root) {
    let b = root.querySelector('.badge');
    if (!b) { b = el('span', 'badge'); root.append(b); }
    const n = state?.signedIn && state.on ? fresh().length : 0;
    b.hidden = tabOpen() || !n;
    b.textContent = String(n);
    root.host.setAttribute('aria-label', n ? `${n} card${n === 1 ? '' : 's'}` : '');
  }

  function render() {
    for (const m of [...mounts]) if (!m.host.isConnected) mounts.delete(m);
    if (!tabOpen()) { expanded = null; expandedCard = null; order = []; nodes.clear(); }
    // Spoken lines that came back with the state (another tab, or a reload) are kept.
    for (const c of state?.cards || []) if (c.spoken?.say && !spoken.has(c.id)) spoken.set(c.id, words(c.spoken));
    const visibleIds = [];
    for (const m of mounts) {
      if (m.kind === 'list') visibleIds.push(...renderList(m.root));
      else renderCount(m.root);
    }
    if (visibleIds.length) markSeen(visibleIds);
  }

  // ---- mounting into the panel's placeholders ----
  function mount(host, kind) {
    if (host.shadowRoot || host.dataset.meetmemoMounted) return false;
    host.dataset.meetmemoMounted = '1';
    host.setAttribute('data-kind', kind);
    const root = host.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = CSS;
    root.append(style);
    mounts.add({ host, kind, root });
    return true;
  }

  let scanTimer = null;
  function scan() {
    scanTimer = null;
    if (dead) return;
    let mounted = false;
    for (const host of document.querySelectorAll(LIST_SEL)) mounted = mount(host, 'list') || mounted;
    for (const host of document.querySelectorAll(COUNT_SEL)) mounted = mount(host, 'count') || mounted;
    const before = mounts.size;
    for (const m of [...mounts]) if (!m.host.isConnected) mounts.delete(m);
    if (!mounts.size) return;
    watch();
    if (mounted || before !== mounts.size) render();
  }
  const schedule = () => { if (!scanTimer) scanTimer = setTimeout(scan, 120); };

  function start() {
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    schedule();
    // Meet changes meetings without a page load: follow the URL.
    setInterval(() => {
      if (!mounts.size) return;
      const s = self.MEETMEMO_SYNC?.currentMeeting?.()?.sessionId;
      if (s && s !== watching) watch();
    }, 2000);
  }

  if (document.documentElement) start();
  else document.addEventListener('readystatechange', start, { once: true });
})();
