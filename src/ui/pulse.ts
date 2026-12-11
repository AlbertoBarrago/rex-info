import type { Processes, ProcessesError, PulseEvent, Section } from '../types.js';

/**
 * The pulse chart: Claude Code agents' tool calls over the last minutes, one
 * column per `PULSE_BUCKET_MS`, newest on the right. Pure functions, so the
 * panel stays a function of its props and tests need no clock.
 */

/** Width of one column. */
export const PULSE_BUCKET_MS = 10_000;
/** Bar rows at most: taller adds nothing a glance needs. */
export const MAX_PULSE_ROWS = 6;
/** Bar rows at least: below this the section is not drawn. */
export const MIN_PULSE_ROWS = 2;
/** The eight heights a cell can show, lowest first. */
const BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;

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
  for (const p of agents) {
    for (const e of p.activity!.pulse!.events) if (e.at >= since) events[`${p.pid}-${p.startedAt}:${e.id}`] = e;
  }
  return { since, seenAt: now, events };
}

/** One column: calls of the sessions and of their subagents, or null where nothing is known. */
export type PulseColumn = { main: number; sub: number } | null;

/**
 * `count` columns ending with the one that holds `now`. Columns are aligned
 * to `PULSE_BUCKET_MS`, so the chart moves one column at a time. A column
 * is unknown when it starts before the history's `since`: a partly covered
 * one could show a flat line for calls that were never read.
 */
export function pulseColumns(history: PulseHistory, now: number, count: number): PulseColumn[] {
  const end = (Math.floor(now / PULSE_BUCKET_MS) + 1) * PULSE_BUCKET_MS;
  const first = end - count * PULSE_BUCKET_MS;
  const cols: PulseColumn[] = Array.from({ length: count }, (_, i) => (first + i * PULSE_BUCKET_MS >= history.since ? { main: 0, sub: 0 } : null));
  for (const e of Object.values(history.events)) {
    const i = Math.floor((e.at - first) / PULSE_BUCKET_MS);
    const col = i >= 0 && i < count ? cols[i] : undefined;
    if (col) col[e.subagent ? 'sub' : 'main']++;
  }
  return cols;
}

/** How a cell is drawn: a bar of the session or its subagents, the flat line, or nothing known. */
export type PulseTone = 'main' | 'sub' | 'flat' | 'none';

export interface PulseCell {
  ch: string;
  tone: PulseTone;
}

/**
 * The columns as `rows` rows of cells, top row first. Heights are scaled to
 * the busiest column; any call shows at least the lowest block. An idle
 * column draws the flat line in the bottom row, an unknown one stays blank.
 * A bar takes the subagents' tone when they made most of its calls.
 */
export function pulseCells(cols: readonly PulseColumn[], rows: number): PulseCell[][] {
  const peak = Math.max(1, ...cols.map((c) => (c ? c.main + c.sub : 0)));
  const levels = rows * BLOCKS.length;
  const grid: PulseCell[][] = Array.from({ length: rows }, () => []);
  for (const c of cols) {
    const n = c ? c.main + c.sub : 0;
    const height = n > 0 ? Math.max(1, Math.round((n / peak) * levels)) : 0;
    const tone: PulseTone = c === null ? 'none' : n === 0 ? 'flat' : c.sub > c.main ? 'sub' : 'main';
    for (let r = 0; r < rows; r++) {
      // Levels this row holds, counted from the bottom row up.
      const fill = height - (rows - 1 - r) * BLOCKS.length;
      if (tone === 'flat' && r === rows - 1) grid[r]!.push({ ch: '─', tone });
      else if (fill <= 0 || tone === 'none' || tone === 'flat') grid[r]!.push({ ch: ' ', tone: 'none' });
      else grid[r]!.push({ ch: BLOCKS[Math.min(fill, BLOCKS.length) - 1]!, tone });
    }
  }
  return grid;
}

/** The newest call's time, for the section heading; undefined with none. */
export function lastCall(history: PulseHistory): number | undefined {
  const all = Object.values(history.events);
  return all.length ? Math.max(...all.map((e) => e.at)) : undefined;
}
