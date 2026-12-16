import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { render } from 'ink';
import { createElement } from 'react';
import { execRunner, type ExecResult, type Runner } from '../src/core/exec.js';
import type { GitInfo } from '../src/report/snapshot.js';
import type { Processes, ProcessesError, Section } from '../src/core/types.js';
import { openPullRequest } from '../src/open/open.js';
import { App, type ProcessesReader } from '../src/ui/App.js';
import { git, repo, ROOT, tempDir } from './helpers.js';

/** A terminal for Ink: keys go in through `stdin`, every frame is kept. */
function terminal() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const frames: string[] = [];
  const stdout = Object.assign(
    new Writable({
      write(chunk, _enc, done) {
        frames.push(String(chunk).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
        done();
      },
    }),
    { isTTY: true, columns: 60, rows: 30 },
  );
  return { stdin, stdout, frames };
}

/** Resolves once `test` holds, or fails after `ms`: waits on the app, never sleeps a fixed time. */
async function until(test: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const prJson = (number: number, title: string): string => {
  const raw = JSON.parse(readFileSync(join(ROOT, 'test', 'fixtures', 'pr-draft-no-checks.json'), 'utf8')) as Record<string, unknown>;
  return JSON.stringify({ ...raw, number, title });
};

/** One PR per branch, answered by a fake gh; git is real. */
function runnerFor(prs: Record<string, number>, opts: { gate?: () => Promise<void>; ghGate?: (branch: string) => Promise<void> } = {}) {
  const gh: string[] = [];
  const runner: Runner = async (program, args, o) => {
    if (program === 'gh') {
      const branch = String(args[2]);
      gh.push(branch);
      await opts.ghGate?.(branch);
      const n = prs[branch];
      const r: ExecResult = n ? { code: 0, stdout: prJson(n, `pr of ${branch}`), stderr: '' } : { code: 1, stdout: '', stderr: `no pull requests found for branch "${branch}"` };
      return r;
    }
    if (args[0] === 'status' && opts.gate) await opts.gate();
    return execRunner(program, args, o);
  };
  return { runner, gh };
}

describe('panel app', () => {
  it('never shows the previous branch PR under a new branch, and r fetches the new one', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    // gh answers for feat/b only once the panel has drawn feat/b: the window where a stale PR would show.
    let releaseB: () => void = () => {};
    const heldB = new Promise<void>((r) => (releaseB = r));
    const { runner, gh } = runnerFor({ main: 1, 'feat/b': 2 }, { ghGate: (b) => (b === 'feat/b' ? heldB : Promise.resolve()) });
    const t = terminal();
    const app = render(createElement(App, { dir, runner }), { stdin: t.stdin as never, stdout: t.stdout as never, debug: true, patchConsole: false, exitOnCtrlC: false });
    try {
      await until(() => t.frames.some((f) => f.includes('pr of main')), 'the PR of main');
      git(dir, 'checkout', '-q', '-b', 'feat/b');
      t.stdin.write('r');
      await until(() => t.frames.some((f) => f.includes('feat/b')), 'the feat/b header');
      assert.ok(t.frames.some((f) => f.includes('feat/b') && f.includes('loading…')), 'no loading state under feat/b');
      releaseB();
      await until(() => t.frames.some((f) => f.includes('pr of feat/b')), 'the PR of feat/b');
      const mixed = t.frames.filter((f) => f.includes('feat/b') && f.includes('pr of main'));
      assert.deepEqual(mixed, [], 'a frame showed main\'s PR under feat/b');
      assert.ok(gh.includes('feat/b'));
    } finally {
      app.unmount();
    }
  });

  it('r during a refresh waits for that refresh before asking gh', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    let open = true;
    let release: () => void = () => {};
    const gate = () => (open ? Promise.resolve() : new Promise<void>((r) => (release = r)));
    const { runner, gh } = runnerFor({ main: 1, 'feat/b': 2 }, { gate });
    const t = terminal();
    const app = render(createElement(App, { dir, runner }), { stdin: t.stdin as never, stdout: t.stdout as never, debug: true, patchConsole: false, exitOnCtrlC: false });
    try {
      await until(() => t.frames.some((f) => f.includes('pr of main')), 'the PR of main');
      git(dir, 'checkout', '-q', '-b', 'feat/b');
      open = false;
      const before = gh.length;
      // The first r starts a refresh that blocks in `git status`; the second arrives while it runs.
      t.stdin.write('r');
      await until(() => t.frames.some((f) => f.includes('refreshing')), 'the refresh to start');
      t.stdin.write('r');
      await new Promise((r) => setImmediate(r));
      assert.equal(gh.length, before, 'gh was asked before the refresh finished');
      open = true;
      release();
      await until(() => t.frames.some((f) => f.includes('pr of feat/b')), 'the PR of feat/b');
      assert.deepEqual(gh.slice(before).filter((b) => b === 'main'), [], 'gh was asked for the old branch');
    } finally {
      app.unmount();
    }
  });
});

/**
 * A processes reader that answers one agent in the repository's root, and
 * holds each read until the test releases it when `hold` is set.
 */
function fakeProcesses(opts: { hold?: boolean } = {}) {
  const state = { calls: 0, inFlight: 0, maxInFlight: 0, release: [] as (() => void)[] };
  const read: ProcessesReader = async (info: GitInfo) => {
    state.calls++;
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    if (opts.hold) await new Promise<void>((r) => state.release.push(r));
    state.inFlight--;
    const root = info.repo.ok ? info.repo.data.root : '';
    const result: Section<Processes, ProcessesError> = {
      ok: true,
      data: { partial: false, list: [{ pid: 4242, startedAt: Date.now() - 3.5 * 60_000, kind: 'agent', agent: 'claude', command: 'claude', cwd: root, worktree: root, endpoints: [] }] },
    };
    return result;
  };
  return { read, state };
}

/** Counts `git status` runs, so a test can tell the git refresh kept going. */
function countingRunner() {
  const counts = { status: 0 };
  const runner: Runner = (program, args, o) => {
    if (program === 'gh') return Promise.resolve({ code: 1, stdout: '', stderr: 'no pull requests found for branch "main"' });
    if (args[0] === 'status') counts.status++;
    return execRunner(program, args, o);
  };
  return { runner, counts };
}

const start = (dir: string, runner: Runner, readProcesses: ProcessesReader) => {
  const t = terminal();
  const app = render(createElement(App, { dir, runner, readProcesses }), { stdin: t.stdin as never, stdout: t.stdout as never, debug: true, patchConsole: false, exitOnCtrlC: false });
  return { t, app };
};

describe('panel app processes', () => {
  it('reads processes apart from git, one read at a time, coalescing requests', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { runner, counts } = countingRunner();
    const procs = fakeProcesses({ hold: true });
    const { t, app } = start(dir, runner, procs.read);
    try {
      await until(() => procs.state.calls === 1, 'the first processes read');
      // The read is held: git refreshes (two r) still run and finish, and ask for processes twice more.
      const before = counts.status;
      t.stdin.write('r');
      await until(() => counts.status > before && !t.frames.at(-1)!.includes('refreshing'), 'the first git refresh');
      const mid = counts.status;
      t.stdin.write('r');
      await until(() => counts.status > mid && !t.frames.at(-1)!.includes('refreshing'), 'the second git refresh');
      assert.equal(procs.state.calls, 1, 'a second read started while one was running');
      // Pending first read: nothing about processes on screen.
      assert.doesNotMatch(t.frames.at(-1)!, /[◆■]|agent/);
      procs.state.release.shift()!();
      await until(() => procs.state.calls === 2, 'the coalesced rerun');
      procs.state.release.shift()!();
      await until(() => t.frames.at(-1)!.includes('1 agent'), 'the processes summary');
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      assert.equal(procs.state.calls, 2, 'the requests made during the read were not merged into one rerun');
      assert.equal(procs.state.maxInFlight, 1);
    } finally {
      app.unmount();
    }
  });

  it('p shows and hides the process rows, r reads the processes again', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { runner } = countingRunner();
    const procs = fakeProcesses();
    const { t, app } = start(dir, runner, procs.read);
    try {
      await until(() => t.frames.at(-1)!.includes('◆1'), 'the per-worktree count');
      assert.doesNotMatch(t.frames.at(-1)!, /pid 4242/);
      assert.match(t.frames.at(-1)!, /p processes/);
      t.stdin.write('p');
      await until(() => /◆ claude {2}pid 4242 {2}3m/.test(t.frames.at(-1)!), 'the process row');
      t.stdin.write('p');
      await until(() => !t.frames.at(-1)!.includes('pid 4242'), 'the process row to go');
      const calls = procs.state.calls;
      t.stdin.write('r');
      await until(() => procs.state.calls > calls, 'a processes read after r');
    } finally {
      app.unmount();
    }
  });

  it('reads the processes again when a refresh finds other worktrees', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { runner } = countingRunner();
    const procs = fakeProcesses();
    const { t, app } = start(dir, runner, procs.read);
    try {
      await until(() => procs.state.calls === 1 && t.frames.at(-1)!.includes('WORKTREES 1'), 'the first read');
      // The watcher sees the new worktree under .git: no key pressed, long before the 10 s poll.
      git(dir, 'worktree', 'add', '-q', join(tempDir(), 'wt'), '-b', 'feat/wt');
      await until(() => t.frames.at(-1)!.includes('WORKTREES 2'), 'the new worktree');
      await until(() => procs.state.calls === 2, 'a processes read for the new worktree', 3_000);
    } finally {
      app.unmount();
    }
  });
});

describe('panel focus and PR shortcut', () => {
  it('switches sections and returns to the overview', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const { runner } = runnerFor({ main: 1 });
    const links: string[] = [];
    const intercept: Runner = async (program, args, opts) => {
      if (program !== 'open' && program !== 'xdg-open') return runner(program, args, opts);
      links.push(...args);
      return { code: 0, stdout: '', stderr: '' };
    };
    const { t, app } = start(dir, intercept, fakeProcesses().read);
    try {
      const shown = (text: string) => t.frames.at(-1)?.includes(text) === true;
      await until(() => shown('pr of main'), 'PR');
      t.stdin.write('b');
      await until(() => links.length > 0, 'PR link');
      assert.deepEqual(links, ['https://github.com/example/repo/pull/7']);
      t.stdin.write('a');
      await until(() => shown('AGENTS') && shown('esc back'), 'agent focus');
      assert.ok(!shown('CHANGES'));
      t.stdin.write('w');
      await until(() => shown('WORKTREES'), 'worktree focus');
      t.stdin.write('c');
      await until(() => shown('COMMITS') || shown('RECENT'), 'commit focus');
      t.stdin.write('f');
      await until(() => shown('CHANGES') && shown('esc back'), 'file focus');
      t.stdin.write('\x1b');
      await until(() => shown('pr of main') && shown('CHANGES'), 'overview');
    } finally {
      app.unmount();
    }
  });

  it('only hands web links without credentials to the browser as a single argument', async () => {
    const calls: string[][] = [];
    const runner: Runner = async (_program, args) => {
      calls.push([...args]);
      return { code: 0, stdout: '', stderr: '' };
    };
    for (const bad of ['file:///tmp/file', 'javascript:alert(1)', 'https://name@example.org/', 'broken']) {
      await assert.rejects(openPullRequest(bad, '.', runner), /invalid/);
    }
    const url = 'https://example.org/pull/42?a=1&b=2';
    await openPullRequest(url, '.', runner);
    assert.deepEqual(calls, [[url]]);
  });
});

it('opens the selected diff and returns to the same file with escape', async () => {
  const dir = repo({ 'a.txt': 'first\n', 'b.txt': 'second\n' }, { commit: false });
  const t = terminal();
  const { runner } = runnerFor({});
  const app = render(createElement(App, { dir, runner }), {
    stdin: t.stdin as never, stdout: t.stdout as never, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await until(() => t.frames.some((f) => f.includes('CHANGES 2')), 'changed files');
    // One batch, as key repeat or `rex send jd` delivers it.
    t.stdin.write('jd');
    await until(() => t.frames.some((f) => f.includes('DIFF') && f.includes('+second')), 'diff content');
    const before = t.frames.length;
    t.stdin.write('\x1b');
    await until(() => t.frames.slice(before).some((f) => /▸.*b\.txt/.test(f)), 'restored cursor');
  } finally {
    app.unmount();
  }
});

describe('since you left', () => {
  it('sums up what changed while the panel was hidden, until esc', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    let placement = 'placed';
    let listings = 0;
    const { runner } = runnerFor({ main: 1 });
    const rex: Runner = async (program, args, opts) => {
      if (args[1] !== 'block') return runner(program, args, opts);
      assert.deepEqual(args, ['--autostart=false', 'block', 'ls', '-s', 'block:panel', '--json']);
      listings++;
      return { code: 0, stdout: JSON.stringify({ blocks: [{ block_id: 'block:panel', placement }] }), stderr: '' };
    };
    const t = terminal();
    const app = render(createElement(App, { dir, block: 'block:panel', runner: rex, readProcesses: fakeProcesses().read }), {
      stdin: t.stdin as never, stdout: t.stdout as never, debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const last = (): string => t.frames.at(-1) ?? '';
    try {
      await until(() => last().includes('pr of main'), 'the first PR');
      placement = 'detached';
      const seen = listings;
      // The second listing from here starts only after the first one, which saw the hide, was handled.
      await until(() => listings >= seen + 2, 'the hide to be noticed');
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'made while hidden');
      assert.ok(!last().includes('SINCE YOU LEFT'));
      placement = 'placed';
      await until(() => last().includes('SINCE YOU LEFT'), 'the recap');
      assert.match(last(), /1 new commit\b/);
      t.stdin.write('\x1b');
      await until(() => !last().includes('SINCE YOU LEFT'), 'the recap to go');
      assert.match(last(), /pr of main/);
    } finally {
      app.unmount();
    }
  });

  it('leaves out what changed after the panel came back, while the forge was still answering', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    let placement = 'placed';
    let listings = 0;
    let held = false;
    let waiting = 0;
    let release = (): void => {};
    const gate = new Promise<void>((r) => (release = r));
    const { runner } = runnerFor({ main: 1 }, {
      ghGate: async () => {
        if (!held) return;
        waiting++;
        await gate;
      },
    });
    const rex: Runner = async (program, args, opts) => {
      if (args[1] !== 'block') return runner(program, args, opts);
      listings++;
      return { code: 0, stdout: JSON.stringify({ blocks: [{ block_id: 'block:panel', placement }] }), stderr: '' };
    };
    const t = terminal();
    const app = render(createElement(App, { dir, block: 'block:panel', runner: rex, readProcesses: fakeProcesses().read }), {
      stdin: t.stdin as never, stdout: t.stdout as never, debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    const last = (): string => t.frames.at(-1) ?? '';
    try {
      await until(() => last().includes('pr of main'), 'the first PR');
      placement = 'detached';
      const seen = listings;
      await until(() => listings >= seen + 2, 'the hide to be noticed');
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'made while hidden');
      held = true;
      placement = 'placed';
      await until(() => waiting > 0, 'the PR read after the show');
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'made after the return');
      await until(() => last().includes('made after the return'), 'the later commit on screen');
      release();
      await until(() => last().includes('SINCE YOU LEFT'), 'the recap');
      assert.match(last(), /1 new commit\b/);
    } finally {
      release();
      app.unmount();
    }
  });
});
