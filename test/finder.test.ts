import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { type Key, render } from 'ink';
import { createElement } from 'react';
import { fuzzyMatch, rankPaths } from '../src/open/fuzzy.js';
import { readProjectFiles } from '../src/repo/git.js';
import { openDetached, openerCandidates, openerFrom } from '../src/open/open.js';
import { matchFiles } from '../src/commands/openCmd.js';
import { readSavedOpener, saveOpener, savedOpenerPath } from '../src/open/openerStore.js';
import { App } from '../src/ui/App.js';
import { finderKey, type FinderState } from '../src/ui/finderModel.js';
import { repo, ROOT, tempDir, write } from './helpers.js';

const CLI = join(ROOT, 'src', 'cli.ts');
const TSX = import.meta.resolve('tsx');

const NO_KEY: Key = {
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  home: false,
  end: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
  super: false,
  hyper: false,
  capsLock: false,
  numLock: false,
};

/** An executable that appends its arguments, one per line, to `log`. */
function recorder(name: string): { bin: string; log: string } {
  const dir = tempDir();
  const bin = join(dir, name);
  const log = join(dir, 'args.log');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
}

async function until(test: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('fuzzy matching', () => {
  it('matches an ordered subsequence and reports where', () => {
    assert.deepEqual(fuzzyMatch('src/app.ts', 'sat')?.positions.length, 3);
    assert.equal(fuzzyMatch('src/app.ts', 'tas'), undefined);
    assert.deepEqual(fuzzyMatch('a.ts', '')?.positions, []);
    assert.deepEqual(fuzzyMatch('src/app.ts', 'app')?.positions, [4, 5, 6]);
  });

  it('prefers the file name, word starts and runs; smart case', () => {
    assert.deepEqual(
      rankPaths(['src/app/index.ts', 'src/ui/App.tsx', 'docs/a-p-p.md'], 'app').map((m) => m.path),
      ['src/ui/App.tsx', 'src/app/index.ts', 'docs/a-p-p.md'],
    );
    assert.equal(fuzzyMatch('src/app.ts', 'App'), undefined);
    assert.ok(fuzzyMatch('src/App.ts', 'App'));
    assert.deepEqual(rankPaths(['b', 'a', 'c'], '').map((m) => m.path), ['b', 'a', 'c']);
    assert.equal(rankPaths(['a1', 'a2', 'a3'], 'a', 2).length, 2);
  });

  it('takes an exact path over fuzzy matches on the command line', () => {
    assert.deepEqual(matchFiles(['a/b.ts', 'b.ts'], 'b.ts', 5), ['b.ts']);
    assert.deepEqual(matchFiles(['a/b.ts', 'x.md'], 'bts', 5), ['a/b.ts']);
  });
});

describe('finder keys', () => {
  const base: FinderState = { query: '', sel: 0, files: ['a', 'b'] };

  it('types, deletes, moves, closes and submits', () => {
    let s = finderKey(base, 'ab', NO_KEY, 2).state;
    assert.equal(s.query, 'ab');
    s = finderKey(s, '', { ...NO_KEY, downArrow: true }, 2).state;
    s = finderKey(s, '', { ...NO_KEY, downArrow: true }, 2).state;
    assert.equal(s.sel, 1, 'the selection stays on the last result');
    s = finderKey(s, '', { ...NO_KEY, backspace: true }, 2).state;
    assert.deepEqual([s.query, s.sel], ['a', 0]);
    assert.equal(finderKey(s, 'u', { ...NO_KEY, ctrl: true }, 2).state.query, '');
    assert.equal(finderKey(s, '', { ...NO_KEY, escape: true }, 2).action, 'close');
    assert.equal(finderKey(s, '', { ...NO_KEY, return: true }, 2).action, 'submit');
  });

  it('submits a batch that ends with a carriage return, and drops control characters', () => {
    const r = finderKey(base, 'app\r', NO_KEY, 2);
    assert.deepEqual([r.state.query, r.action], ['app', 'submit']);
    assert.equal(finderKey(base, 'a\x1b[Zb\n', NO_KEY, 2).state.query, 'a[Zb');
    assert.equal(finderKey(base, 'x'.repeat(500), NO_KEY, 2).state.query.length, 200);
  });
});

describe('project files', () => {
  it('lists tracked and untracked files, not ignored ones, and caps the list', async () => {
    const dir = repo({ '.gitignore': '*.log\n', 'src/a.ts': 'a\n' });
    write(dir, { 'b.ts': 'b\n', 'c.log': 'c\n' });
    const all = await readProjectFiles(dir);
    assert.deepEqual([...all.paths].sort(), ['.gitignore', 'b.ts', 'src/a.ts']);
    assert.equal(all.truncated, false);
    const cut = await readProjectFiles(dir, undefined, 2);
    assert.equal(cut.paths.length, 2);
    assert.equal(cut.truncated, true);
  });
});

describe('openers', () => {
  it('tells terminal editors from apps, and needs rex-nvim to exist', () => {
    assert.deepEqual(openerFrom('nvim'), { kind: 'terminal', label: 'nvim', command: 'nvim' });
    assert.deepEqual(openerFrom(' code -r '), { kind: 'gui', label: 'code', command: 'code -r' });
    assert.throws(() => openerFrom('rex-nvim', { REX_INFO_REX_NVIM: '' }), /rex-nvim not found/);
    assert.throws(() => openerFrom('  '), /empty/);
  });

  it('offers REX_INFO_OPENER first, then rex-nvim, IDEs in PATH and the editor, once each', () => {
    const bin = tempDir();
    for (const name of ['zed', 'code']) {
      writeFileSync(join(bin, name), '#!/bin/sh\n');
      chmodSync(join(bin, name), 0o755);
    }
    const env = { PATH: bin, REX_INFO_OPENER: 'code -r', REX_INFO_REX_NVIM: '/x/rex-nvim', EDITOR: 'vim' };
    assert.deepEqual(openerCandidates(env).map((o) => o.label), ['code', 'rex-nvim', 'zed', 'vim']);
    assert.deepEqual(openerCandidates({ PATH: '', REX_INFO_REX_NVIM: '' }), []);
  });

  it('saves the chosen opener privately and offers it after REX_INFO_OPENER', async () => {
    const env = { REX_INFO_STATE_DIR: tempDir(), PATH: '', REX_INFO_REX_NVIM: '' };
    assert.equal(await readSavedOpener(env), undefined);
    await saveOpener({ kind: 'gui', label: 'zed', command: 'zed -n' }, env);
    assert.equal(await readSavedOpener(env), 'zed -n');
    assert.equal(statSync(savedOpenerPath(env)).mode & 0o777, 0o600);
    assert.equal(statSync(join(env.REX_INFO_STATE_DIR, 'prefs')).mode & 0o777, 0o700);
    await saveOpener({ kind: 'rex-nvim', label: 'rex-nvim', bin: '/x/rex-nvim' }, env);
    assert.equal(await readSavedOpener(env), 'rex-nvim');
    assert.deepEqual(openerCandidates({ ...env, EDITOR: 'vim' }, 'zed -n').map((o) => o.label), ['zed', 'vim']);
    assert.deepEqual(openerCandidates({ ...env, REX_INFO_OPENER: 'code', EDITOR: 'vim' }, 'zed').map((o) => o.label), ['code', 'zed', 'vim']);
  });

  it('refuses a saved opener behind a symlink or in a directory open to others', () => {
    const env = { REX_INFO_STATE_DIR: tempDir() };
    const prefs = join(env.REX_INFO_STATE_DIR, 'prefs');
    mkdirSync(prefs, { mode: 0o700 });
    const planted = join(tempDir({ 'cmd': 'evil\n' }), 'cmd');
    symlinkSync(planted, join(prefs, 'opener'));
    assert.throws(() => readSavedOpener(env), /not a regular file/);
    const open = { REX_INFO_STATE_DIR: tempDir() };
    mkdirSync(join(open.REX_INFO_STATE_DIR, 'prefs'));
    chmodSync(join(open.REX_INFO_STATE_DIR, 'prefs'), 0o755);
    write(open.REX_INFO_STATE_DIR, { 'prefs/opener': 'evil\n' });
    assert.throws(() => readSavedOpener(open), /accessible to other users/);
  });

  it('starts an app detached, with the file as one argument', async () => {
    const { bin, log } = recorder('fakeide');
    const dir = tempDir({ 'a b.ts': 'x\n' });
    await openDetached(`${bin} -r`, join(dir, 'a b.ts'));
    await until(() => existsSync(log), 'the app to run');
    assert.deepEqual(readFileSync(log, 'utf8').split('\n').filter(Boolean), ['-r', join(dir, 'a b.ts')]);
    await assert.rejects(openDetached(join(dir, 'missing'), join(dir, 'a b.ts')), /missing failed/);
  });
});

describe('open command', () => {
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ['--import', TSX, CLI, ...args], { cwd: tempDir(), encoding: 'utf8', input: '', env: { ...process.env, REX_INFO_REX_NVIM: '', ...env } });

  it('opens the best match with --with, lists matches, and fails when none match', async () => {
    const dir = repo({ 'src/ui/App.tsx': 'x\n', 'src/app/index.ts': 'y\n' });
    const { bin, log } = recorder('fakeide');
    const r = cli(['open', '-C', dir, '--with', bin, 'app']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'opened src/ui/App.tsx with fakeide\n');
    await until(() => existsSync(log), 'the app to run');
    assert.deepEqual(readFileSync(log, 'utf8').split('\n').filter(Boolean), [join(dir, 'src/ui/App.tsx')]);

    const list = cli(['open', '-C', dir, '--list', 'app']);
    assert.equal(list.status, 0, list.stderr);
    assert.deepEqual(list.stdout.split('\n').filter(Boolean), ['src/ui/App.tsx', 'src/app/index.ts']);

    const none = cli(['open', '-C', dir, '--list', 'zzz']);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no file matches "zzz"/);
  });

  it('uses the opener the panel saved when nothing else names one', () => {
    const dir = repo({ 'a.ts': 'x\n' });
    const { bin } = recorder('savedide');
    const state = tempDir();
    mkdirSync(join(state, 'prefs'), { mode: 0o700 });
    write(state, { 'prefs/opener': `${bin}\n` });
    const r = cli(['open', '-C', dir, 'a.ts'], { REX_INFO_STATE_DIR: state, REX_INFO_OPENER: '' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /opened a\.ts with savedide/);
  });

  it('uses REX_INFO_OPENER, refuses a terminal editor without a terminal, and checks usage', () => {
    const dir = repo({ 'a.ts': 'x\n' });
    const { bin } = recorder('fakeide');
    assert.match(cli(['open', '-C', dir, 'a.ts'], { REX_INFO_OPENER: bin }).stdout, /opened a\.ts with fakeide/);
    const term = cli(['open', '-C', dir, '--with', 'vim', 'a.ts']);
    assert.equal(term.status, 1);
    assert.match(term.stderr, /vim runs in a terminal/);
    assert.equal(cli(['open', '-C', dir]).status, 64);
    assert.equal(cli(['open', '-C', dir, 'a', 'b']).status, 64);
    assert.equal(cli(['open', '-C', dir, '--with=', 'a']).status, 64);
  });
});

describe('panel finder', () => {
  it('/ lists the files, typing filters, enter opens with the opener, o switches it', async () => {
    const dir = repo({ 'src/aa.ts': 'a\n', 'src/bb.ts': 'b\n' });
    const { bin, log } = recorder('fakeide');
    const saved = { opener: process.env.REX_INFO_OPENER, nvim: process.env.REX_INFO_REX_NVIM, path: process.env.PATH };
    // A second opener on every machine, so `o` always has somewhere to go.
    const extra = recorder('zed');
    process.env.PATH = `${join(extra.bin, '..')}:${process.env.PATH ?? ''}`;
    process.env.REX_INFO_OPENER = bin;
    process.env.REX_INFO_REX_NVIM = '';
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const frames: string[] = [];
    const stdout = Object.assign(
      new Writable({
        write(chunk, _enc, done) {
          frames.push(String(chunk).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
          done();
        },
      }),
      { isTTY: true, columns: 60, rows: 20 },
    );
    const app = render(createElement(App, { dir }), { stdin: stdin as never, stdout: stdout as never, debug: true, patchConsole: false, exitOnCtrlC: false });
    try {
      await until(() => frames.some((f) => f.includes('/ find')), 'the panel');
      stdin.write('o');
      await until(() => frames.at(-1)!.includes('opens with'), 'the opener switch');
      // Back to the first opener, whatever else this machine offers.
      while (!frames.at(-1)!.includes('opens with fakeide')) {
        const before = frames.length;
        stdin.write('o');
        await until(() => frames.length > before, 'the next opener');
      }
      // A batch moves once per key: with N openers, N + 1 presses in one input land on the second one.
      const n = Number(/opens with fakeide \(1\/(\d+)\)/.exec(frames.at(-1)!)![1]);
      assert.ok(n > 1, 'the zed stub is an opener');
      stdin.write('o'.repeat(n + 1));
      await until(() => frames.at(-1)!.includes(`(2/${n})`), 'a batch of o to move once per key');
      while (!frames.at(-1)!.includes('opens with fakeide')) {
        const before = frames.length;
        stdin.write('o');
        await until(() => frames.length > before, 'the next opener');
      }
      await until(() => existsSync(savedOpenerPath()) && readFileSync(savedOpenerPath(), 'utf8') === `${bin}\n`, 'the choice to be saved');
      stdin.write('/');
      await until(() => frames.some((f) => f.includes('FIND') && f.includes('src/bb.ts')), 'the file list');
      stdin.write('bb');
      await until(() => frames.at(-1)!.includes('/ bb') && !frames.at(-1)!.includes('src/aa.ts'), 'the filtered list');
      stdin.write('\r');
      await until(() => existsSync(log), 'the opener to run');
      assert.deepEqual(readFileSync(log, 'utf8').split('\n').filter(Boolean), [join(dir, 'src/bb.ts')]);
      await until(() => frames.at(-1)!.includes('opened src/bb.ts with fakeide'), 'the panel back with a status');
      stdin.write('/');
      await until(() => frames.at(-1)!.includes('FIND'), 'the finder again');
      stdin.write('\x1b');
      await until(() => !frames.at(-1)!.includes('FIND'), 'esc to close the finder');
    } finally {
      app.unmount();
      for (const [k, v] of [['REX_INFO_OPENER', saved.opener], ['REX_INFO_REX_NVIM', saved.nvim], ['PATH', saved.path]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
