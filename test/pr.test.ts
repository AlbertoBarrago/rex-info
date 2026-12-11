import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ExecResult, Runner } from '../src/exec.js';
import { describePrError, parsePr, pickHeadPr, PR_FIELDS, readPr, summarizeChecks } from '../src/pr.js';
import { ROOT } from './helpers.js';

const fixture = (name: string): string => readFileSync(join(ROOT, 'test', 'fixtures', name), 'utf8');

/** A runner that answers every call with `result` and records the calls. */
function fake(result: ExecResult): Runner & { calls: Array<{ program: string; args: readonly string[] }> } {
  const calls: Array<{ program: string; args: readonly string[] }> = [];
  const runner = (async (program: string, args: readonly string[]) => {
    calls.push({ program, args });
    return result;
  }) as Runner & { calls: typeof calls };
  runner.calls = calls;
  return runner;
}

const failure = (stderr: string, code = 1): ExecResult => ({ code, stdout: '', stderr });

describe('pull request', () => {
  it('reads the PR and sums its checks into pass, fail and pending', async () => {
    const runner = fake({ code: 0, stdout: fixture('pr-mixed-checks.json'), stderr: '' });
    const pr = await readPr('/repo', 'feat/x', runner);
    // The branch from the git snapshot is named, so gh cannot answer for a branch checked out since.
    assert.deepEqual(runner.calls, [{ program: 'gh', args: ['pr', 'view', 'feat/x', '--json', PR_FIELDS] }]);
    assert.ok(pr.ok);
    assert.equal(pr.data.number, 42);
    assert.equal(pr.data.state, 'OPEN');
    assert.equal(pr.data.isDraft, false);
    assert.equal(pr.data.url, 'https://github.com/example/repo/pull/42');
    // SUCCESS, SKIPPED, license SUCCESS | FAILURE, CANCELLED, ERROR | IN_PROGRESS, PENDING
    assert.deepEqual(pr.data.checks, { pass: 3, fail: 3, pending: 2, failing: ['test (macos-latest)', 'lint', 'coverage'] });
  });

  it('reads a draft with no checks', () => {
    const pr = parsePr(fixture('pr-draft-no-checks.json'));
    assert.equal(pr.isDraft, true);
    assert.deepEqual(pr.checks, { pass: 0, fail: 0, pending: 0, failing: [] });
  });

  it('counts unknown or missing rollups as nothing, and unfinished results as pending', () => {
    assert.deepEqual(summarizeChecks(null), { pass: 0, fail: 0, pending: 0, failing: [] });
    assert.deepEqual(summarizeChecks([{ name: 'x', status: 'QUEUED' }, { name: 'y', status: 'COMPLETED', conclusion: 'STALE' }]).pending, 2);
  });

  // stderr texts below are what gh 2.x prints (LC_ALL=C).
  const cases: Array<[string, ExecResult, string]> = [
    ['gh not installed', { code: null, stdout: '', stderr: '', error: { code: 'ENOENT', message: 'spawn gh ENOENT', timedOut: false } }, 'gh-missing'],
    ['not logged in', failure('To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.', 4), 'gh-unauthenticated'],
    ['no PR for the branch', failure('no pull requests found for branch "feat/x"'), 'no-pr'],
    ['no remote', failure('no git remotes found'), 'not-github'],
    [
      'a non-GitHub remote (its message mentions gh auth login too)',
      failure('none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`'),
      'not-github',
    ],
    ['an unknown error', failure('GraphQL: Something went wrong (repository)\nmore'), 'other'],
    ['a timeout', { code: null, stdout: '', stderr: '', error: { message: 'gh timed out after 20000 ms', timedOut: true } }, 'other'],
  ];
  for (const [name, result, kind] of cases) {
    it(`tells apart ${name}`, async () => {
      const pr = await readPr('/repo', 'feat/x', fake(result));
      assert.equal(pr.ok, false);
      if (!pr.ok) assert.equal(pr.error.kind, kind);
    });
  }

  it('shows the first line of an unknown error, and names the branch with no PR', async () => {
    const other = await readPr('/repo', 'feat/x', fake(failure('GraphQL: Something went wrong (repository)\nmore')));
    assert.ok(!other.ok);
    assert.equal(describePrError(other.error), 'GraphQL: Something went wrong (repository)');
    const none = await readPr('/repo', 'feat/x', fake(failure('no pull requests found for branch "feat/x"')));
    assert.ok(!none.ok);
    assert.equal(describePrError(none.error), 'no pull request for feat/x');
  });

  it('reports unexpected JSON as an error instead of throwing', async () => {
    const pr = await readPr('/repo', 'feat/x', fake({ code: 0, stdout: '{"oops":', stderr: '' }));
    assert.ok(!pr.ok);
    assert.equal(pr.error.kind, 'other');
  });

  it('looks up a branch named like a PR number by head, never as that PR', async () => {
    const pr42 = JSON.parse(fixture('pr-mixed-checks.json')) as Record<string, unknown>;
    for (const branch of ['42', '#42']) {
      const runner = fake({ code: 0, stdout: JSON.stringify([{ ...pr42, number: 7 }]), stderr: '' });
      const pr = await readPr('/repo', branch, runner);
      assert.deepEqual(runner.calls, [{ program: 'gh', args: ['pr', 'list', `--head=${branch}`, '--state', 'all', '--limit', '20', '--json', PR_FIELDS] }]);
      assert.ok(pr.ok);
      assert.equal(pr.data.number, 7);
    }
    const none = await readPr('/repo', '42', fake({ code: 0, stdout: '[]', stderr: '' }));
    assert.ok(!none.ok);
    assert.deepEqual(none.error, { kind: 'no-pr', branch: '42' });
  });

  it('picks the open PR of a head before a newer merged one, as gh pr view does', () => {
    const list = [
      { number: 9, state: 'MERGED' },
      { number: 5, state: 'OPEN' },
    ];
    assert.equal((JSON.parse(pickHeadPr(JSON.stringify(list))!) as { number: number }).number, 5);
    assert.equal((JSON.parse(pickHeadPr(JSON.stringify([list[0]]))!) as { number: number }).number, 9);
    assert.throws(() => pickHeadPr('{}'), /unexpected output/);
  });

  it('keeps the plain view for names that only contain digits', async () => {
    const runner = fake({ code: 0, stdout: fixture('pr-mixed-checks.json'), stderr: '' });
    await readPr('/repo', 'fix-42', runner);
    assert.equal(runner.calls[0]?.args[1], 'view');
  });

  it('does not ask gh on a detached HEAD', async () => {
    const runner = fake({ code: 0, stdout: fixture('pr-mixed-checks.json'), stderr: '' });
    const pr = await readPr('/repo', undefined, runner);
    assert.equal(runner.calls.length, 0);
    assert.ok(!pr.ok);
    assert.equal(describePrError(pr.error), 'detached HEAD: no branch to look up');
  });
});
