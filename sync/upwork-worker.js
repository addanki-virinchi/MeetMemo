// Upwork meetings — service-worker side (loaded by service-worker.js).
//
// The meeting scripts (panel, transcript sync, Upwork captions adapter) are declared in the
// manifest for Upwork meeting URLs, which covers opening a meeting directly, from an invitation
// link, or reloading it. Two cases a manifest match cannot cover are handled here by injecting
// the same scripts, in the same order, into the tab:
//   - in-app navigation: Upwork is a single-page app, so reaching /nx/meeting/<id> from
//     Messages may not load a new page. sync/upwork.js (on every Upwork page) reports it.
//   - tabs already in a meeting when the extension is installed or updated.
// Injection is skipped when the tab already runs a live copy of the adapter.
(() => {
  const MSG = 'meetmemo-upwork-meeting';
  const URLS = ['*://*.upwork.com/nx/meeting/*', '*://*.upwork.com/nx/UVM_*'];
  const MEETING_URL = /^https?:\/\/(?:[a-z0-9-]+\.)?upwork\.com\/nx\/(?:meeting\/[A-Za-z0-9_-]{4,100}|UVM_[A-Za-z0-9_-]{4,96})(?:[/?#]|$)/i;
  const busy = new Set(); // tab ids being injected

  // The manifest's own lists, so this never drifts from the declared scripts.
  function meetingScripts() {
    const cs = chrome.runtime.getManifest().content_scripts || [];
    const sync = cs.find((c) => c.js?.includes('sync/upwork-captions.js'));
    const panel = cs.find((c) => c.js?.includes('content.js'));
    return { sync: sync?.js || [], panelJs: panel?.js || [], panelCss: panel?.css || [] };
  }

  async function inject(tabId) {
    if (busy.has(tabId)) return false;
    busy.add(tabId);
    try {
      const target = { tabId }; // top frame only, like the manifest entries
      const [probe] = await chrome.scripting.executeScript({
        target,
        func: () => {
          let live = false;
          try { live = !!self.MEETMEMO_UPWORK?.alive(); } catch { /* left over from an old version */ }
          // A panel left over from before an update must be replaced (content.js checks this flag).
          if (!live && window.MeetMemo) window.__MeetMemoUpdateRecovery = true;
          return live;
        },
      });
      if (probe?.result) return false;
      const { sync, panelJs, panelCss } = meetingScripts();
      if (panelCss.length) await chrome.scripting.insertCSS({ target, files: panelCss });
      if (sync.length) await chrome.scripting.executeScript({ target, files: sync });
      if (panelJs.length) await chrome.scripting.executeScript({ target, files: panelJs });
      return true;
    } catch (err) {
      console.warn('[MeetMemo] could not start in the Upwork meeting tab', err?.message || err);
      return false;
    } finally {
      busy.delete(tabId);
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.type !== MSG) return; // other listeners handle everything else
    const tabId = sender?.tab?.id;
    const url = sender?.url || sender?.tab?.url || '';
    if (sender?.id !== chrome.runtime.id || tabId == null || (sender.frameId ?? 0) !== 0 || !MEETING_URL.test(url)) return;
    void inject(tabId);
  });

  chrome.runtime.onInstalled?.addListener(async () => {
    try {
      const tabs = await chrome.tabs.query({ url: URLS });
      for (const t of tabs) if (t.id != null) await inject(t.id);
    } catch { /* no tabs permission for this query; tabs start on their next load */ }
  });

  self.MeetMemoUpworkWorker = { inject, MEETING_URL, MSG };
})();
