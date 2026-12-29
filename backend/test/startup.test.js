import test from 'node:test';
import assert from 'node:assert/strict';

// Builds the real app, as server.js does: an import missing from app.js only shows up here.
// Set before the import; dotenv never overrides them, so no real credential or key is used.
Object.assign(process.env, {
  NODE_ENV: 'test',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:1',
  FIREBASE_PROJECT_ID: 'demo-startup-test',
  ANTHROPIC_API_KEY: '',
  GDRIVE_CLIENT_ID: '',
  GDRIVE_CLIENT_SECRET: '',
  GDRIVE_REFRESH_TOKEN: '',
  GDRIVE_FOLDER_ID: '',
});

test('START-01 the server app builds and answers its health check', async () => {
  const { createApp } = await import('../src/app.js');
  const server = createApp().listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  } finally {
    server.close();
  }
});
