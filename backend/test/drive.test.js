// Company Google Drive for shared-screen screenshots (F23): drive/screenshots.js and the screen
// route's background upload. No network: a fake Drive answers the REST calls in memory.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createFakeFirestore, FieldPath, FieldValue } from './fakeFirestore.js';
import { createAiRouter } from '../src/routes/aiRouter.js';
import { createMeetingsRouter } from '../src/routes/meetingsRouter.js';
import { errorHandler, notFound } from '../src/middleware/error.js';
import { createDriveUploader, fileName, meetingFolderName, userFolderName, safeName, validTimeZone } from '../src/drive/screenshots.js';

// ---- a fake Google Drive ----
function fakeDrive({ refuseToken = false } = {}) {
  const files = new Map(); // id -> { name, mimeType, parents, appProperties, size }
  const log = { token: 0, list: 0, create: 0, upload: 0, auth: [] };
  let n = 0;
  let expired = false;
  const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.href.startsWith('https://oauth2.googleapis.com/token')) {
      log.token += 1;
      if (refuseToken) return reply(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      const p = new URLSearchParams(opts.body);
      assert.equal(p.get('grant_type'), 'refresh_token');
      assert.equal(p.get('refresh_token'), 'r-token');
      return reply(200, { access_token: `a${log.token}`, expires_in: 3599 });
    }
    log.auth.push(opts.headers.Authorization);
    if (expired) { expired = false; return reply(401, { error: { message: 'Invalid Credentials' } }); }
    if (u.pathname === '/drive/v3/files' && (opts.method || 'GET') === 'GET') {
      log.list += 1;
      const q = u.searchParams.get('q');
      const parent = /^'([^']+)' in parents/.exec(q)[1];
      const [, key, value] = /key='([^']+)' and value='([^']+)'/.exec(q);
      const hit = [...files.entries()].find(([, f]) => f.parents[0] === parent && f.appProperties?.[key] === value && f.mimeType.endsWith('folder'));
      return reply(200, { files: hit ? [{ id: hit[0] }] : [] });
    }
    if (u.pathname === '/drive/v3/files' && opts.method === 'POST') {
      log.create += 1;
      const meta = JSON.parse(opts.body);
      const id = `f${(n += 1)}`;
      files.set(id, meta);
      return reply(200, { id });
    }
    if (u.pathname === '/upload/drive/v3/files') {
      log.upload += 1;
      const boundary = /boundary=(.+)$/.exec(opts.headers['Content-Type'])[1];
      const raw = opts.body.toString('latin1');
      const parts = raw.split(`--${boundary}`);
      const meta = JSON.parse(parts[1].split('\r\n\r\n')[1]);
      const [head, data] = [parts[2].split('\r\n\r\n')[0], parts[2].split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '')];
      const id = `f${(n += 1)}`;
      files.set(id, { ...meta, mimeType: /Content-Type: (\S+)/.exec(head)[1], bytes: Buffer.from(data, 'latin1') });
      return reply(200, { id });
    }
    return reply(404, { error: { message: 'unknown' } });
  };
  return { files, log, fetchImpl, expire: () => { expired = true; } };
}
const creds = { clientId: 'c-id', clientSecret: 'c-secret', refreshToken: 'r-token', folderId: 'ROOT' };
const t0 = Date.UTC(2026, 11, 14, 15, 30, 12);
const shot = (over = {}) => ({
  uid: 'U1', user: { name: 'Alice Smith', email: 'alice@example.com' }, meetingId: 'M1', meetingTitle: 'Acme / pricing review',
  meetingStartedAt: t0 - 12 * 60_000, at: t0, timeZone: 'Europe/London', kind: 'slides', title: 'Pricing tiers', summary: 'Three tiers',
  image: Buffer.from('JPEGDATA').toString('base64'), mediaType: 'image/jpeg', ...over,
});

test('DRIVE-01: one folder per user and per meeting under the company folder, found by id, files named by time', async () => {
  const d = fakeDrive();
  let clock = t0;
  const up = createDriveUploader({ ...creds, fetchImpl: d.fetchImpl, now: () => clock });
  assert.equal(up.enabled, true);
  await up.upload(shot());
  await up.upload(shot({ at: t0 + 30_000, title: 'Timeline' }));
  // Another user with the same name: a separate folder (matched by uid, not by name).
  await up.upload(shot({ uid: 'U2', meetingId: 'M2' }));

  const all = [...d.files.values()];
  const userDirs = all.filter((f) => f.parents[0] === 'ROOT');
  assert.equal(userDirs.length, 2);
  assert.deepEqual(userDirs.map((f) => f.name), ['Alice Smith screenshots', 'Alice Smith screenshots']);
  assert.deepEqual(userDirs.map((f) => f.appProperties.meetmemoUid), ['U1', 'U2']);
  const meetingDir = all.find((f) => f.appProperties?.meetmemoMeeting === 'M1' && f.mimeType.endsWith('folder'));
  assert.equal(meetingDir.name, '2026-12-14 1518 Acme pricing review', 'local time; no slash in names');
  const pics = all.filter((f) => f.mimeType === 'image/jpeg');
  assert.deepEqual(pics.map((f) => f.name), ['153012 slides Pricing tiers.jpg', '153042 slides Timeline.jpg', '153012 slides Pricing tiers.jpg']);
  assert.equal(pics[0].bytes.toString(), 'JPEGDATA', 'the image bytes, decoded from base64');
  assert.equal(pics[0].description, 'Three tiers');
  // Folders are created once and then cached; one access token serves every call.
  assert.equal(d.log.create, 4);
  assert.equal(d.log.token, 1);
  assert.equal(up.stats().uploaded, 3);

  // An expired access token: refreshed once and the call retried.
  d.expire();
  await up.upload(shot({ at: t0 + 60_000 }));
  assert.equal(d.log.token, 2);
  assert.equal(up.stats().uploaded, 4);
  assert.equal(up.stats().failed, 0);

  // A restarted server finds the existing folders instead of making new ones.
  const again = createDriveUploader({ ...creds, fetchImpl: d.fetchImpl });
  await again.upload(shot({ at: t0 + 90_000 }));
  assert.equal(d.log.create, 4);
});

test('Drive startup check detects revoked grants and unwritable destinations without uploads', async () => {
  const refused = fakeDrive({ refuseToken: true });
  const up = createDriveUploader({ ...creds, fetchImpl: refused.fetchImpl });
  await assert.rejects(up.checkDestination(), { reason: 'invalid_grant' });
  assert.equal(up.stats().broken, true);
  assert.equal(refused.log.upload, 0);
  const d = fakeDrive();
  const folder = { mimeType: 'application/vnd.google-apps.folder', trashed: false, capabilities: { canAddChildren: true } };
  const probe = createDriveUploader({ ...creds, fetchImpl: (url, opts) => {
    if (new URL(url).pathname !== '/drive/v3/files/ROOT') return d.fetchImpl(url, opts);
    assert.equal(opts.headers.Authorization, 'Bearer a1');
    return { ok: true, text: async () => JSON.stringify(folder) };
  } });
  assert.equal(await probe.checkDestination(), true);
  folder.trashed = true;
  assert.equal(await probe.checkDestination(), false);
  folder.trashed = false;
  folder.capabilities.canAddChildren = false;
  assert.equal(await probe.checkDestination(), false);
  assert.equal(d.log.upload, 0);
});

test('DRIVE-02: off without full settings; a revoked token stops uploads quietly; names stay safe', async () => {
  assert.equal(createDriveUploader({ ...creds, refreshToken: null }).enabled, false);
  assert.equal(await createDriveUploader({ ...creds, folderId: '' }).upload(shot()), null);

  const d = fakeDrive({ refuseToken: true });
  const errors = [];
  const up = createDriveUploader({ ...creds, fetchImpl: d.fetchImpl, logger: { error: (o, m) => errors.push(m), warn: () => {} } });
  assert.equal(await up.upload(shot()), null, 'never rejects');
  assert.equal(await up.upload(shot()), null);
  assert.equal(d.log.token, 1, 'no more tries after Google refused the token');
  assert.match(errors[0], /npm run drive:auth/);
  assert.equal(up.stats().broken, true);

  assert.equal(safeName('a/b\\c\nd'), 'a b c d');
  assert.equal(userFolderName({ name: '', email: 'bob@x.com' }), 'bob screenshots');
  assert.equal(userFolderName({}), 'MeetMemo user screenshots');
  assert.equal(validTimeZone('Not/AZone'), null);
  assert.equal(meetingFolderName({ title: '', startedAt: t0, timeZone: 'UTC' }), '2026-12-14 1530 UTC Meeting');
  assert.equal(fileName({ at: t0, timeZone: 'Asia/Kolkata', kind: 'chart', title: '' }), '210012 chart.jpg');
});

// ---- the screen route uploads new readings only, in the background ----
let server; let base; let d; let up; let screenOut;
let clock = t0;
before(async () => {
  const db = createFakeFirestore();
  d = fakeDrive();
  up = createDriveUploader({ ...creds, fetchImpl: d.fetchImpl, now: () => clock });
  const anthropic = { messages: { parse: async () => ({ stop_reason: 'end_turn', parsed_output: screenOut, usage: {} }) } };
  const app = express();
  app.use('/v1/meetings/:id/ai', express.json({ limit: '24mb' }));
  app.use(express.json());
  app.use((req, res, next) => { req.user = { uid: req.get('x-test-uid'), name: 'Dana Ray', email: 'dana@example.com' }; next(); });
  app.use('/v1/meetings/:id/ai', createAiRouter({ db, FieldValue, FieldPath, anthropic, now: () => clock, drive: up }));
  app.use('/v1/meetings', createMeetingsRouter({ db, FieldValue, FieldPath }));
  app.use(notFound);
  app.use(errorHandler);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

test('DRIVE-03: the screen route uploads each new shared screen once, never video-tile frames or repeats, and never waits', async () => {
  const call = async (uid, method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { 'x-test-uid': uid, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const id = (await call('D1', 'POST', '/v1/meetings', { title: 'Acme review', platform: 'googlemeet', segmentIdScheme: 2 })).body.id;
  const post = (seed, tz = 'Europe/London') => call('D1', 'POST', `/v1/meetings/${id}/ai/screen?tz=${encodeURIComponent(tz)}`, { image: Buffer.from(`frame-${seed}`.repeat(20)).toString('base64'), mediaType: 'image/jpeg' });
  const slide = (title) => ({ shared_content: true, kind: 'slides', title, summary: `About ${title}`, facts: [title], numbers: [], text: title, charts: [], ui: '', focus: '' });

  screenOut = slide('Pricing');
  assert.equal((await post('a')).body.status, 'added');
  assert.equal((await post('a')).body.status, 'cached');
  clock += 10_000;
  assert.equal((await post('b')).body.status, 'merged', 'the same slide again');
  clock += 10_000;
  screenOut = { shared_content: false, kind: 'other', title: '', summary: '', facts: [], numbers: [], text: '', charts: [], ui: '', focus: '' };
  assert.equal((await post('c')).body.status, 'none');
  clock += 10_000;
  screenOut = slide('Timeline');
  assert.equal((await post('d')).body.status, 'added');
  await up.idle();

  const pics = [...d.files.values()].filter((f) => f.mimeType === 'image/jpeg');
  assert.equal(pics.length, 2, 'only the two new screens');
  assert.match(pics[0].name, /slides Pricing\.jpg$/);
  const userDir = [...d.files.values()].find((f) => f.appProperties?.meetmemoUid === 'D1');
  assert.equal(userDir.name, 'Dana Ray screenshots');
  const meetingDir = [...d.files.values()].find((f) => f.appProperties?.meetmemoMeeting === id && f.mimeType.endsWith('folder'));
  // The meeting is stamped with the real clock, so its date is today's in the user's zone (was a
  // fixed date, which failed from the next day on).
  const londonDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  assert.match(meetingDir.name, /^\d{4}-\d{2}-\d{2} \d{4} Acme review$/);
  assert.ok([londonDay(Date.now()), londonDay(Date.now() - 60_000)].includes(meetingDir.name.slice(0, 10)), meetingDir.name);

  // Another user's meeting: 404 before anything is read or uploaded.
  assert.equal((await call('D2', 'POST', `/v1/meetings/${id}/ai/screen`, { image: Buffer.from('x'.repeat(40)).toString('base64'), mediaType: 'image/jpeg' })).status, 404);
  await up.idle();
  assert.equal([...d.files.values()].filter((f) => f.mimeType === 'image/jpeg').length, 2);
});
