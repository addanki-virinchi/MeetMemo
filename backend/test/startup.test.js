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
  RENDER_GIT_COMMIT: '7e3872dde0a364eeae978eae4c5c0be8781d460a',
});

test('START-01 the server app builds and answers its health check', async () => {
  const { createApp } = await import('../src/app.js');
  const server = createApp().listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/healthz`);
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.equal(health.ok, true);
    assert.equal(health.commit, '7e3872d', 'which version is live (F42)');
  } finally {
    server.close();
  }
});
