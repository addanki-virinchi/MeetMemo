// Google Meet, page world (manifest "world": "MAIN"): how much sound each side makes, for the call
// log (sync/report-dock.js, F29). Read-only: it answers a "MeetMemo-audio-probe" event with
// the running audio energy of the microphone and of the remote audio, from getStats() on the peer
// connection googlemeet.inline.js already found. It sends nothing to Meet, opens no channel, wraps
// nothing and never touches the caption subscription (F24: exactly one recovery mechanism).
// No audio is read or recorded, only the browser's own loudness counters.
// It also answers with the window width this page sees: googlemeet.inline.js makes it 320px smaller while
// the panel reserves its strip (F30), and only the page's own world can tell whether that is still so.
(() => {
  const root = document.documentElement;
  let busy = false;
  root.addEventListener('MeetMemo-audio-probe', async () => {
    root.dispatchEvent(new CustomEvent('MeetMemo-page-width', { detail: { told: window.innerWidth } }));
    const pc = window.MeetMemoRtc?.RTCPeerConnection;
    if (busy || !pc?.getStats || pc.connectionState !== 'connected') return;
    busy = true;
    try {
      let you = -1;
      let others = -1;
      (await pc.getStats()).forEach((s) => {
        if ((s.kind || s.mediaType) !== 'audio' || typeof s.totalAudioEnergy !== 'number') return;
        if (s.type === 'media-source') you = Math.max(you, 0) + s.totalAudioEnergy;
        else if (s.type === 'inbound-rtp') others = Math.max(others, 0) + s.totalAudioEnergy;
      });
      root.dispatchEvent(new CustomEvent('MeetMemo-audio-levels', { detail: { you, others } }));
    } catch { /* the connection closed meanwhile */ } finally { busy = false; }
  });
})();
