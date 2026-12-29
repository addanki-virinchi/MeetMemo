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
//   - ready answers (F27): the server prepares the top cards' words in the background and sends
//     them with the list (`card.draft`); a tap shows them at once, and the open call then only saves
//     them and adds "Then ask". Without a ready answer the tap writes it as before;
//   - order (F27): the server ranks the cards (Haiku scores 0-10 after each client turn: the answer
//     to the client's latest question first, then the questions to ask, duplicates and covered
//     cards last, with a small grey tag). While a card is open, or for a few seconds after the
//     pointer, wheel or keyboard was used on the list, cards keep their places and new ones slot in;
//     the new order is applied once the reader is done;
//   - covered and duplicate cards (F33): the server marks them `hidden`; they fold away under one quiet
//     "N hidden" line at the end of the list, and a tap on it shows them. A card that is open, or
//     already in a list being used, folds away only once the reader is done;
//   - with no cards, one status line saying why (data-status on the element):
//       waiting     the client hasn't raised anything of business substance yet (greetings, small
//                   talk and audio checks don't count); one business line is enough
//       processing  a pass is reading the conversation (gate open, no outcome yet)
//       none        a pass completed and found nothing to answer or ask
//   A failed pass or a failed tap never shows an error: the list keeps the cards that were made,
//   and the next client turn catches up. Only a setup problem (no Claude on the server, an old
//   server without the cards route) shows, as a plain grey note (data-status "setup").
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
  // Model picker for Background AI (F14/F16): the same chip and menu as the Claude tab's, but its
  // own choice, meetmemo_prefs cardsModel / cardsEffort (also in Settings), never the Claude tab's:
  // the two workflows stay independent. sync/cards-worker.js reads the choice at every pass.
  const PREFS_KEY = 'meetmemo_prefs';
  const MODELS = [
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
    { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6' },
    { id: 'claude-opus-5-6', name: 'Opus 5.6' },
  ];
  const EFFORTS = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'Xhigh' }, // Extra high, shortened to fit the row
  ];
  const DEFAULT_MODEL = 'claude-haiku-5-5';
  const DEFAULT_EFFORT = 'medium';
  const modelName = (id) => MODELS.find((m) => m.id === id)?.name || 'Claude';
  const effortName = (id) => EFFORTS.find((e) => e.id === id)?.name || '';
  let choice = { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, prepare: true, cards: false };
  const FLAGS = { duplicate: 'Duplicate', covered: 'Covered', stale: 'Older' };
  // How long the order stays put after the reader last used the list (pointer, wheel, keys).
  const HOLD_MS = 4000;

  // Setup problems: the only messages the tab shows (as a grey note, never as an error).
  const ERRORS = {
    route_not_found: 'This MeetMemo server is out of date. Deploy the latest backend to get cards.',
    ai_unavailable: "Claude isn't set up on the MeetMemo server.",
  };

  const CSS = `
    :host { all: initial; display: block; color: var(--mm-text, #f2f3f5);
      font: 13.5px/1.4 var(--mm-font, 'Google Sans', 'Segoe UI', Roboto, system-ui, sans-serif);
      --g: var(--mm-green, #66dd95); --s1: var(--mm-surface, #26282c); --s3: var(--mm-surface-3, #34363c);
      --b2: var(--mm-border-strong, #45484e); --t1: var(--mm-text, #f2f3f5); --t2: var(--mm-text-2, #c4c7cc);
      --t3: var(--mm-text-3, #8f939a); --danger: var(--mm-danger, #ff8a7a); }
    .tag { flex: none; padding: 1px 6px; border-radius: 6px; background: var(--s3); color: var(--t3); font-size: 11px; }
    :host([data-kind="count"]) { display: inline-flex; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button { font: inherit; color: inherit; margin: 0; cursor: pointer; }
    button:focus-visible { outline: 2px solid var(--g); outline-offset: 2px; }
    .badge { min-width: 20px; padding: 1px 6px; border-radius: 999px; background: var(--g); color: #10241a;
      font: 700 12px/1.4 var(--mm-font, system-ui, sans-serif); text-align: center; }
    /* Time to close (F31): sits on the tab's corner, takes no room. */
    .bang { position: absolute; top: -8px; right: -5px; width: 18px; height: 18px; border-radius: 50%; background: #ff6b35; color: #fff;
      font: 800 13px/18px var(--mm-font, system-ui, sans-serif); text-align: center; box-shadow: 0 0 0 2px var(--mm-bg, #212226); }
    .wrap { display: flex; flex-direction: column; gap: 8px; padding: 6px 0 8px; }
    .empty { margin: 16px 4px; color: var(--t2); font-size: 14px; line-height: 1.5; }
    .offrow { display: flex; align-items: center; gap: 10px; margin: 16px 4px; color: var(--t2); font-size: 14px; line-height: 1.4; }
    .more { align-self: center; min-height: 32px; padding: 0 12px; border: 0; border-radius: 8px; background: none; color: var(--t3); font-size: 12px; }
    .more:hover { background: var(--s1); color: var(--t1); }
    .note { margin: 0 4px; color: var(--t3); font-size: 12px; }
    /* Low credit (F35). */
    .low { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 12px; border-radius: 10px;
      background: #3a3120; color: #ffd58a; font-size: 13px; }
    .low button { flex: none; padding: 2px 4px; border: 0; background: none; font-weight: 600; }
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
    .rank { flex: none; min-width: 16px; color: var(--t3); font-size: 11.5px; font-weight: 600; text-align: right; }
    .close-mark { background: rgba(245,165,36,.16); color: var(--mm-orange, #f5a524); }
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
    /* ---- controls row: the Cards model picker (same look as the Claude tab's) ---- */
    .bar { position: sticky; top: 0; z-index: 3; display: flex; flex-wrap: nowrap; align-items: center; gap: 6px;
      min-height: 44px; padding: 6px 0; background: var(--mm-bg, #212226); }
    .bar .label { flex: 1; min-width: 0; color: var(--t2); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .menuwrap { position: relative; display: flex; min-width: 0; }
    .chip { display: flex; align-items: center; gap: 6px; min-width: 0; height: 32px; padding: 0 10px;
      border: 1px solid var(--b2); border-radius: 10px; background: var(--mm-surface-2, #2c2e33); color: var(--t1);
      font-size: 12px; white-space: nowrap; transition: background .12s; }
    .chip:hover { background: var(--s3); }
    .pick { flex: none; }
    .pick b { display: inline-block; width: 9.5ch; font-weight: 600; text-align: left; overflow: hidden; text-overflow: ellipsis; }
    .pick .spark { color: var(--mm-claude, #d97757); font-size: 15px; line-height: 1; }
    .chev { width: 12px; height: 12px; color: var(--t3); transition: transform .12s; flex: none; }
    [aria-expanded="true"] > .chev { transform: rotate(180deg); }
    .menu { position: fixed; z-index: 2147483000; top: 0; left: 0; width: max-content; min-width: 230px; max-width: 300px;
      padding: 6px; background: #2a2c31; border: 1px solid var(--b2); border-radius: 12px; box-shadow: 0 14px 32px rgba(0,0,0,.55); }
    .menu h3 { margin: 4px 8px; color: var(--t3); font-size: 11.5px; font-weight: 500; }
    .opt { display: grid; grid-template-columns: 1fr 16px; align-items: center; width: 100%; padding: 7px 8px;
      border: 0; border-radius: 8px; background: transparent; text-align: left; }
    .opt:hover, .opt:focus-visible { background: var(--s3); }
    .opt b { font-weight: 500; color: var(--t1); font-size: 13.5px; }
    .opt small { grid-column: 1; color: var(--t3); font-size: 12px; }
    .opt .tick { grid-column: 2; grid-row: 1 / span 2; color: var(--g); visibility: hidden; }
    .opt[aria-checked="true"] .tick { visibility: visible; }
    .sep { height: 1px; margin: 6px 2px; background: var(--mm-border, #34363b); }
    .seg { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px; margin: 2px 6px 6px; padding: 2px;
      background: #1d1e21; border-radius: 8px; }
    .seg button { padding: 5px 2px; border: 0; border-radius: 6px; background: transparent; color: var(--t2); font-size: 11.5px; white-space: nowrap; }
    .seg button[aria-checked="true"] { background: var(--s3); color: var(--t1); }
    .menu p { margin: 0 8px 4px; color: var(--t3); font-size: 11.5px; }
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
  let offToggle = null; // host of the meeting's Cards switch while Cards are off for this meeting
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
  let showHidden = false; // the "N hidden" line is unfolded
  let moreNode = null; // that line, reused so it keeps focus
  const nodes = new Map(); // card id -> { sig, node }: reused so the list does not jump
  const opening = new Set(); // card ids whose spoken line is being written
  const spoken = new Map(); // card id -> { say, ask } (kept even if the card leaves the list)
  const gone = new Set(); // dismissed here
  const seenSent = new Set();
  let activeUntil = 0; // the order stays as shown until then (the reader is using the list)
  let holdTimer = null;

  // ---- Close the Conversation: the second visible card, or the first while it is time to close ----
  // The Cards model watches the call and writes the words ahead of time (F31: state.close, from
  // sync/cards-worker.js). When the client is ready (state.close.alert) an orange "!" shows on the
  // Cards tab, and on the bar while the panel is collapsed, until the card is opened. A tap shows the
  // words already written, or asks for them. With an older server the tap uses the Claude tab's
  // "close" action over its own "meetmemo-assist" connection, as before F31. Not one of
  // state.cards: excluded from the server's ranking, duplicate/covered/stale detection and the
  // Learning Log's card positions.
  const idleClose = () => ({ status: 'idle', text: '', nextStep: '', mark: null, error: null, at: 0 });
  let closeState = idleClose();
  let closeExpanded = false;
  let closeNodeCache = null;
  let closeOpened = false; // the reader opened the card since this alert came on: no more "!"
  let closeFirst = false; // the card is in first place
  let bar = null; // the "!" on the collapsed bar
  let closePort = null;
  let closeDead = false;
  let closeSeq = 0;
  const closeWaiting = new Map();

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
      if (msg?.type === 'state') {
        if (state?.meetingId !== msg.meetingId || !msg.signedIn || !msg.on) {
          spoken.clear();
          expanded = expandedCard = null;
          nodes.clear();
        }
        state = msg;
        render();
        return;
      }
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
    if (watching) { expanded = null; expandedCard = null; order = []; showHidden = false; nodes.clear(); spoken.clear(); gone.clear(); seenSent.clear(); closeState = idleClose(); closeExpanded = false; closeNodeCache = null; closeOpened = closeFirst = false; } // another meeting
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

  // A second, independent port to the Claude tab's own route ("meetmemo-assist"), only for the
  // "close" action: a Cards pass and a Close request never share a connection, a lock or a retry
  // queue (invariant 10/11 - a Cards change never touches the Claude tab's own state or timing).
  function connectClose() {
    if (closePort || closeDead) return closePort;
    try {
      closePort = chrome.runtime.connect({ name: 'meetmemo-assist' });
    } catch {
      closeDead = true;
      return null;
    }
    closePort.onMessage.addListener((msg) => {
      if (msg?.type !== 'result') return;
      const done = closeWaiting.get(msg.reqId);
      if (!done) return;
      closeWaiting.delete(msg.reqId);
      done(msg);
    });
    closePort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      closePort = null;
      for (const done of closeWaiting.values()) done({ ok: false, error: { code: 'network' } });
      closeWaiting.clear();
    });
    return closePort;
  }
  function requestClose(msg) {
    return new Promise((resolve) => {
      const p = connectClose();
      if (!p) { resolve({ ok: false, error: { code: 'reload' } }); return; }
      const reqId = ++closeSeq;
      closeWaiting.set(reqId, resolve);
      try { p.postMessage({ ...msg, reqId }); } catch { closeWaiting.delete(reqId); resolve({ ok: false, error: { code: 'network' } }); }
    });
  }
  // What "the conversation moved on" means: the newest line's id, the line count and its length.
  // Changes whenever a new line arrives or an existing one is revised; cheap, no model call.
  function closeMark(lines) {
    if (!lines.length) return 'none';
    const last = lines[lines.length - 1];
    return `${last.id || ''}:${lines.length}:${(last.text || '').length}`;
  }
  const closeStale = () => closeState.status === 'ready' && closeMark(self.MEETMEMO_SYNC?.recentLines?.(600) || []) !== closeState.mark;

  const writtenClose = (c, lines) => ({ status: 'ready', text: c.text, nextStep: c.nextStep || '', mark: closeMark(lines), error: null, at: c.at || 0 });
  // `refresh`: write it again even if there is one.
  async function runClose(refresh = false) {
    const meeting = self.MEETMEMO_SYNC?.currentMeeting?.();
    if (!meeting) { closeState = { ...idleClose(), status: 'error', error: 'no_meeting' }; render(); return; }
    closeState = { ...closeState, status: 'loading', error: null };
    render();
    const lines = self.MEETMEMO_SYNC?.recentLines?.(600) || [];
    const userName = self.MEETMEMO_SYNC?.userName?.() || undefined;
    let r = await request({ type: 'close', lines, userName, refresh });
    if (r.error?.code === 'route_not_found') r = await requestClose({ type: 'assist', action: 'close', meeting, lines, userName });
    if (watching !== meeting.sessionId) return; // another meeting meanwhile
    if (r.ok && String(r.data?.text || '').trim()) {
      closeState = writtenClose(r.data, lines);
    } else {
      closeState = { ...closeState, status: 'error', error: r.error?.code || 'failed' };
    }
    render();
  }
  // Tapping Close: expand/collapse like any card. Words written ahead of time show at once (the
  // request then only records that they were used). Without any, the first tap (idle) or one after a
  // failed try fetches; a saved reply opens at once, with no new model call, even if the conversation has
  // since moved on (closeStale) - that only adds a note and a manual Refresh button, since writing
  // it again costs a model call and the saved words are still a reasonable close to offer.
  function toggleClose() {
    closeExpanded = !closeExpanded;
    const ahead = state?.close;
    if (closeExpanded) {
      closeOpened = true;
      const lines = self.MEETMEMO_SYNC?.recentLines?.(600) || [];
      if (ahead?.text && closeState.status !== 'loading' && (ahead.at || 0) > closeState.at) {
        closeState = writtenClose(ahead, lines);
        request({ type: 'close', lines, userName: self.MEETMEMO_SYNC?.userName?.() || undefined });
      }
    }
    render();
    if (closeExpanded && (closeState.status === 'idle' || closeState.status === 'error')) runClose();
  }
  // Also while Cards are off in Settings (F38): the closing check runs on its own.
  const timeToClose = () => !!(state?.signedIn && (state.on || state.offBy === 'settings') && state.close?.alert);
  const alerting = () => timeToClose() && !closeOpened;
  // The Close button in the Claude tab (assist-dock.js) shows the same "!", and that tab the low-credit
  // line while there is no Cards tab to show it. It is told only when one of them changes; pressing
  // that button counts as opened here too.
  const creditLine = () => (typeof state?.creditLeft !== 'number' ? '' : `$${state.creditLeft >= 10 ? Math.floor(state.creditLeft) : Math.max(0, state.creditLeft).toFixed(2)} left.`);
  let alertTold = 'false';
  function tellAlert() {
    const sign = `${alerting()}${self.MEETMEMO_CARDS.creditLine()}`;
    if (alertTold === sign) return;
    alertTold = sign;
    try { window.dispatchEvent(new Event('meetmemo-close-alert')); } catch { /* no window */ }
  }
  self.MEETMEMO_CARDS = {
    closeAlert: alerting,
    creditLine: () => (state?.on ? '' : creditLine()),
    closeSeen: () => { if (alerting()) { closeOpened = true; render(); } },
  };

  // The "!" on the collapsed bar, where the tabs are folded away: a click unfolds the panel on Cards,
  // or on the Claude tab while Cards are off.
  // It floats over the bar's corner and takes no room (ui/widget-theme.css shows it only collapsed).
  function mountBar() {
    if (bar?.isConnected) return;
    const brand = document.querySelector?.('.mm-widget .mm-brand');
    if (!brand?.parentNode) return;
    bar ||= btn('mm-close-bang', '!', 'Time to close');
    bar.removeAttribute?.('title');
    bar.onclick = (e) => {
      e?.stopPropagation?.();
      document.querySelector('.mm-widget.mm-collapsed .mm-collapse-btn')?.click();
      const tab = document.querySelector(COUNT_SEL)?.closest?.('button');
      const claude = tab?.previousElementSibling;
      (choice.cards || !claude ? tab : claude.querySelector('button') || claude)?.click();
    };
    brand.parentNode.insertBefore(bar, brand.nextSibling);
  }

  // ---- the list ----
  const tabOpen = () => [...mounts].some((m) => m.kind === 'list' && m.host.isConnected);
  const fresh = () => (state?.cards || []).filter((c) => !gone.has(c.id));
  // Folded away under "N hidden"? Not while the card is open in the list, or the list is in use.
  const folded = (c) => !!c.hidden && !(order.includes(c.id) && (expanded === c.id || holding()));
  const copy = (c) => ({ id: c.id, kind: c.kind, type: c.type, text: c.text, question: c.question, mentions: c.mentions || 1, status: c.status });

  // A ready answer the server prepared for this card (F27), as the tap will show it.
  const ready = (c) => (c.draft?.say ? words(c.draft) : null);

  // The reader is using the list: hold the order (and re-apply it once they stop).
  function hold() {
    activeUntil = Date.now() + HOLD_MS;
    if (!holdTimer) holdTimer = setTimeout(release, HOLD_MS + 50);
  }
  function release() {
    holdTimer = null;
    const left = activeUntil - Date.now();
    if (left > 0) { holdTimer = setTimeout(release, left + 50); return; }
    render();
  }
  const holding = () => !!expanded || Date.now() < activeUntil;

  // While holding: the cards already shown keep their order; a new card goes in right after the
  // card ranked just above it (or first). Otherwise the server's order as it is.
  function placed(live) {
    if (!holding() || !order.length) return live;
    const out = live.filter((c) => order.includes(c.id)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    live.forEach((c, i) => {
      if (order.includes(c.id)) return;
      const above = live.slice(0, i).reverse().find((x) => out.includes(x));
      out.splice(above ? out.indexOf(above) + 1 : 0, 0, c);
    });
    return out;
  }

  async function toggle(card) {
    if (expanded === card.id) { expanded = null; expandedCard = null; render(); return; }
    const at = order.indexOf(card.id);
    const position = at >= 0 ? at + 1 : undefined; // where the reader found it (Learning Log)
    expanded = card.id;
    expandedCard = copy(card);
    render();
    if (spoken.has(card.id) || opening.has(card.id)) return;
    opening.add(card.id);
    render();
    const meetingId = state?.meetingId;
    const r = await request({
      type: 'open', meetingId, cardId: card.id, position,
      lines: self.MEETMEMO_SYNC?.recentLines?.(120) || [],
      userName: self.MEETMEMO_SYNC?.userName?.() || undefined,
    });
    opening.delete(card.id);
    if (state?.meetingId !== meetingId || !state?.signedIn || !state.on) return;
    let ok = r.ok && r.data?.spoken;
    if (!ok && r.error?.code !== 'reload' && expanded === card.id) {
      // One quiet retry; a second failure just folds the card again, with no error shown.
      opening.add(card.id);
      render();
      const again = await request({ type: 'open', meetingId, cardId: card.id, lines: self.MEETMEMO_SYNC?.recentLines?.(120) || [], userName: self.MEETMEMO_SYNC?.userName?.() || undefined });
      opening.delete(card.id);
      if (state?.meetingId !== meetingId || !state?.signedIn || !state.on) return;
      ok = again.ok && again.data?.spoken;
      if (ok) spoken.set(card.id, words(again.data.spoken));
    } else if (ok) spoken.set(card.id, words(r.data.spoken));
    if (!ok && card.kind !== 'ask' && expanded === card.id) { expanded = null; expandedCard = null; }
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

  // A card element is rebuilt only when what it shows changed. `rank` (the visible list position,
  // 1, 2, 3, ... with Close the Conversation holding position 2) is never part of that: it is only
  // where the card sits, never its relevance (c.score/c.rank from orderCards() still decides what
  // `shown` contains and in what order). Keeping it out of the cache key means a card moving to a
  // new rank, while its own content is unchanged, still reuses its element (setRank only touches
  // the number), so node reuse and scroll anchoring (CARDS-UI-03) hold exactly as before ranks existed.
  function cardNode(c, latest, rank) {
    const sig = JSON.stringify([c.kind, c.text, c.question || '', c.mentions || 1, latest, expanded === c.id,
      opening.has(c.id), spoken.get(c.id) || null, c.flag || '', expanded === c.id && (c.draft?.say || '')]);
    const had = nodes.get(c.id);
    const node = had && had.sig === sig ? had.node : renderCard(c, latest);
    nodes.set(c.id, { sig, node });
    setRank(node, rank);
    return node;
  }

  // Updates a card's rank badge in place, without touching the rest of the element.
  function setRank(node, rank) {
    const row = node.querySelector('.row');
    if (!row) return;
    let r = row.querySelector('.rank');
    if (!r) { r = el('span', 'rank'); row.append(r); }
    r.textContent = String(rank);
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
    if (FLAGS[c.flag]) row.append(el('span', 'tag', FLAGS[c.flag]));
    if ((c.mentions || 1) >= 2) row.append(el('span', 'count', `×${c.mentions}`));
    row.title = c.kind === 'ask' ? (c.question || c.text) : 'Tap for what to say';
    row.addEventListener('click', () => toggle(c));
    box.append(row);
    if (expanded === c.id) {
      const body = el('div', 'body');
      const saved = spoken.get(c.id);
      const draft = saved ? null : ready(c);
      const said = saved || draft || (c.kind === 'ask' ? { say: c.question || c.text } : null);
      if (said) {
        body.append(el('div', 'say', said.say));
        const note = (cls, label, text) => { const t = el('div', cls); t.append(el('b', '', label), text); body.append(t); };
        if (said.ask) note('then', 'Then ask ', said.ask);
        if (said.why) note('why', 'Why ask ', said.why);
        if (said.listenFor) note('why', 'Listen for ', said.listenFor);
      }
      // A ready answer is shown as it is while the open saves it; nothing to wait for.
      if (!saved && !draft && opening.has(c.id)) {
        body.append(el('div', 'writing', c.kind === 'ask' ? 'Adding guidance…' : 'Writing what to say…'));
      }
      const acts = el('div', 'acts');
      if (said) {
        const cp = btn('act', 'Copy', 'Copy what to say');
        cp.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(said.ask ? `${said.say} ${said.ask}` : said.say); cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy'; }, 1500); } catch { return; /* blocked */ }
          request({ type: 'used', cardId: c.id, action: 'copy' }); // Learning Log: these words were used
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

  // The Close the Conversation card: never one of state.cards (not scored, not duplicate/covered
  // checked, not in the Learning Log's sort). Reuses the Claude tab's "close" action (runClose);
  // closeMark/closeStale decide only whether a saved reply is offered a Refresh, not whether it is
  // shown at all.
  function closeNode(rank) {
    const stale = closeStale();
    const sig = JSON.stringify([closeExpanded, closeState.status, closeState.text, closeState.nextStep, closeState.error, stale]);
    if (closeNodeCache && closeNodeCache.sig === sig) { setRank(closeNodeCache.node, rank); return closeNodeCache.node; }
    const box = el('div', `card close${closeExpanded ? ' open' : ''}`);
    const row = btn('row');
    row.setAttribute('aria-expanded', String(closeExpanded));
    const pill = el('span', 'mark close-mark', 'Close');
    row.append(pill, el('span', 'key', 'Close the Conversation'));
    row.title = 'Tap for how to wrap up this call';
    row.addEventListener('click', toggleClose);
    box.append(row);
    if (closeExpanded) {
      const body = el('div', 'body');
      if (closeState.status === 'loading') {
        body.append(el('div', 'writing', 'Writing how to close…'));
      } else if (closeState.status === 'error') {
        body.append(el('div', 'note', closeState.error === 'no_meeting' ? 'Join the meeting first.' : "Couldn't write this yet."));
        const retry = btn('act', 'Retry', 'Try again');
        retry.addEventListener('click', () => runClose());
        const acts = el('div', 'acts');
        acts.append(retry);
        body.append(acts);
      } else if (closeState.status === 'ready') {
        body.append(el('div', 'say', closeState.text));
        if (closeState.nextStep) { const t = el('div', 'then'); t.append(el('b', '', 'Next step '), closeState.nextStep); body.append(t); }
        if (stale) body.append(el('div', 'note', 'The conversation has moved on since this was written.'));
        const acts = el('div', 'acts');
        const cp = btn('act', 'Copy', 'Copy what to say');
        cp.addEventListener('click', async () => {
          const text = closeState.nextStep ? `${closeState.text} ${closeState.nextStep}` : closeState.text;
          try { await navigator.clipboard.writeText(text); cp.textContent = 'Copied'; setTimeout(() => { cp.textContent = 'Copy'; }, 1500); } catch { return; /* blocked */ }
        });
        acts.append(cp);
        if (stale) { const rf = btn('act', 'Refresh', 'Write it again for how the call has moved on'); rf.addEventListener('click', () => runClose(true)); acts.append(rf); }
        body.append(acts);
      }
      box.append(body);
    }
    closeNodeCache = { sig, node: box };
    setRank(box, rank);
    return box;
  }

  function renderList(root) {
    let wrap = root.querySelector('.wrap');
    if (!wrap) {
      wrap = el('section', 'wrap');
      wrap.setAttribute('aria-label', 'Claude cards');
      // Using the list holds its order (passive: never delays scrolling).
      for (const t of ['pointermove', 'pointerdown', 'wheel', 'touchstart', 'keydown', 'focusin']) wrap.addEventListener(t, hold, { passive: true });
      root.append(wrap);
    }
    const parts = [];
    if (!state) { wrap.replaceChildren(el('p', 'empty', 'Connecting…')); return []; }
    if (!state.signedIn) {
      const b = btn('signin', 'Sign in');
      b.addEventListener('click', () => self.MEETMEMO_LINKS?.signIn('claude-switch'));
      wrap.replaceChildren(el('p', 'empty', 'Sign in to MeetMemo to get cards during the call.'), b);
      return [];
    }
    if (!state.on) {
      if (state.offBy === 'settings') {
        offToggle = null;
        const open = btn('signin', 'Open Settings');
        open.addEventListener('click', () => self.MEETMEMO_LINKS?.openPage('settings'));
        wrap.replaceChildren(el('p', 'empty', 'Cards are off. You can switch them on in Settings.'), open);
        return [];
      }
      // Off for this meeting only: the meeting's switch (sync/claude-dock.js) is shown here, since
      // the Claude tab no longer has it (F25). One host per off spell; claude-dock fills it once.
      const fresh = !offToggle;
      if (fresh) { offToggle = el('span'); offToggle.setAttribute('data-compact', ''); }
      const row = el('div', 'offrow');
      row.append(offToggle, el('span', '', 'Cards are off for this meeting. Switch them on to get cards.'));
      wrap.replaceChildren(row);
      if (fresh && !self.MEETMEMO_CLAUDE_DOCK?.mountToggle(offToggle)) offToggle.hidden = true;
      return [];
    }
    offToggle = null;
    // Only a setup problem is mentioned, quietly. A pass that failed is not: the list stays as it was.
    const setup = state.enabled === false || state.error === 'ai_unavailable' ? ERRORS.ai_unavailable
      : state.error === 'route_not_found' ? ERRORS.route_not_found : null;
    if (setup) { const p = el('p', 'note', setup); p.setAttribute('data-status', 'setup'); parts.push(p); }

    if (typeof state.creditLeft === 'number') parts.push(lowLine());

    const live = fresh();
    const latest = new Map(live.map((c) => [c.id, c]));
    const hidden = live.filter(folded);
    if (!hidden.length) showHidden = false;
    const shown = placed(live.filter((c) => !hidden.includes(c)));
    // The open card stays on screen where it was, even after a pass closed or replaced it.
    if (expanded && !latest.has(expanded) && expandedCard && !gone.has(expanded)) {
      const at = order.indexOf(expanded); // -1: it was open under "N hidden"
      shown.splice(at < 0 ? shown.length : Math.min(at, shown.length), 0, expandedCard);
    } else if (expanded && latest.has(expanded)) expandedCard = copy(latest.get(expanded));
    order = shown.map((c) => c.id); // real cards only: Close the Conversation is never in this order
    const unfolded = showHidden ? hidden : [];
    for (const id of [...nodes.keys()]) if (!order.includes(id) && !unfolded.some((c) => c.id === id)) nodes.delete(id);
    if (!shown.length && !setup) parts.push(...(hidden.length ? [allCovered()] : emptyStatus()));
    // Close the Conversation is always offered: first while it is time to close, otherwise the second
    // visible card once a real one exists; with none yet it is shown on its own, never behind a
    // fake first card. Like the cards, it does not move while the reader is using the list. The
    // visible rank numbers (1, 2, 3, ...) count this combined list, which is display order
    // only - it never reorders `shown` itself or feeds back into `order`/`placed()`.
    if (!holding() && !closeExpanded) closeFirst = timeToClose();
    const slots = closeFirst || !shown.length ? ['close', ...shown] : [shown[0], 'close', ...shown.slice(1)];
    slots.forEach((s, i) => {
      const rank = i + 1;
      parts.push(s === 'close' ? closeNode(rank) : cardNode(s, latest.has(s.id), rank));
    });
    if (hidden.length) parts.push(moreLine(hidden.length));
    unfolded.forEach((c, i) => parts.push(cardNode(c, true, slots.length + i + 1)));
    reconcile(wrap, parts);
    return [...shown, ...unfolded].map((c) => c.id).filter((id) => latest.has(id));
  }

  // "$24 left. Cards now use Haiku." while the credit is at or under the user's warning (F35).
  let lowNode = null;
  function lowLine() {
    if (!lowNode) {
      lowNode = el('div', 'low');
      const details = btn('', 'Details');
      details.addEventListener('click', () => self.MEETMEMO_LINKS?.openPage('settings', { section: 'cost' }));
      lowNode.append(el('span'), details);
    }
    lowNode.firstChild.textContent = `${creditLine()}${state.saver ? ' Cards now use Haiku.' : ''}`;
    return lowNode;
  }

  // "2 hidden": the covered and duplicate cards, one tap away (F33).
  function moreLine(n) {
    if (!moreNode) {
      moreNode = btn('more');
      moreNode.addEventListener('click', () => {
        showHidden = !showHidden;
        if (!showHidden && expanded && !order.includes(expanded)) { expanded = null; expandedCard = null; }
        render();
      });
    }
    moreNode.textContent = showHidden ? `Hide ${n} covered or duplicate` : `${n} hidden`;
    moreNode.title = showHidden ? 'Fold these cards away again' : 'Already covered, or the same as another card. Tap to see them.';
    moreNode.setAttribute('aria-expanded', String(showHidden));
    return moreNode;
  }
  function allCovered() {
    const p = el('p', 'empty', "You're caught up. New cards appear as the client talks.");
    p.setAttribute('data-status', 'covered');
    return p;
  }

  // Why the list is empty (a failed pass changes nothing here: the last good outcome stands).
  function emptyStatus() {
    const status = (cls, kind, text) => { const p = el('p', cls, text); p.setAttribute('data-status', kind); return p; };
    const last = state.lastPass || null;
    if (state.gateOpen && last?.outcome === 'complete' && !state.running) {
      return [status('empty', 'none', 'No cards right now. Claude read the conversation and found nothing to answer or ask yet. New cards appear as the client talks.')];
    }
    if (state.gateOpen) return [status('empty', 'processing', 'Reading the conversation…')];
    const out = [status('empty', 'waiting', "Waiting for the conversation to get going. Cards start as soon as the client raises a question, concern or need; greetings and small talk don't count.")];
    if (state.running) out.push(el('p', 'note', 'Reading the latest turn…'));
    return out;
  }

  // The tabs row (F38): the Cards tab shows only while Cards are on; without it, the "!" sits on the
  // Claude tab (ui/widget-theme.css).
  function markTabs(host) {
    const row = host.closest?.('button')?.parentNode;
    row?.toggleAttribute?.('data-mm-cards', choice.cards);
    row?.toggleAttribute?.('data-mm-bang', !choice.cards && alerting());
  }

  function renderCount(root) {
    markTabs(root.host);
    let b = root.querySelector('.badge');
    if (!b) { b = el('span', 'badge'); root.append(b); }
    const n = state?.signedIn && state.on ? fresh().filter((c) => !folded(c)).length : 0;
    b.hidden = tabOpen() || !n;
    b.textContent = String(n);
    let bang = root.querySelector('.bang');
    if (!bang) { bang = el('span', 'bang', '!'); bang.setAttribute('aria-hidden', 'true'); root.append(bang); }
    bang.hidden = !alerting();
    root.host.setAttribute('aria-label', [n ? `${n} card${n === 1 ? '' : 's'}` : '', bang.hidden ? '' : 'time to close'].filter(Boolean).join(', '));
  }

  function render() {
    for (const m of [...mounts]) if (!m.host.isConnected) mounts.delete(m);
    if (!tabOpen()) { expanded = null; expandedCard = null; order = []; showHidden = false; nodes.clear(); closeExpanded = false; closeNodeCache = null; }
    // Spoken lines that came back with the state (another tab, or a reload) are kept.
    for (const c of state?.cards || []) if (c.spoken?.say && !spoken.has(c.id)) spoken.set(c.id, words(c.spoken));
    if (!timeToClose()) closeOpened = false; // the next alert shows again
    mountBar();
    updatePickers(); // low credit changes the model shown
    if (bar) bar.hidden = !alerting();
    const visibleIds = [];
    for (const m of mounts) {
      if (m.kind === 'list') visibleIds.push(...renderList(m.root));
      else renderCount(m.root);
    }
    if (visibleIds.length) markSeen(visibleIds);
    tellAlert();
  }

  // ---- Cards model picker ----
  function readChoice(prefs) {
    const p = prefs && typeof prefs === 'object' ? prefs : {};
    choice = {
      cards: p.cardsEnabled === true, prepare: p.cardsPrepare !== false, language: p.aiLanguage || '',
      model: MODELS.some((m) => m.id === p.cardsModel) ? p.cardsModel : DEFAULT_MODEL,
      effort: EFFORTS.some((e) => e.id === p.cardsEffort) ? p.cardsEffort : DEFAULT_EFFORT,
    };
  }
  async function saveChoice(patch) {
    choice = { ...choice, ...patch };
    updatePickers();
    try {
      const prev = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
      const next = { ...(prev && typeof prev === 'object' ? prev : {}) };
      // The whole current choice, so two quick picks (model, then effort) can't undo each other.
      next.cardsModel = choice.model;
      next.cardsEffort = choice.effort;
      next.cardsPrepare = choice.prepare;
      await chrome.storage.local.set({ [PREFS_KEY]: next });
    } catch { /* extension reloaded: the next pass after a refresh uses the saved choice */ }
  }
  function updatePickers() { for (const m of mounts) m.picker?.update(); }

  // Same placement as the Claude tab's menus (sync/assist-dock.js placeMenu): position: fixed just
  // under the trigger, opening to the right, kept inside the panel, corrected for a transformed
  // ancestor; a short window makes the menu scroll inside.
  const EDGE = 6;
  function placeMenu(menu, trigger) {
    Object.assign(menu.style, { position: 'fixed', left: '0px', top: '0px', right: 'auto', maxWidth: '', minWidth: '', maxHeight: '', overflowY: '' });
    const host = menu.getRootNode?.()?.host;
    if (!host?.getBoundingClientRect || !trigger?.getBoundingClientRect) return;
    const origin = menu.getBoundingClientRect();
    const transformed = Math.abs(origin.left) > 0.5 || Math.abs(origin.top) > 0.5;
    const panel = host.getBoundingClientRect();
    const left = Math.max(0, panel.left) + EDGE;
    const right = Math.min(innerWidth, panel.right) - EDGE;
    const room = right - left;
    if (room > 0) { menu.style.maxWidth = `${Math.min(300, room)}px`; menu.style.minWidth = `${Math.min(230, room)}px`; }
    const t = trigger.getBoundingClientRect();
    const r = menu.getBoundingClientRect();
    const x = Math.max(left, Math.min(t.left, right - r.width));
    const y = t.bottom + 6;
    const bottom = (transformed ? Math.min(innerHeight, panel.bottom) : innerHeight) - EDGE;
    if (r.height > bottom - y) { menu.style.maxHeight = `${Math.max(140, Math.floor(bottom - y))}px`; menu.style.overflowY = 'auto'; }
    menu.style.left = `${Math.round(x - origin.left)}px`;
    menu.style.top = `${Math.round(y - origin.top)}px`;
  }

  const chev = () => {
    const s = document.createElementNS?.('http://www.w3.org/2000/svg', 'svg') || el('span');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2.2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('aria-hidden', 'true');
    s.innerHTML = '<path d="m6 9 6 6 6-6"/>'; // static markup only
    s.setAttribute('class', 'chev');
    return s;
  };

  // "✳ Haiku 5.5 ▾" in a row above the cards; opens a menu of models and effort.
  function mountPicker(root) {
    const bar = el('div', 'bar');
    const label = el('span', 'label', 'Cards model');
    const pick = btn('chip pick');
    const spark = el('span', 'spark', '✳');
    spark.setAttribute('aria-hidden', 'true');
    const name = el('b');
    pick.append(spark, name, chev());
    const menu = el('div', 'menu');
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Cards model and effort');
    const modelOpts = MODELS.map((m) => {
      const b = btn('opt');
      b.setAttribute('role', 'menuitemradio');
      b.dataset.model = m.id;
      const tick = el('span', 'tick', '✓');
      tick.setAttribute('aria-hidden', 'true');
      b.append(el('b', '', m.name), tick);
      b.addEventListener('click', () => saveChoice({ model: m.id }));
      return b;
    });
    const seg = el('div', 'seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', 'Effort');
    const effortOpts = EFFORTS.map((e) => {
      const b = btn('', e.name);
      b.setAttribute('role', 'radio');
      b.dataset.effort = e.id;
      b.addEventListener('click', () => saveChoice({ effort: e.id }));
      seg.append(b);
      return b;
    });
    const prepare = btn('chip', '');
    prepare.setAttribute('role', 'switch');
    prepare.title = 'Gets the top three cards ready in the background, so a tap shows the answer at once. Uses more AI.';
    prepare.addEventListener('click', () => saveChoice({ prepare: !choice.prepare }));
    menu.append(
      el('h3', '', 'Model'), ...modelOpts, el('div', 'sep'),
      el('h3', '', 'Effort'), seg, prepare,
    );
    const wrap = el('div', 'menuwrap');
    pick.setAttribute('aria-haspopup', 'true');
    pick.setAttribute('aria-expanded', 'false');
    const setOpen = (open) => {
      menu.hidden = !open;
      pick.setAttribute('aria-expanded', String(open));
      if (open) {
        placeMenu(menu, pick);
        (modelOpts.find((b) => b.dataset.model === choice.model) || modelOpts[0]).focus?.();
      }
    };
    const follow = () => { if (!menu.hidden && pick.isConnected) placeMenu(menu, pick); };
    globalThis.addEventListener?.('resize', follow);
    document.addEventListener('scroll', follow, true);
    pick.addEventListener('click', () => setOpen(menu.hidden));
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); setOpen(false); pick.focus?.(); }
    });
    document.addEventListener('pointerdown', (e) => {
      if (!menu.hidden && !e.composedPath?.().includes(wrap)) setOpen(false);
    }, true);
    wrap.append(pick, menu);
    bar.append(label, wrap);
    root.append(bar);
    const update = () => {
      prepare.textContent = choice.prepare ? 'Prepare answers · On' : 'Prepare answers · Off';
      prepare.setAttribute('aria-checked', String(choice.prepare));
      const used = state?.saver ? DEFAULT_MODEL : choice.model; // low credit: what Cards really run on
      name.textContent = modelName(used);
      pick.title = `Cards model: ${modelName(used)} · ${effortName(choice.effort)} effort. ${used !== choice.model ? `${modelName(choice.model)} is back once there is more credit.` : 'Click to change.'}`;
      for (const b of modelOpts) b.setAttribute('aria-checked', String(b.dataset.model === choice.model));
      for (const b of effortOpts) b.setAttribute('aria-checked', String(b.dataset.effort === choice.effort));
    };
    update();
    return { update, setOpen };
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
    mounts.add({ host, kind, root, picker: kind === 'list' ? mountPicker(root) : null });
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
    if (mounted || before !== mounts.size || (bar && !bar.isConnected)) render();
  }
  const schedule = () => { if (!scanTimer) scanTimer = setTimeout(scan, 120); };

  function start() {
    // The Cards model choice; Settings or another tab changing it updates the picker here.
    try {
      chrome.storage.local.get(PREFS_KEY).then((r) => { readChoice(r[PREFS_KEY]); render(); }, () => {});
      chrome.storage.onChanged?.addListener((c, area) => { if (area === 'local' && PREFS_KEY in c) { readChoice(c[PREFS_KEY].newValue); render(); } });
    } catch { /* extension reloaded */ }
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
