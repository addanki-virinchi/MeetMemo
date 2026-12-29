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
  const MODEL_NAMES = { 'claude-haiku-5-5': 'Haiku 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-sonnet-5-6': 'Sonnet 5.6', 'claude-opus-5-5': 'Opus 5.5', 'claude-opus-5-6': 'Opus 5.6' };
  const modelLabel = (model, effort) => [MODEL_NAMES[model] || model, effort ? `${effort} effort` : null].filter(Boolean).join(', ');
  const clockAt = (ms) => (ms ? new Date(ms).toLocaleTimeString() : '');
  // Multi-line model text stays inside its numbered entry.
  const indent = (t) => String(t || '').trim().replace(/\r?\n/g, '\n      ');
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  function cardsText(cards, items = []) {
    if (!Array.isArray(cards) || !cards.length) return '';
    const at = clockAt;
    const tsOf = new Map(items.map((s) => [s.id, s.ts]));
    const kindOf = (c) => (c.kind === 'ask' ? `Ask${c.best ? ' (best)' : ''}` : `Answer · ${CARD_TYPES[c.type] || c.type}`);
    // Tapped cards, in the order they were tapped: the card (what the client raised, or the question
    // to ask) and what Claude wrote to say (F22).
    const taps = cards.filter((c) => c.spoken?.say).sort((a, b) => (a.openedAt || a.spoken.at || 0) - (b.openedAt || b.spoken.at || 0));
    const tapNo = new Map(taps.map((c, i) => [c.id, i + 1]));
    const rows = cards.map((c, i) => {
      const state = c.opened ? `opened${tapNo.has(c.id) ? ` (tap ${tapNo.get(c.id)})` : ''}` : c.dismissed ? 'dismissed' : c.seen ? 'seen, not opened' : 'never seen';
      const head = `${i + 1}. [${kindOf(c)}${(c.mentions || 1) >= 2 ? ` ×${c.mentions}` : ''}] ${c.text}`;
      const detail = [
        `   ${state} · status ${c.status}${c.rank ? ` · last rank ${c.rank} (${c.points} points)` : ''}`,
        c.question && c.question !== c.text ? `   Question: ${c.question}` : null,
        c.sources?.length ? `   Source lines: ${c.sources.map((id) => at(tsOf.get(id)) || id).join(', ')}` : null,
        `   Created ${at(c.createdAt)}${c.closedAt ? ` · closed ${at(c.closedAt)}` : ''}${c.reopenedAt ? ` · reopened ${at(c.reopenedAt)}` : ''}${c.openedAt ? ` · opened ${at(c.openedAt)}` : ''}${c.dismissedAt ? ` · dismissed ${at(c.dismissedAt)}` : ''}${c.seenAt ? ` · seen ${at(c.seenAt)}` : ''}`,
      ].filter(Boolean);
      return [head, ...detail].join('\n');
    });
    const tapRows = taps.map((c, i) => {
      const model = modelLabel(c.spoken.model, c.spoken.effort);
      return [
        `${i + 1}. [${at(c.openedAt || c.spoken.at) || 'time unknown'}] ${kindOf(c)} card${model ? ` · ${model}` : ''}`,
        `   Card: ${c.text}`,
        c.question && c.question !== c.text ? `   Question: ${c.question}` : null,
        `   Claude: ${indent(c.spoken.say)}`,
        c.spoken.ask ? `   Then ask: ${c.spoken.ask}` : null,
        c.spoken.why ? `   Why ask: ${indent(c.spoken.why)}` : null,
        c.spoken.listenFor ? `   Listen for: ${indent(c.spoken.listenFor)}` : null,
      ].filter(Boolean).join('\n');
    });
    const tapPart = taps.length ? `\nCard taps (${taps.length}): what you opened and what Claude wrote\n\n${tapRows.join('\n\n')}\n` : '';
    return `\nCards (${cards.length})\n\n${rows.join('\n')}\n${tapPart}`;
  }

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

  // The Cards Learning Log (GET /ai/cards/log → entries, oldest first, F27): every sort with each
  // card's score (0-10), flag and move, and every tap, copy and dismiss with where the card was shown,
  // so what was ranked first can be compared with what was used.
  const FLAG_NAMES = { duplicate: 'duplicate', covered: 'already covered', stale: 'no longer relevant' };
  const SOURCE_NAMES = { ready: 'ready answer', waited: 'answer that was being prepared', live: 'written on tap', saved: 'already written', question: 'the question itself' };
  function learningText(entries) {
    if (!Array.isArray(entries) || !entries.length) return '';
    const secs = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
    const cardKind = (e) => (e.kind === 'ask' ? 'Ask' : e.kind === 'close' ? 'Close' : 'Answer');
    const rows = entries.map((e, i) => {
      const when = clockAt(e.at) || 'time unknown';
      if (e.event === 'sort') {
        const cards = (e.cards || []).map((c) => {
          const move = c.from ? (c.from === c.to ? `stays ${c.to}` : `${c.from} → ${c.to}`) : `new → ${c.to}`;
          const flag = FLAG_NAMES[c.flag] ? ` · ${FLAG_NAMES[c.flag]}` : '';
          return `   ${move}. [${cardKind(c)} · score ${c.score ?? '–'}${flag}] ${c.text}`;
        });
        return [`${i + 1}. [${when}] Sorted ${plural((e.cards || []).length, 'card')}${e.model ? ` · ${MODEL_NAMES[e.model] || e.model}` : ''}${e.ms ? ` · ${secs(e.ms)}` : ''}`,
          e.madeBy?.model ? `   Cards made on ${modelLabel(e.madeBy.model, e.madeBy.effort)}` : null,
          e.top ? `   Top card: ${e.top.text}` : null, ...cards].filter(Boolean).join('\n');
      }
      if (e.event === 'close-alert') return `${i + 1}. [${when}] ${e.alert ? 'Time to close: alert shown' : 'Alert removed'}${e.sure != null ? ` · sure ${e.sure}/10` : ''}${e.text ? `\n   Why: ${e.text}` : ''}`;
      const what = e.event === 'open' ? 'Opened' : e.event === 'copy' ? 'Copied' : e.event === 'dismiss' ? 'Dismissed' : e.event;
      const where = e.position ? ` · shown at ${e.position}` : '';
      const how = e.event === 'open' && SOURCE_NAMES[e.source] ? ` · ${SOURCE_NAMES[e.source]}${e.ms != null ? `, ${secs(e.ms)}` : ''}` : '';
      return `${i + 1}. [${when}] ${what} [${cardKind(e)}]${where}${how} ${e.text || ''}`.trimEnd();
    });
    return `\nLearning log (${plural(entries.length, 'entry').replace(/entrys$/, 'entries')})\n\n${rows.join('\n\n')}\n`;
  }

  // Several meetings' texts in one file, separated by a rule; footer once at the end.
  const exportFile = (parts) => `${parts.join(`\n${'='.repeat(60)}\n\n`)}\nExported from MeetMemo\n`;

  // Safe file name: "MeetMemo <title> <yyyy-mm-dd>[ suffix].txt".
  function exportFileName(label, date, suffix = '') {
    const stamp = date ? date.toISOString().slice(0, 10) : 'transcript';
    return `MeetMemo ${label} ${stamp}${suffix ? ` ${suffix}` : ''}.txt`.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').slice(0, 180);
  }

  const sections = ['Transcript', 'Cards', 'Claude', 'Learning log'];

  function chooseExport(label) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.className = 'export-picker';
      dialog.setAttribute('aria-label', 'Download meeting files');
      const title = document.createElement('h2');
      title.textContent = label;
      dialog.append(title);
      for (const key of [...sections, 'All', 'Cancel']) {
        const button = document.createElement('button');
        button.className = key === 'All' ? 'btn primary' : 'btn ghost';
        button.textContent = key === 'All' ? 'Download all (.zip)' : key === 'Cancel' ? key : key + ' (.txt)';
        button.addEventListener('click', () => dialog.close(key === 'Cancel' ? '' : key));
        dialog.append(button);
      }
      dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue || null); });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  // Each section gets its own heading. Never mix the transcript into an AI download.
  async function exportParts(api, meeting, items, uid, kind, options = {}) {
    const heading = meetingHeading(meeting);
    const header = [heading.title, toDate(meeting.createdAt)?.toLocaleString()].filter(Boolean).join('\n');
    const opts = { expectUid: uid };
    const parts = {};
    await Promise.all((kind === 'All' ? sections : [kind]).map(async key => {
      if (key === 'Transcript') {
        parts[key] = transcriptText(meeting, items, options);
      } else if (key === 'Cards') {
        const { all } = await api.listCards(meeting.id, opts);
        const answered = all.filter(c => c.spoken?.say);
        const other = all.filter(c => !c.spoken?.say);
        const qa = cardsText(answered, items);
        const remaining = other.length ? '\nSuggestions without saved answers\n' + cardsText(other, items) : '';
        parts[key] = header + '\n' + (qa + remaining || '\nNo cards were saved.\n');
      } else if (key === 'Learning log') {
        // An older server has no log: an empty section, never a failed download.
        const entries = api.getCardsLog ? (await api.getCardsLog(meeting.id, opts).catch(() => ({ entries: [] }))).entries : [];
        parts[key] = header + '\n' + (learningText(entries) || '\nNo card sorting or card use was logged.\n');
      } else {
        const { entries } = await api.getClaudeLog(meeting.id, opts);
        parts[key] = header + '\n' + (claudeText(entries, items) || '\nNo Claude interactions were saved.\n');
      }
    }));
    return parts;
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

  function downloadParts(label, date, parts, kind) {
    const file = key => exportFile(parts.map(p => p[key]));
    const name = exportFileName(label.slice(0, 125), date, kind === 'All' ? '' : kind);
    if (kind === 'All') {
      const archive = zipSections(Object.fromEntries(sections.map(key => [key, file(key)])));
      downloadBlob(name.replace(/\.txt$/, '.zip'), archive);
    } else self.MeetMemoFormat.downloadText(name, file(kind));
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
    PLATFORMS, LANGUAGES, languageName, PREFS_KEY, getPrefs, setPrefs, toDate, meetingHeading, dayLabel, longDate, time, clock, duration, initials, speakerSlot,
    transcriptLine, transcriptText, cardsText, claudeText, learningText, exportFile, exportFileName, downloadText, chooseExport, exportParts, downloadParts, zipSections,
  };
})();
