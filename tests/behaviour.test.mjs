// AI behaviour instructions in the extension: the page (behaviour.html / behaviour.js), the ways
// to reach it, and the Claude tab's status of it (sync/assist-worker.js docs()).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runClassic } from './harness.mjs';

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
