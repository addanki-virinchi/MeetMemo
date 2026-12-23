// Shared-screen screenshots saved to one company Google Drive folder (F23, 2026-12-14).
//
// Every user's new screenshots go into one folder (GDRIVE_FOLDER_ID) in the Drive of the account
// that authorised MeetMemo (GDRIVE_REFRESH_TOKEN, made once with `npm run drive:auth`):
//
//   <GDRIVE_FOLDER_ID>/
//     <User name> screenshots/                       one per MeetMemo account (found by uid, not name)
//       2026-12-14 1530 Acme pricing review/         one per meeting (found by meeting id)
//         153012 slides Pricing tiers.jpg            one per new screen reading
//
// Folders are found by appProperties (meetmemoUid / meetmemoMeeting), so a renamed user or meeting,
// or two users with the same name, never mix. Plain REST over fetch (no Google SDK). Uploads run
// one at a time in the background: the screen route never waits for Drive, and a Drive failure
// only logs.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id';
const FOLDER = 'application/vnd.google-apps.folder';
const TIMEOUT_MS = 30_000;

// Drive names: no slashes or control characters, short.
export const safeName = (s, max = 80) => String(s ?? '').replace(/[\u0000-\u001f\u007f/\\]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return tz; } catch { return null; }
}

// { date: '2026-12-14', hm: '1530', hms: '153012' } in timeZone.
export function stamp(ms, timeZone = 'UTC') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}${parts.minute}`, hms: `${parts.hour}${parts.minute}${parts.second}` };
}

export const userFolderName = ({ name, email }) => `${safeName(name, 60) || safeName(String(email || '').split('@')[0], 60) || 'MeetMemo user'} screenshots`;
export function meetingFolderName({ title, startedAt, timeZone }) {
  const t = stamp(startedAt, timeZone);
  return safeName(`${t.date} ${t.hm}${timeZone === 'UTC' ? ' UTC' : ''} ${safeName(title, 80) || 'Meeting'}`, 120);
}
export function fileName({ at, timeZone, kind, title }) {
  return `${safeName(`${stamp(at, timeZone).hms} ${safeName(kind, 20)} ${safeName(title, 80)}`, 110)}.jpg`;
}

export function createDriveUploader({
  clientId, clientSecret, refreshToken, folderId, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), logger = null,
} = {}) {
  const enabled = Boolean(clientId && clientSecret && refreshToken && folderId);
  let token = null; // { value, until }
  let broken = null; // set when Google refuses the refresh token: no more tries until restart
  const folders = new Map(); // `${parent}|${key}=${value}` -> folder id
  let chain = Promise.resolve();
  const stats = { uploaded: 0, failed: 0 };

  async function call(url, opts = {}) {
    const res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 200) }; }
    if (!res.ok) {
      const err = new Error(body?.error?.message || body?.error_description || body?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.reason = typeof body?.error === 'string' ? body.error : body?.error?.errors?.[0]?.reason;
      throw err;
    }
    return body;
  }

  async function accessToken(force = false) {
    if (!force && token && token.until > now()) return token.value;
    try {
      const body = await call(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
      });
      token = { value: body.access_token, until: now() + Math.max(60, (body.expires_in || 3600) - 120) * 1000 };
      return token.value;
    } catch (err) {
      if (err.reason === 'invalid_grant' || err.reason === 'invalid_client' || err.reason === 'unauthorized_client') {
        broken = err.reason;
        logger?.error?.({ reason: err.reason }, 'Google Drive refused GDRIVE_REFRESH_TOKEN / client: run `npm run drive:auth` again and update Render. Screenshot uploads are off until restart.');
      }
      throw err;
    }
  }

  // Drive call with the access token; a 401 refreshes the token once.
  async function drive(url, opts = {}) {
    for (let attempt = 0; ; attempt += 1) {
      const auth = await accessToken(attempt > 0);
      try {
        return await call(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${auth}` } });
      } catch (err) {
        if (err.status === 401 && attempt === 0) continue;
        throw err;
      }
    }
  }

  // The folder under parent tagged key=value, created (with name) if missing.
  async function folder(parent, key, value, name) {
    const cacheKey = `${parent}|${key}=${value}`;
    if (folders.has(cacheKey)) return folders.get(cacheKey);
    const query = `'${q(parent)}' in parents and mimeType = '${FOLDER}' and trashed = false and appProperties has { key='${q(key)}' and value='${q(value)}' }`;
    const found = await drive(`${API}?${new URLSearchParams({ q: query, fields: 'files(id)', pageSize: '1', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' })}`);
    let id = found?.files?.[0]?.id;
    if (!id) {
      const made = await drive(`${API}?supportsAllDrives=true&fields=id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent], appProperties: { [key]: value } }),
      });
      id = made.id;
    }
    folders.set(cacheKey, id);
    return id;
  }

  async function uploadNow(shot) {
    const timeZone = validTimeZone(shot.timeZone) || 'UTC';
    const userDir = await folder(folderId, 'meetmemoUid', shot.uid, userFolderName(shot.user || {}));
    const meetingDir = await folder(userDir, 'meetmemoMeeting', shot.meetingId,
      meetingFolderName({ title: shot.meetingTitle, startedAt: shot.meetingStartedAt || shot.at, timeZone }));
    const boundary = `meetmemo${now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const meta = {
      name: fileName({ at: shot.at, timeZone, kind: shot.kind, title: shot.title }),
      parents: [meetingDir],
      description: safeName(shot.summary, 900),
      appProperties: { meetmemoMeeting: shot.meetingId },
    };
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${shot.mediaType}\r\n\r\n`),
      Buffer.from(shot.image, 'base64'),
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    return drive(UPLOAD, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
  }

  return {
    enabled,
    // Check the grant and destination without collecting or uploading any images.
    async checkDestination() {
      if (!enabled || broken) return false;
      const target = await drive(API + '/' + encodeURIComponent(folderId)
        + '?supportsAllDrives=true&fields=mimeType,trashed,capabilities(canAddChildren)');
      return target?.mimeType === 'application/vnd.google-apps.folder'
        && !target.trashed && target.capabilities?.canAddChildren === true;
    },
    stats: () => ({ enabled, broken: Boolean(broken), ...stats }),
    // Queues one screenshot; never rejects. shot: { uid, user: {name, email}, meetingId, meetingTitle,
    // meetingStartedAt, at, timeZone, kind, title, summary, image (base64), mediaType }.
    upload(shot) {
      if (!enabled || broken) return Promise.resolve(null);
      const run = chain.then(() => uploadNow(shot)).then((r) => {
        stats.uploaded += 1;
        return r;
      }, (err) => {
        stats.failed += 1;
        logger?.warn?.({ status: err.status, reason: err.reason, message: err.message }, 'Screenshot upload to Google Drive failed');
        return null;
      });
      chain = run;
      return run;
    },
    // Resolves when every queued upload has finished (tests).
    idle: () => chain,
  };
}
