import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { render } from 'ink';
import { createElement } from 'react';
import { execRunner, type ExecResult, type Runner } from '../src/exec.js';
import { App } from '../src/ui/App.js';
import { git, repo, ROOT } from './helpers.js';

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
