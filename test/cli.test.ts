import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { execRunner } from '../src/core/exec.js';
import { formatText } from '../src/report/format.js';
import { snapshot } from '../src/report/snapshot.js';
import { editorArgv, openWithRexNvim, rexNvimUrl, validateTarget } from '../src/open/open.js';
import { commit, git, repo, ROOT, tempDir, write } from './helpers.js';

const CLI = join(ROOT, 'src', 'cli.ts');
// Resolved here: `--import tsx` would be looked up from the child's cwd (a temp repo).
const TSX = import.meta.resolve('tsx');

function cli(args: string[], cwd = tempDir()): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd, encoding: 'utf8', input: '', env: { ...process.env, NO_COLOR: '1' } });
}

describe('status command', () => {
  it('prints the snapshot as JSON with every section', () => {
    const dir = repo({ 'a.txt': '1\n' });
    commit(dir, 'feat: second', { 'a.txt': '1\n2\n' });
    write(dir, { 'a.txt': '1\n2\n3\n', 'b.txt': 'new\n' });
    const r = cli(['status', '-C', dir, '--json', '--no-pr']);
    assert.equal(r.status, 0, r.stderr);
    const json = JSON.parse(r.stdout);
    assert.equal(json.schemaVersion, 1);
    assert.equal(json.dir, dir);
    assert.deepEqual(json.repo, { ok: true, data: { root: dir, gitDir: join(dir, '.git'), commonDir: join(dir, '.git') } });
    assert.equal(json.status.data.branch, 'main');
    assert.deepEqual(
      json.status.data.files.map((f: { path: string; kind: string; added?: number }) => [f.path, f.kind, f.added ?? null]),
      [
        ['a.txt', 'modified', 1],
        ['b.txt', 'untracked', null],
      ],
    );
    assert.equal(json.commits.data.mode, 'recent');
    assert.deepEqual(json.commits.data.commits.map((c: { subject: string }) => c.subject), ['feat: second', 'initial']);
    assert.equal(json.worktrees.data[0].current, true);
    assert.deepEqual(json.pr, { ok: false, error: { kind: 'other', message: 'skipped (--no-pr)' } });
  });

  it('prints plain text with the same data', () => {
    const dir = repo({ 'a.txt': '1\n' });
    write(dir, { 'a.txt': '2\n' });
    const r = cli(['status', '--no-pr'], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^repo {6}/m);
    assert.match(r.stdout, /branch {4}main/);
    assert.match(r.stdout, /M a\.txt {2}\+1 -1 {2}\(unstaged\)/);
    assert.match(r.stdout, /RECENT COMMITS/);
    assert.match(r.stdout, /WORKTREES \(1\)/);
  });

  it('exits 1 outside a repository, still printing why', () => {
    const r = cli(['status', '--json', '--no-pr']);
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stdout).repo.error, /not a git repository/);
  });

  it('rejects a missing directory and unknown options', () => {
    const missing = cli(['status', '-C', join(tempDir(), 'nope')]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /no such directory/);
    assert.equal(cli(['status', '--frobnicate']).status, 64);
    assert.equal(cli(['nope']).status, 64);
  });

  it('prints help and version', () => {
    const help = cli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /rex-info ui/);
    assert.equal(cli([]).status, 64);
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
    assert.equal(cli(['--version']).stdout.trim(), pkg.version);
  });
});

describe('opening files', () => {
  it('accepts a regular file inside the repository and returns its physical path', () => {
    const dir = repo({ 'src/a.ts': 'x\n' });
    assert.equal(validateTarget('src/a.ts', dir), join(dir, 'src/a.ts'));
  });

  it('refuses deleted files, directories, absolute paths and symlinks out of the repository', () => {
    const outside = tempDir({ 'secret.txt': 's\n' });
    const dir = repo({ 'a.ts': 'x\n' });
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'));
    write(dir, { 'newdir/x.txt': 'x\n' });
    assert.throws(() => validateTarget('gone.ts', dir), /not found/);
    assert.throws(() => validateTarget('newdir/', dir), /not a regular file/);
    assert.throws(() => validateTarget(join(outside, 'secret.txt'), dir), /absolute/);
    assert.throws(() => validateTarget('link.txt', dir), /outside the repository/);
    assert.throws(() => validateTarget('../x', dir), /not found|outside/);
  });

  it('builds an unambiguous rex-nvim link and an editor command line without a shell', () => {
    assert.equal(rexNvimUrl('/r/a b/c:1.ts'), 'rex-nvim://open/r/a%20b/c%3A1.ts');
    assert.deepEqual(editorArgv('nvim', '/r/-x.ts'), ['nvim', '--', '/r/-x.ts']);
    assert.deepEqual(editorArgv('code -w', '/r/a.ts'), ['code', '-w', '/r/a.ts']);
  });

  it('never runs a file name through a shell', () => {
    const dir = repo({ 'a.txt': 'x\n' });
    const name = '$(touch pwned); `id`.txt';
    write(dir, { [name]: 'x\n' });
    git(dir, 'add', '-A');
    const log = join(tempDir(), 'args.log');
    const editor = join(tempDir(), 'editor');
    writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`);
    chmodSync(editor, 0o755);
    const r = spawnSync(process.execPath, ['--import', TSX, '-e', `import('${join(ROOT, 'src', 'open', 'open.ts')}').then(m => m.openWithEditor(${JSON.stringify(editor)}, m.validateTarget(${JSON.stringify(name)}, ${JSON.stringify(dir)})))`], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readFileSync(log, 'utf8').split('\n').filter(Boolean), [join(dir, name)]);
    assert.equal(existsSync(join(dir, 'pwned')), false);
  });
});

describe('doctor', () => {
  it('reports node and git, and never fails on optional tools', () => {
    const r = cli(['doctor']);
    assert.match(r.stdout, /^ok {4}node /m);
    assert.match(r.stdout, /git version/);
    // Optional tools only warn; this machine has node and git, so it passes.
    assert.equal(r.status, 0, r.stdout);
  });
});

describe('text output', () => {
  it('says ahead/behind is unknown and shows a line-count failure', async () => {
    const dir = repo({ 'a.txt': '1\n' });
    write(dir, { 'a.txt': '2\n' });
    const info = await snapshot(dir, { pr: false });
    assert.ok(info.status.ok);
    const st = { ...info.status.data, upstream: { name: 'origin/main', ahead: null, behind: null }, countsError: 'bad object x' };
    const out = formatText({ ...info, status: { ok: true, data: st } });
    assert.match(out, /upstream {2}origin\/main {2}ahead\/behind unknown/);
    assert.match(out, /line counts unavailable: bad object x/);
  });

  it('warns about a different local HEAD alongside passing checks', async () => {
    const info = await snapshot(repo({ 'a.txt': '1\n' }), { pr: false });
    const data = { forge: 'github' as const, number: 4, title: 't', state: 'OPEN', url: 'u', isDraft: false, headSha: 'b'.repeat(40), checks: { pass: 1, fail: 0, pending: 0, failing: [] } };
    const out = formatText({ ...info, pr: { ok: true, data } });
    assert.match(out, /local HEAD differs from PR head/);
    assert.match(out, /checks: 1 pass/);
  });

  it('shows the operation in progress, the stash count, and where an open PR stands', async () => {
    const info = await snapshot(repo({ 'a.txt': '1\n' }), { pr: false });
    assert.ok(info.status.ok);
    const st = { ...info.status.data, operation: { kind: 'rebase' as const, step: 3, total: 7 }, stashes: 2 };
    const pr = { forge: 'github' as const, number: 4, title: 't', state: 'OPEN', url: 'u', isDraft: false, checks: { pass: 0, fail: 0, pending: 0, failing: [] }, conflicts: true, review: 'changes-requested' as const };
    const out = formatText({ ...info, status: { ok: true, data: st }, pr: { ok: true, data: pr } });
    assert.match(out, /^state {5}REBASING 3\/7$/m);
    assert.match(out, /^stashes {3}2$/m);
    assert.match(out, /^ {2}conflicts, changes requested$/m);
    const unknown = formatText({ ...info, status: { ok: true, data: { ...st, stashes: null } }, pr: { ok: true, data: { ...pr, state: 'MERGED' } } });
    assert.match(unknown, /^stashes {3}unknown \(git stash list failed\)$/m);
    // A merged PR's review and conflicts say nothing about the branch today.
    assert.doesNotMatch(unknown, /conflicts/);
  });
});

describe('timeouts', () => {
  /** A program that ignores SIGTERM and would run for a minute. */
  function stubborn(): string {
    const bin = join(tempDir(), 'stubborn');
    writeFileSync(bin, "#!/bin/sh\ntrap '' TERM\nsleep 60\n");
    chmodSync(bin, 0o755);
    return bin;
  }

  it('kills a subprocess that ignores SIGTERM when its timeout expires', async () => {
    const started = Date.now();
    const r = await execRunner(stubborn(), [], { cwd: tempDir(), timeout: 300 });
    assert.equal(r.error?.timedOut, true);
    assert.ok(Date.now() - started < 10_000);
  });

  it('gives up on a rex-nvim that hangs, and bounds what it keeps of stderr', async () => {
    const file = join(tempDir({ 'a.txt': 'x\n' }), 'a.txt');
    const started = Date.now();
    await assert.rejects(openWithRexNvim(stubborn(), file, process.env, 300), /timed out after 300 ms/);
    assert.ok(Date.now() - started < 10_000);

    const noisy = join(tempDir(), 'noisy');
    writeFileSync(noisy, "#!/bin/sh\nhead -c 300000 /dev/zero | tr '\\0' x >&2\nexit 3\n");
    chmodSync(noisy, 0o755);
    const err = await openWithRexNvim(noisy, file).then(
      () => undefined,
      (e: Error) => e,
    );
    assert.ok(err);
    assert.match(err.message, /exited with 3/);
    assert.ok(err.message.length <= 64 * 1024 + 100, `message of ${err.message.length} chars`);
  });
});
