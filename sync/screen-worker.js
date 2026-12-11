// Customer-screen intelligence: service-worker side (classic; loaded after sync/worker.js).
//
// The meeting tab (sync/assist-dock.js) connects on the "meetmemo-screen" port and, while screen
// reading is switched on (meetmemo_prefs.screenCapture === true, off by default) and the tab is
// visible, sends { type: 'tick', meeting } every MEETMEMO_CONFIG.screenIntervalMs (3 s). On each
// tick this worker:
//   1. checks the switch, the signed-in account, and that the meeting tab is the active tab of a
//      window that is not minimised (nothing else is ever captured);
//   2. captures the visible tab (chrome.tabs.captureVisibleTab) and checks again that the meeting
//      tab is still the one shown (otherwise the frame is thrown away);
//   3. computes a 256-bit difference hash; a frame that differs from the last one sent by no more
//      than screenChangeBits is skipped with no network call;
//   4. otherwise downsizes it to a JPEG and sends it to POST /v1/meetings/:id/ai/screen, where it
//      is read once (the server also skips repeats, throttles and never stores the image).
// One frame per tab is in flight at a time, and ticks that arrive meanwhile are dropped: nothing
// here can queue up, and nothing touches the caption path. Replies { type: 'status', ... } to the
// tab so the Claude tab can show what is happening.
(() => {
  const PORT_NAME = 'meetmemo-screen';
  const PREFS_KEY = 'meetmemo_prefs';
  const TIMEOUT_MS = 60_000;
  const MAX_SIDE = 1280; // enough to read slide and spreadsheet text; ~100-300 KB as JPEG
  const SHOT_SIDE = 1568; // Screenshot button: the same size limit as pictures attached to Ask
  const DEFAULT_CHANGE_BITS = 20; // of 256: below this the picture "hardly changed"
  const fail = (code, message) => Object.assign(new Error(message || code), { code });

  // ---- difference hash (pure: tests run it on plain arrays) ----
  // gray: 17 x 16 grey levels, row by row. Bit = left pixel brighter than its right neighbour.
  function dhash(gray, w = 17, h = 16) {
    let hex = '';
    let nibble = 0;
    let n = 0;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w - 1; x += 1) {
        nibble = (nibble << 1) | (gray[y * w + x] > gray[y * w + x + 1] ? 1 : 0);
        n += 1;
        if (n % 4 === 0) { hex += nibble.toString(16); nibble = 0; }
      }
    }
    return hex;
  }
  function hamming(a, b) {
    if (!a || !b || a.length !== b.length) return Infinity;
    let d = 0;
    for (let i = 0; i < a.length; i += 1) {
      let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
      while (x) { d += x & 1; x >>= 1; }
    }
    return d;
  }

  // Real image work, in the service worker (OffscreenCanvas): a data URL -> { phash, data, mediaType }.
  async function encodeFrame(dataUrl, { maxSide = MAX_SIDE, quality = 0.8 } = {}) {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const small = new OffscreenCanvas(17, 16);
      const sc = small.getContext('2d', { willReadFrequently: true });
      sc.drawImage(bitmap, 0, 0, 17, 16);
      const px = sc.getImageData(0, 0, 17, 16).data;
      const gray = new Uint8Array(17 * 16);
      for (let i = 0; i < gray.length; i += 1) gray[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
      const phash = dhash(gray);
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
      const out = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      const bytes = new Uint8Array(await out.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { phash, data: btoa(bin), mediaType: 'image/jpeg' };
    } finally {
      bitmap.close?.();
    }
  }

  function createScreenEngine({
    storage, authority, sync, baseUrl, tabs, windows, capture, encode = encodeFrame,
    fetchImpl = (...a) => fetch(...a), now = () => Date.now(), changeBits = () => DEFAULT_CHANGE_BITS,
  }) {
    const perTab = new Map(); // tabId -> { busy, lastPhash, backoffUntil, unsupported, uid }

    async function post(uid, path, body, retried = false) {
      const auth = await authority.getAuth(retried ? { forceRefresh: true } : undefined);
      if (!auth) throw fail('signed_out');
      if (auth.user.uid !== uid) throw fail('account_changed');
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.idToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401 && !retried) return post(uid, path, body, true);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw fail(res.status === 404 && data.error === 'route_not_found' ? 'route_not_found' : data.error || `http_${res.status}`, data.message);
      return data;
    }

    // Is the meeting tab the one on screen? (Never capture another tab or a minimised window.)
    async function shown(tabId) {
      try {
        const tab = await tabs.get(tabId);
        if (!tab?.active) return null;
        const win = await windows.get(tab.windowId);
        if (!win || win.state === 'minimized') return null;
        return tab;
      } catch {
        return null;
      }
    }

    // One tick for one tab. Returns { status } for the tab's status line.
    async function tick(tabId, msg) {
      const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY] || {};
      if (prefs.screenCapture !== true) return { status: 'off' };
      const user = await authority.getUser();
      if (!user) return { status: 'signed_out' };
      if (!msg?.meeting?.sessionId) return { status: 'no_meeting' };
      let st = perTab.get(tabId);
      if (!st || st.uid !== user.uid || st.session !== msg.meeting.sessionId) {
        st = { busy: false, lastPhash: null, backoffUntil: 0, unsupported: false, uid: user.uid, session: msg.meeting.sessionId };
        perTab.set(tabId, st);
      }
      if (st.unsupported) return { status: 'unsupported' };
      if (st.busy) return { status: 'busy' };
      if (now() < st.backoffUntil) return { status: 'waiting' };
      st.busy = true;
      try {
        const tab = await shown(tabId);
        if (!tab) return { status: 'hidden' };
        let dataUrl;
        try {
          dataUrl = await capture(tab.windowId);
        } catch (err) {
          // No permission to capture this tab (for example before the toolbar button was used).
          st.backoffUntil = now() + 30_000;
          return { status: 'no_permission', message: String(err?.message || '') };
        }
        const after = await shown(tabId);
        if (!after || after.windowId !== tab.windowId) return { status: 'hidden' }; // switched away mid-capture
        const frame = await encode(dataUrl);
        if (st.lastPhash && hamming(frame.phash, st.lastPhash) <= changeBits()) return { status: 'same' };
        let mapping;
        try {
          mapping = await sync.ensureMeeting(user.uid, String(msg.meeting.sessionId), msg.meeting);
        } catch {
          st.backoffUntil = now() + 15_000;
          return { status: 'network' };
        }
        let data;
        try {
          data = await post(user.uid, `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/screen`, {
            image: frame.data, mediaType: frame.mediaType, phash: frame.phash, at: now(),
          });
        } catch (err) {
          if (err.code === 'route_not_found') { st.unsupported = true; return { status: 'unsupported' }; }
          st.backoffUntil = now() + (err.code === 'ai_rate_limited' ? 60_000 : 15_000);
          return { status: err.code === 'ai_unavailable' ? 'unavailable' : 'error', code: err.code || 'failed' };
        }
        // A frame the server did not get to read (busy, throttled) is sent again on the next change check.
        if (!['busy', 'throttled'].includes(data.status)) st.lastPhash = frame.phash;
        return { status: data.status, title: data.observation?.title || null, stats: data.stats || null };
      } finally {
        st.busy = false;
      }
    }

    // The Screenshot button (F20): one picture of the meeting tab, returned to that tab to attach to
    // an "Ask me anything" question. Nothing is sent anywhere here and nothing is stored; Claude
    // only gets it if the user sends the question. Works whether screen reading is on or off.
    // onCaptured runs as soon as the frame is taken, so the tab can show its panel again.
    async function snapshot(tabId, { onCaptured } = {}) {
      const tab = await shown(tabId);
      if (!tab) return { ok: false, error: 'hidden' };
      let dataUrl;
      try {
        dataUrl = await capture(tab.windowId);
      } catch (err) {
        return { ok: false, error: 'no_permission', message: String(err?.message || '') };
      } finally {
        try { onCaptured?.(); } catch { /* tab went away */ }
      }
      const after = await shown(tabId);
      if (!after || after.windowId !== tab.windowId) return { ok: false, error: 'hidden' }; // switched away mid-capture
      const frame = await encode(dataUrl, { maxSide: SHOT_SIDE, quality: 0.88 });
      return { ok: true, data: frame.data, mediaType: frame.mediaType };
    }

    return { tick, snapshot, forget: (tabId) => perTab.delete(tabId) };
  }

  self.MeetMemoScreen = { createScreenEngine, dhash, hamming, encodeFrame };

  // ---- wiring (skipped by tests that load this file with MEETMEMO_SYNC_NO_AUTOSTART) ----
  if (self.MEETMEMO_SYNC_NO_AUTOSTART || !self.chrome?.runtime?.onConnect || !self.MeetMemoSync || !chrome.tabs?.captureVisibleTab) return;
  const engine = createScreenEngine({
    storage: chrome.storage.local,
    authority: self.MeetMemoSync.authority,
    sync: self.MeetMemoSync.engine,
    baseUrl: self.MEETMEMO_CONFIG.apiBaseUrl,
    tabs: chrome.tabs,
    windows: chrome.windows,
    capture: (windowId) => chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 85 }),
    changeBits: () => Number(self.MEETMEMO_CONFIG?.screenChangeBits) || DEFAULT_CHANGE_BITS,
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT_NAME || port.sender?.id !== chrome.runtime.id) return;
    const tabId = port.sender?.tab?.id;
    if (tabId == null) return;
    let open = true;
    port.onDisconnect.addListener(() => { open = false; engine.forget(tabId); });
    port.onMessage.addListener(async (msg) => {
      if (msg?.type === 'shot') {
        const reqId = msg.reqId;
        const send = (m) => { if (open) { try { port.postMessage({ type: 'shot', reqId, ...m }); } catch { /* tab went away */ } } };
        let reply;
        try {
          reply = await engine.snapshot(tabId, { onCaptured: () => send({ stage: 'captured' }) });
        } catch (err) {
          reply = { ok: false, error: 'failed', message: String(err?.message || '') };
        }
        send({ stage: 'done', ...reply });
        return;
      }
      if (msg?.type !== 'tick') return;
      let reply;
      try {
        reply = await engine.tick(tabId, msg);
      } catch (err) {
        reply = { status: 'error', code: err?.code || 'failed' };
      }
      if (open && reply.status !== 'busy') { try { port.postMessage({ type: 'status', ...reply, at: Date.now() }); } catch { /* tab went away */ } }
    });
  });
})();
