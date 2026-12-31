// PANEL-FOLLOW-01..03: the in-meeting live transcript keeps following new captions.
//
// The follow logic lives in the minified panel bundle (content.js, transcript list iK). These tests
// cut that exact code out of the bundle and run it against a fake scroll container, so they test
// what ships, not a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './harness.mjs';

const content = read('content.js');
const START = 'let mmScroller=(0,Iv.useRef)(null),';
const END = ';if(!a)return null;let l=t.filter(u=>u.transcript);';

function followLogic() {
  const from = content.indexOf(START);
  const to = content.indexOf(END, from);
  assert.ok(from > 0 && to > from, 'follow logic found in the transcript list');
  const snippet = content.slice(from, to);
  let jump = false;
  const Iv = { useRef: (v) => ({ current: v }), useState: (v) => [v, (next) => { jump = next; }] };
  const make = new Function('Iv', `${snippet};return {mmScroller,mmAway,mmIntent,mmOnScroll,mmToEnd,mmToLive,mmInput,mmIsAway};`);
  const f = make(Iv);
  // A scroll box: 300px tall view over 2000px of captions, at the bottom.
  const box = { clientHeight: 300, scrollHeight: 2000, scrollTop: 1700 };
  f.mmScroller.current = box;
  f.mmOnScroll(); // remember where we are
  const scroll = (top) => { box.scrollTop = top; f.mmOnScroll(); };
  return { f, box, scroll, jump: () => jump };
}

test('PANEL-FOLLOW-01: a click followed by new captions never stops the transcript from following', () => {
  const { f, box, scroll, jump } = followLogic();
  // The user clicks in the panel (selects text, presses a tab...), then a caption grows the list.
  f.mmInput();
  box.scrollHeight += 120; // content grew below the view; nothing scrolled up
  f.mmOnScroll();
  assert.equal(f.mmIsAway(), false, 'content growth after a click is not "the user scrolled away"');
  f.mmToEnd();
  assert.equal(box.scrollTop, box.scrollHeight, 'the view follows the new caption');
  scroll(box.scrollHeight - box.clientHeight);
  assert.equal(jump(), false, 'no "Back to live" pill while following');
  // The old rule ("not at bottom within 1.5 s of any input" = away) is gone from the bundle.
  assert.equal(content.split('atBottomStateChange:u=>{u?mmAway.current=0:Date.now()-mmIntent.current<1500&&(mmAway.current=Date.now())}').length - 1, 0);
  assert.equal(content.split('atBottomStateChange:u=>{u&&mmAway.current&&mmBack()}').length - 1, 1);
});

test('PANEL-FOLLOW-02: scrolling up to read pauses following and shows "Back to live"; it always resumes', () => {
  const { f, box, scroll, jump } = followLogic();
  f.mmInput();
  scroll(1200); // the reader scrolls up
  assert.equal(f.mmIsAway(), true);
  assert.equal(jump(), true, 'the pill says the view is not live');
  box.scrollHeight += 200;
  f.mmToEnd();
  assert.equal(box.scrollTop, 1200, 'reading position is kept while away');
  // Clicking the pill jumps to the newest line and follows again.
  f.mmToLive();
  assert.equal(box.scrollTop, box.scrollHeight);
  assert.equal(f.mmIsAway(), false);
  assert.equal(jump(), false);
  // Scrolling back down to the bottom by hand also resumes following.
  f.mmInput();
  scroll(900);
  assert.equal(jump(), true);
  scroll(box.scrollHeight - box.clientHeight - 10);
  assert.equal(f.mmIsAway(), false, 'back at the bottom = live again');
  assert.equal(jump(), false);
});

// ---------------------------------------------------------------- PANEL-PERF: per-caption cost

// The shipped incremental grouping (mmTLc), cut from the bundle and run over a greedy grouper with
// per-group state (like the bundle's TL: speaker, time gap from the group's last line, length cap).
function groupingUnderTest() {
  const from = content.indexOf('var mmTLs=');
  const to = content.indexOf('function sJe(e,t,n){', from);
  assert.ok(from > 0 && to > from, 'mmTLc found in the bundle');
  let calls = 0;
  const TL = (e, mode = 'long') => {
    calls += 1;
    const cap = mode === 'short' ? 2 : 4;
    const r = e.filter((b) => !b.isDeleted);
    const out = [];
    let g = null;
    for (const b of r) {
      const last = g?.blocks.at(-1);
      if (g && g.speaker === b.speaker && b.ts - last.ts < 30 && g.blocks.length < cap) { g.blocks.push(b); g.text += ' ' + b.text; }
      else { g = { speaker: b.speaker, blocks: [b], text: b.text }; out.push(g); }
    }
    return out;
  };
  const mmTLc = new Function('TL', `${content.slice(from, to)};return mmTLc;`)(TL);
  return { mmTLc, TL, calls: () => calls };
}
const shape = (groups) => groups.map((g) => `${g.speaker}:${g.blocks.map((b) => `${b.id}=${b.text}`).join(',')}`);

test('PANEL-PERF-01: incremental speaker grouping always equals a full regroup', () => {
  const { mmTLc, TL } = groupingUnderTest();
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let run = 0; run < 40; run += 1) {
    let blocks = []; let ts = 0; let id = 0; const mode = run % 3 ? 'long' : 'short';
    for (let step = 0; step < 150; step += 1) {
      const op = rnd(10);
      const next = blocks.slice(); // immutable updates, like the store (unchanged blocks keep identity)
      if (op < 5 && next.length) { const k = next.length - 1 - rnd(Math.min(3, next.length)); next[k] = { ...next[k], text: next[k].text + ' w' }; } // revise a recent line
      else if (op < 8 || !next.length) { ts += rnd(50); next.push({ id: ++id, speaker: 'ABC'[rnd(3)], ts, text: `l${id}` }); } // new line
      else if (op < 9) { const k = rnd(next.length); next[k] = { ...next[k], text: next[k].text + ' edit' }; } // edit anywhere
      else { const k = rnd(next.length); next[k] = { ...next[k], isDeleted: true }; } // delete
      blocks = next;
      assert.deepEqual(shape(mmTLc(blocks, mode)), shape(TL(blocks, mode)), `run ${run} step ${step}`);
    }
  }
});

test('PANEL-PERF-02: per-caption work no longer scales with the meeting', () => {
  // Grouping: a revision of the newest line regroups only the tail, not 3,000 lines.
  const { mmTLc } = groupingUnderTest();
  let blocks = Array.from({ length: 3000 }, (_, i) => ({ id: i, speaker: i % 2 ? 'A' : 'B', ts: i * 40, text: `line ${i}` }));
  const first = mmTLc(blocks, 'long');
  blocks = blocks.slice(); blocks[2999] = { ...blocks[2999], text: 'line 2999 more' };
  const second = mmTLc(blocks, 'long');
  assert.equal(second.length, first.length);
  assert.equal(second.filter((g, i) => g === first[i]).length, first.length - 2, 'all but the last two groups are reused as-is');
  // Key-points badge: bounded text length instead of joining the whole transcript on every render.
  assert.equal(content.split('(e?.blocks||[]).map(m=>m.transcript).join("").length').length - 1, 0);
  assert.equal(content.split('s=(()=>{let n=0;for(let m of e?.blocks||[])if((n+=(m.transcript??"").length)>ZLe())break;return n})(),').length - 1, 1);
  // Caption upsert searches from the newest line; the widget uses the incremental grouping.
  assert.equal(content.split('o,a=(()=>{for(let k=n.length-1;k>=0;k--)if(n[k].messageId===t.messageId)return n[k]})();').length - 1, 1);
  assert.equal(content.split('return t?.blocks?.length?mmTLc(t.blocks,s):h},[t?.blocks,f,s])').length - 1, 1);
});

test('PANEL-FOLLOW-03: an upward scroll the user did not make (no recent input) never pauses following', () => {
  const { f, scroll, jump } = followLogic();
  scroll(1000); // e.g. the list re-measured itself
  assert.equal(f.mmIsAway(), false);
  assert.equal(jump(), false);
  // The pill is rendered from the bundle and styled by the theme.
  assert.equal(content.split('className:"mm-jump-live","aria-label":"Jump to the newest captions",onClick:mmToLive}').length - 1, 1);
  assert.ok(read('ui/widget-theme.css').includes('.mm-jump-live {'));
});

test('PANEL-OPEN-01: the panel opens on Claude; a call joined again within 10 minutes gets its lines back', () => {
  assert.equal(content.split('activeMainView:"AskMeetMemoAI",activeContentTab:"Transcript"').length - 1, 2);
  assert.equal(content.split('p(zs("AskMeetMemoAI")),o()').length - 1, 3, 'also from the minimised bar');
  assert.doesNotMatch(content, /activeMainView:"LiveTranscript"|zs\("LiveTranscript"\)/);
  assert.equal(content.split('createElement(Zwt,null),ie.default.createElement(Jwt,null)),ie.default.createElement("div",{className:"mm-claude-scroll"}').length - 1, 1, 'captions that did not start are also reported on Claude');
  assert.equal(content.split('r.transcript.id===e&&Date.now()-r.transcript.updatedAt<6e5)').length - 1, 1);
  assert.match(read('sync/worker.js'), /const REJOIN_MS = 10 \* 60_000;/, 'the same 10 minutes');
});
