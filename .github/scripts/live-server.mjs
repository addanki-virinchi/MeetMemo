// Warns when the live server stays behind the code (F42). Run every hour by .github/workflows/live-server.yml.
// Behind: the backend folder of the commit the server runs (`commit` in /healthz) is not the one on main.
// It then opens one issue, assigned to the owner and to whoever wrote the change, and closes it once the server
// is up to date. The issue is public, like the repository: only commits and what to press.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const TITLE = 'The live server is behind the code';
const HEALTH_URL = 'https://meetmemo-api.onrender.com/healthz';
const GRACE_MS = 30 * 60_000; // tests plus a normal deploy take a few minutes

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function liveCommit(fetchImpl) {
  for (let i = 0; i < 3; i += 1) {
    try {
      const res = await fetchImpl(HEALTH_URL, { signal: AbortSignal.timeout(70_000) }); // it may be asleep
      if (res.ok) return { answered: true, commit: (await res.json()).commit || null };
    } catch { /* try again */ }
  }
  return { answered: false };
}

export async function check({ sh = run, fetchImpl = fetch, now = Date.now(), owner = process.env.GITHUB_REPOSITORY_OWNER, log = console.log } = {}) {
  const json = (...args) => JSON.parse(sh('gh', args) || 'null');
  const push = json('run', 'list', '--workflow', 'ci.yml', '--branch', 'main', '--event', 'push', '--limit', '1', '--json', 'createdAt')[0];
  if (push && now - Date.parse(push.createdAt) < GRACE_MS) return log('A push is less than 30 minutes old: too early to tell.');

  const live = await liveCommit(fetchImpl);
  if (!live.answered) return log('The server did not answer: nothing to compare.');
  const backend = (commit) => { try { return sh('git', ['rev-parse', `${commit}:backend`]); } catch { return null; } };
  const behind = !live.commit || backend(live.commit) !== backend('HEAD');
  const open = json('issue', 'list', '--state', 'open', '--limit', '100', '--json', 'number,title').find((i) => i.title === TITLE);

  if (!behind) {
    if (open) sh('gh', ['issue', 'close', String(open.number), '--comment', `The server is up to date again (\`${live.commit}\`).`]);
    return log(`Up to date (${live.commit}).${open ? ` Closed issue ${open.number}.` : ''}`);
  }
  if (open) return log(`Still behind. Issue ${open.number} is open.`);

  const [sha, subject] = sh('git', ['log', '-1', '--format=%h%n%s', '--', 'backend']).split('\n');
  const tests = json('run', 'list', '--workflow', 'ci.yml', '--commit', sh('git', ['rev-parse', sha]), '--limit', '1', '--json', 'conclusion')[0]?.conclusion;
  const body = [
    'The live server is older than the code on GitHub, so the newest server changes do not work yet.',
    '',
    `- Live server: ${live.commit ? `\`${live.commit}\`` : 'an older version'}`,
    `- Newest server change: \`${sha}\` ${subject}`,
    `- GitHub tests for that change: ${tests === 'success' ? 'passed' : tests || 'not found'}`,
    '',
    '**To fix it:** in Render, open **meetmemo-api**, then **Manual Deploy** > **Deploy latest commit**.',
    '',
    'Render skips a push whose tests failed, and a push that changes nothing in `backend/`. If the deploy fails, its log in Render says why. This issue closes by itself within about an hour of the new version being live.',
  ].join('\n');
  const create = ['issue', 'create', '--title', TITLE, '--body', body];
  let author = null;
  try { author = json('api', `repos/{owner}/{repo}/commits/${sha}`)?.author?.login; } catch { /* unknown author */ }
  const people = [...new Set([owner, author].filter(Boolean))];
  try { return log(sh('gh', [...create, ...people.flatMap((p) => ['--assignee', p])])); }
  catch { return log(sh('gh', create)); } // someone who cannot be assigned
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await check();
