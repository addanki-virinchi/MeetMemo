// Claude tab assistant — content-script side (classic; loaded after sync/content.js and
// sync/claude-dock.js).
//
// The bundled panel's Claude tab renders an empty placeholder [data-meetmemo-assist] at the top of
// its scrolling area. React never touches the inside of that element, so this script mounts its
// own UI there in a shadow root and re-mounts whenever React re-creates it:
//
//   Q         the best question to ask next (prepared questions first, never a repeat)
//   A         what to say to the question they just asked
//   Concerns  what to say to address what is worrying them
//   Close     a natural line that moves the call toward a next step
//
// The four buttons (F36) sit in a row directly above the Ask box, in the placeholder
// [data-meetmemo-quick] (mountQuick), so they never scroll away. The answer shows here, with the
// last few answers dimmed above it. Requests go to the service worker
// (sync/assist-worker.js) over the "meetmemo-assist" port with this tab's newest caption lines;
// the worker adds the account's token, and the backend adds the uploaded context documents.
// There is no controls row (F26): "This meeting" (All live answers, the documents, AI behaviour and
// Read the shared screen) is a section of the panel's ⋯ menu, from MEETMEMO_ASSIST.menuItems().
// Cards are switched off in Settings, or per meeting in the Cards tab (F25).
//
// "Ask me anything" (the bundled panel's input, content.js) calls self.MEETMEMO_ASSIST.ask():
// the question is answered here as a chat (F35): follow-ups show under each other and Claude reads the
// earlier questions, answers and screenshots again. The chat is kept in this tab until it is ended;
// its pictures are never stored. Every answer has a close (X) button. The + button beside that
// input (mountAttach, F25) holds the model and effort, Attach pictures and Voice input. The
// Screenshot button is in the panel header, left of the ⋯ menu (F26).
(() => {
  const PORT_NAME = 'meetmemo-assist';
  const HOST_SEL = '[data-meetmemo-assist]';
  const MAX_PREVIOUS = 30;

  const ACTIONS = [
    {
      id: 'next',
      label: 'Q',
      hint: 'Q: the best question to ask next',
      icon: '<circle cx="12" cy="12" r="9"/><path d="M9.4 9.3a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.2-2.6 3.9M12 17h.01"/>',
      result: 'Ask next',
    },
    {
      id: 'answer',
      label: 'A',
      hint: 'A: what to say to the question they just asked',
      icon: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/><path d="M7.5 9.5h9M7.5 12.7h5.5"/>',
      result: 'Answer',
    },
    {
      id: 'concerns',
      label: 'Concerns',
      hint: 'Concerns: what to say to address what is worrying them',
      icon: '<path d="M12 3.5 5 6v5.5c0 4.3 2.9 7.4 7 9 4.1-1.6 7-4.7 7-9V6z"/><path d="M12 8.5v4M12 15.7h.01"/>',
      result: 'Concerns',
    },
    {
      id: 'close',
      label: 'Close',
      hint: 'Close: move the call toward a next step',
      icon: '<circle cx="12" cy="12" r="9"/><path d="m8 12.3 2.8 2.8L16 9.7"/>',
      result: 'Close',
    },
  ];
  // Each button's colour, also used by its answer: --c text and icon, --b fill, --l line.
  const COLOURS = `
    [data-action="next"] { --c: #6fe0a0; --b: #23382d; --l: #38644c; }
    [data-action="answer"] { --c: #93b8ff; --b: #26334d; --l: #3f5a8c; }
    [data-action="concerns"] { --c: #cbb2ff; --b: #352c4b; --l: #5c4b85; }
    [data-action="close"] { --c: #ffb85f; --b: #443320; --l: #7a5a2f; }`;
  const byId = Object.fromEntries(ACTIONS.map((a) => [a.id, a]));
  byId.ask = { id: 'ask', label: 'Ask', result: 'Answer' };

  // Model picker for Immediate AI (the Claude tab; shared with Ask Meet Memo through meetmemo_prefs
  // aiModel / aiEffort). Default Opus 5.6 at low effort. The Cards tab has its own model and
  // effort (Settings: cardsModel / cardsEffort). Picked from the Ask box's + menu (F25).
  const PREFS_KEY = 'meetmemo_prefs';
  const MODELS = [
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
    { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6' },
    { id: 'claude-opus-5-6', name: 'Opus 5.6' },
  ];
  // xhigh, shown as "Xhigh" (Claude API effort level above high; all three models accept it).
  const EFFORTS = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'Xhigh' },
  ];
  const DEFAULT_MODEL = 'claude-opus-5-6';
  const DEFAULT_EFFORT = 'low';
  const modelName = (id) => MODELS.find((m) => m.id === id)?.name || 'Claude';
  const effortName = (id) => EFFORTS.find((e) => e.id === id)?.name || '';

  const ERRORS = {
    signed_out: 'Sign in to MeetMemo to use Claude.',
    account_changed: 'The signed-in account changed. Try again.',
    no_meeting: 'Join the meeting to use the assistant.',
    ai_unavailable: "Claude isn't set up on the MeetMemo server.",
    ai_busy: 'Claude is busy. Try again in a moment.',
    ai_timeout: 'Claude took too long. Try again.',
    timeout: 'The MeetMemo server took too long to respond. Try again.',
    ai_rate_limited: 'Many requests in a short time. Try again in a few minutes.',
    ai_declined: "Claude couldn't help with this one.",
    ai_unreachable: "Couldn't reach Claude. Try again.",
    empty_answer: 'No suggestion came back. Try again.',
    network: "Can't reach the MeetMemo server. If it was idle it can take up to a minute to wake up.",
    route_not_found: 'This MeetMemo server is out of date. Deploy the latest backend to use these actions.',
    not_found: 'This meeting is no longer in your account.',
    internal_error: 'The MeetMemo server hit an error. Try again in a moment.',
    no_transcript: 'Nothing from this meeting is saved yet. Ask again once a few captions have come in.',
    transcript_too_long: 'This transcript is too long for Claude to read in one go.',
    stream_cut: 'The connection dropped before the answer finished. Try again.',
    empty_question: 'Type a question first.',
    concerns_unsupported: 'This MeetMemo server is out of date and does not have Concerns yet. The other buttons work.',
    images_unsupported: 'This MeetMemo server is out of date and cannot read pictures yet. Ask without the picture, or deploy the latest backend.',
  };

  // Colours come from the panel's --mm-* tokens (ui/widget-theme.css); custom properties inherit
  // into this shadow root. The fallbacks keep the widget readable if the theme file is missing.
  const CSS = `
    :host { all: initial; display: block; color: var(--mm-text, #f2f3f5);
      font: 13px/1.45 var(--mm-font, 'Google Sans', 'Segoe UI', Roboto, system-ui, sans-serif);
      --g: var(--mm-green, #66dd95); --g-strong: var(--mm-green-strong, #4cc47b);
      --g-tint: var(--mm-green-tint, rgba(102,221,149,.12)); --g-line: var(--mm-green-line, rgba(102,221,149,.6));
      --bg: var(--mm-bg, #212226); --s1: var(--mm-surface, #26282c); --s2: var(--mm-surface-2, #2c2e33);
      --s3: var(--mm-surface-3, #34363c); --b1: var(--mm-border, #34363b); --b2: var(--mm-border-strong, #45484e);
      --t1: var(--mm-text, #f2f3f5); --t2: var(--mm-text-2, #c4c7cc); --t3: var(--mm-text-3, #8f939a);
      --claude: var(--mm-claude, #d97757); --danger: var(--mm-danger, #ff8a7a); }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button { font: inherit; color: inherit; margin: 0; }
    button:focus-visible { outline: 2px solid var(--g); outline-offset: 2px; }
    svg { display: block; flex: none; }

    /* No controls row (F26): This Meeting, documents, AI behaviour and the shared-screen switch are
       items of the panel's ⋯ menu (MEETMEMO_ASSIST.menuItems, rendered by ui/panelMenu.js). */

    ${COLOURS}
    .wrap { display: grid; grid-template-columns: minmax(0, 1fr); padding: 2px 4px 8px; }
    /* Low credit (F35), here while there is no Cards tab. */
    .low { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between; gap: 10px;
      margin: 0 0 8px; padding: 8px 12px; border-radius: 10px; background: #3a3120; color: #ffd58a; }
    .low button { padding: 2px 4px; border: 0; background: none; font-weight: 600; cursor: pointer; }
    .empty { display: grid; gap: 4px; padding: 44px 12px; text-align: center; color: var(--t2); font-size: 13px; }
    .empty b { color: var(--t1); font-size: 15px; font-weight: 600; }

    /* ---- one answer; the last few stay above it, dimmed ---- */
    .label { display: flex; align-items: center; gap: 7px; min-height: 24px; margin: 0 0 6px; color: var(--c, var(--t2)); }
    .label svg { width: 16px; height: 16px; }
    .label > span { flex: none; font-size: 13.5px; font-weight: 600; white-space: nowrap; }
    .label time { flex: 1 1 auto; min-width: 0; color: var(--t3); font-size: 12px; text-align: end;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .response.failed .label { color: var(--t2); }
    .past { display: grid; gap: 14px; }
    .past > div { color: var(--t2); font-size: 14px; }
    .past .label { opacity: .75; }
    .past:not(:empty) + .response:not([hidden]) { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--b1); }
    .x { display: grid; place-items: center; width: 24px; height: 24px; flex: none; margin: 0 -5px 0 0; padding: 0;
      border: 0; border-radius: 6px; background: none; color: var(--t3); cursor: pointer; }
    .x:hover { background: var(--s3); color: var(--t1); }
    .x svg { width: 13px; height: 13px; color: currentColor; }

    /* The chat (F35): questions on the right with their pictures, answers on the left. */
    .askgroup, .thread { display: grid; gap: 10px; }
    .askgroup { grid-template-columns: minmax(0, 1fr); padding: 2px 0 8px; font-size: 13.5px; line-height: 1.45; }
    .thread { grid-template-columns: minmax(0, 1fr); }
    .chathead { display: flex; align-items: center; justify-content: space-between; min-height: 22px; padding: 0 2px; color: var(--t3); font-size: 11px; }
    .mine { justify-self: end; max-width: 84%; padding: 8px 11px; border-radius: 14px 14px 4px 14px; background: var(--s3);
      color: var(--t1); white-space: pre-wrap; overflow-wrap: anywhere; }
    .shots { display: flex; flex-wrap: wrap; gap: 6px; }
    .shots + span { display: block; margin-top: 6px; }
    .shots img { display: block; width: 84px; height: 50px; border-radius: 7px; object-fit: cover; background: #000; }
    .theirs { max-width: 94%; padding: 0 2px; }
    .askgroup .response { padding: 0 2px; }
    .askgroup .label { display: none; }
    .askgroup .text { font-size: 13.5px; line-height: 1.5; font-weight: 400; }
    .q { margin: 0 0 4px; color: var(--t2); font-size: 12.5px; font-style: italic; }
    .text { margin: 0; color: #fff; font-size: 15px; font-weight: 400; line-height: 1.5; overflow-wrap: anywhere; text-wrap: pretty; }
    .text.muted { color: var(--t2); font-size: 14px; font-weight: 400; }
    /* Markdown in answers (ui/markdown.js supplies the layout; these are the widget's colours). */
    .text.md { --md-strong: var(--t1); --md-link: var(--g); --md-line: var(--b2); --md-code-bg: #1b1c20; --md-muted: var(--t3);
      --md-code-fg: #e6e7ea; --md-k: #c678dd; --md-s: #98c379; --md-n: #d19a66; --md-c: #7f848e; --md-f: #61afef; --md-ty: #e5c07b; }
    .text.md { color-scheme: dark; }
    .text.md .md-code, .text.md .md-table { margin-inline: -2px; }
    .text .caret { display: inline-block; width: 6px; height: 14px; margin-left: 2px; vertical-align: -2px; border-radius: 1px;
      background: var(--g); animation: blink 1s steps(2, start) infinite; }
    @keyframes blink { to { visibility: hidden; } }
    .note { margin: 8px 0 0; color: var(--t2); font-size: 12.5px; }
    /* Calculations behind an Ask answer: numbers used, the expression, the result, where each number was said. */
    .calcs { display: grid; gap: 6px; margin: 10px 0 0; }
    .calc { padding: 8px 10px; border: 1px solid var(--b1); border-radius: 10px; background: var(--bg); font-size: 12.5px; color: var(--t2); }
    .calc b { display: block; color: var(--t1); font-weight: 500; margin-bottom: 2px; }
    .calc code { font: 12.5px/1.45 ui-monospace, 'Cascadia Mono', Consolas, monospace; color: var(--t1); overflow-wrap: anywhere; }
    .calc ul { margin: 4px 0 0; padding: 0 0 0 16px; }
    .calc li { margin: 1px 0; }
    .calc .warn { color: var(--danger); }
    .note b { color: var(--t1); font-weight: 500; }
    .error { display: flex; align-items: flex-start; gap: 8px; margin: 2px 0 8px; color: var(--danger); font-size: 13.5px; }
    .error svg { width: 18px; height: 18px; margin-top: 1px; }
    .thinking { margin: 0 0 8px; color: var(--t2); font-size: 13px; }
    .skeleton { display: grid; gap: 8px; margin: 0 0 10px; }
    .skeleton i { display: block; height: 12px; border-radius: 5px;
      background: linear-gradient(90deg, #2e3035 0%, #3a3d43 50%, #2e3035 100%); background-size: 200% 100%;
      animation: shimmer 1.2s linear infinite; }
    .skeleton i:nth-child(2) { width: 88%; }
    .skeleton i:nth-child(3) { width: 62%; }
    @keyframes shimmer { to { background-position: -200% 0; } }
    .foot { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px -4px 0; }
    .foot button { display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px;
      border: 0; border-radius: 8px; background: none; color: var(--t2); font-size: 12.5px; cursor: pointer; }
    .foot button:hover:not(:disabled) { background: var(--s2); color: var(--t1); }
    .foot button svg { width: 15px; height: 15px; }

    @media (prefers-reduced-motion: reduce) {
      .skeleton i, .text .caret { animation: none; }
    }
  `;

  const ICONS = {
    sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4"/>',
    doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    copied: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    regen: '<path d="M20 11a8 8 0 0 0-14.7-4.3L4 8"/><path d="M4 3.5V8h4.5"/><path d="M4 13a8 8 0 0 0 14.7 4.3L20 16"/><path d="M20 20.5V16h-4.5"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m20.5 16-4.8-4.8L6 19.5"/>',
    screen: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    camera: '<path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.8l1.4-2h4.6l1.4 2h1.8A2.5 2.5 0 0 1 20 8.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z"/><circle cx="12" cy="12.5" r="3.3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  };

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const svg = (paths, width = 2) => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', String(width)); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = paths; // static markup only, never user data
    return s;
  };
  const button = (cls, label) => {
    const b = el('button', cls);
    b.type = 'button';
    if (label) { b.title = label; b.setAttribute('aria-label', label); }
    return b;
  };
  // Ask answers mark transcript citations as [[cite:N]]; the widget shows plain text.
  const stripCites = (t) => String(t || '').replace(/\s?\[\[cite:\d+\]\]/g, '');
  const clock = (ts) => { try { return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };

  // ---- state (module-wide, so a re-mounted placeholder shows the same thing) ----
  // sessionId -> { previous: [{action, text}], last, past: [button answers shown above it], chat }
  const meetings = new Map();
  const MAX_PAST = 3;
  let busy = null; // action id in flight
  let token = 0; // bumped when an answer is closed, so a late result does not reopen it
  let current = null; // { action, at, data } | { action, at, error } | { action, at, loading: true }
  let docs = null; // { active, total } | null when unknown
  let docsAt = 0;
  const mounts = new Set(); // { host, root, update, reveal }

  // Pictures attached to "Ask me anything" (F17): downsized here, sent with the next question, never
  // stored. The attach button and the preview strip mount into the panel's [data-meetmemo-attach].
  const MAX_IMAGES = 4;
  const IMAGE_SIDE = 1568; // Claude reads images up to about this size without scaling them down
  let pending = []; // [{ mediaType, data, url, name }]
  let attachNote = '';
  const attachMounts = new Set(); // { host, update }

  // Screenshot (F20): a header button again since F26, just left of the ⋯ menu (the bundle renders
  // the [data-meetmemo-shot] placeholder there and mountShot fills it). It was a + menu item in F25.
  // It reuses the original panel screenshot capture: the bundled background's
  // "MeetMemo.get-current-tab-screenshot" (background.js iK: checks the optional <all_urls>
  // permission, opens Options > Permissions when it is missing, then captureVisibleTab). The
  // picture is attached to "Ask me anything" like any other picture (toImage). It is never sent by
  // itself: Claude gets it only with the question the user sends.
  const SHOT_SEL = '[data-meetmemo-shot]';
  const SHOT_MESSAGE = 'MeetMemo.get-current-tab-screenshot';
  const shotMounts = new Set(); // { host, update }
  let shotBusy = false;

  // Shared-screen reading (F18): the switch is meetmemo_prefs.screenCapture (off by default). While
  // it is on and this tab is visible, the tab asks sync/screen-worker.js to check the screen every
  // screenIntervalMs; the worker captures, skips unchanged frames and sends changed ones.
  const SCREEN_PORT = 'meetmemo-screen';
  let screenOn = false;
  let screenStatus = null; // { status, title, at } from the worker
  let screenPort = null;
  let screenTimer = null;
  let screenEveryMs = 0; // meetmemo_prefs.screenIntervalSec (Settings), else MEETMEMO_CONFIG.screenIntervalMs
  let choice = { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT };

  function readChoice(prefs) {
    const p = prefs && typeof prefs === 'object' ? prefs : {};
    const wasOn = screenOn;
    screenOn = p.screenCapture === true;
    const wasEvery = screenEveryMs;
    screenEveryMs = screenInterval(p);
    if (screenOn !== wasOn) { screenStatus = null; screenLoop(); } else if (screenOn && screenEveryMs !== wasEvery) screenLoop();
    choice = {
      model: MODELS.some((m) => m.id === p.aiModel) ? p.aiModel : DEFAULT_MODEL,
      effort: EFFORTS.some((e) => e.id === p.aiEffort) ? p.aiEffort : DEFAULT_EFFORT,
    };
  }
  async function saveChoice(patch) {
    choice = { ...choice, ...patch };
    render();
    try {
      const prev = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
      const next = { ...(prev && typeof prev === 'object' ? prev : {}) };
      if (patch.model) next.aiModel = patch.model;
      if (patch.effort) next.aiEffort = patch.effort;
      await chrome.storage.local.set({ [PREFS_KEY]: next });
    } catch { /* extension reloaded: the choice still applies on this page */ }
  }

  function meetingState() {
    const m = self.MEETMEMO_SYNC?.currentMeeting?.();
    if (!m) return null;
    if (!meetings.has(m.sessionId)) meetings.set(m.sessionId, { previous: [], last: null, past: [], chat: [] });
    return { meeting: m, st: meetings.get(m.sessionId) };
  }

  // ---- worker connection: one request/response per click ----
  let port = null;
  let dead = false;
  let seq = 0;
  const waiting = new Map(); // reqId -> resolve
  const progressFns = new Map(); // reqId -> streamed-text callback
  function connect() {
    if (port || dead) return port;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      dead = true; // the extension was reloaded; this page needs a refresh
      return null;
    }
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'progress') { progressFns.get(msg.reqId)?.(msg.text, msg); return; }
      progressFns.delete(msg?.reqId);
      const done = waiting.get(msg?.reqId);
      if (!done) return;
      waiting.delete(msg.reqId);
      done(msg);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      port = null;
      for (const done of waiting.values()) done({ ok: false, error: { code: 'network' } });
      waiting.clear();
    });
    return port;
  }
  function request(msg, onProgress) {
    return new Promise((resolve) => {
      const p = connect();
      if (!p) { resolve({ ok: false, error: { code: 'reload' } }); return; }
      const reqId = ++seq;
      waiting.set(reqId, resolve);
      if (onProgress) progressFns.set(reqId, onProgress);
      try { p.postMessage({ ...msg, reqId }); } catch { waiting.delete(reqId); resolve({ ok: false, error: { code: 'network' } }); }
    });
  }

  async function refreshDocs(force = false) {
    if (!force && Date.now() - docsAt < 60_000) return;
    docsAt = Date.now();
    const r = await request({ type: 'docs', meeting: self.MEETMEMO_SYNC?.currentMeeting?.() || undefined });
    if (r.ok) { docs = r.data; render(); }
  }

  // Keep the newest answer in view.
  function reveal() { for (const m of mounts) m.reveal?.(); }

  async function run(action) {
    if (busy) return;
    const ctx = meetingState();
    if (!ctx) { current = { action, at: Date.now(), error: { code: 'no_meeting' } }; render(); reveal(); return; }
    busy = action;
    if (action === 'close') self.MEETMEMO_CARDS?.closeSeen?.(); // the "!" has done its job
    const was = ctx.st.last;
    if (was?.data && was.action !== 'ask') ctx.st.past = [...ctx.st.past, was].slice(-MAX_PAST);
    const mine = ++token;
    const asked = { model: choice.model, effort: choice.effort };
    current = { action, at: Date.now(), loading: true, ...asked };
    render();
    reveal();
    self.MEETMEMO_SYNC?.catchUp?.(); // everything the Transcript tab shows
    // An older server answers Concerns from the saved transcript (assist-worker.js): save the newest lines first.
    if (action === 'concerns') { try { await self.MEETMEMO_SYNC?.flush?.(); } catch { /* answer from what is saved */ } }
    const r = await request({
      type: 'assist',
      action,
      meeting: ctx.meeting,
      lines: self.MEETMEMO_SYNC?.recentLines?.(600) || [],
      userName: self.MEETMEMO_SYNC?.userName?.() || undefined,
      previous: ctx.st.previous,
    }, (partial, { question }) => { // each finished sentence, so the user can start reading aloud (F40)
      if (mine !== token || !current?.loading) return;
      current.partial = partial;
      current.heard = question;
      render();
    });
    busy = null;
    if (mine !== token) { render(); return; } // closed while answering
    if (r.ok) {
      current = { action, at: Date.now(), data: r.data, ...asked };
      const said = r.data.text && !(action === 'answer' && r.data.found === false);
      if (said) {
        ctx.st.previous.push({ action, text: r.data.text });
        if (ctx.st.previous.length > MAX_PREVIOUS) ctx.st.previous.shift();
      }
      if (r.data.context) {
        const b = r.data.context.behaviour;
        docs = {
          ...(docs || {}),
          active: r.data.context.documents,
          // The answer says whether it followed the instructions: keep the chip in step with it.
          ...(typeof b === 'boolean' && (b || docs?.behaviour) ? { behaviour: { ...(docs?.behaviour || {}), enabled: b } } : {}),
        };
        docsAt = Date.now();
      }
    } else {
      current = { action, at: Date.now(), error: r.error || { code: 'failed' }, partial: current.partial, heard: current.heard, ...asked };
    }
    ctx.st.last = current;
    render();
    reveal();
  }

  // "Ask me anything": answered in the Claude tab, streamed as it is written. Follow-up
  // questions continue the same conversation (threadId) until the chat is ended: `st.chat` holds its
  // answered turns { question, images, at, data, model, effort }, oldest first.
  const MAX_EARLIER = 8; // pictures sent again with a follow-up, newest first
  function earlierPictures(chat) {
    const out = [];
    let left = MAX_EARLIER;
    for (const t of [...chat].reverse()) {
      if (!t.images?.length || !t.data?.questionId || t.images.length > left) continue;
      left -= t.images.length;
      out.unshift({ questionId: t.data.questionId, images: t.images.map(({ mediaType, data }) => ({ mediaType, data })) });
    }
    return out;
  }

  async function ask(question, images = takePending(), { again = false } = {}) {
    const text = String(question || '').trim();
    if ((!text && !images.length) || busy) return false;
    const ctx = meetingState();
    if (!ctx) { current = { action: 'ask', question: text, images, at: Date.now(), error: { code: 'no_meeting' } }; render(); reveal(); return true; }
    busy = 'ask';
    // Regenerate: the last answer is replaced, here and on the server.
    const redo = again && ctx.st.threadId && ctx.st.chat.length && ctx.st.chat[ctx.st.chat.length - 1] === current ? ctx.st.chat.pop() : null;
    const mine = ++token;
    const asked = { model: choice.model, effort: choice.effort, images };
    current = { action: 'ask', question: text, at: Date.now(), loading: true, partial: '', ...asked };
    render();
    reveal();
    try { await self.MEETMEMO_SYNC?.flush?.(); } catch { /* answer from what is saved */ }
    const pictures = images.map(({ mediaType, data }) => ({ mediaType, data }));
    const send = (threadId) => request({
      type: 'ask', meeting: ctx.meeting, question: text, ...(pictures.length ? { images: pictures } : {}),
      ...(threadId ? { threadId, earlier: earlierPictures(ctx.st.chat), ...(redo ? { regenerate: true } : {}) } : {}),
    }, (partial) => {
      if (mine !== token || !current?.loading) return;
      current.partial = partial;
      render();
    });
    let r = await send(ctx.st.threadId);
    if (!r.ok && r.error?.code === 'thread_not_found') { ctx.st.threadId = null; ctx.st.chat = []; r = await send(null); }
    if (mine !== token) { render(); return true; } // closed while answering
    busy = null;
    if (r.ok) {
      if (r.data.threadId) ctx.st.threadId = r.data.threadId;
      current = { action: 'ask', question: text, at: Date.now(), data: r.data, ...asked };
      ctx.st.chat.push(current);
    } else {
      current = { action: 'ask', question: text, at: Date.now(), error: r.error || { code: 'failed' }, partial: current.partial, ...asked };
    }
    ctx.st.last = current;
    render();
    reveal();
    return true;
  }

  // The close (X) on an answer: back to the empty tab. A request still running is ignored. On a chat it
  // ends the chat; on a button's answer it leaves the chat for the next question.
  function closeAnswer() {
    const chat = !current || current.action === 'ask';
    const shown = current?.images || [];
    token += 1;
    busy = null;
    current = null;
    const ctx = meetingState();
    if (ctx) {
      ctx.st.last = null;
      ctx.st.past = [];
      if (chat) {
        for (const p of new Set([...ctx.st.chat.flatMap((t) => t.images || []), ...shown])) URL.revokeObjectURL(p.url);
        ctx.st.chat = [];
        ctx.st.threadId = null;
      }
    }
    render();
  }

  // ---- rendering ----

  const EDGE = 6; // menus keep this far from the panel's edges

  // The Ask box's + menu opens upward (the box is at the bottom of the panel): right-aligned to its
  // trigger, kept inside the panel body (.mm-main), scrolling inside when the window is short. Same
  // correction as placeMenu for the draggable widget's transform.
  function placeUp(menu, trigger, host) {
    Object.assign(menu.style, { left: '0px', top: '0px', maxHeight: '', overflowY: '' });
    if (!trigger?.getBoundingClientRect) return;
    const origin = menu.getBoundingClientRect(); // where (0, 0) really is
    const box = (host?.closest?.('.mm-main') || host?.closest?.('.mm-widget') || host || document.documentElement).getBoundingClientRect();
    const left = Math.max(0, box.left) + EDGE;
    const right = Math.min(innerWidth, box.right) - EDGE;
    const top = Math.max(0, box.top) + EDGE;
    const t = trigger.getBoundingClientRect();
    const room = t.top - 6 - top;
    let r = menu.getBoundingClientRect();
    if (r.height > room) {
      menu.style.maxHeight = `${Math.max(120, Math.floor(room))}px`;
      menu.style.overflowY = 'auto';
      r = menu.getBoundingClientRect();
    }
    const x = Math.max(left, Math.min(t.right - r.width, right - r.width));
    const y = Math.max(top, t.top - 6 - r.height);
    menu.style.left = `${Math.round(x - origin.left)}px`;
    menu.style.top = `${Math.round(y - origin.top)}px`;
  }

  function mountUi(root) {
    const wrap = el('section', 'wrap');
    wrap.setAttribute('aria-label', 'Claude meeting assistant');

    const empty = el('div', 'empty');
    empty.append(el('b', '', 'Tap a button for your next line'), el('span', '', 'Or type a question below'));
    const low = el('div', 'low');
    low.hidden = true;
    const lowText = el('span');
    const lowMore = button('', 'Open the cost card in Settings');
    lowMore.append('Details');
    lowMore.addEventListener('click', () => self.MEETMEMO_LINKS?.openPage('settings', { section: 'cost' }));
    low.append(lowText, lowMore);
    const past = el('div', 'past');

    const response = el('div', 'response');
    response.setAttribute('aria-live', 'polite');
    const label = el('p', 'label');
    const labelText = el('span', '', 'Answer');
    const labelTime = el('time');
    const closeBtn = button('x', 'Close this answer');
    closeBtn.append(svg(ICONS.close, 2.2));
    closeBtn.addEventListener('click', closeAnswer);
    const labelIcon = el('span');
    label.append(labelIcon, labelText, labelTime, closeBtn);
    const thinking = el('p', 'thinking', 'Claude is reading the conversation…');
    const skeleton = el('div', 'skeleton');
    skeleton.append(el('i'), el('i'), el('i'));
    const q = el('p', 'q');
    const text = el('div', 'text md');
    let shownText = ''; // the answer as written (Markdown), for Copy
    let drawn = null; // what `text` currently shows, so unchanged answers are not rebuilt
    const note = el('p', 'note');
    const calcBox = el('div', 'calcs');
    calcBox.setAttribute('aria-label', 'Calculations');
    const error = el('p', 'error');
    const errorText = el('span');
    error.setAttribute('role', 'alert');
    error.append(svg(ICONS.alert), errorText);

    const foot = el('div', 'foot');
    const copy = button('', 'Copy the answer');
    const copyIcon = el('span');
    const copyText = el('span', '', 'Copy');
    copy.append(copyIcon, copyText);
    const setCopy = (done) => {
      copyIcon.replaceChildren(svg(done ? ICONS.copied : ICONS.copy, 1.8));
      copyText.textContent = done ? 'Copied' : 'Copy';
    };
    setCopy(false);
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(shownText);
        setCopy(true);
        setTimeout(() => setCopy(false), 1500);
      } catch { /* clipboard blocked */ }
    });
    const again = button('', 'Ask Claude again');
    const againText = el('span', '', 'Regenerate');
    again.append(svg(ICONS.regen, 1.8), againText);
    again.addEventListener('click', () => {
      if (!current) return;
      if (current.action === 'ask') ask(current.question, current.images || [], { again: true });
      else run(current.action);
    });
    const signIn = button('', 'Sign in to MeetMemo');
    signIn.append(el('span', '', 'Sign in'));
    signIn.addEventListener('click', () => self.MEETMEMO_LINKS?.signIn('claude-switch'));
    foot.append(copy, again, signIn);
    response.append(label, thinking, skeleton, q, text, calcBox, note, error, foot);

    const askGroup = el('div', 'askgroup');
    askGroup.hidden = true;
    const chatHead = el('div', 'chathead');
    const chatWith = el('span');
    const endBtn = button('x', 'End this chat');
    endBtn.append(svg(ICONS.close, 2.2));
    endBtn.addEventListener('click', closeAnswer);
    chatHead.append(chatWith, endBtn);
    const thread = el('div', 'thread');
    askGroup.append(chatHead, thread);
    const turnNodes = new WeakMap(); // turn -> { mine, theirs }, so pictures are not rebuilt while an answer streams
    wrap.append(low, empty, askGroup, past, response);
    root.append(wrap);

    // One earlier turn, or the question being answered (its answer is `response`, under the thread).
    function questionNode(turn) {
      const box = el('div', 'mine');
      if (turn.images?.length) {
        const shots = el('div', 'shots');
        for (const p of turn.images) {
          const img = el('img');
          img.src = p.url;
          img.alt = p.name;
          shots.append(img);
        }
        box.append(shots);
      }
      if (turn.question) box.append(el('span', '', turn.question));
      return box;
    }
    function answerNode(turn) {
      const box = el('div', 'theirs');
      const body = el('div', 'text md');
      const said = stripCites(turn.data.text);
      const MD = self.MeetMemoMarkdown;
      if (MD) body.append(...MD.render(said, { streaming: false }).childNodes);
      else { body.textContent = said; body.style.whiteSpace = 'pre-wrap'; }
      const calcs = el('div', 'calcs');
      renderCalcs(calcs, turn.data.calcs);
      box.append(body, calcs);
      return box;
    }
    function drawThread() {
      const earlier = (meetingState()?.st.chat || []).filter((t) => t !== current);
      const nodes = [];
      for (const t of [...earlier, current]) {
        let n = turnNodes.get(t);
        if (!n) { n = { mine: questionNode(t) }; turnNodes.set(t, n); }
        nodes.push(n.mine);
        if (t !== current) nodes.push(n.theirs || (n.theirs = answerNode(t)));
      }
      if (nodes.length !== thread.childNodes.length || nodes.some((n, i) => thread.childNodes[i] !== n)) thread.replaceChildren(...nodes);
    }

    // The answers button by button, newest last: only the line that was shown.
    let pastDrawn = null;
    function drawPast(list) {
      if (pastDrawn === list) return;
      pastDrawn = list;
      past.replaceChildren(...list.map((t) => {
        const box = el('div');
        box.dataset.action = t.action;
        const head = el('p', 'label');
        head.append(svg(byId[t.action].icon), el('span', '', byId[t.action].result), el('time', '', clock(t.at)));
        box.append(head, el('span', '', t.data.text));
        return box;
      }));
    }

    // Only the panel's own scroller moves: scrollIntoView could also shift the meeting page.
    function scroller() {
      let box = root.host;
      while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      return box === document.documentElement || box === document.body ? null : box;
    }
    // The newest question or answer goes to the top of the tab.
    function doReveal() {
      requestAnimationFrame(() => {
        const at = current?.action === 'ask' ? thread.lastChild : response;
        // Under earlier answers a button's answer gets the room of the whole view, so its first words
        // stay in one place while the rest is written (F40): the user is reading them aloud.
        const view = root.host.closest?.('.mm-claude-scroll');
        response.style.minHeight = view && current && at === response && past.childNodes.length ? `${view.clientHeight - 8}px` : '';
        const box = scroller();
        if (!box || !current || !at?.isConnected) return;
        box.scrollTop += at.getBoundingClientRect().top - box.getBoundingClientRect().top - 8;
      });
    }

    function update() {
      lowText.textContent = self.MEETMEMO_CARDS?.creditLine?.() || '';
      low.hidden = !lowText.textContent;
      const open = !!current;
      const asking = open && current.action === 'ask';
      empty.hidden = open;
      askGroup.hidden = !asking;
      if (asking && response.parentNode !== askGroup) askGroup.append(response);
      else if (!asking && response.parentNode !== wrap) wrap.append(response);
      past.hidden = !open || asking;
      drawPast(meetingState()?.st.past || []);
      response.hidden = !open;
      if (!open) return;

      const d = current.data;
      const err = current.error;
      const loading = !!current.loading;
      response.classList.toggle('failed', !!err);
      if (response.dataset.action !== current.action) {
        response.dataset.action = current.action;
        labelIcon.replaceChildren(...(asking ? [] : [svg(byId[current.action].icon)]));
      }
      labelText.textContent = err && !current.partial ? 'Claude couldn’t answer' : byId[current.action].result;
      thinking.textContent = current.action === 'ask' ? 'Claude is reading the transcript…' : 'Claude is reading the conversation…';
      // Which model and effort produced this result, so answers can be compared.
      const usedModel = current.data?.model || current.model;
      const usedEffort = current.data?.effort || current.effort;
      labelTime.textContent = [clock(current.at), usedModel && modelName(usedModel), usedEffort && effortName(usedEffort)].filter(Boolean).join(' · ');
      const partial = !d && current.partial ? (asking ? stripCites(current.partial) : current.partial) : '';
      if (asking) {
        drawThread();
        chatWith.textContent = labelTime.textContent;
      }
      thinking.hidden = !loading || !!partial;
      skeleton.hidden = !loading || !!partial;

      const noQuestion = d && current.action === 'answer' && d.found === false;
      const isAsk = current.action === 'ask';
      const heard = current.action !== 'answer' ? '' : d ? d.found !== false && d.question : partial && current.heard;
      q.hidden = !heard;
      q.textContent = heard ? `“${heard}”` : '';
      const shown = d ? (isAsk ? stripCites(d.text) : d.text) : partial;
      text.hidden = !shown;
      shownText = shown || '';
      const streaming = loading && !!partial;
      const key = `${streaming ? 1 : 0}\u0000${shownText}`;
      if (drawn !== key) {
        drawn = key;
        const MD = self.MeetMemoMarkdown;
        if (MD) text.replaceChildren(...MD.render(shownText, { streaming }).childNodes);
        else { text.textContent = shownText; text.style.whiteSpace = 'pre-wrap'; } // keeps line breaks without ui/markdown.js
      }
      text.classList.toggle('muted', !!noQuestion);

      renderCalcs(calcBox, d && isAsk ? d.calcs : null);

      note.replaceChildren();
      // Q shows only the question: its `why` is saved with the meeting (Claude section of the export).
      if (d && current.action === 'concerns' && d.concern) note.append(el('b', '', 'Their concern: '), d.concern);
      if (d && current.action === 'close' && d.nextStep) note.append(el('b', '', 'Next step: '), d.nextStep);
      // Instructions from the user's AI behaviour document that this reply could not follow, and why.
      const skipped = !isAsk && Array.isArray(d?.skipped) ? d.skipped.filter((s) => s?.instruction) : [];
      if (skipped.length) {
        if (note.childNodes.length) note.append(el('br'));
        note.append(el('b', '', 'Not followed: '), skipped.map((s) => `"${s.instruction}"${s.reason ? ` (${s.reason})` : ''}`).join('; '));
      }
      const cut = d?.context && (d.context.omitted?.length || d.context.cut?.length);
      if (cut) { if (note.childNodes.length) note.append(el('br')); note.append('Some documents did not fit, so Claude saw only part of them.'); }
      note.hidden = !note.childNodes.length;
      const c = d?.context;
      label.title = c ? `Based on ${c.lines} transcript line${c.lines === 1 ? '' : 's'} and ${c.documents} document${c.documents === 1 ? '' : 's'}${c.behaviour ? ' · following your AI behaviour instructions' : ''}${c.omitted?.length || c.cut?.length ? ' · some documents did not fit' : ''}` : '';

      error.hidden = !err;
      errorText.textContent = err ? (err.code === 'reload' ? 'MeetMemo was updated. Refresh this page to use Claude.' : partial && err.code !== 'signed_out' ? 'The rest of this answer didn’t arrive.' : ERRORS[err.code] || err.message || 'Something went wrong. Try again.') : '';

      foot.hidden = loading;
      const canCopy = !!d && !noQuestion;
      copy.hidden = !canCopy;
      again.hidden = !!(err && ['signed_out', 'reload', 'route_not_found', 'ai_unavailable'].includes(err.code));
      againText.textContent = err ? 'Try again' : 'Regenerate';
      signIn.hidden = !(err && err.code === 'signed_out');
    }

    return { update, reveal: doReveal };
  }

  // One card per calculation: label, "expression = result", then each input with who said it
  // and when. A number that does not appear on the line it was taken from is flagged.
  function renderCalcs(box, calcs) {
    const list = Array.isArray(calcs) ? calcs : [];
    box.hidden = !list.length;
    box.replaceChildren(...list.map((c) => {
      const card = el('div', 'calc');
      const expr = el('code', '', `${c.expression} = ${c.resultText ?? c.result}`);
      card.append(el('b', '', c.label || 'Calculation'), expr);
      const inputs = (c.inputs || []).filter((i) => i && i.value !== undefined);
      if (inputs.length) {
        const ul = el('ul');
        for (const i of inputs) {
          const li = el('li', '', `${i.value}${i.label ? ` · ${i.label}` : ''}${i.time ? ` · ${i.speaker ? `${i.speaker}, ` : ''}${i.time}` : ''}`);
          if (i.found === false) li.append(' ', el('span', 'warn', '(not found on that line)'));
          else if (i.found === null || !i.time) li.append(' ', el('span', 'warn', '(source line unknown)'));
          ul.append(li);
        }
        card.append(ul);
      }
      return card;
    }));
  }

  // ---- the four buttons, directly above the Ask box (F36) ----
  const QUICK_SEL = '[data-meetmemo-quick]';
  const QUICK_CSS = `
    :host { all: initial; display: block; container-type: inline-size; font: 14px/1 var(--mm-font, 'Google Sans', 'Segoe UI', Roboto, system-ui, sans-serif); }
    ${COLOURS}
    /* One line each, icon beside the word: the room goes to the answers. Concerns is the longest word. */
    .row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1fr); gap: 8px; }
    button { position: relative; box-sizing: border-box; display: flex; align-items: center; justify-content: center; gap: 5px;
      height: 29px; margin: 0; padding: 0; border: 1px solid var(--l); border-radius: 9px; background: var(--b); color: #fff;
      font: inherit; font-weight: 600; cursor: pointer; touch-action: manipulation; transition: transform .12s, background .18s, opacity .18s; }
    button:hover:not(:disabled) { background: var(--l); }
    button:active:not(:disabled) { transform: scale(.94); }
    button:focus-visible { outline: 2px solid #f2f3f5; outline-offset: 2px; }
    button:disabled { cursor: default; opacity: .5; }
    button[aria-pressed="true"] { border-color: var(--c); background: var(--c); color: #17181b; opacity: 1; }
    button[aria-pressed="true"]:hover:not(:disabled) { background: var(--c); }
    svg { display: block; width: 15px; height: 15px; color: var(--c); }
    [aria-pressed="true"] svg { color: #17181b; }
    /* Time to close (F31): the Cards model's sign, on the corner, takes no room. */
    .bang { position: absolute; top: -7px; right: -5px; width: 18px; height: 18px; border-radius: 50%; background: #ff6b35; color: #fff;
      font-weight: 800; font-size: 13px; line-height: 18px; text-align: center; box-shadow: 0 0 0 2px var(--mm-bg, #212226); }
    .bang::before { content: '!'; }
    .bang[hidden] { display: none; }
    .spin { display: block; box-sizing: border-box; width: 15px; height: 15px; border: 2px solid rgba(23,24,27,.25); border-top-color: #17181b;
      border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @container (max-width: 310px) { .row { gap: 6px; } button { gap: 3px; font-size: 13px; } svg, .spin { width: 13px; height: 13px; } }
    @media (prefers-reduced-motion: reduce) { button { transition: none; } .spin { animation-duration: 2.4s; } }
  `;
  const quickMounts = new Set(); // { host, update }

  function mountQuick(host) {
    if (host.shadowRoot || host.dataset.meetmemoMounted) return;
    host.dataset.meetmemoMounted = '1';
    const root = host.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = QUICK_CSS;
    const row = el('div', 'row');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Your next line');
    const all = ACTIONS.map((a) => {
      const b = button('', a.hint);
      b.dataset.action = a.id;
      const icon = el('span');
      icon.append(svg(a.icon));
      b.append(icon, el('span', '', a.label));
      b.addEventListener('click', () => run(a.id));
      let bang = null;
      if (a.id === 'close') { bang = el('span', 'bang'); bang.hidden = true; bang.setAttribute('aria-hidden', 'true'); b.append(bang); }
      row.append(b);
      return { a, b, icon, bang, spinning: false };
    });
    root.append(style, row);
    const update = () => {
      host.toggleAttribute('data-tray', !!pending.length || !!attachNote);
      for (const x of all) {
        const spinning = busy === x.a.id;
        x.b.disabled = !!busy;
        x.b.setAttribute('aria-pressed', String(current?.action === x.a.id));
        x.b.setAttribute('aria-busy', String(spinning));
        if (spinning !== x.spinning) {
          x.spinning = spinning;
          x.icon.replaceChildren(spinning ? el('span', 'spin') : svg(x.a.icon));
        }
        if (x.bang) {
          x.bang.hidden = !self.MEETMEMO_CARDS?.closeAlert?.();
          x.b.setAttribute('aria-label', x.bang.hidden ? x.a.hint : `Time to close. ${x.a.hint}`);
        }
      }
    };
    quickMounts.add({ host, update });
    update();
  }

  // ---- pictures for "Ask me anything" ----
  const ATTACH_SEL = '[data-meetmemo-attach]';
  const ATTACH_CSS = `
    :host { all: initial; position: absolute; inset: 0; pointer-events: none; z-index: 1;
      font: 12px/1.4 var(--mm-font, 'Google Sans', 'Segoe UI', Roboto, system-ui, sans-serif); color: var(--mm-text, #f2f3f5); }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button { font: inherit; color: inherit; margin: 0; pointer-events: auto; }
    button:focus-visible { outline: 2px solid var(--mm-green, #66dd95); outline-offset: 1px; }
    svg { display: block; }
    /* The + button, left of Send (F25). */
    .add { position: absolute; top: 4px; right: 44px; display: grid; place-items: center; width: 36px; height: 36px; padding: 0;
      border: 0; border-radius: 10px; background: transparent; color: var(--mm-text-2, #c4c7cc); cursor: pointer; transition: background .12s, color .12s; }
    .add:hover, .add[aria-expanded="true"] { background: var(--mm-surface-3, #34363c); color: var(--mm-text, #f2f3f5); }
    .add svg { width: 20px; height: 20px; transition: transform .14s; }
    .add[aria-expanded="true"] svg { transform: rotate(45deg); }
    .add .n { position: absolute; top: 3px; right: 3px; min-width: 14px; height: 14px; padding: 0 3px; border-radius: 7px;
      background: var(--mm-green, #66dd95); color: #0e2a19; font-size: 10px; font-weight: 700; line-height: 14px; text-align: center; }
    /* The + menu: opens upward from the button, kept inside the panel by placeUp(). */
    .pmenu { position: fixed; z-index: 2147483000; top: 0; left: 0; width: 248px; padding: 6px; pointer-events: auto;
      background: #2a2c31; border: 1px solid var(--mm-border-strong, #45484e); border-radius: 12px; box-shadow: 0 14px 32px rgba(0,0,0,.55); }
    .pmenu h3 { margin: 2px 8px 2px; color: var(--mm-text-3, #8f939a); font-size: 11px; font-weight: 500; }
    .pmenu .opt { display: flex; align-items: center; justify-content: space-between; width: 100%; height: 30px; padding: 0 8px;
      border: 0; border-radius: 7px; background: transparent; color: var(--mm-text, #f2f3f5); font-size: 13px; text-align: left; cursor: pointer; }
    .pmenu .opt:hover, .pmenu .opt:focus-visible { background: var(--mm-surface-3, #34363c); }
    .pmenu .tick { color: var(--mm-green, #66dd95); visibility: hidden; }
    .pmenu .opt[aria-checked="true"] .tick { visibility: visible; }
    .pmenu .seg { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px; margin: 2px 4px 4px; padding: 2px;
      background: #1d1e21; border-radius: 8px; }
    .pmenu .seg button { height: 26px; padding: 0 2px; border: 0; border-radius: 6px; background: transparent;
      color: var(--mm-text-2, #c4c7cc); font-size: 11.5px; white-space: nowrap; cursor: pointer; }
    .pmenu .seg button[aria-checked="true"] { background: var(--mm-surface-3, #34363c); color: var(--mm-text, #f2f3f5); }
    .pmenu .sep { height: 1px; margin: 5px 2px; background: var(--mm-border, #34363b); }
    .pmenu .act { display: flex; align-items: center; gap: 10px; width: 100%; height: 32px; padding: 0 8px;
      border: 0; border-radius: 7px; background: transparent; color: var(--mm-text, #f2f3f5); font-size: 13px; text-align: left; cursor: pointer; }
    .pmenu .act:hover:not(:disabled), .pmenu .act:focus-visible { background: var(--mm-surface-3, #34363c); }
    .pmenu .act:disabled { color: var(--mm-text-3, #8f939a); cursor: default; }
    .pmenu .act svg { width: 16px; height: 16px; color: var(--mm-text-2, #c4c7cc); }
    .pmenu .act .k { margin-inline-start: auto; color: var(--mm-text-3, #8f939a); font-size: 11.5px; }
    @media (prefers-reduced-motion: reduce) { .add svg { transition: none; } }
    .tray { position: absolute; left: 0; right: 0; bottom: calc(100% + 6px); display: flex; align-items: center; gap: 6px;
      padding: 6px; border: 1px solid var(--mm-border-strong, #45484e); border-radius: 12px; background: var(--mm-surface-2, #2c2e33);
      pointer-events: auto; box-shadow: 0 6px 18px rgba(0,0,0,.35); }
    .thumb { position: relative; flex: none; width: 44px; height: 44px; border-radius: 8px; overflow: hidden; background: #000; }
    .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .thumb button { position: absolute; top: 2px; right: 2px; display: grid; place-items: center; width: 18px; height: 18px; padding: 0;
      border: 0; border-radius: 50%; background: rgba(0,0,0,.72); color: #fff; cursor: pointer; }
    .thumb button svg { width: 11px; height: 11px; }
    .note { flex: 1; min-width: 0; color: var(--mm-text-3, #8f939a); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .go { flex: none; height: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: var(--mm-green, #66dd95); color: #0e2a19;
      font-weight: 600; cursor: pointer; }
    .go:disabled { opacity: .45; cursor: default; }
  `;

  function takePending() {
    const out = pending;
    pending = [];
    attachNote = '';
    renderAttach();
    return out; // shown in the chat: their object URLs are released when it ends (closeAnswer)
  }

  // A picture file -> a JPEG no larger than IMAGE_SIDE on its long side (GIFs and small PNGs as is).
  async function toImage(file) {
    if (!/^image\//.test(file?.type || '')) return null;
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(1, IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
      const keep = scale === 1 && file.size < 1_500_000 && ['image/png', 'image/gif', 'image/webp', 'image/jpeg'].includes(file.type);
      let blob = file;
      if (!keep) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.88));
        if (!blob) return null;
      }
      const data = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(blob);
      });
      return { mediaType: blob.type || 'image/jpeg', data, url: URL.createObjectURL(blob), name: file.name || 'picture' };
    } finally {
      bitmap.close?.();
    }
  }

  async function addFiles(files) {
    const list = [...(files || [])].filter((f) => /^image\//.test(f?.type || ''));
    if (!list.length) { attachNote = 'Only pictures can be attached.'; renderAttach(); return 0; }
    let added = 0;
    for (const f of list) {
      if (pending.length >= MAX_IMAGES) { attachNote = `Up to ${MAX_IMAGES} pictures per question.`; break; }
      try {
        const im = await toImage(f);
        if (im) { pending.push(im); added += 1; }
      } catch { attachNote = 'That picture could not be read.'; }
    }
    if (added && pending.length < MAX_IMAGES) attachNote = '';
    renderAttach();
    return added;
  }

  function removeImage(i) {
    const [gone] = pending.splice(i, 1);
    if (gone) URL.revokeObjectURL(gone.url);
    attachNote = '';
    renderAttach();
  }

  function mountAttach(host) {
    if (host.shadowRoot || host.dataset.meetmemoMounted) return;
    host.dataset.meetmemoMounted = '1';
    const root = host.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = ATTACH_CSS;
    const input = el('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.hidden = true;
    input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
    // The + button and its menu (F25): the Claude tab's model and effort (aiModel / aiEffort, the
    // same choice Settings shows), then Attach pictures and Voice input. Model and
    // effort clicks keep the menu open (pick both); the actions close it first.
    const add = button('add', 'Model, pictures and voice');
    add.setAttribute('aria-haspopup', 'menu');
    add.setAttribute('aria-expanded', 'false');
    const count = el('span', 'n');
    add.append(svg(ICONS.plus, 2.2), count);
    const menu = el('div', 'pmenu');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Ask options');
    menu.hidden = true;
    const modelOpts = MODELS.map((m) => {
      const b = button('opt');
      b.setAttribute('role', 'menuitemradio');
      b.dataset.model = m.id;
      const tick = el('span', 'tick', '✓');
      tick.setAttribute('aria-hidden', 'true');
      b.append(el('span', '', m.name), tick);
      b.addEventListener('click', () => saveChoice({ model: m.id }));
      return b;
    });
    const seg = el('div', 'seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', 'Effort');
    const effortOpts = EFFORTS.map((e) => {
      const b = button('');
      b.textContent = e.name;
      b.setAttribute('role', 'radio');
      b.dataset.effort = e.id;
      b.addEventListener('click', () => saveChoice({ effort: e.id }));
      seg.append(b);
      return b;
    });
    // The bundle's mic button (mmMic) sits beside this host; it is null when the browser has no
    // speech recognition. The menu clicks it, so dictation keeps its own logic and notes.
    const micButton = () => host.parentElement?.querySelector('.mm-mic') || null;
    const act = (icon, onClick) => {
      const b = button('act');
      b.setAttribute('role', 'menuitem');
      const t = el('span');
      b.append(svg(icon, 1.8), t);
      b.addEventListener('click', () => { setOpen(false); onClick(); });
      return { b, t };
    };
    const pics = act(ICONS.image, () => input.click());
    const voice = act(ICONS.mic, () => micButton()?.click());
    menu.append(el('h3', '', 'Model'), ...modelOpts, el('h3', '', 'Effort'), seg, el('div', 'sep'), pics.b, voice.b);

    const onDown = (e) => {
      const path = e.composedPath();
      if (!path.includes(menu) && !path.includes(add)) setOpen(false);
    };
    const follow = () => { if (!add.isConnected) setOpen(false); else if (!menu.hidden) placeUp(menu, add, host); };
    function setOpen(open) {
      if (open === !menu.hidden) return;
      menu.hidden = !open;
      add.setAttribute('aria-expanded', String(open));
      if (open) {
        update();
        placeUp(menu, add, host);
        document.addEventListener('pointerdown', onDown, true);
        addEventListener('resize', follow);
        document.addEventListener('scroll', follow, true);
        (modelOpts.find((b) => b.dataset.model === choice.model) || modelOpts[0]).focus({ preventScroll: true });
      } else {
        document.removeEventListener('pointerdown', onDown, true);
        removeEventListener('resize', follow);
        document.removeEventListener('scroll', follow, true);
      }
    }
    add.addEventListener('click', () => setOpen(menu.hidden));
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); setOpen(false); add.focus(); }
    });
    const tray = el('div', 'tray');
    tray.setAttribute('aria-label', 'Attached pictures');
    const thumbs = el('div');
    thumbs.style.display = 'contents';
    const note = el('span', 'note');
    const go = button('go', 'Ask Claude about the attached pictures');
    go.textContent = 'Ask';
    go.addEventListener('click', () => {
      const box = document.getElementById('MeetMemo-ai-chat-input');
      const typed = box?.value || '';
      if (self.MEETMEMO_ASSIST.ask(typed) && box && typed) {
        // Clear the panel's input the way React expects (its state follows the input event).
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        set?.call(box, '');
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    tray.append(thumbs, note, go);
    root.append(style, input, add, menu, tray);
    function update() {
      count.hidden = !pending.length;
      count.textContent = String(pending.length);
      const label = `${modelName(choice.model)} · ${effortName(choice.effort)} effort. Model, pictures and voice`;
      add.title = label;
      add.setAttribute('aria-label', label);
      for (const b of modelOpts) b.setAttribute('aria-checked', String(b.dataset.model === choice.model));
      for (const b of effortOpts) b.setAttribute('aria-checked', String(b.dataset.effort === choice.effort));
      pics.b.disabled = pending.length >= MAX_IMAGES;
      pics.t.textContent = pending.length ? `Attach pictures (${pending.length}/${MAX_IMAGES})` : 'Attach pictures';
      const mic = micButton();
      voice.b.disabled = !mic;
      voice.t.textContent = !mic ? 'Voice input (not in this browser)' : mic.classList.contains('is-on') ? 'Stop voice input' : 'Voice input';
      tray.hidden = !pending.length && !attachNote;
      go.hidden = !pending.length;
      go.disabled = !!busy;
      note.textContent = attachNote || (pending.length ? 'Type a question, or just Ask' : '');
      thumbs.replaceChildren(...pending.map((p, i) => {
        const t = el('span', 'thumb');
        const img = el('img');
        img.src = p.url;
        img.alt = p.name;
        const x = button('', `Remove ${p.name}`);
        x.append(svg(ICONS.close, 2.6));
        x.addEventListener('click', () => removeImage(i));
        t.append(img, x);
        return t;
      }));
    }
    attachMounts.add({ host, update });
    update();
  }

  function renderAttach() {
    for (const m of [...quickMounts]) {
      if (!m.host.isConnected) { quickMounts.delete(m); continue; }
      m.update();
    }
    for (const m of [...shotMounts]) {
      if (!m.host.isConnected) { shotMounts.delete(m); continue; }
      m.update();
    }
    for (const m of [...attachMounts]) {
      if (!m.host.isConnected) { attachMounts.delete(m); continue; }
      m.update();
    }
  }

  // ---- shared-screen reading ----
  function screenText() {
    if (!screenOn) return 'Off. Claude only sees what you upload';
    const s = screenStatus?.status;
    if (s === 'added' || s === 'merged') return screenStatus.title ? `On · read "${screenStatus.title}"` : 'On · read the screen';
    if (s === 'hidden') return 'On · waits while this tab is in the background';
    if (s === 'no_permission') return 'Click the MeetMemo toolbar icon once to allow it in this tab';
    if (s === 'unsupported') return 'Not available: the MeetMemo server is out of date';
    if (s === 'unavailable') return "Not available: Claude isn't set up on the server";
    if (s === 'signed_out') return 'Sign in to MeetMemo to use it';
    if (s === 'error' || s === 'network') return 'On · will try again shortly';
    return 'On · reads slides, sheets and dashboards when they change';
  }

  async function setScreen(on) {
    screenOn = on;
    screenStatus = null;
    screenLoop();
    render();
    try {
      const prev = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
      await chrome.storage.local.set({ [PREFS_KEY]: { ...(prev && typeof prev === 'object' ? prev : {}), screenCapture: on } });
    } catch { /* extension reloaded */ }
  }

  function screenConnect() {
    if (screenPort || dead) return screenPort;
    try {
      screenPort = chrome.runtime.connect({ name: SCREEN_PORT });
    } catch {
      dead = true;
      return null;
    }
    screenPort.onMessage.addListener((msg) => {
      if (msg?.type !== 'status') return;
      const prev = screenStatus;
      // Keep the last reading's title while frames are skipped as unchanged.
      screenStatus = ['same', 'cached', 'similar', 'throttled', 'waiting'].includes(msg.status) && prev?.title
        ? { ...prev, at: msg.at } : msg;
      if (!prev || prev.status !== screenStatus.status || prev.title !== screenStatus.title) render();
    });
    screenPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      screenPort = null;
    });
    return screenPort;
  }

  // How often the screen is checked: the user's choice in Settings (seconds, one of SCREEN_INTERVALS),
  // else the build default. Never faster than 1 s.
  const SCREEN_INTERVALS = [3, 5, 10, 15, 30, 60];
  function screenInterval(p) {
    const sec = Number(p?.screenIntervalSec);
    if (SCREEN_INTERVALS.includes(sec)) return sec * 1000;
    return Math.max(1000, Number(self.MEETMEMO_CONFIG?.screenIntervalMs) || 3000);
  }

  // One tick every screenIntervalMs while the switch is on, the tab is visible, a meeting is
  // detected and capture is not paused. Cheap: one message; the worker does the work.
  function screenLoop() {
    clearInterval(screenTimer);
    screenTimer = null;
    if (!screenOn) {
      if (screenPort) { try { screenPort.disconnect(); } catch { /* gone */ } screenPort = null; }
      return;
    }
    const every = screenEveryMs || screenInterval(null);
    screenTimer = setInterval(() => {
      if (document.hidden || self.MEETMEMO_SYNC?.isPaused?.()) return;
      const meeting = self.MEETMEMO_SYNC?.currentMeeting?.();
      if (!meeting) return;
      const p = screenConnect();
      try { p?.postMessage({ type: 'tick', meeting }); } catch { screenPort = null; }
    }, every);
  }

  // ---- Screenshot button ----
  // The original capture (see SHOT_SEL): replies { success, screenshot: dataUrl | undefined }.
  // No data URL means the permission is missing (the background opened Options > Permissions).
  function requestShot() {
    return new Promise((resolve) => {
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => done({ success: false, error: 'timeout' }), 15_000);
      try {
        chrome.runtime.sendMessage({ type: SHOT_MESSAGE }, (r) => {
          const err = chrome.runtime.lastError;
          done(err ? { success: false, error: String(err.message || err) } : (r || { success: false }));
        });
      } catch (err) {
        done({ success: false, error: String(err?.message || err) });
      }
    });
  }

  // The panel floats over the shared screen: hide it while the frame is taken, so the screenshot
  // shows what the other side shares, not the panel. Returns the function that shows it again.
  function hidePanel() {
    const root = document.getElementById('MeetMemo-content-div');
    if (!root) return () => {};
    const prev = root.style.getPropertyValue('visibility');
    const prio = root.style.getPropertyPriority('visibility');
    root.style.setProperty('visibility', 'hidden', 'important');
    let back = false;
    return () => {
      if (back) return;
      back = true;
      if (prev) root.style.setProperty('visibility', prev, prio);
      else root.style.removeProperty('visibility');
    };
  }
  const painted = () => new Promise((r) => {
    if (typeof requestAnimationFrame !== 'function') { setTimeout(r, 50); return; }
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30)));
  });

  // Show the Claude tab with the Ask box focused, so the user can add a question and send.
  function showAsk() {
    const tab = [...document.querySelectorAll('button.mm-tab[role="tab"]')].find((b) => /Claude/.test(b.textContent || ''));
    if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
    let n = 0;
    const focus = () => {
      const box = document.getElementById('MeetMemo-ai-chat-input');
      if (box) { try { box.focus({ preventScroll: true }); } catch { /* gone */ } return; }
      if ((n += 1) < 10) setTimeout(focus, 50);
    };
    setTimeout(focus, 0);
  }

  const SHOT_NO_PERMISSION = 'Allow MeetMemo to take screenshots on the Permissions page that just opened, then press Screenshot again.';

  async function takeShot() {
    if (shotBusy) return;
    if (pending.length >= MAX_IMAGES) {
      attachNote = `Up to ${MAX_IMAGES} pictures per question.`;
      renderAttach();
      showAsk();
      return;
    }
    shotBusy = true;
    renderAttach();
    const show = hidePanel();
    let reply;
    try {
      await painted();
      reply = await requestShot();
    } catch {
      reply = { success: false };
    } finally {
      show(); // always: the panel never stays hidden
      shotBusy = false;
    }
    const dataUrl = reply?.success && typeof reply.screenshot === 'string' ? reply.screenshot : '';
    if (dataUrl.startsWith('data:image/') && pending.length < MAX_IMAGES) {
      try {
        const blob = await (await fetch(dataUrl)).blob();
        const file = new File([blob], `Screenshot ${clock(Date.now())}`, { type: blob.type || 'image/png' });
        const im = await toImage(file); // same downsizing as an attached picture (<= 1568 px)
        if (im) { pending.push(im); attachNote = ''; } else attachNote = 'The screenshot could not be read. Try again.';
      } catch {
        attachNote = 'The screenshot could not be read. Try again.';
      }
    } else if (reply?.success) {
      attachNote = SHOT_NO_PERMISSION;
    } else {
      attachNote = 'The screenshot could not be taken. Try again.';
    }
    renderAttach();
    showAsk();
  }

  function mountShot(host) {
    if (host.dataset.meetmemoMounted) return;
    host.dataset.meetmemoMounted = '1';
    const b = button('mm-shot', 'Screenshot the shared screen into Ask me anything (sent only when you press Send)');
    const n = el('span', 'mm-shot-n');
    b.append(svg(ICONS.camera, 1.9), n);
    b.addEventListener('click', (e) => { e.stopPropagation(); takeShot(); });
    host.append(b);
    const update = () => {
      b.disabled = shotBusy;
      b.setAttribute('aria-busy', String(shotBusy));
      n.hidden = !pending.length;
      n.textContent = String(pending.length);
    };
    shotMounts.add({ host, update });
    update();
  }

  // The panel's ⋯ menu (ui/panelMenu.js) shows this meeting's context items (F26): what the
  // Claude tab's controls row used to hold. It re-reads them when told something changed.
  function docsLabel() {
    const known = docs && typeof docs.active === 'number';
    return !known ? 'Meeting documents'
      : docs.active === 0 ? 'Add documents'
        : `Using ${docs.active} document${docs.active === 1 ? '' : 's'}`;
  }
  function behaviourSub() {
    const beh = docs?.behaviour;
    return beh?.enabled ? `On${beh.name ? `: ${beh.name}` : ': your instructions'}`
      : beh ? "Off: Claude's default"
        : 'Set how Claude speaks for you';
  }
  function menuItems() {
    refreshDocs().catch(() => {}); // throttled to once a minute
    return [
      { id: 'answers', label: 'All live answers', sub: 'Every answer in this call', icon: 'answers', external: true,
        onClick: () => self.MEETMEMO_SYNC?.openTranscript?.() },
      { id: 'documents', label: docsLabel(), sub: 'What Claude reads in this call', icon: 'documents', external: true,
        onClick: () => self.MEETMEMO_LINKS?.openPage('history', { meetingId: docs?.meetingId }) },
      { id: 'behaviour', label: 'AI behaviour', sub: behaviourSub(), icon: 'behaviour', external: true,
        onClick: () => self.MEETMEMO_LINKS?.openPage('behaviour') },
      { id: 'screen', label: 'Read the shared screen', sub: screenText(), icon: 'screen', checked: screenOn, external: false,
        onClick: () => setScreen(!screenOn) },
    ];
  }
  let menuSig = '';
  function notifyMenu() {
    const panel = document.getElementById('MeetMemo-content-div');
    if (panel && panel.hasAttribute('data-mm-screen') !== screenOn) panel.toggleAttribute('data-mm-screen', screenOn);
    const sig = `${docsLabel()}|${behaviourSub()}|${screenOn}|${screenText()}`;
    if (sig === menuSig) return;
    menuSig = sig;
    try { window.dispatchEvent(new Event('meetmemo-menu-changed')); } catch { /* no window */ }
  }

  // The Ask box says what it does while a chat is open.
  let askPlaceholder = null;
  function markInput() {
    const box = document.getElementById('MeetMemo-ai-chat-input');
    if (!box) return;
    const chatting = current?.action === 'ask' && !!meetingState()?.st.chat.length;
    if (chatting && box.placeholder !== 'Ask a follow-up') { askPlaceholder = box.placeholder; box.placeholder = 'Ask a follow-up'; }
    else if (!chatting && box.placeholder === 'Ask a follow-up') box.placeholder = askPlaceholder || 'Ask me anything...';
  }

  function render() {
    renderAttach();
    markInput();
    notifyMenu();
    for (const m of [...mounts]) {
      if (!m.host.isConnected) { mounts.delete(m); continue; }
      m.update();
    }
  }

  function mount(host) {
    if (host.shadowRoot || host.dataset.meetmemoMounted) return false;
    host.dataset.meetmemoMounted = '1';
    const root = host.attachShadow({ mode: 'open' });
    const style = el('style');
    style.textContent = (self.MeetMemoMarkdown?.css || '') + CSS;
    root.append(style);
    const ui = mountUi(root);
    mounts.add({ host, root, update: ui.update, reveal: ui.reveal });
    // A different meeting in this tab: show that meeting's last result, not the previous one's.
    const ctx = meetingState();
    if (!busy) current = ctx?.st.last || null;
    render();
    return true;
  }

  let scanTimer = null;
  function scan() {
    scanTimer = null;
    let mounted = false;
    for (const host of document.querySelectorAll(HOST_SEL)) mounted = mount(host) || mounted;
    for (const m of [...mounts]) if (!m.host.isConnected) mounts.delete(m);
    for (const host of document.querySelectorAll(ATTACH_SEL)) mountAttach(host);
    for (const host of document.querySelectorAll(QUICK_SEL)) mountQuick(host);
    for (const m of [...quickMounts]) if (!m.host.isConnected) quickMounts.delete(m);
    for (const host of document.querySelectorAll(SHOT_SEL)) mountShot(host);
    for (const m of [...shotMounts]) if (!m.host.isConnected) shotMounts.delete(m);
    for (const m of [...attachMounts]) if (!m.host.isConnected) attachMounts.delete(m);
    if (mounted) refreshDocs().catch(() => {});
    notifyMenu();
  }
  const schedule = () => { if (!scanTimer) scanTimer = setTimeout(scan, 120); };

  function start() {
    try {
      chrome.storage.local.get(PREFS_KEY).then((r) => { readChoice(r[PREFS_KEY]); render(); }, () => {});
      chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && PREFS_KEY in c) { readChoice(c[PREFS_KEY].newValue); render(); } });
    } catch { /* extension reloaded */ }
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
    try { window.addEventListener('meetmemo-close-alert', render); } catch { /* no window */ }
    // Documents uploaded on the Meetings page while this tab is open are picked up on return.
    document.addEventListener('visibilitychange', () => { if (!document.hidden && mounts.size) refreshDocs(true).catch(() => {}); });
    // A picture pasted into the "Ask me anything" box is attached to the question.
    document.addEventListener('paste', (e) => {
      if (e.target?.id !== 'MeetMemo-ai-chat-input') return;
      const files = [...(e.clipboardData?.files || [])].filter((f) => /^image\//.test(f.type));
      if (!files.length) return;
      e.preventDefault();
      addFiles(files);
    }, true);
    schedule();
  }

  // Returns false when the question was not taken (empty, or another answer is still running), so
  // the panel keeps the typed or spoken text in the input instead of clearing it.
  self.MEETMEMO_ASSIST = {
    menuItems,
    ask: (question) => {
      if (busy || (!String(question || '').trim() && !pending.length)) return false;
      ask(question);
      return true;
    },
    attach: (files) => addFiles(files),
    screenshot: () => takeShot(),
    close: closeAnswer,
  };

  if (document.documentElement) start();
  else document.addEventListener('readystatechange', start, { once: true });
})();
