// MeetMemo F24: Google Meet live-caption health monitor and recovery (meeting-tab content script).
//
// How Meet captions reach MeetMemo (googlemeet.inline.js, page world): MeetMemo opens its own
// "captions" / "captions_v2" data channels on Meet's peer connection and subscribes by sending a
// caption-language command on Meet's "media-session" channel. Native captions (the CC button) are
// not needed. The subscription is a single command, so anything that cancels it (Meet's own client
// sending a caption config without a language, e.g. when native captions are off or switched off)
// or lets it lapse leaves the channel open but silent: captions stop with no error anywhere.
//
// This monitor replaces the bundle's silence watchdog (content.js dPe, which only ran when a Meet CSS
// speaking indicator fired, gave up after fixed limits, and finally clicked a CC button that no
// longer exists). It never touches Meet's caption button or the user's caption setting.
//
// Signals (no caption text is read or stored here):
// - "MeetMemo-captions-parsed" (page, at most 1/s) and "speech" events: captions are arriving.
// - "capture-health" replies to a probe every few seconds: peer connection / caption channel /
//   media-session states, packet counts (raw, parsed, rejected) and the call's audio energy from
//   RTCPeerConnection.getStats() (remote audio and the user's microphone). Rising audio energy with
//   no captions is a stall; quiet audio with no captions is genuine silence.
// - "captions-config-cleared": Meet cleared the caption config; the page re-subscribes by itself.
//
// Recovery (one attempt at a time, verified only by new caption data, exponential backoff):
//   keepalive : no caption for keepaliveMs -> re-send the subscription (cheap; also during silence)
//   level 1-2 : re-send the subscription (requestGoogleMeetCaptionsAgain)
//   level 3   : recreate MeetMemo's caption channel (recoverGoogleMeetCaptionsChannel)
//   level 4   : rebind to Meet's current peer connection (meetmemoRebindCaptions)
//   then      : "Captions stopped" in the panel header (click = retry now); attempts keep going,
//               alternating levels 1 and 4, at most every backoff cap (5 min).
// Only a new spoken revision confirms recovery. Pause (panel) stops all recovery.
(() => {
  const DEFAULTS = {
    tickMs: 2000,
    probeTimeoutMs: 15000,
    probeMs: 5000,
    stallMs: 8000, // someone is speaking but no caption for this long -> stalled
    voiceWindowMs: 5000, // audio activity counts as "someone is speaking" this long
    voiceEnergyPerSec: 5e-4, // audio energy rate (sum of level^2 per second) treated as speech
    startGraceMs: 20000, // speech in the first seconds of a call may precede the first caption
    keepaliveMs: 90000, // no caption for this long -> re-send the subscription
    keepaliveBlindMs: 30000, // the same when there is no speech signal (stalls cannot be seen)
    healthyMs: 15000, // a caption within this long -> "transcribing"
    backoffMs: [4000, 8000, 15000, 30000, 60000, 120000, 300000],
    interruptedAfter: 4, // failed attempts before the panel says captions stopped
    historyMax: 20,
  };
  const COMMANDS = {
    request: 'requestGoogleMeetCaptionsAgain',
    recreate: 'recoverGoogleMeetCaptionsChannel',
    rebind: 'meetmemoRebindCaptions',
  };
  const LADDER = ['request', 'request', 'recreate', 'rebind'];

  function createMeetHealth({ now = () => Date.now(), send = () => {}, onInterrupted = () => {}, log = () => {}, config = {} } = {}) {
    const cfg = { ...DEFAULTS, ...config };
    let s;
    function reset() {
      s = {
        meeting: null, meetingAt: 0, paused: false,
        started: false, lastPacketAt: null, lastSpeechEventAt: null, lastProbeId: 0,
        lastVoiceAt: 0, energyAvailable: false, prevProbe: null, probe: null, probeAt: 0,
        lastKeepaliveAt: 0, keepalives: 0,
        attempts: 0, nextAttemptAt: 0, lastAttemptAt: 0, lastLevel: null, stallSince: 0,
        reason: null, recoveries: 0, recoveryFailures: 0, totalAttempts: 0,
        reportedEpisode: false, wasDisconnected: false, configCleared: 0,
        decodeFailing: false, history: [], status: 'idle',
      };
    }
    reset();

    const push = (entry) => { s.history.push(entry); if (s.history.length > cfg.historyMax) s.history.shift(); };

    function verified() {
      if (s.attempts > 0) {
        s.recoveries += 1;
        push({ at: now(), event: 'recovered', level: s.lastLevel, afterMs: now() - s.stallSince });
        log(`captions are back after ${s.attempts} attempt(s) (last: ${s.lastLevel})`);
      }
      s.attempts = 0; s.nextAttemptAt = 0; s.stallSince = 0; s.reason = null; s.reportedEpisode = false;
    }

    function onPacket() {
      if (!s.meeting || s.paused) return;
      s.lastPacketAt = now();
      s.started = true;
      s.decodeFailing = false;
    }

    function onSpeech() {
      if (!s.meeting || s.paused) return;
      s.lastSpeechEventAt = now();
      onPacket();
      s.wasDisconnected = false;
      verified();
    }

    function onConfigCleared() {
      s.configCleared += 1;
      push({ at: now(), event: 'config-cleared' });
    }

    function onProbe(p) {
      if (!p || !s.meeting || (p.probeId && (p.probeId <= s.lastProbeId || p.probeId < s.meetingAt))) return;
      if (p.probeId) s.lastProbeId = p.probeId;
      if (s.started && p.pc === 'connected' && s.probe && s.probe.pc !== 'connected') {
        s.nextAttemptAt = 0;
        s.wasDisconnected = true;
      }
      const t = now();
      const prev = s.probe;
      const prevAt = s.probeAt;
      s.probe = p; s.probeAt = t;
      // Speech evidence from audio energy (remote participants + the user's own microphone).
      const energy = (x) => (x && x.remoteEnergy >= 0 ? x.remoteEnergy : 0) + (x && x.localEnergy >= 0 ? x.localEnergy : 0);
      if (p.remoteEnergy >= 0 || p.localEnergy >= 0) {
        s.energyAvailable = true;
        if (prev && t > prevAt) {
          const rate = (energy(p) - energy(prev)) / ((t - prevAt) / 1000);
          if (rate >= cfg.voiceEnergyPerSec) s.lastVoiceAt = t;
        }
      }
      if (prev) {
        // Captions parsed since the last probe count as data even if the parsed event was missed.
        if (p.parsed > prev.parsed) {
          // A delayed counter can include the last already delivered sentence.
          if (s.lastSpeechEventAt == null || s.lastSpeechEventAt < prevAt) onPacket();
        }
        // Packets arriving but none decoding: Meet changed its caption format (not recoverable here).
        else if (p.raw > prev.raw && p.rejected > prev.rejected) s.decodeFailing = true;
      }
      if (p.pc !== 'connected' && p.pc !== 'none' && s.started) s.wasDisconnected = true;
    }

    function attempt(t, { channelDown, manual = false } = {}) {
      let level;
      if (s.wasDisconnected || channelDown) level = 'rebind';
      else if (s.attempts < LADDER.length) level = LADDER[s.attempts];
      else level = s.attempts % 2 ? 'rebind' : 'request';
      if (level === 'recreate' && s.probe && s.probe.cc !== 'open') level = 'rebind';
      s.wasDisconnected = false;
      s.attempts += 1; s.totalAttempts += 1;
      s.lastAttemptAt = t; s.lastLevel = level;
      const wait = cfg.backoffMs[Math.min(s.attempts - 1, cfg.backoffMs.length - 1)];
      s.nextAttemptAt = t + wait;
      const silentSeconds = Math.round((t - (s.lastPacketAt || s.meetingAt)) / 1000);
      send(COMMANDS[level], { silentSeconds, attempt: s.attempts });
      push({ at: t, event: 'attempt', level, attempt: s.attempts, reason: s.reason, manual });
      log(`recovery attempt ${s.attempts} (${level}, ${s.reason || 'manual'}); next in ${Math.round(wait / 1000)} s`);
      if (s.attempts >= cfg.interruptedAfter && !s.reportedEpisode) {
        s.reportedEpisode = true;
        s.recoveryFailures += 1;
        onInterrupted(snapshot());
      }
    }

    function tick() {
      const t = now();
      if (!s.meeting) { s.status = 'idle'; return s.status; }
      if (s.paused) {
        // A paused transcript ignores captions on purpose: no stall, no recovery.
        s.attempts = 0; s.nextAttemptAt = 0; s.stallSince = 0; s.reason = null; s.reportedEpisode = false;
        s.status = 'paused';
        return s.status;
      }
      const p = s.probe;
      const sincePacket = t - (s.lastSpeechEventAt ?? s.meetingAt);
      const missing = s.started && sincePacket >= cfg.stallMs &&
        (p?.pc === 'none' || t - (s.probeAt || s.meetingAt) >= cfg.probeTimeoutMs);
      // The page bridge or its peer reference can disappear without a close event.
      if (missing) {
        s.reason = p?.pc === 'none' ? 'peer-missing' : 'probe-timeout';
        if (!s.stallSince) s.stallSince = t;
        if (t >= s.nextAttemptAt) attempt(t, { channelDown: true });
        s.status = s.attempts >= cfg.interruptedAfter ? 'interrupted' : 'reconnecting';
        return s.status;
      }

      // Keepalive: quiet for a while (silence or a lapsed subscription) -> re-send the subscription.
      // Harmless during genuine silence; restores captions within keepaliveMs if it had lapsed.
      if (p && p.ms === 'open' && p.lang && p.pc === 'connected'
          && t - Math.max(s.lastPacketAt, s.lastKeepaliveAt, s.lastAttemptAt, s.meetingAt) >= (s.energyAvailable ? cfg.keepaliveMs : cfg.keepaliveBlindMs)) {
        s.lastKeepaliveAt = t; s.keepalives += 1;
        send(COMMANDS.request, { silentSeconds: Math.round(Math.min(sincePacket, 86400000) / 1000), keepalive: true });
        push({ at: t, event: 'keepalive' });
      }

      // Meet is reconnecting its own call (network drop): wait for it, then rebind once.
      if (p && p.pc !== 'connected' && p.pc !== 'none') {
        if (s.started) s.wasDisconnected = true;
        s.reason = `peer-${p.pc}`;
        s.status = s.started ? 'reconnecting' : 'waiting';
        return s.status;
      }
      if (s.wasDisconnected && p && p.pc === 'connected' && t >= s.nextAttemptAt) {
        s.reason = 'reconnected';
        if (!s.stallSince) s.stallSince = t;
        attempt(t, { channelDown: true });
      }

      const voice = s.lastVoiceAt > 0 && t - s.lastVoiceAt <= cfg.voiceWindowMs;
      const inCall = p && p.pc === 'connected';
      const channelDown = !!(inCall && s.started && p.cc !== 'open');
      const voiceStall = !!(inCall && voice && sincePacket >= cfg.stallMs && (s.started || t - s.meetingAt >= cfg.startGraceMs));
      const deliveryStall = s.lastPacketAt !== null && s.lastPacketAt > (s.lastSpeechEventAt ?? -1)
        && t - s.lastPacketAt <= cfg.stallMs && sincePacket >= cfg.stallMs;
      const stalled = channelDown || voiceStall || deliveryStall;

      if (stalled) {
        if (!s.stallSince) s.stallSince = t;
        s.reason = deliveryStall ? 'transcript-stalled' : channelDown ? `channel-${p.cc}` : (s.decodeFailing ? 'decode-failing' : 'no-captions-while-speaking');
        if (t >= s.nextAttemptAt) attempt(t, { channelDown });
      }

      if (s.attempts >= cfg.interruptedAfter) s.status = 'interrupted'; // sticky until a caption arrives
      else if (stalled && s.attempts > 0) s.status = 'reconnecting';
      else if (s.lastSpeechEventAt !== null && sincePacket <= cfg.healthyMs) s.status = 'transcribing';
      else s.status = 'waiting';
      return s.status;
    }

    // The user's "retry now" (Captions stopped chip): rebind and re-subscribe at once.
    function retryNow() {
      if (!s.meeting || s.paused) return false;
      const t = now();
      s.reason = s.reason || 'manual';
      if (!s.stallSince) s.stallSince = t;
      s.wasDisconnected = true; // forces a rebind, which also re-sends the subscription
      attempt(t, { manual: true });
      return true;
    }

    function setMeeting(code) {
      const c = code || null;
      if (c === s.meeting) return;
      reset();
      s.meeting = c;
      s.meetingAt = now();
    }

    function setPaused(paused) {
      const p = !!paused;
      if (p === s.paused) return;
      s.paused = p;
      // A resume is a fresh start: no recovery before one stall window has passed.
      if (!p) { s.lastVoiceAt = 0; s.nextAttemptAt = now() + cfg.stallMs; s.lastKeepaliveAt = now(); }
    }

    // Counts and states only (diagnostics, bug reports): never caption text.
    function snapshot() {
      const t = now();
      const age = (x) => (x == null ? null : t - x);
      const p = s.probe || {};
      return {
        status: s.status,
        meetingDurationMs: s.meeting ? t - s.meetingAt : 0,
        paused: s.paused,
        started: s.started,
        probeAgeMs: s.probe ? age(s.probeAt) : null,
        lastCaptionAgeMs: age(s.lastPacketAt),
        lastTranscriptEventAgeMs: age(s.lastSpeechEventAt),
        lastSpeechActivityAgeMs: age(s.lastVoiceAt),
        speechSignal: s.energyAvailable ? 'audio-energy' : 'unavailable',
        peerConnection: p.pc || 'unknown',
        captionChannel: p.cc || 'unknown',
        mediaSession: p.ms || 'unknown',
        subscribed: !!p.lang,
        packets: { raw: p.raw || 0, parsed: p.parsed || 0, rejected: p.rejected || 0 },
        channelDrops: p.drops || 0,
        configCleared: s.configCleared,
        pageReasserts: p.reasserts || 0,
        keepalives: s.keepalives,
        recoveryAttempts: s.attempts,
        totalRecoveryAttempts: s.totalAttempts,
        recoveries: s.recoveries,
        recoveryEpisodesFailed: s.recoveryFailures,
        reason: s.reason,
        decodeFailing: s.decodeFailing,
        history: s.history.slice(),
      };
    }

    return { onPacket, onSpeech, onProbe, onConfigCleared, tick, retryNow, setMeeting, setPaused, snapshot, status: () => s.status, config: cfg };
  }

  self.MeetMemoMeetHealth = { createMeetHealth, DEFAULTS, COMMANDS };

  // ---------------- meeting-tab glue (Google Meet only) ----------------
  const loc = self.location;
  const doc = self.document;
  if (!doc || !loc || loc.host !== 'meet.google.com' || self.MEETMEMO_MEET_HEALTH) return;

  const MEETING_RE = /^\/(?:meet\/)?([a-z]+-[a-z]+-[a-z]+)(?:$|[/?#])/i;
  let ended = false;
  const meetingCode = () => ended ? null : (MEETING_RE.exec(loc.pathname) || [])[1] || null;
  const rtc = (type, extra = {}) => {
    try { doc.documentElement.dispatchEvent(new CustomEvent('MeetMemo-rtc', { detail: { type, ...extra } })); } catch { /* page not ready */ }
  };
  const syncStats = () => { try { return self.MEETMEMO_SYNC?.stats?.() || null; } catch { return null; } };

  const engine = createMeetHealth({
    send: rtc,
    log: (m) => console.info(`[MeetMemo capture] ${m}`),
    onInterrupted: (snap) => {
      console.info('[MeetMemo capture] captions stopped; automatic recovery has not brought them back yet');
      try {
        self.MeetMemoBugs?.report?.({
          feature: 'transcription',
          platform: 'googlemeet',
          hint: 'caption googlemeet.inline.js',
          error: `Live captions stalled (${snap.reason || 'unknown'})`,
          description: 'Google Meet captions stopped arriving and automatic recovery has not restored them yet',
          logs: JSON.stringify({ ...snap, sync: syncStats() }, null, 1),
        });
      } catch { /* never let diagnostics break capture */ }
    },
  });

  // The bundle (content.js) checks this before starting its own watchdog, so only one runs.
  self.MEETMEMO_MEET_HEALTH = {
    snapshot: () => ({ ...engine.snapshot(), delayedTicks, hidden: doc.hidden === true, sync: syncStats() }),
    status: engine.status,
    retryNow: engine.retryNow,
  };

  doc.addEventListener('MeetMemo-captions-parsed', () => engine.onPacket());
  doc.documentElement.addEventListener('MeetMemo-message', (e) => {
    const d = e.detail;
    if (!d) return;
    if (d.type === 'speech' && Array.isArray(d.messages)) {
      engine.setPaused(self.MEETMEMO_SYNC?.isPaused?.() === true);
      // sync/content runs first and counts only newly accepted non-chat revisions.
      const stats = syncStats();
      if (stats?.acceptedRevisions != null) {
        if (stats.acceptedRevisions > seen) engine.onSpeech();
        seen = stats.acceptedRevisions;
      } else if (d.messages.some(m => m && m.type !== 'chat' && m.text?.trim())) engine.onSpeech();
    } else if (d.type === 'capture-health') {
      engine.onProbe(d);
      if (d.probeId === lastProbe && Date.now() - lastTick < engine.config.tickMs) check(false);
    } else if (d.type === 'captions-config-cleared') engine.onConfigCleared();
  });

  // Header status: shown only when something is wrong (healthy and paused states already show).
  let chip = null;
  const LABELS = { saving: 'Save delayed', reconnecting: 'Reconnecting…', interrupted: 'Captions stopped' };
  const TIPS = {
    saving: 'Some captions are still in this tab. Keep it open and click to retry saving.',
    reconnecting: 'MeetMemo is reconnecting to the live captions. Lines will continue in a moment.',
    interrupted: 'MeetMemo stopped receiving captions. Click to retry now (it keeps retrying by itself). If they do not come back, refresh the meeting tab.',
  };
  function render(status) {
    const show = status === 'reconnecting' || status === 'interrupted' || status === 'saving';
    if (!show) { if (chip) chip.hidden = true; return; }
    const tools = doc.querySelector('.mm-header-tools');
    if (!tools) return;
    if (!chip || !chip.isConnected) {
      chip = doc.createElement('button');
      chip.type = 'button';
      chip.className = 'mm-capture-status';
      chip.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (chip.dataset.state === 'saving') self.MEETMEMO_SYNC?.flush?.();
        else { engine.retryNow(); render(engine.tick()); }
      });
      tools.prepend(chip);
    }
    chip.hidden = false;
    chip.dataset.state = status;
    if (chip.textContent !== LABELS[status]) chip.textContent = LABELS[status];
    chip.title = TIPS[status];
    chip.setAttribute('aria-label', TIPS[status]);
  }

  let lastProbe = 0, lastTick = 0, delayedTicks = 0, seen = 0, waitingForFreshProbe = false;
  function check(force = false) {
    try {
      engine.setMeeting(meetingCode());
      engine.setPaused(self.MEETMEMO_SYNC?.isPaused?.() === true);
      const t = Date.now();
      const delayed = lastTick && t - lastTick > engine.config.probeTimeoutMs;
      if (delayed) delayedTicks++;
      lastTick = t;
      if (meetingCode() && t > lastProbe && (force || t - lastProbe >= engine.config.probeMs)) { lastProbe = t; rtc('meetmemoHealthProbe', { probeId: t }); }
      // After sleep the old probe is stale. Give the new getStats call one tick.
      if (delayed && !ended && !waitingForFreshProbe) {
        waitingForFreshProbe = true;
        return;
      }
      waitingForFreshProbe = false;
      const status = engine.tick();
      const stats = syncStats();
      const blocked = stats?.pendingAgeMs >= 10000 || stats?.stopped;
      render(blocked && ['transcribing', 'waiting'].includes(status) ? 'saving' : status);
    } catch (err) {
      console.info('[MeetMemo capture] monitor tick failed', err?.message || err);
    }
  }
  doc.documentElement.addEventListener('MeetMemo-rtc', ({ detail }) => {
    if (detail?.type === 'reportGoogleMeetCaptureSummary') ended = true;
    else if (detail?.type === 'configureGoogleMeetRemoteCaptions') ended = false;
    else return;
    check(true);
  });
  for (const name of ['visibilitychange', 'resume']) doc.addEventListener(name, () => check(true));
  for (const name of ['pageshow', 'online', 'focus']) self.addEventListener?.(name, () => check(true));
  check(true);
  setInterval(check, engine.config.tickMs);
})();
