// Version 3 Cards tab — service-worker side (classic; loaded after sync/live-worker.js).
//
// Meeting tabs (sync/content.js + sync/live-detect.js) report every finished turn over the
// "meetmemo-sync" port: { type: 'turn', meeting, turn, lines, userName }. For each meeting this
// engine runs one background pass at a time on the backend (POST /v1/meetings/:id/ai/cards/pass:
// the answer pass, plus the ask pass when it is due), at most once per MEETMEMO_CONFIG
// cardsIntervalMs (7 s): while people talk, a pass about every 7 seconds rather than one per line.
// A turn that arrives while a pass is running or waiting is not lost: one more pass runs after,
// with the newest lines. The server skips the model call when the client said nothing new.
//
// Model: the Cards choice from Settings (meetmemo_prefs cardsModel / cardsEffort; default Haiku 5.5
// at medium effort), independent of the Claude tab's aiModel / aiEffort. Results go to
// chrome.storage.session, which the Cards tab (sync/cards-dock.js) watches over the
// "meetmemo-cards" port; the tab also asks this worker to open, dismiss or mark cards seen.
//
// On/off: Cards are off unless Settings "Cards" turns them on (meetmemo_prefs.cardsEnabled === true,
// F38). Off means no passes, sorts or ready answers; the closing check still runs, for the "!" on
// the Claude tab's Close button. The per-meeting Claude switch (local
// meetmemo_autoanswer:<uid>:<meetingId>, written by sync/claude-dock.js, no entry = on) stops
// everything for one meeting, the closing check too.
//
// Storage:
//   session meetmemo_cards:<uid>:<meetingId>  { uid, meetingId, cards: [ranked], gateOpen, needed,
//                                              lastPass, error, running, updatedAt, restored }
// lastPass is the backend's outcome of the latest pass ({ outcome: 'waiting' | 'complete',
// substance, by, at }); with `running` and `error` it tells the tab why the list is empty.
//
// After a pass that read new client words (F27), a second lane per meeting asks the backend to
// sort the cards by usefulness (POST .../cards/sort, Haiku) and then to write the ready answers of
// the top cards (POST .../cards/ready, only while "Prepare answers" is on). It never holds up a pass:
// passes keep their own lane. The Close card (F31) has a third lane: after such a pass, at most every
// 30 s, the server checks whether this is the moment to close and writes the words ahead of time
// (POST .../cards/close, the Cards model and effort). The result is `close` in the stored state
// ({ alert, text, nextStep, at, model, effort }). Replies carry the server time `at`; the stored list (`viewAt`) only
// ever moves forward, so a slow sort can't undo a newer pass. A failed sort keeps the last order.
// No wrong-person warning: an older version stored one; it is no longer read or passed on.
(() => {
  const CARDS_PREFIX = 'meetmemo_cards:';
  const AA_PREFIX = 'meetmemo_autoanswer:';
  const MAP_PREFIX = 'meetmemo_map:';
  const PREFS_KEY = 'meetmemo_prefs';
  const MIN_GAP_MS = 7000; // between two passes of one meeting, unless MEETMEMO_CONFIG.cardsIntervalMs says otherwise
  // Read when each pass is scheduled, so a changed config value applies without a restart.
  const configuredGap = () => {
    const v = Number(self.MEETMEMO_CONFIG?.cardsIntervalMs);
    return Number.isFinite(v) && v >= 1000 ? v : MIN_GAP_MS;
  };
  const CLOSE_GAP_MS = 30_000; // between two closing checks of one meeting: a minute late is fine
  const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'];
  const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
  const DEFAULT_MODEL = 'claude-haiku-5-5';
  const DEFAULT_EFFORT = 'medium';
  const TIMEOUT_MS = 240_000; // a sleeping host wakes in ~50 s; high effort thinks first
  const MAX_LINES = 120;

  const cardsKey = (uid, meetingId) => `${CARDS_PREFIX}${uid}:${meetingId}`;
  const aaKey = (uid, meetingId) => `${AA_PREFIX}${uid}:${meetingId}`;
  const fail = (code, message) => Object.assign(new Error(message || code), { code });

  function createCardsEngine({
    storage, sessionStorage, authority, sync, baseUrl, segmentDocId,
    fetchImpl = (...a) => fetch(...a), now = () => Date.now(),
    setTimer = (f, ms) => setTimeout(f, ms), log = console, minGapMs = MIN_GAP_MS, closeGapMs = CLOSE_GAP_MS,
  }) {
    const lanes = new Map(); // cardsKey -> { running, again, timer, lastRunAt, job }
    const follows = new Map(); // cardsKey -> { running, again, job, noSort, noReady } sort + ready answers

    const closers = new Map(); // cardsKey -> { running, again, timer, lastRunAt, job, off } the closing check

    async function call(uid, path, body, retried = false) {
      const auth = await authority.getAuth(retried ? { forceRefresh: true } : undefined);
      if (!auth) throw fail('signed_out');
      if (auth.user.uid !== uid) throw fail('account_changed');
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${auth.idToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401 && !retried) return call(uid, path, body, true);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const code = res.status === 404 && (data.error === 'route_not_found' || (data.error === 'not_found' && !data.message)) ? 'route_not_found' : data.error || `http_${res.status}`;
        throw fail(code, data.message);
      }
      return data;
    }

    async function getState(uid, meetingId) {
      const k = cardsKey(uid, meetingId);
      return (await sessionStorage.get(k))[k] || null;
    }
    // Saves take turns: a pass, a sort and a closing check can end at the same moment, and each one reads
    // the whole state and writes it back, so one would wipe out the other (a lost "!"). `patch` can be a
    // function of the stored state; null = nothing to save.
    let saving = Promise.resolve();
    function patchState(uid, meetingId, patch) {
      const save = async () => {
        const k = cardsKey(uid, meetingId);
        const { warning, ...prev } = (await sessionStorage.get(k))[k] || { uid, meetingId, cards: [], gateOpen: false };
        const change = typeof patch === 'function' ? patch(prev) : patch;
        if (!change) return prev;
        const next = { ...prev, ...change, uid, meetingId, updatedAt: now() };
        await sessionStorage.set({ [k]: next });
        return next;
      };
      const mine = saving.then(save);
      saving = mine.catch(() => {});
      return mine;
    }

    // A reply with the cards in display order. Older than what is stored (a slow sort after a newer
    // pass): ignored. A server without `at` (older): taken as it is.
    async function applyView(uid, meetingId, data, extra = {}) {
      await patchState(uid, meetingId, (st) => (data.at && st.viewAt && data.at < st.viewAt ? (Object.keys(extra).length ? extra : null) : {
        cards: data.cards || [], gateOpen: !!data.gateOpen, needed: data.needed || null, lastPass: data.lastPass || null,
        enabled: data.enabled !== false, ...(data.at ? { viewAt: data.at } : {}),
        // Low credit (F34): only a pass says so; other replies leave it as it was.
        ...('creditLeft' in data ? { creditLeft: data.creditLeft, saver: data.saver === true } : {}), ...extra,
      }));
    }

    // Settings "Cards" (meetmemo_prefs.cardsEnabled): only true turns Cards on (F38).
    async function cardsAllowed() {
      const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY];
      return prefs?.cardsEnabled === true;
    }
    async function meetingOn(uid, meetingId) {
      const k = aaKey(uid, meetingId);
      const aa = (await storage.get(k))[k];
      return !aa || aa.on !== false;
    }
    async function isOn(uid, meetingId) {
      return (await cardsAllowed()) && meetingOn(uid, meetingId);
    }

    async function toLines(lines, scheme) {
      const out = [];
      for (const l of (Array.isArray(lines) ? lines : []).slice(-MAX_LINES)) {
        const text = String(l?.text || '').trim().slice(0, 4000);
        if (!text || l.sourceId == null) continue;
        out.push({ id: await segmentDocId(String(l.sourceId), scheme), ...(l.speaker ? { speaker: String(l.speaker).slice(0, 200) } : {}), ts: Math.max(0, Math.floor(Number(l.ts) || 0)), text });
      }
      return out;
    }

    // The Cards model and effort (never the Claude tab's).
    async function cardsChoice() {
      const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY] || {};
      return {
        model: MODELS.includes(prefs.cardsModel) ? prefs.cardsModel : DEFAULT_MODEL,
        effort: EFFORTS.includes(prefs.cardsEffort) ? prefs.cardsEffort : DEFAULT_EFFORT,
      };
    }

    async function commonBody(user, msg) {
      const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY] || {};
      let timeZone;
      try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { timeZone = undefined; }
      return {
        ...(msg.userName ? { userName: String(msg.userName).slice(0, 200) } : {}),
        ...(user.displayName ? { accountName: String(user.displayName).slice(0, 200) } : {}),
        ...(prefs.aiLanguage ? { answerLanguage: prefs.aiLanguage } : {}),
        ...(timeZone ? { timeZone } : {}),
      };
    }

    // ---- passes ----
    async function onTurn({ tab, meeting, lines, userName }) {
      const user = await authority.getUser();
      if (!user || !tab) return null;
      let mapping;
      try { mapping = await sync.ensureMeeting(user.uid, tab, meeting); } catch { return null; }
      if (!(await meetingOn(user.uid, mapping.meetingId))) return null;
      const key = cardsKey(user.uid, mapping.meetingId);
      const job = { uid: user.uid, user, meetingId: mapping.meetingId, scheme: mapping.scheme, lines, userName, platform: meeting?.platform || null };
      if (!(await cardsAllowed())) { watchClose(key, job); return { key }; } // the "!" only
      let lane = lanes.get(key);
      if (!lane) { lane = { running: false, again: false, timer: null, lastRunAt: 0, job: null }; lanes.set(key, lane); }
      lane.job = job;
      if (lane.running) { lane.again = true; return { key }; }
      schedule(key, lane);
      return { key };
    }

    function schedule(key, lane) {
      if (lane.timer || lane.running) return;
      const gap = typeof minGapMs === 'function' ? minGapMs() : minGapMs;
      const wait = Math.max(0, lane.lastRunAt + gap - now());
      lane.timer = setTimer(() => { lane.timer = null; run(key, lane); }, wait);
    }

    async function run(key, lane) {
      const job = lane.job;
      if (!job || lane.running) return;
      lane.running = true;
      lane.again = false;
      lane.lastRunAt = now();
      try {
        if ((await authority.getUser())?.uid !== job.uid) return;
        if (!(await isOn(job.uid, job.meetingId))) return;
        await patchState(job.uid, job.meetingId, { running: true });
        const prepare = await prepareOn();
        const body = { lines: await toLines(job.lines, job.scheme), ...(await commonBody(job.user, job)), ...(await cardsChoice()), ...(prepare ? { prepare: true } : {}) };
        const path = `/v1/meetings/${encodeURIComponent(job.meetingId)}/ai/cards/pass`;
        let data;
        try {
          data = await call(job.uid, path, body);
        } catch (err) {
          // A server from before these fields existed rejects unknown fields: ask again without.
          if (err?.code !== 'invalid_request') throw err;
          const { accountName, userName, model, effort, prepare: p, ...older } = body;
          data = await call(job.uid, path, older);
        }
        if ((await authority.getUser())?.uid !== job.uid) return;
        if (data.busy) { lane.again = true; await patchState(job.uid, job.meetingId, { running: false }); return; }
        await applyView(job.uid, job.meetingId, data, { error: null, running: false });
        // New client words were read: sort the cards and get the top ones' answers ready.
        if (data.ran?.answer || data.ran?.ask) follow(key, job);
        if (data.ran?.answer) watchClose(key, job);
      } catch (err) {
        const code = err?.name === 'TimeoutError' ? 'timeout' : err instanceof TypeError ? 'network' : err?.code || 'failed';
        if (code !== 'signed_out' && code !== 'account_changed') {
          log.warn?.('[MeetMemo cards] pass failed:', code);
          self.MeetMemoBugs?.report({ feature: 'ai', platform: job.platform || undefined, error: `${code}: ${err?.message || ''}`, description: `Claude cards pass failed (${code})` });
          await patchState(job.uid, job.meetingId, { error: code, running: false }).catch(() => {});
        }
      } finally {
        lane.running = false;
        if (lane.again) schedule(key, lane);
      }
    }

    // "Prepare answers" in the Cards picker (meetmemo_prefs.cardsPrepare): on unless false.
    async function prepareOn() {
      const prefs = (await storage.get(PREFS_KEY))[PREFS_KEY];
      return prefs?.cardsPrepare !== false;
    }

    // ---- sort + ready answers (F27): their own lane, one at a time per meeting, newest job wins ----
    function follow(key, job) {
      let f = follows.get(key);
      if (!f) { f = { running: false, again: false, job: null, noSort: false, noReady: false }; follows.set(key, f); }
      f.job = job;
      if (f.running) { f.again = true; return; }
      runFollow(key, f);
    }
    async function runFollow(key, f) {
      const job = f.job;
      f.running = true;
      f.again = false;
      try {
        if ((await authority.getUser())?.uid !== job.uid || !(await isOn(job.uid, job.meetingId))) return;
        const base = `/v1/meetings/${encodeURIComponent(job.meetingId)}/ai/cards`;
        const body = { lines: await toLines(job.lines, job.scheme), ...(await commonBody(job.user, job)) };
        const model = (await cardsChoice()).model;
        const step = async (name, path, b) => {
          try {
            const data = await call(job.uid, path, b).catch((err) => {
              // A server from before F31 sorts with its own model and refuses the field.
              if (name === 'noSort' && err?.code === 'invalid_request') return call(job.uid, path, body);
              throw err;
            });
            if (data.busy || (await authority.getUser())?.uid !== job.uid) return;
            await applyView(job.uid, job.meetingId, data);
          } catch (err) {
            // An older server without the route: not asked again for this meeting. Anything else:
            // the cards keep their order and the next client turn tries again.
            if (err?.code === 'route_not_found' || err?.code === 'invalid_request') f[name] = true;
            else if (err?.code !== 'signed_out' && err?.code !== 'account_changed') log.warn?.(`[MeetMemo cards] ${name === 'noSort' ? 'sort' : 'ready answers'} failed:`, err?.code || err?.name);
          }
        };
        if (!f.noSort) await step('noSort', `${base}/sort`, { ...body, model });
        if (!f.noReady && await prepareOn()) await step('noReady', `${base}/ready`, { ...body, model });
      } catch (err) {
        log.warn?.('[MeetMemo cards] follow-up failed:', err?.code || err?.message);
      } finally {
        f.running = false;
        if (f.again) runFollow(key, f);
      }
    }

    // ---- the closing check (F31): its own lane, newest job wins; a failed check changes nothing ----
    const closePath = (meetingId) => `/v1/meetings/${encodeURIComponent(meetingId)}/ai/cards/close`;
    async function keepClose(uid, meetingId, { close, ...data }) {
      await patchState(uid, meetingId, (st) => {
        const patch = {
          ...(close && (st.close?.at || 0) <= (close.at || 0) ? { close } : {}),
          ...('creditLeft' in data ? { creditLeft: data.creditLeft, saver: data.saver === true } : {}), // low credit (F34)
        };
        return Object.keys(patch).length ? patch : null;
      });
    }
    function watchClose(key, job) {
      let c = closers.get(key);
      if (!c) { c = { running: false, again: false, timer: null, lastRunAt: 0, job: null, off: false }; closers.set(key, c); }
      c.job = job;
      if (c.off) return;
      if (c.running) { c.again = true; return; }
      if (c.timer) return;
      c.timer = setTimer(() => { c.timer = null; runWatchClose(key, c); }, Math.max(0, c.lastRunAt + closeGapMs - now()));
    }
    async function runWatchClose(key, c) {
      const job = c.job;
      c.running = true;
      c.again = false;
      c.lastRunAt = now();
      try {
        if ((await authority.getUser())?.uid !== job.uid || !(await meetingOn(job.uid, job.meetingId))) return;
        const data = await call(job.uid, closePath(job.meetingId), { lines: await toLines(job.lines, job.scheme), ...(await commonBody(job.user, job)), ...(await cardsChoice()) });
        if ((await authority.getUser())?.uid !== job.uid) return;
        // No model call was made (the user spoke, or nothing new): the client's next words need not wait the full gap.
        if (data.ran?.unchanged || data.ran?.skipped) c.lastRunAt = now() - closeGapMs + Math.min(closeGapMs, MIN_GAP_MS);
        if (!data.busy) await keepClose(job.uid, job.meetingId, data);
      } catch (err) {
        if (err?.code === 'route_not_found') c.off = true; // an older server: not asked again for this meeting
        else if (err?.code !== 'signed_out' && err?.code !== 'account_changed') log.warn?.('[MeetMemo cards] closing check failed:', err?.code || err?.name);
      } finally {
        c.running = false;
        if (c.again && closers.get(key) === c) watchClose(key, c.job);
      }
    }
    // A tap on the Close card: the words written ahead of time, or new ones.
    async function close({ tab, meeting, lines, userName, refresh }) {
      const user = await authority.getUser();
      if (!user) throw fail('signed_out');
      const mapping = await mappingFor(user.uid, tab, meeting);
      if (!mapping?.meetingId) throw fail('no_meeting');
      const data = await call(user.uid, closePath(mapping.meetingId), {
        lines: await toLines(lines, mapping.scheme), ...(await commonBody(user, { userName })), ...(await cardsChoice()), open: true, ...(refresh ? { refresh: true } : {}),
      });
      if ((await authority.getUser())?.uid !== user.uid) throw fail('account_changed');
      await keepClose(user.uid, mapping.meetingId, data);
      return data.close;
    }

    // ---- tab requests ----
    async function mappingFor(uid, tab, meeting) {
      const k = `${MAP_PREFIX}${uid}:${tab}`;
      const m = (await storage.get(k))[k];
      if (m?.meetingId) return m;
      return meeting?.sessionId ? sync.ensureMeeting(uid, tab, meeting) : null;
    }

    // What the Cards tab shows. Restores saved cards from the backend once per meeting (a new
    // browser session, or the panel opened after cards were made elsewhere).
    async function view(tab, meeting) {
      const user = await authority.getUser();
      if (!user) return { signedIn: false };
      const k = `${MAP_PREFIX}${user.uid}:${tab}`;
      const mapping = (await storage.get(k))[k];
      const allowed = await cardsAllowed();
      if (!mapping?.meetingId) return { signedIn: true, on: allowed, offBy: allowed ? null : 'settings', cards: [], meetingId: null };
      const on = allowed && await meetingOn(user.uid, mapping.meetingId);
      // Which switch turned Cards off: Settings (every meeting) or this meeting's own switch.
      const offBy = on ? null : allowed ? 'meeting' : 'settings';
      let st = await getState(user.uid, mapping.meetingId);
      if (!st?.restored) {
        st = await patchState(user.uid, mapping.meetingId, { restored: true });
        call(user.uid, `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/cards`).then(async (data) => {
          await patchState(user.uid, mapping.meetingId, (cur) => {
            const patch = {};
            if (!cur.cards?.length && data.cards?.length) Object.assign(patch, { cards: data.cards, gateOpen: !!data.gateOpen });
            if (!cur.lastPass && data.lastPass) Object.assign(patch, { lastPass: data.lastPass, gateOpen: !!(cur.gateOpen || data.gateOpen), needed: data.needed || null });
            if (data.enabled === false) patch.enabled = false;
            return Object.keys(patch).length ? patch : null;
          });
        }).catch((err) => { if (err?.code === 'route_not_found') patchState(user.uid, mapping.meetingId, { error: 'route_not_found' }).catch(() => {}); });
      }
      return {
        signedIn: true, on, offBy, meetingId: mapping.meetingId,
        cards: st.cards || [], gateOpen: !!st.gateOpen, needed: st.needed || null, lastPass: st.lastPass || null,
        enabled: st.enabled !== false, creditLeft: st.creditLeft ?? null, saver: !!st.saver, error: st.error || null, running: !!st.running, close: st.close || null,
      };
    }

    // Writes (or returns) the card's spoken line, and keeps the stored list in step.
    // `position` (1-based, where the tab showed the card) goes to the Learning Log.
    async function open({ tab, meeting, cardId, lines, userName, meetingId, position }) {
      const user = await authority.getUser();
      if (!user) throw fail('signed_out');
      const mapping = await mappingFor(user.uid, tab, meeting);
      if (!mapping?.meetingId) throw fail('no_meeting');
      if (meetingId && mapping.meetingId !== meetingId) throw fail('account_changed');
      const pos = Number.isInteger(position) && position >= 0 && position <= 1000 ? { position } : {};
      const body = { lines: await toLines(lines, mapping.scheme), ...(await commonBody(user, { userName })), model: (await cardsChoice()).model, ...pos };
      const path = `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/cards/${encodeURIComponent(cardId)}/open`;
      let data;
      try {
        data = await call(user.uid, path, body);
      } catch (err) {
        if (err?.code !== 'invalid_request') throw err; // an older server without `model` / `position` here
        const { model, position: p, ...older } = body;
        data = await call(user.uid, path, older);
      }
      await patchState(user.uid, mapping.meetingId, (st) => (st.cards?.length ? { cards: st.cards.map((c) => (c.id === cardId ? { ...c, ...data.card, rank: c.rank, points: c.points } : c)) } : null));
      return data.card;
    }

    async function dismiss({ tab, meeting, cardId }) {
      const user = await authority.getUser();
      if (!user) throw fail('signed_out');
      const mapping = await mappingFor(user.uid, tab, meeting);
      if (!mapping?.meetingId) throw fail('no_meeting');
      await patchState(user.uid, mapping.meetingId, (st) => (st.cards?.length ? { cards: st.cards.filter((c) => c.id !== cardId) } : null));
      await call(user.uid, `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/cards/${encodeURIComponent(cardId)}/dismiss`, {});
      return true;
    }

    // The user used a card's words (Copy): Learning Log only. An older server has no route: ignored.
    async function used({ tab, meeting, cardId, action }) {
      const user = await authority.getUser();
      if (!user || action !== 'copy') return false;
      const mapping = await mappingFor(user.uid, tab, meeting);
      if (!mapping?.meetingId) return false;
      try {
        await call(user.uid, `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/cards/${encodeURIComponent(cardId)}/used`, { action });
      } catch (err) {
        if (err?.code !== 'route_not_found') throw err;
      }
      return true;
    }

    async function seen({ tab, meeting, ids }) {
      const user = await authority.getUser();
      const list = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string').slice(0, 200);
      if (!user || !list.length) return false;
      const mapping = await mappingFor(user.uid, tab, meeting);
      if (!mapping?.meetingId) return false;
      await patchState(user.uid, mapping.meetingId, (st) => (st.cards?.length ? { cards: st.cards.map((c) => (list.includes(c.id) ? { ...c, seen: true } : c)) } : null));
      await call(user.uid, `/v1/meetings/${encodeURIComponent(mapping.meetingId)}/ai/cards/seen`, { ids: list });
      return true;
    }

    function onAccount(user) {
      for (const map of [lanes, follows, closers]) for (const key of [...map.keys()]) if (!user || !key.startsWith(`${CARDS_PREFIX}${user.uid}:`)) map.delete(key);
    }

    return { onTurn, view, open, close, dismiss, seen, used, onAccount, _lanes: lanes, _follows: follows, _closers: closers };
  }

  self.MeetMemoCards = { createCardsEngine, cardsKey, CARDS_PREFIX };

  // ---- wiring (skipped by tests that load this file with MEETMEMO_SYNC_NO_AUTOSTART) ----
  if (self.MEETMEMO_SYNC_NO_AUTOSTART || !self.chrome?.runtime?.onConnect || !self.MeetMemoSync) return;
  const { authority, engine: sync } = self.MeetMemoSync;
  const cards = createCardsEngine({
    storage: chrome.storage.local,
    sessionStorage: chrome.storage.session,
    authority,
    sync,
    baseUrl: self.MEETMEMO_CONFIG.apiBaseUrl,
    segmentDocId: self.MeetMemoSegmentId.segmentDocId,
    minGapMs: configuredGap,
  });
  self.MeetMemoSync.cards = cards;

  // Turns from meeting tabs (the same port transcript lines use).
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'meetmemo-sync' || port.sender?.id !== chrome.runtime.id) return;
    port.onMessage.addListener((msg) => {
      if (msg?.type !== 'turn' || !msg.meeting?.sessionId) return;
      cards.onTurn({ tab: String(msg.meeting.sessionId), meeting: msg.meeting, lines: msg.lines, userName: msg.userName })
        .catch((err) => console.warn('[MeetMemo cards] turn dropped:', err?.message));
    });
  });

  // The Cards tab: watches its meeting and sends open / dismiss / seen.
  const docks = new Set(); // { port, tab, meeting }
  let pushTimer = null;
  async function push(d) {
    if (!d.tab) return;
    try {
      const state = await cards.view(d.tab, d.meeting);
      if (docks.has(d)) d.port.postMessage({ type: 'state', ...state });
    } catch (err) {
      if (docks.has(d)) console.warn('[MeetMemo cards] panel update failed:', err?.message);
    }
  }
  const pushAll = () => {
    if (pushTimer || !docks.size) return;
    pushTimer = setTimeout(() => { pushTimer = null; docks.forEach(push); }, 120);
  };
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'meetmemo-cards' || port.sender?.id !== chrome.runtime.id) return;
    const d = { port, tab: null, meeting: null };
    docks.add(d);
    port.onDisconnect.addListener(() => docks.delete(d));
    port.onMessage.addListener(async (msg) => {
      if (msg?.type === 'watch' && msg.meeting?.sessionId) {
        d.tab = String(msg.meeting.sessionId);
        d.meeting = msg.meeting;
        await push(d);
        return;
      }
      if (!d.tab || !['open', 'close', 'dismiss', 'seen', 'used'].includes(msg?.type)) return;
      let reply;
      try {
        const args = { meetingId: msg.meetingId, tab: d.tab, meeting: d.meeting, cardId: String(msg.cardId || ''), lines: msg.lines, userName: msg.userName, ids: msg.ids, position: msg.position, action: msg.action, refresh: msg.refresh === true };
        const data = msg.type === 'open' ? await cards.open(args) : msg.type === 'close' ? await cards.close(args) : msg.type === 'dismiss' ? await cards.dismiss(args) : msg.type === 'used' ? await cards.used(args) : await cards.seen(args);
        reply = { type: 'result', reqId: msg.reqId, ok: true, data };
      } catch (err) {
        const code = err?.name === 'TimeoutError' ? 'timeout' : err instanceof TypeError ? 'network' : err?.code || 'failed';
        reply = { type: 'result', reqId: msg.reqId, ok: false, error: { code, message: err?.message || '' } };
        if (msg.type === 'open' && code !== 'signed_out') {
          self.MeetMemoBugs?.report({ feature: 'ai', platform: d.meeting?.platform || undefined, error: `${code}: ${err?.message || ''}`, description: `Claude card open failed (${code})` });
        }
      }
      if (msg.reqId && docks.has(d)) { try { port.postMessage(reply); } catch { /* the tab went away */ } }
    });
  });
  // PREFS_KEY: the Settings Cards switch (and the Cards model) take effect in open tabs at once.
  const WATCH = [CARDS_PREFIX, AA_PREFIX, MAP_PREFIX, PREFS_KEY];
  chrome.storage.onChanged.addListener((changes) => {
    if (Object.keys(changes).some((k) => WATCH.some((p) => k.startsWith(p)))) pushAll();
  });
  authority.onChange((user) => { cards.onAccount(user); pushAll(); });
})();
