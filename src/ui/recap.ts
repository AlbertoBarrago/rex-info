import { execRunner, type Runner } from '../core/exec.js';
import type { ChangedFile, CheckSummary, Commit, PrError, Processes, ProcessesError, PullRequest, Section } from '../core/types.js';
import type { GitInfo } from '../report/snapshot.js';

/**
 * What the panel knows at one moment, as it holds it in memory. A section
 * left undefined has not been read yet. Snapshots are immutable objects the
 * readers replace on every refresh, so keeping references is enough.
 */
export interface RecapSnapshot {
  /** Milliseconds since the epoch. */
  at: number;
  git: GitInfo | undefined;
  pr: Section<PullRequest, PrError> | undefined;
  processes: Section<Processes, ProcessesError> | undefined;
}

export type RecapSection = 'files' | 'commits' | 'steps' | 'checks';

export interface RecapStep {
  /** The agent that declared the step. */
  pid: number;
  agent?: string;
  text: string;
}

export interface RecapChecks {
  forge: PullRequest['forge'];
  number: number;
  /** Absent when the pull request was not there at hide time. */
  before?: CheckSummary;
  after: CheckSummary;
  /** Names failing now that were not failing before. */
  newlyFailing: string[];
}

/** What changed between hide and show. Empty lists mean "no change"; `unknown` lists what could not be compared. */
export interface Recap {
  /** How long the panel was hidden, in milliseconds. */
  hiddenMs: number;
  /** Set when HEAD moved to another branch (undefined: a detached HEAD). */
  branch?: { from: string | undefined; to: string | undefined };
  files: {
    /** Changed now, clean before. */
    added: ChangedFile[];
    /** Changed both times, with another kind, index state or line count. */
    updated: ChangedFile[];
    /** Paths changed before and clean now: committed, reverted or stashed. */
    cleared: string[];
  };
  /** New commits, newest first, as `Commits` lists them. */
  commits: Commit[];
  /** There may be more new commits than `commits` holds (the panel reads a bounded list). */
  moreCommits: boolean;
  steps: RecapStep[];
  /** Set only when the checks changed. */
  checks?: RecapChecks;
  unknown: RecapSection[];
}

/** Both sections' data; `missing` when only one side could be read, `none` when neither could. */
function pair<T, E>(a: Section<T, E> | undefined, b: Section<T, E> | undefined): { a: T; b: T } | 'missing' | 'none' {
  if (a?.ok && b?.ok) return { a: a.data, b: b.data };
  return a?.ok || b?.ok ? 'missing' : 'none';
}

function sameChange(a: ChangedFile, b: ChangedFile): boolean {
  return a.kind === b.kind && a.staged === b.staged && a.unstaged === b.unstaged && a.added === b.added && a.deleted === b.deleted;
}

function diffFiles(before: ChangedFile[], after: ChangedFile[]): Recap['files'] {
  const old = new Map(before.map((f) => [f.path, f]));
  const now = new Set(after.map((f) => f.path));
  return {
    added: after.filter((f) => !old.has(f.path)),
    updated: after.filter((f) => {
      const was = old.get(f.path);
      return was !== undefined && !sameChange(was, f);
    }),
    cleared: before.filter((f) => !now.has(f.path)).map((f) => f.path),
  };
}

/**
 * The commits above the old HEAD. When the old HEAD is not listed (a new
 * branch, a rebase, a list in range mode that starts after it), the commits
 * written since the panel was hidden: the listed ones alone do not tell old
 * from new, and calling a whole existing branch new would be wrong. Pass no
 * `oldHead` after a branch switch: the new branch may have been ahead of it
 * all along.
 */
function newCommits(oldHead: string | undefined, hiddenAt: number, list: Commit[]): { commits: Commit[]; reachedOld: boolean } {
  const at = oldHead === undefined ? -1 : list.findIndex((c) => c.sha === oldHead);
  if (at >= 0) return { commits: list.slice(0, at), reachedOld: true };
  // Commit times are whole seconds: one made in the same second as the hide counts.
  const since = Math.floor(hiddenAt / 1000);
  const commits = list.filter((c) => c.time >= since);
  return { commits, reachedOld: commits.length < list.length };
}

/**
 * Steps done now that were not done at hide time, per agent instance. When
 * an agent's list comes from another source than before (its todo list, then
 * `rex-info steps`), or an older agent was not listed, old completions would
 * look new: only those finished since the hide count, and one with no date
 * makes the comparison incomplete (`partial`), as a failed read does.
 */
function doneSteps(before: Processes, after: Processes, hiddenAt: number): { steps: RecapStep[]; partial: boolean } {
  const key = (p: { pid: number; startedAt: number }): string => `${p.pid}-${p.startedAt}`;
  const old = new Map(before.list.map((p) => [key(p), p]));
  const out: RecapStep[] = [];
  let partial = false;
  for (const p of after.list) {
    const known = old.get(key(p));
    const was = known?.activity?.steps;
    const steps = p.activity?.steps;
    if (!steps) {
      if (was && p.activity?.error) partial = true;
      continue;
    }
    // Nothing declared at hide time, or an agent started since (start times are whole seconds): every completion is new.
    const fresh = known ? !was && !known.activity?.error : p.startedAt >= Math.floor(hiddenAt / 1000) * 1000;
    const comparable = fresh || was?.source === steps.source;
    // Counted, not a set: a plan may hold the same text twice.
    const done = new Map<string, number>();
    if (comparable && was) {
      for (const s of was.items) if (s.state === 'done') done.set(s.text, (done.get(s.text) ?? 0) + 1);
    }
    for (const s of steps.items) {
      if (s.state !== 'done') continue;
      const left = done.get(s.text) ?? 0;
      if (left > 0) {
        done.set(s.text, left - 1);
        // The same text finished again since the hide: the plan was declared anew.
        if (s.finishedAt === undefined || s.finishedAt < hiddenAt) continue;
      } else if (!comparable && (s.finishedAt === undefined || s.finishedAt < hiddenAt)) {
        if (s.finishedAt === undefined) partial = true;
        continue;
      }
      out.push({ pid: p.pid, ...(p.agent ? { agent: p.agent } : {}), text: s.text });
    }
  }
  return { steps: out, partial };
}

function diffChecks(before: PullRequest | undefined, after: PullRequest): RecapChecks | undefined {
  const a = before?.checks;
  const b = after.checks;
  const newlyFailing = b.failing.filter((name) => !a?.failing.includes(name));
  if (a ? a.pass === b.pass && a.fail === b.fail && a.pending === b.pending && newlyFailing.length === 0 : b.pass + b.fail + b.pending === 0) return undefined;
  return { forge: after.forge, number: after.number, ...(a ? { before: a } : {}), after: b, newlyFailing };
}

function switched({ a, b }: { a: { branch?: string }; b: { branch?: string } }): boolean {
  return a.branch !== b.branch;
}

/** Compares what the panel knew when it was hidden with what it knows now. Pure. */
export function diffRecap(before: RecapSnapshot, after: RecapSnapshot): Recap {
  const recap: Recap = {
    hiddenMs: Math.max(0, after.at - before.at),
    files: { added: [], updated: [], cleared: [] },
    commits: [],
    moreCommits: false,
    steps: [],
    unknown: [],
  };

  const status = pair(before.git?.status, after.git?.status);
  if (typeof status === 'object') {
    recap.files = diffFiles(status.a.files, status.b.files);
    if (switched(status)) recap.branch = { from: status.a.branch, to: status.b.branch };
    if (status.a.head !== status.b.head) {
      // Only the list read now is needed: the old one adds nothing to the old HEAD.
      const commits = after.git?.commits;
      if (commits?.ok) {
        const found = newCommits(switched(status) ? undefined : status.a.head, before.at, commits.data.commits);
        recap.commits = found.commits;
        recap.moreCommits = commits.data.truncated && !found.reachedOld;
      } else recap.unknown.push('commits');
    }
  } else if (status === 'missing') recap.unknown.push('files', 'commits');

  const processes = pair(before.processes, after.processes);
  if (typeof processes === 'object') {
    const done = doneSteps(processes.a, processes.b, before.at);
    recap.steps = done.steps;
    if (done.partial) recap.unknown.push('steps');
  } else if (processes === 'missing') recap.unknown.push('steps');

  const was = before.pr;
  // Another branch's PR has checks of its own: they did not move, the branch did.
  if (typeof status === 'object' && switched(status)) return recap;
  if (after.pr?.ok) {
    const pr = after.pr.data;
    // "No PR yet" is an answer; any other failure, or a PR never read, is not.
    const readable = was !== undefined && (was.ok ? !was.data.checksError : was.error.kind === 'no-pr');
    if (!readable || pr.checksError) recap.unknown.push('checks');
    else {
      const checks = diffChecks(was.ok && was.data.number === pr.number && was.data.forge === pr.forge ? was.data : undefined, pr);
      if (checks) recap.checks = checks;
    }
  } else if (after.pr?.error.kind !== 'no-pr' && was && (was.ok || was.error.kind === 'no-pr')) {
    // Known at hide time ("no PR yet" included), unreadable now.
    recap.unknown.push('checks');
  }

  return recap;
}

/** True when there is nothing to say: no change, and every section compared. */
export function isEmptyRecap(r: Recap): boolean {
  return !r.branch && !r.files.added.length && !r.files.updated.length && !r.files.cleared.length && !r.commits.length && !r.steps.length && !r.checks && !r.unknown.length;
}

/** A listing costs about 30 ms of CPU: often enough for a recap, cheap enough to run all day. */
export const PLACEMENT_POLL_MS = 2_000;

export type Placement = 'shown' | 'hidden';

/**
 * Whether `block` is placed in a window, as `rex block ls` tells it. The
 * block's own id names the session (`-s`), which stays right when the block
 * is detached or moves to another one. Read-only: nothing is sent to any
 * pane, and `--autostart=false` never starts a server.
 */
export async function readPlacement(block: string, run: Runner = execRunner, env: NodeJS.ProcessEnv = process.env): Promise<Placement> {
  const bin = env.REX_BIN || 'rex';
  const r = await run(bin, ['--autostart=false', 'block', 'ls', '-s', block, '--json'], { cwd: '/', timeout: 5_000, env });
  if (r.error?.code === 'ENOENT') throw new Error(`'${bin}' not found on PATH`);
  if (r.error) throw new Error(`rex block ls failed: ${r.error.message}`);
  if (r.code !== 0) throw new Error(`rex block ls failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  let blocks: unknown;
  try {
    blocks = (JSON.parse(r.stdout) as { blocks?: unknown } | null)?.blocks;
  } catch (e) {
    throw new Error(`rex block ls: invalid JSON: ${(e as Error).message}`);
  }
  const own = Array.isArray(blocks) ? (blocks as ({ block_id?: unknown; placement?: unknown } | null)[]).find((b) => b?.block_id === block) : undefined;
  // Missing from the listing is not "hidden": a false hide would show a false recap.
  if (typeof own?.placement !== 'string') throw new Error(`rex block ls does not list ${block}`);
  // Rex documents unknown placements as to be read as detached.
  return own.placement === 'placed' ? 'shown' : 'hidden';
}

export interface PlacementWatchOptions {
  /** The panel's own block. Undefined outside Rex: nothing is polled. Pass `process.env.REX_BLOCK`. */
  block: string | undefined;
  onHide: () => void;
  onShow: () => void;
  /** Called once per run of failures; polling goes on, and the last known placement stands. */
  onError: (message: string) => void;
  run?: Runner;
  env?: NodeJS.ProcessEnv;
  pollMs?: number;
}

/**
 * Follows hide and show by polling, one read at a time. The panel is taken
 * as shown at start, so a first read of "hidden" reports a hide. A hide and
 * show between two reads goes unseen: there is nothing to recap in it.
 */
export function watchPlacement(opts: PlacementWatchOptions): { close(): void } {
  const { block } = opts;
  if (!block) return { close() {} };
  const pollMs = opts.pollMs ?? PLACEMENT_POLL_MS;
  let closed = false;
  let failing = false;
  let last: Placement = 'shown';
  let timer: NodeJS.Timeout | undefined;

  const poll = async (): Promise<void> => {
    let next: Placement | undefined;
    let error: string | undefined;
    try {
      next = await readPlacement(block, opts.run, opts.env);
    } catch (e) {
      error = (e as Error).message;
    }
    if (closed) return;
    timer = setTimeout(() => void poll(), pollMs);
    if (next === undefined) {
      if (!failing) opts.onError(error ?? 'unknown error');
      failing = true;
      return;
    }
    failing = false;
    if (next === last) return;
    last = next;
    if (next === 'hidden') opts.onHide();
    else opts.onShow();
  };
  void poll();

  return {
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
