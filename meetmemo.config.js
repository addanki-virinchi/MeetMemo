// Shared, public (non-secret) settings for the MeetMemo auth + sync layer.
// Loaded by extension pages via <script src> and by the service worker via importScripts,
// so both read the same values. Don't edit by hand: `node scripts/set-api-url.mjs <url>`
// updates this file and the matching manifest.json "host_permissions" entry together.
// Moving hosts (Render -> DigitalOcean -> ...) only means running that script again.
self.MEETMEMO_CONFIG = {
  apiBaseUrl: 'https://meetmemo-api.onrender.com',
  // Internal bug tracker for V1 testing (debug/bug-tracker.js, page: debug/bugs.html). Records the
  // extension's own errors locally in this browser only; set to false for a build without it.
  internalBugTracker: true,
  // Version 3: the Cards tab (sync/cards-worker.js) replaced live auto-answer (sync/live-worker.js).
  // true turns the old per-question answers back on alongside the cards.
  liveAutoAnswer: false,
  // Cards (Background AI): how often a meeting's background analysis may run while the call is
  // active, in milliseconds. Passes never overlap; turns that arrive during a pass are coalesced
  // into one more run (sync/cards-worker.js), and the server skips a pass when the client has said
  // nothing new.
  cardsIntervalMs: 5000,
  // Shared-screen reading (sync/screen-worker.js), only while the user has switched it on (Settings
  // or the Claude tab's "This Meeting" menu; off by default) and the meeting tab is on screen: how
  // often the tab is checked, in milliseconds, and how many of 256 picture bits must change before
  // a frame is sent (unchanged frames never leave the browser).
  screenIntervalMs: 3000,
  screenChangeBits: 20,
};
