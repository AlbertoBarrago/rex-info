import type { Processes, ProcessesError, PulseEvent, RunningProcess, Section, Subagent, TokenEvent } from '../core/types.js';

/**
 * The pulse chart: agents' tool calls drawn as a heart monitor's
 * trace, one beat per call, newest on the right. Pure functions, so the
 * panel stays a function of its props and tests need no clock.
 */

/** Bar rows at most: taller adds nothing a glance needs. */
export const MAX_PULSE_ROWS = 6;
/** Bar rows at least: below this the section is not drawn. */
export const MIN_PULSE_ROWS = 2;

/** Trace rows of one agent's (or subagent's) own chart, when each gets one. */
export const AGENT_TRACE_ROWS = 2;
/** One agent's block: its label row, then its trace. */
export const AGENT_PULSE_ROWS = 1 + AGENT_TRACE_ROWS;
/** Agents and subagents drawn with their own trace at most; the others fold into `+N more`. */
export const MAX_PULSE_AGENTS = 4;

/** The agent's identity in the history's keys: a pid alone can be reused by a later process. */
export function agentKey(p: Pick<RunningProcess, 'pid' | 'startedAt'>): string {
  return `${p.pid}-${p.startedAt}`;
}

/**
 * What the panel keeps between process reads. Each read sees only a
 * transcript tail; keeping the calls already seen lets the chart cover the
 * whole window even when one tail covers less of it.
 */
export interface PulseHistory {
  /** Nothing is known before this. */
  since: number;
  /** When the last read was merged in. */
  seenAt: number;
  /** Calls by key (agent identity and call id), so a call seen twice counts once. */
  events: Record<string, PulseEvent>;
  /** Output tokens by key (agent identity and message id), kept like the calls. */
  tokens?: Record<string, TokenEvent>;
}

/**
 * Merges one process read into the history. The read's coverage is the
 * latest `since` among its agents (the least any of them is sure of). When
 * it reaches back to the previous read, the history stays continuous and
 * keeps its own `since`; otherwise the gap starts over at the read's.
 * Undefined when no agent carries a pulse, which hides the chart.
 */
export function mergePulse(prev: PulseHistory | undefined, procs: Section<Processes, ProcessesError> | undefined, now: number, window: number): PulseHistory | undefined {
  if (!procs?.ok) return prev;
  const agents = procs.data.list.filter((p) => p.kind === 'agent' && p.activity?.pulse);
  if (agents.length === 0) return undefined;
  const readSince = Math.max(...agents.map((p) => p.activity!.pulse!.since));
  const continuous = prev !== undefined && readSince <= prev.seenAt;
  const start = now - window;
  const since = Math.max(start, continuous ? prev.since : readSince);
  const events: Record<string, PulseEvent> = {};
  if (continuous) for (const [k, e] of Object.entries(prev.events)) if (e.at >= since) events[k] = e;
  const tokens: Record<string, TokenEvent> = {};
  if (continuous) for (const [k, e] of Object.entries(prev.tokens ?? {})) if (e.at >= since) tokens[k] = e;
  for (const p of agents) {
    for (const e of p.activity!.pulse!.events) if (e.at >= since) events[`${agentKey(p)}:${e.id}`] = e;
    for (const e of p.activity!.pulse!.tokens ?? []) if (e.at >= since) tokens[`${agentKey(p)}:${e.id}`] = e;
  }
  return { since, seenAt: now, events, tokens };
}

/** One agent's share of the history, or one of its subagents', for its own trace. */
export interface AgentTrace {
  proc: RunningProcess;
  /** Set when the trace is this subagent's, running inside `proc`. */
  sub?: Subagent;
  history: PulseHistory;
}

/**
 * Each agent's own calls, in the order of `agents` (the agents section's,
 * so the two read alike), each followed by its subagents at work with
 * theirs, in an order that does not change between reads. Agents that carry no pulse are left out; the calls of agents no
 * longer running and of ended subagents stay only in the whole history,
 * which the heading and the single chart draw from.
 */
export function splitPulse(history: PulseHistory, agents: readonly RunningProcess[]): AgentTrace[] {
  const entries = Object.entries(history.events);
  const tokens = Object.entries(history.tokens ?? {});
  const pick = (keep: (key: string, e: PulseEvent | TokenEvent) => boolean): PulseHistory => ({
    since: history.since,
    seenAt: history.seenAt,
    events: Object.fromEntries(entries.filter(([k, e]) => keep(k, e))),
    tokens: Object.fromEntries(tokens.filter(([k, e]) => keep(k, e))),
  });
  return agents
    .filter((p) => p.kind === 'agent' && p.activity?.pulse)
    .flatMap((proc): AgentTrace[] => {
      const prefix = `${agentKey(proc)}:`;
      // By id, not in the reader's order (last write first): parallel subagents would swap blocks at every read.
      const subs = (proc.activity?.subagents ?? []).filter((s) => s.running).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return [
        { proc, history: pick((k, e) => k.startsWith(prefix) && !e.subagent) },
        ...subs.map((sub) => ({ proc, sub, history: pick((k) => k.startsWith(`${prefix}${sub.id}:`)) })),
      ];
    });
}

/**
 * The `shown` traces to draw: agents before any subagent, so one agent's
 * subagents never hide another agent, then subagents in order. The result
 * keeps the order of `traces`, each subagent under its agent.
 */
export function pickTraces(traces: readonly AgentTrace[], shown: number): AgentTrace[] {
  const ranked = [...traces.filter((t) => !t.sub), ...traces.filter((t) => t.sub)];
  const kept = new Set(ranked.slice(0, shown));
  return traces.filter((t) => kept.has(t));
}

/** Rows the pulse section asks for, its heading and gap not included: one chart for a single trace, a block for each of several (agents and subagents). */
export function pulseRowDemand(traces: number): number {
  if (traces <= 1) return MAX_PULSE_ROWS;
  const shown = Math.min(traces, MAX_PULSE_AGENTS);
  return shown * AGENT_PULSE_ROWS + (traces > shown ? 1 : 0);
}

/** How the section draws its rows: one chart of every call, or a block per trace and a `+N more` line. */
export type PulseLayout = { kind: 'one'; rows: number } | { kind: 'each'; shown: number; more: number };

/**
 * The layout for `traces` in `rows`: a block each when at least two
 * blocks fit (with the `+N more` line when not all of them do), else one
 * chart of every call, so a short pane still has a heartbeat.
 */
export function layoutPulse(traces: number, rows: number): PulseLayout {
  if (traces >= 2) {
    let shown = Math.min(traces, MAX_PULSE_AGENTS, Math.floor(rows / AGENT_PULSE_ROWS));
    if (shown < traces) shown = Math.min(shown, Math.floor((rows - 1) / AGENT_PULSE_ROWS));
    if (shown >= 2) return { kind: 'each', shown, more: traces - shown };
  }
  return { kind: 'one', rows: Math.min(rows, MAX_PULSE_ROWS) };
}

/** Time per dot column of the trace: a monitor shows a short span, so single beats stay apart. */
export const DOT_MS = 1000;

/** Panes narrower than this keep an agent's title instead of its token rate. */
export const MIN_TOKEN_COLS = 60;

/** What a beat means, in the axis under the traces. */
export const PULSE_LEGEND = '1 beat = 1 tool call';

/** How long a trace `cols` characters wide covers (two dot columns each), as `1m48s`. */
export function spanLabel(cols: number): string {
  const s = Math.round((Math.max(0, cols) * 2 * DOT_MS) / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m === 0 ? `${r}s` : r === 0 ? `${m}m` : `${m}m${r}s`;
}

/**
 * The axis under the traces, exactly `cols` characters: how far back the
 * left edge is, what a beat means (dropped first when it does not fit), and
 * `now` on the right, where the trace moves in from. Undefined when not even
 * the two ends fit.
 */
export function pulseAxis(cols: number): string | undefined {
  const left = `├ ${spanLabel(cols)} ago `;
  const right = ' now ┤';
  const legend = ` ${PULSE_LEGEND} `;
  const fill = cols - left.length - right.length;
  if (fill < 1) return undefined;
  if (fill < legend.length + 4) return left + '╌'.repeat(fill) + right;
  const before = Math.floor((fill - legend.length) / 2);
  return left + '╌'.repeat(before) + legend + '╌'.repeat(fill - legend.length - before) + right;
}

/**
 * The ECG trace of the last `dots` seconds: the height of the line in each
 * dot column, in dot rows from the top (`height` of them), null where
 * nothing is known (before the history's `since`). Every call is a beat on a
 * flat baseline: a small P bump, a Q dip, the R spike, an S dip and a T hump.
 * One call reaches 85% of the height above the baseline, a burst in the same second the top;
 * where beats overlap the higher point wins on the way up, the lower on the
 * way down. The last column is the current second.
 */
export function ecgTrace(history: PulseHistory, now: number, dots: number, height: number): Array<number | null> {
  // Three dot rows under the baseline hold the Q and S dips.
  const base = Math.max(1, height - 4);
  const start = (Math.floor(now / DOT_MS) + 1) * DOT_MS - dots * DOT_MS;
  const y: Array<number | null> = Array.from({ length: dots }, (_, x) => (start + x * DOT_MS >= history.since ? base : null));
  const counts = new Array<number>(dots).fill(0);
  for (const e of Object.values(history.events)) {
    const x = Math.floor((e.at - start) / DOT_MS);
    if (x >= 0 && x < dots && y[x] !== null) counts[x]!++;
  }
  const set = (x: number, v: number): void => {
    const cur = x >= 0 && x < dots ? y[x] : null;
    if (cur === null || cur === undefined) return;
    y[x] = v < base ? Math.min(cur, v) : cur === base ? Math.min(height - 1, v) : cur;
  };
  for (let x = 0; x < dots; x++) {
    if (!counts[x]) continue;
    const amp = Math.max(1, Math.round(base * Math.min(1, 0.85 + 0.1 * (counts[x]! - 1))));
    set(x - 4, base - 1);
    set(x - 3, base - 1);
    set(x - 1, base + 1);
    set(x, base - amp);
    set(x + 1, base + 3);
    set(x + 3, base - 1);
    set(x + 4, base - 2);
    set(x + 5, base - 1);
  }
  return y;
}

/** Braille dot bits by [column][row] inside one 2x4 cell. */
const BRAILLE = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
] as const;

/**
 * The trace as `rows` text rows of braille, two dot columns per character,
 * consecutive known points joined by vertical runs so the line never
 * breaks. Empty cells are spaces. `ys` must hold `2 * columns` points.
 */
export function brailleRows(ys: ReadonlyArray<number | null>, rows: number): string[] {
  const cols = Math.floor(ys.length / 2);
  const bits = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  const dot = (x: number, y: number): void => {
    if (y < 0 || y >= rows * 4) return;
    bits[Math.floor(y / 4)]![Math.floor(x / 2)]! |= BRAILLE[x % 2]![y % 4]!;
  };
  for (let x = 0; x < cols * 2; x++) {
    const v = ys[x];
    if (v === null || v === undefined) continue;
    const prev = x > 0 ? ys[x - 1] : null;
    const from = prev === null || prev === undefined ? v : prev;
    for (let y = Math.min(from, v); y <= Math.max(from, v); y++) dot(x, y);
  }
  return bits.map((row) => row.map((b) => (b === 0 ? ' ' : String.fromCharCode(0x2800 + b))).join(''));
}

/** Calls in the minute up to `now`: the beats per minute in the heading. */
export function bpm(history: PulseHistory, now: number): number {
  return Object.values(history.events).filter((e) => e.at > now - 60_000 && e.at <= now).length;
}

/**
 * Output tokens of the messages written in the minute up to `now`. Per
 * minute, not per second: the agents' files give a message's tokens only
 * once it is written, so the figure moves in steps.
 */
export function tokensPerMinute(history: PulseHistory, now: number): number {
  return Object.values(history.tokens ?? {}).reduce((sum, e) => (e.at > now - 60_000 && e.at <= now ? sum + e.output : sum), 0);
}

/** The token rate as the panel prints it, `3.2k tok/min`; undefined when no message was written in the last minute. */
export function tokenRate(history: PulseHistory, now: number): string | undefined {
  const n = tokensPerMinute(history, now);
  if (n === 0) return undefined;
  // 9950 and up would round to `10.0k`.
  const short = n < 1000 ? `${n}` : n < 9950 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
  return `${short} tok/min`;
}

/** The newest call up to `now`, for the section heading; undefined with none. A call stamped ahead of the panel's clock waits for it, as in `bpm`. */
export function lastCall(history: PulseHistory, now: number): number | undefined {
  const past = Object.values(history.events).filter((e) => e.at <= now);
  return past.length ? Math.max(...past.map((e) => e.at)) : undefined;
}

/** Colours from the baseline up to the peak: the rex-info palette's green, yellow, pink, magenta. */
const HEIGHT_RAMP = ['#3ddc97', '#ffd75f', '#ff5f87', '#ff5fd7'] as const;
/** The panel's background the older part of the trace fades towards. */
const FADE_TO = '#1c1c24';
/** Fade steps across the width: few, so a row is a handful of coloured runs. */
const FADE_STEPS = 4;

function hexMix(a: string, b: string, t: number): string {
  const ch = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2].map((i) => Math.round(ch(a, i) + (ch(b, i) - ch(a, i)) * t).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The colour of the trace in text row `row` (of `rows`, top first) and
 * character column `col` (of `cols`): by height, from green on the
 * baseline to magenta at the top, faded towards the background on the
 * older (left) side, in `FADE_STEPS` steps.
 */
export function traceColor(row: number, rows: number, col: number, cols: number): string {
  const t = rows <= 1 ? 0 : 1 - row / (rows - 1);
  const s = t * (HEIGHT_RAMP.length - 1);
  const i = Math.min(HEIGHT_RAMP.length - 2, Math.floor(s));
  const color = hexMix(HEIGHT_RAMP[i]!, HEIGHT_RAMP[i + 1]!, s - i);
  const step = cols <= 1 ? FADE_STEPS - 1 : Math.min(FADE_STEPS - 1, Math.floor((col / cols) * FADE_STEPS));
  // The newest quarter at full strength, the oldest at about a third.
  return hexMix(FADE_TO, color, 0.35 + (0.65 * step) / (FADE_STEPS - 1));
}
