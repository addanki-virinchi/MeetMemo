// Shared display helpers for the extension pages (history, transcript, popup).
// Classic script: defines self.MeetMemoFormat. No network, no storage.
(() => {
  const PLATFORMS = { googlemeet: 'Google Meet', msteams: 'Microsoft Teams', zoom: 'Zoom', upwork: 'Upwork' };

  // Firestore timestamps arrive as { _seconds } or { seconds } depending on the SDK version.
  function toDate(t) {
    if (t === null || t === undefined || t === '') return null;
    const s = t.seconds ?? t._seconds;
    const d = typeof s === 'number' ? new Date(s * 1000) : new Date(t);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Meetings saved by sync/content.js are titled "<Platform> <code> — <date>" (e.g. "Zoom 81234567890 — …").
  // Show the meeting code as the heading in that case, and a custom title otherwise.
  function meetingHeading(m) {
    const platform = PLATFORMS[m?.platform] || 'Meeting';
    const code = m?.meetingCode || '';
    const raw = String(m?.title || '').trim();
    const generated = !raw || raw === 'Untitled meeting' || /^(Google Meet|Microsoft Teams|Zoom|Upwork)\s+\S+\s+—\s/.test(raw);
    return { platform, code, title: generated ? (code || 'Untitled meeting') : raw, isCustom: !generated };
  }

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function dayLabel(d, now = new Date()) {
    if (!d) return 'Unknown date';
    const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
    if (sameDay(d, now)) return 'Today';
    if (sameDay(d, yesterday)) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  }

  const longDate = (d) => (d ? d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '');
  const time = (d) => (d ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '');
  const clock = (d) => (d ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '');

  function duration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 60000) return 'under 1 min';
    const min = Math.round(ms / 60000);
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    const rest = min % 60;
    return rest ? `${h} h ${rest} min` : `${h} h`;
  }

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }

  // Stable colour slot (0-5) per speaker name, used as a CSS class suffix.
  function speakerSlot(name) {
    let h = 0;
    for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return h % 6;
  }

  // Languages offered for reading/translating transcripts and for Ask Meet Memo answers.
  // Whether a pair is actually available is checked at runtime (Chrome's on-device Translator).
  const LANGUAGES = [
    ['ar', 'Arabic'], ['bn', 'Bengali'], ['bg', 'Bulgarian'], ['zh', 'Chinese (Simplified)'], ['zh-Hant', 'Chinese (Traditional)'],
    ['hr', 'Croatian'], ['cs', 'Czech'], ['da', 'Danish'], ['nl', 'Dutch'], ['en', 'English'], ['fi', 'Finnish'],
    ['fr', 'French'], ['de', 'German'], ['el', 'Greek'], ['he', 'Hebrew'], ['hi', 'Hindi'], ['hu', 'Hungarian'],
    ['id', 'Indonesian'], ['it', 'Italian'], ['ja', 'Japanese'], ['kn', 'Kannada'], ['ko', 'Korean'], ['lt', 'Lithuanian'],
    ['mr', 'Marathi'], ['no', 'Norwegian'], ['pl', 'Polish'], ['pt', 'Portuguese'], ['ro', 'Romanian'], ['ru', 'Russian'],
    ['sk', 'Slovak'], ['sl', 'Slovenian'], ['es', 'Spanish'], ['sv', 'Swedish'], ['ta', 'Tamil'], ['te', 'Telugu'],
    ['th', 'Thai'], ['tr', 'Turkish'], ['uk', 'Ukrainian'], ['vi', 'Vietnamese'],
  ].map(([code, name]) => ({ code, name }));
  const languageName = (code) => LANGUAGES.find((l) => l.code === code)?.name || code;

  // User preferences shared by the settings page, the transcript reader and Ask Meet Memo.
  const PREFS_KEY = 'meetmemo_prefs';
  const DEFAULT_PREFS = { readingLanguage: '', aiLanguage: '', aiPanelOpen: true };
  async function getPrefs() {
    try {
      const v = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
      return { ...DEFAULT_PREFS, ...(v && typeof v === 'object' ? v : {}) };
    } catch { return { ...DEFAULT_PREFS }; }
  }
  async function setPrefs(patch) {
    const next = { ...(await getPrefs()), ...patch };
    await chrome.storage.local.set({ [PREFS_KEY]: next });
    return next;
  }

  // ---- Plain-text export (transcript reader's Download, Meetings page export) ----

  const transcriptLine = (s, text = s.text) => `[${new Date(s.ts).toLocaleTimeString()}] ${s.speaker || 'Unknown speaker'}: ${text}`;

  // One meeting as .txt: a short header, a blank line, then one line per saved segment.
  // `texts` (same order as `items`) replaces the saved text, e.g. a translation; `note` is an
  // extra header line. No "Exported from" footer here: exportFile() adds it once per file.
  function transcriptText(meeting, items, { texts = null, note = '' } = {}) {
    const heading = meetingHeading(meeting);
    const created = toDate(meeting?.createdAt);
    const head = [
      heading.isCustom ? heading.title : `${heading.platform} meeting ${heading.title}`,
      created ? created.toLocaleString() : '',
      note,
    ].filter(Boolean);
    const body = items.length ? items.map((s, i) => transcriptLine(s, texts?.[i] ?? s.text)).join('\n') : '(No transcript lines were saved for this meeting.)';
    return `${head.join('\n')}\n\n${body}\n`;
  }

  // Version 3 Cards saved with the meeting (GET /ai/cards → all), as a section after the
  // transcript: each card's text, kind, source lines, rank, timestamps, and whether it was opened,
  // dismissed or never seen. `items` (the transcript) gives the source lines their times.
  const CARD_TYPES = { client_question: 'client question', worry: 'worry', number: 'number', unanswered: 'unanswered question', promise: 'promise', ask: 'question to ask' };
  function cardsText(cards, items = []) {
    if (!Array.isArray(cards) || !cards.length) return '';
    const at = (ms) => (ms ? new Date(ms).toLocaleTimeString() : '');
    const tsOf = new Map(items.map((s) => [s.id, s.ts]));
    const rows = cards.map((c, i) => {
      const state = c.opened ? 'opened' : c.dismissed ? 'dismissed' : c.seen ? 'seen, not opened' : 'never seen';
      const kind = c.kind === 'ask' ? `Ask${c.best ? ' (best)' : ''}` : `Answer · ${CARD_TYPES[c.type] || c.type}`;
      const head = `${i + 1}. [${kind}${(c.mentions || 1) >= 2 ? ` ×${c.mentions}` : ''}] ${c.text}`;
      const detail = [
        `   ${state} · status ${c.status}${c.rank ? ` · last rank ${c.rank} (${c.points} points)` : ''}`,
        c.question && c.question !== c.text ? `   Question: ${c.question}` : null,
        c.spoken?.say ? `   Said: ${c.spoken.say}` : null,
        c.spoken?.ask ? `   Then ask: ${c.spoken.ask}` : null,
        c.spoken?.why ? `   Why ask: ${c.spoken.why}` : null,
        c.spoken?.listenFor ? `   Listen for: ${c.spoken.listenFor}` : null,
        c.sources?.length ? `   Source lines: ${c.sources.map((id) => at(tsOf.get(id)) || id).join(', ')}` : null,
        `   Created ${at(c.createdAt)}${c.closedAt ? ` · closed ${at(c.closedAt)}` : ''}${c.reopenedAt ? ` · reopened ${at(c.reopenedAt)}` : ''}${c.openedAt ? ` · opened ${at(c.openedAt)}` : ''}${c.dismissedAt ? ` · dismissed ${at(c.dismissedAt)}` : ''}${c.seenAt ? ` · seen ${at(c.seenAt)}` : ''}`,
      ].filter(Boolean);
      return [head, ...detail].join('\n');
    });
    return `\nCards (${cards.length})\n\n${rows.join('\n')}\n`;
  }

  // Several meetings' texts in one file, separated by a rule; footer once at the end.
  const exportFile = (parts) => `${parts.join(`\n${'='.repeat(60)}\n\n`)}\nExported from MeetMemo\n`;

  // Safe file name: "MeetMemo <title> <yyyy-mm-dd>[ suffix].txt".
  function exportFileName(label, date, suffix = '') {
    const stamp = date ? date.toISOString().slice(0, 10) : 'transcript';
    return `MeetMemo ${label} ${stamp}${suffix ? ` ${suffix}` : ''}.txt`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').slice(0, 180);
  }

  // Hands a text file to the browser's download flow (extension pages only).
  function downloadText(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  self.MeetMemoFormat = {
    PLATFORMS, LANGUAGES, languageName, PREFS_KEY, getPrefs, setPrefs, toDate, meetingHeading, dayLabel, longDate, time, clock, duration, initials, speakerSlot,
    transcriptLine, transcriptText, cardsText, exportFile, exportFileName, downloadText,
  };
})();
