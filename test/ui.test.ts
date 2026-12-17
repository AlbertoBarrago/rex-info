import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { findRepo } from '../src/repo/git.js';
import type { GitInfo } from '../src/report/snapshot.js';
import type { ChangedFile, PrError, Processes, ProcessesError, PullRequest, RunningProcess, Section } from '../src/core/types.js';
import {
  budget,
  endpointLabel,
  endpointsLabel,
  FIXED_ROWS,
  keyBar,
  keyBarText,
  layoutProcesses,
  MAX_COMMITS,
  MAX_FILES,
  MAX_PROCESS_ROWS,
  moveSelection,
  noticeBudget,
  processDemand,
  processSummary,
  resolveSelection,
  viewportStart,
} from '../src/ui/model.js';
import { BANNER_ROWS, BANNER_WIDTH, FACE, FACE_COMPACT, WORD_INFO, WORD_REX, wordmark } from '../src/ui/brand.js';
import { Panel, type PanelProps } from '../src/ui/Panel.js';
import type { Recap } from '../src/ui/recap.js';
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

  it('shows an operation in progress and the stashes on the branch line, and where an open PR stands', () => {
    const base = info();
    assert.ok(base.status.ok);
    const busy = { ...base, status: { ok: true as const, data: { ...base.status.data, operation: { kind: 'rebase' as const, step: 3, total: 7 }, stashes: 2 } } };
    const pr: Section<PullRequest, PrError> = { ok: true, data: { ...(PR.data as PullRequest), conflicts: true, review: 'changes-requested' } };
    const out = render({ info: busy, pr, width: 60 });
    assert.match(out, /REBASING 3\/7 feat\/panel ≡2 origin\/feat\/panel/);
    assert.match(out, /OPEN ✔5 ✖1 ●2 conflicts changes/);
    const quiet = render({ info: { ...base, status: { ok: true as const, data: { ...base.status.data, stashes: 0 } } }, pr: { ok: true, data: { ...(PR.data as PullRequest), state: 'MERGED', review: 'approved' } } });
    assert.doesNotMatch(quiet, /≡|approved/);
  });

  it('names a GitLab merge request MR !n, and says why its checks are unknown', () => {
    const mr: Section<PullRequest, PrError> = { ok: true, data: { ...PR.data, forge: 'gitlab', number: 17 } as PullRequest };
    const out = render({ pr: mr });
    assert.match(out, /MR !17/);
    assert.doesNotMatch(out, /PR #/);
    const unknown = render({ pr: { ok: true, data: { ...(mr.data as PullRequest), checks: { pass: 0, fail: 0, pending: 0, failing: [] }, checksError: 'cannot read the pipeline jobs: 403' } } });
    // The state line truncates the reason in a narrow pane; status --json carries it whole.
    assert.match(unknown, /OPEN cannot read the pipeline jobs/);
    assert.doesNotMatch(unknown, /no checks/);
    const gone = render({ pr: { ok: false, error: { kind: 'not-github', host: 'git.example.org' } } });
    assert.match(gone, /git\.example\.org: unknown to gh/);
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

describe('panel banner', () => {
  const many = () => info({ status: { ok: true, data: { root: '/w', branch: 'b', unborn: false, files: Array.from({ length: 50 }, (_, i) => ({ ...files[0]!, path: `f${i}` })) } } });

  it('draws the wordmark with rows of one width, and refuses letters it has no glyph for', () => {
    for (const word of [WORD_REX, WORD_INFO, FACE]) assert.equal(new Set(word.map((r) => [...r].length)).size, 1);
    assert.equal(BANNER_ROWS, 3);
    assert.throws(() => wordmark('rexy'), /no glyph for "y"/);
  });

  it('shows the mascot and the wordmark with the clock beside them, the labeled repository under them', () => {
    const out = render({ height: 60, width: 60 });
    const lines = out.split('\n');
    const top = lines.findIndex((l) => l.includes(FACE[0]));
    assert.ok(top >= 0, out);
    assert.ok(lines[top]!.includes(WORD_REX[0]) && lines[top]!.includes(WORD_INFO[0]));
    assert.match(lines[top]!, /\d\d:\d\d:\d\d$/);
    // The repository's name stays, right under the banner, labeled and without the compact face.
    assert.match(lines[top + BANNER_ROWS]!, /^ repo app\s*$/);
    assert.equal(out.includes(FACE_COMPACT), false);
  });

  it('falls back to the one-glyph face in a pane too narrow or too short for it', () => {
    // The art fits, but not the clock beside it.
    const narrow = render({ height: 60, width: BANNER_WIDTH + 2 + 10 });
    assert.equal(narrow.includes(FACE[0]), false);
    assert.match(narrow, new RegExp(`${FACE_COMPACT} repo app\\s+\\d\\d:\\d\\d:\\d\\d`));
    for (const line of narrow.split('\n')) assert.ok([...line].length <= BANNER_WIDTH + 12, `too wide: ${line}`);
    const short = render({ height: 30, width: 60, info: many() });
    assert.equal(short.includes(FACE[0]), false);
    assert.match(short, new RegExp(`${FACE_COMPACT} repo app`));
    // Before the first snapshot there is no name to label: the panel's own name stands in.
    assert.match(render({ height: 60, info: undefined, pr: undefined }), new RegExp(`${FACE_COMPACT} rex-info`));
  });

  it('budgets the banner only from rows no section wants', () => {
    assert.equal(budget(60, info(), PR).banner, true);
    // A long file list takes every spare row, so there is none left for the banner.
    assert.equal(budget(60, many(), PR).banner, false);
    // Not while the first snapshot loads: the header would jump once the lists arrive.
    assert.equal(budget(60, undefined, undefined).banner, false);
    // The pulse chart comes before the banner.
    const tight = budget(FIXED_ROWS + 14, info(), PR, undefined, 0, true);
    assert.ok(tight.pulse > 0);
    assert.equal(tight.banner, false);
    assert.equal(budget(FIXED_ROWS + 14, info(), PR, undefined, 0, false).banner, true);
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

  it('caps a long file list while the sections below want rows, then gives it back the rest', () => {
    const base = info();
    assert.ok(base.status.ok && base.commits.ok);
    const one = base.commits.data.commits[0]!;
    const many = info({
      status: { ok: true, data: { ...base.status.data, files: Array.from({ length: 50 }, (_, i) => ({ ...files[0]!, path: `f${i}` })) } },
      commits: { ok: true, data: { ...base.commits.data, commits: Array.from({ length: 30 }, (_, i) => ({ ...one, sha: String(i) })) } },
    });
    const agents = 8;
    const at = (h: number) => budget(h, many, PR, undefined, agents, true);
    for (let h = FIXED_ROWS; h < 90; h++) {
      const b = at(h);
      assert.ok(b.files >= 3, `files ${b.files} at height ${h}`);
      if (b.files > MAX_FILES) {
        assert.equal(b.commits, MAX_COMMITS, `commits at height ${h}`);
        assert.equal(b.agents, agents, `agents at height ${h}`);
        // The chart needs its heading, its gap and two rows: fewer than that go to the files.
        assert.ok(b.pulse > 0 || b.files - MAX_FILES < 4, `pulse at height ${h}`);
      }
    }
    assert.ok(at(89).files > MAX_FILES);
    // Nothing else to show: the files use the whole pane, as before.
    assert.ok(budget(60, many, PR).files > MAX_FILES);
  });

  it('names the key that shows every file when the overview hides some', () => {
    const base = info();
    assert.ok(base.status.ok);
    const many = info({ status: { ok: true, data: { ...base.status.data, files: Array.from({ length: 50 }, (_, i) => ({ ...files[0]!, path: `f${i}` })) } } });
    assert.match(render({ height: 30, info: many }), /▼ \d+ more · f all/);
    assert.doesNotMatch(render({ height: 30, info: many, focus: { section: 'files', offset: 0 } }), /f all/);
    assert.doesNotMatch(render({ height: 30 }), /f all/);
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
    // Ref'd on purpose: the watchers are not persistent, so this timer is what keeps the event loop
    // alive until the event arrives. Unref'd, Node could end the loop first (seen on Linux, Node 22).
    let guard: NodeJS.Timeout | undefined;
    try {
      assert.equal(w.watching, true);
      commit(dir, 'second', { 'b.txt': 'b\n' });
      const outcome = await Promise.race([first.then(() => 'changed'), new Promise((r) => (guard = setTimeout(() => r('timeout'), 5_000)))]);
      assert.equal(outcome, 'changed');
      // A commit writes the index, objects and a ref: still one call after the debounce.
      assert.equal(calls, 1);
    } finally {
      clearTimeout(guard);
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

function proc(over: Partial<RunningProcess> & Pick<RunningProcess, 'pid'>): RunningProcess {
  return { kind: 'agent', agent: 'claude', command: 'claude', cwd: '/work/app', worktree: '/work/app', startedAt: NOW - 2 * 3600_000, endpoints: [], ...over };
}

const server = (pid: number, worktree = '/work/app', ports = [3000]): RunningProcess =>
  proc({ pid, kind: 'server', agent: undefined, command: 'node', worktree, endpoints: ports.map((port) => ({ address: '*', port })) });

const PROCS: Section<Processes, ProcessesError> = {
  ok: true,
  data: {
    partial: false,
    list: [
      proc({ pid: 1234 }),
      proc({ pid: 1240, agent: 'codex', command: 'codex', worktree: '/work/app-wt/hotfix', startedAt: NOW - 5 * 60_000 }),
      proc({ pid: 1235, kind: 'server', agent: undefined, command: 'node', endpoints: [{ address: '*', port: 3000 }, { address: '::1', port: 3001 }] }),
    ],
  },
};

const plain = (out: string): string[] => out.split('\n');

describe('panel processes', () => {
  it('summarizes agents and servers in the heading and counts them per worktree', () => {
    const out = render({ processes: PROCS, width: 60 });
    assert.match(out, /WORKTREES 2 · 2 agents · 1 server/);
    assert.match(out, /● app feat\/panel\s+◆1 ■1/);
    assert.match(out, /hotfix fix\/crash\s+locked ◆1/);
    // Detail rows only with `p`.
    assert.doesNotMatch(out, /pid 1234/);
  });

  it('leaves the heading and rows as before when nothing runs or the first read is pending', () => {
    for (const processes of [undefined, { ok: true as const, data: { list: [], partial: false } }]) {
      const out = render({ processes, width: 60 });
      assert.match(out, /WORKTREES 2\n/);
      assert.doesNotMatch(out, /[◆■]/);
    }
    // Pending with the detail view on: no note, no rows.
    assert.equal(render({ processes: undefined, showProcesses: true }), render({ processes: undefined }));
  });

  it('lists the processes under their worktree with p', () => {
    const out = render({ processes: PROCS, showProcesses: true, width: 60 });
    const lines = plain(out);
    const app = lines.findIndex((l) => /● app feat\/panel/.test(l));
    assert.match(lines[app + 1]!, /^ {5}◆ claude {2}pid 1234 {2}2h$/);
    assert.match(lines[app + 2]!, /^ {5}■ node {2}:3000 :3001 {2}pid 1235$/);
    assert.match(lines[app + 3]!, /hotfix fix\/crash/);
    assert.match(lines[app + 4]!, /^ {5}◆ codex {2}pid 1240 {2}5m$/);
  });

  it('truncates process rows to the pane', () => {
    const long = { ok: true as const, data: { partial: false, list: [server(9, '/work/app', [3000, 3001, 3002, 3003, 3004, 3005, 3006, 3007])] } };
    const out = render({ processes: long, showProcesses: true, width: 30 });
    for (const line of plain(out)) assert.ok([...line].length <= 30, `too wide: ${line}`);
    assert.match(out, /■ node {2}:3000/);
  });

  it('caps the process rows in a small pane and keeps three file rows', () => {
    const base = info();
    assert.ok(base.status.ok);
    const many = info({ status: { ok: true, data: { ...base.status.data, files: Array.from({ length: 20 }, (_, i) => ({ ...files[0]!, path: `f${i}.ts` })) } } });
    const list = Array.from({ length: 20 }, (_, i) => server(2000 + i));
    const procs = { ok: true as const, data: { partial: false, list } };
    const out = render({ info: many, processes: procs, showProcesses: true, height: 24, width: 50 });
    // Three file rows: two files and the "more" line.
    assert.equal(plain(out).filter((l) => /^ [▸ ] M {2}f\d+\.ts/.test(l)).length, 2);
    assert.match(out, /▼ 18 more/);
    assert.match(out, /● app feat\/panel\s+■20/);
    assert.ok(plain(out).filter((l) => /pid 20\d\d/.test(l)).length <= MAX_PROCESS_ROWS - 1);
    // The panel still fits its height and keeps the key bar.
    assert.ok(plain(out).length <= 24);
    assert.match(out, /quit/);
    // A tall pane: the cap and the `+N more` line.
    const tall = render({ info: many, processes: procs, showProcesses: true, height: 60, width: 50 });
    assert.equal(plain(tall).filter((l) => /pid 20\d\d/.test(l)).length, MAX_PROCESS_ROWS - 1);
    assert.match(tall, /\+15 more/);
  });

  it('shows each processes error and the partial note', () => {
    const cases: [Section<Processes, ProcessesError>, RegExp][] = [
      [{ ok: false, error: { kind: 'lsof-missing' } }, /processes: lsof not found/],
      [{ ok: false, error: { kind: 'ps-missing' } }, /processes: ps not found/],
      [{ ok: false, error: { kind: 'other', message: 'ps timed out' } }, /processes: ps timed out/],
      [{ ok: true, data: { ...(PROCS.ok ? PROCS.data : { list: [] }), partial: true } }, /\(some processes not readable\)/],
      [{ ok: true, data: { list: [], partial: false } }, /no agents or servers running/],
    ];
    for (const [processes, re] of cases) {
      const out = render({ processes, showProcesses: true, width: 60 });
      assert.match(out, re);
      assert.match(out, /CHANGES 3/);
    }
    // With the detail view off an error stays in the heading, so the layout keeps its rows.
    assert.match(render({ processes: { ok: false, error: { kind: 'lsof-missing' } }, width: 60 }), /WORKTREES 2 · processes: lsof not found/);
    assert.doesNotMatch(render({ processes: { ok: true, data: { list: [], partial: true } }, width: 60 }), /not readable/);
  });

  it('strips escape sequences from process names', () => {
    const evil = { ok: true as const, data: { partial: false, list: [proc({ pid: 7, kind: 'server', agent: undefined, command: 'x\x1b]0;owned\x07y' })] } };
    const out = render({ processes: evil, showProcesses: true, width: 60 });
    assert.equal(out.includes('\x1b]'), false);
    assert.match(out, /■ xy/);
  });

  it('fits the key bar to the pane, dropping words before keys', () => {
    assert.match(render({ width: 80 }), /j\/k enter open \/ find o ide r refresh p processes q quit/);
    assert.match(render({ width: 40 }), /j\/k enter open \/ find o r p q quit/);
    for (const width of [20, 30, 40, 60, 80]) {
      const bar = plain(render({ width })).filter((l) => /quit|j\/k/.test(l)).at(-1)!;
      assert.ok([...bar].length <= width, `key bar too wide at ${width}: ${bar}`);
    }
  });
});

describe('process model', () => {
  it('formats endpoints: port only for any address or loopback', () => {
    assert.equal(endpointLabel({ address: '*', port: 3000 }), ':3000');
    assert.equal(endpointLabel({ address: '127.0.0.1', port: 5173 }), ':5173');
    assert.equal(endpointLabel({ address: '[::1]', port: 8080 }), ':8080');
    assert.equal(endpointLabel({ address: '0.0.0.0', port: 80 }), ':80');
    assert.equal(endpointLabel({ address: '192.168.1.5', port: 3000 }), '192.168.1.5:3000');
    assert.equal(endpointLabel({ address: 'fe80::1', port: 3000 }), '[fe80::1]:3000');
    assert.equal(endpointsLabel([{ address: '*', port: 3000 }, { address: '::', port: 3000 }, { address: '10.0.0.2', port: 9229 }]), ':3000 10.0.0.2:9229');
  });

  it('summarizes counts with singular and plural, leaving out zeros', () => {
    assert.equal(processSummary({ agents: 1, servers: 0 }), '1 agent');
    assert.equal(processSummary({ agents: 0, servers: 2 }), '2 servers');
    assert.equal(processSummary({ agents: 3, servers: 1 }), '3 agents · 1 server');
    assert.equal(processSummary({ agents: 0, servers: 0 }), '');
  });

  it('lays out process rows by worktree, with one row for +N more', () => {
    const wts = info().worktrees;
    assert.ok(wts.ok);
    const list = [proc({ pid: 1, worktree: '/work/app-wt/hotfix' }), proc({ pid: 2 }), server(3), server(4)];
    const all = layoutProcesses(list, wts.data, 10);
    assert.deepEqual([...all.byWorktree.get('/work/app')!.map((p) => p.pid)], [2, 3, 4]);
    assert.equal(all.hidden, 0);
    const cut = layoutProcesses(list, wts.data, 3);
    assert.deepEqual([...cut.byWorktree.get('/work/app')!.map((p) => p.pid)], [2, 3]);
    assert.equal(cut.byWorktree.has('/work/app-wt/hotfix'), false);
    assert.equal(cut.hidden, 2);
    // Processes of a worktree that is not shown are counted, not lost.
    assert.equal(layoutProcesses(list, wts.data.slice(0, 1), 10).hidden, 1);
  });

  it('budgets process rows only with the detail view on, capped, never below three file rows', () => {
    const base = info();
    assert.ok(base.status.ok);
    const many = info({ status: { ok: true, data: { ...base.status.data, files: Array.from({ length: 50 }, (_, i) => ({ ...files[0]!, path: `f${i}` })) } } });
    const procs: Section<Processes, ProcessesError> = { ok: true, data: { partial: true, list: Array.from({ length: 30 }, (_, i) => server(i)) } };
    assert.deepEqual(budget(40, many, PR, processDemand(procs, false)), budget(40, many, PR));
    assert.deepEqual(processDemand(undefined, true), { rows: 0, notes: 0 });
    assert.deepEqual(processDemand(procs, true), { rows: 30, notes: 1 });
    assert.deepEqual(processDemand({ ok: false, error: { kind: 'ps-missing' } }, true), { rows: 0, notes: 1 });
    const tall = budget(60, many, PR, processDemand(procs, true));
    assert.equal(tall.processes, MAX_PROCESS_ROWS);
    assert.equal(tall.processNotes, 1);
    assert.ok(tall.files < budget(60, many, PR).files);
    for (let h = FIXED_ROWS; h < 40; h++) {
      const b = budget(h, many, PR, processDemand(procs, true));
      assert.ok(b.files >= 3, `files ${b.files} at height ${h}`);
      assert.ok(b.processes <= MAX_PROCESS_ROWS);
    }
    // No room at all: no process rows, files keep their minimum.
    const tiny = budget(FIXED_ROWS, many, PR, processDemand(procs, true));
    assert.equal(tiny.processes, 0);
    assert.equal(tiny.processNotes, 0);
    assert.equal(tiny.files, 3);
  });

  it('picks the most verbose key bar that fits', () => {
    assert.equal(keyBarText(keyBar(80)), 'j/k enter open / find o ide r refresh p processes q quit');
    assert.equal(keyBarText(keyBar(56)), 'j/k enter open / find o ide r refresh p processes q quit');
    assert.equal(keyBarText(keyBar(55)), 'j/k enter open / find o ide r refresh p procs q quit');
    assert.equal(keyBarText(keyBar(51)), 'j/k enter open / find o r refresh p q quit');
    assert.equal(keyBarText(keyBar(41)), 'j/k enter open / find o r p q quit');
    assert.equal(keyBarText(keyBar(20)), 'j/k enter / o r p q');
    assert.equal(keyBarText(keyBar(5)), 'j/k enter / o r p q');
  });
});

describe('focused sections', () => {
  it('clamps a stale commit offset and keeps the heading and back key visible', () => {
    const out = render({ height: 3, focus: { section: 'commits', offset: 100 } });
    assert.match(out, /COMMITS/);
    assert.match(out, /2222222/);
    assert.doesNotMatch(out, /1111111/);
    assert.match(out, /esc back/);
  });

  it('scrolls through individual process rows under the worktree', () => {
    const list = Array.from({ length: 10 }, (_, i) => proc({ pid: 2000 + i, worktree: '/work/app' }));
    const out = render({ height: 4, width: 70, focus: { section: 'worktrees', offset: 10 }, processes: { ok: true, data: { list, partial: false } }, showProcesses: true });
    assert.match(out, /pid 2009/);
    assert.match(out, /hotfix/);
    assert.doesNotMatch(out, /pid 2000/);
  });
});

it('warns only when the open PR points to a different commit', () => {
  const panel = (headSha: string) => render({ pr: { ok: true, data: { ...PR.data, headSha } } });
  assert.match(panel('b'.repeat(40)), /HEAD differs/);
  assert.doesNotMatch(panel('a'.repeat(40)), /HEAD differs/);
});

describe('alerts and the recap', () => {
  const recap: Recap = {
    hiddenMs: 600_000,
    files: { added: [files[2]!], updated: [], cleared: ['a', 'b'] },
    commits: [{ sha: '3'.repeat(40), shortSha: '3333333', subject: 'x', time: 1 }],
    moreCommits: true,
    steps: [{ pid: 1, text: 'code' }],
    checks: { forge: 'github', number: 42, after: { pass: 5, fail: 1, pending: 2, failing: ['test (macos)'] }, newlyFailing: ['test (macos)'] },
    unknown: [],
  };

  it('shows both above the changes, one fact per row', () => {
    const out = render({ recap });
    assert.match(out, /ATTENTION 1 PR #42 · 1 failed check/);
    assert.match(out, /SINCE YOU LEFT 10m · esc dismiss\n 1\+ new commits\n 1 file changed, 2 cleared\n 1 step completed\n checks ✔5 ✖1 ●2/);
    assert.ok(out.indexOf('SINCE YOU LEFT') < out.indexOf('CHANGES 3'));
  });

  it('says nothing without a recap or an alert', () => {
    const out = render({ pr: { ok: false, error: { kind: 'no-pr' } } });
    assert.doesNotMatch(out, /ATTENTION|SINCE YOU LEFT/);
  });

  it('never draws text over text: at every height that fits the lists and two notices, each row is whole', () => {
    // 21 rows: what the sections need at least for this data (FIXED_ROWS, PR 3, worktrees 2, files 3, commits 2); the alert takes the gap above the commits.
    for (let height = 21; height <= 40; height++) {
      const lines = render({ recap, height }).split('\n').map((l) => l.trim());
      for (const start of ['ATTENTION 1 PR #42 · 1 failed check', 'CHANGES 3', 'COMMITS since', 'PR #42', 'OPEN ✔5', 'WORKTREES 2', 'hotfix']) {
        assert.ok(lines.some((l) => l.startsWith(start)), `height ${height}: no "${start}" row`);
      }
      const at = lines.findIndex((l) => l.startsWith('SINCE YOU LEFT'));
      if (height >= 23) assert.ok(at > 0, `height ${height}: no recap`);
      if (lines[at]?.endsWith('esc dismiss')) assert.equal(lines[at + 4], 'checks ✔5 ✖1 ●2', `height ${height}`);
    }
  });

  it('keeps every heading whole over an empty commit list, with and without an alert', () => {
    const commits: GitInfo['commits'] = { ok: true, data: { mode: 'range', base: 'origin/main', truncated: false, commits: [] } };
    const status = info().status;
    assert.ok(status.ok);
    const many = Array.from({ length: 40 }, (_, i): ChangedFile => ({ path: `f${i}.txt`, kind: 'modified', staged: false, unstaged: true, added: 1, deleted: 1 }));
    const quiet: Section<PullRequest, PrError> = { ok: true, data: { ...(PR.ok ? PR.data : assert.fail()), checks: { pass: 5, fail: 0, pending: 0, failing: [] } } };
    for (const list of [files, many]) {
      const data = info({ commits, status: { ok: true, data: { ...status.data, files: list } } });
      for (const [pr, least] of [[quiet, 19], [PR, 20]] as const) {
        for (let height = least; height <= 70; height++) {
          const lines = render({ info: data, pr, height }).split('\n').map((l) => l.trim());
          for (const start of [`CHANGES ${list.length}`, 'COMMITS since', 'none ahead', 'PR #42', 'OPEN ✔5', 'WORKTREES 2', 'hotfix']) {
            assert.ok(lines.some((l) => l.startsWith(start)), `${list.length} files, height ${height}: no "${start}" row`);
          }
        }
      }
    }
  });

  it('keeps a message of several lines on the key bar\'s one row', () => {
    const lines = render({ status: { text: 'xdg-open: no handler\ntry another', tone: 'error' } }).split('\n');
    assert.equal(lines.at(-1)!.trim(), 'xdg-open: no handler try another');
  });

  it('gives the first alert a row before the recap, and the recap before the other alerts', () => {
    const at = (room: number) => noticeBudget(FIXED_ROWS + 3 + 2 + 3 + 2 + room, info(), PR, 5, 4);
    assert.deepEqual(at(0), { alerts: 1, recap: 'none', gap: false, rows: 1, tight: true });
    assert.deepEqual(at(1), { alerts: 1, recap: 'none', gap: false, rows: 1 });
    assert.deepEqual(at(2), { alerts: 1, recap: 'line', gap: false, rows: 2 });
    assert.deepEqual(at(4), { alerts: 3, recap: 'line', gap: false, rows: 4 });
    assert.deepEqual(at(6), { alerts: 1, recap: 'full', gap: false, rows: 6 });
    assert.deepEqual(at(20), { alerts: 3, recap: 'full', gap: true, rows: 9 });
    assert.equal(noticeBudget(40, info(), PR, 0, 0).rows, 0);
  });
});
