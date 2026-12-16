import { withActivity, type ActivityOptions } from '../agents/activity.js';
import { execRunner, type Runner } from '../core/exec.js';
import { findRepo, readCommits, readStatus, readWorktrees } from '../repo/git.js';
import { readChangeRequest } from '../repo/forge.js';
import { readProcesses } from '../agents/procs.js';
import { SCHEMA_VERSION, type PrError, type Processes, type ProcessesError, type ProjectInfo, type PullRequest, type Section } from '../core/types.js';

/** Runs one section's reader and turns a thrown error into that section's error state. */
async function section<T>(read: () => Promise<T>): Promise<Section<T>> {
  try {
    return { ok: true, data: await read() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

function failed<T>(error: string): Section<T> {
  return { ok: false, error };
}

export type GitInfo = Omit<ProjectInfo, 'pr' | 'processes'>;

/**
 * Everything that comes from git alone: cheap and local, so the panel
 * re-reads it on every change under `.git`. Status, commits and worktrees
 * are read in parallel and fail independently.
 */
export async function gitSnapshot(dir: string, runner: Runner = execRunner, now: () => number = Date.now): Promise<GitInfo> {
  const repo = await section(() => findRepo(dir, runner));
  if (!repo.ok) {
    return { schemaVersion: SCHEMA_VERSION, dir, takenAt: now(), repo, status: failed(repo.error), commits: failed(repo.error), worktrees: failed(repo.error) };
  }
  const [status, worktrees] = await Promise.all([section(() => readStatus(repo.data, runner)), section(() => readWorktrees(repo.data, runner))]);
  const commits = status.ok ? await section(() => readCommits(repo.data, status.data, runner)) : failed<never>(status.error);
  return { schemaVersion: SCHEMA_VERSION, dir, takenAt: now(), repo, status, commits, worktrees };
}

/** The PR section for a git snapshot: needs the branch, and the network. */
export async function prSnapshot(info: GitInfo, runner: Runner = execRunner): Promise<Section<PullRequest, PrError>> {
  if (!info.repo.ok) return { ok: false, error: { kind: 'other', message: info.repo.error } };
  if (!info.status.ok) return { ok: false, error: { kind: 'other', message: info.status.error } };
  return readChangeRequest(info.repo.data.root, info.status.data.branch, runner);
}

/**
 * The processes section for a git snapshot: agents and servers running in
 * its worktrees. Local but slower than git (a few subprocesses over every
 * process of the machine), so the panel reads it on its own schedule.
 */
export async function processesSnapshot(info: GitInfo, runner: Runner = execRunner, activity: ActivityOptions = {}): Promise<Section<Processes, ProcessesError>> {
  if (!info.worktrees.ok) return { ok: false, error: { kind: 'other', message: info.worktrees.error } };
  try {
    const procs = await readProcesses(info.worktrees.data, runner);
    if (!procs.ok) return procs;
    // Each agent's activity carries its own errors: a broken session file never fails the section.
    return { ok: true, data: { ...procs.data, list: await withActivity(procs.data.list, { runner, ...activity }) } };
  } catch (e) {
    return { ok: false, error: { kind: 'other', message: (e as Error).message } };
  }
}

/** The whole snapshot, as `rex-info status` prints it. */
export async function snapshot(dir: string, opts: { runner?: Runner; pr?: boolean; now?: () => number; activity?: ActivityOptions } = {}): Promise<ProjectInfo> {
  const runner = opts.runner ?? execRunner;
  const info = await gitSnapshot(dir, runner, opts.now);
  const skipped: Section<PullRequest, PrError> = { ok: false, error: { kind: 'other', message: 'skipped (--no-pr)' } };
  const [pr, processes] = await Promise.all([opts.pr === false ? skipped : prSnapshot(info, runner), processesSnapshot(info, runner, opts.activity)]);
  return { ...info, pr, processes };
}
