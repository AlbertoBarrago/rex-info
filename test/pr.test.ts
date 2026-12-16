import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ExecResult, Runner } from '../src/core/exec.js';
import { describePrError, parsePr, pickHeadPr, PR_FIELDS, prHeadMismatch, readPr, summarizeChecks } from '../src/repo/pr.js';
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
  it('warns only when an open PR and the local checkout have distinct known revisions', () => {
    assert.ok(PR_FIELDS.split(',').includes('headRefOid'));
    const sha = 'a'.repeat(40);
    const parse = (headRefOid: unknown) => parsePr(JSON.stringify({ number: 42, state: 'OPEN', headRefOid }));
    const pr = parse(sha);
    assert.equal(pr.headSha, sha);
    assert.equal(prHeadMismatch(pr, sha), false);
    assert.equal(prHeadMismatch(pr, sha.slice(0, -1) + 'b'), true);
    assert.equal(prHeadMismatch(pr, undefined), false);
    assert.equal(prHeadMismatch({ ...pr, state: 'MERGED' }, 'b'.repeat(40)), false);
    for (const invalid of [undefined, null, 123, 'bad', 'x'.repeat(40)]) {
      assert.equal(parse(invalid).headSha, undefined);
      assert.equal(prHeadMismatch(parse(invalid), sha), false);
    }
  });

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

  it('reads the review decision and conflicts, and leaves them out when gh does not know', () => {
    const base = JSON.parse(fixture('pr-mixed-checks.json')) as Record<string, unknown>;
    const parse = (extra: Record<string, unknown>) => parsePr(JSON.stringify({ ...base, ...extra }));
    assert.equal(parse({ reviewDecision: 'APPROVED' }).review, 'approved');
    assert.equal(parse({ reviewDecision: 'CHANGES_REQUESTED' }).review, 'changes-requested');
    assert.equal(parse({ reviewDecision: 'REVIEW_REQUIRED' }).review, 'review-required');
    // An empty decision means no review is required.
    assert.equal(parse({ reviewDecision: '' }).review, undefined);
    assert.equal(parse({ mergeable: 'CONFLICTING' }).conflicts, true);
    assert.equal(parse({ mergeable: 'MERGEABLE' }).conflicts, false);
    // UNKNOWN while GitHub computes it: no answer, not "no conflicts".
    assert.equal('conflicts' in parse({ mergeable: 'UNKNOWN' }), false);
    assert.match(PR_FIELDS, /reviewDecision/);
    assert.match(PR_FIELDS, /mergeable/);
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

  it('looks up a branch named like a PR number by head, never as that PR, then reads that PR by number', async () => {
    for (const branch of ['42', '#42', '+42', '#-42']) {
      const calls: Array<readonly string[]> = [];
      const runner: Runner = async (_program, args) => {
        calls.push(args);
        return args[1] === 'list'
          ? { code: 0, stdout: JSON.stringify([{ number: 7, state: 'OPEN', isCrossRepository: false }]), stderr: '' }
          : { code: 0, stdout: fixture('pr-mixed-checks.json'), stderr: '' };
      };
      const pr = await readPr('/repo', branch, runner);
      assert.deepEqual(calls, [
        ['pr', 'list', `--head=${branch}`, '--state', 'all', '--limit', '50', '--json', 'number,state,isCrossRepository'],
        // By number: gh pr view pages through every check, gh pr list does not.
        ['pr', 'view', '7', '--json', PR_FIELDS],
      ]);
      assert.ok(pr.ok, branch);
    }
    const none = await readPr('/repo', '42', fake({ code: 0, stdout: '[]', stderr: '' }));
    assert.ok(!none.ok);
    assert.deepEqual(none.error, { kind: 'no-pr', branch: '42' });
  });

  it("picks an open PR before a newer merged one, and this repository's before a fork's", () => {
    assert.equal(pickHeadPr(JSON.stringify([{ number: 9, state: 'MERGED' }, { number: 5, state: 'OPEN' }])), 5);
    assert.equal(pickHeadPr(JSON.stringify([{ number: 9, state: 'MERGED' }])), 9);
    const forks = [
      { number: 12, state: 'OPEN', isCrossRepository: true },
      { number: 8, state: 'OPEN', isCrossRepository: false },
    ];
    assert.equal(pickHeadPr(JSON.stringify(forks)), 8);
    assert.equal(pickHeadPr(JSON.stringify([forks[0]])), 12);
    assert.equal(pickHeadPr('[]'), undefined);
    assert.throws(() => pickHeadPr('{}'), /unexpected output/);
  });

  it('keeps the plain view for names with letters around their digits', async () => {
    for (const branch of ['fix-42', '42a', 'v1.2']) {
      const runner = fake({ code: 0, stdout: fixture('pr-mixed-checks.json'), stderr: '' });
      await readPr('/repo', branch, runner);
      assert.equal(runner.calls[0]?.args[1], 'view', branch);
      assert.equal(runner.calls[0]?.args[2], branch);
    }
  });

  it('does not ask gh on a detached HEAD', async () => {
    const runner = fake({ code: 0, stdout: fixture('pr-mixed-checks.json'), stderr: '' });
    const pr = await readPr('/repo', undefined, runner);
    assert.equal(runner.calls.length, 0);
    assert.ok(!pr.ok);
    assert.equal(describePrError(pr.error), 'detached HEAD: no branch to look up');
  });
});
