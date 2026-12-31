// Claude tab assistant actions — service-worker side (classic; loaded after sync/live-worker.js).
//
// The Meet tab (sync/assist-dock.js) sends one request per button click over the
// "meetmemo-assist" port: { type: 'assist', reqId, action, meeting, lines, previous, userName }.
// This worker resolves the tab's canonical backend meeting (the same mapping transcript sync
// uses; the meeting is created if no line was uploaded yet), turns caption ids into stable
// segment ids, calls POST /v1/meetings/:id/ai/assist with the account's token and replies with
// { type: 'result', reqId, ok, data | error }. Nothing is stored here.
(() => {
  const PORT_NAME = 'meetmemo-assist';
  const PREFS_KEY = 'meetmemo_prefs';
  const TIMEOUT_MS = 240_000; // a sleeping host can take ~50 s to wake up; Opus at high effort can think for minutes
  const MAX_LINES = 600;
  // Immediate AI (the Claude tab): Opus 5.6 at low effort unless the user picked something else
  // (Settings or the picker in the Claude tab, saved as meetmemo_prefs aiModel / aiEffort). The
  // Cards tab has its own choice (cardsModel / cardsEffort, sync/cards-worker.js).
  const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'];
  const ACTIONS = ['answer', 'next', 'concerns', 'close'];
  const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
  const DEFAULT_MODEL = 'claude-opus-5-6';
  const DEFAULT_EFFORT = 'low';
  const choiceOf = (prefs) => ({
    model: MODELS.includes(prefs.aiModel) ? prefs.aiModel : DEFAULT_MODEL,
    effort: EFFORTS.includes(prefs.aiEffort) ? prefs.aiEffort : DEFAULT_EFFORT,
  });
  // Sonnet 5.5 and Opus 5.5 are no longer offered (2026-12-28). A saved choice (Claude tab or Cards)
  // moves to the 5.6 version once, when the worker starts; the server does the same (ai/models.js).
  const RETIRED = { 'claude-sonnet-5-5': 'claude-sonnet-5-6', 'claude-opus-5-5': 'claude-opus-5-6' };
  async function moveRetired(storage) {
    const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY];
    const moved = {};
    for (const k of ['aiModel', 'cardsModel']) if (RETIRED[prefs?.[k]]) moved[k] = RETIRED[prefs[k]];
    if (Object.keys(moved).length) await storage.set({ [PREFS_KEY]: { ...prefs, ...moved } });
  }
  const fail = (code, message) => Object.assign(new Error(message || code), { code });
  // Pictures attached to "Ask me anything" (F17): at most 4, already downsized by the tab.
  const MAX_IMAGES = 4;
  const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const MAX_IMAGE_B64 = 5_500_000;
  const imagesOf = (list) => (Array.isArray(list) ? list : [])
    .filter((im) => im && IMAGE_TYPES.includes(im.mediaType) && typeof im.data === 'string'
      && im.data.length >= 16 && im.data.length <= MAX_IMAGE_B64 && /^[A-Za-z0-9+/]+=*$/.test(im.data))
    .slice(0, MAX_IMAGES)
    .map((im) => ({ mediaType: im.mediaType, data: im.data }));

  // The chat's earlier pictures, by the saved question they came with (F35): the newest MAX_EARLIER, and
  // no more than the server takes in one request. The tab already picked them; this only checks.
  const MAX_EARLIER = 8;
  const MAX_REQUEST_B64 = 20_000_000;
  function earlierOf(list, images) {
    let left = MAX_EARLIER;
    let room = MAX_REQUEST_B64 - images.reduce((n, im) => n + im.data.length, 0);
    const out = [];
    for (const e of (Array.isArray(list) ? [...list].reverse() : [])) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(e?.questionId || '')) continue;
      const pics = imagesOf(e.images);
      const size = pics.reduce((n, im) => n + im.data.length, 0);
      if (!pics.length || pics.length > left || size > room) continue;
      left -= pics.length;
      room -= size;
      out.unshift({ questionId: e.questionId, images: pics });
    }
    return out;
  }

  // Concerns on a server from before that button (F36): the same request, sent as a typed question. That
  // server reads the whole call and the documents for it. The first line of the answer names the concern.
  const concernsQuestion = (name) => [
    'Address their main open concern. Write what I say now, out loud, in this call.',
    name ? `I am ${name}; everyone else is the other side.` : '',
    'Read the whole conversation and work out the main concern the other side has that is not settled yet. Look below the surface: it is often not said outright, and it can come from something they said much earlier. Then write my words to address it: first person, spoken to them, two to four sentences. Show that I understood by using something specific they said, then answer the concern itself with what the conversation and my documents offer, then general professional knowledge. Be direct and calm, never defensive, and do not tell them what they feel. Never invent a result, number or client of mine, and never mention my documents, notes or the transcript.',
    'If they have shown no concern, do not make one up: write "none" as the concern and give me one natural question that invites them to share any doubt.',
    'Reply in exactly this form, with no citations, no bold, no quotation marks and nothing before or after it. Keep the words "Their concern:" in English.\nTheir concern: <the concern in at most ten plain words, or none>\n<my words>',
  ].filter(Boolean).join('\n');
  function concernsReply(raw) {
    const said = String(raw || '').replace(/\s?\[\[cite:\d+\]\]/g, '').replace(/\*\*/g, '').trim();
    const m = /^Their concern:[ \t]*(.*)\n+([\s\S]+)$/i.exec(said);
    if (!m) return { concern: '', text: said.replace(/^Their concern:[ \t]*/i, '') };
    const concern = m[1].trim().replace(/\.$/, '');
    return { concern: /^<?none>?$/i.test(concern) ? '' : concern.slice(0, 200), text: m[2].trim() };
  }

  // The events of a text/event-stream reply, in order: handle(event, data).
  async function readEvents(res, handle) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: true });
      if (done) buf += '\n\n';
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        let event = 'message';
        const data = [];
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue; // comment / keep-alive ping
        let parsed;
        try { parsed = JSON.parse(data.join('\n')); } catch { continue; }
        handle(event, parsed);
      }
      if (done) break;
    }
  }

  function createAssistEngine({ storage, authority, sync, baseUrl, segmentDocId, fetchImpl = (...a) => fetch(...a) }) {
    // onLine (the four buttons, F40): asks for the line sentence by sentence and gets { text, question? }
    // after each one. A server from before that answers with JSON, as it always did.
    async function call(uid, path, body, onLine = null, retried = false) {
      const auth = await authority.getAuth(retried ? { forceRefresh: true } : undefined);
      if (!auth) throw fail('signed_out', 'Sign in to MeetMemo to use Claude.');
      if (auth.user.uid !== uid) throw fail('account_changed', 'The signed-in account changed. Try again.');
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${auth.idToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(onLine ? { Accept: 'text/event-stream' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401 && !retried) return call(uid, path, body, onLine, true);
      if (onLine && res.ok && /text\/event-stream/.test(res.headers?.get('content-type') || '')) {
        let reply = null;
        await readEvents(res, (event, data) => {
          if (event === 'line') onLine(data);
          else if (event === 'done') reply = data;
          else if (event === 'error') throw fail(data.code || 'failed', data.message);
        });
        if (!reply) throw fail('network', 'The answer stopped before it was finished.');
        return reply;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const code = res.status === 404 && data.error === 'route_not_found' ? 'route_not_found' : data.error || `http_${res.status}`;
        throw fail(code, data.message);
      }
      return data;
    }

    async function run(msg, onLine = null) {
      const user = await authority.getUser();
      if (!user) throw fail('signed_out', 'Sign in to MeetMemo to use Claude.');
      if (!msg.meeting?.sessionId) throw fail('no_meeting', 'Join the meeting first.');
      let mapping;
      try {
        mapping = await sync.ensureMeeting(user.uid, String(msg.meeting.sessionId), msg.meeting);
      } catch (err) {
        throw fail('network', err?.message);
      }
      const lines = [];
      for (const l of (Array.isArray(msg.lines) ? msg.lines : []).slice(-MAX_LINES)) {
        const text = String(l?.text || '').trim().slice(0, 4000);
        if (!text || l.sourceId == null) continue;
        lines.push({
          id: await segmentDocId(String(l.sourceId), mapping.scheme),
          ...(l.speaker ? { speaker: String(l.speaker).slice(0, 200) } : {}),
          ts: Math.max(0, Math.floor(Number(l.ts) || 0)),
          text,
        });
      }
      const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY] || {};
      let timeZone;
      try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { timeZone = undefined; }
      const previous = (Array.isArray(msg.previous) ? msg.previous : [])
        .filter((p) => ACTIONS.includes(p?.action) && String(p.text || '').trim())
        .slice(-30)
        .map((p) => ({ action: p.action, text: String(p.text).slice(0, 2000) }));
      const path = `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/assist`;
      const body = {
        action: msg.action,
        lines,
        previous,
        ...(msg.userName ? { userName: String(msg.userName).slice(0, 200) } : {}),
        // Only Google Meet reports the user's own caption name; on Zoom, Teams and Upwork the
        // account name is how the backend tells the user's lines from the client's.
        ...(user.displayName ? { accountName: String(user.displayName).slice(0, 200) } : {}),
        ...(prefs.aiLanguage ? { answerLanguage: prefs.aiLanguage } : {}),
        ...choiceOf(prefs),
        ...(timeZone ? { timeZone } : {}),
      };
      try {
        return await call(user.uid, path, body, onLine);
      } catch (err) {
        // A server from before accountName existed rejects unknown fields: ask it again without.
        // One from before the Concerns button (F36) rejects that action: ask it as a question.
        if (err?.code === 'invalid_request' && msg.action === 'concerns') {
          try {
            const r = await ask({ meeting: msg.meeting, question: concernsQuestion(String(msg.userName || user.displayName || '').slice(0, 200)) });
            const reply = concernsReply(r.text);
            if (!reply.text) throw fail('empty_answer', 'No answer came back. Try again.');
            return { action: 'concerns', ...reply, skipped: [], model: r.model, effort: r.effort };
          } catch (e) {
            throw ['invalid_request', 'route_not_found'].includes(e?.code) ? fail('concerns_unsupported') : e;
          }
        }
        if (err?.code !== 'invalid_request') throw err;
        // The same server also refuses a Concerns answer among the earlier suggestions: leave those out.
        const known = previous.filter((p) => p.action !== 'concerns');
        if (known.length < previous.length) {
          body.previous = known;
          try { return await call(user.uid, path, body, onLine); } catch (e) { if (e?.code !== 'invalid_request') throw e; }
        }
        if (!body.accountName) throw err;
        const { accountName, ...older } = body;
        return call(user.uid, path, older, onLine);
      }
    }

    // "Ask me anything" in the Claude tab: one question about this meeting, answered by
    // POST /v1/meetings/:id/ai/ask (the same Ask Meet Memo endpoint as transcript.html). The
    // answer streams as Server-Sent Events; onText gets the answer so far after each delta.
    async function ask(msg, onText = () => {}) {
      const user = await authority.getUser();
      if (!user) throw fail('signed_out', 'Sign in to MeetMemo to use Claude.');
      if (!msg.meeting?.sessionId) throw fail('no_meeting', 'Join the meeting first.');
      const question = String(msg.question || '').trim().slice(0, 2000);
      const images = imagesOf(msg.images);
      if (!question && !images.length) throw fail('empty_question', 'Type a question first.');
      let mapping;
      try {
        mapping = await sync.ensureMeeting(user.uid, String(msg.meeting.sessionId), msg.meeting);
      } catch (err) {
        throw fail('network', err?.message);
      }
      const threadId = typeof msg.threadId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(msg.threadId) ? msg.threadId : null;
      const earlier = threadId ? earlierOf(msg.earlier, images) : [];
      // The answer reads the saved transcript: upload the lines captured so far first.
      try { await sync.drain?.(); } catch { /* answer from what is already saved */ }
      const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY] || {};
      let timeZone;
      try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { timeZone = undefined; }
      const body = {
        ...(question ? { question } : {}),
        ...(images.length ? { images } : {}),
        // Asked during the call: the answer also reads the meeting's documents and shared screen.
        context: 'meeting',
        ...(threadId ? { threadId } : {}),
        // The last question again: its answer is replaced, not added to the chat.
        ...(threadId && msg.regenerate === true ? { regenerate: true } : {}),
        ...(earlier.length ? { earlier } : {}),
        ...(prefs.aiLanguage ? { answerLanguage: prefs.aiLanguage } : {}),
        ...choiceOf(prefs),
        ...(timeZone ? { timeZone } : {}),
      };
      const path = `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/ask`;

      const send = async () => {
        let r;
        for (let retried = false; ; retried = true) {
          const auth = await authority.getAuth(retried ? { forceRefresh: true } : undefined);
          if (!auth) throw fail('signed_out', 'Sign in to MeetMemo to use Claude.');
          if (auth.user.uid !== user.uid) throw fail('account_changed', 'The signed-in account changed. Try again.');
          r = await fetchImpl(`${baseUrl}${path}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${auth.idToken}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          if (r.status !== 401 || retried) break;
        }
        return r;
      };
      let res = await send();
      let data = res.ok ? null : await res.json().catch(() => ({}));
      // A server from before the chat (F35) does not know `earlier`: ask without the older pictures.
      if (data?.error === 'invalid_request' && body.earlier) {
        delete body.earlier;
        res = await send();
        data = res.ok ? null : await res.json().catch(() => ({}));
      }
      if (!res.ok) {
        const code = res.status === 404 && data.error === 'route_not_found' ? 'route_not_found' : data.error || `http_${res.status}`;
        // A server from before pictures and meeting context rejects the new fields: a text question
        // is asked again without them; a picture can't be, so say the server needs updating.
        if (code === 'invalid_request' && body.context) {
          if (images.length) throw fail('images_unsupported', 'This MeetMemo server is out of date and cannot read pictures yet.');
          delete body.context;
          res = await send();
          if (!res.ok) {
            const d2 = await res.json().catch(() => ({}));
            throw fail(res.status === 404 && d2.error === 'route_not_found' ? 'route_not_found' : d2.error || `http_${res.status}`, d2.message);
          }
        } else {
          throw fail(code, data.message);
        }
      }

      let text = '';
      let answeredIn = null;
      let questionId = null;
      let status = 'complete';
      let lineCount = null;
      const calcs = []; // calculator results: numbers used, expression, result, source times
      const handle = (event, data) => {
        if (event === 'meta') { answeredIn = data.threadId || null; questionId = data.questionId || null; lineCount = data.lineCount ?? null; }
        else if (event === 'calc' && data?.calc) calcs[data.index ?? calcs.length] = data.calc;
        else if (event === 'delta') { text += data.text || ''; onText(text); }
        else if (event === 'done') status = data.status || 'complete';
        else if (event === 'error') throw fail(data.code || 'failed', data.message);
      };
      await readEvents(res, handle);
      if (!text.trim()) throw fail('empty_answer', 'No answer came back. Try again.');
      return { text, threadId: answeredIn, questionId, status, lineCount, calcs: calcs.filter(Boolean), model: body.model, effort: body.effort, images: images.length };
    }

    // How many uploaded context documents the assistant will use in this meeting (shown in the
    // Claude tab): those for every meeting plus those for this meeting only. Also returns the
    // backend meeting id (when the tab already has one), so the chip can open this meeting's documents.
    async function docs(msg = {}) {
      const user = await authority.getUser();
      if (!user) throw fail('signed_out');
      let meetingId = null;
      if (msg.meeting?.sessionId) {
        const k = `meetmemo_map:${user.uid}:${String(msg.meeting.sessionId)}`;
        try { meetingId = (await storage.get(k))[k]?.meetingId || null; } catch { meetingId = null; }
      }
      const [r, b] = await Promise.all([
        call(user.uid, '/v1/context-docs'),
        // AI behaviour instructions (behaviour.html); an older server without them counts as off.
        call(user.uid, '/v1/ai-behaviour').catch(() => null),
      ]);
      const here = (r.items || []).filter((d) => !d.meetingId || d.meetingId === meetingId);
      const instr = b?.instructions;
      return {
        meetingId,
        active: here.filter((d) => d.active !== false && (!d.status || d.status === 'ready')).length,
        total: here.length,
        behaviour: instr ? { enabled: instr.enabled !== false, name: instr.name } : null,
      };
    }

    return { run, ask, docs };
  }

  self.MeetMemoAssist = { createAssistEngine, moveRetired, concernsQuestion };

  // ---- wiring (skipped by tests that load this file with MEETMEMO_SYNC_NO_AUTOSTART) ----
  if (self.MEETMEMO_SYNC_NO_AUTOSTART || !self.chrome?.runtime?.onConnect || !self.MeetMemoSync) return;
  moveRetired(chrome.storage.local).catch(() => {});

  const engine = createAssistEngine({
    storage: chrome.storage.local,
    authority: self.MeetMemoSync.authority,
    sync: self.MeetMemoSync.engine,
    baseUrl: self.MEETMEMO_CONFIG.apiBaseUrl,
    segmentDocId: self.MeetMemoSegmentId.segmentDocId,
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== PORT_NAME || port.sender?.id !== chrome.runtime.id) return;
    let open = true;
    port.onDisconnect.addListener(() => { open = false; });
    port.onMessage.addListener(async (msg) => {
      const isAssist = msg?.type === 'assist' && ACTIONS.includes(msg.action);
      const isAsk = msg?.type === 'ask';
      if (!isAssist && !isAsk && msg?.type !== 'docs') return;
      // Streamed answer text for "Ask me anything", at most every 150 ms.
      let sentAt = 0;
      const progress = (text) => {
        const t = Date.now();
        if (!open || t - sentAt < 150) return;
        sentAt = t;
        try { port.postMessage({ type: 'progress', reqId: msg.reqId, text }); } catch { /* the tab went away */ }
      };
      let reply;
      try {
        // The four buttons: every finished sentence of the line, at once.
        const line = ({ text, question }) => { if (open) { try { port.postMessage({ type: 'progress', reqId: msg.reqId, text, question }); } catch { /* the tab went away */ } } };
        const data = isAssist ? await engine.run(msg, line) : isAsk ? await engine.ask(msg, progress) : await engine.docs(msg);
        reply = { type: 'result', reqId: msg.reqId, ok: true, data };
      } catch (err) {
        const code = err?.name === 'TimeoutError' ? 'timeout' : err instanceof TypeError ? 'network' : err?.code || 'failed';
        reply = { type: 'result', reqId: msg.reqId, ok: false, error: { code, message: err?.message || '' } };
        if (code !== 'signed_out' && code !== 'account_changed') {
          const what = isAssist ? `assist action "${msg.action}"` : isAsk ? '"Ask me anything"' : 'context-document count';
          self.MeetMemoBugs?.report({
            feature: msg?.type === 'docs' ? 'document' : 'ai',
            platform: msg.meeting?.platform || undefined,
            error: err instanceof Error ? err : `${code}: ${err?.message || ''}`,
            description: `Claude ${what} failed (${code})`,
          });
        }
      }
      if (open) { try { port.postMessage(reply); } catch { /* the tab went away */ } }
    });
  });
})();
