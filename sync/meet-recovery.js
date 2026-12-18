// Google Meet only. The panel owns one watchdog per meeting. No audio is recorded.
(() => {
  if (location.hostname !== 'meet.google.com') return;
  self.MEETMEMO_MEET_RECOVERY?.stop();
  let stop, snapshot;
  self.MEETMEMO_MEET_RECOVERY = {
    start, stop: () => stop?.(), stats: () => snapshot?.(),
    async diagnostics() {
      const capture = snapshot?.();
      const session = self.MeetMemoSession;
      const id = self.MEETMEMO_SYNC?.currentMeeting?.()?.sessionId;
      if (!session || !id) return capture;
      const values = await chrome.storage.local.get([session.KEY, session.STATUS_KEY]);
      const saved = session.statusFor(values[session.STATUS_KEY], session.toUser(values[session.KEY]))?.meetings?.[id];
      return { ...capture, upload: saved && { state: saved.state, savedAt: saved.savedAt, queued: saved.queued } };
    }
  };

  function start() {
    stop?.();
    const root = document.documentElement;
    const state = {
      active: true, paused: false, lastParsedAt: 0, lastLineAt: 0, lastSpeechAt: 0,
      peer: 'unknown', channel: 'unknown', media: 'unknown', lastRawAt: 0,
      requests: 0, rebuilds: 0, failures: 0, lastAction: null, lastActionAt: 0
    };
    snapshot = () => ({ ...state, sync: self.MEETMEMO_SYNC?.stats?.() });
    const send = detail => root.dispatchEvent(new CustomEvent('MeetMemo-rtc', { detail }));
    let since = Date.now(), next = since + 8000, attempt = 0, probeAt = 0, lastBlock;
    let generation, disconnected = false, repair = false, missingSince = 0, refreshAt = 0;
    const reset = now => {
      since = now;
      next = now + 6000;
      attempt = 0;
      repair = false;
      missingSince = 0;
    };
    function parsed() {
      state.lastParsedAt = Date.now();
      reset(state.lastParsedAt);
    }
    function message({ detail }) {
      if (detail?.type === 'speech' && detail.messages?.some(m => m.type !== 'chat')) {
        state.lastLineAt = Date.now();
        reset(state.lastLineAt);
      }
    }
    function status({ detail: d }) {
      if (!d || state.paused) return;
      state.peer = d.peer;
      state.channel = d.channel;
      state.media = d.media;
      state.lastRawAt = d.raw;
      if (d.failed) state.failures++;
      if (d.speaking) state.lastSpeechAt = Date.now();
      if (d.peer !== 'connected') {
        disconnected = true;
        return;
      }
      if (disconnected || (generation !== undefined && generation !== d.generation)) {
        repair = true;
        next = Math.max(state.lastActionAt + 6000, Date.now());
      }
      generation = d.generation;
      disconnected = false;
      if (d.channel === 'open') missingSince = 0;
      else if (!missingSince) missingSince = Date.now();
    }
    // Meet's visual speaker indicator is a fallback when getStats is unavailable.
    const observer = new MutationObserver(() => { state.lastSpeechAt = Date.now(); });
    function tick() {
      const now = Date.now();
      const panel = self.MEETMEMO_PANEL?.currentTranscript?.();
      const paused = !!panel?.isPaused;
      const block = panel?.blocks?.at(-1);
      if (block && block !== lastBlock && (!block.type || block.type === 'transcript')) {
        state.lastPanelUpdateAt = now;
      }
      lastBlock = block;
      if (paused !== state.paused) {
        state.paused = paused;
        reset(now);
        observer.disconnect();
        send({ type: 'meetCapturePaused', paused });
        if (!paused) repair = true;
      }
      if (paused) return;
      if (now >= probeAt) {
        probeAt = now + 6000;
        observer.disconnect();
        document.querySelectorAll('.IisKdb.GF8M7d').forEach(node =>
          observer.observe(node, { attributes: true }));
        send({ type: 'meetCaptureStatus', sample: now - since >= 4000 });
      }
      if (now < next || disconnected) return;
      const silent = now - since;
      const speech = now - state.lastSpeechAt <= 10000 && state.lastSpeechAt > since;
      const missing = missingSince && now - missingSince >= 12000;
      // Quiet meetings get only a low-frequency subscription refresh. Never
      // rebuild healthy channels solely because everyone has been silent.
      if (!repair && !missing && !speech && (silent < 90000 || now < refreshAt)) return;
      const rebuild = missing || (speech && attempt >= 2 && silent >= 30000 && attempt % 3 === 2);
      const type = rebuild ? 'recoverGoogleMeetCaptionsChannel' : 'requestGoogleMeetCaptionsAgain';
      state[rebuild ? 'rebuilds' : 'requests']++;
      state.lastAction = type;
      state.lastActionAt = now;
      if (speech || missing) attempt++;
      repair = false;
      refreshAt = now + 90000;
      next = now + [6000, 18000, 30000, 60000][Math.min(3, Math.max(0, attempt - 1))];
      send({ type, silentSeconds: Math.round(silent / 1000), attempt });
    }
    document.addEventListener('MeetMemo-captions-parsed', parsed);
    root.addEventListener('MeetMemo-message', message);
    root.addEventListener('MeetMemo-capture-status', status);
    const timer = setInterval(tick, 2000);
    stop = () => {
      if (!state.active) return;
      state.active = false;
      lastBlock = undefined;
      clearInterval(timer);
      observer.disconnect();
      document.removeEventListener('MeetMemo-captions-parsed', parsed);
      root.removeEventListener('MeetMemo-message', message);
      root.removeEventListener('MeetMemo-capture-status', status);
      send({ type: 'meetCaptureStop' });
    };
    return timer;
  }
})();
