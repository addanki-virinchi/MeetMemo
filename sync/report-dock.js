// MeetMemo F29: "Report a problem" button and the call log behind it (meeting-tab content script).
//
// A transcription fault is short and random, and by the time anyone looks it is over. So this keeps
// a rolling record of the call from the moment it starts, and the button in the panel header (left
// of Screenshot) turns that record into a report: one click, no console, no form. A click minutes
// after the fault still works, and so does a click after the tab was refreshed (sessionStorage).
//
// What is watched, per stage of a caption's way to the reader:
//   audio    "you" (microphone) and "others" (remote) separately, from the read-only page script
//            sync/meet-audio.js, asked once per tick. Google Meet only; elsewhere unknown.
//   capture  caption updates per side ("speech" events), and the stats() of the bundle's one Meet
//            watchdog (sync/meet-recovery.js, F24). This file only reads them: it never sends a
//            command to Meet and is not a second recovery mechanism.
//   panel    whether the newest captured lines are in the panel's list and, when the Transcript tab
//            is on screen and following, actually visible in it.
//   saving   MEETMEMO_SYNC.stats() and the upload status written by sync/worker.js.
//   space    whether the meeting has its full width back while the panel is collapsed (F30): the width
//            the page is told, and the strip rules of content.js as the browser applies them.
// Not a recording: no audio, video or words are kept, only timings and counts.
// Each tick turns these into at most one finding (evaluate()); findings are kept as episodes with a
// start and an end. The button gets an amber dot while a finding is active.
//
// Halts (F32): next to the findings, every time captions stop while people talk (from about 10 s of
// missed speech) is kept with its start, end, likely cause and what ended it, also when it repaired
// itself. They are written to chrome.storage.local per call and shown on halts.html, which loads this
// file for CAUSES and describeHalt(). They raise no dot and file no bug.
//
// Privacy: counts, times and states only. Caption text is compared in memory (the last three lines)
// and never stored; speakers are only "you" and "others", never names.
// Reports go to the internal bug tracker (debug/bug-tracker.js), in this browser only.
// Nothing in the caption path waits on this file. Not used on Upwork.
// Classic content script; load after sync/content.js.
(() => {
  const DEFAULTS = {
    tickMs: 5000,
    bucketMs: 60000, // one row of the report's timeline
    maxBuckets: 180, // three hours
    maxEpisodes: 40,
    voiceEnergyPerSec: 5e-4, // clear speech; quieter than this is treated as background noise
    sideMissingMs: 20000, // this much speech from one side without a caption -> that side is missing
    sideUnseenMs: 45000, // the same when that side has not had a single caption yet in this call
    sideQuietMs: 20000, // a side quiet for this long starts counting from zero (noise never adds up)
    otherSideMs: 60000, // the other side counts as "being transcribed" this long after a caption
    stalledMs: 20000, // speech, and no caption from anyone, for this long -> stalled
    settleMs: 4000, // a line gets this long to reach the panel before it is looked for
    lineFreshMs: 60000, // older lines are not looked for (the list may have moved on)
    panelMissingMs: 15000, // lines missing from the panel for this long -> display fault
    savingMs: 30000, // lines waiting this long for the extension's background -> saving fault
    lookBackMs: 30 * 60000, // how far back a click looks for a fault that is already over
    spaceMs: 8000, // collapsed, and the meeting still narrowed, for this long -> space fault
    spacePx: 100, // less than this is rounding, not the reserved strip
    haltMs: 8000, // speech without any caption for this long -> a halt (checked every tick)
    asleepMs: 90000, // no tick for this long -> the tab was frozen (a hidden tab still ticks once a minute)
    maxHalts: 100,
  };

  // What the reader sees. `now` / `past`: the headline while it is happening / after it ended.
  const FINDINGS = {
    paused: { feature: 'transcription', now: 'Transcription is paused', past: 'Transcription was paused', next: 'Press Resume in the panel header to continue.' },
    'you-missing': { feature: 'transcription', now: 'Your words are not being transcribed', past: 'Your words stopped being transcribed', next: 'Check that you are not muted in the meeting. If you are not, refresh the meeting tab.' },
    'others-missing': { feature: 'transcription', now: 'The other side is not being transcribed', past: 'The other side stopped being transcribed', next: 'Refresh the meeting tab. If they are sharing a video or music, this can be a false alarm.' },
    stalled: { feature: 'transcription', now: 'Captions have stopped for everyone', past: 'Captions stopped for everyone', next: 'MeetMemo keeps trying to reconnect. If nothing comes back in a minute, refresh the meeting tab.' },
    display: { feature: 'widget', now: 'Lines are captured but the panel is not showing them', past: 'The panel stopped showing captured lines', next: 'The lines are not lost. Open the transcript from the ••• menu, or refresh the meeting tab.' },
    space: { feature: 'widget', now: 'The meeting does not have its full width back', past: 'The meeting stayed narrow while the panel was collapsed', next: 'Expand and collapse the panel once. If the empty area stays, refresh the meeting tab.' },
    saving: { feature: 'saving', now: 'Lines are captured but not being saved', past: 'Lines were captured but not saved for a while', next: 'Refresh the meeting tab to reconnect MeetMemo.' },
    upload: { feature: 'saving', now: 'Lines are kept on this computer but not uploaded', past: 'Uploading failed for a while', next: 'Check your internet connection and that you are signed in. MeetMemo keeps retrying.' },
  };

  // Why captions halted, as far as the tab can tell. `fix` is for whoever repairs it.
  const CAUSES = {
    offline: { why: 'The meeting lost its connection', fix: 'Network. Captions can only return after Google Meet reconnects.' },
    asleep: { why: 'The tab was frozen (computer asleep, or Chrome suspended the tab)', fix: 'Nothing runs in a frozen tab. Not a caption fault.' },
    dropped: { why: 'Captions arrived but MeetMemo lost them before the panel', fix: 'Bug in MeetMemo: the path from googlemeet.inline.js to the MeetMemo-message event.' },
    unreadable: { why: 'Google Meet sent caption data that MeetMemo could not read', fix: 'Google Meet probably changed its caption format: check the decoder in googlemeet.inline.js.' },
    'channel-closed': { why: 'The caption connection to Google Meet was closed', fix: 'Reopening the caption data channels (sync/meet-recovery.js, googlemeet.inline.js).' },
    'control-closed': { why: 'The control connection to Google Meet was closed, so captions could not be requested again', fix: 'The media-session channel was gone: MeetMemo must find the new one.' },
    'meet-silent': { why: 'Connected, but Google Meet stopped sending captions', fix: 'The caption subscription probably lapsed: see how soon MeetMemo asked again, and whether that brought them back.' },
    unknown: { why: 'No caption arrived; the cause could not be measured', fix: '' },
  };

  const squash = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function span(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }

  const haltLine = (h, t) => {
    const d = describeHalt(h);
    return `- ${clock(h.from)} for ${span((h.to ?? t) - h.from)}${h.heardMs ? ` (${span(h.heardMs)} of speech)` : ''}: ${d.why}. ${d.end}.${h.state ? ` [${h.state}${h.hidden ? ', tab hidden' : ''}]` : ''}`;
  };
  // One halt in words, for the page and the report.
  function describeHalt(h) {
    const f = FINDINGS[h.cause];
    const why = f ? f.past : (CAUSES[h.cause] || CAUSES.unknown).why;
    let end = 'Had not come back when the call was left';
    if (h.end === 'paused') end = 'Transcription was paused';
    else if (h.end === 'woke') end = 'The tab woke up';
    else if (h.end === 'reloaded') end = 'Had not come back when the tab was refreshed or closed';
    else if (h.to && f) end = 'Working again';
    else if (h.to) {
      const tries = [h.requests && `${h.requests} caption request${h.requests > 1 ? 's' : ''}`, h.rebuilds && `${h.rebuilds} reconnect${h.rebuilds > 1 ? 's' : ''}`].filter(Boolean).join(' and ');
      end = tries ? `Came back ${span(h.to - h.actionAt)} after MeetMemo's last attempt (${tries})` : 'Came back by itself';
    } else if (h.requests || h.rebuilds) end += ` (${h.requests || 0} caption requests, ${h.rebuilds || 0} reconnects did not help)`;
    return { why, end, fix: f ? '' : (CAUSES[h.cause] || CAUSES.unknown).fix };
  }

  function createRecorder({ now = () => Date.now(), platform = 'googlemeet', config = {}, onFinding = () => {}, health = () => null } = {}) {
    const cfg = { ...DEFAULTS, ...config };
    const newSide = () => ({ lastVoiceAt: 0, lastCaptionAt: 0, owedMs: 0, owedFrom: 0, captions: 0 });
    let s;
    function reset(meeting = null) {
      s = {
        meeting, startedAt: now(), self: { id: null, name: null },
        you: newSide(), others: newSide(), lastCaptionAt: 0, lastVoiceAt: 0, owedMs: 0,
        audio: false, probe: null, probeAt: 0,
        lines: [], // the last three captured lines, in memory only: { id, text, at }
        panelBadSince: 0, panel: 'unknown', pendingSince: 0, offlineSince: 0,
        facts: {}, current: null, episodes: [], buckets: [],
        halts: [], halt: null, owedFrom: 0, tickAt: 0, healthy: null,
        space: null, spaceBadSince: 0, widths: [],
      };
    }
    reset();

    function bucket(t) {
      const at = Math.floor(t / cfg.bucketMs) * cfg.bucketMs;
      let b = s.buckets[s.buckets.length - 1];
      if (!b || b.at !== at) {
        b = { at, you: 0, others: 0, youCap: 0, othersCap: 0, flags: [] };
        s.buckets.push(b);
        if (s.buckets.length > cfg.maxBuckets) s.buckets.shift();
      }
      return b;
    }

    const knowsSelf = () => !!(s.self.id || s.self.name);
    const isSelf = (m) => (s.self.id != null && m.deviceId === s.self.id) || (!!s.self.name && m.deviceName === s.self.name);

    function onSelf(d) {
      if (d?.deviceId) s.self.id = d.deviceId;
      if (d?.deviceName) s.self.name = d.deviceName;
    }

    function onSpeech(messages) {
      const t = now();
      for (const m of messages || []) {
        if (!m || m.type === 'chat' || m.messageId == null || !String(m.text ?? '').trim()) continue;
        const mine = isSelf(m);
        const side = mine ? s.you : s.others;
        if (s.halt) endHalt(t, 'back');
        side.lastCaptionAt = t; side.owedMs = 0; side.captions += 1;
        s.lastCaptionAt = t; s.owedMs = 0;
        bucket(t)[mine ? 'youCap' : 'othersCap'] += 1;
        const id = String(m.messageId);
        s.lines = s.lines.filter((l) => l.id !== id);
        s.lines.push({ id, text: String(m.text), at: t });
        if (s.lines.length > 3) s.lines.shift();
      }
    }

    // p: { you, others } = audio energy so far (sync/meet-audio.js), -1 when not available.
    function onAudio(p) {
      const t = now();
      const prev = s.probe;
      const dt = t - s.probeAt;
      s.probe = p; s.probeAt = t;
      if (p.you >= 0 || p.others >= 0) s.audio = true;
      if (!prev || dt <= 0) return;
      const heardMs = Math.min(dt, 10000);
      let anyone = false;
      for (const name of ['you', 'others']) {
        if (!(p[name] >= 0 && prev[name] >= 0)) continue;
        if ((p[name] - prev[name]) / (dt / 1000) < cfg.voiceEnergyPerSec) continue;
        const side = s[name];
        if (t - side.lastVoiceAt > cfg.sideQuietMs) side.owedMs = 0;
        if (!side.owedMs) side.owedFrom = t;
        side.owedMs += heardMs;
        side.lastVoiceAt = t;
        bucket(t)[name] += heardMs;
        anyone = true;
      }
      if (anyone) {
        if (t - s.lastVoiceAt > cfg.sideQuietMs) s.owedMs = 0;
        if (!s.owedMs) s.owedFrom = t - heardMs;
        s.owedMs += heardMs;
        if (s.halt) s.halt.heardMs += heardMs;
        s.lastVoiceAt = t;
      }
    }

    // Is the newest captured line where it should be? facts.inStore / facts.onScreen take a list of
    // squashed line endings and answer true, false or null (cannot tell right now).
    function checkPanel(t, facts) {
      const due = s.lines.filter((l) => t - l.at >= cfg.settleMs && t - l.at <= cfg.lineFreshMs)
        .map((l) => squash(l.text).slice(-24)).filter((x) => x.length >= 6);
      if (!due.length) return;
      const stored = facts.inStore?.(due) ?? null;
      const shown = stored === false ? null : facts.onScreen?.(due) ?? null;
      if (stored === false || shown === false) {
        if (!s.panelBadSince) s.panelBadSince = t;
        s.panel = stored === false ? 'not in the panel list' : 'in the panel list but not visible';
      } else if (stored === true || shown === true) {
        s.panelBadSince = 0;
        s.panel = 'showing captured lines';
      }
    }

    // sp: { panel: 'collapsed' | 'open', real, told, strip } in px. told = the width the page sees,
    // strip = what our own CSS still takes. Only a collapsed panel owes the meeting its full width.
    function checkSpace(t, sp) {
      if (!sp?.real || !sp.panel) { s.space = null; s.spaceBadSince = 0; return; }
      const held = Math.max(sp.real - (sp.told || sp.real), sp.strip || 0);
      const cur = { at: t, panel: sp.panel, real: sp.real, told: sp.told || sp.real, strip: sp.strip || 0, held };
      const last = s.space;
      s.space = cur;
      if (!last || ['panel', 'real', 'held'].some((k) => last[k] !== cur[k])) {
        s.widths.push(cur);
        if (s.widths.length > 30) s.widths.shift();
      }
      if (sp.panel === 'collapsed' && held >= cfg.spacePx) s.spaceBadSince ||= t; else s.spaceBadSince = 0;
    }
    // Working or not, in one sentence, for the card and the report.
    function spaceLine(x = s.space) {
      if (!x) return '';
      if (x.held < cfg.spacePx) return `Screen space: OK. The meeting has the full ${x.real} px.`;
      if (x.panel === 'open') return `Screen space: ${x.held} px on the right are kept for the open panel. Collapse it to give them back.`;
      return `Screen space: NOT OK. The panel is collapsed, but the meeting is still ${x.held} px too narrow (${x.real - x.held} of ${x.real} px).`;
    }

    function evaluate(t, f) {
      if (f.paused) return 'paused';
      const sync = f.sync;
      if (sync?.stopped || (s.pendingSince && t - s.pendingSince >= cfg.savingMs)) return 'saving';
      if (s.offlineSince && t - s.offlineSince >= cfg.stalledMs) return 'stalled';
      if (s.audio && knowsSelf()) {
        for (const [name, other] of [['you', 'others'], ['others', 'you']]) {
          const need = s[name].captions ? cfg.sideMissingMs : cfg.sideUnseenMs;
          // Transcribed after this side's missing speech began; otherwise captions stopped for everyone.
          const otherWorks = s[other].lastCaptionAt > s[name].owedFrom && t - s[other].lastCaptionAt <= cfg.otherSideMs;
          if (otherWorks && s[name].owedMs >= need && t - s[name].lastVoiceAt <= cfg.sideQuietMs) return `${name}-missing`;
        }
      }
      if (s.audio && s.owedMs >= cfg.stalledMs && t - s.lastVoiceAt <= cfg.sideQuietMs
          && t - Math.max(s.lastCaptionAt, s.startedAt) >= cfg.stalledMs) return 'stalled';
      if (s.panelBadSince && t - s.panelBadSince >= cfg.panelMissingMs) return 'display';
      if (s.spaceBadSince && t - s.spaceBadSince >= cfg.spaceMs) return 'space';
      if (f.upload?.state === 'error') return 'upload';
      return null;
    }

    // ---- halts: every stop of the captions, short ones too, with cause and ending ----
    function keepHalt(h) {
      s.halts.push(h);
      if (s.halts.length > cfg.maxHalts) s.halts.shift();
      return h;
    }
    // Attempts of the one recovery mechanism (sync/meet-recovery.js) since captions last worked.
    function countTries(h, w) {
      if (!w) return;
      const base = s.healthy || {};
      h.requests = Math.max(0, (w.requests || 0) - (base.requests || 0));
      h.rebuilds = Math.max(0, (w.rebuilds || 0) - (base.rebuilds || 0));
      h.actionAt = h.requests || h.rebuilds ? w.lastActionAt || 0 : 0;
    }
    function endHalt(t, end) {
      if (end === 'back') countTries(s.halt, health() || s.facts.health);
      s.halt.to = t; s.halt.end = end;
      s.halt = null;
    }
    // The strongest evidence wins and stays: later samples also see what the recovery itself changed.
    const STRENGTH = ['unknown', 'meet-silent', 'control-closed', 'channel-closed', 'unreadable', 'dropped', 'offline'];
    function findCause(t, h, w) {
      if (s.offlineSince) return 'offline';
      if (!w) return 'unknown';
      if (w.lastRawAt > h.from && w.lastRawAt !== h.rawAt) { h.rawAt = w.lastRawAt; h.packets += 1; }
      if (w.lastParsedAt > h.from + 2000 && t - w.lastParsedAt >= 3000) return 'dropped';
      // A few packets that are not captions are normal after a request.
      if (h.packets >= 3 && !(w.lastParsedAt > h.from)) return 'unreadable';
      if (!h.rebuilds && ['closed', 'closing', 'missing'].includes(w.channel)) return 'channel-closed';
      if (['closed', 'closing', 'missing'].includes(w.media)) return 'control-closed';
      return 'meet-silent';
    }
    function trackHalt(t, f) {
      const slept = s.tickAt && t - s.tickAt >= cfg.asleepMs && s.lastCaptionAt <= s.tickAt;
      if (f.paused) { if (s.halt) endHalt(t, 'paused'); s.owedFrom = 0; return; }
      if (slept && !s.halt) keepHalt({ from: s.tickAt, to: t, end: 'woke', cause: 'asleep', heardMs: 0 });
      const w = f.health;
      if (!s.halt) {
        const offline = s.offlineSince && t - s.offlineSince >= cfg.haltMs;
        const silent = s.audio && s.owedMs >= cfg.haltMs && t - s.lastVoiceAt <= cfg.tickMs * 2 && s.owedFrom >= s.lastCaptionAt - cfg.tickMs;
        if (offline || silent) {
          const from = Math.max(s.lastCaptionAt, offline ? s.offlineSince : s.owedFrom);
          s.halt = keepHalt({ from, to: null, end: null, cause: 'unknown', heardMs: s.owedMs, packets: 0, never: !s.lastCaptionAt });
        } else if (!s.owedMs) s.healthy = w; // the attempts made from here on belong to the next halt
      }
      if (!s.halt) return;
      countTries(s.halt, w);
      const cause = findCause(t, s.halt, w);
      if (STRENGTH.indexOf(cause) > STRENGTH.indexOf(s.halt.cause)) s.halt.cause = cause;
      if (w) s.halt.state = `peer ${w.peer}, captions ${w.channel}, control ${w.media}`;
      if (f.hidden) s.halt.hidden = true;
    }
    // Everything that interrupted this call, oldest first. Findings about everyone's captions are
    // left out because the halts already cover them, and 'space' because it does not touch captions.
    function halts() {
      const other = s.episodes.filter((e) => !['stalled', 'paused', 'space'].includes(e.code)).map((e) => ({ from: e.from, to: e.to, end: e.to ? 'back' : null, cause: e.code, detail: e.detail }));
      return [...s.halts, ...other].sort((a, b) => a.from - b.from).map((h) => ({ ...h }));
    }
    const callInfo = () => ({ startedAt: s.startedAt, audio: s.audio });

    function detail(code) {
      if (code === 'stalled') {
        const h = s.facts.health;
        if (s.offlineSince) return 'The meeting itself lost its connection.';
        if (h && h.channel !== 'open' && h.channel !== 'unknown') return 'The caption connection to Google Meet is closed.';
        if (h?.lastRawAt && now() - h.lastRawAt <= cfg.stalledMs && now() - (h.lastParsedAt || 0) > cfg.stalledMs) return 'Captions arrive but MeetMemo cannot read them: Google Meet probably changed its caption format.';
        if (h) return 'People are talking, but Google Meet is sending MeetMemo no captions.';
        return 'People are talking, but no captions are coming through.';
      }
      if (code === 'you-missing') return 'Your microphone has sound and the other side is being transcribed, but no captions arrive for you.';
      if (code === 'others-missing') return 'There is sound from the other side and you are being transcribed, but no captions arrive for them.';
      if (code === 'display') return `Newest captured lines: ${s.panel}.`;
      if (code === 'space') return s.space.held === s.space.strip ? 'MeetMemo\'s layout rule for the open panel is still applied.' : `The meeting page is told the window is ${s.space.told} px wide; it is ${s.space.real} px.`;
      if (code === 'saving') return s.facts.sync?.stopped ? 'The extension was reloaded or updated during the call.' : 'The extension background is not answering.';
      if (code === 'upload') return s.facts.upload?.message ? `Server answer: ${s.facts.upload.message}` : 'The upload to the MeetMemo server failed.';
      return '';
    }

    // facts: { meeting, paused, sync, health, upload, inStore, onScreen, space }
    function tick(facts = {}) {
      const t = now();
      if ((facts.meeting || null) !== s.meeting) {
        const self = s.self; // reported once per page, sometimes before the meeting is known
        reset(facts.meeting || null);
        s.self = self;
      }
      s.facts = { paused: !!facts.paused, sync: facts.sync || null, health: facts.health || null, upload: facts.upload || null, hidden: !!facts.hidden };
      if (!s.meeting) return null;
      if (s.facts.paused) {
        // Captions are ignored on purpose while paused: nothing is owed afterwards.
        s.you.owedMs = 0; s.others.owedMs = 0; s.owedMs = 0; s.panelBadSince = 0; s.lines = [];
      } else checkPanel(t, facts);
      const y = s.facts.sync;
      // Waiting lines count only while no receipt arrives; a busy call always has a few in transit.
      if (y?.pending > 0 && !(y.lastReceiptAt && t - y.lastReceiptAt < cfg.tickMs * 2)) s.pendingSince ||= t; else s.pendingSince = 0;
      // 'missing' and 'closed' are the lobby and a call that ended, not a fault.
      if (['disconnected', 'failed'].includes(s.facts.health?.peer)) s.offlineSince ||= t; else s.offlineSince = 0;

      checkSpace(t, facts.space);
      trackHalt(t, s.facts);
      s.tickAt = t;
      const code = evaluate(t, s.facts);
      if (code !== (s.current?.code || null)) {
        if (s.current) s.current.to = t;
        s.current = null;
        if (code) {
          s.current = { code, from: t, to: null, detail: detail(code) };
          s.episodes.push(s.current);
          if (s.episodes.length > cfg.maxEpisodes) s.episodes.shift();
        }
      }
      if (s.current) {
        const b = bucket(t);
        if (!b.flags.includes(s.current.code)) b.flags.push(s.current.code);
        if (!s.current.reported && s.current.code !== 'paused') { s.current.reported = true; onFinding(s.current.code); }
      }
      return code;
    }

    // What to tell the person who clicked: the fault happening now, else the latest recent one.
    function verdict() {
      const t = now();
      const e = s.current
        || [...s.episodes].reverse().find((x) => x.code !== 'paused' && t - (x.to ?? t) <= cfg.lookBackMs);
      if (e) {
        const f = FINDINGS[e.code];
        const active = e === s.current;
        const when = active ? `Since ${clock(e.from)} (${span(t - e.from)}).` : `From ${clock(e.from)} to ${clock(e.to)} (${span(e.to - e.from)}). It is working again now.`;
        return { code: e.code, active, feature: f.feature, headline: active ? f.now : f.past, when, detail: e.detail, next: active ? f.next : '', space: spaceLine() };
      }
      const signedOut = s.facts.upload?.state === 'signed out';
      return {
        code: 'none', active: false, feature: 'transcription', headline: 'MeetMemo did not detect a fault', when: '',
        detail: s.audio ? 'Sound, captions, panel and saving all looked normal for both sides.'
          : 'Captions, panel and saving looked normal. MeetMemo cannot hear the audio here, so it cannot tell whether someone spoke without being transcribed.',
        next: signedOut ? 'You are signed out, so lines stay on this computer until you sign in.' : 'Wrong or missing single words come from the meeting\'s own captions.',
        space: spaceLine(),
      };
    }

    function report({ version = '', console: lines = [], picture = null } = {}) {
      const t = now();
      const v = verdict();
      const f = s.facts;
      const h = f.health;
      const ago = (x) => (x ? `${span(t - x)} ago` : 'never');
      const out = [
        `# MeetMemo call report: ${v.headline}`,
        [v.when, v.detail].filter(Boolean).join(' '),
        '',
        `- Reported: ${new Date(t).toISOString()} (${clock(t)} local)`,
        `- Platform: ${platform} · extension ${version || 'unknown'} · watched for ${span(t - s.startedAt)}`,
        `- Finding: ${v.code}${v.active ? ' (happening now)' : ''}`,
        '',
        '## State at the click',
        `- Your last caption: ${ago(s.you.lastCaptionAt)}; your last sound: ${s.audio ? ago(s.you.lastVoiceAt) : 'not measurable'}`,
        `- Others' last caption: ${ago(s.others.lastCaptionAt)}; their last sound: ${s.audio ? ago(s.others.lastVoiceAt) : 'not measurable'}`,
        `- Knows which captions are yours: ${knowsSelf() ? 'yes' : 'no (sides cannot be told apart)'}`,
        `- Panel: ${s.panel}`,
        `- Saving: ${f.sync ? JSON.stringify(f.sync) : 'unknown'}`,
        `- Upload: ${f.upload ? `${f.upload.state || 'unknown'}${f.upload.queued ? `, ${f.upload.queued} queued` : ''}${f.upload.message ? `, ${f.upload.message}` : ''}` : 'unknown'}`,
        `- Paused: ${f.paused ? 'yes' : 'no'}`,
        `- ${spaceLine() || 'Screen space: could not be measured'}`,
        ...(picture ? [`- Largest picture in the meeting: from ${picture.left} to ${picture.right} px across, window ${picture.window} px`] : []),
        '',
        '## Faults seen in this call',
        ...(s.episodes.length
          ? s.episodes.slice(-20).map((e) => `- ${clock(e.from)} to ${e.to ? clock(e.to) : 'now'} (${span((e.to ?? t) - e.from)}): ${e.code}. ${e.detail}`)
          : ['- none']),
        '',
        '## Every caption halt in this call, short ones too',
        ...(s.halts.length ? s.halts.slice(-20).map((h) => haltLine(h, t)) : ['- none']),
        '',
        '## Screen space, every change',
        ...(s.widths.length ? s.widths.slice(-12).map((x) => `- ${clock(x.at)} panel ${x.panel}: window ${x.real} px, page told ${x.told} px, strip rule ${x.strip} px`) : ['- not measured']),
        '',
        '## Minute by minute (seconds of sound / caption updates)',
        '| time | you | others | fault |',
        '|---|---|---|---|',
        ...s.buckets.slice(-45).map((b) => {
          const snd = (ms) => (s.audio ? Math.round(ms / 1000) : '?');
          return `| ${clock(b.at)} | ${snd(b.you)} / ${b.youCap} | ${snd(b.others)} / ${b.othersCap} | ${b.flags.join(', ')} |`;
        }),
      ];
      if (h) out.push('', '## Google Meet caption watchdog', '```json', JSON.stringify(h), '```');
      if (lines.length) out.push('', '## Capture and sync log', ...lines.map((l) => `- ${l}`));
      return out.join('\n').slice(0, 15000);
    }

    // For a tab refresh: everything the report needs, still counts and times only.
    const save = () => JSON.stringify({ v: 1, meeting: s.meeting, at: now(), startedAt: s.startedAt, episodes: s.episodes, buckets: s.buckets, halts: s.halts, widths: s.widths });
    function restore(json) {
      let d;
      try { d = JSON.parse(json); } catch { return false; }
      if (d?.v !== 1 || !d.meeting || d.meeting !== s.meeting || !Array.isArray(d.episodes) || !Array.isArray(d.buckets)) return false;
      s.startedAt = d.startedAt;
      s.episodes = [...d.episodes.map((e) => ({ ...e, to: e.to ?? d.at })), ...s.episodes].slice(-cfg.maxEpisodes);
      const before = Array.isArray(d.halts) ? d.halts.map((h) => (h.end ? h : { ...h, to: d.at, end: 'reloaded' })) : [];
      s.halts = [...before, ...s.halts].slice(-cfg.maxHalts);
      if (Array.isArray(d.widths)) s.widths = [...d.widths, ...s.widths].slice(-30);
      s.buckets = [...d.buckets.filter((b) => b.at < (s.buckets[0]?.at ?? Infinity)), ...s.buckets].slice(-cfg.maxBuckets);
      return true;
    }

    return { onSelf, onSpeech, onAudio, tick, halts, callInfo, verdict, report, save, restore, reset, meeting: () => s.meeting, config: cfg };
  }

  const HALTS_PREFIX = 'meetmemo_halts:'; // chrome.storage.local, one entry per call (its sync session id)
  self.MeetMemoReport = { createRecorder, FINDINGS, CAUSES, DEFAULTS, HALTS_PREFIX, describeHalt, haltLine, span, squash };

  // ---------------- meeting-tab glue ----------------
  const doc = self.document;
  const platform = self.MeetMemoPlatforms?.platformOf(self.location);
  if (!doc?.documentElement || !['googlemeet', 'zoom', 'msteams'].includes(platform) || self.MEETMEMO_REPORT) return;

  const STORE = 'meetmemo_call_record'; // sessionStorage: this tab only
  const version = (() => { try { return chrome.runtime.getManifest().version; } catch { return ''; } })();
  const attempt = (fn, fallback = null) => { try { return fn() ?? fallback; } catch { return fallback; } };

  const recorder = createRecorder({
    platform: self.MeetMemoPlatforms.NAMES[platform],
    health: () => attempt(() => self.MEETMEMO_MEET_RECOVERY.stats()),
    // Logged even if nobody clicks.
    onFinding: (code) => {
      if (!['stalled', 'you-missing', 'others-missing', 'display', 'space'].includes(code)) return;
      const f = FINDINGS[code];
      attempt(() => self.MeetMemoBugs?.report?.({ feature: f.feature, platform, error: f.past, description: f.past, logs: makeReport() }));
    },
  });
  const makeReport = () => recorder.report({
    version,
    picture: attempt(largestPicture),
    // Only capture and sync lines: other tags can quote meeting questions.
    console: attempt(() => self.MeetMemoBugs.recentConsole(), [])
      .filter((l) => /^\[MeetMemo (?:capture|sync)\]/.test(l.text)).slice(-10).map((l) => `${clock(l.t)} ${l.text.slice(0, 200)}`),
  });

  doc.documentElement.addEventListener('MeetMemo-message', (e) => {
    const d = e.detail;
    if (!d) return;
    if (d.type === 'speech') { if (!attempt(() => self.MEETMEMO_SYNC.isPaused(), false)) recorder.onSpeech(d.messages); }
    else if (d.type === 'self-device') recorder.onSelf(d);
  });
  doc.documentElement.addEventListener('MeetMemo-audio-levels', (e) => { if (e.detail) recorder.onAudio(e.detail); });

  // The panel's own list (newest blocks only: constant work however long the meeting is).
  function inStore(tails) {
    const tr = self.MEETMEMO_PANEL?.currentTranscript?.();
    if (!Array.isArray(tr?.blocks)) return null;
    const recent = squash(tr.blocks.slice(-15).map((b) => b?.transcript || '').join(' '));
    return tails.some((x) => recent.includes(x));
  }
  // What the reader can see. Unknown when the list is not on screen, not following, or translated.
  function onScreen(tails) {
    const list = doc.querySelector('.mm-transcript-scroll');
    if (!list || doc.visibilityState !== 'visible' || doc.querySelector('.mm-jump-live') || !list.clientHeight) return null;
    if (doc.querySelector('.mm-widget.mm-collapsed') || self.MEETMEMO_PANEL?.currentTranscript?.()?.translation) return null;
    const text = squash(list.textContent);
    return tails.some((x) => text.includes(x));
  }

  // ---- screen space (F30): is the strip reserved for the panel given back while it is collapsed? ----
  let told = 0; // Meet: the window width its own page sees (sync/meet-audio.js)
  doc.documentElement.addEventListener('MeetMemo-page-width', (e) => { told = e.detail?.told || 0; });
  // The rules content.js adds for the open panel, read back as the browser applies them.
  const STRIPS = {
    googlemeet: [['.crqnQb, .cNfpK', (c) => (/352px/.test(c.maxWidth) ? 352 : 0)]],
    zoom: [['#root', (c, el, real) => { const px = Math.round(real - el.getBoundingClientRect().width); return Math.abs(px - 356) < 3 ? px : 0; }]],
    msteams: [['#app, [data-tid="stage-layout"]', (c) => (c.marginRight === '352px' ? 352 : 0)]],
  };
  function space() {
    const real = self.innerWidth; // this script's own world: never the reduced width
    const panel = doc.querySelector('.mm-widget.mm-collapsed') ? 'collapsed' : doc.querySelector('.mm-widget') ? 'open' : null;
    if (!panel || !real) return null;
    const strip = Math.max(0, ...STRIPS[platform].map(([sel, px]) => { const el = doc.querySelector(sel); return el ? px(self.getComputedStyle(el), el, real) : 0; }));
    // zoom.inline.js takes the same 320px off, while this class is set.
    const sees = platform === 'zoom' && doc.body.classList.contains('MeetMemo-sidebar-on') ? real - 320 : platform === 'googlemeet' ? told : 0;
    return { panel, real, told: sees, strip };
  }
  // Only for a report: where the biggest tile or shared screen really is.
  function largestPicture() {
    let best = null;
    for (const el of doc.querySelectorAll('video, [data-participant-id]')) {
      const r = el.getBoundingClientRect();
      if (r.width * r.height > (best ? best.width * best.height : 0)) best = r;
    }
    return best && { left: Math.round(best.left), right: Math.round(best.right), window: self.innerWidth };
  }

  let upload = null; // this meeting's entry in the worker's upload status
  let uploadErrorAt = 0;
  async function readUpload(sessionId) {
    try {
      const key = self.MeetMemoSession?.STATUS_KEY || 'meetmemo_sync_status';
      const e = (await chrome.storage.local.get(key))[key]?.meetings?.[sessionId];
      const t = Date.now();
      if (e?.state === 'error') uploadErrorAt = t;
      else if (e?.state === 'saved') uploadErrorAt = 0;
      // While the server is down the status alternates between 'saving' and 'error' with every batch.
      if (e && e.state !== 'error' && uploadErrorAt && t - uploadErrorAt < 60000) return;
      if (e) upload = { state: e.state, queued: e.queued || 0, message: e.message || null };
      else upload = (await self.MeetMemoSession?.currentUser?.()) === null ? { state: 'signed out' } : null;
    } catch { /* extension reloaded */ }
  }

  // ---- the halt log shown on halts.html ----
  // Only this tab writes its own call's entry, so tabs never overwrite each other.
  const KEEP_CALLS = 40;
  let written = '';
  let writtenAt = 0;
  let pruned = false;
  async function writeHalts(m) {
    const items = recorder.halts();
    const mark = m.sessionId + JSON.stringify(items);
    const t = Date.now();
    if (mark === written && t - writtenAt < 60000) return;
    written = mark; writtenAt = t;
    const entry = { v: 1, platform, code: m.meetingCode, version, seenAt: t, ...recorder.callInfo(), items };
    try {
      const uid = (await self.MeetMemoSession?.currentUser?.())?.uid ?? null;
      await chrome.storage.local.set({ [HALTS_PREFIX + m.sessionId]: { ...entry, uid } });
      if (pruned || !chrome.storage.local.getKeys) return;
      pruned = true;
      const keys = (await chrome.storage.local.getKeys()).filter((k) => k.startsWith(HALTS_PREFIX));
      if (keys.length <= KEEP_CALLS) return;
      const all = Object.entries(await chrome.storage.local.get(keys)).sort((a, b) => b[1].seenAt - a[1].seenAt);
      await chrome.storage.local.remove(all.slice(KEEP_CALLS).map(([k]) => k));
    } catch { written = ''; /* storage busy or extension reloaded: the next tick tries again */ }
  }

  let restored = false;
  function sample() {
    const m = attempt(() => self.MEETMEMO_SYNC.currentMeeting());
    if (m) readUpload(m.sessionId);
    // The page answers the width at once and the loudness a moment later (used by the next tick).
    if (platform === 'googlemeet') doc.documentElement.dispatchEvent(new CustomEvent('MeetMemo-audio-probe'));
    // MEETMEMO_SYNC reports no meeting once it has stopped; the call itself is still the same one.
    const sync = attempt(() => self.MEETMEMO_SYNC.stats());
    const code = recorder.tick({
      meeting: m?.meetingCode || (sync?.stopped ? recorder.meeting() : null),
      paused: attempt(() => self.MEETMEMO_SYNC.isPaused(), false),
      sync,
      health: attempt(() => { const { sync: _, ...h } = self.MEETMEMO_MEET_RECOVERY.stats(); return h; }),
      upload,
      hidden: doc.visibilityState === 'hidden',
      inStore: (x) => attempt(() => inStore(x)),
      onScreen: (x) => attempt(() => onScreen(x)),
      space: attempt(space),
    });
    if (recorder.meeting()) {
      if (!restored) { restored = true; attempt(() => recorder.restore(sessionStorage.getItem(STORE))); }
      attempt(() => sessionStorage.setItem(STORE, recorder.save()));
      if (m) writeHalts(m);
    }
    return code;
  }

  // Saves through the tracker's own port, which answers with the new bug's id.
  function saveReport(v, logs) {
    return new Promise((resolve) => {
      let port;
      const done = (id) => { clearTimeout(timer); attempt(() => port.disconnect()); resolve(id); };
      const timer = setTimeout(() => done(null), 5000);
      try {
        port = chrome.runtime.connect({ name: self.MeetMemoBugs.PORT_NAME });
        port.onDisconnect.addListener(() => { void chrome.runtime.lastError; done(null); });
        port.onMessage.addListener((r) => done(r?.ok ? r.data?.id || null : null));
        port.postMessage({
          reqId: 1, op: 'add', args: { bug: {
            platform, feature: v.feature, description: `Reported in a call: ${v.headline}`,
            error: [v.headline, v.when, v.detail].filter(Boolean).join('\n'), logs,
            context: { where: 'Meeting tab', url: `${self.location.origin}${self.location.pathname}`, version, userAgent: self.navigator?.userAgent || '' },
          } },
        });
      } catch { done(null); }
    });
  }

  // ---- result card: its own shadow root on the page, so the panel's clipping cannot cut it ----
  const CARD_CSS = `
    :host { all: initial; position: fixed; z-index: 2147483647; width: 316px; max-width: calc(100vw - 16px); }
    .card { box-sizing: border-box; padding: 14px; border: 1px solid #3f4248; border-radius: 14px; background: #26282c; color: #e9eaed;
      font: 400 13px/1.45 'Google Sans', 'Segoe UI', Roboto, system-ui, sans-serif; box-shadow: 0 10px 30px rgba(0,0,0,.45); }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .saved { color: #66dd95; font-weight: 600; font-size: 12px; } .saved.bad { color: #ffb057; }
    h2 { margin: 0 0 4px; font-size: 15px; line-height: 1.3; font-weight: 600; }
    p { margin: 0 0 8px; color: #c3c6cc; } p.next { color: #e9eaed; }
    button { font: inherit; cursor: pointer; }
    .copy { width: 100%; min-height: 34px; margin-top: 4px; border: 0; border-radius: 9px; background: #66dd95; color: #0e2a19; font-weight: 600; }
    .x { width: 26px; height: 26px; border: 0; border-radius: 50%; background: transparent; color: #c3c6cc; font-size: 17px; line-height: 1; }
    .x:hover { background: #34363c; }
    button:focus-visible { outline: 2px solid #66dd95; outline-offset: 2px; }`;
  let card = null;
  function closeCard() { card?.remove(); card = null; button?.setAttribute('aria-expanded', 'false'); }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* page policy: fall back */ }
    const ta = doc.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    doc.body.append(ta); ta.select();
    const ok = attempt(() => doc.execCommand('copy'), false);
    ta.remove();
    return ok;
  }

  function showCard(v, text, id) {
    closeCard();
    const el = (tag, cls, txt) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (txt) n.textContent = txt; return n; };
    card = el('div');
    const root = card.attachShadow({ mode: 'open' });
    const box = el('div', 'card');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Problem report');
    const top = el('div', 'top');
    const x = el('button', 'x', '×');
    x.setAttribute('aria-label', 'Close');
    x.addEventListener('click', () => { closeCard(); button?.focus(); });
    top.append(el('span', id ? 'saved' : 'saved bad', id ? `Report saved · ${id}` : 'Could not save it. Copy it instead.'), x);
    const c = el('button', 'copy', 'Copy report');
    c.addEventListener('click', async () => { c.textContent = (await copy(text)) ? 'Copied. Paste it to Claude.' : 'Could not copy'; });
    box.append(top, el('h2', '', v.headline));
    const why = [v.when, v.detail].filter(Boolean).join(' ');
    if (why) box.append(el('p', '', why));
    if (v.next) box.append(el('p', 'next', v.next));
    if (v.space && v.code !== 'space') box.append(el('p', '', v.space));
    box.append(c);
    box.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { closeCard(); button?.focus(); } });
    root.append(Object.assign(el('style'), { textContent: CARD_CSS }), box);
    doc.documentElement.append(card);
    const r = button.getBoundingClientRect();
    card.style.top = `${Math.round(Math.min(r.bottom + 8, Math.max(8, self.innerHeight - box.offsetHeight - 8)))}px`;
    card.style.left = `${Math.round(Math.max(8, Math.min(r.right - card.offsetWidth + 40, self.innerWidth - card.offsetWidth - 8)))}px`;
    button.setAttribute('aria-expanded', 'true');
    c.focus();
  }

  // ---- header button ----
  let button = null;
  let busy = false;
  async function onClick(e) {
    e.stopPropagation(); // the header itself drags and collapses the panel
    if (busy) return;
    if (card) { closeCard(); return; }
    busy = true;
    button.setAttribute('aria-busy', 'true');
    try {
      update(sample());
      const v = recorder.verdict();
      const text = makeReport();
      showCard(v, text, await saveReport(v, text));
    } finally { busy = false; button.setAttribute('aria-busy', 'false'); }
  }
  const ICON = ['M5 21V4', 'M5 5c4-2.5 8 2.5 14 0v9c-6 2.5-10-2.5-14 0']; // flag
  function makeButton() {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'mm-report';
    b.setAttribute('aria-haspopup', 'dialog');
    b.setAttribute('aria-expanded', 'false');
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    for (const [k, val] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, val);
    for (const d of ICON) { const p = doc.createElementNS(NS, 'path'); p.setAttribute('d', d); svg.append(p); }
    b.append(svg);
    b.addEventListener('click', onClick);
    return b;
  }
  function update(code) {
    if (!button) return;
    const alert = code && code !== 'paused';
    button.dataset.state = alert ? 'alert' : 'ok';
    const label = alert ? `${FINDINGS[code].now}. Click to save a report` : 'Report a problem with the transcript';
    if (button.title !== label) { button.title = label; button.setAttribute('aria-label', label); }
  }
  function mount() {
    if (button?.isConnected) return;
    const shot = doc.querySelector('[data-meetmemo-shot]');
    if (!shot?.parentNode) return;
    button ||= makeButton();
    shot.parentNode.insertBefore(button, shot);
  }

  // The button needs the tracker: a build without it (internalBugTracker: false) gets no button.
  let enabled = true;
  attempt(() => chrome.storage.local.get(self.MeetMemoBugs.ENABLED_KEY)
    .then((r) => { if (r[self.MeetMemoBugs.ENABLED_KEY] === false) { enabled = false; closeCard(); button?.remove(); } }, () => {}));

  let last = 0;
  setInterval(() => {
    try {
      if (enabled) mount(); // without the tracker there is no button, but halts are still logged
      if (card && !button?.isConnected) closeCard();
      const t = Date.now();
      if (t - last >= DEFAULTS.tickMs) { last = t; update(sample()); }
    } catch (err) { console.info('[MeetMemo capture] call log tick failed', err?.message || err); }
  }, 1000);

  self.MEETMEMO_REPORT = { recorder, sample };
})();
