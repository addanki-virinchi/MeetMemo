// BUGS-01..: internal V1 bug tracker (debug/bug-tracker.js) — store, classification, redaction,
// and the capture path meeting tab -> service worker -> storage -> tracker page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, runClassic, settle } from './harness.mjs';

const KEY = 'meetmemo_bugs';
// Makes a VM context identify as the service worker (self instanceof ServiceWorkerGlobalScope).
const SW_SCOPE = { [Symbol.hasInstance]: () => true };
const quietConsole = () => {
  const lines = [];
  const rec = (level) => (...a) => lines.push([level, ...a]);
  return { lines, error: rec('error'), warn: rec('warn'), info: rec('info'), log: rec('log') };
};
const helpers = () => runClassic(['debug/bug-tracker.js'], { MEETMEMO_BUGS_NO_AUTOSTART: true }).MeetMemoBugs;

function memoryStorage() {
  const data = new Map();
  return {
    data,
    async get(k) { return data.has(k) ? { [k]: structuredClone(data.get(k)) } : {}; },
    async set(o) { for (const [k, v] of Object.entries(o)) data.set(k, structuredClone(v)); },
  };
}

function storeWithClock() {
  const B = helpers();
  let t = 1_000_000;
  const storage = memoryStorage();
  const store = B.createBugStore({ storage, now: () => t });
  return { B, store, storage, tick: (ms = 1000) => { t += ms; return t; }, db: () => storage.data.get(KEY) };
}

test('BUGS-01: a report gets a sequential id and every tracked field', async () => {
  const { store } = storeWithClock();
  const { bug } = await store.add({ platform: 'zoom', feature: 'ai', error: 'TypeError: x is undefined', description: 'Answer card broke', logs: 'stack…' });
  assert.equal(bug.id, 'MM-0001');
  assert.equal(bug.platform, 'zoom');
  assert.equal(bug.feature, 'ai');
  assert.equal(bug.status, 'New');
  assert.equal(bug.description, 'Answer card broke');
  assert.equal(bug.error, 'TypeError: x is undefined');
  assert.equal(bug.logs, 'stack…');
  assert.equal(bug.notes, '');
  assert.equal(bug.occurrences, 1);
  assert.ok(bug.createdAt > 0 && bug.lastSeenAt === bug.createdAt);
  const second = await store.add({ error: 'other' });
  assert.equal(second.bug.id, 'MM-0002');
});

test('BUGS-02: the same automatic error is one bug with a count; ids and numbers in it are ignored', async () => {
  const { store, tick, db } = storeWithClock();
  await store.add({ platform: 'googlemeet', feature: 'saving', error: 'HTTP 503 for meeting abc123def456' });
  tick();
  const r = await store.add({ platform: 'googlemeet', feature: 'saving', error: 'HTTP 502 for meeting 0011223344aa' });
  assert.equal(r.duplicate, true);
  assert.equal(db().bugs.length, 1);
  assert.equal(db().bugs[0].occurrences, 2);
  assert.ok(db().bugs[0].lastSeenAt > db().bugs[0].createdAt);
  // A different platform is a different bug; manual reports are never merged.
  await store.add({ platform: 'zoom', feature: 'saving', error: 'HTTP 503 for meeting x' });
  await store.add({ source: 'manual', platform: 'googlemeet', feature: 'saving', error: 'HTTP 503 for meeting abc123def456' });
  assert.equal(db().bugs.length, 3);
});

test('BUGS-03: a fixed bug that happens again is reopened and the regression recorded', async () => {
  const { store, db } = storeWithClock();
  const { bug } = await store.add({ feature: 'widget', error: 'drag failed' });
  await store.update(bug.id, { status: 'Fixed', notes: 'Clamped the drag bounds' });
  await store.add({ feature: 'widget', error: 'drag failed' });
  const b = db().bugs[0];
  assert.equal(b.status, 'New');
  assert.equal(b.regressions, 1);
  assert.equal(b.notes, 'Clamped the drag bounds'); // notes are left alone
  assert.match(b.history.at(-1).note, /again after being marked Fixed/);
});

test('BUGS-04: status and notes updates are validated and recorded in the history', async () => {
  const { store } = storeWithClock();
  const { bug } = await store.add({ error: 'boom' });
  const u = await store.update(bug.id, { status: 'Under Investigation', notes: 'Looking at the SSE reader', feature: 'ai', platform: 'msteams', id: 'MM-9999' });
  assert.equal(u.status, 'Under Investigation');
  assert.equal(u.notes, 'Looking at the SSE reader');
  assert.equal(u.platform, 'msteams');
  assert.equal(u.id, 'MM-0001'); // not editable
  assert.match(u.history.at(-1).note, /New → Under Investigation/);
  const bad = await store.update(bug.id, { status: 'Done', feature: 'nope' });
  assert.equal(bad.status, 'Under Investigation');
  assert.equal(bad.feature, 'ai');
  await assert.rejects(store.update('MM-0404', { status: 'Fixed' }), /No bug/);
});

test('BUGS-05: delete, clear (ids never reused) and import of another browser\'s export', async () => {
  const { store, db } = storeWithClock();
  await store.add({ error: 'a' });
  await store.add({ error: 'b' });
  assert.equal(await store.remove(['MM-0001']), 1);
  await store.clear();
  assert.equal(db().bugs.length, 0);
  assert.equal((await store.add({ error: 'c' })).bug.id, 'MM-0003');

  const exported = [
    { id: 'MM-0042', createdAt: 500, lastSeenAt: 900, occurrences: 4, source: 'auto', feature: 'ai', platform: 'zoom', error: 'x', status: 'Fixed', signature: 'ai|zoom|x' },
    { id: 'MM-0003', createdAt: db().bugs[0].createdAt, error: 'c' }, // already here
  ];
  assert.equal(await store.importBugs(exported), 1);
  const imported = db().bugs.find((b) => b.importedFrom === 'MM-0042');
  assert.equal(imported.id, 'MM-0004');
  assert.equal(imported.occurrences, 4);
  assert.equal(imported.status, 'Fixed');
  assert.equal(await store.importBugs(exported), 0); // idempotent
});

test('BUGS-06: the list is capped, dropping resolved bugs first', async () => {
  const { store, db, tick } = storeWithClock();
  for (let i = 0; i < 500; i += 1) { tick(); await store.add({ source: 'manual', error: `e${i}`, status: i === 250 ? 'Resolved' : 'New' }); }
  tick();
  await store.add({ source: 'manual', error: 'one more' });
  const bugs = db().bugs;
  assert.equal(bugs.length, 500);
  assert.ok(!bugs.some((b) => b.status === 'Resolved'));
  assert.ok(bugs.some((b) => b.error === 'e0')); // the oldest open bug is kept
});

test('BUGS-07: credentials are redacted; features are classified from logs and stacks', () => {
  const B = helpers();
  const r = B.redact('Authorization: Bearer abc.def-123 idToken="xyz" eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.sig refresh_token=r1');
  assert.doesNotMatch(r, /abc\.def|xyz|eyJhbGci|r1\b/);
  assert.equal(B.classify('[MeetMemo sync] save failed, will retry'), 'saving');
  assert.equal(B.classify('[MeetMemo live] candidate dropped'), 'ai');
  assert.equal(B.classify('at chrome-extension://x/googlemeet.inline.js:1:2'), 'transcription');
  assert.equal(B.classify('sync/claude-dock.js overlay'), 'widget');
  assert.equal(B.classify('uploadContextDoc failed'), 'document');
  assert.equal(B.classify('sync/platforms.js'), 'detection');
  assert.equal(B.classify('something else'), 'other');
});

test('BUGS-08: a meeting tab\'s tagged warning reaches the worker\'s store, and the page edits it over the port', async () => {
  const browser = createBrowser();
  const workerConsole = quietConsole();
  runClassic(['meetmemo.config.js', 'debug/bug-tracker.js'], {
    chrome: browser.chromeFor({ url: 'chrome-extension://ext/service-worker.js' }),
    ServiceWorkerGlobalScope: SW_SCOPE,
    addEventListener() {},
    location: { protocol: 'chrome-extension:', pathname: '/service-worker.js', origin: 'chrome-extension://ext' },
    console: workerConsole,
  });
  await settle();
  assert.equal(browser.local.data.get('meetmemo_bugs_enabled'), true);

  const tabConsole = quietConsole();
  const tab = runClassic(['debug/bug-tracker.js', 'sync/platforms.js'], {
    chrome: browser.chromeFor({ url: 'https://meet.google.com/abc-defg-hij' }),
    addEventListener() {},
    location: { protocol: 'https:', host: 'meet.google.com', origin: 'https://meet.google.com', pathname: '/abc-defg-hij' },
    console: tabConsole,
  });
  await settle();
  tab.console.info('[MeetMemo sync] connected');
  tab.console.warn('[MeetMemo sync] could not queue lines:', 'quota exceeded');
  tab.console.warn('third-party noise'); // untagged warnings are only kept as context
  await settle(40);

  assert.equal(tabConsole.lines.length, 3, 'the original console still prints everything');
  const db = browser.local.data.get(KEY);
  assert.equal(db.bugs.length, 1);
  const bug = db.bugs[0];
  assert.equal(bug.platform, 'googlemeet');
  assert.equal(bug.feature, 'saving');
  assert.match(bug.error, /could not queue lines: quota exceeded/);
  assert.match(bug.logs, /Context: Meeting tab · https:\/\/meet\.google\.com\/abc-defg-hij/);
  assert.match(bug.logs, /\[MeetMemo sync\] connected/);

  // Tracker page: manual report + status change through the worker's port.
  const page = browser.chromeFor({ url: 'chrome-extension://ext/debug/bugs.html' });
  const port = page.runtime.connect({ name: 'meetmemo-bugs' });
  const replies = [];
  port.onMessage.addListener((m) => replies.push(m));
  await settle();
  port.postMessage({ reqId: 1, op: 'add', args: { bug: { description: 'Widget jumps off screen', platform: 'msteams', feature: 'widget', status: 'Under Investigation' } } });
  port.postMessage({ reqId: 2, op: 'update', args: { id: bug.id, patch: { status: 'Fixed', notes: 'Retry on quota error' } } });
  await settle(40);
  assert.ok(replies.every((r) => r.ok), JSON.stringify(replies));
  const after = browser.local.data.get(KEY).bugs;
  assert.equal(after.length, 2);
  assert.equal(after[1].source, 'manual');
  assert.equal(after[1].status, 'Under Investigation');
  assert.equal(after[0].status, 'Fixed');
  assert.equal(after[0].notes, 'Retry on quota error');
});

test('BUGS-09: with the build switch off nothing is stored and meeting tabs restore the console', async () => {
  const browser = createBrowser();
  const workerConsole = quietConsole();
  const originalWarn = workerConsole.warn;
  const w = runClassic(['meetmemo.config.js'], {});
  const cfg = { ...w.MEETMEMO_CONFIG, internalBugTracker: false };
  const worker = runClassic(['debug/bug-tracker.js'], {
    MEETMEMO_CONFIG: cfg,
    chrome: browser.chromeFor({ url: 'chrome-extension://ext/service-worker.js' }),
    ServiceWorkerGlobalScope: SW_SCOPE,
    addEventListener() {},
    location: { protocol: 'chrome-extension:', pathname: '/service-worker.js', origin: 'chrome-extension://ext' },
    console: workerConsole,
  });
  assert.equal(worker.console.warn, originalWarn, 'worker console restored');
  await settle();
  assert.equal(browser.local.data.get('meetmemo_bugs_enabled'), false);

  const tabConsole = quietConsole();
  const tabWarn = tabConsole.warn;
  runClassic(['debug/bug-tracker.js'], {
    chrome: browser.chromeFor({ url: 'https://zoom.us/wc/123456789/join' }),
    addEventListener() {},
    location: { protocol: 'https:', host: 'zoom.us', origin: 'https://zoom.us', pathname: '/wc/123456789/join' },
    console: tabConsole,
  });
  await settle();
  assert.equal(tabConsole.warn, tabWarn, 'tab console restored');
  tabConsole.error('[MeetMemo] something');
  await settle(20);
  assert.equal(browser.local.data.get(KEY), undefined);
});
