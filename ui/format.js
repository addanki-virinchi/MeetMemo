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

  // Who spoke, without the user (`userName`, the account's name): the title of a meeting that has no title
  // of its own, and the name of its download. "Only you" is said only when every line was looked at.
  const words = (s) => String(s || '').replace(/\s*[([][^)\]]*[)\]]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  function isUser(speaker, userName) {
    const a = words(speaker);
    if (a.length === 1 && ['you', 'me'].includes(a[0])) return true;
    const b = words(userName);
    if (!a.length || !b.length || a[0] !== b[0]) return false;
    const [short, long] = a.length < b.length ? [a, b] : [b, a];
    return short.every((w) => long.includes(w));
  }
  const isNobody = (speaker) => /^(unknown( speaker)?|speaker( \d+)?|participant|guest)?$/i.test(String(speaker || '').trim());
  function peopleTitle(segments, userName, complete) {
    const names = [...new Set(segments.map((s) => String(s.speaker || '').trim()).filter((n) => !isNobody(n)))];
    const others = names.filter((n) => !isUser(n, userName));
    if (others.length) return others.slice(0, 3).join(', ') + (others.length > 3 ? ` +${others.length - 3}` : '');
    return names.length && complete ? 'Only you' : '';
  }

  // The client's name if anybody else spoke, else the meeting's title or code.
  const downloadLabel = (meeting, items, user) => peopleTitle(items, user?.displayName) || meetingHeading(meeting).title;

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
  // `texts` (same order as `items`) replaces the saved text, e.g. a translation; `people` and `note`
  // are extra header lines (the date stays the second line: the replay tools read it there). No "Exported from" footer here: exportFile() adds it once per file.
  function transcriptText(meeting, items, { texts = null, people = '', note = '' } = {}) {
    const heading = meetingHeading(meeting);
    const created = toDate(meeting?.createdAt);
    const head = [
      heading.isCustom ? heading.title : `${heading.platform} meeting ${heading.title}`,
      created ? created.toLocaleString() : '',
      people ? `With: ${people}` : '',
      note,
    ].filter(Boolean);
    const body = items.length ? items.map((s, i) => transcriptLine(s, texts?.[i] ?? s.text)).join('\n') : '(No transcript lines were saved for this meeting.)';
    return `${head.join('\n')}\n\n${body}\n`;
  }

  const MODEL_NAMES = { 'claude-haiku-5-5': 'Haiku 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-sonnet-5-6': 'Sonnet 5.6', 'claude-opus-5-5': 'Opus 5.5', 'claude-opus-5-6': 'Opus 5.6' };
  const modelLabel = (model, effort) => [MODEL_NAMES[model] || model, effort ? `${effort} effort` : null].filter(Boolean).join(', ');
  const clockAt = (ms) => (ms ? new Date(ms).toLocaleTimeString() : '');
  // Multi-line model text stays inside its numbered entry.
  const indent = (t) => String(t || '').trim().replace(/\r?\n/g, '\n      ');
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // The meeting's Claude interaction history (GET /ai/claude-log → entries, oldest first), as a
  // section after the transcript: every Q / A / Concerns / Close
  // click and every question asked (Ask me anything in the call, Ask Meet Memo on the transcript
  // page), each with Claude's answer and the model that wrote it. Citations become line times.
  const ACTION_NAMES = { answer: 'Answer', next: 'Question to ask', concerns: 'Concerns', close: 'Close' };
  function claudeText(entries, items = []) {
    if (!Array.isArray(entries) || !entries.length) return '';
    const tsOf = new Map(items.map((s) => [s.id, s.ts]));
    const cites = (text, citations = []) => String(text || '').replace(/\s?\[\[cite:(\d+)\]\]/g, (_, n) => {
      const ts = tsOf.get(citations[Number(n)]);
      return ts ? ` [${clockAt(ts)}]` : '';
    });
    const rows = entries.map((e, i) => {
      // The Concerns button on an older server is saved as a question (sync/assist-worker.js).
      const pressed = e.kind === 'ask' && /^Address their main open concern\. /.test(e.question || '');
      const what = pressed ? ACTION_NAMES.concerns : e.kind === 'ask'
        ? (e.source === 'meeting' ? 'Ask me anything' : e.source === 'transcript' ? 'Ask Meet Memo (transcript page)' : 'Question about this meeting')
        : ACTION_NAMES[e.kind] || e.kind;
      const model = modelLabel(e.model, e.effort);
      const out = [`${i + 1}. [${clockAt(e.at) || 'time unknown'}] ${what}${model ? ` · ${model}` : ''}`];
      if (e.kind === 'ask') {
        if (!pressed) out.push(`   You asked: ${indent(e.question) || '(pictures only)'}${e.images ? ` (with ${plural(e.images, 'picture')})` : ''}`);
        if (e.text) {
          out.push(`   Claude: ${indent(cites(e.text, e.citations))}`);
          if (e.status && e.status !== 'complete') out.push(`   Status: ${e.status.replace(/_/g, ' ')}`);
        } else out.push('   Claude: (no answer was saved)');
      } else {
        if (e.kind === 'answer') out.push(`   Client asked: ${e.found === false || !e.question ? '(no open client question found)' : indent(e.question)}`);
        if (e.concern) out.push(`   Concern: ${indent(e.concern)}`);
        out.push(`   Claude: ${indent(e.text)}`);
        if (e.why) out.push(`   Why: ${indent(e.why)}`);
        if (e.nextStep) out.push(`   Next step: ${indent(e.nextStep)}`);
      }
      return out.join('\n');
    });
    return `\nClaude (${plural(entries.length, 'interaction')})\n\n${rows.join('\n\n')}\n`;
  }

  // Several meetings' texts in one file, separated by a rule; footer once at the end.
  const exportFile = (parts) => `${parts.join(`\n${'='.repeat(60)}\n\n`)}\nExported from MeetMemo\n`;

  // Safe file name: "MeetMemo <title> <yyyy-mm-dd>[ suffix].txt". The day is the user's own: in UTC an
  // evening call in America would be dated tomorrow.
  function exportFileName(label, date, suffix = '') {
    const two = (n) => String(n).padStart(2, '0');
    const stamp = date ? `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}` : 'transcript';
    return `MeetMemo ${label} ${stamp}${suffix ? ` ${suffix}` : ''}.txt`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').slice(0, 180);
  }

  // A download is one ZIP with these two files. The transcript is never mixed into the Claude file.
  const sections = ['Transcript', 'Claude'];

  async function exportParts(api, meeting, items, user, options = {}) {
    const people = peopleTitle(items, user?.displayName);
    const header = [meetingHeading(meeting).title, toDate(meeting.createdAt)?.toLocaleString(), people && `With: ${people}`].filter(Boolean).join('\n');
    // An older server has no Claude history: the transcript still downloads.
    const { entries } = await api.getClaudeLog(meeting.id, { expectUid: user.uid })
      .catch((err) => { if (err?.code === 'route_not_found') return { entries: [] }; throw err; });
    return {
      Transcript: transcriptText(meeting, items, { people, ...options }),
      Claude: header + '\n' + (claudeText(entries, items) || '\nNo Claude interactions were saved.\n'),
    };
  }

  // ---- What Claude cost for one meeting (meeting.aiUsage from the server, F39) ----
  const USAGE_ROWS = [
    ['Buttons', ['buttons']], ['Questions', ['questions']], ['Pictures', ['pictures']], ['Cards and closing check', ['cards', 'live']],
    ['Screen reading', ['screen']], ['Recaps and documents', ['recap', 'documents']],
  ];
  const usd = (n) => (n > 0 && n < 0.005 ? '<$0.01' : `$${(n || 0).toFixed(2)}`);
  const tokenCount = (u) => Object.values(u?.tokens || {}).reduce((sum, n) => sum + n, 0);
  const shortCount = (n) => (n >= 999_500 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
  const usageLabel = (u) => `${usd(u.usd)} · ${shortCount(tokenCount(u))} tokens`;
  // { total, tokens, rows: [[feature, cost]] }: only the features that were used.
  function usageDetail(u) {
    const t = u.tokens || {};
    const n = (x) => (x || 0).toLocaleString('en-US');
    return {
      total: usd(u.usd),
      tokens: `${n(tokenCount(u))} tokens: ${n(t.input)} input, ${n(t.output)} output, ${n(t.cacheRead)} cache read, ${n(t.cacheWrite)} cache write`,
      rows: USAGE_ROWS.map(([name, keys]) => [name, keys.filter((k) => u.by?.[k])])
        .filter(([, keys]) => keys.length)
        .map(([name, keys]) => [name, usd(keys.reduce((sum, k) => sum + u.by[k].usd, 0))]),
    };
  }

  // ZIP32, stored UTF-8 files. No dependency, upload or extra browser permission.
  function zipSections(files) {
    const encoder = new TextEncoder();
    const table = Uint32Array.from({ length: 256 }, (_, x) => {
      for (let i = 0; i < 8; i++) x = (x >>> 1) ^ ((x & 1) ? 0xedb88320 : 0);
      return x;
    });
    const chunks = [], directory = [];
    let offset = 0, size = 0;
    for (const key of sections) {
      const name = encoder.encode(key + '.txt'), data = encoder.encode(files[key]);
      let crc = -1;
      for (const byte of data) crc = (crc >>> 8) ^ table[(crc ^ byte) & 255];
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x800, true);
      local.setUint16(12, 33, true); // Jan 1, 1980
      local.setUint32(14, ~crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      chunks.push(local, name, data);
      const entry = new DataView(new ArrayBuffer(46));
      entry.setUint32(0, 0x02014b50, true);
      entry.setUint16(4, 20, true);
      new Uint8Array(entry.buffer, 6).set(new Uint8Array(local.buffer, 4));
      entry.setUint32(42, offset, true);
      directory.push(entry, name);
      offset += 30 + name.length + data.length;
      size += 46 + name.length;
      if (offset + size > 0xffffffff) throw new Error('Export too large. Download meetings individually.');
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, sections.length, true);
    end.setUint16(10, sections.length, true);
    end.setUint32(12, size, true);
    end.setUint32(16, offset, true);
    return new Blob([...chunks, ...directory, end], { type: 'application/zip' });
  }

  // One meeting or many: one ZIP, each file holding every meeting's part.
  function downloadParts(label, date, parts) {
    const archive = zipSections(Object.fromEntries(sections.map((key) => [key, exportFile(parts.map((p) => p[key]))])));
    self.MeetMemoFormat.downloadBlob(exportFileName(label.slice(0, 125), date, 'files').replace(/ files\.txt$/, '.zip'), archive);
  }

  // Hands a text file to the browser's download flow (extension pages only).
  function downloadText(name, text) {
    downloadBlob(name, new Blob([text], { type: 'text/plain;charset=utf-8' }));
  }
  function downloadBlob(name, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  self.MeetMemoFormat = {
    PLATFORMS, LANGUAGES, languageName, PREFS_KEY, getPrefs, setPrefs, toDate, meetingHeading, peopleTitle, downloadLabel, dayLabel, longDate, time, clock, duration, initials, speakerSlot,
    transcriptLine, transcriptText, claudeText, exportFile, exportFileName, downloadText, downloadBlob, exportParts, downloadParts, zipSections, usageLabel, usageDetail,
  };
})();
