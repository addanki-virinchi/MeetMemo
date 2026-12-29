// Settings page: account, language preferences (reading/translation and Ask Meet Memo), data links and
// a server connection check. Preferences live in chrome.storage.local (MeetMemoFormat.PREFS_KEY).
import { settings, createAuthProvider, createClient } from './extension-auth/index.js';

const F = self.MeetMemoFormat;
const auth = createAuthProvider();
const api = createClient(auth);
const $ = (id) => document.getElementById(id);

function fillLanguages(select, firstLabel, value) {
  const first = document.createElement('option');
  first.value = '';
  first.textContent = firstLabel;
  const opts = [first];
  for (const l of F.LANGUAGES) {
    const o = document.createElement('option');
    o.value = l.code;
    o.textContent = l.name;
    opts.push(o);
  }
  select.replaceChildren(...opts);
  select.value = value || '';
}

let flashTimer = null;
function flash(text) {
  $('saved').textContent = text;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { $('saved').textContent = ''; }, 2500);
}

async function initPreferences() {
  const prefs = await F.getPrefs();
  fillLanguages($('reading-language'), 'Original language (no translation)', prefs.readingLanguage);
  fillLanguages($('ai-language'), 'Same as the meeting', prefs.aiLanguage);
  $('reading-language').addEventListener('change', async (e) => {
    await F.setPrefs({ readingLanguage: e.target.value });
    flash(e.target.value ? `Saved. Transcripts will offer ${F.languageName(e.target.value)} first.` : 'Saved. Transcripts open in their original language.');
  });
  $('ai-language').addEventListener('change', async (e) => {
    await F.setPrefs({ aiLanguage: e.target.value });
    flash(e.target.value ? `Saved. Ask Meet Memo will answer in ${F.languageName(e.target.value)}.` : 'Saved. Ask Meet Memo will answer in the language you ask in.');
  });

  // Two independent AI workflows, each with its own model and effort (defaults mirror
  // sync/assist-worker.js and sync/cards-worker.js; the server's in backend/src/config.js):
  //   Claude tab (Immediate AI)  aiModel / aiEffort        Opus 5.6, low
  //   Cards (Background AI)      cardsModel / cardsEffort  Haiku 5.5, medium
  const modelNames = { 'claude-haiku-5-5': 'Haiku 5.5', 'claude-sonnet-5-6': 'Sonnet 5.6', 'claude-opus-5-6': 'Opus 5.6' };
  const efforts = ['low', 'medium', 'high', 'xhigh'];
  $('ai-model').value = modelNames[prefs.aiModel] ? prefs.aiModel : 'claude-opus-5-6';
  $('ai-effort').value = efforts.includes(prefs.aiEffort) ? prefs.aiEffort : 'low';
  $('cards-model').value = modelNames[prefs.cardsModel] ? prefs.cardsModel : 'claude-haiku-5-5';
  $('cards-effort').value = efforts.includes(prefs.cardsEffort) ? prefs.cardsEffort : 'medium';
  $('ai-model').addEventListener('change', async (e) => {
    await F.setPrefs({ aiModel: e.target.value });
    flash(`Saved. The Claude tab will use ${modelNames[e.target.value]}.`);
  });
  $('ai-effort').addEventListener('change', async (e) => {
    await F.setPrefs({ aiEffort: e.target.value });
    flash(`Saved. Claude tab effort set to ${e.target.value}.`);
  });
  $('cards-model').addEventListener('change', async (e) => {
    await F.setPrefs({ cardsModel: e.target.value });
    flash(`Saved. The background work will use ${modelNames[e.target.value]}.`);
  });
  $('cards-effort').addEventListener('change', async (e) => {
    await F.setPrefs({ cardsEffort: e.target.value });
    flash(`Saved. Background effort set to ${e.target.value}.`);
  });
  // Cards (sync/cards-worker.js): off unless switched on here (F38). The "!" on Close needs no switch.
  $('cards-enabled').checked = prefs.cardsEnabled === true;
  $('cards-enabled').addEventListener('change', async (e) => {
    await F.setPrefs({ cardsEnabled: e.target.checked });
    flash(e.target.checked ? 'Saved. Cards are on in every meeting.' : 'Saved. Cards are off in every meeting. The Claude tab and its “!” keep working.');
  });
  // Shared-screen reading (sync/screen-worker.js): off unless switched on here or in the Claude tab.
  $('screen-capture').checked = prefs.screenCapture === true;
  $('screen-capture').addEventListener('change', async (e) => {
    await F.setPrefs({ screenCapture: e.target.checked });
    flash(e.target.checked ? 'Saved. Claude will read the shared screen while a meeting tab is on screen.' : 'Saved. Claude no longer reads the shared screen.');
  });
  // How often (seconds); the panel picks a change up at once (sync/assist-dock.js screenInterval).
  const screenSecs = ['3', '5', '10', '15', '30', '60'];
  const defaultSec = String(Math.round((Number(self.MEETMEMO_CONFIG?.screenIntervalMs) || 3000) / 1000));
  $('screen-interval').value = screenSecs.includes(String(prefs.screenIntervalSec)) ? String(prefs.screenIntervalSec) : (screenSecs.includes(defaultSec) ? defaultSec : '3');
  $('screen-interval').addEventListener('change', async (e) => {
    await F.setPrefs({ screenIntervalSec: Number(e.target.value) });
    flash(`Saved. The shared screen will be checked every ${e.target.value} seconds while reading is on.`);
  });

  const support = $('translator-support');
  if (!self.Translator) {
    support.textContent = 'This browser does not have Chrome’s built-in translator (Chrome 138 or later on desktop). Transcripts will still open in their original language.';
    return;
  }
  support.textContent = 'Supported in this browser. Language packs download once, the first time you use them.';
}

// ---- Claude cost (F34, F35): what the server counted, and the credit the low-credit guard uses ----
const COST_ROWS = [
  ['Cards', ['cards', 'live']], ['Questions', ['questions']], ['Pictures', ['pictures']], ['Buttons', ['buttons']],
  ['Screen reading', ['screen']], ['Recaps and documents', ['recap', 'documents']],
];
const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
const plain = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const shortDay = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const dayInput = (ms) => { const d = new Date(ms); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
let costUser = null;

function showCost(s) {
  const c = s.credit;
  const sum = s.since || s.total;
  $('cost-big').textContent = c ? money(Math.max(0, s.left)) : money(sum.usd);
  $('cost-of').textContent = c ? `left of ${plain(c.amount)}${c.renewsAt ? `, renews ${shortDay(c.renewsAt)}` : ''}` : 'spent so far';
  $('cost-meter').hidden = !c;
  if (c) {
    $('cost-fill').style.width = `${Math.max(0, Math.min(100, (s.left / c.amount) * 100))}%`;
    $('cost-fill').className = s.low ? 'low' : '';
    $('cost-mark').style.left = `${Math.min(100, (c.warnAt / c.amount) * 100)}%`;
  }
  $('cost-since').textContent = c ? `Since ${shortDay(c.setAt)}` : 'So far';
  const of = (part, keys) => keys.reduce((n, k) => n + (part?.by?.[k]?.usd || 0), 0);
  const row = (cells, tag = 'td') => {
    const tr = document.createElement('tr');
    for (const text of cells) { const td = document.createElement(tag); td.textContent = text; tr.append(td); }
    return tr;
  };
  const last = (n) => (s.last ? money(n) : '–');
  const total = row(['Total', money(sum.usd), last(s.last?.usd || 0)]);
  total.className = 'total';
  $('cost-rows').replaceChildren(...COST_ROWS.map(([name, keys]) => row([name, money(of(sum, keys)), last(of(s.last, keys))])), total);
  $('credit-amount').value = c ? String(c.amount) : '';
  $('credit-renews').value = c?.renewsAt ? dayInput(c.renewsAt) : '';
  $('credit-warn').value = c ? String(c.warnAt) : '';
  $('credit-renews').disabled = !c;
  $('credit-warn').disabled = !c;
  $('cost-note').hidden = true;
  $('cost-body').hidden = false;
}
function costNote(text) { $('cost-note').textContent = text; $('cost-note').hidden = !text; }

async function loadCost(user) {
  costUser = user;
  $('cost').hidden = !user;
  $('cost-body').hidden = true;
  costNote(user ? 'Loading…' : '');
  if (!user) return;
  try {
    const s = await api.getSpend({ expectUid: user.uid });
    if (costUser !== user) return;
    showCost(s);
    if (location.hash === '#cost') $('cost').scrollIntoView({ block: 'start' });
  } catch (e) {
    if (costUser !== user) return;
    costNote(e?.code === 'route_not_found' ? 'This MeetMemo server does not count costs yet.' : "Couldn't load the cost. Reload the page to try again.");
  }
}

// How often the cards are opened (F38), under their switch. No line on an older server or with no cards yet.
async function loadCardsUse(user) {
  const line = $('cards-use');
  line.hidden = true;
  if (!user) return;
  try {
    const u = await api.getCardsUse({ expectUid: user.uid });
    if (costUser !== user || !u.made) return;
    line.textContent = `You opened ${u.opened} of ${u.made} cards in your last ${u.calls === 1 ? 'call' : `${u.calls} calls`} with Cards on.`;
    line.hidden = false;
  } catch { /* the switch works without it */ }
}

// Every field is saved when it changes. An empty credit switches the warning off.
async function saveCredit(changed) {
  const user = costUser;
  if (!user) return;
  const amount = $('credit-amount').value === '' ? null : Number($('credit-amount').value);
  const warn = $('credit-warn').value === '' ? undefined : Number($('credit-warn').value);
  const day = $('credit-renews').value;
  const body = { amount };
  if (amount !== null) {
    // A new credit gets its usual warning ($25, or a quarter of a smaller credit), unless the one set still fits.
    if (warn !== undefined && (changed === 'credit-warn' || warn < amount)) body.warnAt = warn;
    if (day) body.renewsAt = new Date(`${day}T12:00:00`).getTime();
  }
  if (amount !== null && !(amount > 0)) { costNote('Enter the credit in dollars, for example 100.'); return; }
  if (body.warnAt !== undefined && !(body.warnAt >= 0 && body.warnAt < amount)) { costNote('The warning must be lower than the credit.'); return; }
  try {
    const s = await api.setCredit(body, { expectUid: user.uid });
    if (costUser !== user) return;
    showCost(s);
    flash(!s.credit ? 'Saved. No credit set, so there is no warning.' : `Saved. You will be warned at ${plain(s.credit.warnAt)}.`);
  } catch {
    if (costUser === user) costNote("Couldn't save that. Check the numbers and try again.");
  }
}
for (const id of ['credit-amount', 'credit-renews', 'credit-warn']) $(id).addEventListener('change', () => saveCredit(id));

async function checkServer() {
  $('api-url').textContent = settings.apiBaseUrl;
  $('server-status').textContent = 'Checking… (a sleeping server can take up to a minute)';
  $('check-server').disabled = true;
  const started = Date.now();
  try {
    const res = await fetch(`${settings.apiBaseUrl}/healthz`, { signal: AbortSignal.timeout(70_000) });
    const ms = Date.now() - started;
    $('server-status').textContent = res.ok ? `Connected (${ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`})` : `Server answered with an error (HTTP ${res.status})`;
  } catch {
    $('server-status').textContent = 'Not reachable right now. Check your internet connection and try again.';
  } finally {
    $('check-server').disabled = false;
  }
}

$('sign-in').addEventListener('click', () => {
  chrome.windows.create({ url: chrome.runtime.getURL('auth.html'), type: 'popup', width: 380, height: 640 });
});
$('sign-out').addEventListener('click', async () => {
  $('sign-out').disabled = true;
  try { await auth.signOut(); } catch (e) { alert(e?.message || 'Could not sign out.'); } finally { $('sign-out').disabled = false; }
});
$('check-server').addEventListener('click', checkServer);

// Zoom web client redirect: a static ruleset (rules/zoom-web-client.json), on by default.
const ZOOM_RULESET = 'zoom_web_client';
async function initZoomRedirect() {
  const box = $('zoom-web-client');
  const dnr = chrome.declarativeNetRequest;
  if (!dnr?.getEnabledRulesets) { box.disabled = true; return; }
  box.checked = (await dnr.getEnabledRulesets()).includes(ZOOM_RULESET);
  box.addEventListener('change', async () => {
    box.disabled = true;
    try {
      await dnr.updateEnabledRulesets(box.checked ? { enableRulesetIds: [ZOOM_RULESET] } : { disableRulesetIds: [ZOOM_RULESET] });
      flash(box.checked ? 'Saved. Zoom links will open in the browser.' : 'Saved. Zoom links will open the way Zoom decides (usually the Zoom app).');
    } catch (e) {
      box.checked = !box.checked;
      flash(`Could not change this setting: ${e?.message || e}`);
    } finally {
      box.disabled = false;
    }
  });
}
initZoomRedirect();
$('api-url').textContent = settings.apiBaseUrl;

auth.onAuthStateChanged((user) => {
  loadCost(user);
  loadCardsUse(user);
  $('sign-in').hidden = !!user;
  $('sign-out').hidden = !user;
  $('nav-who').textContent = user ? (user.email || '') : '';
  $('account-name').textContent = user ? (user.displayName || user.email) : 'Not signed in';
  $('account-email').textContent = user ? (user.displayName ? user.email : 'Signed in') : 'Sign in to save Google Meet, Zoom and Microsoft Teams transcripts.';
});

initPreferences();
