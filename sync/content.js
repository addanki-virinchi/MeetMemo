// MeetMemo transcript sync — meeting-tab content-script side (Google Meet, Zoom web client,
// Microsoft Teams).
//
// The page adapters (googlemeet.inline.js, zoom.inline.js, msteams.inline.js, injected by
// rtcinjector.js) all emit the same "MeetMemo-message" DOM events that the
// bundled panel (content.js) consumes. This script listens to the same events and hands
// changed caption lines to the service worker (sync/worker.js), which stores them in a
// durable queue before acknowledging ("received") and uploads them to the backend.
//
// - Revisions: the highest revision accepted per caption id is remembered independently of
//   delivery, so a late lower revision is ignored even after the newer one was delivered.
//   Equal revisions with identical text are duplicates; equal revisions with different text
//   are accepted (the backend treats equal revisions as idempotent upserts, last write wins).
// - Delivery: pending lines are handed over about once a second, so a tab close loses at
//   most the last second; pagehide sends a best-effort extra copy (idempotent by revision).
// - Pause: while the panel's transcript is paused (Pause button or auto-pause), captions are
//   ignored here too, exactly like the panel ignores them.
// Classic content script; requires extension-auth/session.js and extension-auth/links.js.
(() => {
  const PORT_NAME = 'meetmemo-sync';
  const P = self.MeetMemoPlatforms;
  const FLUSH_MS = 1000;
  const MAX_BATCH = 400;
  const MAX_PENDING = 5000; // only reached if the extension worker is unreachable
  const MAX_TRACKED = 20000; // revision history entries kept per tab
  const MAX_SPEAKERS = 1000;
  const REPLY_TIMEOUT_MS = 10000;
  const OPEN_FLUSH_TIMEOUT_MS = 5000;

  const speakers = new Map(); // deviceId -> display name
  let selfName = null; // this user's own name in captions (from the 'self-device' event)
  const accepted = new Map(); // caption id -> { rev, text, ts } highest accepted revision
  const pending = new Map(); // caption id -> line awaiting durable receipt
  let port = null;
  let inFlight = null; // { id, entries, timer }
  let seq = 0;
  let stopped = false;
  let dropped = 0;
  let connects = 0; // ports opened to the service worker (1 = never reconnected); diagnostics only
  let acceptedRevisions = 0, chatMessages = 0, lastAcceptedAt = 0;
  let cloudState = 'unknown', cloudQueued = 0, lastCloudUpdateAt = 0;
  let pendingSince = 0, lastPostAt = 0, receiptFailures = 0, workerQueued = 0;
  let lastReceiptAt = 0; // last durable receipt from the worker; diagnostics only
  const drainWaiters = new Set();

  // Which meeting platform this tab is (null on any other page: then nothing is captured).
  const platform = P.platformOf(location);
  // Teams has no meeting id in its URL; its adapter reports one with a 'meeting-id' event.
  let reportedId = null;
  // Upwork client calls held on this platform (written by sync/upwork.js), as "platform:code".
  const upworkCalls = new Set();
  let heardCaptions = false; // Teams falls back to a per-tab id only once captions arrive
  const meetingCode = () => P.meetingCode(platform, location, reportedId, heardCaptions ? sessionStorage : null);
  const cap = (map, max) => { while (map.size > max) map.delete(map.keys().next().value); };
  let meetingTitle = null; // the meeting's own topic/subject, when the adapter reports one

  // One backend meeting per tab session; a page reload continues the same meeting.
  function sessionId(code) {
    const key = `meetmemo_sync_session_${code}`;
    let id = sessionStorage.getItem(key);
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem(key, id);
    }
    return id;
  }

  // The first caption's time, kept as lines arrive: meetingInfo() runs on every flush, every turn
  // and every dock scan, so it must not walk all (up to MAX_TRACKED) accepted lines each time.
  let firstTs = null;
  function meetingInfo(code) {
    const startedAt = firstTs ?? Date.now();
    const name = P.NAMES[platform] || 'Meeting';
    const when = new Date(startedAt).toLocaleString();
    const upwork = platform === 'upwork' || upworkCalls.has(`${platform}:${code}`);
    // Generated titles ("<Platform> <code> — <date>") are recognised by ui/format.js and shown
    // as the meeting code; a real topic or an Upwork client call is shown as a custom title.
    let title = `${name} ${code} — ${when}`;
    if (upwork) title = `Upwork client call${meetingTitle ? `: ${meetingTitle}` : ''} — ${when}`;
    else if (meetingTitle) title = meetingTitle;
    return {
      sessionId: sessionId(code),
      platform,
      meetingCode: code,
      title: title.slice(0, 300),
    };
  }

  // Upwork calls: sync/upwork.js records the Zoom/Meet links shared in Upwork Messages.
  if (platform) {
    const load = (v) => { upworkCalls.clear(); for (const k of Object.keys(v || {})) upworkCalls.add(k); };
    try {
      chrome.storage.local.get(P.UPWORK_KEY).then((r) => load(r[P.UPWORK_KEY]), () => {});
      chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && P.UPWORK_KEY in c) load(c[P.UPWORK_KEY].newValue); });
    } catch { /* storage unavailable (extension reloaded) */ }
  }

  // Track only this session's upload state. Never copy meeting text into diagnostics.
  if (platform === 'googlemeet') chrome.storage?.onChanged?.addListener((changes, area) => {
    const key = self.MeetMemoSession?.STATUS_KEY;
    if (area !== 'local' || !key || !(key in changes) || !heardCaptions) return;
    const code = meetingCode();
    const row = code && changes[key].newValue?.meetings?.[sessionId(code)];
    cloudState = row?.state || 'unknown';
    cloudQueued = row?.queued || 0;
    lastCloudUpdateAt = row?.at || 0;
  });

  // The panel's own pause state, read through the bridge exposed by content.js (Fl patch).
  function isPaused() {
    try {
      return !!self.MEETMEMO_PANEL?.currentTranscript?.()?.isPaused;
    } catch {
      return false;
    }
  }

  function rememberSpeaker(d) {
    if (d?.deviceId && d.deviceName) {
      speakers.set(d.deviceId, d.deviceName);
      cap(speakers, MAX_SPEAKERS);
    }
  }

  // ---- Live auto-answer (sync/live-detect.js): settled questions go to the worker, which
  // checks the account, the meeting mapping and the meeting's Auto-answer setting. ----
  const scriptStart = Date.now();
  let detectCode = null;
  const detector = self.MeetMemoLiveDetect?.createDetector({
    isPaused,
    onCandidate(candidate) {
      const code = meetingCode();
      if (stopped || !code || code !== detectCode) return;
      const p = getPort();
      if (!p) return;
      try { p.postMessage({ type: 'candidate', meeting: meetingInfo(code), candidate }); } catch { /* worker restarting; the question is dropped */ }
    },
    // Version 3 Cards: every finished turn, with this tab's newest lines (some not saved yet).
    // The worker (sync/cards-worker.js) decides whether Claude is on and runs the passes.
    onTurn(turn) {
      const code = meetingCode();
      if (stopped || !code || code !== detectCode) return;
      const p = getPort();
      if (!p) return;
      try { p.postMessage({ type: 'turn', meeting: meetingInfo(code), turn, lines: recentLines(TURN_LINES), userName: selfName || undefined }); } catch { /* worker restarting; the next turn catches up */ }
    },
  }) || null;
  const TURN_LINES = 120;
  function recentLines(max = 600) {
    return [...accepted.entries()]
      .map(([sourceId, a]) => ({ sourceId, speaker: a.speaker, text: a.text, ts: a.ts }))
      .sort((a, b) => a.ts - b.ts)
      .slice(-max);
  }

  function queue(m, { history = false } = {}) {
    if (!m || m.type === 'chat' || m.messageId == null) return; // in-meeting chat is not transcript
    const text = String(m.text ?? '').trim().slice(0, 10000);
    if (!text) return;
    const key = String(m.messageId);
    const rev = Math.max(0, Math.floor(Number(m.messageVersion) || 0));
    const prev = accepted.get(key);
    if (prev && (rev < prev.rev || (rev === prev.rev && text === prev.text))) return; // stale or duplicate
    const ts = prev?.ts ?? Date.now(); // first-seen time keeps ordering stable across edits
    if (firstTs === null || ts < firstTs) firstTs = ts;
    accepted.delete(key); // re-insert so the cap evicts the least recently changed
    const speaker = m.deviceName || speakers.get(m.deviceId);
    accepted.set(key, { rev, text, ts, ...(speaker ? { speaker: String(speaker).slice(0, 200) } : {}) });
    cap(accepted, MAX_TRACKED);
    const langId = m.langId ?? m.zoomLanguage;
    acceptedRevisions++;
    lastAcceptedAt = Date.now();
    if (!pending.size) pendingSince = lastAcceptedAt;
    pending.delete(key);
    pending.set(key, {
      sourceId: key,
      rev,
      text,
      ts,
      ...(speaker ? { speaker: String(speaker).slice(0, 200) } : {}),
      ...(langId != null && langId !== '' ? { langId: String(langId).slice(0, 20) } : {}),
    });
    // Only new live revisions reach the detector; uploads, retries and pagehide re-sends do not.
    detector?.observe({ sourceId: key, speaker, text, ts, final: m.isFinal === true || m.final === true, history });
    while (pending.size > MAX_PENDING) {
      pending.delete(pending.keys().next().value);
      dropped += 1;
      console.warn('[MeetMemo sync] dropping unsent line; the extension background is not responding');
    }
  }

  function stop(reason) {
    if (stopped) return;
    stopped = true;
    clearInterval(interval);
    drainWaiters.forEach((w) => w(false));
    console.info(`[MeetMemo sync] stopped: ${reason}`);
  }

  function getPort() {
    if (port) return port;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
      connects += 1;
    } catch (err) {
      stop(`extension was reloaded (${err.message}); refresh the meeting tab`);
      return null;
    }
    port.onMessage.addListener(onReply);
    const connected = port;
    port.onDisconnect.addListener(() => {
      if (port !== connected) return;
      void chrome.runtime.lastError;
      port = null;
      if (inFlight) settle(null); // receipt lost; lines stay pending and are resent
    });
    return port;
  }

  function settle(reply) {
    const req = inFlight;
    inFlight = null;
    if (!req) return;
    clearTimeout(req.timer);
    if (reply?.ok) {
      lastReceiptAt = Date.now();
      workerQueued = reply.queued || 0;
      // Drop only lines that did not change while the batch was in flight.
      for (const [key, line] of req.entries) if (pending.get(key) === line) pending.delete(key);
      pendingSince = pending.size ? lastReceiptAt : 0;
    } else {
      receiptFailures++;
      if (reply) console.warn('[MeetMemo sync] could not queue lines:', reply.message || reply.error);
    }
    if (!pending.size) drainWaiters.forEach((w) => w(true));
    else if (reply?.ok) flush(); // keep going while there is more
  }

  function onReply(msg) {
    if (msg?.type === 'received' && inFlight && msg.id === inFlight.id) settle(msg);
  }

  function post(p, entries, id) {
    const code = meetingCode();
    p.postMessage({ type: 'lines', id, meeting: meetingInfo(code), lines: entries.map(([, line]) => line), dropped });
  }

  function flush() {
    if (stopped || inFlight || !pending.size || !meetingCode()) return;
    const p = getPort();
    if (!p) return;
    const entries = [...pending.entries()].slice(0, MAX_BATCH);
    const id = ++seq;
    lastPostAt = Date.now();
    inFlight = { id, entries, timer: setTimeout(() => {
      if (inFlight?.id !== id) return;
      port = null;
      settle(null);
      try { p.disconnect(); } catch { /* already gone */ }
      flush();
    }, REPLY_TIMEOUT_MS) };
    try {
      post(p, entries, id);
    } catch {
      port = null;
      settle(null);
    }
  }

  // Resolves true once every pending line has a durable receipt, false on timeout/stop.
  function flushAll(timeoutMs) {
    if (!pending.size) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (done) return; done = true; drainWaiters.delete(finish); clearTimeout(t); resolve(ok); };
      const t = setTimeout(() => finish(false), timeoutMs);
      drainWaiters.add(finish);
      flush();
    });
  }

  document.documentElement.addEventListener('MeetMemo-message', (event) => {
    const d = event.detail;
    if (!d || stopped) return;
    switch (d.type) {
      case 'speech': {
        if (isPaused()) { detector?.reset(); return; } // the panel drops captions while paused; so do we
        if (!Array.isArray(d.messages)) return;
        const msgs = d.messages.filter(m => m && m.type !== 'chat');
        chatMessages += d.messages.length - msgs.length;
        if (!msgs.length) return;
        heardCaptions = true;
        const code = meetingCode();
        if (code !== detectCode) { detector?.reset(); detectCode = code; } // a different meeting

        // A burst of many lines at once (or right after load) is a caption replay on reconnect:
        // saved as usual, used as context, but never treated as a newly asked question.
        const history = msgs.length > 5 || (Date.now() - scriptStart < 3000 && msgs.length > 1);
        for (const m of msgs) queue(m, { history });
        // Incoming data still drives handoff when background timers are delayed.
        if (platform === 'googlemeet' && (document.hidden || Date.now() - lastPostAt >= FLUSH_MS)) flush();
        break;
      }
      case 'self-device':
        if (d?.deviceName) selfName = String(d.deviceName).slice(0, 200);
        rememberSpeaker(d);
        break;
      case 'deviceinfo':
        rememberSpeaker(d);
        break;
      case 'premeeting-devices':
        for (const dev of d.devices || []) rememberSpeaker(dev);
        break;
      case 'meeting-id': // Microsoft Teams: the call's id (empty when the call ends)
        reportedId = d.data ? String(d.data) : null;
        break;
      case 'title-updated': // Zoom meeting topic / Teams meeting subject
        if (typeof d.title === 'string' && d.title.trim()) meetingTitle = d.title.trim().slice(0, 200);
        break;
      default:
        break;
    }
  });

  const interval = setInterval(flush, FLUSH_MS);
  document.addEventListener?.('visibilitychange', flush);
  document.addEventListener?.('resume', flush);
  addEventListener('pageshow', flush);
  addEventListener('online', flush);
  // Best effort only: durability comes from the frequent hand-over above. Sends even while a
  // batch is in flight; duplicates are harmless because writes are idempotent per revision.
  function handoff() {
    if (stopped || !pending.size || !meetingCode()) return;
    const p = getPort();
    if (!p) return;
    const entries = [...pending.entries()];
    for (let i = 0; i < entries.length; i += MAX_BATCH) {
      try { post(p, entries.slice(i, i + MAX_BATCH), ++seq); } catch { break; }
    }
  }
  addEventListener('pagehide', handoff);
  document.addEventListener?.('freeze', handoff);

  // Used by extension-auth/links.js for the panel's Share button: hand every captured line
  // to the durable queue first (bounded wait), then open this meeting's private transcript,
  // which follows the remaining upload and refreshes as lines are saved.
  self.MEETMEMO_SYNC = {
    // True while the panel's Pause is on (shared-screen reading waits too, sync/assist-dock.js).
    isPaused,
    // The meeting this tab is in (null outside a meeting); used by the Claude switch
    // (sync/claude-dock.js) so it addresses the same tab session as transcript sync.
    currentMeeting() {
      const code = meetingCode();
      return code && !stopped ? meetingInfo(code) : null;
    },
    // The newest caption lines of this tab (oldest first), including ones not uploaded yet; used
    // as live context by the Claude tab's assistant actions (sync/assist-dock.js).
    recentLines,
    userName: () => selfName,
    // Counters only, never caption text (sync/meet-health.js diagnostics, F24).
    stats: () => ({
      cloudState, cloudQueued, lastCloudUpdateAt,
      panelDispatchAt: self.MEETMEMO_PANEL?.lastSpeechDispatchAt || 0,
      acceptedRevisions, chatMessages, lastAcceptedAt, pending: pending.size, dropped,
      pendingAgeMs: pendingSince ? Date.now() - pendingSince : 0,
      inFlight: !!inFlight, workerReconnects: Math.max(0, connects - 1),
      lastReceiptAt, receiptFailures, queuedAtLastReceipt: workerQueued, stopped,
    }),
    // Hand every captured line to the durable queue (bounded wait); the Claude tab's
    // "Ask me anything" (sync/assist-dock.js) calls this so the answer sees the latest lines.
    async flush() {
      if (meetingCode()) await flushAll(OPEN_FLUSH_TIMEOUT_MS);
    },
    async openTranscript({ ask = false } = {}) {
      const code = meetingCode();
      if (code) await flushAll(OPEN_FLUSH_TIMEOUT_MS);
      // Fire and forget: no reply is expected (and the bundled background.js keeps every
      // runtime message channel open, so awaiting a reply would never settle).
      try {
        chrome.runtime.sendMessage(code
          ? { type: 'meetmemo-open', target: 'transcript', meeting: meetingInfo(code), ...(ask ? { ask: true } : {}) }
          : { type: 'meetmemo-open', target: 'signin' }).catch(() => {});
      } catch (err) {
        console.warn('[MeetMemo] extension was reloaded; refresh the meeting tab', err);
      }
    },
  };
})();
