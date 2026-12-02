import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { findRepo } from '../src/git.js';
import type { GitInfo } from '../src/snapshot.js';
import type { ChangedFile, PrError, PullRequest, Section } from '../src/types.js';
import { budget, FIXED_ROWS, moveSelection, resolveSelection, viewportStart } from '../src/ui/model.js';
import { Panel, type PanelProps } from '../src/ui/Panel.js';
import { osc7 } from '../src/ui/run.js';
import { watchRepo } from '../src/ui/watch.js';
import { commit, repo, ROOT, tempDir } from './helpers.js';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

const files: ChangedFile[] = [
  { path: 'src/components/very/deeply/nested/folder/Component.tsx', kind: 'modified', staged: false, unstaged: true, added: 12, deleted: 3 },
  { path: 'README.md', kind: 'modified', staged: true, unstaged: true, added: 1, deleted: 0 },
  { path: 'notes.txt', kind: 'untracked', staged: false, unstaged: true },
];

function info(overrides: Partial<GitInfo> = {}): GitInfo {
  return {
    schemaVersion: 1,
    dir: '/work/app',
    takenAt: NOW,
    repo: { ok: true, data: { root: '/work/app', gitDir: '/work/app/.git', commonDir: '/work/app/.git' } },
    status: { ok: true, data: { root: '/work/app', branch: 'feat/panel', head: 'a'.repeat(40), unborn: false, upstream: { name: 'origin/feat/panel', ahead: 2, behind: 1 }, files } },
    commits: {
      ok: true,
      data: {
        mode: 'range',
        base: 'origin/main',
        truncated: false,
        commits: [
          { sha: '1'.repeat(40), shortSha: '1111111', subject: 'feat: add the panel', time: NOW / 1000 - 3 * 3600 },
          { sha: '2'.repeat(40), shortSha: '2222222', subject: 'test: cover the panel', time: NOW / 1000 - 2 * 86400 },
        ],
      },
    },
    worktrees: {
      ok: true,
      data: [
        { path: '/work/app', branch: 'feat/panel', bare: false, detached: false, current: true },
        { path: '/work/app-wt/hotfix', branch: 'fix/crash', bare: false, detached: false, current: false, locked: 'locked' },
      ],
    },
    ...overrides,
  };
}

const PR: Section<PullRequest, PrError> = {
  ok: true,
  data: { number: 42, title: 'feat: project info panel', state: 'OPEN', url: 'https://github.com/x/y/pull/42', isDraft: false, checks: { pass: 5, fail: 1, pending: 2, failing: ['test (macos)'] } },
};

function render(props: Partial<PanelProps> = {}): string {
  const p: PanelProps = { info: info(), pr: PR, selected: undefined, width: 40, height: 40, refreshing: false, prLoading: false, status: undefined, now: NOW, ...props };
  // Ink colors only when it detects color support; strip any escapes so assertions see the text.
  return renderToString(createElement(Panel, p), { columns: p.width }).replace(/\x1b\[[0-9;]*m/g, '');
}

describe('panel rendering', () => {
  it('shows every section in a narrow pane', () => {
    const out = render();
    assert.match(out, /app/);
    assert.match(out, /feat\/panel origin\/feat\/panel ↑2 ↓1/);
    assert.match(out, /CHANGES 3/);
    assert.match(out, /README\.md/);
    assert.match(out, /\+12 -3/);
    assert.match(out, /notes\.txt\s+new/);
    assert.match(out, /COMMITS since origin\/main · 2/);
    assert.match(out, /1111111 feat: add the panel\s+3h/);
    assert.match(out, /2222222 test: cover the panel\s+2d/);
    assert.match(out, /PR #42/);
    assert.match(out, /OPEN ✔5 ✖1 ●2/);
    assert.match(out, /✖ test \(macos\)/);
    assert.match(out, /WORKTREES 2/);
    assert.match(out, /● app feat\/panel/);
    assert.match(out, /hotfix fix\/crash\s+locked/);
    assert.match(out, /j\/k enter open/);
  });

  it('never draws a line wider than the pane, keeping the file name of long paths', () => {
    const out = render({ width: 36 });
    for (const line of out.split('\n')) assert.ok([...line].length <= 36, `too wide: ${line}`);
    // Long paths are cut at the start, so the file name stays visible.
    assert.match(out, /….*Component\.tsx/);
  });

  it('marks the selected file and keeps it in view', () => {
    const out = render({ selected: 'README.md' });
    assert.match(out, /▸ M\* README\.md/);
  });

  it('shows each failing section on its own, and the PR states', () => {
    const out = render({
      info: info({ worktrees: { ok: false, error: 'worktree list failed' } }),
      pr: { ok: false, error: { kind: 'gh-unauthenticated' } },
    });
    assert.match(out, /worktree list failed/);
    assert.match(out, /gh is not logged in/);
    assert.match(out, /CHANGES 3/);
    assert.match(render({ pr: undefined }), /loading…/);
    assert.match(render({ pr: { ok: false, error: { kind: 'no-pr', branch: 'feat/panel' } } }), /no pull request for feat\/panel/);
  });

  it('shows unknown ahead/behind as unknown, never as up to date', () => {
    const base = info();
    assert.ok(base.status.ok);
    const unknown = info({ status: { ok: true, data: { ...base.status.data, upstream: { name: 'origin/feat/panel', ahead: null, behind: null } } } });
    const out = render({ info: unknown, width: 60 });
    assert.match(out, /origin\/feat\/panel ahead\/behind unknown/);
    assert.doesNotMatch(out, /up to date/);
  });

  it('keeps the file list and warns when the line counts failed', () => {
    const base = info();
    assert.ok(base.status.ok);
    const files = base.status.data.files.map(({ added: _a, deleted: _d, ...f }) => f);
    const out = render({ info: info({ status: { ok: true, data: { ...base.status.data, files, countsError: 'bad object deadbeef' } } }), width: 60 });
    assert.match(out, /no line counts: bad object deadbeef/);
    assert.match(out, /README\.md/);
  });

  it('explains a directory that is not a repository', () => {
    const out = render({ info: info({ repo: { ok: false, error: 'not a git repository: /tmp/x' } }) });
    assert.match(out, /not a git repository/);
    assert.doesNotMatch(out, /CHANGES/);
  });

  it('shows refreshing, then the time of the last update', () => {
    assert.match(render({ refreshing: true }), /refreshing/);
    assert.match(render(), /\d\d:\d\d:\d\d/);
  });

  it('strips escape sequences from untrusted text', () => {
    const evil = info({ status: { ok: true, data: { root: '/w', branch: 'x\x1b]0;owned\x07y', unborn: false, files: [] } } });
    const out = renderToString(createElement(Panel, { info: evil, pr: PR, selected: undefined, width: 40, height: 30, refreshing: false, prLoading: false, status: undefined, now: NOW }));
    assert.equal(out.includes('\x1b]'), false);
    assert.match(out.replace(/\x1b\[[0-9;]*m/g, ''), /xy/);
  });
});

describe('panel model', () => {
  it('moves the selection by path and stops at the ends', () => {
    assert.equal(resolveSelection(files, undefined), 0);
    assert.equal(resolveSelection(files, 'gone.txt'), 0);
    assert.equal(resolveSelection([], 'x'), undefined);
    assert.equal(moveSelection(files, undefined, 1), 'README.md');
    assert.equal(moveSelection(files, 'notes.txt', 1), 'notes.txt');
    assert.equal(moveSelection(files, files[0]!.path, -1), files[0]!.path);
  });

  it('scrolls to keep the cursor centered', () => {
    assert.equal(viewportStart(100, 10, 50), 45);
    assert.equal(viewportStart(100, 10, 2), 0);
    assert.equal(viewportStart(100, 10, 99), 90);
    assert.equal(viewportStart(5, 10, 3), 0);
  });

  it('gives the files most of the height, never less than 3 rows', () => {
    const many = info({ status: { ok: true, data: { root: '/w', branch: 'b', unborn: false, files: Array.from({ length: 50 }, (_, i) => ({ ...files[0]!, path: `f${i}` })) } } });
    const tall = budget(60, many, PR);
    assert.ok(tall.files > tall.commits);
    assert.equal(tall.failing, 1);
    assert.equal(tall.worktrees, 2);
    const tiny = budget(FIXED_ROWS, many, PR);
    assert.equal(tiny.files, 3);
    // Few files: the list takes only what it needs.
    assert.equal(budget(60, info(), PR).files, 3);
  });
});

describe('panel plumbing', () => {
  it('reports its directory with OSC 7, percent-encoded', () => {
    assert.equal(osc7('/Users/me/my repo', 'mac'), '\x1b]7;file://mac/Users/me/my%20repo\x07');
  });

  it('calls back once per burst of changes under .git', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const paths = await findRepo(dir);
    let calls = 0;
    let resolveFirst: () => void = () => {};
    const first = new Promise<void>((r) => (resolveFirst = r));
    const w = watchRepo(paths, () => {
      calls++;
      resolveFirst();
    }, 50);
    try {
      assert.equal(w.watching, true);
      commit(dir, 'second', { 'b.txt': 'b\n' });
      const outcome = await Promise.race([first.then(() => 'changed'), new Promise((r) => setTimeout(() => r('timeout'), 5_000).unref())]);
      assert.equal(outcome, 'changed');
      // A commit writes the index, objects and a ref: still one call after the debounce.
      assert.equal(calls, 1);
    } finally {
      w.close();
    }
  });

  it('refuses to start the panel without a terminal', () => {
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(ROOT, 'src', 'cli.ts'), 'ui'], {
      cwd: tempDir(),
      encoding: 'utf8',
      input: '',
    });
    assert.equal(r.status, 64);
    assert.match(r.stderr, /needs a terminal/);
  });
});
