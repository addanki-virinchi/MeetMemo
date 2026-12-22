// Claude tab assistant — content-script side (classic; loaded after sync/content.js and
// sync/claude-dock.js).
//
// The bundled panel's Claude tab renders an empty placeholder [data-meetmemo-assist] at the top of
// its scrolling area. React never touches the inside of that element, so this script mounts its
// own UI there in a shadow root and re-mounts whenever React re-creates it:
//
//   controls row             This Meeting ▾ · Using N documents · AI behaviour
//   Answer Client            answers the other side's latest question
//   Next Best Question       the best next question (prepared questions first, never a repeat)
//   Close the Conversation   a natural line that moves the call toward a next step
//
// The answer appears directly under the action that asked for it; the other actions shrink to a
// single line while an answer is shown. Each action has an up/down arrow (the same chevron as the
// widget's own collapse button) that folds it to its title and hides its answer; running the
// action unfolds it again. Requests go to the service worker
// (sync/assist-worker.js) over the "meetmemo-assist" port with this tab's newest caption lines;
// the worker adds the account's token, and the backend adds the uploaded context documents.
// The Cards switch is no longer in this row (F25): Cards are on by default, switched off for every
// meeting in Settings, and the Cards tab offers the per-meeting switch while Cards are off there.
//
// "Ask me anything" (the bundled panel's input, content.js) calls self.MEETMEMO_ASSIST.ask():
// the question is answered here, above the actions, instead of opening another page. Every
// answer has a close (X) button that returns the tab to the actions. The + button beside that
// input (mountAttach, F25) holds the model and effort, Attach pictures, Screenshot and Voice input.
(() => {
  const PORT_NAME = 'meetmemo-assist';
  const HOST_SEL = '[data-meetmemo-assist]';
  const MAX_PREVIOUS = 30;

  const ACTIONS = [
    {
      id: 'answer',
      label: 'Answer Client',
      hint: 'Craft a helpful, on-topic response to their latest question.',
      icon: '<path d="M20.5 11.5a8.5 8.5 0 0 1-12.3 7.6L3.5 20.5l1.4-4.4A8.5 8.5 0 1 1 20.5 11.5z"/><path d="m12.8 6.8-3.3 5h4l-2.3 4.4"/>',
      result: 'Say this',
    },
    {
      id: 'next',
      label: 'Next Best Question',
      hint: 'Keep the conversation moving with a relevant follow-up.',
      icon: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
      result: 'Ask this',
    },
    {
      id: 'close',
      label: 'Close the Conversation',
      hint: 'Wrap up with a proposal, next step, or clear decision.',
      icon: '<path d="M5 21V4"/><path d="M5 4h12l-2.5 4.5L17 13H5"/>',
      result: 'Say this to close',
    },
  ];
  const byId = Object.fromEntries(ACTIONS.map((a) => [a.id, a]));
  byId.ask = { id: 'ask', label: 'Ask', result: 'Answer' };

  // Model picker for Immediate AI (the Claude tab; shared with Ask Meet Memo through meetmemo_prefs
  // aiModel / aiEffort). Default Opus 5.5 at medium effort. The Cards tab has its own model and
  // effort (Settings: cardsModel / cardsEffort). Picked from the Ask box's + menu (F25).
  const PREFS_KEY = 'meetmemo_prefs';
  const MODELS = [
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
    { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
    { id: 'claude-opus-5-5', name: 'Opus 5.5' },
  ];
  // xhigh = "Extra high" (Claude API effort level above high; all three models accept it).
  const EFFORTS = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'Extra high' },
  ];
  const DEFAULT_MODEL = 'claude-opus-5-5';
  const DEFAULT_EFFORT = 'medium';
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

    /* ---- controls row (stays visible while the area scrolls) ---- */
    /* One compact row that never wraps: This Meeting ▾ · documents · AI behaviour. The model picker
       moved into the Ask box's + menu and the Cards switch into Settings (F25). Only the meeting
       label and the documents chip give up width. */
    :host { container-type: inline-size; }
    .bar { position: sticky; top: 0; z-index: 3; display: flex; flex-wrap: nowrap; align-items: center; gap: 6px;
      min-height: 36px; margin: 0 -2px; padding: 4px 2px; background: var(--bg); }
    .menuwrap { position: relative; display: flex; min-width: 0; }
    .scopewrap { flex: 0 1 auto; }
    .scope { display: flex; align-items: center; gap: 4px; min-width: 0; height: 28px; padding: 0 6px; border: 0; border-radius: 8px;
      background: none; color: var(--t1); font-weight: 600; font-size: 13.5px; white-space: nowrap; cursor: pointer; }
    .scope span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .scope:hover { background: var(--s2); }
    .scope .chev { color: var(--t2); }
    .scope.watching::after { content: ''; width: 6px; height: 6px; margin-left: 2px; border-radius: 50%; background: var(--g); flex: none; }
    .divider { width: 1px; height: 18px; background: var(--b2); flex: none; margin: 0; }
    .chip { display: flex; align-items: center; gap: 6px; min-width: 0; height: 28px; padding: 0 9px;
      border: 1px solid var(--b2); border-radius: 9px; background: var(--s2); color: var(--t1);
      font-size: 12px; white-space: nowrap; cursor: pointer; transition: background .12s, border-color .12s; }
    .chip:hover { background: var(--s3); }
    .chip span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .chip svg { width: 14px; height: 14px; color: var(--t2); }
    .docs { flex: 0 1 auto; min-width: 30px; }
    @container (max-width: 260px) { .docs { padding: 0 7px; } .docs span { display: none; } }
    /* AI behaviour instructions: icon-only chip, green while the user's instructions are on. */
    .beh { flex: none; justify-content: center; width: 28px; padding: 0; }
    .beh.on { border-color: var(--g); background: color-mix(in srgb, var(--g) 12%, var(--s2)); }
    .beh.on svg { color: var(--g); }
    .chev { width: 12px; height: 12px; color: var(--t3); transition: transform .12s; }
    [aria-expanded="true"] > .chev { transform: rotate(180deg); }
    /* Menus open to the right of their trigger; placeMenu() keeps them whole inside the panel. */
    .menu { position: fixed; z-index: 2147483000; top: 0; left: 0; width: max-content; min-width: 230px; max-width: 300px;
      padding: 6px; background: #2a2c31; border: 1px solid var(--b2); border-radius: 12px; box-shadow: 0 14px 32px rgba(0,0,0,.55); }
    .menu h3 { margin: 4px 8px; color: var(--t3); font-size: 11.5px; font-weight: 500; }
    .opt { display: grid; grid-template-columns: 1fr 16px; align-items: center; width: 100%; padding: 7px 8px;
      border: 0; border-radius: 8px; background: transparent; text-align: left; cursor: pointer; }
    .opt:hover, .opt:focus-visible { background: var(--s3); }
    .opt b { font-weight: 500; color: var(--t1); font-size: 13.5px; }
    .opt small { grid-column: 1; color: var(--t3); font-size: 12px; }
    .opt .tick { grid-column: 2; grid-row: 1 / span 2; color: var(--g); visibility: hidden; }
    .opt[aria-checked="true"] .tick { visibility: visible; }
    .sep { height: 1px; margin: 6px 2px; background: var(--b1); }

    /* ---- action cards ---- */
    .cards { display: grid; gap: 8px; padding: 2px 0 6px; }
    .card { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 60px; padding: 8px 12px;
      text-align: left; background: var(--s1); border: 1px solid var(--b2); border-radius: 14px; cursor: pointer;
      transition: background .12s, border-color .12s, min-height .15s, padding .15s; }
    .card:hover:not(:disabled) { background: #2b2d32; }
    .card:disabled { cursor: default; }
    .cards.busy .card:disabled:not([aria-busy="true"]) { opacity: .55; }
    .tile { display: grid; place-items: center; width: 42px; height: 42px; flex: none; border-radius: 11px;
      background: var(--s3); color: var(--t1); transition: width .15s, height .15s; }
    .tile svg { width: 20px; height: 20px; }
    .txt { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
    .txt b { font-size: 15px; font-weight: 600; color: var(--t1); line-height: 1.3; overflow-wrap: anywhere; }
    .txt small { font-size: 12.5px; color: var(--t2); line-height: 1.35; overflow-wrap: anywhere; }
    .state { display: grid; place-items: center; width: 26px; height: 26px; flex: none; border-radius: 50%; }
    .card.selected { background: linear-gradient(0deg, var(--g-tint), var(--g-tint)), var(--s1);
      border-color: var(--g-line); box-shadow: 0 0 0 1px var(--g-line) inset; }
    .card.selected .tile { background: rgba(102,221,149,.16); color: var(--g); }
    .state.ok { background: var(--g); color: #0e2a19; }
    .state.ok svg { width: 15px; height: 15px; }
    .spinner { width: 20px; height: 20px; border: 2.5px solid rgba(102,221,149,.25); border-top-color: var(--g);
      border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    /* Inactive actions shrink to one line while an answer is on screen. */
    .card.compact { min-height: 46px; padding: 6px 12px; gap: 12px; }
    .card.compact .tile { width: 32px; height: 32px; border-radius: 9px; }
    .card.compact .tile svg { width: 16px; height: 16px; }
    .card.compact small { display: none; }
    .card.compact b { font-size: 14px; }

    /* ---- per-action collapse arrow (same chevron as the widget header's collapse button) ---- */
    .head { position: relative; }
    .head .card { padding-inline-end: 48px; }
    .fold { position: absolute; top: 50%; right: 8px; z-index: 1; display: grid; place-items: center;
      width: 30px; height: 30px; padding: 0; transform: translateY(-50%); border: 0; border-radius: 8px;
      background: none; color: var(--t2); cursor: pointer; transition: background .12s, color .12s; }
    .fold:hover { background: var(--s3); color: var(--t1); }
    .fold svg { width: 18px; height: 18px; }
    .card.folded { min-height: 46px; padding-block: 6px; }
    .card.folded .tile { width: 32px; height: 32px; border-radius: 9px; }
    .card.folded .tile svg { width: 16px; height: 16px; }
    .card.folded small { display: none; }
    .card.folded b { font-size: 14px; }

    /* ---- the selected action and its answer ---- */
    .group { display: grid; gap: 6px; scroll-margin-top: 40px; }
    .group.open { padding: 0 0 6px; border-radius: 16px; background: #232428; }
    .group.open .card.selected { margin: 0; }
    /* While its answer is open, the action shrinks to one line too, so the answer gets the room (F25). */
    .group.open .card.selected { min-height: 46px; padding-block: 6px; }
    .group.open .card.selected .tile { width: 32px; height: 32px; border-radius: 9px; }
    .group.open .card.selected .tile svg { width: 16px; height: 16px; }
    .group.open .card.selected small { display: none; }
    .group.open .card.selected b { font-size: 14px; }
    .response { position: relative; margin: 0 6px; padding: 6px 10px 0; border-radius: 12px;
      background: var(--s1); border: 1px solid var(--b2); }
    .response::before { content: ''; position: absolute; top: -7px; left: 30px; width: 12px; height: 12px;
      background: var(--s1); border-left: 1px solid var(--b2); border-top: 1px solid var(--b2); transform: rotate(45deg); }
    .response.failed { border-color: rgba(255,138,122,.45); }
    /* Compact one-line header: ✦ Say this · 10:42 · Opus 5.5 · Medium  ×  (F25). */
    .label { display: flex; flex-wrap: nowrap; align-items: center; gap: 5px; min-height: 22px; margin: 0 0 2px;
      color: var(--t2); font-size: 12px; font-weight: 500; line-height: 1.2; }
    .label svg { width: 12px; height: 12px; color: var(--g); }
    .label > span { flex: none; white-space: nowrap; }
    .label time { flex: 1 1 auto; min-width: 0; color: var(--t3); font-size: 11px; font-weight: 400;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .x { display: grid; place-items: center; width: 22px; height: 22px; flex: none; margin: 0 -6px 0 0; padding: 0;
      border: 0; border-radius: 6px; background: none; color: var(--t3); cursor: pointer; }
    .x:hover { background: var(--s3); color: var(--t1); }
    .x svg { width: 13px; height: 13px; color: currentColor; }
    .askgroup { display: grid; gap: 6px; scroll-margin-top: 40px; padding: 6px 0; border-radius: 16px; background: #232428; }
    .askgroup .response::before { display: none; }
    .q.ask { font-style: normal; color: var(--t1); font-weight: 500; font-size: 13.5px; }
    .q { margin: 0 0 4px; color: var(--t2); font-size: 12.5px; font-style: italic; }
    .text { margin: 0; color: var(--t1); font-size: 15px; line-height: 1.55; overflow-wrap: anywhere; }
    .text.muted { color: var(--t2); font-size: 13.5px; }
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
    .foot { display: flex; align-items: stretch; margin: 6px -4px 0; border-top: 1px solid var(--b1); }
    .foot button { flex: 1; display: flex; align-items: center; justify-content: center; gap: 6px; height: 32px;
      border: 0; background: none; color: var(--t1); font-size: 13px; cursor: pointer; border-radius: 8px; }
    .foot button:hover:not(:disabled) { background: rgba(255,255,255,.05); }
    .foot button:disabled { color: var(--t3); cursor: default; }
    .foot button svg { width: 15px; height: 15px; color: var(--t2); }
    .foot .vr { width: 1px; margin: 8px 0; background: var(--b2); flex: none; }

    /* ---- expanded answer: the rest of the tab steps aside ---- */
    .wrap.expanded .bar, .wrap.expanded .card:not(.selected) { display: none; }
    .wrap.asking .card { display: none; }
    .wrap.expanded .text { font-size: 16px; line-height: 1.6; }

    @media (prefers-reduced-motion: reduce) {
      .skeleton i, .spinner, .text .caret { animation: none; }
      .card, .tile, .fold { transition: none; }
    }
  `;

  const ICONS = {
    chev: '<path d="m6 9 6 6 6-6"/>',
    up: '<path d="m6 15 6-6 6 6"/>',
    sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4"/>',
    doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    sparkle: '<path d="M12 2.5c.5 4.8 2.7 7 7.5 7.5-4.8.5-7 2.7-7.5 7.5-.5-4.8-2.7-7-7.5-7.5 4.8-.5 7-2.7 7.5-7.5z" fill="currentColor" stroke="none"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    copied: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    regen: '<path d="M20 11a8 8 0 0 0-14.7-4.3L4 8"/><path d="M4 3.5V8h4.5"/><path d="M4 13a8 8 0 0 0 14.7 4.3L20 16"/><path d="M20 20.5V16h-4.5"/>',
    expand: '<path d="M14 4h6v6"/><path d="m20 4-7 7"/><path d="M10 20H4v-6"/><path d="m4 20 7-7"/>',
    collapse: '<path d="M4 14h6v6"/><path d="m10 14-7 7"/><path d="M20 10h-6V4"/><path d="m14 10 7-7"/>',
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
  const chev = () => { const s = svg(ICONS.chev, 2.2); s.classList.add('chev'); return s; };
  // Ask answers mark transcript citations as [[cite:N]]; the widget shows plain text.
  const stripCites = (t) => String(t || '').replace(/\s?\[\[cite:\d+\]\]/g, '');
  const clock = (ts) => { try { return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };

  // ---- state (module-wide, so a re-mounted placeholder shows the same thing) ----
  const meetings = new Map(); // sessionId -> { previous: [{action, text}], last }
  let busy = null; // action id in flight
  let token = 0; // bumped when an answer is closed, so a late result does not reopen it
  let current = null; // { action, at, data } | { action, at, error } | { action, at, loading: true }
  let expanded = false; // the answer fills the tab
  const folded = new Set(); // action ids collapsed with their up/down arrow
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

  // Screenshot (F20): an item in the Ask box's + menu since 2026-12-22 (F25; it was a header button).
  // mountShot still fills any [data-meetmemo-shot] placeholder, but the bundle no longer renders one.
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
    if (!meetings.has(m.sessionId)) meetings.set(m.sessionId, { previous: [], last: null });
    return { meeting: m, st: meetings.get(m.sessionId) };
  }

  // ---- worker connection: one request/response per click ----
  let port = null;
  let dead = false;
  let seq = 0;
  const waiting = new Map(); // reqId -> resolve
  const progressFns = new Map(); // reqId -> streamed-text callback (ask only)
  function connect() {
    if (port || dead) return port;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      dead = true; // the extension was reloaded; this page needs a refresh
      return null;
    }
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'progress') { progressFns.get(msg.reqId)?.(msg.text); return; }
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

  // Keep the action that is answering, and its answer, in view.
  function reveal() { for (const m of mounts) m.reveal?.(); }

  async function run(action) {
    if (busy) return;
    folded.delete(action); // asking an action shows its answer
    const ctx = meetingState();
    if (!ctx) { current = { action, at: Date.now(), error: { code: 'no_meeting' } }; render(); reveal(); return; }
    busy = action;
    const mine = ++token;
    const asked = { model: choice.model, effort: choice.effort };
    current = { action, at: Date.now(), loading: true, ...asked };
    render();
    reveal();
    const r = await request({
      type: 'assist',
      action,
      meeting: ctx.meeting,
      lines: self.MEETMEMO_SYNC?.recentLines?.(600) || [],
      userName: self.MEETMEMO_SYNC?.userName?.() || undefined,
      previous: ctx.st.previous,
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
      current = { action, at: Date.now(), error: r.error || { code: 'failed' }, ...asked };
    }
    ctx.st.last = current;
    render();
    reveal();
  }

  // "Ask me anything": answered in the Claude tab, streamed as it is written. Follow-up
  // questions continue the same conversation (threadId) until the answer is closed.
  async function ask(question, images = takePending()) {
    const text = String(question || '').trim();
    if ((!text && !images.length) || busy) return false;
    const ctx = meetingState();
    if (!ctx) { current = { action: 'ask', question: text, images, at: Date.now(), error: { code: 'no_meeting' } }; render(); reveal(); return true; }
    busy = 'ask';
    const mine = ++token;
    const asked = { model: choice.model, effort: choice.effort, images };
    current = { action: 'ask', question: text, at: Date.now(), loading: true, partial: '', ...asked };
    expanded = false;
    render();
    reveal();
    try { await self.MEETMEMO_SYNC?.flush?.(); } catch { /* answer from what is saved */ }
    const pictures = images.map(({ mediaType, data }) => ({ mediaType, data }));
    const send = (threadId) => request({ type: 'ask', meeting: ctx.meeting, question: text, ...(pictures.length ? { images: pictures } : {}), ...(threadId ? { threadId } : {}) }, (partial) => {
      if (mine !== token || !current?.loading) return;
      current.partial = partial;
      render();
    });
    let r = await send(ctx.st.threadId);
    if (!r.ok && r.error?.code === 'thread_not_found') { ctx.st.threadId = null; r = await send(null); }
    if (mine !== token) { render(); return true; } // closed while answering
    busy = null;
    if (r.ok) {
      if (r.data.threadId) ctx.st.threadId = r.data.threadId;
      current = { action: 'ask', question: text, at: Date.now(), data: r.data, ...asked };
    } else {
      current = { action: 'ask', question: text, at: Date.now(), error: r.error || { code: 'failed' }, ...asked };
    }
    ctx.st.last = current;
    render();
    reveal();
    return true;
  }

  // The close (X) on an answer: back to the actions. A request still running is ignored.
  function closeAnswer() {
    token += 1;
    busy = null;
    current = null;
    expanded = false;
    const ctx = meetingState();
    if (ctx) { ctx.st.last = null; ctx.st.threadId = null; }
    render();
  }

  // The up/down arrow on an action: fold it to its title (and hide its answer), or unfold it.
  function toggleFold(action) {
    if (folded.has(action)) folded.delete(action);
    else {
      folded.add(action);
      if (current?.action === action) expanded = false; // nothing left to fill the tab with
    }
    render();
  }

  // ---- rendering ----

  // The nearest ancestor (outside this shadow root) that clips or scrolls, so a menu can stay inside it.
  function clipBox(host) {
    const view = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    let box = { ...view };
    for (let n = host.parentElement; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (/(auto|scroll|hidden|clip)/.test(`${cs.overflowX} ${cs.overflowY}`)) {
        const r = n.getBoundingClientRect();
        box = { left: Math.max(view.left, r.left), top: Math.max(view.top, r.top), right: Math.min(view.right, r.right), bottom: Math.min(view.bottom, r.bottom) };
        break;
      }
    }
    // Never wider than the assistant itself.
    const h = host.getBoundingClientRect();
    return { ...box, left: Math.max(box.left, h.left), right: Math.min(box.right, h.right) };
  }

  // Menus are placed with position: fixed just under their trigger, opening to the right, so no
  // scrolling or clipping box inside the panel can cut them off or push them down. If an ancestor
  // has a transform, `fixed` is measured from it instead of the viewport: the first measurement
  // finds that offset and the placement corrects for it. Horizontally the menu stays inside the
  // assistant (moved left only as far as needed); a short window makes it scroll inside.
  const EDGE = 6;
  function placeMenu(menu, trigger) {
    Object.assign(menu.style, { position: 'fixed', left: '0px', top: '0px', right: 'auto', maxWidth: '', minWidth: '', maxHeight: '', overflowY: '' });
    const host = menu.getRootNode?.()?.host;
    if (!host?.getBoundingClientRect || !trigger?.getBoundingClientRect) return;
    const origin = menu.getBoundingClientRect(); // where (0, 0) really is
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
    const bottom = (transformed ? clipBox(host).bottom : innerHeight) - EDGE;
    if (r.height > bottom - y) { menu.style.maxHeight = `${Math.max(140, Math.floor(bottom - y))}px`; menu.style.overflowY = 'auto'; }
    menu.style.left = `${Math.round(x - origin.left)}px`;
    menu.style.top = `${Math.round(y - origin.top)}px`;
  }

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

  // A small drop-down anchored to a trigger button; closes on Escape or any click outside.
  function dropdown(trigger, menu, onOpen) {
    const wrap = el('div', 'menuwrap');
    menu.classList.add('menu');
    menu.hidden = true;
    trigger.setAttribute('aria-haspopup', 'true');
    trigger.setAttribute('aria-expanded', 'false');
    const setOpen = (open) => {
      menu.hidden = !open;
      trigger.setAttribute('aria-expanded', String(open));
      if (open) { placeMenu(menu, trigger); onOpen?.(); }
    };
    // Follow the trigger while the page or the panel scrolls or resizes.
    const follow = () => { if (!menu.hidden && trigger.isConnected) placeMenu(menu, trigger); };
    addEventListener('resize', follow);
    document.addEventListener('scroll', follow, true);
    trigger.addEventListener('click', () => setOpen(menu.hidden));
    wrap.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); setOpen(false); trigger.focus(); }
    });
    // composedPath sees through the shadow root.
    document.addEventListener('pointerdown', (e) => {
      if (!menu.hidden && !e.composedPath().includes(wrap)) setOpen(false);
    }, true);
    wrap.append(trigger, menu);
    return { wrap, close: () => setOpen(false) };
  }

  function mountUi(root) {
    const wrap = el('section', 'wrap');
    wrap.setAttribute('aria-label', 'Claude meeting assistant');

    // ---- controls row ----
    const bar = el('div', 'bar');

    const scopeBtn = button('scope');
    scopeBtn.title = 'This meeting: answers use its transcript and your documents';
    scopeBtn.append(el('span', '', 'This Meeting'), chev());
    const scopeMenu = el('div');
    scopeMenu.setAttribute('role', 'menu');
    const scopeItem = (title, hint, onClick) => {
      const b = button('opt');
      b.setAttribute('role', 'menuitem');
      b.append(el('b', '', title), el('small', '', hint));
      b.addEventListener('click', () => { scope.close(); onClick(); });
      return b;
    };
    scopeMenu.append(
      el('h3', '', 'This meeting'),
      scopeItem('All live answers', 'Every question Claude answered in this call', () => self.MEETMEMO_SYNC?.openTranscript?.()),
      scopeItem('Meeting documents', 'Upload or manage what Claude reads', () => self.MEETMEMO_LINKS?.openPage('history', { meetingId: docs?.meetingId })),
      scopeItem('AI behaviour', 'Set how Claude speaks and responds for you', () => self.MEETMEMO_LINKS?.openPage('behaviour')),
    );
    // Shared-screen reading: a switch (menuitemcheckbox) with its current state underneath.
    const screenItem = button('opt');
    screenItem.setAttribute('role', 'menuitemcheckbox');
    const screenTick = el('span', 'tick', '✓');
    screenTick.setAttribute('aria-hidden', 'true');
    const screenHint = el('small');
    screenItem.append(el('b', '', 'Read the shared screen'), screenTick, screenHint);
    screenItem.addEventListener('click', () => { scope.close(); setScreen(!screenOn); });
    scopeMenu.append(el('div', 'sep'), screenItem);
    const scope = dropdown(scopeBtn, scopeMenu);

    const docsBtn = button('chip docs');
    docsBtn.title = 'Upload or manage the documents and screenshots Claude and Cards use in this meeting (Meetings page)';
    const docsText = el('span');
    docsBtn.append(svg(ICONS.doc, 1.8), docsText);
    docsBtn.addEventListener('click', () => self.MEETMEMO_LINKS?.openPage('history', { meetingId: docs?.meetingId }));

    const behBtn = button('chip beh');
    behBtn.append(svg(ICONS.sliders, 1.8));
    behBtn.addEventListener('click', () => self.MEETMEMO_LINKS?.openPage('behaviour'));

    // The model and effort picker is in the Ask box's + menu (mountAttach), and the Cards switch is
    // in Settings (F25), so this row keeps only what is about the meeting's context.
    scope.wrap.classList.add('scopewrap');
    bar.append(scope.wrap, el('span', 'divider'), docsBtn, behBtn);

    // ---- actions, with the answer under the selected one ----
    const cards = el('div', 'cards');
    const groups = ACTIONS.map((a) => {
      const group = el('div', 'group');
      const card = button('card');
      card.dataset.action = a.id;
      card.title = a.hint;
      const tile = el('span', 'tile');
      tile.append(svg(a.icon, 1.9));
      const txt = el('span', 'txt');
      txt.append(el('b', '', a.label), el('small', '', a.hint));
      const state = el('span', 'state');
      card.append(tile, txt, state);
      card.addEventListener('click', () => run(a.id));
      const fold = button('fold');
      fold.addEventListener('click', () => toggleFold(a.id));
      const head = el('div', 'head');
      head.append(card, fold);
      group.append(head);
      cards.append(group);
      return { id: a.id, label: a.label, group, card, state, fold };
    });

    const response = el('div', 'response');
    response.setAttribute('aria-live', 'polite');
    const label = el('p', 'label');
    const labelText = el('span', '', 'Answer');
    const labelTime = el('time');
    const closeBtn = button('x', 'Close this answer');
    closeBtn.append(svg(ICONS.close, 2.2));
    closeBtn.addEventListener('click', closeAnswer);
    label.append(svg(ICONS.sparkle), labelText, labelTime, closeBtn);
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
      if (current.action === 'ask') ask(current.question, current.images || []);
      else run(current.action);
    });
    const signIn = button('', 'Sign in to MeetMemo');
    signIn.append(el('span', '', 'Sign in'));
    signIn.addEventListener('click', () => self.MEETMEMO_LINKS?.signIn('claude-switch'));
    const expand = button('');
    const expandIcon = el('span');
    const expandText = el('span');
    expand.append(expandIcon, expandText);
    expand.addEventListener('click', () => { expanded = !expanded; render(); reveal(); });
    const vr = () => el('span', 'vr');
    const vr1 = vr();
    const vr2 = vr();
    foot.append(copy, vr1, again, signIn, vr2, expand);
    response.append(label, thinking, skeleton, q, text, calcBox, note, error, foot);

    const askGroup = el('div', 'askgroup');
    askGroup.hidden = true;
    cards.prepend(askGroup);
    wrap.append(bar, cards);
    root.append(wrap);

    let revealAt = 0;
    function doReveal() {
      const g = current?.action === 'ask' ? { group: askGroup } : groups.find((x) => x.id === current?.action);
      if (!g || !g.group.isConnected) return;
      // Bring the action's top (and as much of the answer as fits) into view, below the sticky bar.
      const now = Date.now();
      const smooth = now - revealAt > 400 && !matchMedia('(prefers-reduced-motion: reduce)').matches;
      revealAt = now;
      requestAnimationFrame(() => g.group.scrollIntoView({ block: 'nearest', behavior: smooth ? 'smooth' : 'auto' }));
    }

    function update() {
      const known = docs && typeof docs.active === 'number';
      docsText.textContent = !known ? 'Documents'
        : docs.active === 0 ? 'Add documents'
          : `Using ${docs.active} document${docs.active === 1 ? '' : 's'}`;
      const beh = docs?.behaviour;
      behBtn.classList.toggle('on', !!beh?.enabled);
      const behText = beh?.enabled
        ? `AI behaviour: Claude follows your instructions${beh.name ? ` (${beh.name})` : ''}. Click to change them.`
        : beh ? 'AI behaviour: your instructions are switched off, so Claude uses its default. Click to change.'
          : 'AI behaviour: default. Click to tell Claude how to speak and respond for you.';
      behBtn.title = behText;
      behBtn.setAttribute('aria-label', behText);

      screenItem.setAttribute('aria-checked', String(screenOn));
      screenHint.textContent = screenText();
      scopeBtn.classList.toggle('watching', screenOn);

      const open = !!current;
      if (!open) expanded = false;
      const asking = open && current.action === 'ask';
      wrap.classList.toggle('expanded', open && expanded);
      wrap.classList.toggle('asking', asking);
      askGroup.hidden = !asking;
      if (asking && response.parentNode !== askGroup) askGroup.append(response);
      cards.classList.toggle('busy', !!busy);
      for (const g of groups) {
        const selected = open && current.action === g.id;
        const loading = selected && !!current.loading;
        g.card.disabled = !!busy && !loading;
        g.card.setAttribute('aria-busy', String(busy === g.id));
        g.card.setAttribute('aria-pressed', String(selected));
        g.card.classList.toggle('selected', selected);
        const isFolded = folded.has(g.id);
        g.card.classList.toggle('compact', open && !selected);
        g.card.classList.toggle('folded', isFolded);
        g.group.classList.toggle('open', selected && !isFolded);
        g.fold.replaceChildren(svg(isFolded ? ICONS.chev : ICONS.up, 2.4));
        const foldLabel = `${isFolded ? 'Expand' : 'Collapse'} ${g.label}`;
        g.fold.title = foldLabel;
        g.fold.setAttribute('aria-label', foldLabel);
        g.fold.setAttribute('aria-expanded', String(!isFolded));
        const ok = selected && !loading && !current.error;
        g.state.classList.toggle('ok', ok);
        g.state.replaceChildren(...(loading ? [el('span', 'spinner')] : ok ? [svg(ICONS.check, 2.6)] : []));
        if (selected && response.parentNode !== g.group) g.group.append(response);
      }
      response.hidden = !open || (!asking && folded.has(current.action));
      wrap.classList.toggle('expanded', open && expanded && !response.hidden);
      if (!open) return;

      const d = current.data;
      const err = current.error;
      const loading = !!current.loading;
      response.classList.toggle('failed', !!err);
      labelText.textContent = err ? 'Claude couldn’t answer' : byId[current.action].result;
      thinking.textContent = current.action === 'ask' ? 'Claude is reading the transcript…' : 'Claude is reading the conversation…';
      // Which model and effort produced this result, so answers can be compared.
      const usedModel = current.data?.model || current.model;
      const usedEffort = current.data?.effort || current.effort;
      labelTime.textContent = [clock(current.at), usedModel && modelName(usedModel), usedEffort && effortName(usedEffort)].filter(Boolean).join(' · ');
      const partial = loading && current.action === 'ask' && current.partial ? stripCites(current.partial) : '';
      thinking.hidden = !loading || !!partial;
      skeleton.hidden = !loading || !!partial;

      const noQuestion = d && current.action === 'answer' && d.found === false;
      const isAsk = current.action === 'ask';
      q.classList.toggle('ask', isAsk);
      const pics = isAsk ? (current.images || []).length : 0;
      q.hidden = isAsk ? !current.question && !pics : !(d && current.action === 'answer' && d.found !== false && d.question);
      q.textContent = q.hidden ? '' : isAsk
        ? [current.question || 'About the attached picture', pics ? `${pics} picture${pics === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ')
        : `“${d.question}”`;
      const shown = d ? (isAsk ? stripCites(d.text) : d.text) : partial;
      text.hidden = !shown;
      shownText = shown || '';
      const streaming = !!partial;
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
      if (d && current.action === 'next' && d.why) note.append(el('b', '', 'Why: '), d.why);
      if (d && current.action === 'next' && d.covered?.length) {
        if (note.childNodes.length) note.append(el('br'));
        note.append(el('b', '', 'Covered: '), d.covered.join(', '));
      }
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
      errorText.textContent = err ? (err.code === 'reload' ? 'MeetMemo was updated. Refresh this page to use Claude.' : ERRORS[err.code] || err.message || 'Something went wrong. Try again.') : '';

      foot.hidden = loading;
      const canCopy = !!d && !noQuestion;
      copy.hidden = !canCopy;
      vr1.hidden = !canCopy;
      again.hidden = !!(err && ['signed_out', 'reload', 'route_not_found', 'ai_unavailable'].includes(err.code));
      againText.textContent = err ? 'Try again' : 'Regenerate';
      signIn.hidden = !(err && err.code === 'signed_out');
      expand.hidden = !d;
      vr2.hidden = expand.hidden || (again.hidden && signIn.hidden && copy.hidden);
      expandIcon.replaceChildren(svg(expanded ? ICONS.collapse : ICONS.expand, 1.8));
      expandText.textContent = expanded ? 'Collapse' : 'Expand';
      expand.title = expanded ? 'Show all actions again' : 'Give the answer the whole tab';
      expand.setAttribute('aria-pressed', String(expanded));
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
    // The object URLs stay valid until the next attach; the answer only needs the count.
    setTimeout(() => { for (const p of out) URL.revokeObjectURL(p.url); }, 0);
    return out;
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
    // same choice Settings shows), then Attach pictures, Screenshot and Voice input. Model and
    // effort clicks keep the menu open (pick both); the actions close it first.
    const add = button('add', 'Model, pictures, screenshot and voice');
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
    const shot = act(ICONS.camera, () => takeShot());
    const voice = act(ICONS.mic, () => micButton()?.click());
    shot.b.title = 'Screenshot the shared screen into your question (sent only when you press Send)';
    menu.append(el('h3', '', 'Model'), ...modelOpts, el('h3', '', 'Effort'), seg, el('div', 'sep'), pics.b, shot.b, voice.b);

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
      const label = `${modelName(choice.model)} · ${effortName(choice.effort)} effort. Model, pictures, screenshot and voice`;
      add.title = label;
      add.setAttribute('aria-label', label);
      for (const b of modelOpts) b.setAttribute('aria-checked', String(b.dataset.model === choice.model));
      for (const b of effortOpts) b.setAttribute('aria-checked', String(b.dataset.effort === choice.effort));
      pics.b.disabled = pending.length >= MAX_IMAGES;
      pics.t.textContent = pending.length ? `Attach pictures (${pending.length}/${MAX_IMAGES})` : 'Attach pictures';
      shot.b.disabled = shotBusy;
      shot.t.textContent = 'Screenshot shared screen';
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

  function render() {
    renderAttach();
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
    ui.update();
    return true;
  }

  let scanTimer = null;
  function scan() {
    scanTimer = null;
    let mounted = false;
    for (const host of document.querySelectorAll(HOST_SEL)) mounted = mount(host) || mounted;
    for (const m of [...mounts]) if (!m.host.isConnected) mounts.delete(m);
    for (const host of document.querySelectorAll(ATTACH_SEL)) mountAttach(host);
    for (const host of document.querySelectorAll(SHOT_SEL)) mountShot(host);
    for (const m of [...shotMounts]) if (!m.host.isConnected) shotMounts.delete(m);
    for (const m of [...attachMounts]) if (!m.host.isConnected) attachMounts.delete(m);
    if (mounted) refreshDocs().catch(() => {});
  }
  const schedule = () => { if (!scanTimer) scanTimer = setTimeout(scan, 120); };

  function start() {
    try {
      chrome.storage.local.get(PREFS_KEY).then((r) => { readChoice(r[PREFS_KEY]); render(); }, () => {});
      chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && PREFS_KEY in c) { readChoice(c[PREFS_KEY].newValue); render(); } });
    } catch { /* extension reloaded */ }
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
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
