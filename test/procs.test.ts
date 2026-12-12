import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { execRunner, type ExecResult, type Runner } from '../src/core/exec.js';
import { formatText } from '../src/report/format.js';
import { attribute, isInside, lsofAnswered, parseCwds, parseEndpoint, parseListeners, parsePs, PROCS_TIMEOUT_MS, readProcesses, unescapeLsofName } from '../src/agents/procs.js';
import { gitSnapshot, processesSnapshot, snapshot } from '../src/report/snapshot.js';
import type { ProjectInfo, RunningProcess, Worktree } from '../src/core/types.js';
import { repo, ROOT, tempDir } from './helpers.js';

const fixture = (name: string): string => readFileSync(join(ROOT, 'test', 'fixtures', name), 'utf8');

const UID = 1000;
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
const enoent = (program: string): ExecResult => ({ code: null, stdout: '', stderr: '', error: { code: 'ENOENT', message: `spawn ${program} ENOENT`, timedOut: false } });
/** lsof's "nothing matched": exit 1, no output, nothing on stderr. */
const noMatch: ExecResult = { code: 1, stdout: '', stderr: '' };

/** lsof `-Fpfn0` cwd records, as lsof prints them. */
function cwdRecords(entries: Array<[number, string]>): string {
  return entries.map(([pid, dir]) => `p${pid}\0\nfcwd\0n${dir}\0\n`).join('');
}

interface Call {
  program: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
}

/**
 * A runner for ps and lsof. `missing` programs fail with ENOENT; the lsof
 * query is told apart by its arguments (listeners or cwd).
 */
function fake(answers: { ps?: ExecResult; listen?: ExecResult; cwd?: ExecResult; missing?: string[] }): Runner & { calls: Call[] } {
  const calls: Call[] = [];
  const runner = (async (program: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ program, args, env: opts.env });
    if (answers.missing?.includes(program)) return enoent(program);
    if (program === 'ps') return answers.ps ?? ok(fixture('ps-agents.txt'));
    if (args.includes('-iTCP')) return answers.listen ?? ok(fixture('lsof-listen.txt'));
    if (args.includes('cwd')) return answers.cwd ?? noMatch;
    throw new Error(`unexpected call: ${program} ${args.join(' ')}`);
  }) as Runner & { calls: Call[] };
  runner.calls = calls;
  return runner;
}

const wt = (path: string, extra: Partial<Worktree> = {}): Worktree => ({ path, bare: false, detached: false, current: false, ...extra });

/**
 * base/app (main), base/app/packages/nested (a worktree inside it),
 * base/app-old (a sibling whose name starts like app), base/feature (a
 * symlink to base/real-feature), plus a bare and a prunable entry.
 */
function layout(): { base: string; worktrees: Worktree[]; outside: string } {
  const base = tempDir();
  for (const d of ['app/src', 'app/packages/nested/lib', 'app-old', 'real-feature']) mkdirSync(join(base, d), { recursive: true });
  symlinkSync(join(base, 'real-feature'), join(base, 'feature'));
  const worktrees = [
    wt(join(base, 'app'), { current: true }),
    wt(join(base, 'app/packages/nested')),
    wt(join(base, 'app-old')),
    wt(join(base, 'feature')),
    wt(join(base, 'bare.git'), { bare: true }),
    wt(join(base, 'gone'), { prunable: 'gitdir file points to non-existent location' }),
  ];
  return { base, worktrees, outside: tempDir() };
}

const at = (y: number, mo: number, d: number, h: number, mi: number, s: number): number => new Date(y, mo, d, h, mi, s).getTime();

describe('ps parsing', () => {
  it('reads lstart in local time and the basename of comm, spaces included', () => {
    const rows = parsePs(fixture('ps-agents.txt'));
    assert.equal(rows.length, 10);
    assert.deepEqual(rows.find((r) => r.pid === 200), { pid: 200, ppid: 100, uid: 1000, startedAt: at(2026, 11, 2, 10, 0, 0), command: 'claude' });
    assert.equal(rows.find((r) => r.pid === 300)?.command, 'codex');
    assert.equal(rows.find((r) => r.pid === 500)?.command, 'Dev Server');
    assert.equal(rows.find((r) => r.pid === 1)?.startedAt, at(2026, 10, 30, 8, 22, 46));
  });
});

describe('lsof parsing', () => {
  it('splits NUL-terminated fields into process and file sets, dedupes endpoints and strips IPv6 brackets', () => {
    const l = parseListeners(fixture('lsof-listen.txt'));
    assert.deepEqual(l.get(400), [{ address: '*', port: 3000 }]);
    assert.deepEqual(l.get(500), [
      { address: '127.0.0.1', port: 5173 },
      { address: '::1', port: 5173 },
    ]);
    assert.deepEqual(l.get(800), [{ address: 'fe80::1%lo0', port: 8080 }]);
    assert.equal(l.size, 5);
  });

  it('parses endpoint names', () => {
    assert.deepEqual(parseEndpoint('*:3000'), { address: '*', port: 3000 });
    assert.deepEqual(parseEndpoint('[::1]:8080'), { address: '::1', port: 8080 });
    assert.equal(parseEndpoint('*:*'), undefined);
    assert.equal(parseEndpoint('nocolon'), undefined);
  });

  it('keeps only cwd file sets with a readable absolute name', () => {
    const text = `p1\0\nfcwd\0n/x/app\0\np2\0\nftxt\0n/bin/x\0\np3\0\nfcwd\0n/proc/3/cwd (readlink: Permission denied)\0\n`;
    assert.deepEqual([...parseCwds(text)], [[1, '/x/app']]);
  });

  it('unescapes the bytes lsof prints as \\xNN and a doubled backslash in a cwd', () => {
    // As macOS lsof prints them under LC_ALL=C for /work/caffè and /work/a\b.
    const text = `p1\0\nfcwd\0n/work/caff\\xc3\\xa8\0\np2\0\nfcwd\0n/work/a\\\\b\0\n`;
    assert.deepEqual([...parseCwds(text)], [
      [1, '/work/caffè'],
      [2, '/work/a\\b'],
    ]);
    assert.equal(unescapeLsofName('/plain/path'), '/plain/path');
    assert.equal(unescapeLsofName('/tab\\there'), '/tab\there');
  });

  it('treats exit 1 with nothing but warnings as an answer, and anything else as an error', () => {
    assert.equal(lsofAnswered(noMatch), true);
    assert.equal(lsofAnswered({ code: 1, stdout: '', stderr: "lsof: WARNING: can't stat() fuse file system /run/user/1000/doc\n      Output information may be incomplete.\n" }), true);
    assert.equal(lsofAnswered({ code: 1, stdout: '', stderr: 'lsof: unsupported TCP/TPI info selection: X\n' }), false);
    assert.equal(lsofAnswered({ code: 2, stdout: '', stderr: '' }), false);
  });
});

describe('attribution', () => {
  it('compares whole path segments and picks the deepest worktree', () => {
    assert.equal(isInside('/x/app-old', '/x/app'), false);
    assert.equal(isInside('/x/app/src', '/x/app'), true);
    assert.equal(isInside('/x/app', '/x/app'), true);
    const dirs = [
      { physical: '/x/app', path: '/x/app' },
      { physical: '/x/app/nested', path: '/x/app/nested' },
    ];
    assert.equal(attribute('/x/app/nested/lib', dirs), '/x/app/nested');
    assert.equal(attribute('/x/app/lib', dirs), '/x/app');
    assert.equal(attribute('/x/app-old', dirs), undefined);
  });
});

describe('readProcesses', () => {
  it('lists agents and servers of this user per worktree, sorted, with one cwd query', async () => {
    const { base, worktrees, outside } = layout();
    const runner = fake({
      cwd: ok(
        cwdRecords([
          [200, join(base, 'app/src')],
          [300, join(base, 'app/packages/nested/lib')],
          [400, join(base, 'app-old')],
          [500, join(base, 'real-feature')],
          [700, join(base, 'app')],
          [800, outside],
        ]),
      ),
    });
    const r = await readProcesses(worktrees, runner, { uid: UID });
    assert.ok(r.ok);

    // ps and the listener query, then one cwd query for every candidate.
    assert.equal(runner.calls.length, 3);
    const [psCall, listenCall, cwdCall] = runner.calls;
    assert.deepEqual(psCall!.args, ['-axo', 'pid=,ppid=,uid=,lstart=,comm=']);
    assert.equal(psCall!.env?.LC_ALL, 'C');
    // -a ANDs the selectors: without it lsof lists every user's TCP files.
    assert.deepEqual(listenCall!.args, ['-nP', '-a', '-u', '1000', '-iTCP', '-sTCP:LISTEN', '-Fpn0']);
    // Every candidate, the wrapper child 201 included (its cwd decides whether it is merged); 600 belongs to another user.
    assert.deepEqual(cwdCall!.args, ['-a', '-p', '200,201,300,400,500,700,800', '-d', 'cwd', '-Fpfn0']);

    const rows = r.data.list.map((p) => [p.kind, p.agent ?? null, p.command, p.pid, p.worktree]);
    assert.deepEqual(rows, [
      ['agent', 'claude', 'claude', 200, join(base, 'app')],
      // An agent that listens stays an agent.
      ['agent', 'opencode', 'opencode', 700, join(base, 'app')],
      // The nested worktree wins over the one containing it.
      ['agent', 'codex', 'codex', 300, join(base, 'app/packages/nested')],
      // app-old is not inside app.
      ['server', null, 'node', 400, join(base, 'app-old')],
      // Reported as Worktree.path spells it (the symlink), cwd physical.
      ['server', null, 'Dev Server', 500, join(base, 'feature')],
    ]);
    assert.equal(r.data.partial, false, 'a process outside every worktree is dropped, not partial');

    const byPid = new Map(r.data.list.map((p): [number, RunningProcess] => [p.pid, p]));
    // The child's socket is merged into the wrapper that is kept.
    assert.deepEqual(byPid.get(200)!.endpoints, [{ address: '127.0.0.1', port: 9000 }]);
    assert.equal(byPid.get(200)!.startedAt, at(2026, 11, 2, 10, 0, 0));
    assert.deepEqual(byPid.get(700)!.endpoints, [{ address: '127.0.0.1', port: 4096 }]);
    assert.deepEqual(byPid.get(300)!.endpoints, []);
    assert.equal(byPid.get(500)!.cwd, join(base, 'real-feature'));
  });

  it('resolves a cwd reported through a symlink before matching', async () => {
    const { base, worktrees } = layout();
    const runner = fake({ listen: noMatch, cwd: ok(cwdRecords([[200, join(base, 'feature')]])) });
    const r = await readProcesses(worktrees, runner, { uid: UID });
    assert.ok(r.ok);
    assert.deepEqual(
      r.data.list.map((p) => [p.pid, p.cwd, p.worktree]),
      [[200, join(base, 'real-feature'), join(base, 'feature')]],
    );
  });

  it('skips the cwd query when there is no candidate, and reads exit 1 with no output as no listeners', async () => {
    const { worktrees } = layout();
    const runner = fake({ ps: ok('    1     0     0 Mon Nov 30 08:22:46 2026     /sbin/launchd\n'), listen: noMatch });
    const r = await readProcesses(worktrees, runner, { uid: UID });
    assert.deepEqual(r, { ok: true, data: { list: [], partial: false } });
    assert.equal(runner.calls.length, 2);
    assert.ok(!runner.calls.some((c) => c.args.includes('cwd')));
  });

  it('marks the list partial when a candidate has no cwd record (exited), lsof exiting 1', async () => {
    const { base, worktrees } = layout();
    const runner = fake({ listen: noMatch, cwd: { code: 1, stdout: cwdRecords([[200, join(base, 'app')]]), stderr: '' } });
    const r = await readProcesses(worktrees, runner, { uid: UID });
    assert.ok(r.ok);
    assert.deepEqual(
      r.data.list.map((p) => p.pid),
      [200],
    );
    assert.equal(r.data.partial, true);
  });

  it('falls back to /usr/sbin/lsof and keeps using it', async () => {
    const { base, worktrees } = layout();
    const runner = fake({ missing: ['lsof'], listen: noMatch, cwd: ok(cwdRecords([[200, join(base, 'app')], [300, join(base, 'app')], [700, join(base, 'app')]])) });
    const r = await readProcesses(worktrees, runner, { uid: UID });
    assert.ok(r.ok);
    assert.equal(r.data.list.length, 3);
    assert.deepEqual(
      runner.calls.map((c) => c.program),
      ['ps', 'lsof', '/usr/sbin/lsof', '/usr/sbin/lsof'],
    );
  });

  it('keeps a same-name child started in another worktree, or under a parent outside the repository, as its own agent', async () => {
    const { base, worktrees, outside } = layout();
    // 200 claude in app, its child 201 claude in the nested worktree.
    const elsewhere = await readProcesses(worktrees, fake({ cwd: ok(cwdRecords([[200, join(base, 'app')], [201, join(base, 'app/packages/nested')]])) }), { uid: UID });
    assert.ok(elsewhere.ok);
    const claude = elsewhere.data.list.filter((p) => p.agent === 'claude');
    assert.deepEqual(
      claude.map((p) => [p.pid, p.worktree, p.endpoints]),
      [
        [200, join(base, 'app'), []],
        [201, join(base, 'app/packages/nested'), [{ address: '127.0.0.1', port: 9000 }]],
      ],
    );
    // The parent outside every worktree is dropped; the child inside one is still listed.
    const outsideParent = await readProcesses(worktrees, fake({ cwd: ok(cwdRecords([[200, outside], [201, join(base, 'app')]])) }), { uid: UID });
    assert.ok(outsideParent.ok);
    assert.deepEqual(
      outsideParent.data.list.filter((p) => p.agent === 'claude').map((p) => p.pid),
      [201],
    );
  });

  it('runs ps without COLUMNS, so a narrow terminal cannot truncate comm', async () => {
    const { worktrees } = layout();
    const saved = process.env.COLUMNS;
    process.env.COLUMNS = '20';
    try {
      const runner = fake({ listen: noMatch });
      await readProcesses(worktrees, runner, { uid: UID });
      for (const c of runner.calls) assert.equal(c.env?.COLUMNS, undefined, `${c.program} got COLUMNS`);
    } finally {
      if (saved === undefined) delete process.env.COLUMNS;
      else process.env.COLUMNS = saved;
    }
  });

  it('skips a fallback lsof that is not executable', async () => {
    const { base, worktrees } = layout();
    const eacces: ExecResult = { code: null, stdout: '', stderr: '', error: { code: 'EACCES', message: 'spawn /usr/sbin/lsof EACCES', timedOut: false } };
    const inner = fake({ missing: ['lsof'], listen: noMatch, cwd: ok(cwdRecords([[200, join(base, 'app')]])) });
    const runner = (async (program: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      if (program === '/usr/sbin/lsof') {
        inner.calls.push({ program, args, env: opts.env });
        return eacces;
      }
      return inner(program, args, opts as never);
    }) as Runner;
    const r = await readProcesses(worktrees, runner, { uid: UID });
    assert.ok(r.ok);
    assert.equal(
      inner.calls.filter((c) => c.program === '/usr/bin/lsof').length,
      2,
      'both lsof queries go to /usr/bin/lsof',
    );
  });

  it('tries /usr/bin/lsof last, then reports lsof-missing', async () => {
    const { worktrees } = layout();
    const runner = fake({ missing: ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof'] });
    assert.deepEqual(await readProcesses(worktrees, runner, { uid: UID }), { ok: false, error: { kind: 'lsof-missing' } });
    assert.deepEqual(
      runner.calls.map((c) => c.program).filter((p) => p !== 'ps'),
      ['lsof', '/usr/sbin/lsof', '/usr/bin/lsof'],
    );
  });

  it('reports ps-missing', async () => {
    const { worktrees } = layout();
    assert.deepEqual(await readProcesses(worktrees, fake({ missing: ['ps'] }), { uid: UID }), { ok: false, error: { kind: 'ps-missing' } });
  });

  it('turns an lsof error and a timeout into other, with the reason', async () => {
    const { worktrees } = layout();
    const bad = await readProcesses(worktrees, fake({ listen: { code: 1, stdout: '', stderr: 'lsof: unsupported TCP/TPI info selection: X\n' } }), { uid: UID });
    assert.deepEqual(bad, { ok: false, error: { kind: 'other', message: 'lsof: lsof: unsupported TCP/TPI info selection: X' } });
    const slow: ExecResult = { code: null, stdout: '', stderr: '', error: { message: `lsof timed out after ${PROCS_TIMEOUT_MS} ms`, timedOut: true } };
    const timedOut = await readProcesses(worktrees, fake({ listen: slow }), { uid: UID });
    assert.deepEqual(timedOut, { ok: false, error: { kind: 'other', message: `lsof: lsof timed out after ${PROCS_TIMEOUT_MS} ms` } });
  });

  it('asks nothing when no worktree is usable (bare, prunable, missing)', async () => {
    const base = tempDir();
    const runner = fake({});
    const r = await readProcesses([wt(join(base, 'bare.git'), { bare: true }), wt(join(base, 'missing'))], runner, { uid: UID });
    assert.deepEqual(r, { ok: true, data: { list: [], partial: false } });
    assert.equal(runner.calls.length, 0);
  });
});

/** Real git for the repository, the fake for ps and lsof. */
function gitAndFake(f: Runner): Runner {
  return (program, args, opts) => (program === 'git' ? execRunner(program, args, opts) : f(program, args, opts));
}

function info(base: ProjectInfo, list: RunningProcess[], partial = false): ProjectInfo {
  return { ...base, processes: { ok: true, data: { list, partial } } };
}

describe('processes in the text output', () => {
  it('groups agents and servers by worktree, with age, pid and endpoints', async () => {
    const dir = repo({ 'a.txt': '1\n' });
    const base = await snapshot(dir, { pr: false, runner: gitAndFake(fake({ listen: noMatch })) });
    const now = at(2026, 11, 2, 12, 0, 0);
    const list: RunningProcess[] = [
      { pid: 200, startedAt: at(2026, 11, 2, 10, 0, 0), kind: 'agent', agent: 'claude', command: 'claude', cwd: dir, worktree: dir, endpoints: [] },
      { pid: 500, startedAt: now, kind: 'server', command: 'node', cwd: dir, worktree: dir, endpoints: [{ address: '*', port: 3000 }, { address: '::1', port: 5173 }] },
    ];
    const out = formatText(info(base, list, true), now);
    assert.match(out, /PROCESSES \(2\)/);
    assert.ok(out.includes(`  ${dir}\n    agent   claude  pid 200  2h\n    server  node  *:3000, [::1]:5173  pid 500\n`), out);
    assert.match(out, /\(partial: some working directories could not be read\)/);
  });

  it('says none, or the error in one line', async () => {
    const dir = repo({ 'a.txt': '1\n' });
    const base = await snapshot(dir, { pr: false, runner: gitAndFake(fake({ listen: noMatch })) });
    assert.match(formatText(info(base, [])), /PROCESSES \(0\)\n {2}none/);
    assert.match(formatText({ ...base, processes: { ok: false, error: { kind: 'lsof-missing' } } }), /PROCESSES error: lsof not found/);
  });
});

describe('processes snapshot', () => {
  it('fills the section from the worktrees of the git snapshot', async () => {
    const dir = repo({ 'a.txt': '1\n' });
    const f = fake({ ps: ok(`  200     1  ${process.getuid!()} Wed Dec  2 10:00:00 2026     claude\n`), listen: noMatch, cwd: ok(cwdRecords([[200, dir]])) });
    const s = await snapshot(dir, { pr: false, runner: gitAndFake(f) });
    assert.ok(s.processes.ok, JSON.stringify(s.processes));
    assert.deepEqual(
      s.processes.data.list.map((p) => [p.pid, p.agent, p.worktree]),
      [[200, 'claude', dir]],
    );
  });

  it('carries the worktrees error when worktrees could not be read', async () => {
    const dir = repo({ 'a.txt': '1\n' });
    const git = await gitSnapshot(dir);
    const r = await processesSnapshot({ ...git, worktrees: { ok: false, error: 'bad worktree' } }, fake({}));
    assert.deepEqual(r, { ok: false, error: { kind: 'other', message: 'bad worktree' } });
  });

  it('turns a thrown reader error into an other error', async () => {
    const dir = repo({ 'a.txt': '1\n' });
    const git = await gitSnapshot(dir);
    const throwing: Runner = async () => {
      throw new Error('boom');
    };
    assert.deepEqual(await processesSnapshot(git, throwing), { ok: false, error: { kind: 'other', message: 'boom' } });
  });
});
