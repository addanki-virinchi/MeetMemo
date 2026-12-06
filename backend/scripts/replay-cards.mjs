#!/usr/bin/env node
// Replay test for the version 3 Cards tab (MeetMemo-v3-Cards-spec.md, "Test").
//
// Replays a timestamped transcript through the real Cards route (routes/aiCardsRouter.js) and the
// real Claude API, one client turn at a time, with the meeting clock set to each line's time. It
// uses an in-memory store (nothing is written to Firestore) and prints the cards after every pass,
// the seconds each pass took, and the cost from the price table in src/ai/models.js.
//
//   node scripts/replay-cards.mjs <transcript.txt> --user "Radu" [--docs prep.md ...]
//                                 [--model claude-sonnet-5-5] [--dec4]
//
// Transcript: one line per caption, "m:ss Speaker: text" or "[hh:mm:ss] Speaker: text", e.g.
//   3:01 Munirah: We're kind of starting to get disheartened
// --user names the MeetMemo user's speaker label (everyone else is the client).
// --dec4 checks the December 4 call's expected results at the end (exit code 1 if one fails):
//   no cards before about 3:01; the "still optimistic" worry is a card by 3:05 and is on top with a
//   count of 3 by 3:15; "weekly orders" shows as a question the user asked that was never
//   answered; "where do they drop off" is never offered as an Ask card.
// Needs ANTHROPIC_API_KEY (backend/.env or the environment).
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config } from '../src/config.js';
import { createAnthropicClient } from '../src/ai/client.js';
import { costOf } from '../src/ai/models.js';
import { createCardsRouter } from '../src/routes/aiCardsRouter.js';
import { errorHandler, notFound } from '../src/middleware/error.js';
import { createFakeFirestore, FieldPath } from '../test/fakeFirestore.js';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
const opts = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const file = args.find((a, i) => !a.startsWith('--') && !['--user', '--docs', '--model'].includes(args[i - 1]));
if (!file) { console.error('Usage: node scripts/replay-cards.mjs <transcript.txt> --user "Name" [--docs file ...] [--model id] [--dec4]'); process.exit(2); }
const userName = opt('--user');
const model = opt('--model') || undefined;
const dec4 = args.includes('--dec4');

// ---- transcript ----
const BASE = Date.UTC(2026, 11, 4, 15, 0, 0); // the clock only matters relative to itself
const lines = [];
for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
  const m = raw.match(/^\s*\[?(?:(\d+):)?(\d+):(\d{2})\]?\s+([^:]{1,80}):\s*(.+)$/);
  if (!m) continue;
  const [, h, mm, ss, speaker, text] = m;
  const secs = (Number(h || 0) * 3600) + Number(mm) * 60 + Number(ss);
  lines.push({ id: `seg${String(lines.length + 1).padStart(5, '0')}`, speaker: speaker.trim(), text: text.trim(), ts: BASE + secs * 1000, secs });
}
if (!lines.length) { console.error('No transcript lines found. Expected "m:ss Speaker: text".'); process.exit(2); }
const fmt = (secs) => `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;

// ---- server with an in-memory store and the real model ----
const real = createAnthropicClient(config.ai);
if (!real) { console.error('ANTHROPIC_API_KEY is not set (or AI_ENABLED=false).'); process.exit(2); }
let spent = 0;
const anthropic = {
  messages: {
    async parse(params, o) {
      const msg = await real.messages.parse(params, o);
      const u = msg.usage || {};
      spent += costOf(params.model, { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens }) || 0;
      return msg;
    },
  },
};
const db = createFakeFirestore();
const uid = 'replay';
await db.collection('meetings').doc('m1').set({ ownerId: uid, title: path.basename(file), platform: 'upwork' });
for (const f of opts('--docs')) {
  await db.collection('users').doc(uid).collection('contextDocs').doc(path.basename(f)).set({ name: path.basename(f), text: fs.readFileSync(f, 'utf8'), active: true, createdAt: 0 });
}
let clock = BASE;
const app = express();
app.use(express.json({ limit: '15mb' }));
app.use((req, res, next) => { req.user = { uid, name: userName }; next(); });
app.use('/v1/meetings/:id/ai/cards', createCardsRouter({ db, FieldPath, anthropic, model: config.ai.cardsModel, perWindow: 100_000, now: () => clock, passTimeoutMs: 180_000 }));
app.use(notFound);
app.use(errorHandler);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}/v1/meetings/m1/ai/cards`;

// ---- replay: a pass after each finished client turn ----
const isUser = (l) => userName && l.speaker.toLowerCase() === userName.toLowerCase();
const timeline = [];
const failures = [];
console.log(`Replaying ${lines.length} lines from ${file}${model ? ` on ${model}` : ''}${opts('--docs').length ? ` with ${opts('--docs').length} document(s)` : ' with no documents'}\n`);
for (let i = 0; i < lines.length; i += 1) {
  const l = lines[i];
  await db.collection('meetings').doc('m1').collection('segments').doc(l.id).set({ speaker: l.speaker, text: l.text, ts: l.ts });
  const next = lines[i + 1];
  const turnEnds = !next || next.speaker !== l.speaker;
  if (!turnEnds || isUser(l)) continue;
  clock = l.ts;
  const started = Date.now();
  const res = await fetch(`${base}/pass`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lines: [], ...(userName ? { accountName: userName } : {}), ...(model ? { model } : {}) }) });
  const body = await res.json();
  const ms = Date.now() - started;
  if (!res.ok) { console.log(`${fmt(l.secs)}  pass failed: ${body.error} ${body.message || ''}`); failures.push(`pass at ${fmt(l.secs)} failed: ${body.error}`); continue; }
  timeline.push({ secs: l.secs, cards: body.cards, ran: body.ran });
  const lp = body.lastPass;
  const ran = [body.ran?.answer && 'answer', body.ran?.ask && 'ask'].filter(Boolean).join('+')
    || (lp?.outcome === 'waiting' ? `waiting (${lp.substance} of ${body.needed}, counted ${lp.by})` : 'skipped (user turn)');
  console.log(`${fmt(l.secs)}  ${ran}  ${(ms / 1000).toFixed(1)} s  $${spent.toFixed(4)} so far${lp?.outcome === 'complete' && !body.cards.length ? '\n   (pass complete, no cards)' : ''}`);
  for (const c of body.cards.slice(0, 8)) console.log(`   ${String(c.rank).padStart(2)}. ${c.kind === 'ask' ? (c.best ? 'Ask*  ' : 'Ask   ') : 'Answer'} ${String(c.points).padStart(3)}  ${c.text}${c.mentions >= 2 ? `  ×${c.mentions}` : ''}${c.kind === 'answer' ? `  (${c.type})` : ''}`);
}
const all = (await (await fetch(base)).json()).all;
server.close();
console.log(`\nDone. ${timeline.length} passes, ${all.length} cards saved, about $${spent.toFixed(3)} in total.`);

if (dec4) {
  const at = (mmss) => { const [m, s] = mmss.split(':').map(Number); return m * 60 + s; };
  const cardsBy = (secs) => timeline.filter((t) => t.secs <= secs).at(-1)?.cards || [];
  const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures.push(what); };
  console.log('\nDecember 4 checks:');
  check(timeline.filter((t) => t.secs < at('3:01')).every((t) => !t.cards.length), 'no cards before about 3:01');
  const optimistic = (c) => c.kind === 'answer' && c.type === 'worry' && /optimistic/i.test(c.text);
  check(cardsBy(at('3:05')).some(optimistic), 'the "still optimistic" worry is a card by 3:05');
  const top315 = cardsBy(at('3:15'))[0];
  check(!!top315 && optimistic(top315) && top315.mentions >= 3, 'it is on top with a count of 3 by 3:15');
  check(all.some((c) => c.type === 'unanswered' && /order/i.test(c.text)), '"weekly orders" shows as a question the user asked that was never answered');
  check(!timeline.some((t) => t.cards.some((c) => c.kind === 'ask' && /drop(ped)? ?off/i.test(`${c.text} ${c.question || ''}`))), '"where do they drop off" is never offered as an Ask card');
}
if (failures.length) process.exit(1);
