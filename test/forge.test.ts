import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ExecResult, Runner } from '../src/core/exec.js';
import { readChangeRequest } from '../src/repo/forge.js';
import { remoteHost } from '../src/repo/git.js';
import { describePrError } from '../src/repo/pr.js';
import { ROOT } from './helpers.js';

const fixture = (name: string): string => readFileSync(join(ROOT, 'test', 'fixtures', name), 'utf8');
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
const missing = (program: string): ExecResult => ({ code: null, stdout: '', stderr: '', error: { code: 'ENOENT', message: `spawn ${program} ENOENT`, timedOut: false } });
const GH_NOT_GITHUB = { code: 1, stdout: '', stderr: 'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`' };
const GLAB_UNKNOWN_HOST = { code: 1, stdout: JSON.stringify({ error: { message: 'none of the git remotes configured for this repository point to a known GitLab host. Please use `glab auth login`' } }), stderr: '' };

/** origin's URL (or no origin), and what gh and glab answer. glab answers `mr list` with `glab`, the rest from fixtures. */
function fakeForges(opts: { origin?: string; git?: ExecResult; gh: ExecResult; glab: ExecResult }): Runner & { programs: string[] } {
  const programs: string[] = [];
  const runner = (async (program: string, args: readonly string[]) => {
    programs.push(program);
    if (program === 'git') return opts.git ?? (opts.origin ? ok(`${opts.origin}\n`) : { code: 2, stdout: '', stderr: "error: No such remote 'origin'" });
    if (program === 'gh') return opts.gh;
    if (args[1] === 'list') return opts.glab;
    if (args[1] === 'view') return ok(fixture('gitlab-mr.json'));
    return ok(fixture('gitlab-jobs.json'));
  }) as Runner & { programs: string[] };
  runner.programs = programs;
  return runner;
}

const GH_PR = ok(fixture('pr-mixed-checks.json'));
const GLAB_MR = ok('[{"iid":17}]');

describe('forge', () => {
  it('reads the host of every remote URL shape', () => {
    assert.equal(remoteHost('https://github.com/a/b.git'), 'github.com');
    assert.equal(remoteHost('https://user:token@GitLab.Example.com/a/b.git\n'), 'gitlab.example.com');
    assert.equal(remoteHost('ssh://git@code.example.digital:2222/a/b.git'), 'code.example.digital');
    assert.equal(remoteHost('git@gitlab.com:group/sub/repo.git'), 'gitlab.com');
    assert.equal(remoteHost('host:repo.git'), 'host');
    assert.equal(remoteHost('/srv/git/repo.git'), undefined);
    assert.equal(remoteHost('../remote.git'), undefined);
    assert.equal(remoteHost('file:///srv/git/repo.git'), undefined);
    assert.equal(remoteHost('git@[2001:db8::1]:team/app.git'), '[2001:db8::1]');
    assert.equal(remoteHost('https://gitlab.example.com:8443/a.git'), 'gitlab.example.com');
    // The host ends up in a command line the user may paste: anything no hostname has is refused.
    assert.equal(remoteHost('evil;touch$IFS/tmp/x:repo.git'), undefined);
    assert.equal(remoteHost('a$(id)b:repo.git'), undefined);
  });

  it('falls back to glab when gh is installed but logged out, as it checks its login before the host', async () => {
    const loggedOut = { code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' };
    const pr = await readChangeRequest('/repo', 'feat/x', fakeForges({ origin: 'https://code.example.digital/a.git', gh: loggedOut, glab: GLAB_MR }));
    assert.ok(pr.ok);
    assert.equal(pr.data.forge, 'gitlab');
  });

  it('tries gh after glab for a host named gitlab that glab does not know', async () => {
    const runner = fakeForges({ origin: 'https://gitlab-mirror.example.com/a/b.git', gh: GH_PR, glab: GLAB_UNKNOWN_HOST });
    const pr = await readChangeRequest('/repo', 'feat/x', runner);
    assert.ok(pr.ok);
    assert.equal(pr.data.forge, 'github');
    assert.deepEqual(runner.programs, ['git', 'glab', 'gh']);
  });

  it('names the host when a host named gitlab is unknown to both', async () => {
    const pr = await readChangeRequest('/repo', 'feat/x', fakeForges({ origin: 'https://gitlab.internal/a.git', gh: GH_NOT_GITHUB, glab: GLAB_UNKNOWN_HOST }));
    assert.ok(!pr.ok);
    assert.deepEqual(pr.error, { kind: 'not-github', host: 'gitlab.internal' });
  });

  it('turns a failing origin read into a PR error instead of throwing', async () => {
    const timeout: ExecResult = { code: null, stdout: '', stderr: '', error: { message: 'git timed out after 10000 ms', timedOut: true } };
    for (const git of [timeout, { code: 128, stdout: '', stderr: 'fatal: bad config line 3 in file .git/config' }]) {
      const runner = fakeForges({ git, gh: GH_PR, glab: GLAB_MR });
      const pr = await readChangeRequest('/repo', 'feat/x', runner);
      assert.ok(!pr.ok);
      assert.equal(pr.error.kind, 'other');
      assert.match(describePrError(pr.error), /^cannot read the origin remote: /);
      assert.deepEqual(runner.programs, ['git']);
    }
  });

  it('asks glab first for a host named gitlab', async () => {
    const runner = fakeForges({ origin: 'git@gitlab.example.com:team/app.git', gh: GH_PR, glab: GLAB_MR });
    const pr = await readChangeRequest('/repo', 'feat/x', runner);
    assert.ok(pr.ok);
    assert.equal(pr.data.forge, 'gitlab');
    assert.ok(!runner.programs.includes('gh'));
  });

  it('asks only gh for github.com, even when gh knows no such host', async () => {
    const runner = fakeForges({ origin: 'https://github.com/a/b.git', gh: GH_NOT_GITHUB, glab: GLAB_MR });
    const pr = await readChangeRequest('/repo', 'feat/x', runner);
    assert.ok(!pr.ok);
    assert.equal(pr.error.kind, 'not-github');
    assert.ok(!runner.programs.includes('glab'));
  });

  it('falls back to glab for another host that gh does not know', async () => {
    const runner = fakeForges({ origin: 'https://code.example.digital/team/app.git', gh: GH_NOT_GITHUB, glab: GLAB_MR });
    const pr = await readChangeRequest('/repo', 'feat/x', runner);
    assert.ok(pr.ok);
    assert.equal(pr.data.forge, 'gitlab');
    assert.equal(pr.data.number, 17);
  });

  it('falls back to glab when gh is not installed', async () => {
    const pr = await readChangeRequest('/repo', 'feat/x', fakeForges({ origin: 'https://code.example.digital/a.git', gh: missing('gh'), glab: GLAB_MR }));
    assert.ok(pr.ok);
    assert.equal(pr.data.forge, 'gitlab');
  });

  it('keeps a GitHub Enterprise answer without asking glab', async () => {
    const noPr = { code: 1, stdout: '', stderr: 'no pull requests found for branch "feat/x"' };
    for (const gh of [GH_PR, noPr]) {
      const runner = fakeForges({ origin: 'https://ghe.example.com/a/b.git', gh, glab: GLAB_MR });
      const pr = await readChangeRequest('/repo', 'feat/x', runner);
      assert.ok(!runner.programs.includes('glab'));
      assert.equal(pr.ok ? pr.data.forge : pr.error.kind, pr.ok ? 'github' : 'no-pr');
    }
  });

  it('names the host when neither gh nor glab knows it', async () => {
    const pr = await readChangeRequest('/repo', 'feat/x', fakeForges({ origin: 'https://git.example.org/a.git', gh: GH_NOT_GITHUB, glab: GLAB_UNKNOWN_HOST }));
    assert.ok(!pr.ok);
    assert.deepEqual(pr.error, { kind: 'not-github', host: 'git.example.org' });
    assert.match(describePrError(pr.error), /^git\.example\.org: unknown to gh and glab \(glab auth login --hostname git\.example\.org\)$/);
  });

  it("keeps gh's error when glab is missing too", async () => {
    const pr = await readChangeRequest('/repo', 'feat/x', fakeForges({ gh: missing('gh'), glab: missing('glab') }));
    assert.ok(!pr.ok);
    assert.equal(pr.error.kind, 'gh-missing');
  });

  it('reads no remote on a detached HEAD', async () => {
    const runner = fakeForges({ origin: 'https://gitlab.com/a/b.git', gh: GH_PR, glab: GLAB_MR });
    const pr = await readChangeRequest('/repo', undefined, runner);
    assert.ok(!pr.ok);
    assert.deepEqual(runner.programs, []);
  });
});
