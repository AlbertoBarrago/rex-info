import type { GitInfo } from '../report/snapshot.js';
import { AGENT_PULSE_ROWS, layoutPulse, MIN_PULSE_ROWS, pulseRowDemand } from './pulse.js';
import { BANNER_ROWS } from './brand.js';
import type { AgentTool, ChangedFile, Endpoint, PrError, Processes, ProcessesError, PullRequest, RunningProcess, Section, Step, Subagent, Worktree } from '../core/types.js';

/**
 * The path the cursor is on. The cursor is anchored to the path, not the
 * index, because every refresh rebuilds the list: a file staged or fixed
 * above the cursor must not move it to a different file. When the selected
 * file is gone, the cursor falls back to the first one.
 */
export function resolveSelection(files: readonly ChangedFile[], selected: string | undefined): number | undefined {
  if (files.length === 0) return undefined;
  const at = selected === undefined ? -1 : files.findIndex((f) => f.path === selected);
  return at === -1 ? 0 : at;
}

export interface Focus {
  section: 'files' | 'commits' | 'worktrees' | 'agents';
  offset: number;
}

/** One heading and one key bar stay fixed. Files use the path cursor instead of a scroll offset. */
export function focusLimit(section: Focus['section'], height: number, info: GitInfo | undefined, processes: Section<Processes, ProcessesError> | undefined, showProcesses: boolean): number {
  const available = Math.max(1, height - 2);
  if (section === 'agents') return Math.max(0, agentsDemand(processes) - available);
  if (section === 'commits' && info?.commits.ok) {
    const { commits, truncated } = info.commits.data;
    return Math.max(0, commits.length - Math.max(1, available - Number(truncated)));
  }
  if (section === 'worktrees' && info?.worktrees.ok) {
    const { rows, notes } = processDemand(processes, showProcesses);
    return Math.max(0, info.worktrees.data.length + rows + notes - available);
  }
  return 0;
}

/** The path the cursor lands on after moving by `delta`, stopping at both ends. */
export function moveSelection(files: readonly ChangedFile[], selected: string | undefined, delta: number): string | undefined {
  const current = resolveSelection(files, selected);
  if (current === undefined) return undefined;
  return files[Math.max(0, Math.min(files.length - 1, current + delta))]!.path;
}

/**
 * First visible row for a viewport of `limit` rows that keeps `selected`
 * centered: stateless, so a refresh that reorders rows never leaves the
 * cursor off screen (the rex-scry and rex-usage pattern).
 */
export function viewportStart(total: number, limit: number, selected: number | undefined): number {
  if (selected === undefined || total <= limit) return 0;
  return Math.max(0, Math.min(total - limit, selected - Math.floor(limit / 2)));
}

/** Rows each list gets. Headings, the header and the key bar are counted separately. */
export interface Budget {
  files: number;
  commits: number;
  worktrees: number;
  /** Failing check names shown under the PR. */
  failing: number;
  /** Process detail rows under the worktrees, the `+N more` line included. Always 0 with the detail view off. */
  processes: number;
  /** Lines about the processes section itself (error, partial read, none running). Always 0 with the detail view off. */
  processNotes: number;
  /** Rows of the agents section, its heading and gap not included. 0 hides the section. */
  agents: number;
  /** Rows of the pulse section (one chart, or a block per agent and subagent), its heading and gap not included. 0 hides it. */
  pulse: number;
  /** The time axis under the pulse traces: after the traces, before the banner. */
  pulseAxis: boolean;
  /** An empty row above every pulse block: after the traces and the axis, before the banner. */
  pulseGaps: boolean;
  /** The mascot banner above the header: only on rows no section wants, so it never costs a list a row. */
  banner: boolean;
}

/** Rows outside the lists: header (2) and its margin, four section headings, three gaps, the key bar. */
export const FIXED_ROWS = 3 + 4 + 3 + 1;
export const MAX_WORKTREES = 4;
export const MAX_FAILING = 3;
export const MAX_COMMITS = 10;
/** Rows the changed files keep while another section still wants some, the "more" line included. `f` shows them all. */
export const MAX_FILES = 10;
/** Process detail rows, `+N more` included: the worktree area must not swallow the lists above it. */
export const MAX_PROCESS_ROWS = 6;
/** The changed files never get fewer rows than this, whatever the process rows ask for. */
const MIN_FILE_ROWS = 3;
/**
 * Rows the agents section keeps even when the lists above could use them:
 * enough for an agent, its step in progress and its current tool. The rest
 * of what it asks for comes only from rows nothing else needs.
 */
export const MIN_AGENT_ROWS = 4;
/** The agents section's heading and the gap above it. */
const AGENT_CHROME_ROWS = 2;
/** The pulse chart's heading and the gap above it. */
const PULSE_CHROME_ROWS = 2;

/** What the process detail view adds to the worktree area, before the budget caps it. */
export function processDemand(procs: Section<Processes, ProcessesError> | undefined, show: boolean): { rows: number; notes: number } {
  // Pending first read: nothing extra, so the layout does not jump when the answer lands.
  if (!show || !procs) return { rows: 0, notes: 0 };
  if (!procs.ok) return { rows: 0, notes: 1 };
  const { list, partial } = procs.data;
  // An empty list says so in one line, so `p` never looks like it did nothing.
  return { rows: list.length, notes: partial || list.length === 0 ? 1 : 0 };
}

/** The rows outside the two lists: the fixed ones, the PR block with its failing checks, the worktrees, a counts warning. */
function rowsOutsideLists(info: GitInfo | undefined, pr: Section<PullRequest, PrError> | undefined): number {
  // The PR block is 2 rows when there is one (title, state), 1 otherwise; worktrees 1 when there is an error.
  const prRows = pr?.ok ? 2 + Math.min(pr.data.checks.failing.length, MAX_FAILING) : 1;
  const worktrees = info?.worktrees.ok ? Math.min(info.worktrees.data.length, MAX_WORKTREES) : 1;
  const warning = info?.status.ok && info.status.data.countsError ? 1 : 0;
  return FIXED_ROWS + prRows + worktrees + warning;
}

/** ATTENTION lines shown at once; the count beside the title tells the rest. */
export const MAX_ALERTS = 3;

/** What the rows above CHANGES hold. `rows` is what they take from the sections, the gap below included. */
export interface NoticeBudget {
  alerts: number;
  /** `full`: a heading and one row per line. `line`: everything on one row. */
  recap: 'full' | 'line' | 'none';
  gap: boolean;
  rows: number;
  /** The sections fill the pane exactly: the one notice row comes out of the empty row above the commits. */
  tight?: true;
}

/**
 * Places the alerts and the "since you left" recap in the rows the lists do
 * not need for their minimum, so a short pane never draws text over text.
 * One notice row is always given, and the first alert takes it: it is the
 * only line that asks the user to act. Then the recap, whole if it fits,
 * then the other alerts.
 */
export function noticeBudget(height: number, info: GitInfo | undefined, pr: Section<PullRequest, PrError> | undefined, alertCount: number, recapLines: number): NoticeBudget {
  if (alertCount + recapLines === 0) return { alerts: 0, recap: 'none', gap: false, rows: 0 };
  const commits = info?.commits.ok ? Math.min(info.commits.data.commits.length, 2) : 0;
  const spare = height - rowsOutsideLists(info, pr) - MIN_FILE_ROWS - Math.max(1, commits);
  const room = Math.max(1, spare);
  let alerts = Math.min(alertCount, 1);
  const left = room - alerts;
  const recap = recapLines === 0 || left < 1 ? 'none' : left >= recapLines + 1 ? 'full' : 'line';
  const recapRows = recap === 'full' ? recapLines + 1 : recap === 'line' ? 1 : 0;
  alerts += Math.min(Math.min(alertCount, MAX_ALERTS) - alerts, left - recapRows);
  const used = alerts + recapRows;
  const gap = room > used;
  return { alerts, recap, gap, rows: used + Number(gap), ...(spare < 1 ? { tight: true as const } : {}) };
}

/**
 * Splits the pane's height between the sections. The PR and worktrees take
 * the few rows they need first; the changed files get at least 3 rows and
 * stop at MAX_FILES, so a long list never hides the sections below it;
 * commits (up to MAX_COMMITS), agents and the pulse chart take what the
 * files leave. Rows none of them wants go back to the files. "more" lines
 * are part of each list's rows.
 */
export function budget(
  height: number,
  info: GitInfo | undefined,
  pr: Section<PullRequest, PrError> | undefined,
  procs: { rows: number; notes: number } = { rows: 0, notes: 0 },
  agentDemand = 0,
  pulseDemand = false,
  /** Pulse traces, agents and their subagents at work: two or more ask for a block each. */
  pulseTraces = 1,
): Budget {
  const files = info?.status.ok ? info.status.data.files.length : 0;
  const commits = info?.commits.ok ? info.commits.data.commits.length : 0;
  const worktrees = info?.worktrees.ok ? info.worktrees.data.length : 0;
  const failingCount = pr?.ok ? pr.data.checks.failing.length : 0;
  const failing = Math.min(failingCount, MAX_FAILING);
  const wt = info?.worktrees.ok ? Math.min(worktrees, MAX_WORKTREES) : 1;
  const before = Math.max(0, height - rowsOutsideLists(info, pr));
  // Process rows come out of what the lists would get, but leave the files their minimum and the commits
  // two rows (one commit and its "more" line), so neither list is squeezed past what it can draw.
  // An empty commit list still draws a line.
  const spare = Math.max(0, before - MIN_FILE_ROWS - Math.max(1, Math.min(commits, 2)));
  const processNotes = Math.min(procs.notes, spare);
  const processes = Math.min(procs.rows, MAX_PROCESS_ROWS, spare - processNotes);
  // The agents section shows only with room for its heading, its gap and at least one row.
  const agentSpare = spare - processNotes - processes - AGENT_CHROME_ROWS;
  const reserved = agentDemand > 0 && agentSpare >= 1 ? Math.min(agentDemand, MIN_AGENT_ROWS, agentSpare) : 0;
  const free = before - processNotes - processes - (reserved > 0 ? reserved + AGENT_CHROME_ROWS : 0);
  const commitShare = Math.max(1, Math.min(commits, MAX_COMMITS, Math.max(2, Math.floor(free * 0.35))));
  // Files first, between 3 rows and MAX_FILES; commits take whatever the files leave.
  const fileRows = Math.min(Math.max(files, 1), MAX_FILES, Math.max(MIN_FILE_ROWS, free - commitShare));
  const commitRows = Math.min(commits, MAX_COMMITS, Math.max(1, free - fileRows));
  // What no list wants (the empty space under short lists) goes to the agents, up to what they ask for.
  // An empty or failed commit list still draws one line ("no commits yet", the error).
  const left = Math.max(0, free - fileRows - Math.max(1, commitRows));
  let agents = reserved;
  if (reserved > 0) agents += Math.min(left, agentDemand - reserved);
  else if (agentDemand > 0 && left > AGENT_CHROME_ROWS) agents = Math.min(agentDemand, left - AGENT_CHROME_ROWS);
  // The pulse chart comes after the agents: only rows they and the capped lists leave, and only with room for a readable chart.
  const unused = left - (agents - reserved) - (reserved === 0 && agents > 0 ? AGENT_CHROME_ROWS : 0) - PULSE_CHROME_ROWS;
  const pulseRoom = pulseDemand && unused >= MIN_PULSE_ROWS ? Math.min(unused, pulseRowDemand(pulseTraces)) : 0;
  const layout = layoutPulse(pulseTraces, pulseRoom);
  // Blocks are drawn whole: charge only the rows they fill, so the remainder is not left blank.
  const pulse = pulseRoom > 0 && layout.kind === 'each' ? layout.shown * AGENT_PULSE_ROWS + (layout.more > 0 ? 1 : 0) : pulseRoom;
  // The banner comes after everything, the pulse chart included: identity never pushes data off screen.
  // Not before the first snapshot: an empty panel has room for it, and the header would jump once a long list lands.
  const leftover = unused + PULSE_CHROME_ROWS - (pulse > 0 ? pulse + PULSE_CHROME_ROWS : 0);
  // The axis only explains the traces: it gives way before any of them.
  const pulseAxis = pulse > 0 && leftover >= 1;
  // Every section has its rows: a file list cut at MAX_FILES takes back what is left, before any decoration.
  const returned = Math.max(0, Math.min(files - fileRows, leftover - (pulseAxis ? 1 : 0)));
  // Air between the blocks is the first thing to go, all of it at once so they stay evenly spaced.
  const afterAxis = leftover - (pulseAxis ? 1 : 0) - returned;
  const gapRows = pulse > 0 && layout.kind === 'each' && afterAxis >= layout.shown ? layout.shown : 0;
  const banner = info !== undefined && afterAxis - gapRows >= BANNER_ROWS;
  return { files: fileRows + returned, commits: commitRows, worktrees: wt, failing, processes, processNotes, agents, pulse, pulseAxis, pulseGaps: gapRows > 0, banner };
}

/** `12:03:44` in local time. */
export function clock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/** The last path segment, for a header that has little room. */
export function baseName(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path;
}

/** The worktrees in display order: the current one first, so it is never the one cut off. */
export function orderWorktrees(all: readonly Worktree[]): Worktree[] {
  return [...all.filter((w) => w.current), ...all.filter((w) => !w.current)];
}

/** Agents and servers in one list, for a heading or a row. */
export interface ProcessCounts {
  agents: number;
  servers: number;
  /** Subagents at work inside those agents; absent counts as none. */
  subagents?: number;
}

/**
 * Subagents of `p` at work. They run inside the agent's own process, so
 * `ps` sees one agent however many it has started: this is the count that
 * tells them apart.
 */
export function runningSubagents(p: RunningProcess): number {
  // The listed ones only when the reader gave no count (an older snapshot): the list is capped.
  return p.activity?.subagentsRunning ?? p.activity?.subagents?.filter((s) => s.running).length ?? 0;
}

export function countProcesses(list: readonly RunningProcess[]): ProcessCounts {
  let agents = 0;
  let subagents = 0;
  for (const p of list) {
    if (p.kind !== 'agent') continue;
    agents++;
    subagents += runningSubagents(p);
  }
  return { agents, servers: list.length - agents, subagents };
}

/**
 * `2 agents · 1 server · 3 subagents`, zero parts left out; empty when
 * nothing runs. Subagents last: the heading truncates at its end, and they
 * are the part a narrow panel can lose (the agent rows count them too).
 */
export function processSummary({ agents, servers, subagents = 0 }: ProcessCounts): string {
  const parts: string[] = [];
  if (agents > 0) parts.push(`${agents} ${agents === 1 ? 'agent' : 'agents'}`);
  if (servers > 0) parts.push(`${servers} ${servers === 1 ? 'server' : 'servers'}`);
  if (subagents > 0) parts.push(`${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}`);
  return parts.join(' · ');
}

const ANY_OR_LOOPBACK = new Set(['*', '0.0.0.0', '::', '127.0.0.1', '::1', 'localhost']);

/**
 * `:3000` for a socket on every address or on loopback (what you open as
 * localhost), `192.168.1.5:3000` or `[fe80::1]:3000` when it is bound to
 * one specific address, since that is the only one it answers on.
 */
export function endpointLabel(e: Endpoint): string {
  const address = e.address.replace(/^\[(.*)\]$/, '$1');
  if (ANY_OR_LOOPBACK.has(address) || address.startsWith('127.')) return `:${e.port}`;
  return address.includes(':') ? `[${address}]:${e.port}` : `${address}:${e.port}`;
}

/** The endpoints of one process, each port once (IPv4 and IPv6 wildcards collapse into one `:3000`). */
export function endpointsLabel(endpoints: readonly Endpoint[]): string {
  return [...new Set(endpoints.map(endpointLabel))].join(' ');
}

/** Which process rows the detail view draws under each worktree, and how many go to `+N more`. */
export interface ProcessLayout {
  /** Keyed by `Worktree.path`; worktrees without visible processes are absent. */
  byWorktree: Map<string, RunningProcess[]>;
  hidden: number;
}

/**
 * Fills `limit` rows with processes, worktree by worktree in display order
 * (the reader's own order inside each). One row goes to `+N more` when not
 * all of them fit, and processes of worktrees cut from the list are counted
 * there too.
 */
export function layoutProcesses(list: readonly RunningProcess[], shown: readonly Worktree[], limit: number): ProcessLayout {
  const room = list.length > limit ? Math.max(0, limit - 1) : limit;
  const byWorktree = new Map<string, RunningProcess[]>();
  let used = 0;
  for (const w of shown) {
    for (const p of list) {
      if (p.worktree !== w.path || used >= room) continue;
      const rows = byWorktree.get(w.path) ?? [];
      rows.push(p);
      byWorktree.set(w.path, rows);
      used++;
    }
  }
  return { byWorktree, hidden: list.length - used };
}

/** One key in the key bar: the key, and what it does when there is room to say. */
export interface KeyHint {
  key: string;
  label?: string;
}

/** Key bars from most to least verbose; `keyBar` takes the first that fits. */
const KEY_BARS: readonly (readonly KeyHint[])[] = [
  [{ key: 'j/k' }, { key: 'enter', label: 'open' }, { key: '/', label: 'find' }, { key: 'o', label: 'ide' }, { key: 'r', label: 'refresh' }, { key: 'p', label: 'processes' }, { key: 'q', label: 'quit' }],
  [{ key: 'j/k' }, { key: 'enter', label: 'open' }, { key: '/', label: 'find' }, { key: 'o', label: 'ide' }, { key: 'r', label: 'refresh' }, { key: 'p', label: 'procs' }, { key: 'q', label: 'quit' }],
  [{ key: 'j/k' }, { key: 'enter', label: 'open' }, { key: '/', label: 'find' }, { key: 'o' }, { key: 'r', label: 'refresh' }, { key: 'p' }, { key: 'q', label: 'quit' }],
  [{ key: 'j/k' }, { key: 'enter', label: 'open' }, { key: '/', label: 'find' }, { key: 'o' }, { key: 'r' }, { key: 'p' }, { key: 'q', label: 'quit' }],
  [{ key: 'j/k' }, { key: 'enter' }, { key: '/' }, { key: 'o' }, { key: 'r' }, { key: 'p' }, { key: 'q' }],
];

/** The plain text of a key bar, as it takes up columns. */
export function keyBarText(hints: readonly KeyHint[]): string {
  return hints.map((h) => (h.label ? `${h.key} ${h.label}` : h.key)).join(' ');
}

/**
 * The most verbose key bar that fits `columns`: labels shrink, then go,
 * before a key would be cut off. Below the shortest one, the text truncates.
 */
export function keyBar(columns: number): readonly KeyHint[] {
  return KEY_BARS.find((bar) => keyBarText(bar).length <= columns) ?? KEY_BARS[KEY_BARS.length - 1]!;
}

/** The one line that replaces the process rows when the section failed. */
export function processesErrorLine(e: ProcessesError): string {
  switch (e.kind) {
    case 'lsof-missing':
      return 'processes: lsof not found';
    case 'ps-missing':
      return 'processes: ps not found';
    case 'other':
      return `processes: ${e.message}`;
  }
}

/** One row of the agents section. */
export type AgentRow =
  | { kind: 'agent'; proc: RunningProcess }
  | { kind: 'prompt'; text: string }
  | { kind: 'step'; step: Step }
  /** Done steps folded into one line. */
  | { kind: 'stepsDone'; count: number }
  /** Steps ahead that did not fit. */
  | { kind: 'stepsMore'; count: number }
  | { kind: 'tool'; tool: AgentTool }
  | { kind: 'subagent'; sub: Subagent }
  /** Subagents that did not fit. */
  | { kind: 'subagentsMore'; count: number }
  | { kind: 'error'; text: string }
  /** Agents that did not fit. */
  | { kind: 'more'; count: number };

/** Agents with something to show, the ones at work first, then in the reader's order. */
export function activeAgents(list: readonly RunningProcess[]): RunningProcess[] {
  const shown = list.filter((p) => p.kind === 'agent' && p.activity);
  const working = (p: RunningProcess): boolean =>
    p.activity?.status === 'busy' ||
    p.activity?.tool?.running === true ||
    p.activity?.steps?.items.some((s) => s.state === 'active') === true ||
    p.activity?.subagents?.some((s) => s.running) === true;
  return [...shown.filter(working), ...shown.filter((p) => !working(p))];
}

/** The tool row is shown only while the agent works: an idle agent's last call is history. */
function liveTool(p: RunningProcess): AgentTool | undefined {
  const a = p.activity;
  if (!a?.tool) return undefined;
  return a.tool.running || a.status === 'busy' ? a.tool : undefined;
}

/** The prompt gets its own row only when the agent row shows the title instead. */
function promptRow(p: RunningProcess): string | undefined {
  return p.activity?.title && p.activity.prompt ? p.activity.prompt : undefined;
}

/** Every row one agent would use with unlimited room. */
export function agentRowDemand(p: RunningProcess): number {
  const a = p.activity;
  if (!a) return 0;
  return 1 + (promptRow(p) ? 1 : 0) + (a.steps?.items.length ?? 0) + (liveTool(p) ? 1 : 0) + (a.subagents?.length ?? 0) + (a.error ? 1 : 0);
}

/** Rows the agents section asks the budget for. */
export function agentsDemand(procs: Section<Processes, ProcessesError> | undefined): number {
  if (!procs?.ok) return 0;
  return activeAgents(procs.data.list).reduce((n, p) => n + agentRowDemand(p), 0);
}

/**
 * Fits a step list in at most `rows` rows: done steps fold into one
 * `✓ N done` line, then the step in progress and the ones ahead, with a
 * `+N more` line when they do not all fit. The step in progress always
 * shows; the done line is the first to go when rows are short.
 */
export function fitSteps(items: readonly Step[], rows: number): AgentRow[] {
  if (rows <= 0 || items.length === 0) return [];
  const step = (s: Step): AgentRow => ({ kind: 'step', step: s });
  if (items.length <= rows) return items.map(step);
  // Steps are done in order, so the open ones (in progress, ahead) are the tail; the first of them is current.
  const open = items.filter((s) => s.state !== 'done');
  const done = items.length - open.length;
  if (open.length === 0) return [{ kind: 'stepsDone', count: done }];
  const current = open.find((s) => s.state === 'active') ?? open[0]!;
  const rest = open.filter((s) => s !== current);
  if (rows === 1) return [step(current)];
  // Room for the done line, the current step and at least a `+N more` line when steps are left out.
  const withDone = done > 0 && (rest.length === 0 || rows >= 3) && rows >= 2;
  const room = rows - (withDone ? 1 : 0) - 1;
  const head: AgentRow[] = withDone ? [{ kind: 'stepsDone', count: done }] : [];
  if (rest.length <= room) return [...head, step(current), ...rest.map(step)];
  const shown = room - 1;
  return [...head, step(current), ...rest.slice(0, shown).map(step), { kind: 'stepsMore', count: rest.length - shown }];
}

/**
 * Fits subagents (already ordered: at work first) in at most `rows` rows,
 * the last one a `+N subagents` line when they do not all fit.
 */
export function fitSubagents(subs: readonly Subagent[], rows: number): AgentRow[] {
  if (rows <= 0 || subs.length === 0) return [];
  if (subs.length <= rows) return subs.map((sub) => ({ kind: 'subagent', sub }));
  const shown = rows - 1;
  return [...subs.slice(0, shown).map((sub): AgentRow => ({ kind: 'subagent', sub })), { kind: 'subagentsMore', count: subs.length - shown }];
}

/**
 * One agent's rows in `rows` (at least 1): the agent itself, then, by
 * priority, its current tool, its subagents (leaving a row for the step in
 * progress when it has steps), its steps, its prompt and an error, drawn in the order
 * agent, prompt, steps, tool, subagents, error.
 */
export function agentRows(p: RunningProcess, rows: number): AgentRow[] {
  const a = p.activity;
  let left = rows - 1;
  const tool = liveTool(p);
  const showTool = tool !== undefined && left > 0;
  if (showTool) left--;
  const hasSteps = (a?.steps?.items.length ?? 0) > 0;
  // The step in progress always keeps a row, as in fitSteps.
  const subs = fitSubagents(a?.subagents ?? [], hasSteps ? left - 1 : left);
  left -= subs.length;
  const steps = fitSteps(a?.steps?.items ?? [], left);
  left -= steps.length;
  const prompt = promptRow(p);
  const showPrompt = prompt !== undefined && left > 0;
  if (showPrompt) left--;
  const showError = a?.error !== undefined && left > 0;
  return [
    { kind: 'agent', proc: p },
    ...(showPrompt ? [{ kind: 'prompt', text: prompt } as AgentRow] : []),
    ...steps,
    ...(showTool ? [{ kind: 'tool', tool } as AgentRow] : []),
    ...subs,
    ...(showError ? [{ kind: 'error', text: a!.error! } as AgentRow] : []),
  ];
}

/**
 * The agents section in `rows`: every agent gets its own row first (with a
 * `+N more` line when even that does not fit), then the rows left go to the
 * agents in order, each up to what it asks for.
 */
export function layoutAgents(list: readonly RunningProcess[], rows: number): AgentRow[] {
  const agents = activeAgents(list);
  if (rows <= 0 || agents.length === 0) return [];
  if (agents.length > rows) {
    const fit = rows - 1;
    return [...agents.slice(0, fit).map((proc): AgentRow => ({ kind: 'agent', proc })), { kind: 'more', count: agents.length - fit }];
  }
  let extra = rows - agents.length;
  const out: AgentRow[] = [];
  for (const p of agents) {
    const own = agentRows(p, 1 + Math.min(extra, agentRowDemand(p) - 1));
    // Charged for what it drew: folded steps can leave rows for the next agent.
    extra -= own.length - 1;
    out.push(...own);
  }
  return out;
}
