// Extension service worker entry point.
// Loads the bundled MeetMemo background (unchanged) plus the local auth/sync layer.
// The bundle is loaded inside try/catch so a failure there cannot stop transcript sync.
// Internal bug tracker first (debug/bug-tracker.js), so it also records a failure to load the
// bundle; it is optional and can never stop the rest from loading.
try {
  importScripts('meetmemo.config.js', 'debug/bug-tracker.js');
} catch (err) {
  console.error('[MeetMemo] internal bug tracker failed to load', err);
}
try {
  importScripts('background.js');
} catch (err) {
  console.error('[MeetMemo] bundled background.js failed to load', err);
}
// Order matters: config, shared session helpers, the session authority (sole writer of the
// local session), segment ids, then the sync engine that wires everything up.
importScripts(
  'meetmemo.config.js',
  'extension-auth/session.js',
  'extension-auth/sessionAuthority.js',
  'sync/segment-id.js',
  'sync/worker.js',
  'sync/live-worker.js', // live auto-answer; uses the sync engine's meeting mappings
  'sync/assist-worker.js', // Claude tab buttons (Q, A, Concerns, Close) and Ask me anything
  'sync/cards-worker.js', // version 3 Cards tab: background passes after each client turn
  'sync/screen-worker.js', // reads the shared screen while the user has switched it on (off by default)
  'sync/upwork-worker.js', // Upwork meetings: start the meeting scripts after in-app navigation / install
  'sync/update-worker.js', // installs a MeetMemo update between calls
);
