import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { MAX_SUBAGENT_READS, MAX_SUBAGENTS, parseTranscript, projectDirName, readActivity, readSubagents, todoSteps, toolDetail, withActivity } from '../src/agents/activity.js';
import { readSmallFile, readTail } from '../src/core/files.js';
import { activityLines } from '../src/report/format.js';
import { parseLstart } from '../src/agents/procs.js';
import { planSteps, writeStepsFile, nextStep } from '../src/agents/steps.js';
import type { GitInfo } from '../src/report/snapshot.js';
import type { AgentActivity, RunningProcess, Step, Subagent } from '../src/core/types.js';
import { agentRowDemand, agentsDemand, budget, countProcesses, FIXED_ROWS, fitSteps, fitSubagents, layoutAgents, MIN_AGENT_ROWS, processSummary } from '../src/ui/model.js';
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

/**
 * A session transcript with subagents beside it, as Claude Code lays them
 * out: `<sessionId>/subagents/agent-<id>.jsonl` (+ `.meta.json`), workflow
 * agents under `workflows/<run>/`. `age` sets each transcript's mtime before NOW.
 */
function sessionWithSubagents(subs: Array<{ id: string; dir?: string; meta?: object | string; lines: string[]; age: number }>): string {
  const dir = tempDir();
  const transcript = join(dir, 's-1.jsonl');
  writeFileSync(transcript, '');
  for (const sub of subs) {
    const at = join(dir, 's-1', 'subagents', sub.dir ?? '');
    mkdirSync(at, { recursive: true });
    const file = join(at, `agent-${sub.id}.jsonl`);
    writeFileSync(file, sub.lines.join('\n'));
    if (sub.meta !== undefined) writeFileSync(join(at, `agent-${sub.id}.meta.json`), typeof sub.meta === 'string' ? sub.meta : JSON.stringify(sub.meta));
    utimesSync(file, (NOW - sub.age) / 1000, (NOW - sub.age) / 1000);
  }
  return transcript;
}

const side = { isSidechain: true };

describe('subagents', () => {
  it('lists the ones at work and the ones just ended, workflow agents included, at work first', async () => {
    const transcript = sessionWithSubagents([
      { id: 'a1', meta: { description: 'Explore the code', agentType: 'Explore' }, lines: [toolUse('x', 'Grep', { pattern: 'foo' }, undefined, side)], age: 5_000 },
      { id: 'a2', meta: { description: 'Write tests', finished: true }, lines: [toolUse('y', 'Bash', { command: 'npm test' }, undefined, side)], age: 20_000 },
      // A workflow agent: never `finished`, so while its last write is recent it counts as at work.
      { id: 'w1', dir: 'workflows/wf_1', meta: { description: 'search', agentType: 'workflow-subagent' }, lines: [toolUse('z', 'Read', { file_path: '/a/b.ts' }, undefined, side), toolResult('z')], age: 30_000 },
      // Waiting on a long tool call: still at work after the quiet minute.
      { id: 'a3', meta: { description: 'Build' }, lines: [toolUse('b', 'Bash', { description: 'Build it' }, undefined, side)], age: 5 * 60_000 },
      // Unfinished but silent past the quiet minute with nothing open: interrupted, not listed.
      { id: 'a4', meta: { description: 'Gone' }, lines: [toolUse('c', 'Read', { file_path: '/a' }, undefined, side), toolResult('c')], age: 2 * 60_000 },
      // Too old to look at.
      { id: 'a5', meta: { description: 'Old' }, lines: [toolUse('d', 'Bash', { command: 'x' }, undefined, side)], age: 30 * 60_000 },
    ]);
    const { list, error } = await readSubagents(transcript, NOW);
    assert.equal(error, undefined);
    assert.deepEqual(
      list.map((s) => [s.id, s.description, s.running, s.tool?.name, s.tool?.running]),
      [
        ['a1', 'Explore the code', true, 'Grep', true],
        ['w1', 'search', true, 'Read', false],
        ['a3', 'Build', true, 'Bash', true],
        ['a2', 'Write tests', false, 'Bash', false],
      ],
    );
  });

  it('works without a meta file, names a broken one, and caps the list', async () => {
    const many = Array.from({ length: MAX_SUBAGENTS + 2 }, (_, i) => ({ id: `m${i}`, lines: [toolUse(`t${i}`, 'Grep', { pattern: 'p' }, undefined, side)], age: 1000 + i }));
    const transcript = sessionWithSubagents([...many, { id: 'bad', meta: '{nope', lines: [], age: 500 }]);
    const { list, error } = await readSubagents(transcript, NOW);
    assert.equal(list.length, MAX_SUBAGENTS);
    assert.equal(list[0]?.id, 'm0');
    assert.equal(list[0]?.description, undefined);
    assert.match(error ?? '', /^bad: /);
  });

  it('counts the ones at work before capping the list', async () => {
    const many = Array.from({ length: MAX_SUBAGENTS + 2 }, (_, i) => ({ id: `m${i}`, lines: [toolUse(`t${i}`, 'Grep', { pattern: 'p' }, undefined, side)], age: 1000 + i }));
    const { list, running } = await readSubagents(sessionWithSubagents(many), NOW);
    assert.equal(list.length, MAX_SUBAGENTS);
    assert.equal(running, MAX_SUBAGENTS + 2);
  });

  it('reads only the most recently written files', async () => {
    const fresh = Array.from({ length: MAX_SUBAGENT_READS }, (_, i) => ({ id: `f${i}`, lines: [toolUse(`t${i}`, 'Grep', { pattern: 'p' }, undefined, side)], age: 1000 + i }));
    // Older than every fresh one, so past the cap: its broken meta is never read.
    const transcript = sessionWithSubagents([...fresh, { id: 'late', meta: '{nope', lines: [], age: 5000 }]);
    const { list, error } = await readSubagents(transcript, NOW);
    assert.equal(error, undefined);
    assert.equal(list.length, MAX_SUBAGENTS);
  });

  it('is empty for a session that started none', async () => {
    const dir = tempDir();
    assert.deepEqual(await readSubagents(join(dir, 's-1.jsonl'), NOW), { list: [], events: [] });
  });

  it("are attached to the agent's activity, a broken one an error beside the session's own", async () => {
    const claudeDir = claudeHome({ status: 'busy', procStart: 'Wed Dec  2 10:00:00 2026' }, [toolUse('t', 'Agent', { description: 'Explore' })]);
    const base = join(claudeDir, 'projects', projectDirName('/work/app'), 's-1', 'subagents');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'agent-q1.jsonl'), toolUse('g', 'Grep', { pattern: 'x' }, undefined, side));
    writeFileSync(join(base, 'agent-q1.meta.json'), JSON.stringify({ description: 'Explore' }));
    mkdirSync(join(base, 'agent-q2.jsonl'));
    const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => Date.now() });
    assert.equal(a?.tool?.name, 'Agent');
    assert.deepEqual(a?.subagents?.map((s) => [s.id, s.running]), [['q1', true]]);
    assert.match(a?.error ?? '', /^claude session: subagents: .*not a regular file/);
  });
});

describe('subagents layout', () => {
  const sub = (id: string, running = true): Subagent => ({ id, description: `task ${id}`, running, updatedAt: NOW - 20_000, ...(running ? { tool: { name: 'Grep', detail: 'foo', at: NOW - 12_000, running: true } } : {}) });

  it('folds the ones that do not fit', () => {
    assert.deepEqual(fitSubagents([sub('a'), sub('b'), sub('c')], 2).map((r) => r.kind), ['subagent', 'subagentsMore']);
    assert.deepEqual(fitSubagents([sub('a')], 0), []);
  });

  it('gives them rows after the tool, keeping one for the step in progress', () => {
    const plan = nextStep(planSteps(['one', 'two'], NOW), NOW);
    const p = agent(1, { status: 'busy', tool: { name: 'Agent', at: NOW, running: true }, steps: { source: 'rex-info', items: plan, updatedAt: NOW }, subagents: [sub('a'), sub('b'), sub('c')] });
    assert.equal(agentRowDemand(p), 1 + 2 + 1 + 3);
    assert.deepEqual(layoutAgents([p], 5).map((r) => r.kind), ['agent', 'step', 'tool', 'subagent', 'subagentsMore']);
    assert.deepEqual(layoutAgents([p], 7).map((r) => r.kind), ['agent', 'step', 'step', 'tool', 'subagent', 'subagent', 'subagent']);
    // One row left after the tool: the step in progress keeps it.
    assert.deepEqual(layoutAgents([p], 3).map((r) => r.kind), ['agent', 'step', 'tool']);
  });

  it('counts an agent with a subagent at work as working', () => {
    const idle = agent(1, { status: 'idle', title: 'A' });
    const bg = agent(2, { status: 'idle', title: 'B', subagents: [sub('a')] });
    assert.equal(layoutAgents([idle, bg], 3)[0]?.kind === 'agent' && (layoutAgents([idle, bg], 3)[0] as { proc: RunningProcess }).proc.pid, 2);
  });

  it('counts the ones at work on the agent row and in the heading, even with no room for their rows', () => {
    const plan = nextStep(planSteps(['one', 'two'], NOW), NOW);
    const p = agent(1, { status: 'busy', title: 'Main', tool: { name: 'Agent', at: NOW, running: true }, steps: { source: 'rex-info', items: plan, updatedAt: NOW }, subagents: [sub('a'), sub('b'), sub('c'), sub('d', false)] });
    const lines = render({ height: 20, processes: { ok: true, data: { partial: false, list: [p] } } });
    const at = lines.findIndex((l) => /AGENTS/.test(l));
    assert.match(lines[at]!, /AGENTS 1 ↳3/);
    assert.match(lines[at + 1]!, /claude ↳3 Main\s+busy \d+h$/);
    // The row budget left no subagent rows: the counts are all that shows them.
    assert.ok(!lines.slice(at + 2).some((l) => /task [abc]/.test(l)), lines.join('\n'));
    assert.match(lines.find((l) => /^\s*● app\b/.test(l)) ?? '', /◆1↳3$/);
  });

  it('adds the subagents at work to the process summary', () => {
    const p = agent(1, { status: 'busy', subagents: [sub('a'), sub('b'), sub('c', false)] });
    assert.deepEqual(countProcesses([p]), { agents: 1, servers: 0, subagents: 2 });
    assert.equal(processSummary(countProcesses([p])), '1 agent · 2 subagents');
    // Subagents last: a narrow heading truncates them before the server count.
    assert.equal(processSummary({ agents: 1, servers: 1, subagents: 1 }), '1 agent · 1 server · 1 subagent');
  });

  it("counts the reader's total, not only the listed ones", () => {
    const p = agent(1, { status: 'busy', subagents: [sub('a'), sub('b')], subagentsRunning: 12 });
    assert.equal(countProcesses([p]).subagents, 12);
    const lines = render({ processes: { ok: true, data: { partial: false, list: [p] } } });
    assert.match(lines.find((l) => /AGENTS/.test(l)) ?? '', /AGENTS 1 ↳12/);
  });

  it('keeps the AGENTS totals when agents fold into +N more', () => {
    const list = [1, 2, 3, 4].map((pid) => agent(pid, { status: 'busy', title: `T${pid}`, subagents: [sub('a'), sub('b')] }));
    const tall = render({ height: 40, processes: { ok: true, data: { partial: false, list } } });
    const short = render({ height: 20, processes: { ok: true, data: { partial: false, list } } });
    // The short pane draws fewer agents than run, and says so.
    assert.ok(short.some((l) => /^\s+\+\d+ more$/.test(l)), short.join('\n'));
    for (const lines of [tall, short]) assert.match(lines.find((l) => /AGENTS/.test(l)) ?? '', /AGENTS 4 ↳8$/);
  });

  it('keeps status and age on a narrow agent row, the count taking title room', () => {
    const p = agent(1, { status: 'busy', title: 'A long session title', subagents: [sub('a'), sub('b'), sub('c')] }, '/work/app-wt/fix', NOW - 60_000);
    const lines = render({ width: 38, processes: { ok: true, data: { partial: false, list: [p] } } });
    const row = lines.find((l) => /◆ claude/.test(l)) ?? '';
    assert.match(row, /↳3 .*busy 1m$/);
    assert.ok(row.length <= 38, row);
  });

  it('draws them under the agent, and in the text output', () => {
    const p = agent(1, { status: 'busy', title: 'Main', subagents: [sub('a'), sub('b', false)] }, '/work/app', NOW - 60_000);
    const lines = render({ processes: { ok: true, data: { partial: false, list: [p] } } });
    const at = lines.findIndex((l) => /AGENTS 1/.test(l));
    assert.match(lines[at + 2]!, /^ {3}↳ task a · Grep: foo\s+12s$/);
    assert.match(lines[at + 3]!, /^ {3}✓ task b\s+20s$/);
    assert.deepEqual(activityLines(p.activity!, NOW).slice(1), ['subagents:', '  ↳ task a  Grep: foo  (running, 20s)', '  ✓ task b  (ended, 20s)']);
  });
});
