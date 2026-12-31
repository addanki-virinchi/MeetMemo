// Installs a MeetMemo update between calls (F41). Chrome downloads an approved version by itself (when it
// starts and every few hours) and installs it once this worker is idle, which can also be a quiet moment
// of a call; the panel then stops until the meeting tab is refreshed. So while an update waits:
//   - a call is on: the worker stays awake, which keeps Chrome from installing it;
//   - no call for a while and no MeetMemo page open: it is installed at once.
// Nothing is shown and Chrome is never asked to look for updates (Google advises against it).
//
// Classic script (importScripts); requires extension-auth/session.js (STATUS_KEY). `heardAt` in the sync
// status is written by sync/worker.js.
(() => {
  const KEY = 'meetmemo_update'; // storage.local: { version, tried? }
  const QUIET_MS = 10 * 60_000; // as long as a rejoin still counts as the same call (REJOIN_MS, sync/worker.js)
  const AWAKE_MS = 20_000; // Chrome stops an idle worker after 30 s
  const TAB_REPLY_MS = 3_000;

  // Runs in the meeting page. Meet keeps its address on the "You left the meeting" page, so there the hang-up
  // button or the page before joining ([data-meeting-code], as in content.js, tx) tells.
  function pageInCall() {
    if (location.host !== 'meet.google.com') return !!self.MEETMEMO_SYNC?.currentMeeting?.();
    return !!document.querySelector('[data-meeting-code]') || [...document.querySelectorAll('i')].some((i) => i.textContent.trim() === 'call_end');
  }

  function createUpdater({ chrome, statusKey, now = () => Date.now(), every = setInterval, stop = clearInterval, log = console }) {
    const get = async (k) => (await chrome.storage.local.get(k))[k];
    const meetingPages = () => chrome.runtime.getManifest().content_scripts.find((c) => c.js.includes('sync/content.js')).matches;
    let awake = null;
    let running = null;

    function stayAwake(on) {
      if (on && awake === null) awake = every(() => chrome.runtime.getPlatformInfo().catch(() => {}), AWAKE_MS);
      if (!on && awake !== null) { stop(awake); awake = null; }
    }

    async function tabInCall(tab) {
      try {
        const frames = await Promise.race([
          chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pageInCall }),
          new Promise((resolve) => { setTimeout(resolve, TAB_REPLY_MS, null); }),
        ]);
        return !frames || frames.some((f) => f.result);
      } catch { return false; } // a page MeetMemo cannot run on, such as an error page
    }

    async function inCall() {
      const heard = Object.values((await get(statusKey))?.meetings || {}).some((m) => now() - (m.heardAt || 0) < QUIET_MS);
      if (heard) return true;
      const tabs = (await chrome.tabs.query({ url: meetingPages() })).filter((t) => !t.discarded);
      return (await Promise.all(tabs.map(tabInCall))).some(Boolean);
    }

    // Reloading closes MeetMemo's own pages, and with them a text that is being written.
    const pageOpen = async () => (await chrome.runtime.getContexts?.({ contextTypes: ['TAB', 'POPUP'] }) || []).length > 0;

    async function look() {
      const update = await get(KEY);
      if (!update || update.tried || update.version === chrome.runtime.getManifest().version) { stayAwake(false); return; }
      const busy = await inCall();
      stayAwake(busy);
      if (busy || await pageOpen()) return;
      await chrome.storage.local.set({ [KEY]: { ...update, tried: true } }); // once per version: never a reload loop
      log.info(`[MeetMemo] installing version ${update.version}`);
      chrome.runtime.reload();
    }

    // One look at a time.
    function check() {
      running ||= look().catch((e) => log.warn('[MeetMemo] update check failed', e?.message)).finally(() => { running = null; });
      return running;
    }

    async function available({ version }) {
      stayAwake(true); // until it is known whether a call is on
      if ((await get(KEY))?.version !== version) await chrome.storage.local.set({ [KEY]: { version } });
      await running;
      return check();
    }

    return { available, check };
  }

  self.MeetMemoUpdater = { createUpdater, KEY };

  if (self.MEETMEMO_SYNC_NO_AUTOSTART || !self.chrome?.runtime?.onUpdateAvailable) return;
  const updater = createUpdater({ chrome, statusKey: self.MeetMemoSession.STATUS_KEY });
  chrome.runtime.onUpdateAvailable.addListener((details) => { updater.available(details); });
  chrome.alarms?.onAlarm.addListener((a) => { if (a.name === 'meetmemo-sync-retry') updater.check(); }); // once a minute
})();
