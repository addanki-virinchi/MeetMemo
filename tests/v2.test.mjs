// V2 on the extension side: model controls (Haiku and Sonnet only), the
// calculator results passed through to the meeting panel, the recap client and plain-text copy,
// and the cleaned-up meeting panel (no save-status icon, extra buttons in a "More" menu, no
// Share or Screenshot buttons). Backend behaviour is covered in backend/test/v2.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read, runClassic, loadApiClient } from './harness.mjs';
import { recapText } from '../ai/recapPanel.js';

function sseResponse(chunks) {
  const enc = new TextEncoder();
  const body = new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close(); } });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function engine(prefs, fetchImpl) {
  const ctx = runClassic(['sync/assist-worker.js'], { MEETMEMO_SYNC_NO_AUTOSTART: true, TextDecoder, Intl });
  return ctx.MeetMemoAssist.createAssistEngine({
    storage: { get: async () => ({ meetmemo_prefs: prefs }) },
    authority: { getUser: async () => ({ uid: 'A' }), getAuth: async () => ({ idToken: 'tok', user: { uid: 'A' } }) },
    sync: { ensureMeeting: async () => ({ meetingId: 'm1', scheme: 2 }), drain: async () => {} },
    baseUrl: 'http://api.test',
    segmentDocId: async (id) => `s_${id}`,
    fetchImpl,
  });
}

test('V2-EXT-01: Ask in the meeting panel returns the calculations with the answer', async () => {
  const calc = { label: 'Left', expression: '12000 - 4500', result: 7500, resultText: '7500', inputs: [{ value: 12000, label: 'Budget', time: '10:00', speaker: 'Priya', found: true }] };
  const e = engine({}, async () => sseResponse([
    'event: meta\ndata: {"threadId":"t1","lineCount":2}\n\n',
    `event: calc\ndata: ${JSON.stringify({ index: 0, calc })}\n\n`,
    'event: delta\ndata: {"text":"7,500 is left."}\n\nevent: done\ndata: {"status":"complete"}\n\n',
  ]));
  const r = await e.ask({ meeting: { sessionId: 's1' }, question: 'How much is left?' });
  assert.equal(r.text, '7,500 is left.');
  assert.deepEqual(JSON.parse(JSON.stringify(r.calcs)), [calc]); // the worker runs in another VM realm
});

test('V2-EXT-02: Haiku, Sonnet and Opus 5.5 are sent; an unknown model falls back to the Claude tab default (Opus 5.5)', async () => {
  for (const [model, sent] of [['claude-haiku-5-5', 'claude-haiku-5-5'], ['claude-made-up-9', 'claude-opus-5-5']]) {
    const bodies = [];
    const e = engine({ aiModel: model, aiEffort: 'high' }, async (url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return sseResponse(['event: delta\ndata: {"text":"ok"}\n\nevent: done\ndata: {"status":"complete"}\n\n']);
    });
    await e.ask({ meeting: { sessionId: 's1' }, question: 'q' });
    assert.equal(bodies[0].model, sent, model);
    assert.equal(bodies[0].effort, 'high');
  }
  for (const f of ['sync/assist-worker.js', 'sync/live-worker.js', 'ai/askPanel.js', 'ai/recapPanel.js', 'sync/assist-dock.js', 'settings.js', 'settings.html']) {
    assert.match(read(f), /claude-opus-5-5/, `${f} offers Opus 5.5`);
  }
});

test('V2-EXT-03: the model picker stays in the Claude tab and Settings has plain rows, no Advanced section', () => {
  const html = read('settings.html');
  assert.doesNotMatch(html, /class="advanced"/);
  assert.match(html, /id="ai-model"[\s\S]*claude-haiku-5-5[\s\S]*claude-sonnet-5-5/);
  assert.match(html, /id="ai-effort"[\s\S]*low[\s\S]*medium[\s\S]*high/);
  const dock = read('sync/assist-dock.js');
  assert.match(dock, /'chip pick'/);
  assert.match(dock, /tools\.append\(behBtn, picker\.wrap\)/, 'My instructions and the model picker sit together');
  assert.match(dock, /docsBtn, tools, auto/);
  assert.match(dock, /flex-wrap: nowrap/, 'the controls row never wraps');
});

test('V2-EXT-04: recap client calls and plain-text copy', async () => {
  const seen = [];
  const api = loadApiClient({ TextDecoder, AbortController })({
    baseUrl: 'http://api.test',
    authProvider: { getAuth: async () => ({ idToken: 't', user: { uid: 'A' } }) },
    fetchImpl: async (url, opts) => { seen.push([opts.method, url, opts.body ? JSON.parse(opts.body) : null]); return new Response('{"recap":null}', { status: 200 }); },
  });
  await api.getRecap('m 1');
  await api.generateRecap('m1', { effort: 'low' });
  await api.saveRecap('m1', { summary: 'S' });
  assert.deepEqual(seen, [
    ['GET', 'http://api.test/v1/meetings/m%201/ai/recap', null],
    ['POST', 'http://api.test/v1/meetings/m1/ai/recap', { effort: 'low' }],
    ['PUT', 'http://api.test/v1/meetings/m1/ai/recap', { summary: 'S' }],
  ]);

  const text = recapText({
    summary: 'We agreed the scope.',
    decisions: [{ text: 'Use Shopify', refs: [] }],
    actionItems: [{ task: 'Send proposal', owner: 'Ana', due: 'Friday', refs: [] }, { task: 'Share logins', owner: '', due: '', refs: [] }],
    openQuestions: [],
    followUp: { scope: 'Build the store.', access: ['Shopify admin'], nextStep: 'Proposal call', draft: 'Hi Sam, thanks for the call.' },
  });
  assert.equal(text, [
    'Summary', 'We agreed the scope.', '',
    'Decisions', '- Use Shopify', '',
    'Action items', '- Send proposal · Owner: Ana · Due: Friday', '- Share logins', '',
    'Follow-up', 'Scope: Build the store.', 'Access needed:', '- Shopify admin', 'Next step: Proposal call', '', 'Draft message:', 'Hi Sam, thanks for the call.',
  ].join('\n'));
});

test('V2-EXT-05: the meeting panel has no save-status icon, a More menu, and Screenshot and Pause as header tools', () => {
  const content = read('content.js');
  const once = (s) => assert.equal(content.split(s).length - 1, 1, s.slice(0, 80));
  assert.equal(content.split('createElement(QP,').length - 1, 0, 'save-status indicator not mounted (header or minimised)');
  once('self.MEETMEMO_PANEL_MENU?self.MEETMEMO_PANEL_MENU.render(ye.default,[');
  for (const label of ['"All meetings"', '"Settings"', '"AI behaviour"', '"Open transcript"', '"Help & feedback"', '"Delete this transcript"']) assert.ok(content.includes(`label:${label}`), label);
  // Open transcript moved from the header into the More menu (F20), opening the same page.
  once('{id:"transcript",label:"Open transcript",hidden:!r?.meetingId,onClick:()=>window.open(gn(`/transcripts/${r.meetingId}`))}');
  assert.equal(content.split('defaultMessage:"View transcript list"').length - 1, 0, 'home icon moved into the menu');
  assert.equal(content.split('defaultMessage:"Manage MeetMemo settings"').length - 1, 0, 'settings icon moved into the menu');
  once('self.MEETMEMO_PANEL_PRIVACY?self.MEETMEMO_PANEL_PRIVACY.items(ye.default):'); // privacy shield stays
  assert.equal(content.split('createElement(zke,').length - 1, 0, 'the Transcript header button is gone');
  once('Ln.default.createElement("span",{"data-meetmemo-shot":"",className:"mm-tool mm-shot-host","data-label":"Screenshot"})');
  once('Ln.default.createElement("div",{className:"mm-tool","data-label":t?.isPaused?"Resume":"Pause"},Ln.default.createElement(Hke,');
  // No separate toolbar box under the transcript: the same controls are handed to the header.
  assert.equal(content.split('className:"mm-toolbar"').length - 1, 0, 'no bottom toolbar box');
  once('saveStatus:o,mmTools:Ln.default.createElement("div",{className:"mm-header-tools",ref:d},Ln.default.createElement("span",{"data-meetmemo-shot":""');
  once('function nCt({mmTools:mmX,mmCollapsed:mmC,');
  once('"mm-header-actions flex w-full flex-row justify-end gap-1"},mmX||null,');
  assert.equal(content.split('createElement(pRe,').length - 1, 0, 'no Share button (it duplicated Open transcript)');
  assert.equal(content.split('createElement(bNe,').length - 1, 0, 'not the old vendor screenshot button (its backend is gone); ours is data-meetmemo-shot');
  once('let Bt=null;!1&&(C?Bt='); // minimised screenshot button off

  assert.equal(content.split('confirm("Do you want to delete this transcription?")').length - 1, 0, 'delete confirms inside the menu, not with window.confirm');
  once('confirm:"Click again to delete. This can\x27t be undone."');

  // The menu: trigger with aria state; items run their callback and close; hidden items are left out;
  // danger items sit last under a divider and need a second click.
  const ctx = runClassic(['ui/panelMenu.js'], {});
  const hooks = [];
  let cursor = 0;
  const React = {
    createElement: (type, props, ...children) => {
      if (typeof type === 'function') { cursor = 0; return type({ ...props, children }); }
      return { type, props: props || {}, children: children.flat().filter((c) => c != null) };
    },
    useState: (v) => { const i = cursor++; if (!hooks[i]) hooks[i] = { v }; const slot = hooks[i]; return [slot.v, (n) => { slot.v = n; }]; },
    useRef: () => ({ current: null }),
    useEffect: () => {},
  };
  const text = (node) => (typeof node === 'string' ? node : (node?.children || []).map(text).join(''));
  const ran = [];
  const items = [
    { id: 'delete', label: 'Delete', danger: true, confirm: 'Click again', onClick: () => ran.push('del') },
    { id: 'meetings', label: 'All meetings', onClick: () => ran.push('a') },
    { id: 'b', label: 'Hidden', hidden: true },
  ];
  let tree = ctx.MEETMEMO_PANEL_MENU.render(React, items);
  const trigger = tree.children[0];
  assert.equal(trigger.props['aria-haspopup'], 'menu');
  assert.equal(trigger.props['aria-expanded'], false);
  trigger.props.onClick();
  tree = ctx.MEETMEMO_PANEL_MENU.render(React, items);
  let menu = tree.children[1];
  assert.equal(menu.props.role, 'menu');
  assert.deepEqual(menu.children.map((c) => c.props.role), ['menuitem', 'separator', 'menuitem'], 'navigation, divider, then danger');
  assert.deepEqual(menu.children.filter((c) => c.props.role === 'menuitem').map(text), ['All meetings', 'Delete']);
  assert.equal(menu.children[0].children[0].type, 'svg', 'items have icons');

  menu.children[2].props.onClick(); // first click only arms Delete
  assert.deepEqual(ran, []);
  tree = ctx.MEETMEMO_PANEL_MENU.render(React, items);
  menu = tree.children[1];
  assert.ok(menu.children[2].props.className.includes('is-armed'));
  assert.equal(text(menu.children[2]), 'DeleteClick again');
  menu.children[2].props.onClick();
  assert.deepEqual(ran, ['del']);
  assert.equal(hooks[0].v, false, 'menu closes after a choice');
  assert.equal(hooks[1].v, null, 'confirmation resets');

  trigger.props.onClick();
  tree = ctx.MEETMEMO_PANEL_MENU.render(React, items);
  tree.children[1].children[0].props.onClick();
  assert.deepEqual(ran, ['del', 'a']);
  assert.equal(hooks[0].v, false);

  const manifest = JSON.parse(read('manifest.json'));
  const bridge = manifest.content_scripts.find((c) => c.js.includes('sync/content.js'));
  assert.ok(bridge.js.indexOf('ui/panelMenu.js') > -1, 'menu script loads with the bridge scripts');
});
