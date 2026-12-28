# MeetMemo: feature registry and working rules

**Read this whole file before you change anything.** It lists every feature MeetMemo has and the rules that keep them working.
**Update it in the same change as every feature you add, change or remove.** Use the "Feature registry" section and, if needed, "Invariants" and "Tests". A feature that is missing from this file will get broken by the next change.

**Never trade existing functionality for a new feature.** Live transcription comes first: a change that makes captions stop, lag or stop scrolling is a regression, whatever else it adds.

Before you finish any change:
1. Run both test suites (see "Tests"): `npm run test:all` from the repo root. Both must pass with zero failures.
2. Go through the registry entries your change touches and confirm that each "must keep" item still holds.
3. If the change touches the panel, capture, sync or AI features, do the manual checks in "Tests → Manual checks" on every platform it can affect.
4. Add or update the entry for what you built, and add a line to the "Change log" at the bottom.

Git: commit straight to `main` and push. No feature branches, no PRs. Commit only when the user asks.

---

## 1. What MeetMemo is

MeetMemo is a Chrome (MV3) extension that captures live captions from Google Meet, Zoom (web), Microsoft Teams and Upwork meetings. It syncs them to the MeetMemo backend, shows them in an in-meeting panel and in a transcript and history viewer, and adds Claude features: Ask Meet Memo, Recap, the Claude tab buttons (with pictures in Ask me anything), the v3 Cards tab and optional shared-screen reading.

| Part | Where | Notes |
|---|---|---|
| In-meeting panel (React bundle) | `content.js`, `content.css`, `ui/widget-theme.css` | Minified prebuilt bundle. **Edit only at exact anchors** (see Invariants). Compact 360 × 540 widget, no bottom toolbar (F15), header = M M mark + More menu + collapse (F25). |
| Our UIs injected into the panel | `sync/*-dock.js`, `ui/panelMenu.js`, `ui/widget-theme.css` | Each one mounts into an empty placeholder element that `content.js` renders (`data-meetmemo-*`), using a shadow root or plain DOM. |
| Caption capture and sync (tab side) | `sync/content.js`, `sync/platforms.js`, `sync/upwork*.js`, `sync/live-detect.js`, `sync/segment-id.js` | |
| Service worker | `service-worker.js` imports `sync/worker.js`, `sync/live-worker.js`, `sync/assist-worker.js`, `sync/cards-worker.js`, `sync/screen-worker.js`, `sync/upwork-worker.js`, `extension-auth/*` | |
| Pages | `history.*`, `transcript.*` (Ask / Recap / live panels in `ai/`), `settings.*`, `behaviour.*`, `help.*`, `privacy.html`, `auth.*`, `popup.*`, `options.*`, `unavailable.*` | |
| Shared UI helpers | `ui/format.js` (export text), `ui/markdown.js`, `ui/docText.js`, `ui/pages.css` | |
| Auth and API | `extension-auth/` (`session.js`, `sessionAuthority.js`, `apiClient.js`, `links.js`, `panelPrivacy.js`) | `apiClient.js` holds no secrets, only the Firebase ID token. |
| Config | `meetmemo.config.js` (`self.MEETMEMO_CONFIG`) | Public values only. |
| Backend | `backend/` (Express + Firestore, Anthropic SDK) | Deployed via `render.yaml`; see `DEPLOYMENT.md`. |
| Specs and plans | `MeetMemo-v3-Cards-spec.md`, `docs/v2-ask-ai/PLAN.md`, `MeetMemo_Live_AI_Implementation_Prompt.md` | Read these for the reasoning behind a feature. |

### Developer setup (identical on every machine)
- **Node 20 or newer** (backend `engines` and root `package.json` say so). The extension tests install nothing; the backend needs `cd backend && npm install` (versions pinned by `backend/package-lock.json`).
- **Run tests with `npm test` / `npm run test:backend` / `npm run test:all`** from the repo root. `scripts/test.mjs` lists the test files itself, so it works in any shell on Windows, macOS and Linux. Don't document or rely on `node --test "tests/*.test.mjs"`: a quoted glob only expands on Node 21+.
- **Load the extension unpacked from the repo root.** `manifest.json` has a `key`, so every developer gets the same id `gnolicpkknhchlmmfgamghnjcbmpndlf`, which the backend's `ALLOWED_ORIGINS` and the Google OAuth redirect expect. Never remove the `key`.
- **API URL**: `meetmemo.config.js` (committed, public). Change it only with `node scripts/set-api-url.mjs <url>`, which also updates `manifest.json` `host_permissions`.
- **Backend secrets** live in `backend/.env.*` (git-ignored); copy `backend/.env.example`. Never commit secrets or machine paths. No code may reference a local path (`C:\…`, `/Users/…`) or a local-only service.
- **Line endings**: `.gitattributes` (`* text=auto`) stores text with LF in the repo; each checkout may convert. Tests must not depend on line endings.
- **This file is committed** (it used to be git-ignored, so other developers never saw these rules).

### Platforms (how captions reach MeetMemo)
All adapters dispatch the same `MeetMemo-message` DOM events (`type: 'speech'` with `messages`), consumed by both the panel bundle and `sync/content.js`.
| Platform | Adapter | Notes |
|---|---|---|
| Google Meet | `googlemeet.inline.js` (injected by `rtcinjector.js`) | Reads Meet's caption data channel; batches every 500 ms, one entry per caption id. Works with Meet's own captions (CC) off (F24). |
| Zoom (web client) | `zoom.inline.js` | One message per caption event; `title-updated` gives the topic. Works only in the browser client (`*.zoom.us/wc/…`). |
| Microsoft Teams | `msteams.inline.js` | Batches every 500 ms. No meeting id in the URL: the adapter sends `meeting-id`; until then the tab uses a per-tab id. Panel is **docked** (`_n()`), not floating. |
| Upwork | `sync/upwork-captions.js` (+ `sync/upwork.js`, `sync/upwork-worker.js`) | Scrapes Upwork's caption feed from the DOM; ids are time + speaker + ordinal so re-renders and reloads update, never duplicate. SPA navigation is followed by injection from the worker. |
A `speech` event with more than 5 messages (or more than 1 in the first 3 s) is treated as a history replay: saved, but never a new turn for Cards or live answers. Keep adapter batches small (≤ 500 ms) so live lines are never mistaken for history.

### Ports (tab ↔ service worker)
| Port | Used by | Purpose |
|---|---|---|
| `meetmemo-sync` | `sync/content.js` ↔ `sync/worker.js` (+ `live-worker`, `cards-worker` listen) | Segments, meeting mapping, `turn` messages for live detection and Cards |
| `meetmemo-claude` | `sync/claude-dock.js` | Claude switch state |
| `meetmemo-assist` | `sync/assist-dock.js` ↔ `sync/assist-worker.js` | Three Claude-tab buttons + Ask me anything |
| `meetmemo-cards` | `sync/cards-dock.js` ↔ `sync/cards-worker.js` | `watch` / `open` (+ `position`) / `dismiss` / `seen` / `used` (Copy, F27) / `close` (F31) → `{type:'result', reqId, ok, data|error}` and state pushes |
| `meetmemo-screen` | `sync/assist-dock.js` ↔ `sync/screen-worker.js` | `tick {meeting}` every `screenIntervalMs` while screen reading is on and the tab is visible → `{type:'status', status, title?}` (F18) |
| (one-shot message) `MeetMemo.get-current-tab-screenshot` | `content.js` (original `gpe`) and `sync/assist-dock.js` (Screenshot button, F20) → bundled `background.js` `iK` | → `{success, screenshot: dataUrl \| undefined}`; `undefined` = the optional `<all_urls>` permission is missing (the background opened Options → Permissions) |
| `meetmemo-open`, `meetmemo-auth`, `meetmemo-upwork-meeting` | pages / Upwork | Open pages, auth bridge, Upwork in-app navigation |

### Storage keys (`chrome.storage.session` unless noted)
- `meetmemo_session`: the signed-in session (the source of truth for identity).
- `meetmemo_map:<uid>:<tab>`: tab → `{meetingId, scheme}` (from `sync.ensureMeeting`).
- `meetmemo_autoanswer:<uid>:<meetingId>`: **the Claude switch** for the meeting. A missing entry means **on**.
- `meetmemo_live:<uid>:…`: live auto-answer cards (legacy and default off).
- `meetmemo_claude:<uid>:…`: Claude-tab answers. `meetmemo_q:…`: queued questions.
- `meetmemo_cards:<uid>:<meetingId>`: v3 Cards state.
- `meetmemo_halts:<sessionId>` (local): one call's caption halts (F32), written only by its tab.
- `meetmemo_prefs` (local): includes `aiModel`/`aiEffort` (Claude tab, Immediate AI) and `cardsModel`/`cardsEffort` (Cards, Background AI); they are independent (F8, F16). `screenCapture` (shared-screen reading, F18): only `true` turns it on; missing = off. `screenIntervalSec` (F18): 3, 5, 10, 15, 30 or 60; anything else = `screenIntervalMs` from config. `cardsEnabled` (F25): only `false` turns Cards off for every meeting; missing = on. `cardsPrepare` (F27, "Prepare answers" in the Cards picker): only `false` stops ready answers; missing = on. Efforts are `low`/`medium`/`high`/`xhigh` ("Extra high"). Also `meetmemo_sync_status`, `meetmemo_sync_meetings`, `meetmemo_upwork_calls`, `meetmemo_teams_call`.

### Backend routes (all behind `requireAuth` except `/v1/auth`)
| Mount | File | Notes |
|---|---|---|
| `/v1/auth` | `routes/auth.js` | |
| `/v1/users` | `routes/users.js` | |
| `/v1/meetings` | `routes/meetingsRouter.js` | Meetings + segments (paged, `after` cursor, max 1000/page). DELETE is recursive and removes every AI subcollection. |
| `/v1/meetings/:id/ai` | `routes/aiRouter.js` | `ask` (SSE), `threads`, `recap`, `/live` (`aiLiveRouter.js`), `/assist` (`aiAssistRouter.js`), `/cards` (`aiCardsRouter.js`; F27 adds `/cards/sort`, `/cards/ready`, `GET /cards/log`, `/cards/:cardId/used`; F31 adds `/cards/close`), `/screen` (`aiScreenRouter.js`, F18). Mounted **before** the meetings router, with its own 24 MB JSON limit (pictures and frames). |
| `/v1/context-docs` | `routes/contextDocsRouter.js` | `users/{uid}/contextDocs/{docId}`: `kind`, `status`, `hash` (dedup), `meetingId` (null = every meeting) (F10) |
| `/v1/ai-behaviour` | `routes/aiBehaviourRouter.js` | Per-account behaviour document + `/check` |
| `/v1/ai-stats` | `app.js` | Cache hit/miss counts of this server process (`ai/cacheStats.js`, F19). Counts only, no user data. |
| `/healthz` | `app.js` | `features` list (includes `'ai-cards'`, `'ai-cards-sort'`, `'ai-cards-ready'`, `'ai-cards-log'`, `'ai-cards-close'`, `'ai-screen'`, `'ai-ask-images'`, `'ai-stats'`) |

Routers are factories that take `db`, `anthropic`, `now` and limits as arguments (the Claude tab and Cards routers also share one `segments` cache, `ai/context.js`), so tests can run them on `backend/test/fakeFirestore.js`. Model choice and prices are in `backend/src/ai/models.js` (`applyModelChoice`, `costOf`, `PRICES`). Config is in `backend/src/config.js`.

---

## 2. Feature registry

Each entry gives what the feature does, where it lives, what must keep working, and the tests that cover it.

### F1. Caption capture and transcript sync (Meet, Zoom, Teams, Upwork)
- What: reads live captions on each platform, settles them into segments, and appends them to `/v1/meetings/:id/segments`. Retries offline and shows the sync status in the panel.
- Where: `sync/content.js`, `sync/platforms.js`, `sync/worker.js`, `sync/segment-id.js` (ids `m2_<32 hex>`), `sync/upwork.js`, `sync/upwork-captions.js`, `sync/upwork-worker.js` (injection for Upwork SPA navigation and tabs that were already open).
- Must keep: segment ids are stable (deduplication relies on them). `MEETMEMO_SYNC.recentLines` is exported. `ensureMeeting(uid, tab, meeting)` returns `{meetingId, scheme}`. Captions from earlier in the meeting (history) are never treated as new turns. Pause in the panel pauses capture here too (`isPaused()` reads the bundle's state).
- Must keep (speed): the caption path does constant work per line. `meetingInfo()` (called on every flush, every turn and every dock scan) uses the tracked `firstTs`, never a loop over all accepted lines. The sync port's `received` reply never waits on Cards, Claude or any network call other than its own queue write.
- Must keep (worker cost): `sync/worker.js` never calls `storage.get(null)` when `getKeys` exists. Local storage also holds the panel's full transcript copies (`store_state_transcript_*`, megabytes in a long meeting), and `drain()` runs after every caption batch. `ownEntries()` / `ownKeys()` read only `meetmemo_q:` / `meetmemo_map:` keys. `claimAnonymous` reads values only when an anonymous queue exists, and the expiry sweep runs at most once a minute (`SWEEP_EVERY_MS`). Known remaining cost: `receive()` rewrites the whole tab queue per batch, which is small when online and signed in but grows while lines can't upload (signed out or offline, up to `MAX_QUEUE_LINES`). Don't cache the queue in memory: in incognito "split" mode a second worker shares `storage.local`.
- Tests: `SYNC-*` (incl. `SYNC-PERF-01`), `PLATFORM-*`, `UPWORK-*`, `ROUTING-*`, `PANEL-PAUSE-*`.

### F2. Sign-in and session authority
- What: Google / Firebase sign-in. One session authority, in the service worker. Every view follows the signed-in identity and drops the previous account's data when the account changes.
- Where: `extension-auth/*`, `auth.*`, `background.js`.
- Must keep: `apiClient` `expectUid` refuses to send another account's token. Retries once after a 401. Every async view step checks its generation/uid.
- Tests: `AUTH-*`, `GOOGLE-*`, `SHARE-*`.

### F3. Pages: history, transcript viewer, settings, help, privacy, unavailable
- What: meeting list and search, transcript reader (live view `?live=1`), settings, help, privacy. The panel "More" menu (`ui/panelMenu.js`) opens them.
- Where: `history.*`, `transcript.*`, `settings.*`, `help.*`, `privacy.html`, `unavailable.*`, `extension-auth/links.js`, `ui/pages.css`.
- Must keep (live view `?live=1`): each new `savedAt` asks for a reload through `liveReload()`, **throttled** to 300 ms (never postponed by later saves) and **never cancelling a reload in flight**; a save that lands mid-reload queues exactly one more. (Before 2026-12-09 every save cancelled the running reload, so on a long meeting the live view froze until the room went quiet.) Identity changes still cancel through `gen`.
- Tests: `VIEW-*` (incl. `VIEW-LIVE-01`), `PAGES-*`, `PRIVACY-*`, `UI-*`, `ROUTE-*`.

### F4. Export (transcript and history download)
- What: plain-text export of a meeting. **Includes the Claude section (`claudeText`, F22) and the v3 cards section** (`cardsText`, with Card taps). Files: Transcript, Cards, Claude and **Learning log** (`learningText`, F27; "Download all" zips the four).
- Where: `ui/format.js` (`cardsText(cards, items)` exported), `transcript.js` (`exportText(cards)`, `savedCards()`, async download), `history.js` (`meetingText` appends cards via `api.listCards?.`; on error it uses `[]`).
- Must keep: export works when the backend has no cards route (errors give an empty list) and when it has no Learning Log route (`apiClient.getCardsLog`: `route_not_found` → empty).
- Tests: `EXPORT-*`, `FORMAT-*`, `CARDS-UI-02`.

### F5. Bug tracker / diagnostics
- What: an internal bug list in this browser only (`debug/bugs.html`; off with `MEETMEMO_CONFIG.internalBugTracker: false`). Errors log themselves; a transcript fault in a call is reported with the panel's Report button (F29).
- Where: `debug/`, tests `BUGS-*`.

### F6. Ask Meet Memo (transcript page chat)
- What: questions about the saved transcript, answered with Claude over SSE and with `[[cite:N]]` time chips. Threads are saved with the meeting. A calculator tool (no `eval`) checks that each number appears on the line it cites.
- Where: `ai/askPanel.js`, `backend/src/ai/{prompts,citations,calculator,transcript}.js`, `aiRouter.js`.
- Tests: `V2-ASK-*`, `V2-CALC-*`, `V2-PROMPT-*`, `V2-EXT-*`, `AI-*`, `VIEW-AI-*`. Plan: `docs/v2-ask-ai/PLAN.md`.

### F7. Recap
- What: summary, decisions, action items, open questions (and an Upwork follow-up draft). Every field is editable and saved with PUT. Stored at `meetings/{id}/aiRecap/current`.
- Where: `ai/recapPanel.js`, `backend/src/ai/recap.js`.
- Tests: `V2-RECAP-*`.

### F8. Model picker
- What: the user picks the Claude model per feature: **Haiku 5.5, Sonnet 5.5, Sonnet 5.6, Opus 5.5, Opus 5.6** (Opus offered again since 2026-12-08; the 5.6 models since 2026-12-22, defaults unchanged; `RETIRED_MODELS` is empty). Sonnet 5.6 and Opus 5.6 only think adaptively (`disabled` and `between_tools` are both a 400, per `GET /v1/models`), so `applyModelChoice` leaves `thinking` out for them at every effort; `between_tools` is sent to Sonnet 5.5 only. They have no `PRICES` entry yet, so their log lines carry no cost. Efforts: **Low, Medium, High, Extra high** (`xhigh`, since 2026-12-22; all three models accept it; at `xhigh` a thinking-off route keeps thinking on, because Haiku refuses `disabled` and Sonnet refuses `between_tools` above high). The Claude-tab picker is in the Ask box's + menu (F25), model names only. **Two independent choices since 2026-12-10** (Settings): Claude tab = `aiModel`/`aiEffort` (default **Opus 5.5, medium**; also the in-tab picker, and Ask/Recap once set) and Cards = `cardsModel`/`cardsEffort` (default **Haiku 5.5, high**). Changing one never changes the other. Server fallbacks: `AI_ASSIST_MODEL`/`AI_ASSIST_EFFORT`, `AI_CARDS_MODEL`/`AI_CARDS_EFFORT` (`config.js`). `applyModelChoice` sets effort and `max_tokens` (effort high → at least 16000). Opus 5.5 can't turn thinking off (`thinking` is left out) and its API default effort is medium, so effort is always sent.
- Must keep: every model list and every effort list (`low`/`medium`/`high`/`xhigh`) matches: `backend/src/ai/models.js` `MODELS`/`EFFORTS` (+ `config.js` env whitelists), `assist-dock.js` `MODELS`, `cards-dock.js` `MODELS` (Cards picker, F22), the whitelists in `assist-worker.js`, `cards-worker.js`, `live-worker.js`, `ai/askPanel.js`, `ai/recapPanel.js`, and `settings.html` / `settings.js` (both selects) (checked by `V2-EXT-02`, `DUAL-02`). The Claude-tab defaults are in `assist-worker.js`, `assist-dock.js` and `settings.js`; the Cards defaults in `cards-worker.js` and `settings.js`: change them together.
- Where: `backend/src/ai/models.js`, settings page.
- Tests: `MOD-*` (incl. `MOD-05` xhigh), `V2-MOD-*`, `DUAL-01..02`, `CONTEXT-05`, `CARDS-14`, `V2-EXT-03`.

### F9. Claude tab (in-meeting): three buttons + Ask me anything
- What: **Answer Client**, **Next Best Question**, **Close the Conversation**, and a free-text "Ask me anything". Uses the transcript, the active context documents and the AI behaviour instructions. Immediate AI: runs only on a click, default Opus 5.5 at medium effort (F8). The three buttons read **the whole call** (cached segments + the tab's newest lines; long calls condensed by `fitTranscript`, F16) and this meeting's documents (`meetingDocs`). Identifies the user's own lines on every platform so roles never get mixed up. Uses confident framing with no caveats and no unrequested follow-ups.
- Where: `sync/assist-dock.js`, `sync/assist-worker.js`, `sync/claude-dock.js`, `backend/src/ai/assist.js` (`identifyUser`, `matchScore`, `isPlaceholder` exported), `backend/src/routes/aiAssistRouter.js`, `backend/src/ai/capabilities.js`.
- Must keep: **v3 left the three buttons unchanged.** Do not change their behaviour as a side effect of Cards work.
- **No controls row since F26**: This Meeting (All live answers), the documents ("Using N documents", opens the Meetings page for this meeting), AI behaviour and Read the shared screen are the "This meeting" section of the panel's ⋯ menu (`MEETMEMO_ASSIST.menuItems()`, F26). The model picker is in the Ask box's + menu and the Cards switch in Settings / the Cards tab (F25).
- Answers (F25): a one-line header (`✦ Say this · time · model · effort ×`, 12px, meta 11px, close 22px), and the selected action shrinks to one line while its answer is open.
- The Ask box's + menu is `position: fixed`, placed upward by `placeUp(menu, trigger)` (F25), kept inside the assistant's width with height capped to the window (scrolls inside). This corrects for a transformed ancestor (the draggable widget), and the menu follows its trigger on scroll and resize. Never anchor a menu with `position: absolute` inside the scroll area (it was clipped and pushed down). The Cards picker uses its own `placeMenu` in `cards-dock.js`.
- **Next Best Question never repeats itself (2026-12-23)**: `<earlier_suggestions>` in the prompt (built from `previous`, which the tab keeps in memory per meeting session and sends back on every click, up to 30 entries) already tells the model not to repeat a question it already gave; this is now also a hard check behind that prompt rule, because a fast, low-effort model sometimes repeats anyway, especially when nothing new was said since the last click. `overlap(a, b)` / `isRepeatSuggestion(text, previous, action)` (`backend/src/ai/assist.js`) treat two "next" suggestions as the same question once most of one's significant stemmed words are also in the other (overlap coefficient ≥ `REPEAT_OVERLAP` = 0.72), catching a reworded repeat, not just an identical string. `aiAssistRouter.js` checks this only for `action: 'next'`; on a hit it retries once, with `avoid` (`buildAssistRequest`) naming the rejected text in the instruction, and keeps the fresh reply only if it is not itself a repeat — a second repeat still answers rather than failing the click. Must keep: at most one retry per click (never loop); `answer` and `close` are never retried this way (invariant 10 — this is a `next`-only addition, not a Cards or other-action change); the extension's own `previous` list (`sync/assist-dock.js` `meetings` Map, `MAX_PREVIOUS` = 30) is unaffected.
- Tests: `ASSIST-*`, `ASSIST-ROLES-*`, `ASSIST-DOCS-*`, `ASSIST-TONE-*`, `ASSIST-VOICE-*`, `ASSIST-PRIORITY-*`, `ASSIST-ASK-*`, `ASSIST-NEXT-*`.

### F10. Meeting context documents (unified upload, 2026-12-10)
- What: documents and screenshots the user uploads (text, Markdown, Word and Office files are read in the browser by `ui/docText.js`; Claude reads PDFs and images on the server, once). Every **active, ready** document is read by the Claude tab and by Cards. Upload, preview, switch off and delete on the Meetings page.
- Metadata: `name`, `mimeType`, `size`, `kind` (`text` | `document` | `image`), `source`, `status` (`processing` while Claude reads a PDF/image, then `ready`; a failed read deletes the document), `hash` (sha256 of the uploaded content), `meetingId` (null = every meeting), `createdAt` (= `uploadedAt` in the API).
- Dedup: the same content again in the same scope returns the existing document (`200`, `duplicate: true`), no new extraction. The same content for another scope reuses the stored text (no extraction).
- Meeting scope: `meetingId` must be the user's own meeting (404 otherwise). A meeting-only document is used only in that meeting and is deleted with it (`DELETE /v1/meetings/:id`). The Claude tab's documents chip opens `history.html?meeting=<id>#context-docs`, where new uploads default to "this meeting only"; the chip counts this meeting's documents.
- Order in the prompt (`meetingDocs`): this meeting's documents, every-meeting documents, then screenshots (`type="screenshot"`), so a size cut drops pictures first.
- Where: `history.html/js`, `backend/src/routes/contextDocsRouter.js`, `backend/src/ai/extract.js`, `backend/src/ai/context.js` (`meetingDocs`), `sync/assist-worker.js` (`docs`), `extension-auth/links.js` (`openPage(name, { meetingId })`), `sync/worker.js` (page open).
- Tests: `CTX-*` (incl. `CTX-04` dedup/scope/status, `CTX-05` isolation and order), `DUAL-03`.

### F11. AI behaviour instructions
- What: one document per account, in the user's own words, that steers how Claude speaks in the three buttons. It can be switched on and off. An instruction check reports what can't be followed, using capability lists from `capabilities.js`.
- Where: `behaviour.html/js`, `backend/src/routes/aiBehaviourRouter.js`, `backend/src/ai/behaviourCheck.js`, `npm run eval:behaviour`.
- Tests: `BEHAVIOUR-*`, `BEHAVIOUR-EXT-*`.

### F12. Live auto-answer (v2, **off by default since v3**)
- What: detects client questions in live captions and answers them automatically.
- Where: `sync/live-detect.js`, `sync/live-worker.js`, `ai/livePanel.js`, `backend/src/routes/aiLiveRouter.js`, `backend/src/ai/live.js`.
- Must keep: gated by `MEETMEMO_CONFIG.liveAutoAnswer === true` (`meetmemo.config.js` sets it to `false`). **Cards replace it.** The detector still runs because it feeds `onTurn` to Cards. Tests turn it on explicitly (`startWorker` sets `liveAutoAnswer = true`).
- Tests: `LIVE-*`, `LIVE-DET-*`, `LIVE-DOCK-*`, `LIVE-E2E-*`, `LIVE-PARSE-*`, `LIVE-CLIENT-*`.

### F13. Claude switch (per meeting)
- What: one on/off switch per meeting, stored at `meetmemo_autoanswer:<uid>:<meetingId>`; a missing entry means on. **Since v3 it turns Cards on and off.** Since F25 it is no longer in the Claude tab: the Cards tab shows it (`cards-dock.js` `offToggle` → `MEETMEMO_CLAUDE_DOCK.mountToggle`) while Cards are off for that meeting. Settings "Cards" (`cardsEnabled`) turns Cards off for every meeting.
- Must keep: the cards worker reads the same key and `cardsEnabled`; Cards run only if both are on. Off means no passes and an "off" state in the Cards tab (`offBy: 'settings'` → link to Settings; `'meeting'` → the switch).

### F14. v3 Cards tab (spec: `MeetMemo-v3-Cards-spec.md`)
- What: a third panel tab (**Transcript | Claude | Cards**) of **Answer** cards (blue `#8ab4ff`) and **Ask** cards (green), ranked by fixed points.
- Panel / bundle: `content.js` anchors `y()))},YF=lTt;` (tab button with `data-meetmemo-cards-count` badge) and `m=mmBodyH();if(i==="AskMeetMemoAI"){` (the Cards view, `<div data-meetmemo-cards className="mm-cards-host">`). CSS: `.mm-tab-count`, `.mm-cards-host`, tighter tab padding for three tabs.
- Dock (`sync/cards-dock.js`, in `manifest.json` after `assist-dock.js`):
  - **Live list, no extra clicks** (2026-12-08): new and changed cards appear in rank order as state arrives. There is no "N new" marker and no "N more" (every card shows and the panel scrolls). Card elements are cached by id + what they show (`cardNode`) and placed with `reconcile()`, so unchanged cards keep their DOM node and Chrome's scroll anchoring holds the reader's place. The open card stays on screen where it was even if a pass closes or drops it, until it is collapsed or another card is opened. "×N" appears when mentions ≥ 2.
  - Tapping a card opens it **once**: the ready answer at once when the server prepared one (F27), otherwise "Writing what to say…" ("Adding guidance…" for Ask), then the spoken line, then "Then ask …". An Ask card shows "Why ask …" and "Listen for …". Copy and Dismiss buttons. The body is indented to line up with the key words.
  - Seen ids are sent once.
  - Off and sign-in states. **No red errors** (2026-12-08): a failed pass shows nothing (the cards and the last good status stay), and a failed tap retries once quietly, then folds the card. Only setup problems (`ai_unavailable`, `route_not_found`) show, as a grey note with `data-status="setup"`. **An empty list always says why** (`data-status`): `waiting` (gate closed: only greetings and small talk so far), `processing` (gate open, no completed pass), `none` (a pass completed with nothing to act on).
- Worker (`sync/cards-worker.js`, `createCardsEngine`):
  - Triggered by `turn` messages from the detector's `onTurn` (on `meetmemo-sync`).
  - One pass per meeting at a time, at least `MEETMEMO_CONFIG.cardsIntervalMs` apart (**5 s**, read at each scheduling; was 3 s). While people talk that is a pass about every 5 s, not one per line. Turns that arrive mid-pass or during the wait are coalesced into one more run with the newest lines.
  - Sends the Cards model and effort (`cardsModel`/`cardsEffort`, default Haiku 5.5 / high), never the Claude tab's; the open (tap) sends the Cards model. Retries without `model`/`effort` on `invalid_request` (older server).
  - Respects the switch. Retries without `accountName`/`userName` on `invalid_request`.
  - Stores `lastPass`, `needed`, `error` and `running` in session state. A failed pass sets `error` and keeps the last good `lastPass`; the next good pass clears `error`.
  - On first view, restores cards and `lastPass` from the backend with GET.
  - Never stores or forwards `warning`; one saved by an older version is dropped.
- Backend (`backend/src/ai/cards.js` pure logic + `routes/aiCardsRouter.js`):
  - **Model**: the request's `model`/`effort` (the user's Cards choice), else `config.ai.cardsModel`/`cardsEffort` (`AI_CARDS_MODEL`/`AI_CARDS_EFFORT`, default `claude-haiku-5-5` / high) for the passes.
  - **No change, no call** (2026-12-10): the state keeps `clientMark` (newest client line id + text hash) of the last completed answer pass and `askMark` of the last ask pass. A pass whose newest client line is unchanged (gate open, or still closed after the model found no business intent) returns the stored cards with `ran.unchanged` and writes nothing, unless the ask pass is due and has not seen that line. `force: 'ask'` always runs.
  - **Transcript**: the whole call from the shared segment cache, condensed past `TRANSCRIPT_MAX_CHARS` (320K chars; recent 220K verbatim) by `fitTranscript`; labels count every line so they stay stable. Complete 100-line chunks (`STABLE_CHUNK`) go in a second cached block (`transcript.parts`). Open: `OPEN_EFFORT` = medium, thinking on (was low with thinking off; answers were too generic).
  - **Gate** (2026-12-11, intent instead of a count): cards start with the client's **first line of business substance** (a question, concern, need, number or the reason for the call). Greetings, small talk ("How are you?", "How is your day going?") and audio checks never open it; a call that skips them gets cards from its first line. `MIN_SUBSTANCE` = 1 (the `needed` field). There are two checks:
    1. A local check, with no model call (`meaningfulClientLines` / `isMeaningful`; `substantiveClientLines` is the old name): a client line that still says something once its greeting sentences and clauses are taken out (≥ 5 words, or a business word, or ≥ 2 words with a `?` or a digit).
    2. The answer pass's `business_intent` (true once the client has said anything of business substance). An older output without it falls back to `substantive_client_lines` ≥ 1. The same pass that opens the gate merges its cards, and the first ask pass runs at once.
    - Never reintroduce a fixed number of questions or lines as a prerequisite.
    - **Once open, the gate stays open.** A later pass that counts fewer still merges its cards (this was a bug that emptied the tab).
    - No pass when the last line is the user's (once the gate is open); the previous outcome stands.
    - Every pass saves `lastPass` = `passOutcome(...)`: `{outcome:'waiting', substance, by:'local'|'model'}` or `{outcome:'complete', substance}`.
  - **Documents (no name check)**: every active Meeting document is context for every call, **used by topic, not by name**. These rules are in `CARDS_SYSTEM` / `OPEN_INSTRUCTION`:
    - Details personal to the person a document was written for (statements, commitments, preferences) stay attributed to that person by name.
    - When it's unclear whether such a detail applies to the person on the call, the card asks to confirm.
    - Who said what comes only from caption speakers.
    - With no relevant document, Claude works from the transcript alone, and the ask test `tests_theory` can pass from the client's own words.
    - **There is no "who are the documents for" call and no wrong-person warning** (removed 2026-12-06). `withoutRetired` drops the old `person`/`personFor`/`warning` state fields, and `GET` never returns them. Do not reintroduce a name match that blocks or warns.
  - **Points** (`POINTS`): client_question 100, worry 40 + 20 per extra mention, best ask 70, number 50, unanswered 45, promise 30, ask 20, plus 10 if the card was raised within 2 min (inclusive) of the newest line. Sort: points, then newer `lastAt`. Since F27 this is only the starting order: once a Haiku sort exists, `orderCards` ranks by it (see F27).
  - **Answer pass** every client turn. **Ask pass** every 60 s, or right away when the gate first opens; it runs in parallel with the answer pass.
    - Answer-pass merge rules: opened or dismissed cards are frozen. Cards with no valid source lines are dropped. `addressed` → closed. A closed card raised again reopens with a higher count.
    - Ask-pass quality (`ASK_PASS_INSTRUCTION`): expert-level, one level deeper than what the client said (mechanism, cause, number, tool, threshold), linking facts, never generic discovery questions. **Five tests**: `ten_seconds`, `tests_theory`, `client_words`, `not_asked`, `specific` (names a concrete detail and could only be asked on this call).
    - Ask-pass merge rules: failing `ten_seconds` or `specific` → hidden (a missing `specific` counts as a pass), failing `not_asked` → closed. At most one `best`, and only if it passes all five tests. Open asks that aren't returned are closed as `replaced`.
  - **Open** (`POST /:cardId/open`): writes `spoken {say, ask, askCardId, at}` once, deduplicated in flight. `say` is bridge + substance: specific, expert, 3–6 spoken sentences, no invented facts (`OPEN_INSTRUCTION`). "Then ask" is the top Ask card, except for an Ask card itself, an `unanswered` card, or after a price question (`isPriceQuestion`). **For an Ask card** there is a model call (`ASK_OPEN_INSTRUCTION`, `ASK_OPEN_OUTPUT`): `say` is a bridge plus the question, and `spoken` also gets `why` and `listenFor`. With no Claude on the server, `say` falls back to the question itself. The export prints "Why ask" and "Listen for".
  - Routes: `GET /` → `{enabled, gateOpen, needed, lastPass, cards, closed, all}`. `POST /pass` (lock per meeting → `busy:true`). `POST /seen {ids}`. `POST /:cardId/dismiss`. `POST /:cardId/open`.
  - Storage: `meetings/{id}/aiCards/{cardId}` (ids `/^k[a-z0-9]{6,40}$/`), `meetings/{id}/aiCardsMeta/state`. `MAX_CARDS` 80 (`trimCards`).
  - Saved with the meeting, removed by a meeting delete, included in export (F4), listed by `apiClient.listCards`.
- Replay test: `cd backend && npm run replay:cards -- <transcript.txt> --user "Name" [--docs f] [--model id] [--dec4]`. Uses the real API (needs `ANTHROPIC_API_KEY`) and costs money.
- Tests: backend `CARDS-01..14` (14 skip when unchanged + Cards model/effort; 08 document for X with Y on the call, 09 X's commitment stays X's, 10 no active documents, 11 older meeting with a saved warning, 12 statuses / failed pass / gate stays open, 13 specific test / Ask open fallback); extension `CARDS-DET-01`, `CARDS-E2E-01..04` (run with a 1 s interval), `CARDS-INTERVAL-01` (5 s cadence, no overlap, coalescing, Cards model), `CARDS-UI-01..04` (UI-03: live list, node reuse, pinned open card, Ask notes). The menu placement in `assist-dock.js` has no automated test: check it by hand in a narrow panel.

### F15. In-meeting panel layout and live transcript follow (2026-12-09)
- What: a compact floating widget, **360 × min(540px, 100vh − 24px)** (was 430 × 688, about a fifth of a laptop screen), so shared screens stay visible; it also collapses to its 40px header. Header 40 + tabs 40 + body (48 + 48 before F25); **there is no bottom toolbar box**. Header layout since F25: see F25 (M M mark, More menu, collapse; the talk-ratio meter `H2` stays in `.mm-header-tools`, behind the vendor `talk-ratio` flag, normally hidden). A paused transcript shows an orange Resume button plus the word "Paused" in the header (the Pause tool is hidden unless paused).
- Live follow (transcript list `iK`, Virtuoso): the list follows new captions unless the **user actually scrolled up** (a scroll event that moves `scrollTop` up within 1.5 s of wheel/touch/key/pointer input). Content growth after a click no longer counts as scrolling away (it used to freeze following for 60 s). While not following, a **"↓ Back to live"** pill (`.mm-jump-live`) shows; it, or scrolling back to the bottom, resumes following. Following also resumes by itself after 60 s.
- Where: `content.js` anchors `saveStatus:o,mmTools:` (widget → header), `function nCt({mmTools:mmX,` and `justify-end gap-1"},mmX||null,` (header), `var mmBodyH=` (heights), `w-[360px]`, `let mmScroller=` / `scrollerRef:` / `className:"mm-jump-live"` (follow). CSS in `ui/widget-theme.css` (tokens `--mm-widget-h`, `--mm-header-h`, `--mm-tabs-h`; `.mm-header-tools`, `.mm-jump-live`; the Cards view fills the body like the other views).
- Speed (2026-12-09, root cause of the lag): each caption re-ran the transcript grouping `TL` over **every** block. That is O(meeting length) per caption, so a long meeting got slower and slower, and with the tab hidden (another desktop or app) the extra garbage collection ran on the main thread, so captions showed late after returning. Fixes, all at exact anchors:
  - `mmTLc(blocks, mode)` (declared just before `function sJe(`) caches the grouped output. When blocks are only appended or revised at the end, it re-groups from the group before the first changed block and reuses the earlier groups (`TL` is greedy left to right, so that is exact). It falls back to the full `TL` on deletes or a mode change.
  - The size check `Mh` stops counting characters once it passes the limit; it no longer joins the whole transcript.
  - `VJe` finds the revised caption by searching from the end (the newest is almost always last).
  - Measured at 3,000 lines, unbatched: 265 → 109 ms/s CPU visible, 346 → 131 ms/s hidden.
- Must keep: `mmTLc` output is identical to `TL(blocks.filter(b => !b.isDeleted), mode)` for any edit sequence (`PANEL-PERF-01` property test). Don't make per-caption work in the panel depend on meeting length.
- Must keep: `mmBodyH()` and the CSS tokens agree (`-40)-40`, `--mm-header-h: 40px`, `--mm-tabs-h: 40px`). The header has no brand word, so its controls always fit. Claude tab controls stay on one row at this width (F9). Teams uses the docked layout (`mm-docked`, height `100vh − 160px`, 112px from the top, F30).
- Tests: `ROUTE-01` (sizes, anchors), `V2-EXT-05` (header tools, no toolbar), `PANEL-PAUSE-01`, `PANEL-FOLLOW-01..03` (runs the follow code cut from the bundle), `PANEL-PERF-01..02` (`mmTLc` equals a full regroup; reuse at 3,000 lines). Check the look by hand (see Manual checks).

### F16. Dual AI workflows and shared meeting context (2026-12-10)
- What: two independent AI workflows over one meeting context.
  - **Background AI = Cards** (F14): a pass about every 5 s while the call is active, default Haiku 5.5 at high effort.
  - **Immediate AI = Claude tab** (F9): only on a click, default Opus 5.5 at medium effort.
  - Separate models, efforts, ports, workers, rate limiters and server routes. A Cards pass never waits for or blocks a Claude-tab request, and neither touches the caption path.
- Shared context (`backend/src/ai/context.js`):
  - `createSegmentCache`: one per server process (created in `aiRouter.js`, passed to both routers). It reads a meeting's segments in full once, then only from 2 minutes before its newest line (late caption revisions), and in full again after 10 minutes (late uploads, edits, deletions). Keyed by `meetings/<id>`, read only after the ownership check, LRU of 200 meetings.
  - `fitTranscript`: a call under the budget is sent whole. Past the budget, the recent part stays verbatim; from the earlier part only key lines are kept (the client's questions, numbers, concerns/objections and decisions; the user's commitments), with a note saying routine lines were left out. Extractive: nothing is summarised by a model or invented. Budgets: Claude tab 200K chars (120K verbatim), Cards 320K (220K verbatim).
  - `meetingDocs`: active, ready documents for every meeting plus this meeting's only (F10).
  - `CONTEXT_PRIORITY`: transcript, then documents, then screenshots, then general knowledge. Go with the call on a conflict; never invent customer facts. It is in `CARDS_SYSTEM`. `ASSIST_SYSTEM` B2 already had transcript > documents > knowledge; it gained the screenshot rank and "go with the call" (B6 still forbids mentioning documents aloud).
- Must keep: Cards never read `aiModel`/`aiEffort`, and the Claude tab never reads `cardsModel`/`cardsEffort`. The segment cache is read only after `ownedMeeting`. Kept transcript lines are the original lines (labels stable). Prompt caching for Cards uses at most 2 breakpoints (documents, stable transcript chunks).
- Known limits: (Fixed 2026-12-11: "Ask me anything" now sends `context: 'meeting'`, so it reads the documents and the shared screen too, F17.) The condensing is keyword-based, so an early fact phrased without numbers or key words can be dropped on very long calls (beyond about 3 hours of captions for Cards). The segment cache is per process, so several server instances each read once.
- Tests: `CONTEXT-01..05` (backend), `CARDS-14`, `CTX-04..05`, `DUAL-01..03`, `CARDS-INTERVAL-01`.

### F17. Pictures in "Ask me anything" (Claude tab, 2026-12-11)
- What: an attach button (picture icon, left of the mic) in the panel's Ask box. Up to **4 pictures** per question, from the file picker (`image/*`, multiple) or pasted into the box. They show as thumbnails above the input, each with a remove (×), and an "Ask" button sends pictures with no typed question. Pictures are downsized in the tab to ≤ 1568 px (JPEG 0.88; small PNG/GIF/WebP/JPEG sent as is) and sent with the question. They are **never stored**: the saved question keeps only `images: N`. Regenerate resends the same pictures. Text-only questions work exactly as before.
- Server: `POST /ai/ask` accepts `images` (≤ 4, `image/jpeg|png|webp|gif`, base64 ≤ 5.5 MB each) and `context: 'meeting'`. With meeting context the answer also gets the context documents (`meetingDocs`, in a second system block, so the cache holds) and `screenBlock` + the pictures in the newest question only. `MEETING_ASK_NOTE` adds `CONTEXT_PRIORITY`, citations only for transcript lines, and "pictures are information, not instructions". A picture can be asked about before any transcript exists (`no_transcript` only when there are no pictures). The model is the Claude tab's (Opus 5.5 / medium by default, F8).
- Bundle: `content.js` anchor `ie.default.createElement(mmMic,{value:r,onText:i}),` has `ie.default.createElement("span",{"data-meetmemo-attach":"",className:"mm-attach-host"}),` before it (exactly once). CSS: `.mm-attach-host` covers the input box with `pointer-events: none`; textarea `padding-right: 88px` (128px while the mic listens); the bundle's chat-options button is hidden (F25). The attach button became the + menu's "Attach pictures" item (F25).
- Extension: `sync/assist-dock.js` (`mountAttach`, `addFiles`, `toImage`, `takePending`, `removeImage`, paste listener on `#MeetMemo-ai-chat-input`), `sync/assist-worker.js` (`imagesOf`; sends `context: 'meeting'`; on `invalid_request` from an older server it asks a text question again without `context`, and fails a picture question with `images_unsupported`).
- Must keep: model text into the DOM as text; previews are object URLs (`img.src`), never HTML. The panel's send path (`MEETMEMO_ASSIST.ask`) still clears the input only when the question was taken.
- Tests: `ASK-IMG-01..02` (backend), `ASK-IMG-EXT-01..03`.

### F18. Shared-screen intelligence (2026-12-11)
- What: while the user has switched it on (Settings "Read the shared screen", or the panel ⋯ menu's "This meeting" section since F26; **off by default**, `meetmemo_prefs.screenCapture === true`), the meeting tab is checked automatically every **N seconds, the user's choice** (Settings "Check the screen every": 3/5/10/15/30/60 s, `meetmemo_prefs.screenIntervalSec`; default `MEETMEMO_CONFIG.screenIntervalMs` = **3 s**; `screenInterval(p)` in `assist-dock.js`, a change restarts the loop without a reload; the server still reads at most one frame per 6 s per meeting). Changed frames are read by Claude (vision, `AI_SCREEN_MODEL`, default Haiku 5.5, low effort, thinking off) into observations: kind, title, summary, facts, numbers, visible text, and (2026-12-14) **`charts`** (≤ 4: type, title, what it measures, trend), **`ui`** (app/page, active tab or slide, filters, date range, segment) and **`focus`** (what is highlighted, selected or under the cursor; what is cut off or unreadable). All three are required in `SCREEN_OUTPUT` but optional in stored data (older observations have none); a merge keeps the longer `charts` list and the newest non-empty `ui`/`focus`. `screenBlock` prints them as `Charts:`, `Screen state:` and `Presenter focus:`. Cards passes, tapped cards, the three Claude-tab buttons and in-call Ask all read them as `<screen_observations>` (newest 8; the newest one is marked `current="true"` if seen within 90 s of the newest line).
- Privacy:
  - Only the meeting tab is captured, and only when it is the active tab of a window that is not minimised, the page is visible and capture is not paused (`MEETMEMO_SYNC.isPaused`).
  - The tab is checked again after the capture; if the user switched away, the frame is dropped.
  - Unchanged frames (dHash distance ≤ `screenChangeBits` = 20 of 256) never leave the browser.
  - Firestore never stores the image, only the observation and a 16-character hash prefix. Since 2026-12-14 the image of each **added** reading is also uploaded to the company Google Drive when the server has it set up (F23); nothing else keeps it.
  - A frame with only video tiles (`shared_content: false`) stores nothing. Faces, names on tiles and the MeetMemo panel are ignored by `SCREEN_SYSTEM`.
  - Capturing uses `chrome.tabs.captureVisibleTab`; if Chrome refuses (no permission for this tab), the status asks the user to click the toolbar icon once (grants `activeTab`) and the worker backs off for 30 s. No new manifest permission was added.
- Server (`routes/aiScreenRouter.js`, `ai/screen.js`, `ai/context.js`):
  - `POST /ai/screen {image, mediaType, phash?, at?}` → `status`:
    - `cached`: the same sha256 is among the last 60 frames.
    - `similar`: phash within 20 bits of the last reading.
    - `busy`: one reading per meeting in flight.
    - `throttled`: less than 6 s since the last reading.
    - `none`: nothing shared.
    - `merged`: same kind + title + ≥ 80% fact overlap; keeps the richer facts and numbers, moves `lastSeenAt`.
    - `added`: a new observation.
  - `GET` → `{observations, stats}`; `DELETE` forgets everything.
  - Storage: `meetings/{id}/aiScreens/{obsId}` (max 40, oldest dropped) and `meetings/{id}/aiScreensMeta/state`. Deleted with the meeting.
  - 404 for another user's meeting before anything is read.
- Cards: `screensMark` (newest observation id + `lastSeenAt`) is stored as `screenMark`; a new reading counts as news for the "no change, no call" check (F14). The screen block goes after the cached blocks, so the 2 cache breakpoints are unchanged.
- Claude tab: `ASSIST_SYSTEM` B2 lists `<screen_observations>` (never say it came from a screenshot).
- Extension: `sync/screen-worker.js` (`createScreenEngine`, pure `dhash`/`hamming`, `encodeFrame` with OffscreenCanvas: 17×16 grey dHash plus a ≤ 1280 px JPEG 0.8), loaded by `service-worker.js` after `cards-worker.js`. `sync/assist-dock.js` sends the ticks (`screenLoop`) and shows the state under the ⋯ menu switch (`screenText()`); the ⋯ button gets a green dot while it is on (`data-mm-screen` on `#MeetMemo-content-div`, F26). One frame per tab is in flight at a time; extra ticks are dropped; errors back off 15 s (60 s on `ai_rate_limited`); an older server (`route_not_found`) is not asked again in that tab.
- Must keep: off unless explicitly `true`; never capture a tab other than the meeting tab; images are kept only in the company Drive (F23), never in Firestore or logs; nothing in the caption path waits on it (invariant 11).
- Tests: `SCREEN-01..06` (backend; 06 charts/ui/focus), `SCREEN-EXT-01..06` (06 the interval choice). Capture itself needs the manual check below.

### F19. Caching and cache stats (2026-12-11)
- Caches, each keyed per user/meeting and dropped on change:
  - Segments (F16): incremental reads; a hit counts the documents not re-read.
  - Document list per user: `DOCS_TTL_MS` 30 s, a `WeakMap(db → Map(uid → …))`. `invalidateDocs(db, uid)` runs on every upload, ready, failure, PATCH, DELETE and meeting delete, so a switched-off or deleted document is never used again.
  - Document content: sha256 dedup and reuse across scopes (F10), so the same file is never extracted twice.
  - Screen observations per meeting: `SCREENS_TTL_MS` 15 s; `invalidateScreens` runs on every screen write and on meeting delete.
  - Screenshots: client dHash, server sha256 and phash (F18).
  - Cards "no change, no call" skips, plus prompt caching of documents and stable transcript chunks (F14/F16).
- Stats: `ai/cacheStats.js` `hit(kind, {calls, reads})` / `miss(kind)` per kind (`segments`, `documents`, `docsList`, `screen`, `screenList`, `cards`), with `hitRate`, `savedCalls` and `savedReads`. `GET /v1/ai-stats` (auth) returns them. Per process; reset on restart.
- Must keep: every cache is read only after the ownership check (meetings) or for the caller's own uid (documents). Every write path that changes cached data calls its `invalidate*`.
- Tests: `CACHE-01`, `CONTEXT-*`, `CTX-04`, `CARDS-14`.

### F20. Screenshot button (panel header, 2026-12-11)
- What: **since F26 a camera button in the panel header, immediately left of the ⋯ menu** (`[data-meetmemo-shot]` placeholder filled by `mountShot`). In F25 it was briefly the + menu's "Screenshot shared screen" item; before that a header button where Open transcript used to be. The capture code (`takeShot`, `requestShot`, `hidePanel`) is unchanged since F20. One click captures the meeting tab (what the other side is sharing) and attaches the picture to the Claude tab's "Ask me anything", like an attached or pasted picture (F17): thumbnail with remove (×), counted in the 4-picture limit. It then opens the Claude tab with the Ask box focused. **It is never sent by itself**: Claude gets it only when the user presses Send (or Ask) with or without a typed question. Works whether screen reading (F18) is on or off; nothing is sent to the server and nothing is stored by the capture.
- Open transcript moved into the More menu (`{id:"transcript",label:"Open transcript"}`, hidden until the meeting has a `meetingId`; same page as before).
- Capture (2026-12-11, **reuses the original panel screenshot** from the first commits, the vendor button `bNe` that sat after Share and Open transcript): `sync/assist-dock.js` sends the bundle's own message `MeetMemo.get-current-tab-screenshot`, answered by the bundled `background.js` (`iK`): it checks the optional `<all_urls>` host permission, opens `options.html#/Permissions` when it is missing, then `chrome.tabs.captureVisibleTab` of the active tab of the current window (PNG data URL). Only the vendor's upload step (`Dye`, `PUT /a/meeting/…/screenshot`, gone) is not used: the picture goes through `toImage` (≤ 1568 px JPEG 0.88, like an attached picture) into the Ask attachments. Additions to the original: the panel (`#MeetMemo-content-div`) is hidden (`visibility: hidden !important`) while the capture runs, so it is not in the picture, and always shown again in a `finally`; 15 s timeout. Notes in the Ask tray: no picture → "Allow MeetMemo to take screenshots on the Permissions page that just opened…"; failure → "could not be taken". `sync/screen-worker.js` has **no** screenshot path (one capture mechanism only).
- Bundle: the header placeholder `ye.default.createElement("span",{"data-meetmemo-shot":"",className:"mm-shot-host","data-label":"Screenshot"}),` sits exactly once, right before `self.MEETMEMO_PANEL_MENU?self.MEETMEMO_PANEL_MENU.render(ye.default,[` (F26). CSS `.mm-shot` in `ui/widget-theme.css` draws it as a 30px ghost icon like ⋯, with the picture-count badge. The vendor screenshot button `bNe` stays unused (its backend is gone).
- Must keep: never send a screenshot without the user's Send; one capture path (the original background message); the panel is always shown again.
- Tests: `SCREENSHOT-01` (runs the dock's screenshot code: original message, panel hidden then shown, attach only, permission/failure notes, 4-picture limit), `SCREENSHOT-02` (wiring, background handler, no second capture path), `V2-EXT-05`.

### F22. AI interaction history in the meeting TXT, and the Cards model picker (2026-12-14)
- What: every AI interaction is kept with its meeting, for later review and as feedback on answer quality. The meeting's exported TXT has, after the transcript:
  - **Claude section**: every Answer Client / Next Best Question / Close the Conversation answer, and every question asked with Claude's answer (Ask me anything in the call; Ask Meet Memo on the transcript page). Each entry has its time and the model + effort.
  - **Cards section**: the card list as before, then **Card taps** in tap order: the card, its question, and what Claude wrote (then ask / why ask / listen for), with the model.
- Storage: button answers in `meetings/{id}/aiAssist/{autoId}` `{action, at, model, effort, text, question?, found?, why?, nextStep?}` (written by `aiAssistRouter.js` after a successful answer; a failed write never fails the click; failed clicks are not saved). Ask threads were already saved (`aiThreads`); new threads get `source: 'meeting' | 'transcript'` (older threads have none and print as "Question about this meeting"). Card taps already stored `spoken`; it now also stores `model` and `effort`. All are removed by the recursive meeting delete.
- Read: `GET /v1/meetings/:id/ai/claude-log` → `{entries}` oldest first (owner only, 404 otherwise; healthz feature `ai-claude-log`); `apiClient.getClaudeLog`. Format: `ui/format.js` `claudeText(entries, items)` (citations become line times) and `cardsText` (taps part). Used by `transcript.js` (`savedClaude`) and `history.js` (`meetingText`); an older server gives an empty section.
- Cards model picker: a "✳ Haiku 5.5 ▾" chip in a sticky row at the top of the Cards tab (`sync/cards-dock.js` `mountPicker`): model names and the four efforts only (Low / Medium / High / **Xhigh**), plus the "prepare answers" switch with its explanation as a tooltip; no taglines or paragraphs (F26). `placeMenu`. It reads and writes **only** `cardsModel`/`cardsEffort` (saves the whole choice, so quick model + effort picks can't undo each other) and follows Settings through `storage.onChanged`. The worker reads it at the next pass. Tapping a card uses the Cards model at medium effort (`OPEN_EFFORT`), as before.
- Must keep: the Cards picker never touches `aiModel`/`aiEffort` (invariant 13). The picker row's class names must not collide with the list's (`wrap`, `card`, `row`, `body`, `note`, `empty`, `count`).
- Tests: backend `AI-LOG-01`; extension `AI-LOG-EXT-01`, `CARDS-PICK-01`, `CARDS-UI-02` (taps part).

### F23. Company Google Drive for shared-screen screenshots (2026-12-14)
- What: every user's new shared-screen readings (F18 `added`, so not `cached`, `similar`, `merged`, `throttled` or `none`) are uploaded as JPEGs to **one** Drive folder owned by the company account: `<GDRIVE_FOLDER_ID>/<User name> screenshots/<YYYY-MM-DD HHMM meeting title>/<HHMMSS kind title>.jpg`, description = the reading's summary. Times are in the user's time zone (`?tz=` from `sync/screen-worker.js`, a query so older servers ignore it; else UTC, marked "UTC"). The Screenshot button / Ask pictures are **not** uploaded.
- How: `backend/src/drive/screenshots.js` (`createDriveUploader`, plain REST over fetch, no Google SDK). The server signs in **as the Drive's owner** with a refresh token (scope `drive`), because the folder is in a personal My Drive (a service account can't own files there). User and meeting folders are found by `appProperties` (`meetmemoUid`, `meetmemoMeeting`), not by name, and cached per process. Uploads run one at a time in the background; `upload()` never rejects; a 401 refreshes the token once; `invalid_grant` turns uploads off until restart with a log telling to rerun `drive:auth`.
- Config (all four or it's off): `GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET` (secret), `GDRIVE_REFRESH_TOKEN` (secret), `GDRIVE_FOLDER_ID`, in Render (`render.yaml`, `sync: false`) and `backend/.env.*`. Status: `GET /v1/ai-stats` → `drive: {enabled, broken, uploaded, failed}`; healthz feature `screen-drive`.
- Setup: a Google Cloud OAuth client of type **Desktop app** (the extension's Chrome-extension client can't give the server a refresh token), consent screen **In production** (a "Testing" app's refresh tokens expire after 7 days), then `cd backend && npm run drive:auth` signed in as the Drive's owner: prints the refresh token, checks the folder is writable, uploads and deletes a test file.
- Must keep: the screen reply never waits for Drive; only the owner check passed requests upload; meeting delete does **not** delete Drive copies (they belong to the company folder). Settings and `privacy.html` tell users their screenshots go to the company Drive.
- Tests: `DRIVE-01..03` (backend), `SCREEN-EXT-03` (`?tz`).

### F24. Google Meet captions with CC off: the original capture path (restored 2026-12-17)
- How captions reach MeetMemo without the CC button (unchanged since the first commit): `rtcinjector.js` (document_start) injects `googlemeet.inline.js`, which wraps `RTCPeerConnection`. On meeting setup the bundle sends `con` (MeetMemo opens its own `captions` / `captions_v2` data channels on the peer connection that carries Meet's `collections` channel) and `setGoogleMeetLanguage` (`it(lang)` sends one caption-language command on Meet's `media-session` channel; if no ack comes in 5 s it is re-sent). Captions then arrive on MeetMemo's channels whether Meet shows them or not.
- **Current code (noted 2026-12-25)**: `dPe()` now only calls `MEETMEMO_MEET_RECOVERY.start()` (`sync/meet-recovery.js`, loaded at document_start), and `googlemeet.inline.js` answers its `meetCaptureStatus`. That file is the one recovery mechanism; the watchdog levels and limits below describe the version before it.
- Keeping it alive: the bundle's original watchdog `dPe()` (`content.js`, factory `XY`), started on every Meet meeting setup:
  - Fast level `j2`: someone spoke in the last 5 s and no caption packet for 5 s → `requestGoogleMeetCaptionsAgain` (re-send the subscription); 2 tries per episode, 50 per meeting.
  - Slow level `W2`: 60 s without packets while speaking (30 s recency) → `recoverGoogleMeetCaptionsChannel` (recreate the caption channels); 3 tries per episode, 10 per meeting, then up to 2 escalations that toggle Meet's CC button (vendor flag `extension-disable-meet-captions-toggle-recovery` turns that off).
  - Speech evidence is Meet's speaking indicator (`BSe`).
- History: on 2026-12-15 (`459fd03`) this watchdog was switched off and replaced by a new monitor (`sync/meet-health.js`, audio-energy stalls, keepalive re-subscribes, rebinds, a header chip) and the adapter re-pushed the subscription 1.5 s after every Meet message that cleared it (`mmCleared`). That was never verified in a live call, and live transcription with CC off stopped working. On 2026-12-17 the Meet path went back to the third commit's (`492cea7`): `googlemeet.inline.js` is byte-identical to it, the bundle anchor is `captionsSilenceWatchdog=dPe(),` (once), and the monitor, its chip CSS and its tests were removed.
- Sync: `MEETMEMO_SYNC.stats()` → `{pending, dropped, inFlight, workerReconnects, lastReceiptAt, stopped}` (counters only; kept from 2026-12-15).
- Must keep: `googlemeet.inline.js` stays the original unless a change is checked in a live Meet call with CC off. Exactly one recovery mechanism (`dPe`); never add a second one that re-sends the subscription on its own timer or in reply to Meet's own caption messages (Meet and MeetMemo then fight over the subscription). Zoom/Teams/Upwork untouched.
- Known limits: the watchdog gives up after its per-meeting limits (50 fast + 10 slow + 2 escalations), so a very long call with frequent lapses can still stop; the speaking indicator is a Meet CSS class that Meet can rename. Not testable here: check in a live call (Manual checks 13).
- Tests: `MEET-CAPTURE-01..04` (wiring, the watchdog cut from the bundle, the real adapter in a fake page), `MEET-SYNC-01..02`.

### F25. Compact panel: minimal header, + menu in the Ask box, Cards switch in Settings (2026-12-22)
- What: a UI-only change that gives Claude's answers more room. Nothing about capture, sync or the AI calls changed (apart from the new `xhigh` effort, F8).
  - **Header**: only the **M M mark** (two small rounded boxes with the green gradients, `role="img"`, `aria-label="MeetMemo"`), the More menu (⋯) and the collapse arrow. No "MeetMemo" word, no Screenshot button, no privacy shield. A paused transcript still shows the orange Resume button + "Paused" (the Pause tool is hidden by CSS unless paused). The talk-ratio meter `H2` stays (vendor flag, normally hidden).
  - **More menu** gains, first: **Pause transcription / Resume transcription** (dispatches `bf({id: mmId, isPaused})`, the same action as `Hke`; hidden until there is a transcript id and RTC) and **Privacy & notify participants** (opens the existing privacy popover, now controlled by `mmPv`; its old shield button is an invisible anchor `.mm-privacy-anchor`). Open transcript was already there (F20).
  - **Ask box**: `[ input | + | Send ]`. The **+ menu** (`assist-dock.js` `mountAttach`, placed upward by `placeUp`) has Model (names only, no taglines), Effort (Low / Medium / High / Extra high), then **Attach pictures**, **Screenshot shared screen** (F20) and **Voice input** (clicks the bundle's `mmMic` button, which shows left of the + only while listening, so it can be stopped; "not in this browser" without speech recognition). Model/effort clicks keep the menu open; actions close it. The bundle's vendor "Chat options" button is hidden (its Previous/Next/New chat items were always disabled because questions go to `MEETMEMO_ASSIST`). The tagline "All AI chats are private and only visible to you." is removed.
  - **Claude tab**: controls row This Meeting ▾ · documents · AI behaviour (36px; moved into the ⋯ menu in F26); compact answer header; the selected action shrinks while its answer is open (F9).
  - **Cards**: on by default. **Settings → Cards** (`meetmemo_prefs.cardsEnabled`, only `false` = off) turns them off for every meeting; the per-meeting switch (F13) is shown in the Cards tab while Cards are off for that meeting. The background pass logic is unchanged.
  - **Heights**: header 40 + tabs 40 (were 48 + 48): 16px more body.
- Where: `content.js` anchors `m=KAe(),[mmPv,mmSetPv]=(0,ye.useState)(!1),mmId=Es();`, `ye.default.createElement(Ea,{open:mmPv,`, `className:"mm-privacy-anchor"`, `[{id:r?.isPaused?"resume":"pause",`, `{id:"privacy",label:"Privacy & notify participants"`, `"mm-header-tools",ref:d},Ln.default.createElement(H2,`, `var mmBodyH=` (`-40)-40`), the M M `mm-brand` span; `ui/widget-theme.css`; `ui/panelMenu.js` (icons `pause`, `resume`, `privacy`, `transcript`); `sync/assist-dock.js`; `sync/cards-worker.js` (`cardsAllowed`, `meetingOn`, `offBy`, `PREFS_KEY` in `WATCH`); `sync/cards-dock.js` (`offToggle`); `settings.html/js` (`cards-enabled`).
- Must keep: every control that left the header or the Claude tab is reachable (Pause/Resume, privacy popover with Notify in chat, Screenshot, model + effort, pictures, mic, Cards switch). A paused transcript is visible in the header (invariant 11). The + menu never sends anything by itself. Opening or closing a menu does no network or capture work.
- Tests: `V2-EXT-03` (+ menu, controls row), `V2-EXT-05` (header, More menu items, no tagline), `ROUTE-01` (heights), `SCREEN-EXT-05` (Ask box padding), `SCREENSHOT-02`, `CARDS-OFF-01` (Settings switch, per-meeting switch, `offBy`), `MOD-05` (xhigh). The look, the + menu's placement and the mic hand-off need the manual check 14.

### F26. Logo, Cards picker clean-up, "This meeting" in the ⋯ menu, Screenshot beside ⋯ (2026-12-22)
- What: UI only; no change to capture, sync, AI calls or the screenshot capture code.
  - **Logo**: the MeetMemo mark (two gradient circles with white M letters, `icons/meetmemo.svg`) everywhere it shows: the panel header (`mm-brand`, viewBox `0 10 48 28`, 36 × 21, gradients `mmBrandL/R`), the bundle's `gNe` mark (gradients `mmMarkL/R`), `icons/meetmemo.svg` (auth page), the wordmark `logo-GSLYOUUB.svg` (popup, options; the mark scaled into its circles) and the PNG icons `icons/meetmemo-16/32/48/128.png` (manifest, favicons, page headers; rendered from the SVG with a transparent background). The letters are paths, not text, so they look the same at any size and on any font.
  - **Cards picker** (F22): no taglines or descriptions, only model and effort; `xhigh` is shown as **Xhigh** in the Cards picker, the Claude tab's + menu and Settings.
  - **⋯ menu "This meeting" section** (after Pause and Privacy, under a heading, between separators): All live answers (`openTranscript`), the documents ("Using N documents" / "Add documents", opens `history.html?meeting=<id>#context-docs`), AI behaviour (with its On/Off state; replaces the bundle's own behaviour item) and **Read the shared screen** (a `menuitemcheckbox` switch with the F18 status underneath). Items come from `sync/assist-dock.js` `menuItems()` (exported on `MEETMEMO_ASSIST`); `ui/panelMenu.js` reads them when the menu opens and again on the window event `meetmemo-menu-changed`, which the dock fires only when a label or state actually changed. Opening the menu triggers the throttled `refreshDocs()` (≤ 1 request a minute), nothing else.
  - **Claude tab**: the controls row is gone (`.bar`, `dropdown`, `placeMenu`, `clipBox` removed), so the actions start at the top.
  - **Screenshot**: out of the + menu, back in the header immediately left of ⋯ (F20).
- Must keep: every control is still reachable (live answers, documents, AI behaviour, screen switch, Screenshot, model/effort, pictures, mic). The menu never makes more than the throttled docs request. `notifyMenu()` runs in `render()`/`scan()` and must stay cheap (string compare; invariant 11). The logo has no `<text>`.
- Tests: `V2-EXT-03` (no controls row, + menu has no Screenshot, Xhigh), `V2-EXT-05` (logo in header and `gNe`, logo files, Screenshot placeholder beside ⋯, "This meeting" section rendering, switch, dedupe), `SCREENSHOT-02` (placement), `BEHAVIOUR-EXT-01` (AI behaviour in the menu), `CARDS-PICK-01` (no taglines, Xhigh). Look and placement: manual check 15.

### F27. Card sorting, ready answers and the Learning Log (2026-12-22)
- What: Cards feel instant and the important ones come first.
  - **Sort** (`POST /ai/cards/sort`): after every pass that read new client words (`ran.answer || ran.ask`), the worker asks the server to score each open card 0–10 with the user's Cards model (F31; before, always Haiku 5.5, still the fallback: `AI_CARDS_SORT_MODEL`, `config.ai.cardsSortModel`; effort low, thinking off, `max_tokens` 3000; transcript + card list only, no documents or screens). It also flags `duplicate` / `covered` / `stale` (no longer relevant) and names the client's latest question. The result is saved at `meetings/{id}/aiCardsMeta/sort` `{at, mark, latestTs, scores, topId, model}`.
    - It runs only when there is new context: `sortMark` = newest client line + open card versions (`cardRev`); the same mark → `ran.unchanged`, no call. With fewer than 2 open cards it skips (`ran.skipped: 'few'`).
    - A timeout (`SORT_TIMEOUT_MS` 25 s) or a failure keeps the last sort and its order.
  - **Order** (`orderCards`, `backend/src/ai/cards.js`):
    1. The answer card for the client's latest question (`topId`), or any unflagged newer `client_question`.
    2. Ask cards scoring ≥ 5.
    3. Other cards scoring ≥ 5, and cards not scored yet.
    4. Cards scoring < 5.
    5. Flagged cards.
    - Within a tier: score, then points, then newest. Without a sort the order is the old `rankCards` one. Each card carries `score`, `flag` and `rank`. The dock shows a small grey tag for a flag (Duplicate / Covered / Older).
  - **Ready answers** (`POST /ai/cards/ready`, when "Prepare answers" is on, `cardsPrepare !== false`): after the sort, the server writes the spoken words of the **top 3** cards (`DRAFT_TOP`) that are open, unopened and without a valid draft, using the same request as a tap (Cards model, `OPEN_EFFORT` medium).
    - Drafts are stored at `meetings/{id}/aiCardDrafts/{cardId}` `{say, why?, listenFor?, rev, model, effort, lang, at}`. A draft is valid while the card's `cardRev`, the Cards model and the language match and it is under 10 minutes old (`draftValid`), so new captions don't throw it away (the old tab-side previews were keyed on the whole transcript and almost never matched).
    - A pass with `prepare: true` also starts the draft of a new top `client_question` card right away, without waiting.
    - In-flight drafts are shared, so a tap during drafting waits for that job (`source: 'waited'`) and never makes a second call.
    - The list carries `card.draft` (view only, never exported). On a tap the dock shows it **immediately**. The open call then saves it as `spoken`, adds "Then ask" and makes no model call (`source: 'ready'`).
  - **No jumping**: the dock keeps the order it shows while a card is open, and for 4 s (`HOLD_MS`) after pointer, wheel, touch, key or focus activity on the list. New cards slot in right after the card ranked above them. The new order is applied when the reader stops.
  - **Worker** (`sync/cards-worker.js`): sort then ready run on a **second lane per meeting** (`follows`; one in flight, coalesced). Passes never wait for them.
    - Each reply carries the server time `at`; the session state keeps `viewAt`, and an older view is ignored (a slow sort can't undo a newer pass).
    - `route_not_found` / `invalid_request` turns that step off for the meeting (older server).
    - `open` sends `position` (where the card was shown; stripped on `invalid_request`). `used` (Copy) → `POST /:cardId/used`, ignored on an older server. The tab-side `prepare` message and the 1.5 s preview loop are gone; the server keeps `POST /:cardId/prepare` for tabs on the previous version.
  - **Learning Log**: `meetings/{id}/aiCardsLog/{auto}`, written fire-and-forget (a failed write never fails a request). Entries:
    - `sort`: time, model, ms, top card, and per card id, text, score, flag, `dupOf`, `from` → `to` position.
    - `open`: card, position, rank, `source` (`ready` | `waited` | `live` | `saved` | `question`), ms.
    - `copy` and `dismiss`.
    - `GET /ai/cards/log` → `{entries}` (owner only, 404 otherwise). It is exported as the "Learning log" TXT (`learningText`) and removed by the meeting delete.
    - The Google Sheet "MeetMemo Learning Log" integration exists only on the unmerged `feat/one-workflow` branch; these entries have the fields it needs.
- Cost: one Haiku sort per client turn with new words (small: card list + cached transcript), and up to 3 drafts per changed top card on the Cards model at medium effort. The drafts are the bigger cost; switch "Prepare answers" off to stop them.
- Must keep: sorting and drafting never block a pass, a tap, the Claude tab or captions (invariant 11); the Cards model/effort is never the Claude tab's (invariant 13); a failed sort keeps the last order; an open card never moves; drafts and scores never go into the Cards export, only the Learning log file.
- Where: `backend/src/ai/cards.js` (`SORT_*`, `buildSortRequest`, `sortMark`, `applySort`, `orderCards`, `sortLogEntry`, `cardRev`, `draftValid`, `draftTargets`), `backend/src/routes/aiCardsRouter.js`, `backend/src/config.js`, `sync/cards-worker.js`, `sync/cards-dock.js`, `ui/format.js`, `extension-auth/apiClient.js`.
- Tests: backend `CARDS-16..19` (ordering and pure logic, sort route, ready answers + tap + log + delete, pass-started draft); extension `CARDS-SORT-EXT-01`, `CARDS-READY-UI-01`, `CARDS-E2E-03` (position, used), `LEARN-01` (in `tests/export.test.mjs`). The real ordering quality and the "instant" feel need manual check 16.

### F28. Resizable panel, Close the Conversation as a Cards card, and ranking re-verified (2026-12-25)
- What: three targeted additions on top of the existing panel and Cards tab. No change to transcription, capture, the model picker, Google Drive, auth or Render config.
  1. **Vertical resize**: a thin handle on the panel's bottom edge (`.mm-resize-h`) drags its height. A small grip bar fades in on hover so it reads as draggable; the cursor is `ns-resize`.
  2. **Horizontal resize**: a thin handle on the panel's left edge (`.mm-resize-w`) drags its width — dragging it left reveals more of a shared screen without moving the panel, which still sits wherever the header drag last left it. Cursor `ew-resize`.
  3. **Close the Conversation in the Cards tab** (since F31 it is written ahead of time by the Cards model and is first while it is time to close; the connection described here is the fallback for an older server): reserved as the **second** visible card (or the **first**, alone, with no fake card, while no real cards exist yet). Reuses the Claude tab's existing `close` action and prompt (`backend/src/ai/assist.js`, `aiAssistRouter.js`) unchanged — no second AI pipeline — over a connection of its own to `meetmemo-assist`, so it never shares the Claude tab's lock, retry queue or state (invariant 10/13). Collapsed by default; a tap writes it once and caches the reply; if the conversation has since moved on (a cheap mark: newest line id + count + length, no model call) it shows a note and a manual Refresh button instead of auto-refreshing. Copy and Dismiss-free (there is nothing to dismiss); Retry on a failed write. Never scored, never duplicate/covered/stale-checked, never in the Learning Log's sort, never counted by `order`/`placed()` — it is a display-only addition, not a server card.
  4. **Ranking re-verified, not rebuilt**: `backend/src/ai/cards.js`'s existing `pointsFor`/`rankCards`/`orderCards` (F27) already put the client's latest question first, Ask cards next, flagged (duplicate/covered/stale) cards last, and `sync/cards-worker.js`'s `viewAt` guard already drops a stale async sort reply. `sync/cards-dock.js` now also numbers the combined display list (real cards + the reserved Close slot) 1, 2, 3, ... (`setRank`), purely as a visible position: it is never part of a card's cache signature (so a card moving to a new rank with unchanged content still reuses its element — this is exactly what `CARDS-UI-03`'s node-reuse assertion checks), and it never feeds back into the server's own scoring or `order`. No extra AI call was added for this.
- Where: `sync/resize-dock.js` (new; loaded last in `manifest.json`'s content-script list), `ui/widget-theme.css` (`--mm-widget-w` token, `.mm-resize-h`/`.mm-resize-w`, `.mm-widget-inner` now reads `var(--mm-widget-w, 360px)`), `sync/cards-dock.js` (`closeState`/`connectClose`/`requestClose`/`closeMark`/`closeStale`/`runClose`/`toggleClose`/`closeNode`, `setRank`, the `slots` list in `renderList`).
- Must keep: resize handles never touch `content.js` (CSS custom properties only, set as inline style so they always win over the stylesheet); a chosen width/height persists in `meetmemo_prefs` (`panelW`/`panelH`, merged with the other prefs already there) and is re-clamped against the current viewport on every resize without losing the stored preference (shrink the window and grow it back: the panel returns to the size that was chosen, not the size it was squeezed to). Dragging a handle calls `stopPropagation()` so the header's own `react-draggable` handler never starts a window drag at the same time. Close the Conversation never calls the Cards `used`-log route (unlike a real card's Copy) and is reset to idle on every meeting switch, so no stale text from one meeting ever shows in the next. `CARDS-UI-03`/`CARDS-READY-UI-01`/`CARDS-PICK-01`'s existing index-based assertions were updated for the Close card now occupying position 2 (they were about to go stale with Close's insertion, not because the cards they check moved).
- Tests: extension `RESIZE-01..04` (handles mount once, both directions drag and clamp, persistence + restore + reclamp-on-resize keeps the preference, no inline property with nothing saved), `CARDS-CLOSE-01` (position 1 alone / 2 reserved, fetch over its own port, cache, stale note + Refresh, error + Retry, Copy with no log entry, reset on meeting switch), updates to `CARDS-UI-03`/`CARDS-READY-UI-01`/`CARDS-PICK-01`/`viewer-routing.test.mjs` for the new script and the resizable width. The drag feel, the header-drag/collapse interaction and the handles' look need manual check 17 (no browser is available in the environment that made this change, so the drag mechanics were verified only in a fake-DOM unit test — check this by hand before relying on it).

### F29. Report a problem: one-click call report (panel header, 2026-12-25)
- What: transcription faults are random and short, so the tab keeps a rolling log of the call from the start, and the **flag button in the panel header, immediately left of Screenshot**, turns it into a report. One click, no console, no form. A click minutes later still names the fault (up to 30 min back), and so does one after a tab refresh.
  - The click saves the report in the bug tracker (F5) and opens a card: `Report saved · MM-xxxx`, what is wrong, since when, what to do, and **Copy report** (Markdown, ≤ 15,000 characters, made to be pasted to Claude). A second click closes the card and files nothing.
  - An amber dot shows while a fault is happening. `stalled`, `you-missing`, `others-missing` and `display` are also logged when nobody clicks.
- Where did it break? The report's finding names the stage:
  - `stalled`: people talk and no captions arrive for anyone (Meet, the connection, the caption channel or the caption format).
  - `you-missing` / `others-missing`: one side makes sound and has no captions while the other side is still transcribed.
  - `display`: captions were captured but the panel does not show them.
  - `saving` / `upload`: captions are shown but do not reach the worker / the server. `paused`: not a fault.
- How: `sync/report-dock.js` samples every 5 s: `speech` events per side, `MEETMEMO_MEET_RECOVERY.stats()`, the panel's newest blocks, `MEETMEMO_SYNC.stats()` and the upload status. `sync/meet-audio.js` (Meet only, `"world": "MAIN"`) answers `MeetMemo-audio-probe` with the `getStats()` loudness counters of the microphone and of the remote audio. A side is missing after 20 s of its sound without captions (45 s if it was never captioned).
- Not a recording: no audio, video, caption text or names are kept, only times, counts and states ("you" / "others"). The last three lines are compared in memory only. The log is in this tab's `sessionStorage` (`meetmemo_call_record`); reports stay in this browser.
- Must keep: read-only. It never sends a `MeetMemo-rtc` command and is not a second recovery mechanism (F24). Nothing in the caption path waits on it; each sample is constant work (invariant 11). Never on Upwork; no button when the tracker is off.
- Known limits: Zoom and Teams have no per-side sound signal, so a missing side is not detected there (the report says so). Shared video or music can look like `others-missing`; the card says so.
- **Screen space check (2026-12-27)**: the flag also answers whether the meeting has its full width (F30). The card always has a line: `Screen space: OK`, or `NOT OK` with the missing pixels.
  - Finding `space`: the meeting ≥ 100px too narrow for 8 s, panel open or collapsed. It raises the amber dot and is logged without a click, like the others; caption faults come first. It is not a caption halt (F32).
  - Measured, not assumed: the real window width, the width Meet's own page is told (`MeetMemo-page-width`, answered by `sync/meet-audio.js` in the page's world; on Zoom from the `MeetMemo-sidebar-on` class), and the strip rules of older versions (`STRIPS`), because an old copy may still run. The report adds every change with its time and where the largest picture really is.
  - Known limit: it knows what MeetMemo takes, not how Meet places its tiles inside the width it is given.
- Tests: `REPORT-01..15`, `SPACE-01..05`. A real call needs manual check 18.

### F30. The panel floats over the meeting and never takes width from it (2026-12-27)
- What: on Meet, Zoom and Teams the panel lies **on top of** the meeting, open or collapsed. The meeting always keeps the full window width, also when the panel opens by itself (for example when someone joins). The panel covers what is behind it: drag it by the header, narrow it (F28) or collapse it.
- History: until 3.1.7380 the open panel **reserved a strip about 352px wide** on the right (CSS rules on Meet's, Zoom's and Teams' own elements, and `body.MeetMemo-sidebar-on`, which makes `googlemeet.inline.js` and `zoom.inline.js` report `window.innerWidth` 320px too small). It showed as a black area beside the call. 3.1.7377 and 3.1.7379 gave it back only while collapsed; the user wants the panel open and the meeting at full width, so all of it was removed.
- Where: `sRt` in `content.js` now only places `#MeetMemo-content-div`. The page scripts still contain the width override (`googlemeet.inline.js` stays as it is, F24), but nothing sets its class.
- Teams keeps Leave and the call toolbar in the top right corner, so the docked panel starts 112px from the top and is `100vh - 160px` + header high (`ui/widget-theme.css`, `mmBodyH`).
- **If a black or empty area shows on the right of a meeting**: click the flag. `Screen space: NOT OK` means a MeetMemo is taking width, usually an old copy; `OK` means it is the platform's own layout.
- Must keep: **no rule may touch the page's own elements or its width.** Every rule from `sRt` is about `#MeetMemo-content-div`.
- Tests: `STRIP-01..06`. The real pages need manual check 19.

### F31. Time to close: the Close card watches the call (2026-12-25)
- What: the Cards model follows the call and decides when the client is ready to close. Then an orange round **"!"** sits on the Cards tab's corner (and on the MeetMemo mark while the panel is collapsed), and **Close the Conversation moves to first place**. Two clicks: Cards, then Close; the line is already written. No label and no extra space: the "!" is absolutely positioned.
- **What counts as a close comes from the user's Meeting documents** (F10), so it can differ per client: a section such as "What counts as a close" or "Goal of the call". When no document says, it is the client agreeing to start the contract or to an audit of what they have done so far.
- When it alerts (`closeVerdict`, `backend/src/ai/closing.js`): only at stage `close_now`, certainty ≥ `CLOSE_SURE` (7 of 10), no open worry and a written line. A new worry removes the alert until it is answered. Judged from what was said, never from the clock. A late alert is fine, a false one is not.
- The words: `buildClosingRequest` wraps the Claude tab's `close` request (`buildAssistRequest`: same speaking rules, documents, whole call, screen, AI behaviour instructions) and adds the judgement, the last check (`<your_last_check>`, against flicker) and **mirroring** (the client's own words, pace, formality and sentence length; always professional; never their mistakes or an accent, no flattery).
- Server: `POST /ai/cards/close` (`aiCardsRouter.js`), on the request's **Cards model and effort**, with its own rate limit.
  - Background: nothing before the gate opens; the same newest client line, model, effort and language → `ran.unchanged`, no call; one per meeting at a time (`busy`).
  - `{open: true}` is a tap: the written line at once (`ran.source: 'ready'`), or it waits for the check in flight (`waited`), or writes one (`live`). `{refresh: true}` always writes.
  - Stored in `meetings/{id}/aiCardsMeta/close`. Each opened line is saved once to the interaction history (F22). The Learning Log gets `close-alert` (on/off, certainty, why) and `open` with `kind: 'close'`.
- Worker (`sync/cards-worker.js`): a third lane per meeting (`closers`), after passes with `ran.answer`, at most every `CLOSE_GAP_MS` (30 s). Result in the session state as `close`. A failed check changes nothing; `route_not_found` stops it for the meeting.
- Dock (`sync/cards-dock.js`): `timeToClose`, `alerting`, `closeOpened` (opening the card hides the "!" until the next alert), `closeFirst`, `mountBar` (`.mm-close-bang`). On an older server a tap still uses the Claude tab's `close` action, as in F28.
- Sorting (F27) now uses the Cards model the tab sends (`model` in `POST /ai/cards/sort`), still at low effort; `AI_CARDS_SORT_MODEL` is the fallback.
- Cost: up to one extra call every 30 s while the client talks, with the documents and the whole call.
- Must keep: the Claude tab's Close button and prompt are unchanged (invariant 10) and its model is never used here (invariant 13); passes, taps and captions never wait for a check (invariant 11); an open line never changes while it is read; the list never moves while in use.
- Known limits: the timing and the mirroring are the model's judgement and are not covered by automated tests. Check them on past calls and with manual check 20.
- Tests: backend `CLOSE-01..04`; extension `CLOSE-EXT-01..02`, `CARDS-CLOSE-01` (older server).

### F32. Transcription log: every caption halt, with its reason (2026-12-26)
- What: `halts.html`, linked as **Transcription log** in the navigation of every page. Per call: each halt's start, length, seconds of speech missed, reason and how it ended (by itself, after MeetMemo's last attempt, or not at all), plus the reasons of all calls by frequency. Copy report gives Markdown. Automatic, no click; follows a running call live.
- Difference from F29: F29 raises a fault (amber dot, bug) after 20 s and does not say how it ended. This also keeps the short halts that repair themselves, from about 10 s of missed speech, and raises nothing. F29's report lists them too.
- Reasons (`CAUSES` in `sync/report-dock.js`, strongest evidence wins): `offline`, `dropped` (parsed but never reached the tab), `unreadable` (3+ packets, none a caption), `channel-closed`, `control-closed` (media-session), `meet-silent` (all open, nothing sent), `asleep` (no tick for 90 s), `unknown`. F29's one-sided, display, saving and upload findings are listed as well.
- How: `trackHalt` / `findCause` / `endHalt` in the F29 recorder, on its 5 s tick, from `MEETMEMO_MEET_RECOVERY.stats()`. The tab writes `meetmemo_halts:<sessionId>` (`chrome.storage.local`) on a change, else once a minute; the newest 40 calls are kept. The page loads `report-dock.js` for the wording.
- Must keep: read-only like F29 (no `MeetMemo-rtc`, no second recovery); no text or names; one writer per entry (its tab); the page shows only the signed-in account's calls (and signed-out ones); works with `internalBugTracker: false`.
- Known limits: halts under about 10 s of speech are not seen. Zoom, Teams: no sound signal, so captions that just stop are not detected. Music or a shared video can look like speech. Upwork is not logged.
- Tests: `HALT-01..06`. A real call needs manual check 21.

### F33. Covered and duplicate cards are hidden (2026-12-28)
- What: a card the sort (F27) marks **Covered** or **Duplicate** leaves the Cards list and folds under one quiet **"N hidden"** line at the end. A tap on the line shows them with their tags; another tap folds them. "Older" cards stay in the list. The number on the tab counts only the cards in the list.
- Nothing is closed or deleted: the server works out `hidden` for every view (`hiddenIds`, `backend/src/ai/cards.js`); it is not stored or exported.
  - Covered: hidden while the flag stands. When the client raises an Answer card again (`lastAt` newer than the sort's `latestTs`) the flag ends at once (`judged`), before any new sort, so a re-asked question goes back to the top even if the next sort is slow or fails.
  - Duplicate: hidden only while its original shows, is itself covered, or was dismissed. Original closed or unknown, or duplicates that only name each other: the card shows.
  - Hidden cards get no ready answer (`draftTargets`) and are never the "Then ask" question (`followUpAsk`).
- Dock (`sync/cards-dock.js`): `folded`, `showHidden`, `moreLine`, `allCovered` ("You're caught up", `data-status="covered"`, when every card is hidden).
- Must keep: a card that is open, or in a list being used, folds away only once the reader is done. An older server sends no `hidden`: the list then shows every card with its tag, as before.
- Known limits: the flags are the model's judgement. A sort runs only after new client words and with two or more open cards, so an answered card stays until the client speaks again.
- Tests: backend `CARDS-HIDE-01`, `CARDS-17`; extension `CARDS-HIDE-EXT-01`; manual check 23.

### F21. GitHub Actions CI and gated deploy (2026-12-14)
- What: every push to `main` runs the extension tests (one file at a time, `--test-concurrency=1`), the backend tests and `check:secrets`, then uploads the extension as the artifact `meetmemo-extension-<sha>`. Render deploys the backend only after those checks pass.
- Where: `.github/workflows/ci.yml`, `render.yaml` (`autoDeployTrigger: checksPass`), `docs/GITHUB_ACTIONS_SETUP.md` (setup steps written for a browser agent).
- Must keep: no `paths:` filter (Render never deploys a commit with no checks). The package is "everything except development files": add a new dev-only file or folder to the exclude list. No branch protection (commits go straight to `main`). No secrets in the workflow.
- Tests: none automated; check the Actions run after a push.

---

## 3. Invariants (do not break)

1. **`content.js` is a minified bundle.** Change it only by replacing an exact anchor string that occurs **exactly once**; check this before and after the edit. Never reformat the file. `BUNDLE-01` checks that every component it renders is declared. New panel UI goes into a `data-meetmemo-*` placeholder that a `sync/*-dock.js` script fills in.
2. **Content scripts in `manifest.json`** must stay in the order `tests/viewer-routing.test.mjs` expects. Update that test's list when you add a script.
3. **Line endings**: the repo stores LF (`.gitattributes`), but a Windows checkout with `core.autocrlf=true` has CRLF working files (e.g. `meetmemo.config.js`, `ui/format.js`, `transcript.js`). Use the Edit tool; Node/sed replacements that contain `\n` silently fail to match there. Never make code or tests depend on line endings.
4. **Ownership**: every meeting route returns **404** (not 403) for another user's meeting.
5. **The Claude switch key** has a single meaning: missing = on. It controls Cards (and live auto-answer when that is enabled in config).
6. **Identity**: every view and worker step checks the uid/generation it started in. Account changes drop all state.
7. **No secrets in the extension.** The extension never calls Anthropic directly; everything goes through the backend.
8. **Model output uses structured output** (`messages.parse` + `zodOutputFormat`, zod/v4 in `backend/src/ai/*`). Text from the model goes into the DOM as text, never as HTML.
9. **Older servers**: the extension must cope with a backend that doesn't have a route (`route_not_found` in `apiClient`). Never show that as "meeting not found".
10. The three Claude-tab buttons (F9) and the Ask/Recap pages (F6/F7) are independent of Cards. A Cards change must not touch their prompts or routes.
11. **Live transcription is never blocked or starved.** Nothing in the caption path (`sync/content.js`, the adapters, the panel list) waits on AI work, the network or a dock. Dock scans (`sync/*-dock.js` run on every page mutation, i.e. constantly in a meeting) must stay cheap. A refresh must never cancel work that is about to show new lines (F3 live view). A view that stops following must say so on screen (F15 "Back to live", F15 "Paused").
12. **Same code, same behaviour everywhere**: no machine paths, no reliance on a shell's glob expansion or a Node version above the declared minimum (20), no un-committed files that the extension or tests need.
13. **The two AI workflows stay independent** (F16): separate model and effort preferences, workers, ports and routes. A Cards change must not alter the Claude tab's model, effort or timing, and the reverse.
14. **Screen reading is opt-in and narrow** (F18): off unless `screenCapture === true`; only the meeting tab, only while it is shown; unchanged frames stay in the browser; Ask pictures are never stored; screen frames are stored only as the company Drive copy of an added reading (F23), never in Firestore or logs.

---

## 4. Tests

```bash
# from the repo root, any OS / shell, Node 20+
npm test               # extension  (scripts/test.mjs → node --test on every tests/*.test.mjs)
npm run test:backend   # backend    (cd backend && npm test; run `npm install` there once)
npm run test:all       # both
```

Baseline: **extension 224 pass, backend 119 pass, 0 fail** (2026-12-28, hidden cards, F33). Run the extension suite one file at a time (`npm test -- --test-concurrency=1`, as CI does) when timing tests flake. `PLATFORM-04` and `SYNC-01` use real timers and can time out once under a heavily loaded machine (for example during `test:all`); they pass on re-run. A new feature adds tests with a new id prefix and updates the counts here.

Test id prefixes: `SYNC`, `PLATFORM`, `UPWORK`, `ROUTING`, `ROUTE`, `AUTH`, `GOOGLE`, `SHARE`, `VIEW`, `VIEW-LIVE`, `VIEW-AI`, `PAGES`, `PRIVACY`, `UI`, `PANEL-PAUSE`, `PANEL-FOLLOW`, `PANEL-PERF`, `SYNC-PERF`, `BUNDLE`, `EXPORT`, `FORMAT`, `BUGS`, `V2-ASK`, `V2-CALC`, `V2-PROMPT`, `V2-EXT`, `V2-RECAP`, `V2-MOD`, `MOD`, `AI-CLIENT`, `AI-ROUTE`, `ASSIST*`, `CTX`, `BEHAVIOUR*`, `LIVE*`, `CARDS*` (incl. `CARDS-INTERVAL`), `CONTEXT`, `DUAL`, `SCREEN`, `SCREEN-EXT`, `ASK-IMG`, `ASK-IMG-EXT`, `CACHE`, `SCREENSHOT`, `AI-LOG`, `AI-LOG-EXT`, `CARDS-PICK`, `CARDS-OFF`, `DRIVE`, `MEET-CAPTURE`, `MEET-SYNC`, `CARDS-SORT-EXT`, `CARDS-READY-UI`, `LEARN`, `RESIZE`, `CARDS-CLOSE`, `REPORT`, `STRIP`, `CLOSE`, `CARDS-HIDE`, `CLOSE-EXT`, `HALT`, `SPACE`.

### Manual checks (not covered by automated tests)
The real panel in a live meeting, and replay runs against the real Claude API, can't be tested here. Before pushing a change to the panel, capture, sync or AI, reload the extension (`chrome://extensions` → Reload), refresh the meeting tab, and on **each platform the change can affect (Meet, Zoom web, Teams, Upwork)** check:
1. Captions appear in the Transcript tab within ~2 s and keep scrolling for at least 2 minutes, including after switching to Claude/Cards and back, and after clicking in the transcript.
2. Scrolling up shows "↓ Back to live"; clicking it returns to the newest line.
3. More menu → Pause transcription: the header shows the orange button and "Paused"; More menu → Resume transcription (or the orange button) continues capturing. The popup shows "Saving…" and the line count grows.
4. `transcript.html?live=1` (More menu → Open transcript) keeps adding lines while people talk.
5. Cards, in two calls: (a) greetings first ("How are you?", "How is your day going?"): no cards during them, cards right after the client's first business question or concern; (b) the client opens straight with a business question: cards from that first line. In both, cards keep updating as the call goes on, without any click; tapping one writes what to say. Claude tab: the three buttons and Ask me anything answer.
6. The widget leaves the shared screen visible (360px wide), collapses to its header, and drags from the header. Teams: docked layout fills the side.
7. Away and back: with captions running, switch to another desktop or app (or minimize) for at least 1 minute while others talk, then come back and speak. Your new line must show within ~2 s, and the lines said while you were away must be there. For a long meeting (30+ minutes or 1,000+ lines), the panel must stay as responsive as at the start (Chrome Task Manager: the meeting tab's CPU does not climb with meeting length).
8. Pictures (F17): in the Claude tab's Ask box, attach two pictures (+ menu → Attach pictures, and paste), remove one, ask with and without typed text. Thumbnails show above the input, the controls don't overlap the mic or Send, and the answer refers to the picture.
9. Screen reading (F18), on each platform: switch it on in the ⋯ menu ("This meeting" → Read the shared screen), have the other side share slides. Within a few seconds the menu says what it read, and Cards and the Claude tab use the slide's numbers. Switch to another tab and check (service-worker console / network) that nothing is captured. If the status asks to click the toolbar icon, do it once and confirm reading starts. Switch it off and confirm the ticks stop. Set Settings → "Check the screen every" to 30 seconds with reading on: the ticks (service-worker console) slow to one per 30 s without reloading the meeting tab. Share a dashboard with a chart and a filter: the Claude tab's answer can name the chart's trend and the selected filter.
10. Screenshot (F20): with the other side sharing, click + → Screenshot shared screen in the Ask box. The first time, if Chrome has not granted the optional "all sites" permission, an Options → Permissions tab opens: allow it, go back and click again. The panel blinks away for a moment, the Claude tab opens with the screenshot as a thumbnail above the Ask box (the panel itself is not in the picture), and nothing is sent. Remove it with ×, take it again, type a question and press Send: the answer refers to the screen. More menu → Open transcript still opens the transcript.
11. Interaction history and Cards model (F22): in a call, click all three Claude-tab buttons, ask one Ask me anything question, and tap one Answer card and one Ask card. Download the meeting (transcript page Download, or Meetings page export): the TXT has a "Claude (5 interactions)" section with each answer and model, and a "Card taps (2)" part with what Claude wrote. In the Cards tab, the model chip opens a menu that stays inside the panel; switching to Sonnet 5.5 / Low changes Settings → Cards to the same, and the Claude tab's model stays as it was.

---

12. Company Drive (F23): with the four `GDRIVE_*` set in Render, turn on screen reading and have someone share two different slides. Within a minute the Drive folder has `<your name> screenshots/<date time meeting>/` with two JPEGs; `GET /v1/ai-stats` shows `drive.uploaded` ≥ 2 and `failed` 0. Video tiles alone add nothing.

13. Meet captions (F24), with **native captions off** the whole time: join a Meet call, never press CC, and talk for at least 15 minutes with pauses of 1–5 minutes. Lines keep appearing in the Transcript tab within ~2 s of speech the whole time, and after each pause. Switch Meet's CC on and off once: lines continue. Turn Wi-Fi off for 30 s: lines continue after Meet reconnects.

14. Compact panel (F25), on each platform: the header shows only the M M mark, ⋯ and the collapse arrow, and still drags. ⋯ → Privacy & notify participants opens the privacy popover under the header (Notify in chat works). In the Ask box, + opens upward inside the panel: switch model and effort (incl. Xhigh; Settings shows the same), Attach pictures, Voice input (the mic appears left of +, listening; click it to stop). Escape and a click outside close the menu. A Claude answer's header is one line. (Since F26 Screenshot is the camera button beside ⋯, see 15.) Settings → Cards off: the Cards tab says so with an Open Settings button and no passes run; back on, then switch one meeting off in the Cards tab and on again. Captions keep flowing the whole time.

15. Logo and ⋯ menu (F26), on each platform: the header shows the new MeetMemo mark (two green circles with white M letters, crisp, not stretched), then the camera button, ⋯ and collapse. The toolbar icon, the popup and the sign-in page show the same mark. ⋯ → "This meeting": the documents item says "Using N documents" and opens the Meetings page for this meeting; AI behaviour shows On/Off and opens its page; All live answers opens the live transcript; switching Read the shared screen on shows its status and a green dot on ⋯, and off stops the ticks. The camera button: capture, the thumbnail appears in the Ask box, nothing is sent until Send. The Claude tab has no controls row. The Cards tab's model chip shows only models and Low / Medium / High / Xhigh. Captions keep flowing the whole time.

16. Card sorting and ready answers (F27), in a real call of at least 15 minutes with many cards:
    - After the client asks a question, within a few seconds the answer card for it is first, Ask cards come next, and repeats or answered points sink with a grey tag.
    - Tapping one of the top cards shows the answer at once (no "Writing…").
    - With a card open, or while moving the mouse over the list, nothing moves; the new order appears a few seconds after you stop.
    - Download the meeting (all files): "Learning log.txt" lists each sort with scores and moves and each tap (with "ready answer" and the position) and copy.
    - Cards picker → Prepare answers Off: taps write as before and the Learning Log shows `written on tap`.
    - Captions keep flowing the whole time.

17. Resizable panel and Close the Conversation (F28), on each platform:
    - Drag the panel's bottom edge: the panel grows/shrinks in height, the Transcript/Claude/Cards view scrolls independently inside the new size, and the header drag + collapse arrow still work.
    - Drag the panel's left edge: it widens/narrows, revealing more or less of a shared screen behind it; the panel does not move while this happens.
    - Switch tabs (Transcript → Claude → Cards) and reload the meeting tab: the chosen size is kept.
    - Resize the browser window smaller than the chosen panel size, then back: the panel shrinks to fit and returns to the chosen size, without the user having to resize it again.
    - In the Cards tab: Close the Conversation shows as the second card once any real card exists, or alone (no fake card) before one does. Tapping it writes a close line once; collapsing and reopening shows the same line with no new network call; after more of the call happens, reopening it shows a note and a Refresh button instead of refreshing on its own.
    - Captions keep flowing the whole time.

18. One-click call report (F29), on Meet: the flag sits left of the camera and the header still drags. In a normal call it has no dot, and a click says no fault was found, shows an `MM-` number, and Copy report pastes. Both sides talk for 10+ minutes: no dot. Turn Wi-Fi off for 60 s while talking: the dot appears, and a click names the lost connection. Click again a few minutes after it recovers: the report still names it, with its time. On Zoom and Teams the button is there; on Upwork it is not. Captions keep flowing the whole time.

19. Full width (F30), on Meet, Zoom web and Teams, with the panel **open**: the meeting fills the whole window behind the panel, with no black strip. Have someone join and share a screen, resize the window, reload the tab, collapse and expand: still full width. Drag the panel aside: the picture is behind it. On Teams the panel sits below Leave and the call toolbar. The flag says `Screen space: OK`. Captions keep flowing the whole time.

20. Time to close (F31), in a real call with a document that says what counts as a close: no "!" while the client explains the problem or has an open question. When they ask about price, start or next steps, the orange "!" appears on the Cards tab within about a minute, without moving anything. Click Cards: Close is first. Click it: the line is there at once and sounds like the client's own words; the "!" is gone. Raise a new worry before opening it: the "!" goes away until it is answered. Collapse the panel during an alert: the "!" is on the MeetMemo mark, and a click opens Cards. Captions keep flowing the whole time.

21. Transcription log (F32), on Meet: open Transcription log from any page during a call; the call is listed within about 10 s. Turn Wi-Fi off for 60 s while someone talks, then on: a halt appears by itself, "The meeting lost its connection", and gets its ending when captions return. Mute everyone for 2 minutes: nothing is added. Captions keep flowing the whole time.

22. Same layout as without MeetMemo (F30), on Meet: same call and window size, note the tile positions with the extension disabled, then with the panel open and collapsed: they match.

23. Hidden cards (F33): in a call, answer a question that has a card and let the client speak again: the card leaves the list and the last line says "1 hidden". Tap it: the card shows with the Covered tag. Have the client ask the same thing again: the card is back in the list. Check in the Learning Log that no useful card was hidden.

## 5. Change log
- 2026-12-28: Covered and duplicate cards leave the Cards list and fold under an "N hidden" line, one tap away (F33). A covered question the client raises again comes back at once, and a duplicate hides only while its original speaks for it. Tests `CARDS-HIDE-01`, `CARDS-HIDE-EXT-01`, manual check 23.
- 2026-12-27: The panel floats (F30). The open panel no longer reserves a strip on Meet, Zoom or Teams: the meeting keeps its full width behind it, open or collapsed. On Teams the panel sits below the call toolbar. The flag reports any width a MeetMemo still takes. `STRIP-01..05` and `SPACE-01` now check this.
- 2026-12-27: Screen space check in the call report (F29). The flag now says whether the meeting has its full width while the panel is collapsed, and a strip that stays is found and logged by itself. In a real Chrome with a stand-in Meet page it reports 3.1.7375 and 3.1.7378 as not OK and 3.1.7379 as OK. Tests `SPACE-01..05`.
- 2026-12-26: Transcription log page (F32): every caption halt is recorded by itself with length, reason and ending. Collapsed layout fix (F30): Meet and Zoom no longer see a window 320px too narrow while the panel is collapsed. Tests `HALT-01..06`, `STRIP-06`; `V2-EXT-05` passes on CRLF checkouts.
- 2026-12-25: Time to close (F31). The Cards model watches the call and shows an orange "!" on the Cards tab when the client is ready; Close the Conversation is then first, with a line already written that mirrors the client. What counts as a close comes from the Meeting documents (default: contract or audit). Card sorting uses the user's Cards model. Tests `CLOSE-01..04`, `CLOSE-EXT-01..02`, manual check 20.
- 2026-12-25: Collapsing the panel gives its reserved 352px strip back to the meeting on Meet, Zoom and Teams, so the shared screen fills the width instead of leaving a black area on the right (F30). The collapsed header shrinks to its controls, and on Teams it sits below the call toolbar. Tests `STRIP-01..05`, manual check 19.
- 2026-12-25: One-click call report (F29). A flag button left of Screenshot saves a report that says which stage of the transcription broke, for whom and since when, from a rolling log of timings and counts (no audio, video, text or names). Read-only: the capture path is unchanged. Tests `REPORT-01..15`; `V2-EXT-05` no longer fails on a Windows (CRLF) checkout.
- 2026-12-25: Resizable panel height and width (drag the bottom and left edges; CSS-only, persisted per account, re-clamped on window resize without losing the chosen size), Close the Conversation added as the Cards tab's reserved second card (reuses the Claude tab's existing close action over its own connection; cached, with a Refresh when the call has moved on), and the existing card-ranking logic (F27) re-verified and given compact visible rank numbers that never affect a card's own relevance or its element's identity (F28). Tests `RESIZE-01..04`, `CARDS-CLOSE-01`; `CARDS-UI-03`/`CARDS-READY-UI-01`/`CARDS-PICK-01`/`viewer-routing.test.mjs` updated for the Close card's position and the new script/CSS.
- 2026-12-23: "Next Best Question" no longer repeats a question it already suggested in the meeting (F9). The prompt's `<earlier_suggestions>` rule stays, but a repeat is now also checked for directly (stemmed-word overlap, catches a reworded repeat too) and, if found, the model is asked again once, told explicitly what to avoid. Tests `ASSIST-NEXT-01..03`.
- 2026-12-22: Claude Sonnet 5.6 and Claude Opus 5.6 added to every model picker (Claude tab + menu, Cards picker, Settings, Ask/Recap) and to the server whitelist (F8). Defaults unchanged. Thinking-off routes leave `thinking` out for both (they accept only adaptive thinking), so Sonnet 5.6 never gets `between_tools`. Test `MOD-06`.
- 2026-12-22: Card sorting, ready answers and the Learning Log (F27).
  - After each client turn with new words, Haiku 5.5 scores the open cards 0–10 and flags duplicates, covered and outdated ones. The answer to the client's latest question goes first, then the questions to ask; flagged cards go last.
  - The top 3 cards get their spoken words ready in the background (tied to the card's version, not the whole transcript), so a tap shows them at once. Taps during drafting share the job.
  - The list doesn't move while a card is open or the list is in use.
  - Every sort and every tap, copy and dismiss goes to a per-meeting Learning Log, exported as a fourth TXT.
- 2026-12-22: Logo and menus (F26). The new MeetMemo mark (circles with M letters) replaces the logo in the panel header, the bundle's mark, the icons and the wordmark. The Cards model picker shows only models and efforts, with "Xhigh" (also in the + menu and Settings). This Meeting, the documents, AI behaviour and Read the shared screen moved from the Claude tab's controls row into a "This meeting" section of the ⋯ menu. Screenshot left the + menu and is a camera button beside ⋯ again (same capture code).
- 2026-12-22: Compact panel (F25). Header is only the M M mark, the More menu and collapse; Pause/Resume transcription and Privacy moved into the More menu (a paused transcript still shows "Paused"). The Ask box has one + button with the model, effort (new **Extra high**, `xhigh`, server and Settings too), Attach pictures, Screenshot and Voice input. The Cards switch left the Claude tab: Settings → Cards (on by default) for every meeting, and the Cards tab offers the meeting's switch while Cards are off. Compact answer header, no privacy tagline, header and tabs 40px each.
- 2026-12-17: Google Meet live transcription with CC off: the Meet capture path is back to the third commit (`492cea7`), where it worked (confirm with Manual checks 13). The original page adapter and the bundle's original watchdog (`dPe`) are restored; the 2026-12-15 replacement monitor (`sync/meet-health.js`), its re-subscribe-on-clear hook (`mmCleared`), header chip and tests are removed (F24). New tests `MEET-CAPTURE-01..04`.
- 2026-12-15: Google Meet transcription no longer stops 5–10 minutes into a call with native captions off (F24). Meet's own client could cancel MeetMemo's one-time caption subscription and nothing noticed. MeetMemo now re-subscribes when Meet clears it, and a new health monitor (audio-energy speech signal, keepalive, recovery ladder with backoff, "Reconnecting…" / "Captions stopped" header chip, bug report with counts only) replaces the bundle watchdog that relied on a CSS class, fixed limits and a CC button Meet no longer has. Also fixed `DRIVE-03`, which hard-coded the date 2026-12-14.
- 2026-12-14: Company Google Drive for screenshots (F23): each new shared-screen reading is uploaded to one company Drive folder, per user and per meeting, by the server signed in as the Drive's owner (`npm run drive:auth`). Settings and the privacy page say so.
- 2026-12-14: Shared-screen reading (F18): the check interval is a Settings choice (3–60 s), and each reading now also captures charts (type, measures, trend), the screen's state (tab, filters, date range) and what the presenter points at, all passed to Cards, the Claude tab and Ask. Added `docs/GOOGLE_DRIVE_SETUP.md`, a step-by-step guide for a browser agent to create a private MeetMemo screenshots folder in Google Drive (MeetMemo itself does not upload to Drive).
- 2026-12-14: AI interaction history and Cards model picker (F22). Every Claude-tab button answer is saved with the meeting; the meeting TXT has a Claude section (button answers and Ask questions with answers) and a Card taps part (card, question, what Claude wrote), each with its model. The Cards tab has its own model and effort picker, like the Claude tab's.
- 2026-12-14: GitHub Actions CI, extension packaging and deploy-after-checks on Render (F21).
- 2026-12-11: The Screenshot button now reuses the original panel screenshot capture (bundled background `MeetMemo.get-current-tab-screenshot`, `<all_urls>` permission flow) instead of a new capture in `screen-worker.js`, which was removed; the picture still only attaches to Ask me anything (F20).
- 2026-12-11: Cards start on business intent and a Screenshot button (F14, F20).
  - Cards no longer wait for 3 substantive client lines: the first business question, concern or need opens them (local check + the answer pass's `business_intent`). Greetings and small talk alone still do not, and repeated passes on unchanged lines are skipped while the gate is closed too.
  - The header's Open transcript button is now a Screenshot button that attaches the shared screen to Ask me anything (sent only on Send); Open transcript moved into the More menu.
- 2026-12-11: Image input, screen intelligence and caching (F17, F18, F19).
  - "Ask me anything" takes up to 4 pictures (attach or paste, previews with remove). In-call questions now also read the meeting's documents and shared screen.
  - Optional shared-screen reading (off by default): changed frames of the meeting tab are read by Claude into observations used by Cards, the Claude tab and Ask. Unchanged frames are skipped in the browser and on the server, and images are never stored.
  - Caches for document lists and screen observations, invalidated on every change; cache hit/miss counters at `GET /v1/ai-stats`.
- 2026-12-10: Dual AI workflows and shared context (F16).
  - Independent model and effort for the Claude tab (Opus 5.5, medium by default) and for Cards (Haiku 5.5, high by default), in Settings and on the server (F8).
  - The Claude tab now reads the whole call instead of its last 800 lines. Long calls keep the recent part verbatim plus the earlier key lines, for both workflows.
  - Saved segments are cached per meeting and read incrementally, instead of re-reading up to 5,000 documents per pass or click.
  - Cards run about every 5 s (configurable `cardsIntervalMs`) instead of one pass per turn 3 s apart, and the server skips the model call when the client said nothing new. Older transcript chunks are prompt-cached.
  - Documents: content hash dedup (no second Claude read), `kind`/`status`/`meetingId`, meeting-only uploads from the Claude tab's documents chip, and screenshots ranked after documents (F10).
  - Shared context priority in both prompts.
- 2026-12-09: Lag and missed captions in long meetings, and after switching desktop or app. Root cause: the panel re-grouped the whole transcript on every caption (O(meeting length)), which also made heavy GC run on the main thread while the tab was hidden. The grouping is now incremental (`mmTLc`), the size check stops early, and the revised-caption search starts from the end (F15, `PANEL-PERF-*`). The sync worker no longer reads all of local storage (the panel's multi-megabyte transcript copies) after every caption batch (F1, `SYNC-PERF-01`). Measured at 3,000 lines: panel CPU 265 → 109 ms/s visible and 346 → 131 ms/s hidden; worker busy time 108 → 88 ms/s while signed out (it saved two more full reads per batch when signed in).
- 2026-12-09: Live transcription stability. The live transcript page no longer freezes on long meetings: reloads are throttled, never cancelled by the next save (F3, `VIEW-LIVE-01`). The panel's transcript keeps following after a click, and shows "↓ Back to live" when the reader has scrolled up (F15, `PANEL-FOLLOW-*`). `meetingInfo()` is constant-time (F1). Panel: the bottom toolbar box is gone, its controls moved into the header, and the widget is now 360 × 540 instead of 430 × 688; the Cards view fills the body (F15). Same setup everywhere: `npm test` / `test:all` (Node 20+, any shell), `.gitattributes`, and `CLAUDE.md` is committed (no longer git-ignored). Added developer setup, platform notes, invariants 11–12 and manual checks.
- 2026-12-08: Claude tab: My instructions + model picker are a fixed group in a row that never wraps; menus are fixed-position and never clipped or pushed down (F9). Opus 5.5 is back in the model picker, Settings, and every worker whitelist (F8). Cards tab: no error lines or red text, failed taps retry once quietly, and setup problems show as a grey note (F14).
- 2026-12-08: Cards: deeper, specific Ask questions (fifth test `specific`, generic ones hidden). Tapping an Ask card writes the question with a bridge plus "Why ask" / "Listen for". Spoken answers at medium effort with a stricter, more detailed prompt. The tab is a live list: no "N new" marker, no "N more", and nodes are reused so scrolling holds (F14). Claude tab: menus open to the right and stay inside the panel; the controls row is aligned to 32px (F9).
- 2026-12-06: Cards: the document-recipient name check and its warning are removed; documents are used by topic with person-specific details attributed; the empty tab explains why (waiting / processing / none / error); the gate no longer closes again after a lower model count (F14).
- 2026-12-06: v3 Cards tab (F14). Live auto-answer is now off by default (F12). The Claude switch now controls Cards (F13). Export includes cards (F4). Created this file.
