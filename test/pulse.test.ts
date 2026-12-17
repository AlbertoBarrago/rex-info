import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { parseTranscript, projectDirName, PULSE_WINDOW_MS, readActivity, TRANSCRIPT_TAIL_BYTES } from '../src/agents/activity.js';
import type { GitInfo } from '../src/report/snapshot.js';
import type { AgentActivity, Processes, ProcessesError, RunningProcess, Section } from '../src/core/types.js';
import { agentsDemand, budget, FIXED_ROWS, MAX_FILES, noticeBudget } from '../src/ui/model.js';
import { Panel } from '../src/ui/Panel.js';
import {
  AGENT_PULSE_ROWS,
  bpm,
  brailleRows,
  DOT_MS,
  ecgTrace,
  lastCall,
  layoutPulse,
  MAX_PULSE_AGENTS,
  MAX_PULSE_ROWS,
  MIN_PULSE_ROWS,
  mergePulse,
  MIN_TOKEN_COLS,
  pickTraces,
  pulseAxis,
  pulseRowDemand,
  PULSE_LEGEND,
  spanLabel,
  splitPulse,
  tokenRate,
  tokensPerMinute,
  traceColor,
  type PulseHistory,
} from '../src/ui/pulse.js';
import { tempDir } from './helpers.js';

/** On a bucket boundary plus 5 s, so column edges are easy to reason about. */
const NOW = Date.UTC(2026, 11, 2, 12, 0, 5);
const START = new Date(2026, 11, 2, 10, 0, 0).getTime();
const iso = (ms: number): string => new Date(ms).toISOString();
const rec = (o: object): string => JSON.stringify(o);
const call = (id: string, at: number, extra: object = {}): string =>
  rec({ type: 'assistant', timestamp: iso(at), ...extra, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } });

const agent = (pid: number, activity?: AgentActivity): RunningProcess => ({
  pid,
  startedAt: START,
  kind: 'agent',
  agent: 'claude',
  command: 'claude',
  cwd: '/work/app',
  worktree: '/work/app',
  endpoints: [],
  ...(activity ? { activity } : {}),
});
const procs = (list: RunningProcess[]): Section<Processes, ProcessesError> => ({ ok: true, data: { list, partial: false } });

/** A Claude config dir with session 200's file, its transcript, and optional subagent transcripts. */
function claudeHome(transcript: string, subs: Array<{ id: string; lines: string[]; age: number }> = []): string {
  const dir = tempDir();
  mkdirSync(join(dir, 'sessions'));
  writeFileSync(join(dir, 'sessions', '200.json'), JSON.stringify({ pid: 200, sessionId: 's-1', cwd: '/work/app', procStart: 'Wed Dec  2 10:00:00 2026', status: 'busy' }));
  const project = join(dir, 'projects', projectDirName('/work/app'));
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 's-1.jsonl'), transcript);
  for (const s of subs) {
    const at = join(project, 's-1', 'subagents');
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, `agent-${s.id}.jsonl`), s.lines.join('\n'));
    utimesSync(join(at, `agent-${s.id}.jsonl`), (NOW - s.age) / 1000, (NOW - s.age) / 1000);
  }
  return dir;
}

describe('pulse: transcript', () => {
  it('collects the calls since `since`, oldest first, and stops caring at the first older record', () => {
    const since = NOW - 60_000;
    const text = [call('old', since - 1000), call('a', since + 1000), rec({ type: 'user', timestamp: iso(since + 2000), message: { content: 'hi' } }), call('b', NOW - 1000), 'half {'].join('\n');
    const t = parseTranscript(text, { since });
    assert.deepEqual(t.pulse, { events: [{ id: 'a', at: since + 1000 }, { id: 'b', at: NOW - 1000 }] });
  });

  it("says how far back it reached when the text does not reach `since`, and nothing when it has no timestamps", () => {
    const since = NOW - 60_000;
    assert.deepEqual(parseTranscript(call('a', NOW - 5000), { since }).pulse, { events: [{ id: 'a', at: NOW - 5000 }], earliest: NOW - 5000 });
    assert.deepEqual(parseTranscript('{"type":"x"}', { since }).pulse, { events: [], earliest: Number.POSITIVE_INFINITY });
  });

  it('shows an open question before the newer calls made beside it, until it is answered', () => {
    const ask = rec({ type: 'assistant', timestamp: iso(NOW - 2000), message: { content: [{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: {} }] } });
    const answer = rec({ type: 'user', timestamp: iso(NOW), message: { content: [{ type: 'tool_result', tool_use_id: 'q', content: 'yes' }] } });
    assert.equal(parseTranscript([ask, call('b', NOW - 1000)].join('\n')).tool?.name, 'AskUserQuestion');
    const after = parseTranscript([ask, call('b', NOW - 1000), answer].join('\n')).tool;
    assert.deepEqual([after?.name, after?.running], ['Bash', true]);
  });

  it('leaves the pulse out without `since`, and skips subagent records in a session transcript', () => {
    assert.equal(parseTranscript(call('a', NOW)).pulse, undefined);
    const t = parseTranscript([call('old', NOW - 120_000), call('a', NOW - 1000), call('s', NOW - 500, { isSidechain: true })].join('\n'), { since: NOW - 60_000 });
    assert.deepEqual(t.pulse?.events.map((e) => e.id), ['a']);
  });
});

describe('pulse: agent activity', () => {
  it("covers the whole window for a whole transcript, and adds its subagents' calls", async () => {
    const claudeDir = claudeHome([call('a', NOW - 30_000), call('b', NOW - 2000)].join('\n'), [{ id: 'x1', lines: [call('s', NOW - 10_000, { isSidechain: true }), rec({ type: 'user', isSidechain: true, message: { content: [{ type: 'tool_result', tool_use_id: 's', content: 'ok' }] } })], age: 70_000 }]);
    const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => NOW });
    assert.equal(a?.pulse?.since, NOW - PULSE_WINDOW_MS);
    assert.deepEqual(a?.pulse?.events, [
      { id: 'a', at: NOW - 30_000 },
      { id: 'x1:s', at: NOW - 10_000, subagent: true },
      { id: 'b', at: NOW - 2000 },
    ]);
    // The ended subagent is not listed, but its calls still count.
    assert.equal(a?.subagents, undefined);
  });

  it("keeps a subagent's calls made before a large tool result", async () => {
    const result = rec({ type: 'user', isSidechain: true, timestamp: iso(NOW - 20_000), message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'x'.repeat(200 * 1024) }] } });
    const lines = [call('s1', NOW - 30_000, { isSidechain: true }), result, call('s2', NOW - 10_000, { isSidechain: true })];
    const claudeDir = claudeHome(call('a', NOW - 40_000), [{ id: 'x1', lines, age: 10_000 }]);
    const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => NOW });
    assert.deepEqual(a?.pulse?.events.map((e) => e.id), ['a', 'x1:s1', 'x1:s2']);
  });

  it('starts the known part at the oldest record read when the tail is cut', async () => {
    const filler = rec({ type: 'user', timestamp: iso(NOW - 60_000), message: { content: [{ type: 'tool_result', tool_use_id: 'z', content: 'x'.repeat(TRANSCRIPT_TAIL_BYTES) }] } });
    const claudeDir = claudeHome([call('lost', NOW - 90_000), filler, call('b', NOW - 2000)].join('\n'));
    const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => NOW });
    assert.equal(a?.pulse?.since, NOW - 2000);
    assert.deepEqual(a?.pulse?.events.map((e) => e.id), ['b']);
  });

  it('knows nothing of a cut tail without timestamps', async () => {
    const filler = rec({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'z', content: 'x'.repeat(TRANSCRIPT_TAIL_BYTES) }] } });
    const claudeDir = claudeHome([call('lost', NOW - 90_000), filler, rec({ type: 'ai-title', aiTitle: 'T' })].join('\n'));
    const a = await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => NOW });
    assert.equal(a?.pulse?.since, NOW);
    assert.deepEqual(a?.pulse?.events, []);
  });
});

describe('pulse: history', () => {
  const window = PULSE_WINDOW_MS;
  const withPulse = (pid: number, since: number, events: Array<{ id: string; at: number; subagent?: boolean }>) => agent(pid, { pulse: { since, events } });

  it('keeps calls across reads that overlap, counting a call seen twice once', () => {
    const first = mergePulse(undefined, procs([withPulse(1, NOW - 20_000, [{ id: 'a', at: NOW - 15_000 }])]), NOW, window)!;
    assert.equal(first.since, NOW - 20_000);
    const later = NOW + 10_000;
    const second = mergePulse(first, procs([withPulse(1, NOW - 5000, [{ id: 'b', at: NOW + 5000 }])]), later, window)!;
    assert.equal(second.since, NOW - 20_000);
    assert.deepEqual(Object.keys(second.events).sort(), [`1-${START}:a`, `1-${START}:b`]);
    const again = mergePulse(second, procs([withPulse(1, NOW, [{ id: 'b', at: NOW + 5000 }])]), later + 10_000, window)!;
    assert.equal(Object.keys(again.events).length, 2);
  });

  it('starts over after a gap, takes the least covered agent, and drops what left the window', () => {
    const first = mergePulse(undefined, procs([withPulse(1, NOW - 20_000, [{ id: 'a', at: NOW - 15_000 }])]), NOW, window)!;
    // The next read only reaches back to after the first one: what lies between is unknown.
    const gap = mergePulse(first, procs([withPulse(1, NOW + 1000, [{ id: 'b', at: NOW + 2000 }]), withPulse(2, NOW - 60_000, [])]), NOW + 10_000, window)!;
    assert.equal(gap.since, NOW + 1000);
    assert.deepEqual(Object.keys(gap.events), [`1-${START}:b`]);
    const old = mergePulse(undefined, procs([withPulse(1, NOW - 2 * window, [{ id: 'x', at: NOW - window - 1 }])]), NOW, window)!;
    assert.equal(old.since, NOW - window);
    assert.deepEqual(old.events, {});
  });

  it('hides the chart without a Claude pulse, and keeps it through a failed read', () => {
    assert.equal(mergePulse(undefined, procs([agent(1)]), NOW, window), undefined);
    const h: PulseHistory = { since: NOW - 1000, seenAt: NOW, events: {} };
    assert.equal(mergePulse(h, { ok: false, error: { kind: 'ps-missing' } }, NOW, window), h);
  });
});

describe('pulse: trace', () => {
  const history = (since: number, ats: number[]): PulseHistory => ({
    since,
    seenAt: NOW,
    events: Object.fromEntries(ats.map((at, i) => [`k${i}`, { id: `k${i}`, at }])),
  });
  /** NOW is 12:00:05, so with 20 dots the first is 11:59:46 and the last the current second. */
  const first = Math.floor(NOW / DOT_MS) * DOT_MS - 19 * DOT_MS;

  it('is a flat baseline when idle, unknown (null) before `since`, the last dot the current second', () => {
    const ys = ecgTrace(history(first + 5 * DOT_MS, []), NOW, 20, 12);
    assert.deepEqual(ys, [null, null, null, null, null, ...new Array(15).fill(8)]);
  });

  it('draws one beat per call: P bump, Q dip, R spike, S dip, T hump', () => {
    const ys = ecgTrace(history(0, [first + 10 * DOT_MS + 400]), NOW, 20, 12);
    // base 8, a single call reaches 85% of the room above it.
    assert.deepEqual(ys.slice(5, 17), [8, 7, 7, 8, 9, 1, 11, 8, 7, 6, 7, 8]);
    // A burst in one second goes higher, up to the top dot row.
    const burst = ecgTrace(history(0, Array.from({ length: 4 }, () => first + 10 * DOT_MS)), NOW, 20, 12);
    assert.equal(burst[10], 0);
  });

  it('stays inside the canvas at the smallest height, with beats cut at both edges', () => {
    // 2 text rows: 8 dot rows, baseline at 4; calls on the first and last dot.
    const ys = ecgTrace(history(0, [first, NOW]), NOW, 20, 8);
    assert.ok(ys.every((y) => y !== null && y >= 0 && y <= 7), String(ys));
    assert.equal(ys[0], 1);
    assert.equal(ys[19], 1);
    const rows = brailleRows(ys, 2);
    assert.deepEqual(rows.map((r) => [...r].length), [10, 10]);
  });

  it('drops a last odd point rather than drawing half a character', () => {
    assert.deepEqual(brailleRows([3, 3, 3], 1).map((r) => [...r].length), [1]);
  });

  it('ignores calls in the unknown part and calls outside the span', () => {
    const ys = ecgTrace(history(first + 12 * DOT_MS, [first + 10 * DOT_MS, first - 60_000, NOW + 5000]), NOW, 20, 12);
    assert.ok(ys.every((y) => y === null || y === 8));
  });

  it('turns the points into braille rows, joining them so the line never breaks', () => {
    // Two dot columns, one character: a point on the top row, then one on the bottom row of a 1-row canvas.
    assert.deepEqual(brailleRows([0, 3], 1), [String.fromCharCode(0x2800 + 0x01 + 0x08 + 0x10 + 0x20 + 0x80)]);
    assert.deepEqual(brailleRows([null, null, 3, 3], 1), [` ${String.fromCharCode(0x2800 + 0x40 + 0x80)}`]);
    // Rows split at four dots: a spike from row 1 into row 0.
    assert.deepEqual(brailleRows([5, 1], 2), [String.fromCharCode(0x2800 + 0x10 + 0x20 + 0x80), String.fromCharCode(0x2800 + 0x02 + 0x08 + 0x10)]);
  });

  it('counts the calls of the last minute as bpm, and reports the newest call', () => {
    const h = history(0, [NOW - 70_000, NOW - 59_000, NOW - 1000, NOW + 1000]);
    assert.equal(bpm(h, NOW), 2);
    // A call stamped ahead of the clock is not the last one yet.
    assert.equal(lastCall(h, NOW), NOW - 1000);
    assert.equal(lastCall(h, NOW + 1000), NOW + 1000);
    assert.equal(lastCall(history(0, []), NOW), undefined);
  });

  it('colours by height, faded on the older side', () => {
    assert.equal(traceColor(5, 6, 59, 60), '#3ddc97');
    assert.equal(traceColor(0, 6, 59, 60), '#ff5fd7');
    assert.notEqual(traceColor(0, 6, 0, 60), '#ff5fd7');
  });
});

describe('pulse: layout', () => {
  const info = (files: number): GitInfo =>
    ({
      repo: { ok: true, data: { root: '/work/app', gitDir: '/work/app/.git', commonDir: '/work/app/.git' } },
      status: {
        ok: true,
        data: {
          branch: 'main',
          detached: false,
          head: 'abc1234',
          upstream: null,
          files: Array.from({ length: files }, (_, i) => ({ path: `f${i}.ts`, kind: 'modified', staged: false, unstaged: true, added: 1, deleted: 0 })),
          stashes: 0,
        },
      },
      commits: { ok: true, data: { mode: 'recent', base: null, commits: [] } },
      worktrees: { ok: true, data: [{ path: '/work/app', branch: 'main', head: 'abc1234', current: true, locked: false, prunable: false, bare: false, detached: false }] },
    }) as unknown as GitInfo;

  it('gets only rows the other sections leave, at most MAX_PULSE_ROWS, none without room for two', () => {
    assert.equal(budget(60, info(1), undefined, undefined, 0, true).pulse, MAX_PULSE_ROWS);
    assert.equal(budget(60, info(1), undefined, undefined, 0, false).pulse, 0);
    assert.equal(budget(FIXED_ROWS + 6, info(1), undefined, undefined, 0, true).pulse, 0);
    // A long file list stops at MAX_FILES, so the chart still shows.
    const crowded = budget(30, info(40), undefined, undefined, 0, true);
    assert.equal(crowded.files, MAX_FILES);
    assert.ok(crowded.pulse >= MIN_PULSE_ROWS);
  });

  it('takes only the rows its blocks fill, so none stays blank under a long file list', () => {
    for (const traces of [2, 3, 4, 5, 9]) {
      for (let h = FIXED_ROWS; h < 80; h++) {
        const b = budget(h, info(200), undefined, undefined, 0, true, traces);
        if (b.pulse === 0) continue;
        const layout = layoutPulse(traces, b.pulse);
        const drawn = layout.kind === 'one' ? layout.rows : layout.shown * AGENT_PULSE_ROWS + Number(layout.more > 0);
        assert.equal(b.pulse, drawn, `${traces} traces at height ${h}`);
        // Fixed rows, the PR line, the worktree, the empty commit list's line, the chart's heading and gap.
        assert.equal(FIXED_ROWS + 3 + b.files + b.pulse + 2 + Number(b.pulseAxis), h, `${traces} traces at height ${h}`);
      }
    }
  });

  it('draws the chart under the agents within the width', () => {
    const h: PulseHistory = { since: NOW - PULSE_WINDOW_MS, seenAt: NOW, events: { a: { id: 'a', at: NOW - 1000 }, b: { id: 'b', at: NOW - 21_000, subagent: true } } };
    const out = renderToString(
      createElement(Panel, { info: info(1), pr: undefined, selected: undefined, width: 40, height: 40, refreshing: false, prLoading: false, status: undefined, now: NOW, processes: procs([]), pulse: h }),
      { columns: 40 },
    );
    assert.match(out, /♥ PULSE 2 bpm · last now/);
    const lines = out.split('\n');
    assert.ok(lines.every((l) => [...l].length <= 40), out);
    const chart = lines.slice(lines.findIndex((l) => l.includes('PULSE')) + 1, -1).join('\n');
    // Braille only, the trace drawn.
    assert.match(chart, /[\u2801-\u28ff]/);
    assert.doesNotMatch(chart, /[█─]/);
  });
});

describe('pulse: per agent', () => {
  /** One clean file, no commits, one worktree: rows to spare for the pulse section. */
  const layoutInfo = (): GitInfo =>
    ({
      repo: { ok: true, data: { root: '/work/app', gitDir: '/work/app/.git', commonDir: '/work/app/.git' } },
      status: { ok: true, data: { branch: 'main', detached: false, head: 'abc1234', upstream: null, files: [], stashes: 0 } },
      commits: { ok: true, data: { mode: 'recent', base: null, commits: [] } },
      worktrees: { ok: true, data: [{ path: '/work/app', branch: 'main', head: 'abc1234', current: true, locked: false, prunable: false, bare: false, detached: false }] },
    }) as unknown as GitInfo;
  const busy = (title: string): AgentActivity => ({ status: 'busy', title, pulse: { since: NOW - PULSE_WINDOW_MS, events: [] } }) as unknown as AgentActivity;
  const a1 = agent(301, busy('build the parser'));
  const a2 = { ...agent(302, busy('write the docs')), worktree: '/work/app-wt/docs' };
  const quiet = agent(303);
  const ev = (p: RunningProcess, id: string, at: number, subagent = false) => [`${p.pid}-${p.startedAt}:${id}`, { id, at, ...(subagent ? { subagent } : {}) }] as const;
  const history: PulseHistory = {
    since: NOW - PULSE_WINDOW_MS,
    seenAt: NOW,
    events: Object.fromEntries([ev(a1, 'x', NOW - 1000), ev(a1, 's1', NOW - 2000, true), ev(a2, 'y', NOW - 3000), ['999-1:gone', { id: 'gone', at: NOW - 4000 }]]),
  };

  it("splits the history by agent, in the given order, an ended subagent's calls only in the whole history", () => {
    const split = splitPulse(history, [a2, quiet, a1]);
    assert.deepEqual(split.map((s) => s.proc.pid), [302, 301]);
    assert.deepEqual(Object.values(split[1]!.history.events).map((e) => e.id), ['x']);
    assert.equal(bpm(split[0]!.history, NOW), 1);
    // Same window as the whole history, so every trace lines up.
    assert.equal(split[0]!.history.since, history.since);
  });

  const withSubs = (p: RunningProcess, subs: Array<{ id: string; running: boolean }>): RunningProcess => ({
    ...p,
    activity: { ...p.activity!, subagents: subs.map((s) => ({ ...s, description: `task ${s.id}`, updatedAt: NOW })) },
  });
  const render = (list: RunningProcess[], h: PulseHistory, height = 60, width = 50): string[] =>
    renderToString(
      createElement(Panel, { info: layoutInfo(), pr: undefined, selected: undefined, width, height, refreshing: false, prLoading: false, status: undefined, now: NOW, processes: procs(list), pulse: h }),
      { columns: width },
    )
      .replace(/\x1b\[[0-9;]*m/g, '')
      .split('\n');

  it('gives each subagent at work its own trace, under its agent, as the reader keys its calls', () => {
    const p1 = withSubs({ ...a1, activity: { ...a1.activity!, pulse: { since: history.since, events: [
      { id: 'x', at: NOW - 1000 },
      { id: 'aa:t1', at: NOW - 2000, subagent: true },
      { id: 'aa:t2', at: NOW - 3000, subagent: true },
      { id: 'aab:t3', at: NOW - 4000, subagent: true },
      { id: 'old:t4', at: NOW - 5000, subagent: true },
    ] } } }, [{ id: 'aa', running: true }, { id: 'aab', running: true }, { id: 'old', running: false }]);
    const h = mergePulse(undefined, procs([p1, a2]), NOW, PULSE_WINDOW_MS)!;
    const ids = splitPulse(h, [p1, a2]).map((t) => [t.proc.pid, t.sub?.id, Object.values(t.history.events).map((e) => e.id)]);
    assert.deepEqual(ids, [
      [301, undefined, ['x']],
      [301, 'aa', ['aa:t1', 'aa:t2']],
      [301, 'aab', ['aab:t3']],
      [302, undefined, []],
    ]);
    // The whole history still counts every call.
    assert.equal(bpm(h, NOW), 5);
  });

  it('keeps the subagents in the same order whichever wrote last', () => {
    const order = (ids: string[]): Array<string | undefined> => splitPulse(history, [withSubs(a1, ids.map((id) => ({ id, running: true })))]).map((t) => t.sub?.id);
    assert.deepEqual(order(['b', 'c', 'a']), [undefined, 'a', 'b', 'c']);
    assert.deepEqual(order(['c', 'a', 'b']), order(['b', 'c', 'a']));
  });

  it('keeps every agent before any subagent when not all fit, in the same order', () => {
    const p1 = withSubs(a1, ['1', '2', '3', '4'].map((id) => ({ id, running: true })));
    const picked = pickTraces(splitPulse(history, [p1, a2]), MAX_PULSE_AGENTS);
    assert.deepEqual(picked.map((t) => `${t.proc.pid}${t.sub ? `/${t.sub.id}` : ''}`), ['301', '301/1', '301/2', '302']);
  });

  it('draws a heart for a single agent and one for its subagent, and one chart once it ends or the pane is short', () => {
    const events = Object.fromEntries([ev(a1, 'x', NOW - 1000), ev(a1, 'aa:t1', NOW - 2000, true), ev(a1, 'aa:t2', NOW - 3000, true)]);
    const h: PulseHistory = { since: NOW - PULSE_WINDOW_MS, seenAt: NOW, events };
    const working = withSubs(a1, [{ id: 'aa', running: true }]);
    const lines = render([working], h);
    assert.ok(lines.every((l) => [...l].length <= 50), lines.join('\n'));
    const at = lines.findIndex((l) => l.includes('PULSE'));
    assert.match(lines[at]!, /♥ PULSE 3 bpm/);
    assert.equal(lines[at + 1]!.trim(), '');
    assert.match(lines[at + 2]!, /^ ♥ claude build the parser\s+1 bpm$/);
    assert.match(lines[at + 3 + AGENT_PULSE_ROWS]!, /^ ♥ ↳ task aa\s+2 bpm$/);
    assert.match(lines[at + 4 + AGENT_PULSE_ROWS]!, /[\u2801-\u28ff]/);

    const hearts = (ls: string[]): number => ls.filter((l) => l.includes('♥')).length;
    assert.equal(hearts(render([withSubs(a1, [{ id: 'aa', running: false }])], h)), 1);
    // Every height: either the two blocks or the single chart, never one block alone.
    const counts = new Set(Array.from({ length: 50 }, (_, i) => hearts(render([working], h, 10 + i))));
    assert.deepEqual([...counts].sort(), [0, 1, 3]);
  });

  it('asks for one chart for one agent and a block each for several, capped', () => {
    assert.equal(pulseRowDemand(1), MAX_PULSE_ROWS);
    assert.equal(pulseRowDemand(2), 2 * AGENT_PULSE_ROWS);
    assert.equal(pulseRowDemand(MAX_PULSE_AGENTS + 3), MAX_PULSE_AGENTS * AGENT_PULSE_ROWS + 1);
    assert.equal(budget(80, layoutInfo(), undefined, undefined, 0, true, 3).pulse, 3 * AGENT_PULSE_ROWS);
    assert.equal(budget(80, layoutInfo(), undefined, undefined, 0, true, 1).pulse, MAX_PULSE_ROWS);
  });

  it('puts an empty row above every block only once the traces and the axis have theirs, before the banner', () => {
    for (const traces of [2, 3, 4, 6]) {
      const shown = Math.min(traces, MAX_PULSE_AGENTS);
      const at = (h: number) => budget(FIXED_ROWS + h, layoutInfo(), undefined, undefined, 0, true, traces);
      const heights = Array.from({ length: 50 }, (_, h) => h);
      // The first height with the axis: the gaps need one more row per block, and win over the banner there.
      const axis = heights.find((h) => at(h).pulseAxis && at(h).pulse === pulseRowDemand(traces))!;
      const gaps = heights.find((h) => at(h).pulseGaps)!;
      assert.equal(gaps, axis + shown, `${traces} traces`);
      assert.equal(at(gaps).pulse, pulseRowDemand(traces));
      assert.equal(at(gaps).banner, false);
      assert.equal(at(49).banner, true);
    }
    // The single chart has no blocks to space.
    assert.equal(budget(80, layoutInfo(), undefined, undefined, 0, true, 1).pulseGaps, false);
  });

  it('keeps every block label, the axis and the key bar at any height, with or without the gaps', () => {
    const p1 = withSubs(a1, ['1', '2', '3', '4', '5'].map((id) => ({ id, running: true })));
    const list = [p1, a2];
    let gapped = 0;
    for (let h = 12; h <= 70; h++) {
      const lines = render(list, history, h);
      const b = budget(h, layoutInfo(), undefined, undefined, agentsDemand(procs(list)), true, splitPulse(history, list).length);
      const layout = layoutPulse(7, b.pulse);
      const at = lines.findIndex((l) => l.includes('PULSE'));
      // The panel clips what overflows, so a row too many shows as a missing label or axis, not as a taller panel.
      const labels = at < 0 ? 0 : lines.slice(at + 1).filter((l) => l.startsWith(' ♥ ')).length;
      assert.equal(labels, b.pulse > 0 && layout.kind === 'each' ? layout.shown : 0, `labels at height ${h}`);
      assert.equal(lines.some((l) => l.includes('now ┤')), b.pulseAxis, `axis at height ${h}`);
      assert.match(lines.at(-1)!, /enter/, `key bar at height ${h}`);
      if (b.pulseGaps) gapped++;
    }
    assert.ok(gapped > 0);
  });

  it('keeps every block label and the axis under the ATTENTION rows, at any height', () => {
    const asking = withSubs({ ...a1, activity: { ...a1.activity!, tool: { name: 'AskUserQuestion', at: NOW, running: true } } }, [{ id: '1', running: true }]);
    const list = [asking, a2];
    let gapped = 0;
    for (let h = 16; h <= 70; h++) {
      const lines = render(list, history, h);
      const notices = noticeBudget(h, layoutInfo(), undefined, 1, 0);
      const b = budget(h - notices.rows, layoutInfo(), undefined, undefined, agentsDemand(procs(list)), true, splitPulse(history, list).length);
      const layout = layoutPulse(3, b.pulse);
      assert.ok(lines.some((l) => l.includes('ATTENTION 1 claude #301 · question pending')), `alert at height ${h}`);
      assert.equal(lines.filter((l) => l.startsWith(' ♥ ') && !l.includes('PULSE')).length, b.pulse > 0 && layout.kind === 'each' ? layout.shown : 0, `labels at height ${h}`);
      assert.equal(lines.some((l) => l.includes('now ┤')), b.pulseAxis, `axis at height ${h}`);
      if (b.pulseGaps) gapped++;
    }
    assert.ok(gapped > 0);
  });

  it('draws blocks while two fit, with +N more for the rest, else one chart', () => {
    assert.deepEqual(layoutPulse(1, 6), { kind: 'one', rows: 6 });
    assert.deepEqual(layoutPulse(3, 9), { kind: 'each', shown: 3, more: 0 });
    assert.deepEqual(layoutPulse(3, 8), { kind: 'each', shown: 2, more: 1 });
    assert.deepEqual(layoutPulse(3, 6), { kind: 'one', rows: 6 });
    assert.deepEqual(layoutPulse(2, 4), { kind: 'one', rows: 4 });
  });

  it('draws a heart, a name and a trace per agent within the width', () => {
    const width = 50;
    const out = renderToString(
      createElement(Panel, { info: layoutInfo(), pr: undefined, selected: undefined, width, height: 60, refreshing: false, prLoading: false, status: undefined, now: NOW, processes: procs([a1, a2]), pulse: history }),
      { columns: width },
    ).replace(/\x1b\[[0-9;]*m/g, '');
    const lines = out.split('\n');
    assert.ok(lines.every((l) => [...l].length <= width), out);
    const at = lines.findIndex((l) => l.includes('PULSE'));
    // The heading counts every call, those of agents gone included.
    assert.match(lines[at]!, /♥ PULSE 4 bpm/);
    assert.equal(lines[at + 1]!.trim(), '');
    assert.match(lines[at + 2]!, /^ ♥ claude build the parser\s+1 bpm$/);
    assert.match(lines[at + 3]!, /[\u2801-\u28ff]/);
    assert.match(lines[at + 3 + AGENT_PULSE_ROWS]!, /^ ♥ claude docs write the docs\s+1 bpm$/);
  });

  it('keeps one chart, with no agent rows, for a single agent', () => {
    const out = renderToString(
      createElement(Panel, { info: layoutInfo(), pr: undefined, selected: undefined, width: 50, height: 60, refreshing: false, prLoading: false, status: undefined, now: NOW, processes: procs([a1]), pulse: history }),
      { columns: 50 },
    ).replace(/\x1b\[[0-9;]*m/g, '');
    const lines = out.split('\n');
    const at = lines.findIndex((l) => l.includes('PULSE'));
    assert.doesNotMatch(lines.slice(at + 1).join('\n'), /♥ claude/);
    assert.match(lines[at + 1]!, /[\u2801-\u28ff]/);
  });
});

describe('pulse: output tokens', () => {
  const block = (msg: string, at: number, output: unknown, extra: object = {}): string =>
    rec({ type: 'assistant', timestamp: iso(at), ...extra, message: { id: msg, content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 5000, cache_read_input_tokens: 90_000, output_tokens: output } } });
  const history = (outputs: Array<[number, number]>): PulseHistory => ({
    since: 0,
    seenAt: NOW,
    events: { a: { id: 'a', at: NOW - 4000 } },
    tokens: Object.fromEntries(outputs.map(([at, output], i) => [`m${i}`, { id: `m${i}`, at, output }])),
  });

  it('counts a message of several records once, at its last one, leaving input and cache out', () => {
    const since = NOW - 60_000;
    const text = [block('m0', since - 1000, 999), block('m1', NOW - 9000, 587), block('m1', NOW - 8000, 587), block('m2', NOW - 1000, 40), block('m3', NOW - 500, 0), block('m4', NOW - 400, 'x')].join('\n');
    assert.deepEqual(parseTranscript(text, { since }).pulse, {
      events: [],
      tokens: [
        { id: 'm1', at: NOW - 8000, output: 587 },
        { id: 'm2', at: NOW - 1000, output: 40 },
      ],
    });
  });

  it("reads the session's and its subagents' tokens, and splits them like the calls", async () => {
    const claudeDir = claudeHome(block('m1', NOW - 5000, 100), [{ id: 'x1', lines: [block('m2', NOW - 3000, 30, { isSidechain: true })], age: 3000 }]);
    const activity = await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => NOW });
    assert.deepEqual(activity?.pulse?.tokens, [
      { id: 'm1', at: NOW - 5000, output: 100 },
      { id: 'x1:m2', at: NOW - 3000, output: 30, subagent: true },
    ]);
    const p = agent(200, activity);
    const h = mergePulse(undefined, procs([p]), NOW, PULSE_WINDOW_MS)!;
    assert.equal(tokensPerMinute(h, NOW), 130);
    assert.deepEqual(splitPulse(h, [p]).map((t) => [t.sub?.id, tokensPerMinute(t.history, NOW)]), [[undefined, 100], ['x1', 30]]);
  });

  it('counts a message copied into forked subagents once, for the session, else always for the same subagent', async () => {
    const side = { isSidechain: true };
    const shared = block('m1', NOW - 5000, 1000);
    const copy = block('m1', NOW - 5000, 1000, side);
    const own = block('m2', NOW - 3000, 30, side);
    const read = async (ages: [number, number]) => {
      const claudeDir = claudeHome(shared, [{ id: 'x1', lines: [copy, own], age: ages[0] }, { id: 'x2', lines: [copy, own], age: ages[1] }]);
      return (await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => NOW }))?.pulse?.tokens;
    };
    const expected = [
      { id: 'm1', at: NOW - 5000, output: 1000 },
      { id: 'x1:m2', at: NOW - 3000, output: 30, subagent: true },
    ];
    // Whichever subagent wrote last.
    assert.deepEqual(await read([1000, 2000]), expected);
    assert.deepEqual(await read([2000, 1000]), expected);
  });

  it("counts an ended subagent's tokens in the whole history only", async () => {
    const claudeDir = claudeHome(block('m1', NOW - 5000, 100), [{ id: 'x1', lines: [block('m2', NOW - 30_000, 30, { isSidechain: true })], age: 70_000 }]);
    const p = agent(200, await readActivity(agent(200), { claudeDir, stepsDir: tempDir(), now: () => NOW }));
    const h = mergePulse(undefined, procs([p]), NOW, PULSE_WINDOW_MS)!;
    assert.equal(tokensPerMinute(h, NOW), 130);
    assert.deepEqual(splitPulse(h, [p]).map((t) => tokensPerMinute(t.history, NOW)), [100]);
  });

  it('keeps tokens across overlapping reads, once each, and drops them after a gap', () => {
    const read = (since: number, tokens: Array<{ id: string; at: number; output: number }>) => procs([agent(1, { pulse: { since, events: [], tokens } })]);
    const m1 = { id: 'm1', at: NOW - 5000, output: 10 };
    const first = mergePulse(undefined, read(NOW - 20_000, [m1]), NOW, PULSE_WINDOW_MS)!;
    const second = mergePulse(first, read(NOW - 6000, [m1, { id: 'm2', at: NOW + 1000, output: 5 }]), NOW + 2000, PULSE_WINDOW_MS)!;
    assert.equal(tokensPerMinute(second, NOW + 2000), 15);
    const gap = mergePulse(second, read(NOW + 3000, []), NOW + 4000, PULSE_WINDOW_MS)!;
    assert.equal(tokensPerMinute(gap, NOW + 4000), 0);
  });

  it('sums the last minute only, and prints it short', () => {
    assert.equal(tokensPerMinute(history([[NOW - 60_000, 1], [NOW - 59_000, 2], [NOW, 4], [NOW + 1000, 8]]), NOW), 6);
    const rate = (n: number) => tokenRate(history([[NOW, n]]), NOW);
    assert.deepEqual([999, 1000, 3249, 9949, 9950, 31_600].map(rate), ['999 tok/min', '1.0k tok/min', '3.2k tok/min', '9.9k tok/min', '10k tok/min', '32k tok/min']);
    assert.equal(tokenRate(history([]), NOW), undefined);
  });

  it('shows the rate where it fits, never at the cost of the last call or of a title', () => {
    const info = {
      repo: { ok: true, data: { root: '/work/app', gitDir: '/work/app/.git', commonDir: '/work/app/.git' } },
      status: { ok: true, data: { branch: 'main', detached: false, head: 'abc1234', upstream: null, files: [], stashes: 0 } },
      commits: { ok: true, data: { mode: 'recent', base: null, commits: [] } },
      worktrees: { ok: true, data: [{ path: '/work/app', branch: 'main', head: 'abc1234', current: true, locked: false, prunable: false, bare: false, detached: false }] },
    } as unknown as GitInfo;
    const two = [1, 2].map((pid) => agent(pid, { status: 'busy', title: 'build the parser', pulse: { since: 0, events: [{ id: 'a', at: NOW - 8000 }], tokens: [{ id: 'm', at: NOW - 8000, output: 1600 }] } }));
    const h = mergePulse(undefined, procs(two), NOW, PULSE_WINDOW_MS)!;
    const render = (width: number): string[] =>
      renderToString(
        createElement(Panel, { info, pr: undefined, selected: undefined, width, height: 60, refreshing: false, prLoading: false, status: undefined, now: NOW, processes: procs(two), pulse: h }),
        { columns: width },
      )
        .replace(/\x1b\[[0-9;]*m/g, '')
        .split('\n');
    for (let width = 30; width <= 90; width++) {
      const lines = render(width);
      assert.ok(lines.every((l) => [...l].length <= width), `width ${width}`);
      const at = lines.findIndex((l) => l.includes('PULSE'));
      const full = '♥ PULSE 2 bpm · 3.2k tok/min · last 8s';
      assert.equal(lines[at]!.trim(), width - 2 >= full.length ? full : '♥ PULSE 2 bpm · last 8s', `width ${width}`);
      assert.match(lines[at + 2]!, width - 2 >= MIN_TOKEN_COLS ? /build the parser\s+1 bpm · 1\.6k tok\/min$/ : /\s1 bpm$/, `width ${width}`);
    }
  });
});

describe('pulse: axis', () => {
  const layoutInfo = (): GitInfo =>
    ({
      repo: { ok: true, data: { root: '/work/app', gitDir: '/work/app/.git', commonDir: '/work/app/.git' } },
      status: { ok: true, data: { branch: 'main', detached: false, head: 'abc1234', upstream: null, files: [], stashes: 0 } },
      commits: { ok: true, data: { mode: 'recent', base: null, commits: [] } },
      worktrees: { ok: true, data: [{ path: '/work/app', branch: 'main', head: 'abc1234', current: true, locked: false, prunable: false, bare: false, detached: false }] },
    }) as unknown as GitInfo;

  it('says how far back the trace reaches: two seconds per character', () => {
    assert.equal(spanLabel(54), '1m48s');
    assert.equal(spanLabel(60), '2m');
    assert.equal(spanLabel(20), '40s');
  });

  it('fills the width exactly, dropping the legend before the ends', () => {
    for (const cols of [80, 54, 38, 25, 20]) {
      const axis = pulseAxis(cols)!;
      assert.equal([...axis].length, cols, axis);
      assert.match(axis, /^├ \S+ ago .* now ┤$/);
    }
    assert.ok(pulseAxis(54)!.includes(PULSE_LEGEND));
    assert.equal(pulseAxis(38)!.includes(PULSE_LEGEND), false);
    assert.equal(pulseAxis(14), undefined);
  });

  it('takes a row only after the traces, and before the banner', () => {
    const roomy = budget(80, layoutInfo(), undefined, undefined, 0, true);
    assert.equal(roomy.pulse, MAX_PULSE_ROWS);
    assert.equal(roomy.pulseAxis, true);
    // Exactly the chart's rows to spare: the traces keep them all, the axis gives way.
    const exact = Array.from({ length: 40 }, (_, h) => budget(FIXED_ROWS + h, layoutInfo(), undefined, undefined, 0, true)).find((b) => b.pulse === MAX_PULSE_ROWS)!;
    assert.equal(exact.pulseAxis, false);
    assert.equal(exact.banner, false);
    assert.equal(budget(80, layoutInfo(), undefined, undefined, 0, false).pulseAxis, false);
  });

  it('draws the axis as the last row of the section, within the width', () => {
    const h: PulseHistory = { since: NOW - PULSE_WINDOW_MS, seenAt: NOW, events: { a: { id: 'a', at: NOW - 1000 } } };
    const width = 56;
    const out = renderToString(
      createElement(Panel, { info: layoutInfo(), pr: undefined, selected: undefined, width, height: 60, refreshing: false, prLoading: false, status: undefined, now: NOW, processes: procs([]), pulse: h }),
      { columns: width },
    ).replace(/\x1b\[[0-9;]*m/g, '');
    const lines = out.split('\n');
    assert.ok(lines.every((l) => [...l].length <= width), out);
    const at = lines.findIndex((l) => l.includes('PULSE'));
    assert.equal(lines[at + MAX_PULSE_ROWS + 1], ` ${pulseAxis(width - 2)}`);
  });
});
