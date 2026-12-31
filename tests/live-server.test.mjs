// F42: the hourly check that warns when the live server is behind (the real .github/scripts/live-server.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './harness.mjs';
import { check, TITLE } from '../.github/scripts/live-server.mjs';

const NOW = Date.parse('2026-12-31T20:00:00Z');

async function look({ live, issues = [], pushed = '2026-12-31T18:00:00Z', tests = 'success', author = 'dev', assignable = true, trees = { HEAD: 'new', aaaaaaa: 'old', bbbbbbb: 'new' } }) {
  const did = [];
  const sh = (cmd, args) => {
    const line = `${cmd} ${args.slice(0, 2).join(' ')}`;
    if (line === 'gh run list') return JSON.stringify(args.includes('--commit') ? [{ conclusion: tests }] : [{ createdAt: pushed }]);
    if (line === 'gh issue list') return JSON.stringify(issues);
    if (cmd === 'gh' && args[0] === 'api') return JSON.stringify({ author: { login: author } });
    if (cmd === 'git' && args[0] === 'log') return 'ccccccc\nCosts: a new server route';
    if (cmd === 'git') {
      if (!args[1].includes(':')) return 'c'.repeat(40);
      const tree = trees[args[1].split(':')[0]];
      if (!tree) throw new Error('unknown revision');
      return tree;
    }
    if (line === 'gh issue create' && args.includes('--assignee') && !assignable) throw new Error('not assignable');
    did.push(args);
    return 'done';
  };
  const fetchImpl = async () => { if (live === 'down') throw new TypeError('fetch failed'); return Response.json({ ok: true, commit: live }); };
  await check({ sh, fetchImpl, now: NOW, owner: 'owner', log() {} });
  return did;
}

test('LIVE-01: a server that is behind opens one issue for the owner and the author; it closes once the server is up to date', async () => {
  const [made, ...more] = await look({ live: 'aaaaaaa', tests: 'failure' });
  assert.deepEqual(more, []);
  assert.deepEqual(made.slice(0, 4), ['issue', 'create', '--title', TITLE]);
  const body = made[made.indexOf('--body') + 1];
  assert.match(body, /Live server: `aaaaaaa`/);
  assert.match(body, /Newest server change: `ccccccc` Costs: a new server route/);
  assert.match(body, /GitHub tests for that change: failure/);
  assert.match(body, /Deploy latest commit/);
  assert.deepEqual(made.slice(-4), ['--assignee', 'owner', '--assignee', 'dev']);
  assert.equal((await look({ live: undefined, assignable: false }))[0].includes('--assignee'), false, 'a server from before the version mark; nobody can be assigned');
  assert.equal((await look({ live: 'fffffff' })).length, 1, 'a commit that is not on main');
  assert.deepEqual(await look({ live: 'aaaaaaa', issues: [{ number: 4, title: TITLE }] }), [], 'one issue, no reminders');
  const [closed] = await look({ live: 'bbbbbbb', issues: [{ number: 3, title: 'Other' }, { number: 4, title: TITLE }] });
  assert.deepEqual(closed.slice(0, 3), ['issue', 'close', '4']);
});

test('LIVE-02: it says nothing when the server is up to date, right after a push, or when nobody answers', async () => {
  assert.deepEqual(await look({ live: 'bbbbbbb' }), []);
  assert.deepEqual(await look({ live: 'aaaaaaa', pushed: '2026-12-31T19:45:00Z' }), []);
  assert.deepEqual(await look({ live: 'down' }), []);
});

test('LIVE-03: the check can never hold up a deploy: not on push, and always green', () => {
  const y = read('.github/workflows/live-server.yml');
  const on = y.slice(y.indexOf('\non:'), y.indexOf('\npermissions:'));
  assert.doesNotMatch(on, /push|pull_request|workflow_run/);
  assert.equal(y.match(/^ {6}- /gm).length, y.match(/continue-on-error: true/g).length);
});
