// AI behaviour instructions in the extension: the page (behaviour.html / behaviour.js), the ways
// to reach it, and the Claude tab's status of it (sync/assist-worker.js docs()).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createBrowser, deferred, runClassic, runModulePage, settle } from './harness.mjs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('BEHAVIOUR-EXT-01: the page has every control its script uses, and is reachable from everywhere', () => {
  const html = read('behaviour.html');
  const js = read('behaviour.js');
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, id] of js.matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.has(id), `behaviour.html has #${id}`);
  assert.match(html, /<script type="module" src="behaviour.js">/);
  assert.match(js, /api\.getAiBehaviour[\s\S]*api\.saveAiBehaviour[\s\S]*api\.setAiBehaviourEnabled[\s\S]*api\.deleteAiBehaviour/);
  assert.match(js, /readDocument\(file\)/, 'files are read like meeting documents');

  for (const page of ['history.html', 'settings.html', 'help.html', 'privacy.html', 'transcript.html', 'unavailable.html']) {
    const nav = read(page).match(/<nav[\s\S]*?<\/nav>/)[0]; // body text may link it too (privacy.html)
    assert.equal(nav.split('href="behaviour.html">AI behaviour</a>').length - 1, 1, `${page} nav`);
  }
  assert.match(read('history.html'), /decide what Claude knows; to change how it speaks and responds, use <a href="behaviour.html">/);

  const manifest = JSON.parse(read('manifest.json'));
  assert.ok(manifest.web_accessible_resources.some((w) => w.resources.includes('behaviour.html')));
  assert.match(read('sync/worker.js'), /OWN_PAGES = \[[^\]]*'behaviour'/);
  assert.match(read('extension-auth/links.js'), /PAGES = \[[^\]]*'behaviour'/);
  assert.match(read('content.js'), /\{id:"behaviour",label:"AI behaviour",hidden:!!t,onClick:\(\)=>self\.MEETMEMO_LINKS\?\.openPage\("behaviour"\)\}/, 'in-meeting More menu');
  const dock = read('sync/assist-dock.js');
  // F26: the panel's ⋯ menu "This meeting" section (MEETMEMO_ASSIST.menuItems) has it, with its on/off state.
  assert.match(dock, /\{ id: 'behaviour', label: 'AI behaviour', sub: behaviourSub\(\)[^}]*\n\s*onClick: \(\) => self\.MEETMEMO_LINKS\?\.openPage\('behaviour'\) \}/, 'meeting menu item');
});

function engine(routes) {
  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  return ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async () => ({}) },
    authority: { getUser: async () => ({ uid: 'A' }), getAuth: async () => ({ idToken: 'tok', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }) },
    baseUrl: 'http://api.test',
    segmentDocId: async (id) => `s_${id}`,
    fetchImpl: async (url) => {
      const r = routes[new URL(url).pathname];
      return typeof r === 'number' ? Response.json({ error: 'route_not_found' }, { status: r }) : Response.json(r);
    },
  });
}

test('BEHAVIOUR-EXT-02: the Claude tab learns whether custom behaviour is on; an older server counts as off', async () => {
  const docs = { items: [{ active: true }, { active: false }] };
  let r = await engine({ '/v1/context-docs': docs, '/v1/ai-behaviour': { instructions: { name: 'style.md', enabled: true } } }).docs();
  assert.deepEqual({ ...r, behaviour: { ...r.behaviour } }, { meetingId: null, active: 1, total: 2, behaviour: { enabled: true, name: 'style.md' } });
  r = await engine({ '/v1/context-docs': docs, '/v1/ai-behaviour': { instructions: { name: 'style.md', enabled: false } } }).docs();
  assert.equal(r.behaviour.enabled, false);
  r = await engine({ '/v1/context-docs': docs, '/v1/ai-behaviour': { instructions: null } }).docs();
  assert.equal(r.behaviour, null);
  r = await engine({ '/v1/context-docs': docs, '/v1/ai-behaviour': 404 }).docs();
  assert.equal(r.behaviour, null, 'documents still load from a server without the feature');
  assert.equal(r.active, 1);
});

test('BEHAVIOUR-EXT-03: saving shows an instruction check; capabilities come from the server; skipped instructions show in the Claude tab', async () => {
  const { loadApiClient } = await import('./harness.mjs');
  const seen = [];
  const api = loadApiClient({ TextDecoder, AbortController })({
    baseUrl: 'http://api.test',
    authProvider: { getAuth: async () => ({ idToken: 't', user: { uid: 'A' } }) },
    fetchImpl: async (url, opts) => { seen.push([opts.method, url, opts.body ? JSON.parse(opts.body) : null]); return new Response('{"check":null}', { status: 200 }); },
  });
  await api.checkAiBehaviour();
  assert.deepEqual(seen, [['POST', 'http://api.test/v1/ai-behaviour/check', {}]]);

  const js = read('behaviour.js');
  const html = read('behaviour.html');
  // The full review runs after every save and when a loaded document has only the quick scan.
  assert.match(js, /reviewAfterSave = true;[\s\S]*if \(myGen === gen && reviewAfterSave\) \{ reviewAfterSave = false; runCheck\(\); \}/);
  assert.match(js, /if \(check\?\.status === 'quick'\) runCheck\(\);/);
  assert.match(js, /api\.checkAiBehaviour\(/);
  // Every kind of finding has a place: conflicts, unsupported capabilities, unclear parts, sources, what is applied.
  for (const t of ['t be followed as written', 'Needs something MeetMemo doesn','Unclear, so Claude follows the evident intent', "group('Sources'", "group('What Claude will do'"]) assert.ok(js.includes(t), t);
  // Capabilities: rendered from the server's lists, with the live document count; static text only as a fallback.
  assert.match(js, /capabilities = r\.capabilities \|\| null;/);
  assert.match(js, /api\.listContextDocs\(/);
  assert.match(html, /id="cap-configurable"[\s\S]*id="cap-sources"[\s\S]*id="cap-fixed"/);
  assert.match(html, /id="caps-fallback"/);
  assert.doesNotMatch(html, /Instructions change the delivery, never the truth/, 'the old static explanation is gone');

  const dock = read('sync/assist-dock.js');
  assert.match(dock, /const skipped = !isAsk && Array\.isArray\(d\?\.skipped\)/);
  assert.match(dock, /el\('b', '', 'Not followed: '\)/);
});

// ---- The upload box shows at once, also while the server wakes up (F41) ----

const KEY = 'meetmemo_behaviour';
const doc = (over = {}) => ({ name: 'style.docx', source: 'text', text: 'Be brief.', chars: 9, enabled: true, updatedAt: 1_798_000_000_000, ...over });
const reply = (instructions) => ({ instructions, limit: 20_000, capabilities: null, check: instructions && { status: 'done', conflicts: [], unsupported: [] } });

// The real page script on a small stand-in document, with a server that answers only when told to.
async function openPage(browser, { uid = 'A' } = {}) {
  const make = () => ({
    hidden: false, disabled: false, value: '', placeholder: '', title: '', className: '', checked: false, children: [], on: {}, text: '',
    get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); },
    set textContent(v) { this.text = String(v); this.children = []; },
    append(...c) { this.children.push(...c); }, prepend(...c) { this.children.unshift(...c); },
    replaceChildren(...c) { this.text = ''; this.children = c; },
    addEventListener(n, f) { this.on[n] = f; }, classList: { toggle() {} }, focus() {}, click() {},
  });
  const els = Object.fromEntries([...read('behaviour.html').matchAll(/\sid="([^"]+)"/g)].map((m) => [m[1], make()]));
  const load = deferred();
  const save = deferred();
  const sent = [];
  let setUser;
  const F = runClassic(['ui/format.js'], { Intl }).MeetMemoFormat;
  const ctx = runModulePage('behaviour.js', {
    chrome: browser.chromeFor(), document: { getElementById: (id) => els[id], createElement: make }, MeetMemoFormat: F, confirm: () => true, addEventListener() {},
  }, {
    settings: { apiBaseUrl: 'http://api.test' },
    createAuthProvider: () => ({ onAuthStateChanged: (cb) => { setUser = cb; cb(uid && { uid, sid: `s-${uid}`, email: `${uid}@x.test` }); } }),
    createClient: () => ({
      getAiBehaviour: () => load.promise,
      saveAiBehaviour: (body) => { sent.push(body); return save.promise; },
      deleteAiBehaviour: async () => null,
      listContextDocs: async () => ({ items: [] }),
    }),
    readDocument: async (f) => ({ kind: 'text', text: f.text }),
    mimeFor: () => 'text/plain',
  });
  await settle();
  assert.equal(ctx.__error, undefined);
  const upload = async (name, text) => { els.file.on.change({ target: { files: [{ name, text, size: text.length }], value: 'x' } }); await settle(); };
  return { els, load, save, sent, upload, setUser: (u) => setUser(u), memory: () => browser.local.data.get(KEY) };
}

test('BEHAVIOUR-EXT-04: the upload box is there before the server answers, first with no memory, then with the last visit', async () => {
  const browser = createBrowser();
  const first = await openPage(browser);
  assert.equal(first.els['signed-in'].hidden, false);
  assert.equal(first.els.empty.hidden, false, 'the upload box shows on the very first visit too');
  assert.equal(first.els.upload.disabled, false);
  assert.equal(first.els['empty-lead'].textContent, '', 'it does not claim there are no instructions');
  assert.equal(first.els['state-badge'].textContent, 'Loading…');
  first.load.resolve(reply(doc()));
  await settle();
  assert.equal(first.els.empty.hidden, true);
  assert.equal(first.els.text.value, 'Be brief.');
  assert.deepEqual({ ...first.memory(), file: { ...first.memory().file } }, { uid: 'A', file: { name: 'style.docx', source: 'text', chars: 9, enabled: true, updatedAt: 1_798_000_000_000 } }, 'the text itself is never kept');

  const next = await openPage(browser);
  assert.equal(next.els['file-row'].hidden, false);
  assert.equal(next.els['file-name'].textContent, 'style.docx');
  assert.equal(next.els['state-badge'].textContent, 'On');
  assert.match(next.els['state-text'].textContent, /^From your last visit\. Loading the latest…$/);
  assert.equal(next.els.replace.disabled, false, 'a new file can be uploaded at once');
  assert.deepEqual([next.els.text.disabled, next.els.enabled.disabled, next.els.restore.disabled], [true, true, true], 'the rest waits for the latest version');
  assert.equal(next.els['check-card'].hidden, true);
  next.load.resolve(reply(doc({ name: 'newer.docx', text: 'Newer.', chars: 6, enabled: false })));
  await settle();
  assert.equal(next.els['file-name'].textContent, 'newer.docx', 'a change made on another computer replaces the memory');
  assert.equal(next.els['state-badge'].textContent, 'Off');
  assert.deepEqual([next.els.text.disabled, next.els.enabled.disabled, next.els.restore.disabled], [false, false, false]);
  assert.equal(next.memory().file.name, 'newer.docx');
});

test('BEHAVIOUR-EXT-05: an upload before the server answers wins over the late first load; when it fails, the load is used', async () => {
  for (const lateLoad of ['during', 'after']) {
    const p = await openPage(createBrowser());
    await p.upload('mine.txt', 'Mine.');
    assert.equal(p.sent.length, 1);
    assert.match(p.els.status.textContent, /^Saving mine\.txt… The server is waking up/);
    if (lateLoad === 'during') { p.load.resolve(reply(null)); await settle(); }
    p.save.resolve(reply(doc({ name: 'mine.txt', text: 'Mine.', chars: 5 })));
    await settle();
    if (lateLoad === 'after') { p.load.resolve(reply(null)); await settle(); }
    assert.equal(p.els['file-name'].textContent, 'mine.txt', `load ${lateLoad} the save`);
    assert.equal(p.els.text.value, 'Mine.');
    assert.equal(p.memory().file.name, 'mine.txt');
  }
  const p = await openPage(createBrowser());
  await p.upload('mine.txt', 'Mine.');
  p.load.resolve(reply(doc()));
  await settle();
  p.save.reject(Object.assign(new Error('Too long.'), { status: 422, code: 'instructions_too_long' }));
  await settle();
  assert.equal(p.els['file-name'].textContent, 'style.docx');
  assert.match(p.els.status.textContent, /Couldn't save your instructions\. Too long\./);
  assert.equal(p.els.replace.disabled, false);
});

test('BEHAVIOUR-EXT-06: words typed before the answer are kept; a failed load leaves the upload usable; another account sees nothing', async () => {
  const typed = await openPage(createBrowser());
  typed.els.write.on.click();
  typed.els.text.value = 'My own words.';
  typed.els.text.on.input();
  typed.load.resolve(reply(doc()));
  await settle();
  assert.equal(typed.els.text.value, 'My own words.');
  assert.equal(typed.els['file-name'].textContent, 'style.docx');
  assert.equal(typed.els.discard.hidden, false);

  const browser = createBrowser();
  await browser.local.set({ [KEY]: { uid: 'A', file: { name: 'style.docx', source: 'text', chars: 9, enabled: true, updatedAt: null } } });
  const down = await openPage(browser);
  down.load.reject(new TypeError('Failed to fetch'));
  await settle();
  assert.match(down.els['state-text'].textContent, /From your last visit\. The latest could not be loaded\./);
  assert.match(down.els.status.textContent, /Couldn't load your instructions/);
  assert.deepEqual([down.els.replace.disabled, down.els.restore.disabled, down.els.text.disabled], [false, true, true]);

  const other = await openPage(browser, { uid: 'B' });
  assert.equal(other.els['file-row'].hidden, true, 'the memory belongs to one account');
  assert.equal(other.els['state-badge'].textContent, 'Loading…');
  other.setUser(null);
  await settle();
  assert.equal(other.els['signed-in'].hidden, true);
  assert.equal(other.els['signed-out'].hidden, false);
});

test('BEHAVIOUR-EXT-07: signing out removes what the page remembers', async () => {
  const browser = createBrowser();
  const chromeApi = browser.chromeFor();
  await browser.local.set({
    [KEY]: { uid: 'A', file: null },
    meetmemo_session: { uid: 'A', sid: 's1', idToken: 't', refreshToken: 'r', expiresAt: Date.now() + 1e6 },
  });
  const ctx = runClassic(['extension-auth/session.js', 'extension-auth/sessionAuthority.js'], { chrome: chromeApi });
  const authority = Object.values(ctx).find((v) => v && typeof v.createSessionAuthority === 'function').createSessionAuthority({ storage: chromeApi.storage.local, baseUrl: 'http://api.test' });
  assert.equal(await authority.signOut(), true);
  assert.equal(browser.local.data.has(KEY), false);
  assert.match(read('privacy.html'), /AI behaviour instructions \(not their text\)/);
});
