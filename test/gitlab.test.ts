import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ExecResult, Runner } from '../src/core/exec.js';
import { classifyGlabFailure, JOBS_PER_PAGE, parseMr, parseNdjson, pickOpenMr, readMr, summarizeJobs } from '../src/repo/gitlab.js';
import { describePrError, prLabel } from '../src/repo/pr.js';
import { ROOT } from './helpers.js';

const fixture = (name: string): string => readFileSync(join(ROOT, 'test', 'fixtures', name), 'utf8');
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
/** The jobs fixture as `glab api --paginate --output ndjson` prints it: one job per line. */
const ndjson = (jobs: unknown[]): string => jobs.map((j) => JSON.stringify(j)).join('\n') + '\n';
const JOBS = JSON.parse(fixture('gitlab-jobs.json')) as Array<Record<string, unknown>>;
/** glab with `--output json` prints its error as JSON on stdout and a boxed copy on stderr. */
const glabError = (message: string): ExecResult => ({
  code: 1,
  stdout: JSON.stringify({ error: { message } }),
  stderr: `\n   ERROR  \n\n  ${message}.\n`,
});

type Call = { program: string; args: readonly string[] };

/** A fake glab that answers by subcommand: `mr list`, `mr view`, `api`. Records every call. */
function fakeGlab(answers: { list?: ExecResult; view?: ExecResult; api?: ExecResult }): Runner & { calls: Call[] } {
  const calls: Call[] = [];
  const runner = (async (program: string, args: readonly string[]) => {
    calls.push({ program, args });
    const answer = args[0] === 'api' ? answers.api : args[1] === 'list' ? answers.list : answers.view;
    return answer ?? { code: 1, stdout: '', stderr: `unexpected call: ${program} ${args.join(' ')}` };
  }) as Runner & { calls: Call[] };
  runner.calls = calls;
  return runner;
}

const fullFlow = () => fakeGlab({ list: ok(fixture('gitlab-mr-list.json')), view: ok(fixture('gitlab-mr.json')), api: ok(ndjson(JOBS)) });
const withMr = (extra: Record<string, unknown>) => ok(JSON.stringify({ ...(JSON.parse(fixture('gitlab-mr.json')) as Record<string, unknown>), ...extra }));

describe('GitLab merge request', () => {
  it('compares the source branch head, even when the pipeline runs on a synthetic merge', () => {
    const sha = 'b'.repeat(40);
    const head_pipeline = { id: 1, project_id: 2, sha: 'c'.repeat(40) };
    assert.equal(parseMr(withMr({ sha, head_pipeline }).stdout).pr.headSha, sha);
    assert.equal(parseMr(withMr({ sha: null, head_pipeline }).stdout).pr.headSha, undefined);
  });

  it('reads the newest open MR of the branch and counts its pipeline jobs as checks', async () => {
    const runner = fullFlow();
    const pr = await readMr('/repo', 'feat/x', runner);
    assert.deepEqual(
      runner.calls.map((c) => [c.program, ...c.args]),
      [
        ['glab', 'mr', 'list', '--source-branch', 'feat/x', '--per-page', '20', '--output', 'json'],
        ['glab', 'mr', 'view', '17', '--output', 'json'],
        // The MR's own host, every page, and the pipeline's own project (9001), not the MR's (4242): a fork's MR runs there.
        ['glab', 'api', '--hostname', 'gitlab.example.com', '--paginate', '--output', 'ndjson', `projects/9001/pipelines/3183648764/jobs?per_page=${JOBS_PER_PAGE}`],
      ],
    );
    assert.ok(pr.ok);
    assert.equal(pr.data.forge, 'gitlab');
    assert.equal(pr.data.number, 17);
    assert.equal(pr.data.state, 'OPEN');
    assert.equal(pr.data.isDraft, false);
    assert.equal(pr.data.url, 'https://gitlab.example.com/team/app/-/merge_requests/17');
    // success, skipped, optional manual, failed but allowed | failed, canceled | running, created
    assert.deepEqual(pr.data.checks, { pass: 4, fail: 2, pending: 2, failing: ['test:e2e', 'build:docker'] });
    assert.equal(pr.data.checksError, undefined);
    assert.deepEqual(prLabel(pr.data), { kind: 'MR', ref: '!17' });
  });

  it('says no MR when the branch has no open one, after one call', async () => {
    const runner = fakeGlab({ list: ok('[]') });
    const pr = await readMr('/repo', 'develop', runner);
    assert.equal(runner.calls.length, 1);
    assert.ok(!pr.ok);
    assert.deepEqual(pr.error, { kind: 'no-pr', branch: 'develop' });
    assert.equal(describePrError(pr.error), 'no pull request for develop');
  });

  it('picks the newest open MR whatever the order, preferring one from the project itself over a fork', () => {
    assert.equal(pickOpenMr('[{"iid":9},{"iid":17},{"iid":3}]'), 17);
    // A fork's MR with a branch of the same name (source 77) is newer, but the checkout is of the project (5).
    const forks = [
      { iid: 30, source_project_id: 77, target_project_id: 5 },
      { iid: 12, source_project_id: 5, target_project_id: 5 },
    ];
    assert.equal(pickOpenMr(JSON.stringify(forks)), 12);
    assert.equal(pickOpenMr(JSON.stringify([forks[0]])), 30);
    assert.equal(pickOpenMr('[]'), undefined);
    assert.throws(() => pickOpenMr('{"error":{}}'), /unexpected output/);
  });

  it('reads an MR with no pipeline without asking for jobs', async () => {
    const runner = fakeGlab({ list: ok('[{"iid":17}]'), view: withMr({ head_pipeline: null }) });
    const pr = await readMr('/repo', 'feat/x', runner);
    assert.equal(runner.calls.length, 2);
    assert.ok(pr.ok);
    assert.deepEqual(pr.data.checks, { pass: 0, fail: 0, pending: 0, failing: [] });
    assert.equal(pr.data.checksError, undefined);
  });

  it('says the checks are unknown, never "no checks", when the jobs or the pipeline are unreadable', async () => {
    const cases: Array<[string, ExecResult, ExecResult | undefined]> = [
      ['a pipeline with no id', withMr({ head_pipeline: { status: 'running' } }), undefined],
      ['jobs that are not a list', ok(fixture('gitlab-mr.json')), ok('null\n')],
      ['a job with no status', ok(fixture('gitlab-mr.json')), ok('{"name":"x"}\n')],
      ['jobs that are not JSON', ok(fixture('gitlab-mr.json')), ok('<html>\n')],
    ];
    for (const [name, view, api] of cases) {
      const pr = await readMr('/repo', 'feat/x', fakeGlab({ list: ok('[{"iid":17}]'), view, ...(api ? { api } : {}) }));
      assert.ok(pr.ok, name);
      assert.match(pr.data.checksError ?? '', /^cannot read the pipeline jobs: /, name);
    }
  });

  it('reads every page, and an empty page printed as a list', () => {
    assert.deepEqual(parseNdjson('{"a":1}\n\n{"a":2}\n[]\n'), [{ a: 1 }, { a: 2 }]);
  });

  it('reads review and conflicts from the merge status, never guessing while GitLab checks', () => {
    const base = JSON.parse(fixture('gitlab-mr.json')) as Record<string, unknown>;
    const parse = (extra: Record<string, unknown>) => parseMr(JSON.stringify({ ...base, ...extra })).pr;
    // The fixture: not_approved, no conflicts.
    assert.equal(parse({}).review, 'review-required');
    assert.equal(parse({}).conflicts, false);
    assert.equal(parse({ detailed_merge_status: 'requested_changes' }).review, 'changes-requested');
    assert.equal(parse({ detailed_merge_status: 'mergeable' }).review, undefined);
    assert.equal(parse({ detailed_merge_status: 'conflict', has_conflicts: false }).conflicts, true);
    assert.equal(parse({ has_conflicts: true, detailed_merge_status: 'mergeable' }).conflicts, true);
    assert.equal('conflicts' in parse({ detailed_merge_status: 'checking', has_conflicts: false }), false);
    // has_conflicts is also set for a missing or empty source branch.
    assert.equal('conflicts' in parse({ detailed_merge_status: 'commits_status', has_conflicts: true }), false);
    // The deprecated merge_status, when glab passes it on, says a recheck runs.
    assert.equal('conflicts' in parse({ detailed_merge_status: 'ci_must_pass', merge_status: 'cannot_be_merged_recheck', has_conflicts: false }), false);
    assert.equal(parse({ detailed_merge_status: 'ci_must_pass', merge_status: 'can_be_merged', has_conflicts: false }).conflicts, false);
  });

  it('counts a required manual job as pending: it blocks the pipeline until someone starts it', () => {
    assert.deepEqual(summarizeJobs([{ name: 'approve', status: 'manual', allow_failure: false }]), { pass: 0, fail: 0, pending: 1, failing: [] });
    assert.deepEqual(summarizeJobs([{ name: 'deploy', status: 'manual', allow_failure: true }]).pass, 1);
    assert.deepEqual(summarizeJobs([]), { pass: 0, fail: 0, pending: 0, failing: [] });
  });

  it('keeps the MR and says why when its jobs cannot be read', async () => {
    const runner = fakeGlab({ list: ok('[{"iid":17}]'), view: ok(fixture('gitlab-mr.json')), api: glabError('GET https://gitlab.example.com/api/v4/projects/9001/pipelines/1/jobs: 403 Forbidden') });
    const pr = await readMr('/repo', 'feat/x', runner);
    assert.ok(pr.ok);
    assert.equal(pr.data.number, 17);
    assert.match(pr.data.checksError ?? '', /^cannot read the pipeline jobs: .*403 Forbidden/);
  });

  it('maps states and drafts', () => {
    const base = JSON.parse(fixture('gitlab-mr.json')) as Record<string, unknown>;
    const parse = (extra: Record<string, unknown>) => parseMr(JSON.stringify({ ...base, ...extra })).pr;
    assert.equal(parse({ state: 'merged' }).state, 'MERGED');
    assert.equal(parse({ state: 'closed' }).state, 'CLOSED');
    // An unexpected state from a self-hosted instance is not shown as is.
    assert.equal(parse({ state: 'weird\x1b[31m' }).state, 'UNKNOWN');
    assert.equal(parse({ draft: true }).isDraft, true);
    // Older GitLab only sets work_in_progress.
    assert.equal(parse({ draft: undefined, work_in_progress: true }).isDraft, true);
    assert.throws(() => parseMr('{"title":"no iid"}'), /unexpected output from glab mr view/);
  });

  it('refuses a job list that is not one', () => {
    assert.throws(() => summarizeJobs(null), /not a list of jobs/);
  });

  // Messages below are what glab 1.136 prints (LC_ALL=C).
  const cases: Array<[string, ExecResult, string]> = [
    ['glab not installed', { code: null, stdout: '', stderr: '', error: { code: 'ENOENT', message: 'spawn glab ENOENT', timedOut: false } }, 'glab-missing'],
    [
      'a host glab does not know (its message mentions glab auth login too)',
      glabError('none of the git remotes configured for this repository point to a known GitLab host. Please use `glab auth login` to authenticate and configure a new host for glab.\n\nConfigured remotes: github.com'),
      'not-github',
    ],
    ['no remote', glabError('no git remotes found'), 'not-github'],
    ['a rejected token', glabError('GET https://gitlab.example.com/api/v4/projects/team%2Fapp/merge_requests: 401 {message: 401 Unauthorized}'), 'glab-unauthenticated'],
    ['an unknown error', glabError('GET https://gitlab.example.com/api/v4/projects: 500 Internal Server Error\nmore'), 'other'],
    ['a forbidden call whose URL has a 401 in it', glabError('GET https://gitlab.example.com/api/v4/projects/401/merge_requests: 403 {message: 403 Forbidden}'), 'other'],
    ['a timeout', { code: null, stdout: '', stderr: '', error: { message: 'glab timed out after 20000 ms', timedOut: true } }, 'other'],
  ];
  for (const [name, result, kind] of cases) {
    it(`tells apart ${name}`, async () => {
      const pr = await readMr('/repo', 'feat/x', fakeGlab({ list: result }));
      assert.ok(!pr.ok);
      assert.equal(pr.error.kind, kind);
    });
  }

  it('shows the first line of an unknown error, from stderr when stdout has no JSON', () => {
    const err = classifyGlabFailure({ code: 1, stdout: '', stderr: '\n   ERROR  \n\n  something broke.\n' });
    assert.deepEqual(err, { kind: 'other', message: 'something broke.' });
    assert.equal(describePrError({ kind: 'glab-unauthenticated' }), 'glab is not logged in (glab auth login)');
  });

  it('does not ask glab on a detached HEAD', async () => {
    const runner = fullFlow();
    const pr = await readMr('/repo', undefined, runner);
    assert.equal(runner.calls.length, 0);
    assert.ok(!pr.ok);
  });

  it('reports unexpected JSON as an error instead of throwing', async () => {
    const pr = await readMr('/repo', 'feat/x', fakeGlab({ list: ok('{"oops":') }));
    assert.ok(!pr.ok);
    assert.equal(pr.error.kind, 'other');
  });
});
