// Runs the extension's test suite the same way on every machine (Windows, macOS, Linux; Node 20+).
//
// `node --test "tests/*.test.mjs"` only works where Node expands the quoted glob itself (Node 21+),
// and an unquoted glob depends on the shell. This lists the files explicitly instead.
//   npm test                 extension tests (from the repo root)
//   npm run test:backend     backend tests
//   npm run test:all         both, stopping at the first failing suite
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = path.join(root, 'tests');
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(dir, f));
if (!files.length) {
  console.error('No tests found in', dir);
  process.exit(1);
}
const [major] = process.versions.node.split('.').map(Number);
if (major < 20) {
  console.error(`Node ${process.versions.node} is too old: MeetMemo needs Node 20 or newer.`);
  process.exit(1);
}
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { cwd: root, stdio: 'inherit' });
process.exit(r.status ?? 1);
