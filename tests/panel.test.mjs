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

test('PANEL-FOLLOW-03: an upward scroll the user did not make (no recent input) never pauses following', () => {
  const { f, scroll, jump } = followLogic();
  scroll(1000); // e.g. the list re-measured itself
  assert.equal(f.mmIsAway(), false);
  assert.equal(jump(), false);
  // The pill is rendered from the bundle and styled by the theme.
  assert.equal(content.split('className:"mm-jump-live","aria-label":"Jump to the newest captions",onClick:mmToLive}').length - 1, 1);
  assert.ok(read('ui/widget-theme.css').includes('.mm-jump-live {'));
});
