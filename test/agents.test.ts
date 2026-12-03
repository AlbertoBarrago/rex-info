import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { parseTranscript, projectDirName, readActivity, todoSteps, toolDetail, withActivity } from '../src/activity.js';
import { readSmallFile, readTail } from '../src/files.js';
import { activityLines } from '../src/format.js';
import { parseLstart } from '../src/procs.js';
import { planSteps, writeStepsFile, nextStep } from '../src/steps.js';
import type { GitInfo } from '../src/snapshot.js';
import type { AgentActivity, RunningProcess, Step } from '../src/types.js';
import { agentRowDemand, agentsDemand, budget, FIXED_ROWS, fitSteps, layoutAgents, MIN_AGENT_ROWS } from '../src/ui/model.js';
import { Panel, type PanelProps } from '../src/ui/Panel.js';
import { tempDir } from './helpers.js';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const START = new Date(2026, 11, 2, 10, 0, 0).getTime();

/** Local wall time of the fake processes, for the session files (they hold `ps`-style start times). */
const agent = (pid: number, activity?: AgentActivity, worktree = '/work/app', startedAt = START): RunningProcess => ({
  pid,
  startedAt,
  kind: 'agent',
  agent: 'claude',
  command: 'claude',
  cwd: worktree,
  worktree,
  endpoints: [],
  ...(activity ? { activity } : {}),
});

const rec = (o: object): string => JSON.stringify(o);
const toolUse = (id: string, name: string, input: object, ts = '2026-12-02T11:59:00.000Z', extra: object = {}) =>
  rec({ type: 'assistant', timestamp: ts, ...extra, message: { content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string) => rec({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

describe('transcript reading', () => {
  it('takes the latest title, prompt and tool call, and whether it is still running', () => {
    const text = [
      rec({ type: 'ai-title', aiTitle: 'Old title' }),
      rec({ type: 'last-prompt', lastPrompt: 'first ask' }),
      toolUse('t1', 'Read', { file_path: '/work/app/src/a.ts' }),
      toolResult('t1'),
      rec({ type: 'ai-title', aiTitle: 'Agent panel' }),
      rec({ type: 'last-prompt', lastPrompt: 'add the panel' }),
      toolUse('t2', 'Bash', { command: 'npm test', description: 'Run the tests' }, '2026-12-02T11:59:30.000Z'),
      '{"type":"assistant", half a record',
    ].join('\n');
    const t = parseTranscript(text);
    assert.equal(t.title, 'Agent panel');
    assert.equal(t.prompt, 'add the panel');
    assert.deepEqual(t.tool, { name: 'Bash', detail: 'Run the tests', at: Date.parse('2026-12-02T11:59:30.000Z'), running: true });
    assert.equal(parseTranscript([toolUse('t3', 'Edit', { file_path: '/x/b.ts' }), toolResult('t3')].join('\n')).tool?.running, false);
  });

  it('ignores subagent records', () => {
    const t = parseTranscript([toolUse('a', 'Grep', { pattern: 'foo' }), toolUse('b', 'Bash', { command: 'ls' }, undefined, { isSidechain: true })].join('\n'));
    assert.equal(t.tool?.name, 'Grep');
  });

  it('reads the last TodoWrite list, with the present-tense form for the step in progress', () => {
    const t = parseTranscript(
      toolUse('t', 'TodoWrite', {
        todos: [
          { content: 'Create the form', status: 'completed', activeForm: 'Creating the form' },
          { content: 'Fill the data', status: 'in_progress', activeForm: 'Filling the data' },
          { content: 'Test', status: 'pending', activeForm: 'Testing' },
          { content: '', status: 'pending' },
          { content: 'odd', status: 'blocked' },
          { content: 'proto', status: 'constructor' },
          { content: 'weird', status: { toString: 1 } },
          null,
        ],
      }),
    );
    assert.deepEqual(t.todos?.items, [
      { text: 'Create the form', state: 'done' },
      { text: 'Filling the data', state: 'active' },
      { text: 'Test', state: 'pending' },
    ]);
    assert.equal(todoSteps({ nope: 1 }, 0), undefined);
  });

  it('describes the common tools by what they act on', () => {
    assert.equal(toolDetail('Bash', { command: 'ls -la' }), 'ls -la');
    assert.equal(toolDetail('Edit', { file_path: '/a/b/c.ts' }), 'c.ts');
    assert.equal(toolDetail('Agent', { description: 'Explore code' }), 'Explore code');
    assert.equal(toolDetail('mcp__x__y', {}), undefined);
    assert.equal(toolDetail('Bash', null), undefined);
  });

  it('reads only the tail of a long file, from a line boundary', async () => {
    const dir = tempDir({ 't.jsonl': `${'x'.repeat(100)}\n${rec({ a: 1 })}\n` });
    assert.equal(await readTail(join(dir, 't.jsonl'), 20), `${rec({ a: 1 })}\n`);
    assert.equal(await readTail(join(dir, 't.jsonl'), 10_000), `${'x'.repeat(100)}\n${rec({ a: 1 })}\n`);
  });

  it('keeps a whole record that starts exactly at the cut', async () => {
    const last = `${rec({ a: 1 })}\n`;
    const dir = tempDir({ 't.jsonl': `${'x'.repeat(100)}\n${last}` });
    assert.equal(await readTail(join(dir, 't.jsonl'), Buffer.byteLength(last)), last);
    assert.equal(await readTail(join(dir, 't.jsonl'), Buffer.byteLength(last) - 1), '');
  });

  it('refuses a FIFO instead of blocking on it', { skip: process.platform === 'win32' }, async () => {
    const dir = tempDir();
    execFileSync('mkfifo', [join(dir, 'pipe')]);
    await assert.rejects(readSmallFile(join(dir, 'pipe')), /not a regular file/);
    await assert.rejects(readTail(join(dir, 'pipe'), 10), /not a regular file/);
  });

  it('prefers a call of the current turn still running over a later one that finished', () => {
    const t = parseTranscript(
      [
        toolUse('old', 'Grep', { pattern: 'x' }),
        rec({ type: 'user', message: { content: 'next task' } }),
        toolUse('slow', 'Bash', { description: 'Long build' }),
        toolUse('fast', 'Read', { file_path: '/a/b.ts' }),
        toolResult('fast'),
      ].join('\n'),
    );
    assert.equal(t.tool?.detail, 'Long build');
    assert.equal(t.tool?.running, true);
    // A call of an earlier turn with no result (interrupted) is history: the newest call is shown, finished.
    const earlier = parseTranscript([toolUse('old', 'Grep', { pattern: 'x' }), rec({ type: 'user', message: { content: 'go' } }), toolUse('n', 'Read', { file_path: '/a/c.ts' }), toolResult('n')].join('\n'));
    assert.deepEqual([earlier.tool?.detail, earlier.tool?.running], ['c.ts', false]);
  });

  it('names project directories like Claude Code', () => {
    assert.equal(projectDirName('/Users/me/Projects/rex-info'), '-Users-me-Projects-rex-info');
    assert.equal(projectDirName('/a/b.c_d'), '-a-b-c-d');
  });

  it('parses start times in local time or UTC', () => {
    assert.equal(parseLstart('Wed Dec  2 10:00:00 2026'), START);
    assert.equal(parseLstart('Wed Dec  2 10:00:00 2026', true), Date.UTC(2026, 11, 2, 10, 0, 0));
    assert.equal(parseLstart('yesterday'), undefined);
  });
});

/** A Claude config dir with one session for pid 200 and its transcript. */
function claudeHome(session: object, transcript?: string[], cwd = '/work/app'): string {
  const dir = tempDir();
  mkdirSync(join(dir, 'sessions'));
  writeFileSync(join(dir, 'sessions', '200.json'), JSON.stringify({ pid: 200, sessionId: 's-1', cwd, ...session }));
  if (transcript) {
    mkdirSync(join(dir, 'projects', projectDirName(cwd)), { recursive: true });
    writeFileSync(join(dir, 'projects', projectDirName(cwd), 's-1.jsonl'), transcript.join('\n'));
  }
  return dir;
}

describe('agent activity', () => {
  const transcript = [rec({ type: 'ai-title', aiTitle: 'Agent panel' }), rec({ type: 'last-prompt', lastPrompt: 'go' }), toolUse('t', 'Bash', { description: 'Run tests' })];

  it("reads a Claude agent's status, title, prompt and tool, its start time in UTC or local time", async () => {
    for (const procStart of ['Wed Dec  2 10:00:00 2026', new Date(START).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, (_m, d, day, mon, y, t) => `${d} ${mon} ${String(Number(day)).padStart(2)} ${t} ${y}`)]) {
      const claudeDir = claudeHome({ status: 'busy', procStart }, transcript);
      const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir() });
      assert.equal(a?.status, 'busy', procStart);
      assert.equal(a?.title, 'Agent panel');
      assert.equal(a?.prompt, 'go');
      assert.equal(a?.tool?.running, true);
    }
  });

  it('ignores a session file left by an older process with the same pid, or one it cannot verify', async () => {
    for (const session of [{ status: 'busy', procStart: 'Tue Dec  1 08:00:00 2026' }, { status: 'busy' }]) {
      const claudeDir = claudeHome(session, transcript);
      assert.equal(await readActivity(agent(200), { claudeDir, stepsDir: tempDir() }), undefined);
    }
  });

  it("reads a merged child's session and steps, the newest steps winning", async () => {
    const claudeDir = tempDir();
    mkdirSync(join(claudeDir, 'sessions'));
    writeFileSync(join(claudeDir, 'sessions', '201.json'), JSON.stringify({ pid: 201, sessionId: 's-2', cwd: '/w', procStart: 'Wed Dec  2 10:00:01 2026', status: 'busy' }));
    const steps = tempDir();
    const childStart = new Date(2026, 11, 2, 10, 0, 1).getTime();
    await writeStepsFile(steps, { version: 1, pid: 200, startedAt: START, agent: 'claude', updatedAt: NOW - 1000, steps: planSteps(['old'], NOW) });
    await writeStepsFile(steps, { version: 1, pid: 201, startedAt: childStart, agent: 'claude', updatedAt: NOW, steps: planSteps(['child'], NOW) });
    const a = await readActivity({ ...agent(200), merged: [{ pid: 201, startedAt: childStart }] }, { claudeDir, stepsDir: steps });
    assert.equal(a?.status, 'busy');
    assert.equal(a?.steps?.items[0]?.text, 'child');
  });

  it('keeps the session status when the transcript cannot be read', async () => {
    const claudeDir = claudeHome({ status: 'busy', procStart: 'Wed Dec  2 10:00:00 2026' });
    mkdirSync(join(claudeDir, 'projects', projectDirName('/work/app'), 's-1.jsonl'), { recursive: true });
    const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir() });
    assert.equal(a?.status, 'busy');
    assert.match(a?.error ?? '', /^claude session: transcript: .*not a regular file/);
  });

  it("marks an idle session's last tool as over, and finds a transcript outside the expected directory", async () => {
    const claudeDir = claudeHome({ status: 'idle', procStart: 'Wed Dec  2 10:00:00 2026' });
    mkdirSync(join(claudeDir, 'projects', 'renamed'), { recursive: true });
    writeFileSync(join(claudeDir, 'projects', 'renamed', 's-1.jsonl'), transcript.join('\n'));
    const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir() });
    assert.equal(a?.tool?.running, false);
    assert.equal(a?.title, 'Agent panel');
  });

  it('prefers declared steps to the todo list, and falls back to it', async () => {
    const withTodo = [...transcript, toolUse('td', 'TodoWrite', { todos: [{ content: 'todo step', status: 'in_progress' }] })];
    const claudeDir = claudeHome({ status: 'busy', procStart: 'Wed Dec  2 10:00:00 2026' }, withTodo);
    const steps = tempDir();
    assert.deepEqual((await readActivity(agent(200), { claudeDir, stepsDir: steps }))?.steps?.items, [{ text: 'todo step', state: 'active' }]);
    await writeStepsFile(steps, { version: 1, pid: 200, startedAt: START, agent: 'claude', updatedAt: NOW, steps: planSteps(['declared'], NOW) });
    const a = await readActivity(agent(200), { claudeDir, stepsDir: steps });
    assert.equal(a?.steps?.source, 'rex-info');
    assert.equal(a?.steps?.items[0]?.text, 'declared');
  });

  it('reports a broken source and still shows the other', async () => {
    const claudeDir = tempDir({ 'sessions/200.json': '{not json' });
    const steps = tempDir();
    await writeStepsFile(steps, { version: 1, pid: 200, startedAt: START, agent: 'claude', updatedAt: NOW, steps: planSteps(['a'], NOW) });
    const a = await readActivity(agent(200), { claudeDir, stepsDir: steps });
    assert.match(a?.error ?? '', /^claude session: /);
    assert.equal(a?.steps?.items.length, 1);
  });

  it('reports an unreadable steps file', { skip: process.getuid?.() === 0 }, async () => {
    const steps = tempDir();
    await writeStepsFile(steps, { version: 1, pid: 200, startedAt: START, agent: 'claude', updatedAt: NOW, steps: planSteps(['a'], NOW) });
    chmodSync(join(steps, `200-${START}.json`), 0o000);
    const a = await readActivity(agent(200), { claudeDir: tempDir(), stepsDir: steps });
    assert.match(a?.error ?? '', /^steps: /);
  });

  it('leaves servers and silent agents untouched, and reads steps for any agent', async () => {
    const steps = tempDir();
    await writeStepsFile(steps, { version: 1, pid: 300, startedAt: START, agent: 'codex', updatedAt: NOW, steps: planSteps(['codex step'], NOW) });
    const server: RunningProcess = { ...agent(100), kind: 'server', command: 'node' };
    delete server.agent;
    const codex: RunningProcess = { ...agent(300), agent: 'codex', command: 'codex' };
    const out = await withActivity([server, agent(200), codex], { claudeDir: tempDir(), stepsDir: steps });
    assert.equal(out[0], server);
    assert.equal(out[1]!.activity, undefined);
    assert.equal(out[2]!.activity?.steps?.items[0]?.text, 'codex step');
  });
});

const steps = (n: number, active: number): Step[] => Array.from({ length: n }, (_, i) => ({ text: `step ${i + 1}`, state: i < active ? 'done' : i === active ? 'active' : 'pending' }));

describe('agents layout', () => {
  it('folds done steps and cuts pending ones to fit', () => {
    const s = steps(6, 2);
    assert.equal(fitSteps(s, 6).length, 6);
    assert.deepEqual(fitSteps(s, 4).map((r) => (r.kind === 'step' ? r.step.text : r.kind)), ['stepsDone', 'step 3', 'step 4', 'stepsMore']);
    assert.deepEqual(fitSteps(s, 1), [{ kind: 'step', step: s[2] }]);
    assert.deepEqual(fitSteps(steps(3, 3), 1), [{ kind: 'stepsDone', count: 3 }]);
    assert.deepEqual(fitSteps(s, 0), []);
    // Never more rows than given: the done line goes first.
    for (let n = 1; n <= 8; n++) for (let active = 0; active <= 6; active++) assert.ok(fitSteps(steps(6, active), n).length <= n, `${n} rows, active ${active}`);
    assert.deepEqual(fitSteps(steps(3, 1), 2).map((r) => (r.kind === 'step' ? r.step.text : r.kind)), ['step 2', 'step 3']);
    assert.deepEqual(fitSteps(steps(5, 0), 2).map((r) => (r.kind === 'step' ? r.step.text : r.kind)), ['step 1', 'stepsMore']);
  });

  it('charges each agent the rows it drew, leaving folded rows to the next', () => {
    const long = agent(1, { status: 'busy', steps: { source: 'rex-info', items: steps(8, 8), updatedAt: NOW } });
    const next = agent(2, { status: 'busy', tool: { name: 'Bash', at: NOW, running: true } });
    assert.deepEqual(layoutAgents([long, next], 4).map((r) => r.kind), ['agent', 'stepsDone', 'agent', 'tool']);
  });

  it('gives every agent a row, then the rest by priority: tool, steps, prompt', () => {
    const busy = agent(1, { status: 'busy', title: 'T', prompt: 'P', steps: { source: 'rex-info', items: steps(3, 1), updatedAt: NOW }, tool: { name: 'Bash', at: NOW, running: true } });
    const idle = agent(2, { status: 'idle', prompt: 'later', tool: { name: 'Read', at: NOW, running: false } });
    assert.equal(agentRowDemand(busy), 6);
    // The idle agent's last tool is history: only its own row.
    assert.equal(agentRowDemand(idle), 1);
    assert.deepEqual(layoutAgents([idle, busy], 7).map((r) => r.kind), ['agent', 'prompt', 'step', 'step', 'step', 'tool', 'agent']);
    assert.deepEqual(layoutAgents([idle, busy], 3).map((r) => r.kind), ['agent', 'tool', 'agent']);
    assert.deepEqual(layoutAgents([idle, busy, agent(3, { status: 'idle' })], 2).map((r) => r.kind), ['agent', 'more']);
    assert.deepEqual(layoutAgents([agent(4)], 5), []);
  });

  it('budgets the agents only from spare rows, keeping a few when the lists are long', () => {
    const procs = { ok: true as const, data: { partial: false, list: [agent(1, { status: 'busy', steps: { source: 'rex-info' as const, items: steps(10, 1), updatedAt: NOW } })] } };
    const demand = agentsDemand(procs);
    assert.equal(demand, 11);
    const short = budget(60, gitInfo(2), undefined, undefined, demand);
    assert.equal(short.agents, demand);
    const long = budget(30, gitInfo(40), undefined, undefined, demand);
    assert.equal(long.agents, MIN_AGENT_ROWS);
    assert.ok(long.files >= 3);
    assert.equal(budget(FIXED_ROWS + 4, gitInfo(40), undefined, undefined, demand).agents, 0);
    assert.equal(budget(60, gitInfo(2), undefined, undefined, 0).agents, 0);
  });

  it('counts the line an empty commit list still draws', () => {
    const none = gitInfo(3);
    assert.ok(none.commits.ok);
    const empty = { ...none, commits: { ok: true as const, data: { ...none.commits.data, commits: [] } } };
    for (let h = FIXED_ROWS; h <= 40; h++) {
      const lines = render({ info: empty, height: h, processes: { ok: true, data: { partial: false, list: [agent(1, { status: 'busy', steps: { source: 'rex-info', items: steps(10, 3), updatedAt: NOW } })] } } });
      assert.equal(lines.length, h, `height ${h}`);
      // The key bar is the last line: nothing pushed it out.
      assert.match(lines.at(-1)!, /quit|q$/, `height ${h}`);
    }
  });
});

function gitInfo(fileCount: number): GitInfo {
  const files = Array.from({ length: fileCount }, (_, i) => ({ path: `f${i}.ts`, kind: 'modified' as const, staged: false, unstaged: true, added: 1, deleted: 0 }));
  return {
    schemaVersion: 1,
    dir: '/work/app',
    takenAt: NOW,
    repo: { ok: true, data: { root: '/work/app', gitDir: '/work/app/.git', commonDir: '/work/app/.git' } },
    status: { ok: true, data: { root: '/work/app', branch: 'main', head: 'a'.repeat(40), unborn: false, files } },
    commits: { ok: true, data: { mode: 'recent', truncated: false, commits: [{ sha: '1'.repeat(40), shortSha: '1111111', subject: 'init', time: NOW / 1000 }] } },
    worktrees: {
      ok: true,
      data: [
        { path: '/work/app', branch: 'main', bare: false, detached: false, current: true },
        { path: '/work/app-wt/fix', branch: 'fix', bare: false, detached: false, current: false },
      ],
    },
  };
}

function render(props: Partial<PanelProps>): string[] {
  const p: PanelProps = { info: gitInfo(2), pr: undefined, selected: undefined, width: 60, height: 40, refreshing: false, prLoading: false, status: undefined, now: NOW, ...props };
  return renderToString(createElement(Panel, p), { columns: p.width })
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trimEnd());
}

describe('agents section', () => {
  const plan = nextStep(planSteps(['create the form', 'fill the data', 'test'], NOW - 10 * 60_000), NOW - 2 * 60_000);
  const twoHours = NOW - 2 * 3600_000;
  const busy = agent(1, { status: 'busy', title: 'Form wizard', prompt: 'build the form', steps: { source: 'rex-info', items: plan, updatedAt: NOW }, tool: { name: 'Bash', detail: 'npm test', at: NOW - 12_000, running: true } }, '/work/app', twoHours);
  const other = agent(2, { status: 'idle', prompt: 'fix the crash' }, '/work/app-wt/fix', twoHours);

  it('shows each agent with its title, steps and current tool in the empty space', () => {
    const lines = render({ processes: { ok: true, data: { partial: false, list: [other, busy] } } });
    const at = lines.findIndex((l) => /AGENTS 2/.test(l));
    assert.ok(at > 0, lines.join('\n'));
    assert.match(lines[at + 1]!, /^ ◆ claude Form wizard\s+busy 2h$/);
    assert.match(lines[at + 2]!, /^ {3}› build the form$/);
    assert.match(lines[at + 3]!, /^ {3}✓ create the form$/);
    assert.match(lines[at + 4]!, /^ {3}▸ fill the data\s+2m$/);
    assert.match(lines[at + 5]!, /^ {3}· test$/);
    assert.match(lines[at + 6]!, /^ {3}└ Bash: npm test\s+12s$/);
    // Another worktree's agent says where it runs.
    assert.match(lines[at + 7]!, /^ ◆ claude fix fix the crash\s+idle 2h$/);
    assert.equal(lines.length, 40);
  });

  it('shows no section when no agent has activity, and keeps the pane height', () => {
    for (const processes of [undefined, { ok: true as const, data: { partial: false, list: [agent(3)] } }]) {
      const lines = render({ processes });
      assert.ok(!lines.some((l) => /AGENTS/.test(l)));
      assert.equal(lines.length, 40);
    }
  });

  it('caps a long worktree name and status in the agent row', () => {
    const odd = agent(4, { status: 'waiting-for-a-very-long-time', title: 'Title' }, '/work/a-really-long-worktree-name-here', twoHours);
    const lines = render({ processes: { ok: true, data: { partial: false, list: [odd] } }, width: 50 });
    const row = lines.find((l) => /◆ claude/.test(l))!;
    assert.match(row, /◆ claude a-really-long-w… Title\s+waiting-f… 2h$/);
  });

  it('fits a small pane and never draws wider than it', () => {
    const lines = render({ processes: { ok: true, data: { partial: false, list: [busy] } }, height: 22, width: 30 });
    assert.ok(lines.length <= 22);
    for (const l of lines) assert.ok([...l].length <= 30, `too wide: ${l}`);
    assert.ok(lines.some((l) => /▸ fill the data/.test(l)), lines.join('\n'));
  });

  it('prints the activity in the text output', () => {
    const out = activityLines(busy.activity!, NOW);
    assert.deepEqual(out, ['busy · Form wizard', 'prompt: build the form', 'steps:', '  ✓ create the form', '  ▸ fill the data  (2m)', '  · test', 'tool: Bash: npm test  (running, 12s)']);
  });
});
