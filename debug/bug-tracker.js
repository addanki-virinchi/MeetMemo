// MeetMemo internal bug tracker — capture + store (V1 debugging / testing tool).
//
// NOT a user feature: nothing in the extension links to the tracker page (debug/bugs.html) and it is
// not web-accessible, so only someone who types its chrome-extension:// URL sees it. Everything stays
// in chrome.storage.local of this browser; nothing is sent to the backend or anywhere else.
//
// Classic script, loaded in three kinds of context:
//   service worker   importScripts (service-worker.js, before the bundled background.js). Owns the
//                    store: it is the only writer of the bug list, so concurrent reports never race.
//   meeting tabs     first content script (manifest.json). Reports go to the worker by message.
//   extension pages  <script> in transcript/history/settings/auth.html. Reports go to the worker.
//
// What is captured automatically, in each context:
//   - uncaught errors and unhandled promise rejections (in meeting tabs only those whose stack points
//     at this extension's files, never the meeting site's own errors);
//   - console.error, and console.warn lines tagged "[MeetMemo …]" (the codebase's failure logs).
// Plus explicit MeetMemoBugs.report({...}) calls at failure points that only show an error in the UI
// (Claude answers, assist actions, document uploads).
//
// Repeats of the same error (same feature + platform + message, numbers and ids ignored) add an
// occurrence to the existing bug instead of a new one; a repeat of a bug marked Fixed / Resolved
// reopens it as New and records the regression. Tokens are redacted before anything is stored.
//
// Build switch: meetmemo.config.js `internalBugTracker`. When false the worker stores nothing,
// tells meeting tabs to stop capturing (they restore the original console), and the page says so.
(() => {
  if (self.MeetMemoBugs) return; // two content-script groups can load this into the same world

  const KEY = 'meetmemo_bugs'; // chrome.storage.local: { seq, bugs: [...] }
  const ENABLED_KEY = 'meetmemo_bugs_enabled'; // mirror of the build switch, for meeting tabs
  const MESSAGE = 'meetmemo-bug'; // runtime message: a report from a tab or page
  const PORT_NAME = 'meetmemo-bugs'; // the tracker page's edit channel
  const MAX_BUGS = 500;
  const MAX_ERROR = 4000;
  const MAX_LOGS = 16000;
  const MAX_NOTES = 8000;
  const MAX_RECENT_LOG = 40; // console lines kept per context for diagnostics
  const MAX_REPORTS_PER_MIN = 30; // per context: an error loop cannot flood storage

  const STATUSES = ['New', 'Under Investigation', 'Fixed', 'Resolved'];
  const PLATFORMS = {
    googlemeet: 'Google Meet',
    zoom: 'Zoom',
    msteams: 'Microsoft Teams',
    upwork: 'Upwork',
    extension: 'Extension (no meeting)',
    other: 'Other',
  };
  const FEATURES = {
    transcription: 'Live transcription',
    saving: 'Transcript saving',
    ai: 'AI responses',
    document: 'Document processing',
    detection: 'Meeting detection',
    widget: 'In-meeting panel / draggable widget',
    auth: 'Sign-in & account',
    viewer: 'Transcript viewer & history',
    other: 'Other',
  };
  // First match wins; tested against "<hint> <source files in the stack> <message>".
  const RULES = [
    ['document', /context-?docs?|uploadContextDoc|readDocument|docText\.js|meeting documents?/i],
    ['widget', /claude-dock|overlay|\bdrag|widget/i], // before 'ai': the dock's file name says Claude
    ['ai', /\[MeetMemo live\]|live-worker|live-detect|assist-(?:worker|dock)|askPanel|livePanel|\/ai\/|\bClaude\b|\bai_[a-z_]+/i],
    ['detection', /platforms\.js|sync\/upwork(?:-worker)?\.js|meeting-id|meetingCode|meeting detection/i],
    ['transcription', /\.inline\.js|rtcinjector|upwork-captions|caption/i],
    ['saving', /\[MeetMemo sync\]|sync\/worker\.js|sync\/content\.js|segments?\b/i],
    ['widget', /(?:^|[^c]\/|\s)content\.js|content\.css/i], // the bundled in-meeting panel
    ['auth', /extension-auth|\bauth\.js|sign.?in|signed_out|account_changed|idToken|unauthenticated/i],
    ['viewer', /transcript\.js|history\.js|\/ui\/|export/i],
  ];

  const classify = (text) => (RULES.find(([, re]) => re.test(String(text || ''))) || ['other'])[0];

  // Removes credentials that can appear in error messages or logged request details.
  function redact(text) {
    return String(text ?? '')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [redacted]')
      .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, '[jwt redacted]')
      .replace(/((?:id|refresh|access)_?token|api_?key|password|secret)(["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1$2[redacted]');
  }

  // Same problem regardless of ids, counts, timestamps or URLs inside the message.
  function normalize(text) {
    return String(text || '').toLowerCase()
      .replace(/https?:\/\/\S+/g, '<url>')
      .replace(/[0-9a-f]{8,}|[0-9a-f-]{20,}|\d+/g, '#')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
  }

  const clip = (v, max) => redact(v).slice(0, max);

  // ------------------------------------------------------------------ store (worker only)

  function createBugStore({ storage, now = () => Date.now() }) {
    let chain = Promise.resolve();
    // Serializes every read-modify-write of the bug list in this (only) writer context.
    const mutate = (fn) => { const run = chain.then(fn, fn); chain = run.then(() => {}, () => {}); return run; };
    const load = async () => {
      const db = (await storage.get(KEY))[KEY];
      return db && Array.isArray(db.bugs) ? db : { seq: 0, bugs: [] };
    };
    const save = (db) => storage.set({ [KEY]: db });
    const bugId = (n) => `MM-${String(n).padStart(4, '0')}`;

    function clean(input = {}) {
      const source = input.source === 'manual' ? 'manual' : 'auto';
      const error = clip(input.error, MAX_ERROR);
      const description = clip(input.description, 500) || error.split('\n')[0].slice(0, 200) || 'No description';
      // Not from the logs: their recent-console section mentions whatever else happened lately.
      const feature = FEATURES[input.feature] ? input.feature : classify(`${input.hint || ''} ${error}`);
      const platform = PLATFORMS[input.platform] ? input.platform : 'other';
      const t = Number(input.occurredAt);
      const c = input.context || {};
      return {
        source,
        platform,
        feature,
        description,
        error,
        logs: clip(input.logs, MAX_LOGS),
        notes: clip(input.notes, MAX_NOTES),
        status: STATUSES.includes(input.status) ? input.status : 'New',
        occurredAt: Number.isFinite(t) && t > 0 && t <= now() + 60_000 ? t : now(),
        context: {
          where: clip(c.where, 60),
          url: clip(c.url, 300),
          version: clip(c.version, 40),
          userAgent: clip(c.userAgent, 300),
        },
        signature: `${feature}|${platform}|${normalize(error || description)}`,
      };
    }

    function evict(db) {
      while (db.bugs.length > MAX_BUGS) {
        // Oldest resolved first, then oldest by last occurrence.
        const done = db.bugs.filter((b) => b.status === 'Resolved');
        const pool = done.length ? done : db.bugs;
        const oldest = pool.reduce((a, b) => (b.lastSeenAt < a.lastSeenAt ? b : a));
        db.bugs.splice(db.bugs.indexOf(oldest), 1);
      }
    }

    function add(input) {
      return mutate(async () => {
        const db = await load();
        const b = clean(input);
        const t = now();
        if (b.source === 'auto') {
          const same = db.bugs.find((x) => x.signature === b.signature);
          if (same) {
            same.occurrences = (same.occurrences || 1) + 1;
            same.lastSeenAt = Math.max(same.lastSeenAt || 0, b.occurredAt);
            same.recentOccurrences = [b.occurredAt, ...(same.recentOccurrences || [])].slice(0, 20);
            if (b.logs) same.logs = b.logs; // the latest diagnostics are the most useful
            if (b.context.url) same.context = b.context;
            if (same.status === 'Fixed' || same.status === 'Resolved') {
              same.regressions = (same.regressions || 0) + 1;
              same.history.push({ at: t, status: 'New', note: `Happened again after being marked ${same.status}` });
              same.status = 'New';
            }
            await save(db);
            return { bug: same, duplicate: true };
          }
        }
        db.seq += 1;
        const { occurredAt, ...rest } = b;
        const bug = {
          id: bugId(db.seq),
          ...rest,
          createdAt: occurredAt,
          lastSeenAt: occurredAt,
          occurrences: 1,
          recentOccurrences: [occurredAt],
          regressions: 0,
          history: [{ at: t, status: b.status, note: b.source === 'manual' ? 'Reported manually' : 'Captured automatically' }],
        };
        db.bugs.push(bug);
        evict(db);
        await save(db);
        return { bug, duplicate: false };
      });
    }

    const EDITABLE = ['status', 'notes', 'feature', 'platform', 'description', 'error', 'logs'];
    function update(id, patch = {}) {
      return mutate(async () => {
        const db = await load();
        const bug = db.bugs.find((b) => b.id === id);
        if (!bug) throw Object.assign(new Error(`No bug ${id}`), { code: 'not_found' });
        const prevStatus = bug.status;
        for (const k of EDITABLE) {
          if (!(k in patch)) continue;
          const v = patch[k];
          if (k === 'status') { if (STATUSES.includes(v)) bug.status = v; }
          else if (k === 'feature') { if (FEATURES[v]) bug.feature = v; }
          else if (k === 'platform') { if (PLATFORMS[v]) bug.platform = v; }
          else bug[k] = clip(v, k === 'logs' ? MAX_LOGS : k === 'notes' ? MAX_NOTES : k === 'error' ? MAX_ERROR : 500);
        }
        if (bug.status !== prevStatus) bug.history.push({ at: now(), status: bug.status, note: `Status: ${prevStatus} → ${bug.status}` });
        bug.updatedAt = now();
        await save(db);
        return bug;
      });
    }

    function remove(ids) {
      const set = new Set([].concat(ids));
      return mutate(async () => {
        const db = await load();
        const before = db.bugs.length;
        db.bugs = db.bugs.filter((b) => !set.has(b.id));
        await save(db);
        return before - db.bugs.length;
      });
    }

    // Merges a JSON export from another browser. Bugs already here (same id and creation time, or
    // the same automatic signature) are skipped; the rest get new ids and keep their original id.
    function importBugs(list) {
      return mutate(async () => {
        const db = await load();
        let added = 0;
        for (const raw of Array.isArray(list) ? list.slice(0, MAX_BUGS) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const dup = db.bugs.some((b) => (b.id === raw.id && b.createdAt === raw.createdAt)
            || (raw.source !== 'manual' && raw.signature && b.signature === raw.signature));
          if (dup) continue;
          const b = clean({ ...raw, occurredAt: raw.createdAt });
          db.seq += 1;
          const { occurredAt, ...rest } = b;
          const first = Number(raw.createdAt) || occurredAt;
          db.bugs.push({
            id: bugId(db.seq),
            ...rest,
            importedFrom: clip(raw.id, 40),
            createdAt: first,
            lastSeenAt: Number(raw.lastSeenAt) || first,
            occurrences: Math.max(1, Math.floor(Number(raw.occurrences) || 1)),
            recentOccurrences: Array.isArray(raw.recentOccurrences) ? raw.recentOccurrences.filter(Number.isFinite).slice(0, 20) : [first],
            regressions: Math.max(0, Math.floor(Number(raw.regressions) || 0)),
            history: [...(Array.isArray(raw.history) ? raw.history.slice(-50) : []), { at: now(), status: b.status, note: `Imported (was ${clip(raw.id, 40) || 'unnumbered'})` }],
          });
          added += 1;
        }
        evict(db);
        await save(db);
        return added;
      });
    }

    // Keeps the counter, so a cleared id is never handed out again.
    const clear = () => mutate(async () => { const db = await load(); await save({ seq: db.seq, bugs: [] }); return true; });
    const list = () => load().then((db) => db.bugs);

    return { add, update, remove, clear, importBugs, list };
  }

  // ------------------------------------------------------------------ capture (every context)

  const api = {
    KEY, ENABLED_KEY, PORT_NAME, STATUSES, PLATFORMS, FEATURES,
    classify, redact, normalize, createBugStore,
    report: () => {}, // replaced below when this context captures
  };
  self.MeetMemoBugs = api;

  // Tests load this file for the store and helpers only; the tracker page (debug/) uses the
  // constants but does not capture itself, so a rendering error can never feed back into the list.
  if (self.MEETMEMO_BUGS_NO_AUTOSTART || !self.chrome?.runtime?.id) return;
  if (self.location?.protocol === 'chrome-extension:' && self.location.pathname.startsWith('/debug/')) return;

  const isWorker = typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope;
  const isPage = !isWorker && self.location?.protocol === 'chrome-extension:';
  const isTab = !isWorker && !isPage;
  const extOrigin = `chrome-extension://${chrome.runtime.id}`;
  const where = isWorker ? 'Service worker' : isPage ? 'Extension page' : 'Meeting tab';
  const version = (() => { try { return chrome.runtime.getManifest().version; } catch { return ''; } })();
  const pageUrl = () => { try { return `${location.origin}${location.pathname}`; } catch { return ''; } };
  const platformHere = () => {
    if (!isTab) return 'extension';
    try { return self.MeetMemoPlatforms?.platformOf(location) || 'other'; } catch { return 'other'; }
  };

  const recent = []; // ring buffer of this context's console lines
  const ORIGINAL = {};
  let enabled = true;
  let busy = false; // re-entrancy guard: reporting must never report itself
  let windowStart = 0;
  let windowCount = 0;
  let suppressed = 0;

  const fmt = (a) => {
    if (a instanceof Error) return `${a.name}: ${a.message}`;
    if (a && typeof a === 'object') { try { return JSON.stringify(a).slice(0, 500); } catch { return String(a); } }
    return String(a);
  };
  const time = (t) => new Date(t).toISOString().slice(11, 23);

  function remember(level, args) {
    recent.push({ t: Date.now(), level, text: redact(args.map(fmt).join(' ')).slice(0, 600) });
    if (recent.length > MAX_RECENT_LOG) recent.shift();
  }

  // The stack's frames in this extension's own files, as "sync/worker.js:120" — used both for
  // classification and to keep meeting sites' own errors out of the tracker.
  // (Extension ids are 32 letters a-p, so the origin has no regex metacharacters to escape.)
  const OWN_FRAME = new RegExp(`${extOrigin}/([^\\s):]+)`, 'g');
  const ownFiles = (stack) => [...String(stack || '').matchAll(OWN_FRAME)].map((m) => m[1]);

  function diagnostics({ error, stack, extra }) {
    const lines = [
      `Context: ${where}${pageUrl() ? ` · ${pageUrl()}` : ''}`,
      `Extension version: ${version || 'unknown'}`,
      `Time: ${new Date().toISOString()}`,
    ];
    if (extra) lines.push('', String(extra));
    if (stack && !String(error || '').includes(stack)) lines.push('', 'Stack trace:', String(stack));
    if (recent.length) {
      lines.push('', `Recent console output (${recent.length}, oldest first):`);
      for (const r of recent) lines.push(`[${time(r.t)}] ${r.level.toUpperCase()} ${r.text}`);
    }
    if (suppressed) lines.push('', `${suppressed} further report(s) from this context were rate-limited.`);
    return lines.join('\n');
  }

  function send(bug) {
    if (isWorker) {
      self.MeetMemoBugs._store?.add(bug).catch((e) => ORIGINAL.warn?.call(console, '[MeetMemo bugs] could not store a report', e));
      return;
    }
    try { chrome.runtime.sendMessage({ type: MESSAGE, bug }).catch(() => {}); } catch { /* extension reloaded */ }
  }

  // Public entry point. error: Error | string; everything else optional.
  // { feature, platform, error, description, logs, hint }
  function report(input = {}) {
    if (!enabled || busy) return;
    busy = true;
    try {
      const t = Date.now();
      if (t - windowStart > 60_000) { windowStart = t; windowCount = 0; }
      if (++windowCount > MAX_REPORTS_PER_MIN) { suppressed += 1; return; }
      const err = input.error;
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? '');
      const stack = err instanceof Error ? err.stack : input.stack;
      const hint = `${input.hint || ''} ${ownFiles(stack).join(' ')}`;
      send({
        source: 'auto',
        occurredAt: t,
        platform: input.platform || platformHere(),
        feature: FEATURES[input.feature] ? input.feature : classify(`${hint} ${message}`),
        hint,
        description: input.description,
        error: message,
        logs: diagnostics({ error: message, stack, extra: input.logs }),
        context: { where, url: pageUrl(), version, userAgent: self.navigator?.userAgent || '' },
      });
    } catch { /* never let reporting break the caller */ } finally {
      busy = false;
    }
  }
  api.report = report;
  api.recentConsole = () => recent.slice();

  // console wrapping: keeps a diagnostics buffer and turns failure logs into reports.
  for (const level of ['error', 'warn', 'info', 'log']) {
    ORIGINAL[level] = console[level];
    console[level] = function meetmemoConsole(...args) {
      try {
        if (enabled && !busy) {
          const tagged = typeof args[0] === 'string' && args[0].startsWith('[MeetMemo');
          if (level === 'error' || level === 'warn' || tagged) remember(level, args);
          if (level === 'error' || (level === 'warn' && tagged)) {
            const errArg = args.find((a) => a instanceof Error);
            const text = args.map(fmt).join(' ');
            const tag = tagged ? args[0].match(/^\[MeetMemo[^\]]*\]/)[0] : '';
            report({
              error: errArg && !tagged ? errArg : text,
              stack: errArg?.stack,
              hint: tag,
              // "[MeetMemo sync] save failed, will retry: …" -> "save failed, will retry: …"
              description: tagged ? text.slice(tag.length).trim().split('\n')[0].slice(0, 200) || tag : undefined,
            });
          }
        }
      } catch { /* diagnostics only */ }
      return ORIGINAL[level].apply(this, args);
    };
  }
  const restoreConsole = () => { for (const [level, fn] of Object.entries(ORIGINAL)) console[level] = fn; };

  self.addEventListener?.('error', (ev) => {
    const stack = ev.error?.stack || '';
    const file = String(ev.filename || '');
    if (isTab && !file.startsWith(extOrigin) && !stack.includes(extOrigin)) return; // the meeting site's own error
    const msg = ev.error instanceof Error ? ev.error : String(ev.message || 'Unknown error');
    report({
      error: msg,
      stack: stack || (file ? `at ${file}:${ev.lineno}:${ev.colno}` : ''),
      hint: file.replace(extOrigin, ''),
      description: `Uncaught error${file ? ` in ${file.replace(`${extOrigin}/`, '')}` : ''}`,
    });
  });
  self.addEventListener?.('unhandledrejection', (ev) => {
    const r = ev.reason;
    const stack = r?.stack || '';
    if (isTab && !stack.includes(extOrigin)) return; // can't tell it is ours
    report({ error: r instanceof Error ? r : fmt(r), stack, description: 'Unhandled promise rejection' });
  });

  // ------------------------------------------------------------------ worker wiring

  if (isWorker) {
    enabled = self.MEETMEMO_CONFIG?.internalBugTracker !== false;
    chrome.storage.local.set({ [ENABLED_KEY]: enabled }).catch(() => {});
    if (!enabled) { restoreConsole(); return; }
    const store = createBugStore({ storage: chrome.storage.local });
    api._store = store;

    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (msg?.type !== MESSAGE || sender.id !== chrome.runtime.id || !msg.bug) return;
      store.add({ ...msg.bug, source: 'auto' }).catch(() => {});
    });

    // The tracker page edits through this port, so the worker stays the only writer. The panel's
    // Report button (sync/report-dock.js) also adds through it, to get the new bug's id back.
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== PORT_NAME || port.sender?.id !== chrome.runtime.id) return;
      port.onMessage.addListener(async (msg) => {
        if (!msg?.reqId) return;
        let reply;
        try {
          const a = msg.args || {};
          let data;
          if (msg.op === 'add') data = (await store.add({ ...a.bug, source: 'manual' })).bug;
          else if (msg.op === 'update') data = await store.update(a.id, a.patch);
          else if (msg.op === 'remove') data = await store.remove(a.ids);
          else if (msg.op === 'import') data = await store.importBugs(a.bugs);
          else if (msg.op === 'clear') data = await store.clear();
          else if (msg.op === 'ping') data = { enabled: true, version };
          else throw new Error(`Unknown operation ${msg.op}`);
          reply = { reqId: msg.reqId, ok: true, data };
        } catch (err) {
          reply = { reqId: msg.reqId, ok: false, error: err.message || 'failed' };
        }
        try { port.postMessage(reply); } catch { /* page closed */ }
      });
    });

    // From the service worker's DevTools console: MeetMemoBugs.open()
    api.open = () => chrome.tabs.create({ url: chrome.runtime.getURL('debug/bugs.html') });
    return;
  }

  // Meeting tabs and pages follow the build switch the worker publishes.
  try {
    chrome.storage.local.get(ENABLED_KEY).then((r) => {
      if (r[ENABLED_KEY] === false) { enabled = false; restoreConsole(); }
    }, () => {});
  } catch { /* storage unavailable */ }
})();
