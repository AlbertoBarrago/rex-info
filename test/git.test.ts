import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { execRunner, type ExecResult, type Runner } from '../src/exec.js';
import { findBase, findRepo, gitEnv, parseNumstat, parseStatus, parseWorktrees, readCommits, readStatus, readWorktrees } from '../src/git.js';
import { gitSnapshot } from '../src/snapshot.js';
import { bare, commit, configure, git, repo, tempDir, write } from './helpers.js';

const byPath = <T extends { path: string }>(list: T[]) => Object.fromEntries(list.map((f) => [f.path, f]));

describe('status', () => {
  it('lists staged, unstaged and untracked files with line counts against HEAD', async () => {
    const dir = repo({ 'a.txt': '1\n2\n3\n', 'b.txt': 'b\n', 'keep.txt': 'k\n' });
    write(dir, { 'a.txt': '1\nX\n3\n4\n5\n', 'c.txt': 'c1\nc2\n', 'new file.txt': 'u\n' });
    git(dir, 'rm', '-q', 'b.txt');
    git(dir, 'add', 'c.txt');
    // Staged, then changed again: both sides count once against HEAD.
    write(dir, { 'keep.txt': 'k\nstaged\n' });
    git(dir, 'add', 'keep.txt');
    write(dir, { 'keep.txt': 'k\nstaged\nunstaged\n' });

    const status = await readStatus(await findRepo(dir));
    assert.equal(status.branch, 'main');
    assert.equal(status.unborn, false);
    assert.equal(status.upstream, undefined);
    const f = byPath(status.files);
    assert.deepEqual(f['a.txt'], { path: 'a.txt', kind: 'modified', staged: false, unstaged: true, added: 3, deleted: 1 });
    assert.deepEqual(f['b.txt'], { path: 'b.txt', kind: 'deleted', staged: true, unstaged: false, added: 0, deleted: 1 });
    assert.deepEqual(f['c.txt'], { path: 'c.txt', kind: 'added', staged: true, unstaged: false, added: 2, deleted: 0 });
    assert.deepEqual(f['keep.txt'], { path: 'keep.txt', kind: 'modified', staged: true, unstaged: true, added: 2, deleted: 0 });
    // Untracked: no counts (git has no diff for them; see docs/architecture.md).
    assert.deepEqual(f['new file.txt'], { path: 'new file.txt', kind: 'untracked', staged: false, unstaged: true });
  });

  it('reports a staged rename with its original path, and binary files without counts', async () => {
    const dir = repo({ 'old.txt': 'same\ncontent\nhere\n', 'img.bin': Buffer.from([0, 1, 2, 3]).toString('latin1') });
    git(dir, 'mv', 'old.txt', 'new.txt');
    writeFileSync(join(dir, 'img.bin'), Buffer.from([0, 9, 9, 9, 0]));
    const f = byPath((await readStatus(await findRepo(dir))).files);
    assert.equal(f['new.txt']?.kind, 'renamed');
    assert.equal(f['new.txt']?.origPath, 'old.txt');
    assert.equal(f['new.txt']?.added, 0);
    assert.equal(f['img.bin']?.binary, true);
    assert.equal(f['img.bin']?.added, undefined);
  });

  it('counts ahead and behind against the upstream, using a local bare remote', async () => {
    const origin = bare();
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'push', '-q', '-u', 'origin', 'main');

    // Someone else pushes one commit.
    const other = tempDir();
    git(other, 'clone', '-q', origin, '.');
    configure(other);
    commit(other, 'theirs', { 'b.txt': 'b\n' });
    git(other, 'push', '-q', 'origin', 'main');

    // We commit two and fetch.
    commit(dir, 'ours 1', { 'c.txt': 'c\n' });
    commit(dir, 'ours 2', { 'd.txt': 'd\n' });
    git(dir, 'fetch', '-q', 'origin');

    const status = await readStatus(await findRepo(dir));
    assert.deepEqual(status.upstream, { name: 'origin/main', ahead: 2, behind: 1 });
  });

  it('names a detached HEAD by its sha', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    commit(dir, 'second', { 'a.txt': 'b\n' });
    git(dir, 'checkout', '-q', '--detach', 'HEAD~1');
    const status = await readStatus(await findRepo(dir));
    assert.equal(status.branch, undefined);
    assert.equal(status.head, git(dir, 'rev-parse', 'HEAD'));
  });
});

describe('commits', () => {
  it('lists the branch commits since origin/HEAD when the remote has one', async () => {
    const origin = bare();
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    // What `git clone` sets up; done by hand for a repository that was pushed, not cloned.
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    git(dir, 'checkout', '-q', '-b', 'feat/x');
    commit(dir, 'feat: one', { 'b.txt': 'b\n' });
    commit(dir, 'feat: two', { 'c.txt': 'c\n' });

    const r = await findRepo(dir);
    assert.equal(await findBase(r), 'origin/main');
    const c = await readCommits(r, await readStatus(r));
    assert.equal(c.mode, 'range');
    assert.equal(c.base, 'origin/main');
    assert.deepEqual(c.commits.map((x) => x.subject), ['feat: two', 'feat: one']);
    assert.equal(c.truncated, false);
    assert.match(c.commits[0]!.shortSha, /^[0-9a-f]{7,}$/);
    assert.ok(Math.abs(c.commits[0]!.time * 1000 - Date.now()) < 120_000);
  });

  it('falls back to a local main, and shows the last 10 commits on the base branch itself', async () => {
    const dir = repo({ 'a.txt': '0\n' });
    for (let i = 1; i <= 12; i++) commit(dir, `c${i}`, { 'a.txt': `${i}\n` });
    const r = await findRepo(dir);
    assert.equal(await findBase(r), 'main');
    const onMain = await readCommits(r, await readStatus(r));
    assert.equal(onMain.mode, 'recent');
    assert.equal(onMain.commits.length, 10);
    assert.equal(onMain.commits[0]!.subject, 'c12');
    assert.equal(onMain.truncated, true);

    git(dir, 'checkout', '-q', '-b', 'topic');
    const fresh = await readCommits(r, await readStatus(r));
    assert.deepEqual([fresh.mode, fresh.base, fresh.commits.length], ['range', 'main', 0]);
  });

  it('shows recent commits when no base branch exists', async () => {
    const dir = repo({ 'a.txt': 'a\n' }, { branch: 'trunk' });
    const r = await findRepo(dir);
    assert.equal(await findBase(r), undefined);
    const c = await readCommits(r, await readStatus(r));
    assert.equal(c.mode, 'recent');
    assert.equal(c.base, undefined);
    assert.deepEqual(c.commits.map((x) => x.subject), ['initial']);
  });
});

describe('worktrees', () => {
  it('lists worktrees, marks the current one, and flags locked and prunable ones', async () => {
    const main = repo({ 'a.txt': 'a\n' });
    const parent = tempDir();
    const linked = join(parent, 'linked');
    const gone = join(parent, 'gone');
    git(main, 'worktree', 'add', '-q', '-b', 'side', linked);
    git(main, 'worktree', 'add', '-q', '--detach', gone);
    git(main, 'worktree', 'lock', '--reason', 'on a usb disk', linked);
    rmSync(gone, { recursive: true, force: true });

    // Seen from the linked worktree: its own git dir, the shared common dir.
    const r = await findRepo(linked);
    assert.equal(r.root, linked);
    assert.equal(r.commonDir, join(main, '.git'));
    assert.notEqual(r.gitDir, r.commonDir);
    assert.ok(r.gitDir.startsWith(join(main, '.git', 'worktrees')));

    const list = await readWorktrees(r);
    const by = Object.fromEntries(list.map((w) => [w.path, w]));
    assert.equal(list.length, 3);
    assert.equal(by[main]?.current, false);
    assert.equal(by[main]?.branch, 'main');
    assert.equal(by[linked]?.current, true);
    assert.equal(by[linked]?.branch, 'side');
    assert.equal(by[linked]?.locked, 'on a usb disk');
    assert.equal(by[gone]?.detached, true);
    assert.ok(by[gone]?.prunable);
  });
});

describe('edge cases', () => {
  it('reports "not a git repository" in every section instead of failing', async () => {
    const dir = tempDir({ 'x.txt': 'x\n' });
    const info = await gitSnapshot(dir);
    assert.equal(info.repo.ok, false);
    assert.equal(info.status.ok, false);
    assert.equal(info.commits.ok, false);
    assert.equal(info.worktrees.ok, false);
    if (!info.repo.ok) assert.match(info.repo.error, /not a git repository/);
  });

  it('handles a repository with no commits yet', async () => {
    const dir = repo({ 'staged.txt': 'one\ntwo\n', 'loose.txt': 'x\n' }, { commit: false });
    git(dir, 'add', 'staged.txt');
    const info = await gitSnapshot(dir);
    assert.ok(info.status.ok);
    const st = info.status.data;
    assert.equal(st.unborn, true);
    assert.equal(st.branch, 'main');
    assert.equal(st.head, undefined);
    const f = byPath(st.files);
    // Counted against the empty tree, since there is no HEAD.
    assert.deepEqual([f['staged.txt']?.kind, f['staged.txt']?.added], ['added', 2]);
    assert.equal(f['loose.txt']?.kind, 'untracked');
    assert.ok(info.commits.ok);
    assert.deepEqual(info.commits.data, { mode: 'recent', commits: [], truncated: false });
    assert.ok(info.worktrees.ok);
    assert.equal(info.worktrees.data.length, 1);
  });
});

describe('parsers', () => {
  it('parses porcelain v2 entries with spaces, renames and conflicts', () => {
    const text = [
      '# branch.oid 0123456789abcdef0123456789abcdef01234567',
      '# branch.head feat/a b',
      '# branch.upstream origin/feat/a b',
      '# branch.ab +3 -0',
      '1 .M N... 100644 100644 100644 aaa bbb dir/with space.ts',
      '2 R. N... 100644 100644 100644 aaa bbb R100 to name.ts',
      'from name.ts',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc both.ts',
      '? un tracked/',
      '',
    ].join('\0');
    const s = parseStatus(text, '/r');
    assert.equal(s.branch, 'feat/a b');
    assert.deepEqual(s.upstream, { name: 'origin/feat/a b', ahead: 3, behind: 0 });
    assert.deepEqual(
      s.files.map((f) => [f.kind, f.path, f.origPath ?? '']),
      [
        ['modified', 'dir/with space.ts', ''],
        ['renamed', 'to name.ts', 'from name.ts'],
        ['conflicted', 'both.ts', ''],
        ['untracked', 'un tracked/', ''],
      ],
    );
  });

  it('parses numstat with renames and binary files', () => {
    const m = parseNumstat(['1\t2\ta.ts', '0\t0\t', 'old.ts', 'new.ts', '-\t-\timg.png', ''].join('\0'));
    assert.deepEqual(m.get('a.ts'), { added: 1, deleted: 2, binary: false });
    assert.deepEqual(m.get('new.ts'), { added: 0, deleted: 0, binary: false });
    assert.deepEqual(m.get('img.png'), { binary: true });
  });

  it('parses worktree records with reasons', () => {
    const text = ['worktree /a', 'HEAD 1', 'branch refs/heads/main', '', 'worktree /b', 'HEAD 2', 'detached', 'locked', 'prunable gitdir file points to non-existent location', '', ''].join('\0');
    const w = parseWorktrees(text, '/a');
    assert.equal(w.length, 2);
    assert.deepEqual([w[0]!.branch, w[0]!.current], ['main', true]);
    assert.deepEqual([w[1]!.detached, w[1]!.locked, w[1]!.prunable], [true, 'locked', 'gitdir file points to non-existent location']);
  });
});

/** The real runner, with a hook to observe or alter each call. */
function spy(hook: (args: readonly string[]) => ExecResult | undefined | void, after?: (args: readonly string[]) => void): Runner & { calls: string[][] } {
  const calls: string[][] = [];
  const runner = (async (program, args, opts) => {
    calls.push([...args]);
    const replaced = hook(args);
    const r = replaced ?? (await execRunner(program, args, opts));
    after?.(args);
    return r;
  }) as Runner & { calls: string[][] };
  runner.calls = calls;
  return runner;
}

describe('robustness against config and races', () => {
  it('lists untracked files and counts ahead/behind even when the user config turns them off', async () => {
    const origin = bare();
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    commit(dir, 'ahead', { 'b.txt': 'b\n' });
    write(dir, { 'loose.txt': 'x\n' });
    git(dir, 'config', 'status.showUntrackedFiles', 'no');
    git(dir, 'config', 'status.aheadBehind', 'false');
    const st = await readStatus(await findRepo(dir));
    assert.deepEqual(st.upstream, { name: 'origin/main', ahead: 1, behind: 0 });
    assert.deepEqual(st.files.map((f) => [f.path, f.kind]), [['loose.txt', 'untracked']]);
  });

  it('reports ahead/behind as unknown, not zero, when git gives no counts', async () => {
    const origin = bare();
    const dir = repo({ 'a.txt': 'a\n' });
    git(dir, 'remote', 'add', 'origin', origin);
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    // The upstream is configured but its ref is gone: git prints branch.upstream without branch.ab.
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    const st = await readStatus(await findRepo(dir));
    assert.deepEqual(st.upstream, { name: 'origin/main', ahead: null, behind: null });
    assert.deepEqual(parseStatus('# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0', '/r').upstream, { name: 'origin/main', ahead: null, behind: null });
  });

  it('keeps the file list and reports the error when the line counts fail', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'b\n' });
    const runner = spy((args) => (args[0] === 'diff' ? { code: 128, stdout: '', stderr: 'fatal: bad object deadbeef' } : undefined));
    const info = await gitSnapshot(dir, runner);
    assert.ok(info.status.ok);
    assert.deepEqual(info.status.data.files, [{ path: 'a.txt', kind: 'modified', staged: false, unstaged: true }]);
    assert.equal(info.status.data.countsError, 'bad object deadbeef');
    // The other sections are unaffected.
    assert.ok(info.commits.ok);
    assert.ok(info.worktrees.ok);
  });

  it('diffs without external drivers or textconv, and never fetches lazily', async () => {
    assert.equal(gitEnv({}).GIT_NO_LAZY_FETCH, '1');
    const dir = repo({ 'a.txt': 'a\n' });
    write(dir, { 'a.txt': 'b\n' });
    const runner = spy(() => undefined);
    await readStatus(await findRepo(dir, runner), runner);
    const diff = runner.calls.find((c) => c[0] === 'diff')!;
    assert.ok(diff.includes('--no-ext-diff') && diff.includes('--no-textconv'), diff.join(' '));
    const status = runner.calls.find((c) => c[0] === 'status')!;
    assert.ok(status.includes('--untracked-files=normal') && status.includes('--ahead-behind'), status.join(' '));
  });

  it('reads counts and commits at the oid git status saw, even if HEAD moves mid-refresh', async () => {
    const dir = repo({ 'a.txt': '1\n' });
    write(dir, { 'a.txt': '1\n2\n' });
    const before = git(dir, 'rev-parse', 'HEAD');
    let moved = false;
    // Right after `git status` answers, someone commits: HEAD now differs from the snapshot's oid.
    const runner = spy(
      () => undefined,
      (args) => {
        if (args[0] === 'status' && !moved) {
          moved = true;
          commit(dir, 'sneaky', { 'b.txt': 'b\n' });
        }
      },
    );
    const info = await gitSnapshot(dir, runner);
    assert.ok(info.status.ok && info.commits.ok);
    assert.equal(info.status.data.head, before);
    assert.deepEqual(info.status.data.files.find((f) => f.path === 'a.txt'), { path: 'a.txt', kind: 'modified', staged: false, unstaged: true, added: 1, deleted: 0 });
    assert.deepEqual(info.commits.data.commits.map((c) => c.subject), ['initial']);
    assert.ok(runner.calls.find((c) => c[0] === 'diff')!.includes(before));
    assert.ok(runner.calls.find((c) => c[0] === 'log')!.includes(before));
  });
});
