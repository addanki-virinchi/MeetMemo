// One-time setup for the company screenshots Drive (F23): signs the Drive's owner in with Google,
// prints the refresh token for GDRIVE_REFRESH_TOKEN, checks the folder, and uploads and deletes a
// test file.
//
//   cd backend
//   GDRIVE_CLIENT_ID=... GDRIVE_CLIENT_SECRET=... GDRIVE_FOLDER_ID=... npm run drive:auth
//   (or put the three in backend/.env.development, which is git-ignored)
//
// The OAuth client must be of type "Desktop app" (it allows the http://127.0.0.1 redirect used
// here). Open the printed link in a browser where you can sign in as the Drive's owner.
import http from 'node:http';
import crypto from 'node:crypto';
import { config } from '../src/config.js';

const { clientId, clientSecret, folderId } = config.drive;
if (!clientId || !clientSecret || !folderId) {
  console.error('Set GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET and GDRIVE_FOLDER_ID first (environment or backend/.env.development).');
  process.exit(1);
}
const SCOPE = 'https://www.googleapis.com/auth/drive';
const state = crypto.randomBytes(16).toString('hex');

const server = http.createServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const redirectUri = `http://127.0.0.1:${server.address().port}`;
const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE,
  access_type: 'offline', prompt: 'consent', state,
})}`;
console.log('\n1. Open this link and sign in as the owner of the screenshots folder:\n');
console.log(url);
console.log('\nWaiting for Google to send you back here…');

const code = await new Promise((resolve, reject) => {
  server.on('request', (req, res) => {
    const u = new URL(req.url, redirectUri);
    if (!u.searchParams.has('code') && !u.searchParams.has('error')) { res.writeHead(404).end(); return; }
    const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end(ok ? 'MeetMemo: signed in. You can close this tab and go back to the terminal.' : 'MeetMemo: sign-in failed. See the terminal.');
    server.close();
    if (ok) resolve(u.searchParams.get('code'));
    else reject(new Error(u.searchParams.get('error') || 'state mismatch'));
  });
});

const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }).toString(),
});
const tok = await tokenRes.json();
if (!tokenRes.ok || !tok.refresh_token) {
  console.error('\nGoogle did not return a refresh token:', tok.error_description || tok.error || tok);
  process.exit(1);
}
const auth = { Authorization: `Bearer ${tok.access_token}` };

const who = await (await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { headers: auth })).json();
const fRes = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?supportsAllDrives=true&fields=id,name,mimeType,capabilities/canAddChildren`, { headers: auth });
const folder = await fRes.json();
console.log(`\n2. Signed in as ${who?.user?.emailAddress || '(unknown)'}.`);
if (!fRes.ok || folder.mimeType !== 'application/vnd.google-apps.folder' || !folder.capabilities?.canAddChildren) {
  console.error(`   The folder ${folderId} is missing, not a folder, or this account cannot add files to it:`, folder.error?.message || folder.mimeType);
  process.exit(1);
}
console.log(`   Folder "${folder.name}" is reachable and writable.`);

// Test upload, then delete.
const boundary = `meetmemo${Date.now()}`;
const up = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name', {
  method: 'POST',
  headers: { ...auth, 'Content-Type': `multipart/related; boundary=${boundary}` },
  body: `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: 'meetmemo-upload-test.txt', parents: [folderId] })}\r\n--${boundary}\r\nContent-Type: text/plain\r\n\r\nMeetMemo upload test\r\n--${boundary}--`,
});
const file = await up.json();
if (!up.ok) { console.error('   Test upload failed:', file.error?.message); process.exit(1); }
const del = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}?supportsAllDrives=true`, { method: 'DELETE', headers: auth });
console.log(`   Test upload passed (${file.name}${del.ok ? ', deleted again' : ', delete it by hand'}).`);

console.log('\n3. In Render (meetmemo-api → Environment) set these, then save (Render redeploys):\n');
console.log(`   GDRIVE_CLIENT_ID      = ${clientId}`);
console.log('   GDRIVE_CLIENT_SECRET  = (the client secret you used here)');
console.log(`   GDRIVE_FOLDER_ID      = ${folderId}`);
console.log(`   GDRIVE_REFRESH_TOKEN  = ${tok.refresh_token}`);
console.log('\n   The refresh token is a password for this Drive: paste it only into Render, never into chat or git.');
