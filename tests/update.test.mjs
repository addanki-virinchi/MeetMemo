// F41: an update waits for the end of a call and is then installed by itself (the real sync/update-worker.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read, runClassic } from './harness.mjs';

const MIN = 60_000;
const manifest = JSON.parse(read('manifest.json'));

function setup({ tabs = [], pages = [], heardAt = 0, stored } = {}) {
  const s = { t: 1_000_000_000, tabs, pages, version: '3.1.1', reloads: 0, timers: new Map(), log: [] };
  const local = new Map(Object.entries({ status: { meetings: { a: { heardAt } } }, ...(stored ? { meetmemo_update: stored } : {}) }));
  const chrome = {
    runtime: {
      getManifest: () => ({ ...manifest, version: s.version }),
      getContexts: async ({ contextTypes }) => { assert.deepEqual([...contextTypes], ['TAB', 'POPUP']); return s.pages; },
      getPlatformInfo: async () => ({}),
      reload: () => { s.reloads += 1; },
    },
    storage: { local: { get: async (k) => ({ [k]: structuredClone(local.get(k)) }), set: async (o) => { for (const [k, v] of Object.entries(o)) local.set(k, structuredClone(v)); } } },
    tabs: { query: async ({ url }) => { assert.ok(url.includes('*://meet.google.com/*-*-*')); return s.tabs; } },
    scripting: {
      executeScript: async ({ target, func }) => {
        const tab = s.tabs.find((x) => x.id === target.tabId);
        if (tab.broken) throw new Error('Cannot access');
        // The real check, run in a small stand-in for that tab's page.
        const icons = (tab.icons || []).map((textContent) => ({ textContent }));
        const document = { querySelector: (q) => (q === '[data-meeting-code]' && tab.preview ? {} : null), querySelectorAll: () => icons };
        const page = { MEETMEMO_SYNC: { currentMeeting: () => (tab.call ? { sessionId: 's' } : null) } };
        return [{ result: new Function('location', 'document', 'self', `return (${func})()`)({ host: tab.host }, document, page) }];
      },
    },
  };
  const ctx = runClassic(['sync/update-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true });
  let n = 0;
  s.updater = ctx.MeetMemoUpdater.createUpdater({
    chrome, statusKey: 'status', now: () => s.t, log: { info() {}, warn: (...a) => s.log.push(a) },
    every: (f) => { n += 1; s.timers.set(n, f); return n; }, stop: (id) => s.timers.delete(id),
  });
  s.heard = (at) => local.set('status', { meetings: { a: { heardAt: at } } });
  s.saved = () => local.get('meetmemo_update');
  return s;
}

test('UPDATE-01: an update that arrives during a call waits, Chrome is kept from installing it, and it is installed after the call', async () => {
  const s = setup({ tabs: [{ id: 1, host: 'meet.google.com', icons: ['mic', ' call_end '] }] });
  s.heard(s.t);
  await s.updater.available({ version: '3.1.2' });
  assert.equal(s.reloads, 0);
  assert.equal(s.timers.size, 1, 'the worker stays awake, so Chrome does not see it idle');
  s.t += 30 * MIN; // nobody has said anything, but the meeting is still open
  await s.updater.check();
  assert.equal(s.reloads, 0);
  s.tabs[0] = { id: 1, host: 'meet.google.com', preview: true };
  await s.updater.check();
  assert.equal(s.reloads, 0, 'about to join');
  s.tabs[0] = { id: 1, host: 'meet.google.com', call: true }; // "You left the meeting": the address stays
  s.heard(s.t - 2 * MIN); // a dropout, or the next call is about to start
  await s.updater.check();
  assert.equal(s.reloads, 0);
  assert.equal(s.timers.size, 1);
  s.t += 9 * MIN;
  await s.updater.check();
  assert.equal(s.reloads, 1);
  assert.equal(s.timers.size, 0);
  assert.deepEqual(s.log, []);
});

test('UPDATE-02: Zoom, Teams and Upwork pages only count while a call is on; an open MeetMemo page is never closed', async () => {
  const s = setup({ tabs: [{ id: 1, host: 'teams.microsoft.com', call: true }, { id: 2, host: 'app.zoom.us', broken: true }] });
  await s.updater.available({ version: '3.1.2' });
  assert.equal(s.reloads, 0, 'a Teams call');
  s.tabs[0].call = false;
  s.pages = [{ contextType: 'TAB' }];
  await s.updater.check();
  assert.equal(s.reloads, 0, 'a text may be half written on the AI behaviour page');
  assert.equal(s.timers.size, 0, 'no call: nothing to keep awake for');
  s.pages = [];
  await s.updater.check();
  assert.equal(s.reloads, 1);
});

test('UPDATE-03: each version is tried once, and nothing happens without an update', async () => {
  const s = setup();
  await s.updater.check();
  assert.equal(s.reloads, 0);
  await s.updater.available({ version: '3.1.2' });
  assert.equal(s.reloads, 1);
  await s.updater.available({ version: '3.1.2' }); // Chrome did not install it: no reload loop
  await s.updater.check();
  assert.equal(s.reloads, 1);
  s.version = '3.1.2';
  await s.updater.check();
  assert.equal(s.reloads, 1);
  await s.updater.available({ version: '3.1.3' });
  assert.equal(s.reloads, 2);
  assert.deepEqual(s.saved(), { version: '3.1.3', tried: true });

  const sw = read('service-worker.js');
  assert.ok(sw.indexOf("'sync/update-worker.js'") > sw.indexOf("'sync/worker.js'"));
  assert.doesNotMatch(read('sync/update-worker.js'), /requestUpdateCheck\(/);
  for (const p of ['scripting', 'storage', 'alarms']) assert.ok(manifest.permissions.includes(p));
});
