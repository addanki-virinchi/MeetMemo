// Upwork video meetings (www.upwork.com/nx/meeting/<id>): live captions adapter.
//
// Upwork's own calls show live captions (Uma transcription) in the meeting page's "Captions"
// feed: ul.transcript-scroller > li.transcript-feed-item, one item per utterance holding the
// speaker's name, a clock time ("7:16 PM") and the text, which Upwork revises in place while the
// person is still talking. This script reads that feed and emits the same "MeetMemo-message"
// events as the other platforms' adapters (googlemeet/zoom/msteams .inline.js), so the panel
// (content.js) and transcript sync (sync/content.js) handle Upwork like any other platform:
//   { type: 'deviceinfo', deviceId, deviceName }                     once per speaker
//   { type: 'speech', messages: [{ deviceId, deviceName, messageId, messageVersion, text }] }
//
// The feed is part of the page's DOM, so no page-world script is needed (unlike Zoom/Teams,
// whose captions live inside the app's JavaScript state). Nothing is read from Upwork besides
// the caption feed; MeetMemo still never records audio. Captions exist only while Upwork's
// transcription is on (the meeting host controls it).
//
// Also exposes self.MEETMEMO_UPWORK for the panel bundle (content.js JL/xf patches): the
// current meeting id, read from the URL on every call, so in-app navigation into or out of a
// meeting starts or ends the panel's meeting without a page reload.
// Classic content script; requires sync/platforms.js. Does nothing on other sites.
(() => {
  const P = self.MeetMemoPlatforms;
  if (!P || P.platformOf(location) !== 'upwork') return;
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  if (self.MEETMEMO_UPWORK?.alive()) return; // already running (static + programmatic injection)
  self.MEETMEMO_UPWORK?.stop(); // left over from before an extension update

  const ITEM_SEL = 'li.transcript-feed-item, .transcript-scroller > li, [class*="transcript-feed-item"]';
  const TIME = /^\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]\.?\s?m\.?)?$/i;
  const SCAN_MS = 150; // coalesces bursts of caption edits
  const MAX_TEXT = 10000;

  const meetingId = () => P.meetingCode('upwork', location);

  // Per meeting: id -> last emitted { text, speaker }. Speakers announced once per tab.
  let current = null;
  let sent = new Map();
  const announced = new Set();
  let version = 0;

  const emit = (detail) => document.documentElement.dispatchEvent(new CustomEvent('MeetMemo-message', { detail }));

  // Text pieces of an item in document order, e.g. ["AV", "Ada Lovelace", "7:16 PM", "Hello"].
  function pieces(li) {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) { const t = c.textContent.replace(/\s+/g, ' ').trim(); if (t) out.push(t); }
        else if (c.nodeType === 1 && !/^(SCRIPT|STYLE|svg|BUTTON)$/i.test(c.tagName)) walk(c);
      }
    };
    walk(li);
    return out;
  }

  // { speaker, time, text } of one feed item. The speaker is the piece just before the clock
  // time (anything earlier, such as avatar initials, is ignored); the text is everything after.
  // An item without a time (a follow-up line) belongs to the previous item's speaker.
  function parse(li, prevSpeaker) {
    const parts = pieces(li);
    const t = parts.findIndex((p) => TIME.test(p));
    if (t === -1) return { speaker: prevSpeaker || '', time: '', text: parts.join(' ') };
    return { speaker: t > 0 ? parts[t - 1] : (prevSpeaker || ''), time: parts[t], text: parts.slice(t + 1).join(' ') };
  }

  // Ids come from what Upwork shows: time + speaker + ordinal among the feed's items with the
  // same time and speaker. The same utterance keeps its id when Upwork re-renders the feed
  // (new elements, same content) or when the tab is reloaded and the feed is shown again, so
  // the saved line is updated, never duplicated.
  const baseOf = (p) => `upw:${p.time || '-'}|${p.speaker || '-'}`.slice(0, 180);

  function scan() {
    timer = null;
    const code = meetingId();
    if (code !== current) { current = code; sent = new Map(); }
    if (!code) return; // not in a meeting (in-app navigation away)
    const messages = [];
    const ordinals = new Map();
    let prevSpeaker = '';
    for (const li of document.querySelectorAll(ITEM_SEL)) {
      const p = parse(li, prevSpeaker);
      if (p.speaker) prevSpeaker = p.speaker;
      const base = baseOf(p);
      const n = ordinals.get(base) || 0;
      ordinals.set(base, n + 1);
      const text = p.text.slice(0, MAX_TEXT);
      if (!text) continue;
      const id = `${base}#${n}`;
      const name = p.speaker || 'Unknown speaker';
      const last = sent.get(id);
      if (last && last.text === text) continue;
      sent.set(id, { text });
      if (!announced.has(name)) { announced.add(name); emit({ type: 'deviceinfo', deviceId: name, deviceName: name }); }
      // Strictly increasing per tab, so a later edit always wins over an earlier one.
      version = Math.max(version + 1, Date.now());
      messages.push({ deviceId: name, deviceName: name, messageId: id, messageVersion: version, text });
    }
    if (messages.length) emit({ type: 'speech', messages });
  }

  let timer = null;
  const schedule = () => { if (!timer) timer = setTimeout(scan, SCAN_MS); };
  let observer = null;
  let poll = null;
  function start() {
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    poll = setInterval(schedule, 1000); // URL changes (in-app navigation) don't touch the DOM by themselves
    schedule();
  }
  if (document.documentElement) start();
  else document.addEventListener('readystatechange', start, { once: true });

  self.MEETMEMO_UPWORK = {
    alive,
    meetingId,
    stop() { observer?.disconnect(); clearInterval(poll); clearTimeout(timer); },
    _scan: scan, // tests
  };
})();
