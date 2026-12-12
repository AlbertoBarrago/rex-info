import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ExecResult, Runner } from '../src/core/exec.js';
import { parsePs } from '../src/agents/procs.js';
import {
  addSteps,
  findAgentAncestor,
  finishSteps,
  formatSteps,
  MAX_STEP_TEXT,
  nextStep,
  parseStepsFile,
  planSteps,
  pruneStepsFiles,
  readStepsFile,
  stepsDir,
  writeStepsFile,
} from '../src/agents/steps.js';
import { runSteps } from '../src/commands/stepsCmd.js';
import { ROOT, tempDir } from './helpers.js';

const T = 1_000_000;

/** zsh 100 → claude 200 (wrapper) → claude 201 → zsh 210 → node 220 (rex-info); codex 300 → node 310. */
const PS = [
  '    1     0     0 Mon Nov 30 08:22:46 2026     /sbin/launchd',
  '  100     1  1000 Wed Dec  2 09:00:00 2026     /bin/zsh',
  '  200   100  1000 Wed Dec  2 10:00:00 2026     claude',
  '  201   200  1000 Wed Dec  2 10:00:01 2026     claude',
  '  210   201  1000 Wed Dec  2 10:05:00 2026     /bin/zsh',
  '  220   210  1000 Wed Dec  2 10:05:01 2026     /usr/local/bin/node',
  '  300   100  1000 Wed Dec  2 11:30:00 2026     /opt/tools/bin/codex',
  '  310   300  1000 Wed Dec  2 11:31:00 2026     node',
  '  400   100  1000 Wed Dec  2 11:40:00 2026     node',
].join('\n');
const ROWS = parsePs(PS);
const START_201 = new Date(2026, 11, 2, 10, 0, 1).getTime();

const psRunner: Runner = async (program) => {
  if (program !== 'ps') throw new Error(`unexpected ${program}`);
  return { code: 0, stdout: PS, stderr: '' } satisfies ExecResult;
};

describe('step transitions', () => {
  it('starts the first step of a plan and keeps the rest pending', () => {
    assert.deepEqual(planSteps(['form', '  data\n filling ', 'tests'], T), [
      { text: 'form', state: 'active', startedAt: T },
      { text: 'data filling', state: 'pending' },
      { text: 'tests', state: 'pending' },
    ]);
    assert.throws(() => planSteps([], T), /at least one/);
    assert.throws(() => planSteps(['ok', '   '], T), /needs some text/);
    assert.equal(planSteps(['x'.repeat(500)], T)[0]!.text.length, MAX_STEP_TEXT);
    assert.throws(() => planSteps(Array.from({ length: 51 }, (_, i) => `s${i}`), T), /at most 50/);
  });

  it('moves to the next step, then appends one given as text, then refuses when nothing is left', () => {
    let s = planSteps(['a', 'b'], T);
    s = nextStep(s, T + 1);
    assert.deepEqual(s, [
      { text: 'a', state: 'done', startedAt: T, finishedAt: T + 1 },
      { text: 'b', state: 'active', startedAt: T + 1 },
    ]);
    s = nextStep(s, T + 2, 'c');
    assert.deepEqual(s.map((x) => [x.text, x.state]), [['a', 'done'], ['b', 'done'], ['c', 'active']]);
    // The last step in progress closes; then there is nothing to move to.
    s = nextStep(s, T + 3);
    assert.ok(s.every((x) => x.state === 'done'));
    assert.throws(() => nextStep(s, T + 4), /no step in progress or pending/);
  });

  it('adds steps as pending, or starts the first when the plan is over', () => {
    const busy = addSteps(planSteps(['a'], T), ['b'], T + 1);
    assert.deepEqual(busy.map((x) => x.state), ['active', 'pending']);
    const over = addSteps(finishSteps(busy, T + 2), ['c', 'd'], T + 3);
    assert.deepEqual(over.map((x) => x.state), ['done', 'done', 'active', 'pending']);
    assert.equal(over[2]!.startedAt, T + 3);
  });

  it('finishes everything, giving never-started steps a start time', () => {
    const done = finishSteps(planSteps(['a', 'b'], T), T + 5);
    assert.deepEqual(done, [
      { text: 'a', state: 'done', startedAt: T, finishedAt: T + 5 },
      { text: 'b', state: 'done', startedAt: T + 5, finishedAt: T + 5 },
    ]);
    assert.equal(formatSteps(nextStep(planSteps(['a', 'b', 'c'], T), T)), '✓ a\n▸ b\n· c\n');
    assert.equal(formatSteps([]), 'no steps\n');
  });
});

describe('steps store', () => {
  it('names the dir from REX_INFO_STATE_DIR, XDG_STATE_HOME, then HOME', () => {
    assert.equal(stepsDir({ REX_INFO_STATE_DIR: '/s', XDG_STATE_HOME: '/x', HOME: '/h' }), '/s/steps');
    assert.equal(stepsDir({ XDG_STATE_HOME: '/x', HOME: '/h' }), '/x/rex-info/steps');
    assert.equal(stepsDir({ HOME: '/h' }), '/h/.local/state/rex-info/steps');
  });

  it('writes through a private dir, reads back, and treats a missing file as no steps', async () => {
    const dir = join(tempDir(), 'steps');
    const id = { pid: 7, startedAt: 123 };
    assert.equal(await readStepsFile(dir, id), undefined);
    await writeStepsFile(dir, { version: 1, ...id, agent: 'claude', updatedAt: T, steps: planSteps(['a'], T) });
    assert.deepEqual(readdirSync(dir), ['7-123.json']);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, '7-123.json')).mode & 0o777, 0o600);
    assert.equal((await readStepsFile(dir, id))?.steps[0]?.text, 'a');
    // Another process that reused pid 7 has no steps.
    assert.equal(await readStepsFile(dir, { pid: 7, startedAt: 999 }), undefined);
  });

  it('refuses a steps file whose content names another process, and a dir open to others', async () => {
    const dir = join(tempDir(), 'steps');
    await writeStepsFile(dir, { version: 1, pid: 7, startedAt: 123, agent: 'claude', updatedAt: T, steps: [] });
    renameSync(join(dir, '7-123.json'), join(dir, '8-123.json'));
    await assert.rejects(readStepsFile(dir, { pid: 8, startedAt: 123 }), /for pid 7 found under pid 8/);
    chmodSync(dir, 0o755);
    await assert.rejects(writeStepsFile(dir, { version: 1, pid: 7, startedAt: 123, agent: 'claude', updatedAt: T, steps: [] }), /accessible to other users/);
  });

  it('requires an absolute REX_INFO_STATE_DIR and ignores a relative XDG_STATE_HOME', () => {
    assert.throws(() => stepsDir({ REX_INFO_STATE_DIR: 'state' }), /absolute path/);
    assert.equal(stepsDir({ XDG_STATE_HOME: 'rel', HOME: '/h' }), '/h/.local/state/rex-info/steps');
  });

  it('rejects malformed files with the reason', () => {
    assert.throws(() => parseStepsFile('{"version":2}'), /version 1/);
    assert.throws(() => parseStepsFile('{"version":1,"pid":1,"startedAt":1,"updatedAt":1,"agent":"vim","steps":[]}'), /known agent/);
    assert.throws(() => parseStepsFile('{"version":1,"pid":1,"startedAt":1,"updatedAt":1,"agent":"codex","steps":[{"text":"a","state":"maybe"}]}'), /malformed steps/);
    assert.throws(() => parseStepsFile('not json'));
  });

  it('prunes the files of agents no longer running, and nothing else', async () => {
    const dir = tempDir({ '200-5.json': '{}', '201-5.json': '{}', '300-9.json': '{}', 'notes.txt': 'keep' });
    const removed = await pruneStepsFiles(dir, [{ pid: 200, startedAt: 5 }, { pid: 300, startedAt: 1 }], Date.now() + 60_000);
    assert.equal(removed, 2);
    assert.deepEqual(readdirSync(dir).sort(), ['200-5.json', 'notes.txt']);
    assert.equal(await pruneStepsFiles(join(dir, 'missing'), [], Date.now()), 0);
  });

  it('keeps a file written after the process list was taken (an agent too new to be listed)', async () => {
    const dir = tempDir();
    const listedAt = Date.now() - 60_000;
    writeFileSync(join(dir, '500-1.json'), '{}');
    assert.equal(await pruneStepsFiles(dir, [], listedAt), 0);
    utimesSync(join(dir, '500-1.json'), new Date(listedAt - 1000), new Date(listedAt - 1000));
    assert.equal(await pruneStepsFiles(dir, [], listedAt), 1);
  });
});

describe('agent ancestry', () => {
  it('walks up to the nearest agent, which may be a wrapper child (the reader looks at merged processes)', () => {
    assert.equal(findAgentAncestor(ROWS, 220)?.pid, 201);
    assert.equal(findAgentAncestor(ROWS, 201)?.pid, 201);
    assert.equal(findAgentAncestor(ROWS, 200)?.pid, 200);
    assert.equal(findAgentAncestor(ROWS, 310)?.pid, 300);
    assert.equal(findAgentAncestor(ROWS, 400), undefined);
    assert.equal(findAgentAncestor(ROWS, 9999), undefined);
  });

  it('stops on a parent loop instead of spinning', () => {
    const loop = parsePs(['  10    11  1000 Wed Dec  2 10:00:00 2026     sh', '  11    10  1000 Wed Dec  2 10:00:00 2026     sh'].join('\n'));
    assert.equal(findAgentAncestor(loop, 10), undefined);
    const agents = parsePs(['  10    11  1000 Wed Dec  2 10:00:00 2026     claude', '  11    10  1000 Wed Dec  2 10:00:00 2026     claude'].join('\n'));
    assert.equal(findAgentAncestor(agents, 10)?.pid, 10);
  });
});

describe('steps command', () => {
  it('stores the plan under the agent the command runs under and prints it back', async () => {
    const dir = tempDir();
    const r = await runSteps({ action: 'plan', texts: ['form', 'filling'], runner: psRunner, dir, self: 220, now: () => T });
    assert.equal(r.agent, 'claude');
    assert.equal(r.pid, 201);
    assert.equal(r.text, '▸ form\n· filling\n');
    const file = JSON.parse(readFileSync(join(dir, `201-${START_201}.json`), 'utf8'));
    assert.equal(file.agent, 'claude');
    assert.equal(file.updatedAt, T);

    const next = await runSteps({ action: 'next', texts: [], runner: psRunner, dir, self: 220, now: () => T + 1 });
    assert.equal(next.text, '✓ form\n▸ filling\n');
    assert.equal((await runSteps({ action: 'show', texts: [], runner: psRunner, dir, self: 220 })).text, '✓ form\n▸ filling\n');
    await runSteps({ action: 'clear', texts: [], runner: psRunner, dir, self: 220 });
    assert.equal(existsSync(join(dir, `201-${START_201}.json`)), false);
  });

  it('acts for --pid, refusing a process that is not an agent', async () => {
    const dir = tempDir();
    const r = await runSteps({ action: 'plan', texts: ['x'], runner: psRunner, dir, pid: 300 });
    assert.equal(r.agent, 'codex');
    assert.equal(r.pid, 300);
    // Stored under the exact process named, a wrapper's child included.
    assert.equal((await runSteps({ action: 'plan', texts: ['x'], runner: psRunner, dir, pid: 201 })).pid, 201);
    await assert.rejects(runSteps({ action: 'plan', texts: ['x'], runner: psRunner, dir, pid: 400 }), /node, not a coding agent/);
    await assert.rejects(runSteps({ action: 'plan', texts: ['x'], runner: psRunner, dir, pid: 4242 }), /no process with pid 4242/);
  });

  it('refuses outside an agent, and done without steps', async () => {
    const dir = tempDir();
    await assert.rejects(runSteps({ action: 'plan', texts: ['x'], runner: psRunner, dir, self: 400 }), /not running under a coding agent/);
    await assert.rejects(runSteps({ action: 'done', texts: [], runner: psRunner, dir, self: 220 }), /no steps to finish/);
  });

  it('prunes the steps of agents that exited on every write', async () => {
    const dir = tempDir({ '999-1.json': '{}' });
    // Written well before this run lists the processes, by an agent that is gone.
    utimesSync(join(dir, '999-1.json'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await runSteps({ action: 'plan', texts: ['x'], runner: psRunner, dir, self: 220 });
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.json')), [`201-${START_201}.json`]);
  });

  it('checks its arguments before touching anything', () => {
    const CLI = join(ROOT, 'src', 'cli.ts');
    const TSX = import.meta.resolve('tsx');
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', TSX, CLI, 'steps', ...args], { encoding: 'utf8', input: '' });
    for (const args of [[], ['fly'], ['show', 'x'], ['next', 'a', 'b'], ['plan', 'a', '--pid', 'abc'], ['plan', 'a', '--pid=']]) {
      const r = run(...args);
      assert.equal(r.status, 64, `${args.join(' ')}: ${r.stderr}`);
    }
  });

  it('never changes a file it cannot parse back, but plan and clear replace it', async () => {
    const dir = tempDir();
    chmodSync(dir, 0o700);
    const file = join(dir, `201-${START_201}.json`);
    writeFileSync(file, '{broken');
    await assert.rejects(runSteps({ action: 'next', texts: [], runner: psRunner, dir, self: 220 }));
    assert.equal(readFileSync(file, 'utf8'), '{broken');
    assert.equal((await runSteps({ action: 'plan', texts: ['fresh'], runner: psRunner, dir, self: 220 })).text, '▸ fresh\n');
    writeFileSync(file, '{broken');
    await runSteps({ action: 'clear', texts: [], runner: psRunner, dir, self: 220 });
    assert.equal(existsSync(file), false);
  });

  it('serializes concurrent calls for one agent, so none is lost', async () => {
    const dir = tempDir();
    await runSteps({ action: 'plan', texts: ['start'], runner: psRunner, dir, self: 220 });
    await Promise.all(Array.from({ length: 8 }, (_, i) => runSteps({ action: 'add', texts: [`s${i}`], runner: psRunner, dir, self: 220 })));
    const shown = await runSteps({ action: 'show', texts: [], runner: psRunner, dir, self: 220 });
    assert.equal(shown.steps.length, 9);
  });

  it('prints steps on one line each with control characters removed', () => {
    assert.equal(formatSteps([{ text: 'a\x1b]0;pwned\x07b\nc', state: 'active' }]), '▸ ab c\n');
  });
});
